// What the site's lists add to a paper: the coverage found for it. Every list goes through here, after its
// own query and paging, so coverage never changes which papers are listed or how they are ordered.
import type { FeedItemSummary } from "@aihot/contracts/site";
import { loadPaperDiscussions } from "./paper-links.ts";

export async function withDiscussions(items: FeedItemSummary[], now: Date): Promise<FeedItemSummary[]> {
  const found = await loadPaperDiscussions(items.map((item) => item.id), now);
  return items.map((item) => {
    const discussions = found.get(item.id);
    return discussions?.length ? { ...item, discussions } : item;
  });
}
