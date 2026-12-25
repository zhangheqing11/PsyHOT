// Moves the stored site to the research scope (publication/rules.ts inResearchScope): files the older
// research-integrity items under research_policy and NICE's guidelines under clinical by a fixed rule, then re-derives every publication the
// scope leaves out. Calls no model and changes no report. A dry run by default; --apply writes.
//   node scripts/reproject-research.ts            what would leave the pool and the selection, and the reclassified items
//   node scripts/reproject-research.ts --apply    each article commits on its own: stopped half-way, run it again
//
// A reclassified item gets a new judgement row (analyses.origin = 'rule', a copy of its latest one with the
// new category), not an editorial override: the old judgement stays beside it, a later revision of the
// article is judged as usual instead of being pinned, and an editor's own category is left alone. To undo:
//   DELETE FROM analyses WHERE origin = 'rule' AND prompt_version = 'reproject-research@1'   (then republish)
import { parseArgs } from "node:util";
import { closeDb, sql } from "@aihot/backend/db";
import { computeHotRanking } from "@aihot/backend/events/hot";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle, syncSignalKinds } from "@aihot/backend/publication/publish";
import { inResearchScope, type ContentRole } from "@aihot/backend/publication/rules";

const { values } = parseArgs({ options: { apply: { type: "boolean", default: false } } });
const RULE = "reproject-research@1";

interface Hit { article_id: string; analysis_id: number; source_id: string; category: string; target: "research_policy" | "clinical"; eligible: boolean; selected: boolean; original: string; title: string }

/**
 * Items that are about how research is done and published: Retraction Watch's reporting, Data Colada's
 * data-integrity posts (its posts on statistics and R packages carry no 科研诚信 tag, except numbers 100,
 * 107 and 122, which are read by hand and left out too), and the journals' own retraction and concern notices. Ordinary corrections and studies of integrity stay.
 * NICE's guidelines and their drafts were filed as policy; what they say is clinical.
 */
const hits = await sql<Hit[]>`
  SELECT a.id AS article_id, an.id AS analysis_id, a.source_id, an.category, CASE WHEN an.category = 'policy' THEN 'clinical' ELSE 'research_policy' END AS target, p.eligible, p.selected, a.title AS original, p.title
  FROM articles a JOIN sources s ON s.id = a.source_id JOIN publications p ON p.article_id = a.id
  JOIN LATERAL (
    SELECT x.id, x.relevance, x.category, x.tags, coalesce((x.output->>'promotion')::boolean, false) AS promotion
    FROM analyses x WHERE x.article_id = a.id ORDER BY x.input_revision DESC, x.id DESC LIMIT 1
  ) an ON true
  LEFT JOIN editorial_overrides o ON o.article_id = a.id
  WHERE a.duplicate_of IS NULL AND s.content_role IN ('notice', 'literature') AND an.relevance = 'pass' AND NOT an.promotion
    AND (o.fields->>'category') IS NULL
    AND ((a.source_id = 'web-nice-news' AND an.category = 'policy' AND p.title ~ '指南') OR an.category IN ('method', 'opinion') AND (a.source_id = 'rss-retraction-watch'
      OR (a.source_id = 'rss-data-colada' AND '科研诚信' = ANY(an.tags) AND a.title !~ '^.(100|107|122).')
      OR ('科研诚信' = ANY(an.tags) AND a.title ~* '^(editorial )?(expression of concern|retraction|retracted)')))
  ORDER BY a.source_id, a.published_at DESC NULLS LAST`;

const pool = await sql<{ article_id: string; source_id: string; content_role: ContentRole; category: string | null; selected: boolean }[]>`
  SELECT p.article_id, p.source_id, s.content_role, p.category, p.selected
  FROM publications p JOIN sources s ON s.id = p.source_id WHERE p.eligible ORDER BY p.source_id, p.article_id`;
const reclassified = new Map(hits.map((h) => [h.article_id, h.target]));
const leaving = pool.filter((p) => !inResearchScope(p.content_role, reclassified.get(p.article_id) ?? p.category));

const tally = (rows: typeof leaving) => {
  const out: Record<string, number> = {};
  for (const r of rows) out[`${r.content_role}/${r.category ?? "未分类"}`] = (out[`${r.content_role}/${r.category ?? "未分类"}`] ?? 0) + 1;
  return out;
};
console.log(`重新归类：科研政策与出版 ${hits.filter((h) => h.target === "research_policy").length} 条，临床 ${hits.filter((h) => h.target === "clinical").length} 条`);
for (const h of hits) console.log(`  ${h.source_id}  ${h.category} → ${h.target}${h.selected ? "  精选" : ""}  ${h.title}${h.title === h.original ? "" : `  | ${h.original.slice(0, 80)}`}`);
console.log(`内容池现有 ${pool.length} 条，退出 ${leaving.length} 条，留下 ${pool.length - leaving.length} 条`, tally(leaving));
console.log(`精选现有 ${pool.filter((p) => p.selected).length} 条，退出 ${leaving.filter((p) => p.selected).length} 条`, tally(leaving.filter((p) => p.selected)));

if (values.apply) {
  for (const h of hits) {
    await sql`
      INSERT INTO analyses (article_id, input_revision, origin, prompt_version, relevance, category, tags, subjects, title_zh, summary_zh, reason_zh, score, selected, output)
      SELECT article_id, input_revision, 'rule', ${RULE}, relevance, ${h.target}, tags, subjects, title_zh, summary_zh, reason_zh, score, selected,
             coalesce(output, '{}'::jsonb) || jsonb_build_object('reclassifiedFrom', category, 'copiedFrom', id)
      FROM analyses WHERE id = ${h.analysis_id}`;
  }
  let changed = 0;
  let removed = 0;
  let done = 0;
  const republish = async (id: string) => {
    const r = await publishArticle(id);
    if (r?.changed) changed += 1;
    if (r?.ledger === "remove") removed += 1;
    done += 1;
    if (done % 1000 === 0) console.log(`  已重算 ${done} 条`);
  };
  // Also what an interrupted run reclassified but had not published yet.
  const pending = await sql<{ id: string }[]>`
    SELECT p.article_id AS id FROM publications p JOIN analyses an ON an.article_id = p.article_id AND an.origin = 'rule' AND an.prompt_version = ${RULE}
    WHERE p.analysis_id < an.id`;
  for (const p of pending) await republish(p.id);
  for (const p of leaving) await republish(p.article_id);
  // A selected paper sat where the earliest report of its fact stood; without that report it stands on its own time.
  const moved = await sql<{ id: string }[]>`
    SELECT p.article_id AS id FROM publications p
    WHERE p.selected AND p.fact_id IS NOT NULL AND p.sort_at < p.timeline_at
      AND NOT EXISTS (SELECT 1 FROM publications o WHERE o.fact_id = p.fact_id AND o.article_id <> p.article_id AND o.eligible AND o.visibility = 'public' AND o.timeline_at = p.sort_at)`;
  for (const m of moved) await republish(m.id);
  // Every source, not only this run's: what an interrupted run or a worker already moved out is no longer listed above.
  const signals = await syncSignalKinds((await sql<{ id: string }[]>`SELECT id FROM sources`).map((s) => s.id));
  await computeHotRanking();
  await sql`INSERT INTO audit_log (actor, action, subject, reason, after) VALUES ('script', 'content.reproject', 'research-scope', ${RULE},
    ${sql.json({ reclassified: hits.map((h) => h.article_id), leftPool: leaving.length, leftSelection: removed, moved: moved.length, signals })})`;
  console.log(`已写入：重算 ${done} 条，其中 ${changed} 条有变化；撤出精选 ${removed} 条；时间线位置更新 ${moved.length} 条；热度参与方改为讨论 ${signals} 条`);
} else {
  console.log("以上是预演，没有写入；确认后加 --apply");
}
await stopBoss();
await closeDb();
