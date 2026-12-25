// What readers see of PsyBrain: its score and page address of a paper both sites have, and the papers it
// brings into the neuroscience topic. The rows are written by sources/psybrain.ts.
import type { PsyBrainRef } from "@aihot/contracts/site";
import { SELECTION } from "@aihot/industry/selection";
import { sql } from "../db.ts";
import { listedCondition } from "./items.ts";

export const PSYBRAIN_URL = "https://psybrain.com.cn";

/** Articles PsyBrain selects now, one row each: its score, the page there, and whether the topic takes it. */
export const PSYBRAIN_ARTICLES = sql`(
  SELECT coalesce(a.duplicate_of, a.id) AS article_id, max(b.score) AS score, (array_agg(b.url ORDER BY b.score DESC, b.id))[1] AS url, bool_or(b.picked) AS picked
  FROM psybrain_papers b JOIN articles a ON a.id = b.article_id WHERE b.selected GROUP BY 1)`;

/**
 * Up to when the topic still uses the local picks: the first day PsyBrain covers, or without end while
 * PsyBrain has not been read for longer than the configured hours (or ever).
 */
export function localPicksUntil(now: Date) {
  const fresh = new Date(now.getTime() - SELECTION.psybrain.staleHours * 3600_000);
  return sql`coalesce((SELECT CASE WHEN synced_at > ${fresh} THEN since::timestamp AT TIME ZONE 'Asia/Shanghai' END FROM psybrain_sync), 'infinity')`;
}

/** PsyBrain's score of the given articles; those it does not select now are absent. */
export async function loadPsyBrainRefs(ids: string[], now = new Date()): Promise<Map<string, PsyBrainRef>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<{ article_id: string; score: number; url: string }[]>`
    SELECT b.article_id, b.score, b.url FROM ${PSYBRAIN_ARTICLES} b JOIN publications p ON p.article_id = b.article_id
    WHERE b.article_id = ANY(${ids}::text[]) AND ${listedCondition(now)}`;
  return new Map(rows.map((row) => [row.article_id, { score: row.score, url: row.url }]));
}

export async function psyBrainSyncedAt(): Promise<Date | null> {
  const [row] = await sql<{ synced_at: Date | null }[]>`SELECT synced_at FROM psybrain_sync`;
  return row?.synced_at ?? null;
}
