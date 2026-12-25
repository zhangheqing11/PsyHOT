// The role selection and the industry hot channel of the two-track period. Their categories are retired
// (contracts/taxonomy.ts isRetiredCategory), so even with the switch back on nothing they judged is selected,
// and the hot channel finds no candidate. The stored columns and picks stay for the old rows.
import { tag } from "./setup.ts";
import { withRoleScoring } from "./feature-flags.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { publishArticle } from "@aihot/backend/publication/publish";
import { pickIndustryHot } from "@aihot/backend/events/industry-hot";
import { ROLE_KEYS } from "@aihot/contracts/taxonomy";

const T = tag();
const SOURCE = `test-role-publication-${T}`;
const AT = new Date();
let storyId = 0;
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, content_role, tier, track, participation_mode, next_fetch_at)
    VALUES (${SOURCE}, 'Role publication test', 'rss', 'literature', 'T1', 'industry', 'editorial', '2100-01-01')`;
});
after(async () => {
  try {
    await sql`DELETE FROM articles WHERE source_id=${SOURCE}`;
    await sql`DELETE FROM facts WHERE story_id=${storyId}`;
    await sql`DELETE FROM stories WHERE id=${storyId}`;
    await sql`DELETE FROM sources WHERE id=${SOURCE}`;
  } finally {
    await stopBoss();
    await closeDb();
  }
});

let n = 0;
async function article(selectedRoles: string[]) {
  const i = n++;
  const { articleId: id } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/role-pub-${T}-${i}`, title: `Role publication ${T} ${i}`,
    bodyText: `Role material ${T} ${i} `.repeat(30), bodyStatus: "ok", via: "fetch", publishedAt: AT });
  const output = { roles: ["counselor", "school"], impact: "rule", roleScoring: {
    values: { event: "规则变化", nov: { why: "新规定", score: 3 }, cred: { why: "原文", score: 3 },
      roles: Object.fromEntries(ROLE_KEYS.map((r) => [r, { why: "依据", rel: 3, act: 3, verdict: "must" }])), primary: [] },
    roleScores: Object.fromEntries(ROLE_KEYS.map((r) => [r, 12])), selectedRoles } };
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected, output)
    VALUES (${id}, 1, 'rule', 'pass', 'policy', ${`标题 ${T} ${i}`}, ${`摘要 ${i}`}, 90, ${selectedRoles.length > 0}, ${sql.json(output as never)})`;
  await publishArticle(id, { now: AT, releasedAt: new Date(AT.getTime() - 1000) });
  return id;
}
const publication = async (id: string) => (await sql<{ eligible: boolean; selected: boolean; selected_roles: string[]; hot_pick: boolean }[]>`
  SELECT eligible, selected, selected_roles, hot_pick FROM publications WHERE article_id=${id}`)[0]!;
const OUT = { eligible: false, selected: false, selected_roles: [], hot_pick: false };

test("an item the roles selected, an editor selected or the hot channel picked stays out of the selection", () => withRoleScoring(true, async () => {
  const id = await article(["counselor"]);
  assert.deepEqual({ ...(await publication(id)) }, OUT);
  await sql`INSERT INTO industry_hot_picks (article_id, story_id, participants) VALUES (${id}, 999999, 8)`;
  await sql`INSERT INTO editorial_overrides (article_id, fields, updated_by, reason) VALUES (${id}, '{"selected":true}', 'test', 'test')`;
  await publishArticle(id);
  assert.deepEqual({ ...(await publication(id)) }, OUT);
}));

test("the industry hot channel picks nothing: neither with the switch off, nor on for a widely discussed rule", async () => {
  const [st] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at) VALUES (${randomUUID()}, ${`Story ${T}`}, ${new Date(AT.getTime() - 86400000)}) RETURNING id`;
  storyId = Number(st!.id);
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${randomUUID()}`}, ${storyId}, '规则') RETURNING id`;
  const id = await article([]);
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;
  for (let i = 0; i < 10; i++) {
    const signalId = i === 0 ? id : (await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/role-signal-${T}-${i}`,
      title: `Signal ${T} ${i}`, bodyText: `Signal ${T} ${i} `.repeat(30), bodyStatus: "ok", via: "fetch", publishedAt: AT })).articleId;
    await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
      VALUES (${storyId}, ${signalId}, ${`participant-${T}-${i}`}, ${SOURCE}, ${i === 0 ? "editorial" : "signal"}, ${new Date(AT.getTime() - 1000)})`;
  }
  for (const on of [false, true]) {
    await withRoleScoring(on, () => pickIndustryHot(AT));
    assert.equal((await sql`SELECT 1 FROM industry_hot_picks WHERE article_id=${id}`).length, 0, `switch ${on}`);
  }
  assert.deepEqual({ ...(await publication(id)) }, OUT);
});
