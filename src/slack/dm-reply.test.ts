import { describe, expect, mock, test } from "bun:test";
import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import type { Config } from "../config.js";
import type { Database } from "../db/client.js";
import { contentFromText } from "./content.js";
import { parseReplyCommand, promptDmReply, registerDmReplyHandlers } from "./dm-reply.js";
import { authorCredential } from "./security.js";

const config = {
  signingSecret: "test-signing-secret",
  pepper: "testy-test-pepper-pls-be-long-enough",
  demo: false,
} as Config;
type Handler = (args: Record<string, unknown>) => Promise<void>;
const parse = (text: string) => parseReplyCommand(contentFromText(text));

describe("reply command", () => {
  test("takes a post number and keeps the rest, formatting and links included", () => {
    const command = parse("reply #40442: *hi* see https://example.com\nsecond line");
    expect(command?.target).toEqual({ id: 40442 });
    expect(command?.rest?.text).toBe("hi see https://example.com\nsecond line");
  });
  test("takes a link to the post or to a reply in its thread", () => {
    const post = "<https://x.slack.com/archives/CPOST/p1700000000123456>";
    expect(parse(`reply ${post} hello`)?.target).toEqual({
      channel: "CPOST",
      ts: "1700000000.123456",
    });
    const inThread =
      "<https://x.slack.com/archives/CPOST/p1700000999000001?thread_ts=1700000000.123456&amp;cid=CPOST>";
    expect(parse(`reply ${inThread} hello`)?.target).toEqual({
      channel: "CPOST",
      ts: "1700000000.123456",
    });
  });
  test.each(["hello", "reply to my ex", "i got a reply 2 days ago", "reply 2nd time lol"])(
    "leaves confessions alone: %s",
    (text) => expect(parse(text)).toBeNull(),
  );
});

async function harness(owner = "UAUTHOR") {
  const post = {
    id: 40442,
    status: "accepted",
    postChannel: "CPOST",
    postTs: "1700000000.123456",
    repliesLockedAt: null as Date | null,
    replyKeyHash: null,
    replyKeyHashVersion: 1,
    ...(await authorCredential(owner, config.pepper)),
  };
  const inserted: unknown[] = [];
  const db = {
    query: { confessions: { findFirst: async () => post } },
    transaction: async (run: (tx: unknown) => unknown) =>
      run({
        select: () => ({ from: () => ({ where: () => ({ for: async () => [post] }) }) }),
        insert: () => ({ values: async (value: unknown) => inserted.push(value) }),
      }),
  } as unknown as Database;
  const postMessage = mock(async (_args: Record<string, any>) => ({ ts: "200.000001" }));
  const update = mock(async (_args: Record<string, any>) => ({ ok: true }));
  const replies = mock(async () => ({
    messages: [{ user: "UAUTHOR", blocks: [contentFromText("reply 40442 first").block] }],
  }));
  const client = {
    chat: { postMessage, update },
    conversations: { replies },
  } as unknown as WebClient;
  const actions = new Map<string, Handler>();
  const app = { action: (name: string, handler: Handler) => actions.set(name, handler) };
  registerDmReplyHandlers(app as unknown as App, db, config);
  const dm = (text: string, thread_ts?: string) =>
    promptDmReply(
      db,
      config,
      client,
      {
        user: "UAUTHOR",
        channel: "DAUTHOR",
        ts: "100.000001",
        ...(thread_ts ? { thread_ts } : {}),
      },
      contentFromText(text),
    );
  const press = (name = "dm_reply_send", user = "UAUTHOR") => {
    const blocks = postMessage.mock.calls[0]![0].blocks;
    return actions.get(name)!({
      ack: async () => {},
      client,
      action: { value: blocks[2].elements[0].value },
      body: { user: { id: user }, channel: { id: "DAUTHOR" }, message: { ts: "101.0", blocks } },
    });
  };
  const toChannel = () =>
    postMessage.mock.calls.filter(([args]) => args.channel === "CPOST").map(([args]) => args);
  return { post, inserted, postMessage, update, dm, press, toChannel };
}

describe("replying from a DM", () => {
  test("previews first, then posts once in the thread and records it", async () => {
    const h = await harness();
    expect(await h.dm("reply 40442 hello there")).toBe(true);
    expect(h.toChannel()).toHaveLength(0);
    await Promise.all([h.press(), h.press()]);
    expect(h.toChannel()).toHaveLength(1);
    expect(h.toChannel()[0]!.thread_ts).toBe("1700000000.123456");
    expect(h.toChannel()[0]!.text).toBe("hello there");
    expect(h.inserted).toEqual([{ confessionId: 40442, ts: "200.000001" }]);
  });
  test("later messages in the DM thread go to the same post", async () => {
    const h = await harness();
    expect(await h.dm("and another thing", "99.000001")).toBe(true);
    await h.press();
    expect(h.toChannel()[0]!.text).toBe("and another thing");
  });
  test("refuses someone else's post", async () => {
    const h = await harness("USOMEONE");
    expect(await h.dm("reply 40442 hello")).toBe(true);
    expect(h.postMessage.mock.calls[0]![0].blocks).toBeUndefined();
    expect(h.postMessage.mock.calls[0]![0].text).toContain("isn't from this account");
  });
  test("cancel and another account's click post nothing", async () => {
    const h = await harness();
    await h.dm("reply 40442 hello");
    await h.press("dm_reply_send", "UOTHER");
    await h.press("dm_reply_cancel");
    expect(h.toChannel()).toHaveLength(0);
  });
  test("a post locked after the preview gets no reply", async () => {
    const h = await harness();
    await h.dm("reply 40442 hello");
    h.post.repliesLockedAt = new Date();
    await h.press();
    expect(h.toChannel()).toHaveLength(0);
  });
});
