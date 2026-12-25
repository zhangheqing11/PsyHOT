// The research scope (publication/rules.ts inResearchScope) end to end, on real samples: coverage of papers
// (WeChat accounts, media) is stored but judged by no model and never listed; an official notice is listed
// only as a research rule or a guideline, and what is left out is not scored; research integrity and
// publishing rules are their own category. Then the exits' category lists and old addresses, and the
// one-time script that moves the stored site into the scope.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { STRUCTURE_SYSTEM } from "@aihot/backend/editorial/analyze";
import { processArticle, queueProcessing, requeueFailed, sweepUnprocessed } from "@aihot/backend/jobs/content";
import { getBoss, QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { labelCandidates } from "@aihot/backend/admin/labels";
import { rerun } from "@aihot/backend/admin/content";
import { loadPool } from "@aihot/backend/publication/pool";
import { publishArticle } from "@aihot/backend/publication/publish";
import { agentGuide } from "@aihot/backend/publication/agent";
import { SKILL_PATH } from "@aihot/backend/publication/skill";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag();
const WECHAT = `test-scope-wechat-${T}`;
const NOTICE = `test-scope-notice-${T}`;
const JOURNAL = `test-scope-journal-${T}`;
const WATCH = "rss-retraction-watch";
const COLADA = "rss-data-colada";
const NICE = "web-nice-news";

// What the structure step answers for each sample.
const CATEGORY: Record<string, string> = { FDA: "policy", FINANCING: "industry", NICE: "clinical", NIHPREPRINT: "research_policy", RETRACTION: "research_policy", WECHAT2024: "review" };
const steps: Array<{ step: string; marker: string }> = [];
const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body) as { messages: Array<{ role: string; content: unknown }> };
  const system = body.messages[0]!.role === "system" ? String(body.messages[0]!.content) : "";
  const last = body.messages.at(-1)!.content;
  const user = typeof last === "string" ? last : JSON.stringify(last);
  const marker = Object.keys(CATEGORY).find((m) => user.includes(m)) ?? "";
  const step = system.includes('"sig"') ? "dims" : system.includes("宽召回") ? "prefilter" : system.includes("事件注意力评分器") ? "score"
    : system.includes("内容理解编辑") ? "understand" : system.includes("资料结构化助手") ? "structure" : "summarize";
  steps.push({ step, marker });
  const answer = (content: unknown) => ({ id: `scope-${T}-${steps.length}`, model: "stub", choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  if (step === "prefilter") return answer({ label: "PASS", reason: "测试" });
  if (step === "score") return answer({ attentionScore: 90 });
  if (step === "dims") return answer({ event: "事件", contentType: "policy_or_event", ...Object.fromEntries(["sig", "nov", "cred", "reson", "act"].map((axis) => [axis, { why: "依据", score: 4 }])) });
  if (step === "understand") return answer({ itemType: "policy_event", authorRole: "principal", tags: ["科研诚信"], editorialJudgment: `理由 ${marker}`, titleZh: `标题 ${marker}`, summaryZh: `摘要 ${marker}。第二句。` });
  if (step === "structure") return answer({ category: CATEGORY[marker], tags: ["科研诚信"], subjects: [], fact: { title: `事实 ${marker}`, subject: "某机构", action: "发布", object: "规定", occurredAt: null } });
  return answer(`title_zh: 标题 ${marker}\nsummary_zh: 摘要 ${marker}。第二句。`);
});
for (const env of ["DASHSCOPE_BASE_URL", "ZHIPU_BASE_URL", "DEEPSEEK_BASE_URL", "LLM_BASE_URL"]) process.env[env] = `${provider.url}/v1`;
for (const env of ["DASHSCOPE_API_KEY", "ZHIPU_API_KEY", "DEEPSEEK_API_KEY", "LLM_API_KEY"]) process.env[env] = "test-key";
process.env.LLM_MODEL = "stub";

const app = await buildApp();
let ip = 0;
const get = async (url: string) => {
  const res = await app.inject({ url, headers: { "x-real-ip": `10.8.0.${++ip}` } });
  return { status: res.statusCode, body: res.body };
};

let created: string[] = [];
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, content_role, tier, participation_mode, track, next_fetch_at, config) VALUES
    (${WECHAT}, 'Test account', 'external', 'coverage', 'T1', 'editorial', 'mixed', '2100-01-01', '{}'),
    (${NOTICE}, 'Test agency', 'rss', 'notice', 'T1', 'editorial', 'industry', '2100-01-01', '{}'),
    (${JOURNAL}, 'Test journal', 'rss', 'literature', 'T1', 'editorial', 'academic', '2100-01-01', '{}')`;
  created = (await sql<{ id: string }[]>`
    INSERT INTO sources (id, name, kind, content_role, tier, participation_mode, track, next_fetch_at) VALUES
      (${WATCH}, 'Retraction Watch', 'rss', 'notice', 'T1', 'editorial', 'academic', '2100-01-01'),
      (${COLADA}, 'Data Colada', 'rss', 'literature', 'T1', 'editorial', 'academic', '2100-01-01'),
      (${NICE}, 'NICE', 'web_list', 'notice', 'T1', 'editorial', 'industry', '2100-01-01')
    ON CONFLICT (id) DO NOTHING RETURNING id`).map((r) => r.id);
});
after(async () => {
  await sql`DELETE FROM articles WHERE url LIKE ${`https://example.com/scope-${T}-%`}`;
  await sql`DELETE FROM sources WHERE id = ANY(${[WECHAT, NOTICE, JOURNAL, ...created]}::text[])`;
  await provider.close();
  await app.close();
  await stopBoss();
  await closeDb();
});

const LONG = "what was announced, by whom, and what changes for the people it concerns. ".repeat(8);
let n = 0;
const article = async (sourceId: string, marker: string, extra: Record<string, unknown> = {}) =>
  (await upsertMaterial({
    sourceId, url: `https://example.com/scope-${T}-${++n}`, title: `${marker} ${T}`, bodyText: `${marker}: ${LONG} (${T})`,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date(Date.now() - 3600_000), ...extra,
  } as never)).articleId;
/** A judgement stored before the change, with its publication as it stood then. */
const judged = async (id: string, category: string, extra: { title?: string; tags?: string[]; selected?: boolean } = {}) => {
  const [an] = await sql<{ id: number }[]>`
    INSERT INTO analyses (article_id, input_revision, origin, relevance, category, tags, title_zh, summary_zh, reason_zh, score, selected, output)
    VALUES (${id}, 1, 'model', 'pass', ${category}, ${extra.tags ?? []}, ${extra.title ?? `旧标题 ${id}`}, '旧摘要。', '旧理由', 88, ${extra.selected ?? true}, '{"kept": 1}') RETURNING id`;
  return an!.id;
};
const state = async (id: string) => (await sql<{ eligible: boolean; selected: boolean; visibility: string; category: string | null; processing_state: string; jobs: number }[]>`
  SELECT p.eligible, p.selected, p.visibility, p.category, a.processing_state,
         (SELECT count(*)::int FROM pgboss.job j WHERE j.name = ${QUEUES.group} AND j.singleton_key = a.id) AS jobs
  FROM articles a JOIN publications p ON p.article_id = a.id WHERE a.id = ${id}`)[0]!;
const calls = (marker: string) => steps.filter((s) => s.marker === marker).map((s) => s.step);

test("coverage keeps its text and page, but no model judges it and it is never listed", async () => {
  await getBoss();
  // 2026-12-15: an account's post about a meta-analysis from 2024 had been selected as news of the day.
  const id = await article(WECHAT, "WECHAT2024");
  assert.deepEqual(await processArticle(id), { state: "skipped" });
  assert.deepEqual(await processArticle(id, { attemptTag: "admin:manual-1" }), { state: "skipped" }, "nor when an editor asks for it to be judged again");
  assert.deepEqual(calls("WECHAT2024"), []);
  assert.deepEqual({ ...(await state(id)) }, { eligible: false, selected: false, visibility: "public", category: null, processing_state: "skipped", jobs: 0 });
  assert.equal((await get(`/api/site/items/${id}`)).status, 200, "its page still opens");

  // Selected before the change: the same judgement no longer lists it.
  await judged(id, "review");
  await publishArticle(id);
  assert.deepEqual([(await state(id)).eligible, (await state(id)).selected], [false, false]);

  // The full text is still fetched when the listing has only a title.
  await sql`UPDATE sources SET config = '{"fetchPublicContent": true}' WHERE id = ${WECHAT}`;
  const bare = await article(WECHAT, "WECHAT2024 bare", { bodyText: null, bodyStatus: "pending" });
  await queueProcessing(bare);
  assert.equal((await sql`SELECT 1 FROM pgboss.job WHERE name = ${QUEUES.extractBody} AND singleton_key = ${bare}`).length, 1);
});

test("settled coverage is not picked up again: the safety net, the bulk requeue and the labels leave it", async () => {
  const id = await article(WECHAT, "WECHAT2024 settled");
  await processArticle(id);
  await sql`UPDATE articles SET created_at = now() - interval '1 hour' WHERE id = ${id}`;
  const queued = async () => (await sql`SELECT 1 FROM pgboss.job WHERE singleton_key = ${id}`).length;
  await sweepUnprocessed();
  await requeueFailed(null);
  assert.equal(await queued(), 0);
  await judged(id, "review");
  assert.ok(!(await labelCandidates(new Date(Date.now() - 86400_000), new Date(Date.now() + 1000))).some((c) => c.id === id));
  // An explicit re-evaluation runs the job, which settles it the same way.
  await rerun(id, "analyze", `scope-${T}`, "test");
  assert.equal(await queued() + (await sql`SELECT 1 FROM pgboss.job WHERE singleton_key LIKE ${`manual:analyze:${id}:%`}`).length, 1);
  await processArticle(id, { attemptTag: `admin:scope-${T}` });
  assert.equal((await state(id)).processing_state, "skipped");
  assert.deepEqual(calls("WECHAT2024"), []);
});

test("a notice outside research rules and guidelines is understood, recorded with the reason, and neither scored nor listed", async () => {
  for (const marker of ["FDA", "FINANCING"]) {
    const id = await article(NOTICE, marker);
    await processArticle(id);
    assert.deepEqual(calls(marker), ["prefilter", "structure"], marker);
    const s = await state(id);
    assert.deepEqual([s.eligible, s.selected, s.jobs], [false, false, 0], marker);
    const [an] = await sql<{ category: string; score: string | null; selected: boolean; output: Record<string, unknown>; receipt_ids: string[] }[]>`
      SELECT category, score, selected, output, receipt_ids FROM analyses WHERE article_id = ${id}`;
    assert.deepEqual([an!.category, an!.score, an!.selected, an!.output.outOfScope], [CATEGORY[marker], null, false, true]);
    assert.equal(an!.receipt_ids.length, 2, "both paid steps are traceable");
  }
});

test("a guideline and a research rule from an agency are judged like any paper and listed", async () => {
  for (const marker of ["NICE", "NIHPREPRINT"]) {
    const id = await article(NOTICE, marker);
    await processArticle(id);
    const s = await state(id);
    assert.deepEqual([s.eligible, s.category, s.jobs], [true, CATEGORY[marker], 1], marker);
    assert.ok(calls(marker).some((x) => x === "score" || x === "dims"), marker);
    const [an] = await sql<{ score: string | null; output: Record<string, unknown> }[]>`SELECT score, output FROM analyses WHERE article_id = ${id}`;
    assert.ok(an!.score !== null && !Object.hasOwn(an!.output, "outOfScope"));
  }
  // Listed once its release gate opens.
  const policy = await loadPool({ channel: "all", category: "research_policy", tag: null, now: new Date(Date.now() + 3600_000) });
  assert.equal(policy.items.filter((i) => i.title.includes("NIHPREPRINT")).length, 1);
});

test("Retraction Watch's report of a retraction is research policy, and listed", async () => {
  const id = await article(WATCH, "RETRACTION");
  await processArticle(id);
  const s = await state(id);
  assert.deepEqual([s.eligible, s.category], [true, "research_policy"]);
});

test("the structure prompt offers every category with its guide, and counts them itself", () => {
  for (const c of CATEGORIES) assert.ok(STRUCTURE_SYSTEM.includes(c.guide), c.key);
  assert.ok(STRUCTURE_SYSTEM.includes("research_policy"));
  assert.ok(!STRUCTURE_SYSTEM.includes("{{"));
});

test("every exit offers the research categories only; addresses of retired ones answer without an error", async () => {
  const OPEN = ["research", "review", "clinical", "method", "opinion", "research_policy"];
  const RETIRED = ["industry", "policy", "profession", "digital"];
  const legacy = await article(NOTICE, "FDA legacy");
  await judged(legacy, "policy", { title: `旧政策条目 ${T}` });
  await publishArticle(legacy);
  const paper = await article(JOURNAL, "paper");
  await judged(paper, "research");
  await publishArticle(paper, { releasedAt: new Date(Date.now() - 60_000) });

  for (const key of OPEN) {
    assert.equal((await get(`/api/site/pool?category=${key}`)).status, 200, key);
    assert.equal((await get(`/api/v1/items?category=${key}`)).status, 200, key);
    assert.equal((await get(`/feed/category/${key}.xml`)).status, 200, key);
  }
  for (const key of RETIRED) {
    for (const path of ["pool", "timeline"]) {
      const res = await get(`/api/site/${path}?category=${key}`);
      assert.equal(res.status, 200, key);
      const body = JSON.parse(res.body);
      assert.deepEqual(path === "pool" ? body.items : body.cards, [], `${key}: an old bookmark opens an empty list`);
    }
    const v1 = await get(`/api/v1/items?category=${key}`);
    assert.deepEqual([v1.status, JSON.parse(v1.body).items], [200, []], `${key}: a client asking for it goes on working`);
    for (const path of ["/feed", "/feed/full"]) {
      const feed = await get(`${path}/category/${key}.xml`);
      assert.equal(feed.status, 200, key);
      assert.doesNotMatch(feed.body, /<item>/, `${key}: a subscription stays valid, and empty`);
    }
  }
  // The track and role filters are gone: the site reads such an address as the plain list.
  const plain = JSON.parse((await get("/api/site/pool")).body).items.map((i: { id: string }) => i.id);
  assert.ok(plain.includes(paper) && !plain.includes(legacy));
  for (const q of ["track=industry", "track=academic", "role=counselor"]) {
    const res = await get(`/api/site/pool?${q}`);
    assert.equal(res.status, 200, q);
    assert.deepEqual(JSON.parse(res.body).items.map((i: { id: string }) => i.id), plain, q);
    assert.equal((await get(`/api/site/timeline?${q}`)).status, 200, q);
  }
  assert.equal((await get("/feed/track/academic.xml")).status, 200, "a reader subscribed to it keeps the main feed");
  const industry = await get("/feed/track/industry.xml");
  assert.equal(industry.status, 200);
  assert.doesNotMatch(industry.body, /<item>/);
  assert.equal((await get("/api/v1/items?category=nonsense")).status, 400);
  assert.equal((await get(`/api/site/items/${legacy}`)).status, 200, "the item's own page still opens");

  const skill = await get(`${SKILL_PATH}/SKILL.md`);
  assert.equal(skill.status, 200);
  assert.ok(skill.body.includes("科研政策与出版"));
  assert.ok(agentGuide().includes("research_policy"));
  for (const text of [agentGuide(), skill.body]) {
    assert.doesNotMatch(text, /研究与行业资讯/);
    assert.doesNotMatch(text, /学界|业界|机构与市场|执业与学会/);
  }
  const res = await app.inject({
    method: "POST", url: "/api/mcp", headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  const rpc = JSON.parse(res.body.includes("data:") ? res.body.split("\n").find((l) => l.startsWith("data:"))!.slice(5) : res.body);
  const tools = rpc.result.tools as Array<{ inputSchema: { properties: Record<string, { enum?: string[] }> } }>;
  const withCategory = tools.filter((t) => t.inputSchema.properties.category);
  assert.ok(withCategory.length >= 2);
  for (const t of withCategory) assert.deepEqual([...t.inputSchema.properties.category!.enum!].sort(), [...OPEN].sort());
  assert.ok(tools.every((t) => !("track" in t.inputSchema.properties) && !("role" in t.inputSchema.properties)));
});

test("the move script: a dry run writes nothing; --apply files, withdraws and can be run again", async () => {
  const script = (...args: string[]) => execFileSync(process.execPath, ["scripts/reproject-research.ts", ...args], { encoding: "utf8", env: { ...process.env, MODEL_CALLS_ENABLED: "false" } });
  const old = async (source: string, category: string, title: string, tags: string[] = []) => {
    const id = await article(source, "OLD", { title });
    await judged(id, category, { tags, title: `${title}（旧）` });
    await publishArticle(id, { releasedAt: new Date(Date.now() - 60_000) });
    return id;
  };
  const watch = await old(WATCH, "method", `Journal retracts paper ${T}`);
  const colada = await old(COLADA, "opinion", `[109] Clusterfake ${T}`, ["科研诚信"]);
  const stats = await old(COLADA, "method", `[99] Interactions in R ${T}`);
  const concern = await old(JOURNAL, "method", `Expression of Concern: a paper ${T}`, ["科研诚信"]);
  const study = await old(JOURNAL, "method", `How often are papers retracted ${T}`, ["科研诚信"]);
  const manual = await old(WATCH, "method", `Kept by an editor ${T}`);
  await sql`INSERT INTO editorial_overrides (article_id, fields, reason) VALUES (${manual}, '{"category": "opinion"}', 'test')`;
  await publishArticle(manual);
  // Listed under the earlier rules, which let any relevant item of these sources in.
  const account = await old(WECHAT, "review", `账号解读 ${T}`);
  const approval = await old(NOTICE, "policy", `FDA approval ${T}`);
  const guideline = await old(NICE, "policy", `指南草案：识别强迫症 ${T}`);
  const funding = await old(NICE, "policy", `NICE 公布年度预算 ${T}`);
  await sql`UPDATE publications SET eligible = true, selected = true WHERE article_id IN ${sql([account, approval, funding, guideline])}`;
  for (const id of [account, approval, funding, guideline]) await sql`INSERT INTO selected_state (article_id, in_set, last_seq) VALUES (${id}, true, 0) ON CONFLICT (article_id) DO UPDATE SET in_set = true`;
  const all = [guideline, funding, watch, colada, stats, concern, study, manual, account, approval];
  const snapshot = async () => ({
    analyses: (await sql`SELECT id FROM analyses WHERE article_id IN ${sql(all)}`).length,
    publications: Object.fromEntries((await sql<{ article_id: string; category: string; eligible: boolean; selected: boolean }[]>`
      SELECT article_id, category, eligible, selected FROM publications WHERE article_id IN ${sql(all)}`).map((r) => [r.article_id, [r.category, r.eligible, r.selected]])),
    ledger: (await sql`SELECT seq FROM selected_ledger WHERE article_id IN ${sql(all)}`).length,
  });

  const before = await snapshot();
  const dry = script();
  assert.match(dry, /预演/);
  assert.ok(dry.includes(`Journal retracts paper ${T}`) && !dry.includes(`Interactions in R ${T}`));
  assert.deepEqual(await snapshot(), before);

  const reports = async () => (await sql`SELECT md5(string_agg(content::text, '' ORDER BY id)) AS h FROM reports`)[0]!.h;
  const reportsBefore = await reports();
  script("--apply");
  const moved = await snapshot();
  for (const id of [watch, colada, concern]) assert.deepEqual(moved.publications[id], ["research_policy", true, true]);
  for (const id of [account, approval]) assert.deepEqual(moved.publications[id]!.slice(1), [false, false]);
  assert.deepEqual(moved.publications[guideline], ["clinical", true, true], "a NICE guideline is clinical");
  assert.equal(moved.publications[funding]![1], false);
  assert.equal(moved.publications[stats]![0], "method");
  assert.deepEqual(moved.publications[study], before.publications[study], "a study of retractions stays a study");
  assert.deepEqual(moved.publications[manual]![0], "opinion", "an editor's own category stands");
  const removed = await sql<{ article_id: string }[]>`SELECT article_id FROM selected_ledger WHERE op = 'remove' AND article_id IN ${sql(all)}`;
  assert.deepEqual(removed.map((r) => r.article_id).sort(), [account, approval, funding].sort(), "readers in sync are told what left the selection");
  const [filed] = await sql<{ origin: string; score: string; title_zh: string; output: Record<string, unknown> }[]>`
    SELECT origin, score, title_zh, output FROM analyses WHERE article_id = ${watch} ORDER BY id DESC LIMIT 1`;
  assert.deepEqual([filed!.origin, Number(filed!.score), filed!.output.reclassifiedFrom, filed!.output.kept], ["rule", 88, "method", 1]);
  assert.equal(moved.analyses, before.analyses + 4, "the old judgements stay");
  assert.equal(await reports(), reportsBefore);

  script("--apply");
  assert.deepEqual(await snapshot(), moved, "running it again changes nothing");
  // Stopped after filing, before publishing: the next run finishes it.
  await sql`UPDATE publications SET category = 'method', analysis_id = (SELECT min(id) FROM analyses WHERE article_id = ${watch}) WHERE article_id = ${watch}`;
  script("--apply");
  assert.deepEqual(await snapshot(), moved);
});
