// Papers and the coverage confirmed to be about them. Coverage is shown under its paper and links to its
// original address; it need not be in the pool itself.
import type { PaperDiscussion, PaperLink } from "@aihot/contracts/site";
import { sql } from "../db.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { normalizeUrl } from "../lib/url.ts";
import { exportedPoolCondition } from "./items.ts";

const DISCUSSIONS_PER_PAPER = 10;

/** Coverage readers may be shown: `a` its article, `s` its source, `eo` and `rp` its override and publication (left joined). */
export const COVERAGE_SHOWN = sql`a.duplicate_of IS NULL AND s.content_role = 'coverage' AND s.participation_mode = 'editorial'
  AND eo.visibility IS DISTINCT FROM 'withdrawn' AND rp.visibility IS DISTINCT FROM 'withdrawn' AND NOT coalesce(rp.promotion, false)`;

/** Each current link from a shown report to the paper it is about, as (paper_id, report_id). */
export const PAPER_COVERAGE = sql`(
  SELECT DISTINCT coalesce(paper.duplicate_of, paper.id) AS paper_id, a.id AS report_id
  FROM paper_references r JOIN articles paper ON paper.id = r.paper_id JOIN articles a ON a.id = r.report_id JOIN sources s ON s.id = a.source_id
  LEFT JOIN editorial_overrides eo ON eo.article_id = a.id LEFT JOIN publications rp ON rp.article_id = a.id
  WHERE r.is_primary AND r.status = 'resolved' AND r.input_revision = a.revision AND ${COVERAGE_SHOWN})`;

const count = (key: string) => sql`CASE WHEN jsonb_typeof(a.raw->${key}) = 'number' THEN greatest((a.raw->>${key})::numeric, 0) END`;
/** How much a report was read, else how often it was liked, saved, commented on and shared; NULL when nobody counted. */
const ENGAGEMENT = sql`coalesce(${count("views")}, CASE WHEN a.raw ?| ARRAY['like_count','collect_count','comment_count','share_count']
  THEN coalesce(${count("like_count")}, 0) + coalesce(${count("collect_count")}, 0) + coalesce(${count("comment_count")}, 0) + coalesce(${count("share_count")}, 0) END)`;

/** The report's own address: https, without tracking parameters, on the host it was published at. */
function originalUrl(raw: string): string | null {
  const clean = normalizeUrl(raw);
  if (!clean) return null;
  const url = new URL(clean);
  url.hostname = new URL(raw.trim()).hostname;
  return url.toString();
}

/** What was written about each paper in the public pool: most read first, then newest; one report per source. */
export async function loadPaperDiscussions(ids: string[], now = new Date()): Promise<Map<string, PaperDiscussion[]>> {
  const found = new Map<string, PaperDiscussion[]>();
  if (ids.length === 0) return found;
  const rows = await sql<{ paper_id: string; id: string; title: string; source: string; url: string; published_at: Date | null }[]>`
    WITH reports AS (
      SELECT c.paper_id, a.id, a.title, s.id AS source_id, s.name AS source, a.url, a.published_at,
             ${ENGAGEMENT} AS engagement, coalesce(a.published_at, a.discovered_at) AS at
      FROM ${PAPER_COVERAGE} c JOIN publications p ON p.article_id = c.paper_id JOIN sources ps ON ps.id = p.source_id
      JOIN articles a ON a.id = c.report_id JOIN sources s ON s.id = a.source_id
      WHERE c.paper_id = ANY(${ids}::text[]) AND ps.participation_mode = 'editorial' AND ${exportedPoolCondition(now)}
    ), one_each AS (
      SELECT DISTINCT ON (paper_id, source_id) * FROM reports ORDER BY paper_id, source_id, engagement DESC NULLS LAST, at DESC, id
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY paper_id ORDER BY engagement DESC NULLS LAST, at DESC, id) AS n FROM one_each
    )
    SELECT paper_id, id, title, source, url, published_at FROM ranked WHERE n <= ${DISCUSSIONS_PER_PAPER} ORDER BY paper_id, n`;
  for (const row of rows) {
    const url = originalUrl(row.url);
    if (!url) continue;
    const list = found.get(row.paper_id) ?? [];
    if (!list.length) found.set(row.paper_id, list);
    list.push({
      id: row.id, title: collapseWhitespace(row.title), source: row.source, url,
      publishedAt: row.published_at?.toISOString() ?? null, language: /\p{Script=Han}/u.test(row.title) ? "zh" : "other",
    });
  }
  return found;
}

/** An item page's links: from a report to the public papers it is about, from a paper to the reports with a page here. */
export async function loadPaperLinks(id: string, now = new Date()): Promise<PaperLink[]> {
  const rows = await sql<PaperLink[]>`
    SELECT p.article_id AS id, p.title, s.name AS source, 'paper' AS relation
    FROM ${PAPER_COVERAGE} c JOIN publications p ON p.article_id = c.paper_id JOIN sources s ON s.id = p.source_id
    WHERE c.report_id = ${id} AND s.participation_mode = 'editorial' AND ${exportedPoolCondition(now)}
    UNION ALL
    SELECT p.article_id, coalesce(p.title, a.title), s.name, 'report'
    FROM ${PAPER_COVERAGE} c JOIN publications p ON p.article_id = c.report_id JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = p.source_id
    WHERE c.paper_id = ${id} AND p.visibility = 'public'
    ORDER BY relation, title, id LIMIT 20`;
  return [...rows];
}
