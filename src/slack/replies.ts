import type { WebClient } from "@slack/web-api";
import { and, eq, isNull } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { confessions, replies } from "../db/schema.js";
import { contentBlocks, type Content } from "./content.js";
import { messageFallback } from "./views.js";

// posts an OP reply and records it, so it can be cleaned up later. Throws if it could not be confirmed.
export async function postAnonymousReply(
  db: Database,
  client: WebClient,
  confession: typeof confessions.$inferSelect,
  content: Content,
) {
  let ts: string | undefined;
  try {
    ({ ts } = await client.chat.postMessage({
      channel: confession.postChannel,
      thread_ts: confession.postTs!,
      text: messageFallback(content.text),
      mrkdwn: false,
      parse: "none",
      link_names: false,
      blocks: contentBlocks(content),
      unfurl_links: false,
      unfurl_media: false,
    }));
    if (!ts) throw new Error("Slack returned no reply timestamp");
    // lock the post so a concurrent unapprove/withdraw either sees this reply or we drop it
    const kept = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ id: confessions.id })
        .from(confessions)
        .where(
          and(
            eq(confessions.id, confession.id),
            eq(confessions.status, "accepted"),
            eq(confessions.postTs, confession.postTs!),
            isNull(confessions.repliesLockedAt),
          ),
        )
        .for("share");
      if (!current) return false;
      await tx.insert(replies).values({ confessionId: confession.id, ts: ts! });
      return true;
    });
    if (!kept) await client.chat.delete({ channel: confession.postChannel, ts });
    return kept;
  } catch (error) {
    // an untracked reply could never be cleaned up, so drop it
    if (ts) await client.chat.delete({ channel: confession.postChannel, ts }).catch(() => {});
    throw error;
  }
}
