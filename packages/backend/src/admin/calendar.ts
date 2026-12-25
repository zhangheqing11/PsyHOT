// What the academic calendar found by itself (sources/conference-notices.ts): the record of each decision, and
// taking an entry down or putting it back.
import type { CalendarEvent } from "@aihot/contracts/calendar";
import { sql } from "../db.ts";
import { editionOf } from "../publication/calendar.ts";
import { audit } from "./auth.ts";

export async function listNotices(f: { status?: string; page?: number }) {
  const page = Math.max(1, f.page ?? 1), status = f.status ?? null;
  const rows = await sql`
    SELECT id, url, title, source, publisher, published_on::text, status, reason, event, updated_at FROM conference_notices
    WHERE ${status}::text IS NULL OR status = ${status} ORDER BY updated_at DESC, id DESC LIMIT 50 OFFSET ${(page - 1) * 50}`;
  const counts = await sql<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM conference_notices GROUP BY 1`;
  return { page, rows, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) };
}

/** Every round's notice of the meeting goes with it, or the one before would take its place. */
export async function setNoticeShown(id: number, shown: boolean, actor: string) {
  const [from, to] = shown ? ["withdrawn", "published"] as const : ["published", "withdrawn"] as const;
  const rows = await sql<{ id: number; event: CalendarEvent }[]>`SELECT id, event FROM conference_notices WHERE status = ${from}`;
  const chosen = rows.find((r) => Number(r.id) === id);
  if (!chosen) return null;
  const ids = editionOf(chosen, rows).map((r) => r.id);
  await sql`UPDATE conference_notices SET status = ${to}, updated_at = now() WHERE id = ANY(${ids}) AND status = ${from}`;
  await audit(actor, shown ? "calendar.restore" : "calendar.withdraw", `conference-notice:${id}`, null, { status: from }, { status: to, notices: ids.length });
  return { id, status: to };
}
