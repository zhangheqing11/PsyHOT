// Citation records for the pages a reader can open (rules.hasItemPage). A paper without a record from
// its registrar or publisher (content/citations.ts) is left out.
import type { CitationRecord } from "@aihot/contracts/citation";
import { sql } from "../db.ts";
import { hasItemPage } from "./rules.ts";

export const MAX_CITATIONS = 500;

/** Keyed by the ids asked for: a starred item may have been merged into another since. */
export async function loadCitations(ids: string[]): Promise<Record<string, CitationRecord>> {
  const clean = [...new Set(ids.filter((id) => /^[a-zA-Z0-9_-]{1,80}$/.test(id)))].slice(0, MAX_CITATIONS);
  if (clean.length === 0) return {};
  const rows = await sql<{ id: string; record: CitationRecord; visibility: string; source_mode: string }[]>`
    SELECT a.id, c.record, p.visibility, s.participation_mode AS source_mode
    FROM articles a JOIN publications p ON p.article_id = coalesce(a.duplicate_of, a.id)
    JOIN paper_citations c ON c.article_id = p.article_id AND c.record IS NOT NULL
    JOIN sources s ON s.id = p.source_id WHERE a.id IN ${sql(clean)}`;
  return Object.fromEntries(rows.filter((r) => hasItemPage({ visibility: r.visibility, sourceMode: r.source_mode })).map((r) => [r.id, r.record]));
}
