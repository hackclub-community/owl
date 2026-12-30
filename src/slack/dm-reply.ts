// Replying as OP from a DM with Owl. The normal Slack composer keeps drafts and leaves the rest of
// Slack usable (to read the thread and copy links), which the "Reply anonymously" modal can't do.
import { createHmac } from "node:crypto";
import type { App, BlockAction, ButtonAction } from "@slack/bolt";
import type { KnownBlock, RichTextBlock, RichTextElement, WebClient } from "@slack/web-api";
import { and, eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Database } from "../db/client.js";
import { confessions } from "../db/schema.js";
import { contentFromBlocks, type Content } from "./content.js";
import { attributedTo } from "./demo.js";
import { postAnonymousReply } from "./replies.js";
import { matchesHash, ownsPost } from "./security.js";

export type ReplyTarget = { id: number } | { channel: string; ts: string };

const plain = (text: string) => ({ type: "plain_text" as const, text });
const section = (text: string): KnownBlock => ({ type: "section", text: plain(text) });

function linkTarget(url: string): ReplyTarget | null {
  const match = /\/archives\/([CG][A-Z0-9]+)\/p(\d+)(\d{6})(?:$|[?#])/.exec(url);
  if (!match) return null;
  const thread = /[?&](?:amp;)?thread_ts=(\d+\.\d{6})/.exec(url)?.[1];
  return { channel: match[1]!, ts: thread ?? `${match[2]}.${match[3]}` };
}

// "reply 40442 …" or "reply <link to the post or anything in its thread> …"
export function parseReplyCommand(
  content: Content,
): { target: ReplyTarget; rest: Content | null } | null {
  const [first, ...others] = content.block.elements;
  if (first?.type !== "rich_text_section") return null;
  const [head, ...tail] = first.elements;
  if (head?.type !== "text") return null;
  const command = /^\s*reply\s+/i.exec(head.text);
  if (!command) return null;
  let text = head.text.slice(command[0].length);
  let inline: RichTextElement[] = tail;
  let target: ReplyTarget | null = null;
  const number = /^#?(\d{1,9})(?![\p{L}\p{N}])/u.exec(text);
  if (number) {
    target = { id: Number(number[1]) };
    text = text.slice(number[0].length);
  } else if (!text && tail[0]?.type === "link") {
    target = linkTarget(tail[0].url);
    inline = tail.slice(1);
  }
  if (!target) return null;
  const remaining: RichTextElement[] = [...(text ? [{ ...head, text }] : []), ...inline];
  // drop the space, newline or colon between the command and the reply
  while (remaining[0]?.type === "text") {
    const trimmed = remaining[0].text.replace(/^[\s:]+/, "");
    if (trimmed) {
      remaining[0] = { ...remaining[0], text: trimmed };
      break;
    }
    remaining.shift();
  }
  const elements: RichTextBlock["elements"] = [
    ...(remaining.length ? [{ ...first, elements: remaining }] : []),
    ...others,
  ];
  return {
    target,
    rest: elements.length ? contentFromBlocks({ type: "rich_text", elements }) : null,
  };
}

type Context = { user: string; channel: string; ts: string; id: number; signature: string };
const sign = (secret: string, context: Omit<Context, "signature">, block: RichTextBlock) =>
  createHmac("sha256", secret)
    .update(
      JSON.stringify([
        "dm-reply",
        context.user,
        context.channel,
        context.ts,
        context.id,
        JSON.stringify(block),
      ]),
    )
    .digest("hex");

export function replyPrompt(
  content: Content,
  context: Omit<Context, "signature">,
  secret: string,
): KnownBlock[] {
  const value = JSON.stringify({ ...context, signature: sign(secret, context, content.block) });
  return [
    section(`Send this as an anonymous reply on post #${context.id}?`),
    content.block,
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "dm_reply_send",
          style: "primary",
          text: plain("Send reply"),
          value,
        },
        { type: "button", action_id: "dm_reply_cancel", text: plain("Cancel"), value },
      ],
    },
  ];
}

function findPost(db: Database, target: ReplyTarget) {
  return db.query.confessions.findFirst({
    where: and(
      "id" in target
        ? eq(confessions.id, target.id)
        : and(eq(confessions.postChannel, target.channel), eq(confessions.postTs, target.ts)),
      eq(confessions.status, "accepted"),
    ),
  });
}

// why this account can't reply to the post from a DM, if it can't
async function refusal(post: Awaited<ReturnType<typeof findPost>>, userId: string, pepper: string) {
  if (!post?.postTs) return "I couldn't find a published post there.";
  if (post.repliesLockedAt) return "Anonymous replies to this post have been suspended.";
  if (post.replyKeyHash)
    return "This post uses a private reply key, which shouldn't go in a chat. Use “Reply anonymously” on the post instead.";
  if (!(await ownsPost(post, userId, "", pepper))) return "That post isn't from this account.";
  return null;
}

// Handles a DM that is a reply to the user's own post. Returns false if it's anything else.
export async function promptDmReply(
  db: Database,
  config: Config,
  client: WebClient,
  message: { user: string; channel: string; ts: string; thread_ts?: string },
  content: Content,
) {
  let command = parseReplyCommand(content);
  if (message.thread_ts && message.thread_ts !== message.ts) {
    // later messages in a reply thread go to the same post, without repeating the command
    let parent;
    try {
      const page = await client.conversations.replies({
        channel: message.channel,
        ts: message.thread_ts,
        limit: 1,
      });
      parent = page.messages?.[0];
    } catch {}
    if (parent?.user === message.user && parent.blocks) {
      let started: ReturnType<typeof parseReplyCommand> = null;
      try {
        started = parseReplyCommand(contentFromBlocks(parent.blocks));
      } catch {}
      if (started) command ??= { target: started.target, rest: content };
    }
  }
  if (!command) return false;
  const thread_ts = message.thread_ts ?? message.ts;
  const say = (text: string, blocks?: KnownBlock[]) =>
    client.chat.postMessage({
      channel: message.channel,
      thread_ts,
      text,
      ...(blocks ? { blocks } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
  const post = await findPost(db, command.target);
  const problem = await refusal(post, message.user, config.pepper);
  if (problem) await say(problem);
  else if (!command.rest)
    await say(`Replying to post #${post!.id}. Send your reply in this thread.`);
  else
    await say(
      `Send this as an anonymous reply on post #${post!.id}?`,
      replyPrompt(
        command.rest,
        { user: message.user, channel: message.channel, ts: message.ts, id: post!.id },
        config.signingSecret,
      ),
    );
  return true;
}

export function registerDmReplyHandlers(app: App, db: Database, config: Config) {
  // stops a double click posting twice
  const sent = new Set<string>();
  for (const actionId of ["dm_reply_send", "dm_reply_cancel"]) {
    app.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, client }) => {
      await ack();
      if (!body.channel?.id.startsWith("D") || !body.message?.ts) return;
      const channel = body.channel.id;
      const ts = body.message.ts;
      const original = body.message.blocks as KnownBlock[];
      const show = (text: string, blocks: KnownBlock[] = [section(text)]) =>
        client.chat.update({ channel, ts, text, blocks });
      let context: Context;
      let content: Content;
      try {
        context = JSON.parse(action.value ?? "");
        content = contentFromBlocks(original?.[1]);
        if (
          context.user !== body.user.id ||
          context.channel !== channel ||
          !matchesHash(context.signature, sign(config.signingSecret, context, content.block))
        )
          throw new Error("Invalid prompt");
      } catch {
        await show("This confirmation is invalid. Send your reply to me again!");
        return;
      }
      if (sent.has(context.signature)) return;
      if (actionId === "dm_reply_cancel") {
        await show("Cancelled, nothing was posted.");
        return;
      }
      sent.add(context.signature);
      try {
        const post = await findPost(db, { id: context.id });
        const problem = await refusal(post, body.user.id, config.pepper);
        if (problem) {
          await show(problem);
          return;
        }
        if (config.demo) content = await attributedTo(client, body.user.id, content);
        // the buttons go first, so they can't be pressed again while this is in flight
        await show("Sending…", [original[1]!, section("Sending…")]);
        if (!(await postAnonymousReply(db, client, post!, content))) {
          await show("Not sent, this post stopped taking replies.");
          return;
        }
      } catch {
        sent.delete(context.signature);
        await show("Could not confirm the reply. Check the thread before trying again.", original);
        return;
      }
      await show("Sent anonymously.", [
        original[1]!,
        section(`Sent anonymously on post #${context.id}. Keep replying in this thread.`),
      ]);
    });
  }
}
