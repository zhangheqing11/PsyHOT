// The judging and writing steps (editorial/analyze.ts): the prefilter decides relevance, two scores
// against the tier threshold decide 精选, selected and near-selected items are written by the content
// understanding and the rest by the title/summary prompts, a structure step gives the category, subjects
// and fact. Material with only a feed summary has its page fetched first. The steps run on the models
// AIHOT assigns them (set through the environment here); every prompt in the pack renders.
import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { analyzeArticle, SCORE_SYSTEM, tierThreshold } from "@aihot/backend/editorial/analyze";
import { ProviderRejectedError } from "@aihot/backend/providers/receipts";
import { queueProcessing } from "@aihot/backend/jobs/content";
import { QUEUES, stopBoss } from "@aihot/backend/jobs/queue";
import { compactAnswerFirstSummary, enforceIdentity, parseTranslateOutput, PREFILTER_SYSTEM, thinMaterial } from "@aihot/backend/editorial/writing";
import { promptText } from "@aihot/backend/editorial/prompts";
import { SITE } from "@aihot/industry/site";
import { SELECTION } from "@aihot/industry/selection";

// Keep the legacy pipeline's complete regression suite under the rollback switch. The enabled
// academic path and its receipts are covered by academic-dims.test.ts.
SELECTION.academicDims.enabled = false;

const T = tag();
const SOURCE = `test-analyze-${T}`;
const X_SOURCE = `test-analyze-x-${T}`;

type Step = "prefilter" | "score" | "understand" | "summarize" | "structure";
interface Req { step: Step; marker: string; system: string; user: string; body: Record<string, any> }
const requests: Req[] = [];
const MARKERS = ["CLEAR", "RESCUE", "LOW", "OFFTOPIC", "BARE", "VAGUE", "THIN", "SENSITIVE", "推文", "RISK_PREFILTER", "RISK_SCORE", "RISK_UNDERSTAND", "BAD_REQUEST", "RISK_STATUS"];
const scoreAnswers: Record<string, number[]> = { CLEAR: [78, 72], RESCUE: [56, 50], LOW: [45, 40], THIN: [70, 70], SENSITIVE: [80, 80], 推文: [40, 40], BARE: [30, 34], VAGUE: [60, 62], RISK_PREFILTER: [80, 80], RISK_UNDERSTAND: [80, 80] };
const deepseekRefusal = { error: { message: "Content Exists Risk", type: "invalid_request_error" } };

const stepOf = (system: string, user: string): Step =>
  system.includes("宽召回") ? "prefilter" : system.includes("事件注意力评分器") ? "score"
  : system.includes("内容理解编辑") ? "understand" : system.includes("资料结构化助手") ? "structure"
  : user.includes("title_zh") ? "summarize" : (() => { throw new Error("unknown request"); })();

// One stub stands in for DashScope (prefilter, structure), Zhipu (score, understand) and DeepSeek (summarize).
const provider = await stub((_hit, req) => {
  const body = JSON.parse(req.body) as { messages: Array<{ role: string; content: unknown }> } & Record<string, any>;
  const system = body.messages[0]!.role === "system" ? String(body.messages[0]!.content) : "";
  const last = body.messages[body.messages.length - 1]!.content;
  const user = typeof last === "string" ? last : JSON.stringify(last);
  const step = stepOf(system, user);
  const marker = MARKERS.find((m) => user.includes(m)) ?? "";
  requests.push({ step, marker, system, user, body });
  const answer = (content: unknown) => ({ id: `stub-${requests.length}`, model: "stub", choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  if (step === "prefilter") {
    if (marker === "RISK_PREFILTER") return new Reply(400, deepseekRefusal);
    if (marker === "BAD_REQUEST") return new Reply(400, { error: { message: "Invalid request body", type: "invalid_request_error" } });
    if (marker === "RISK_STATUS") return new Reply(403, deepseekRefusal);
    return answer({ label: marker === "OFFTOPIC" || marker === "BARE" ? "BLOCK" : marker === "VAGUE" ? "UNKNOWN" : "PASS", reason: "测试" });
  }
  if (step === "score") {
    if (marker === "RISK_SCORE") return new Reply(400, deepseekRefusal);
    return answer({ attentionScore: scoreAnswers[marker]!.shift() });
  }
  if (step === "understand") {
    if (marker === "SENSITIVE") return new Reply(400, { contentFilter: [{ level: 1, role: "user" }], error: { code: "1301", message: "系统检测到输入或生成内容可能包含不安全或敏感内容" } });
    if (marker === "RISK_UNDERSTAND") return new Reply(400, { error: { message: "content exists risk", type: "invalid_request_error" } });
    return answer({ itemType: "research_finding", authorRole: "principal", tags: ["研究发现", "PTSD", "抑郁", "不存在的标签"], editorialJudgment: `理由 ${marker}`, titleZh: `理解标题 ${marker}`, summaryZh: `理解摘要 ${marker}。第二句补充一个关键数字。` });
  }
  if (step === "structure") return answer({ category: "research", tags: ["研究发现", "认知"], subjects: ["who", "unknown-co"], fact: { title: `事实 ${marker}`, subject: "某机构", action: "发表", object: "研究", occurredAt: null } });
  return answer(`title_zh: 翻译标题 ${marker}\nsummary_zh: 翻译摘要 ${marker}。第二句补充影响。`);
});
for (const env of ["DASHSCOPE_BASE_URL", "ZHIPU_BASE_URL", "DEEPSEEK_BASE_URL"]) process.env[env] = `${provider.url}/v1`;
for (const env of ["DASHSCOPE_API_KEY", "ZHIPU_API_KEY", "DEEPSEEK_API_KEY"]) process.env[env] = "test-key";
// AIHOT's own assignment of models to steps (the open-source default is one model for all of them).
Object.assign(process.env, { PREFILTER_MODEL: "qwen3.7-flash", SCORE_MODEL: "glm-5.3-flash-selection", UNDERSTAND_MODEL: "glm-5.3-flash", SUMMARIZE_MODEL: "deepseek-flash", STRUCTURE_MODEL: "qwen3.8-flash" });

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, content_role, tier, participation_mode, next_fetch_at) VALUES
    (${SOURCE}, 'Test analyze source', 'rss', 'literature', 'T1', 'editorial', '2100-01-01'),
    (${X_SOURCE}, 'Test X account', 'x_search', 'literature', 'T1', 'editorial', '2100-01-01')`;
});
after(async () => {
  await provider.close();
  await stopBoss();
  await closeDb();
});

// The tag keeps each material unique: identical input would reuse an earlier run's paid answers.
const LONG = "a lab released a model with a benchmark table and pricing details. ".repeat(8);
const article = async (marker: string, extra: Record<string, unknown> = {}) =>
  (await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/${marker}-${T}`, title: `${marker} model release ${T}`, bodyText: `${marker}: ${LONG} (${T})`,
    bodyStatus: "ok", via: "fetch", publishedAt: new Date("2026-09-28T01:02:03Z"), ...extra,
  } as never)).articleId;
const calls = (marker: string) => requests.filter((r) => r.marker === marker).map((r) => r.step);
const row = async (id: string) =>
  (await sql<{ selected: boolean; relevance: string; score: string | null; title_zh: string; reason_zh: string | null; category: string | null; tags: string[]; subjects: string[]; receipt_ids: string[]; output: Record<string, any> }[]>`
    SELECT selected, relevance, score, title_zh, reason_zh, category, tags, subjects, receipt_ids, output FROM analyses WHERE article_id = ${id} ORDER BY id DESC LIMIT 1`)[0]!;

test("every prompt in the pack renders, and the site's name replaces AIHOT's", () => {
  const dir = new URL("../industry/prompts/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".md"));
  // Every value any prompt asks for, so each renders on its own.
  const names = new Set(files.flatMap((f) => [...readFileSync(new URL(f, dir), "utf8").matchAll(/\{\{\s*([A-Za-z][\w.-]*)\s*\}\}/g)].map((m) => m[1]!)));
  const values = Object.fromEntries([...names].map((n) => [n, "x"]));
  for (const file of files) {
    const text = promptText(file.slice(0, -3), values);
    assert.ok(text.length > 20 && !/\{\{/.test(text), file);
  }
  assert.ok(PREFILTER_SYSTEM.startsWith(`为${SITE.name}做宽召回的心理学相关性预筛`));
});

test("a selected item: prefilter, two scores, the content understanding and the structure", async () => {
  assert.equal(tierThreshold("T1"), 60);
  const id = await article("CLEAR");
  const res = await analyzeArticle(id);
  assert.deepEqual([res!.output!.selected, res!.output!.score], [true, 75], "78 + 72 = 150 >= 120");
  assert.deepEqual(calls("CLEAR").sort(), ["prefilter", "score", "score", "structure", "understand"]);
  const r = await row(id);
  assert.deepEqual([r.title_zh, r.reason_zh, r.category, r.receipt_ids.length], ["理解标题 CLEAR", "理由 CLEAR", "research", 5]);
  assert.deepEqual(r.tags, ["研究发现", "创伤/PTSD", "抑郁", "WHO"], "vocabulary tags (synonyms mapped, unknown dropped) and the subject's tag");
  assert.deepEqual(r.subjects, ["who"]);
  assert.deepEqual([r.output.writer, r.output.itemType, r.output.prefilter.label, r.output.fact.title], ["understand", "research_finding", "PASS", "事实 CLEAR"]);
  const score = requests.find((q) => q.marker === "CLEAR" && q.step === "score")!;
  assert.match(score.user, /【标题】\nCLEAR model release/, "the score reads the original title, before any writing");
  assert.deepEqual([score.body.temperature, score.body.reasoning_effort, score.body.max_tokens], [1, "high", 65536]);
  const understand = requests.find((q) => q.marker === "CLEAR" && q.step === "understand")!;
  assert.ok(understand.user.startsWith("请按系统规则理解以下单篇材料，一次返回全部六个字段。"));
  assert.ok(understand.system.includes("【摘要答案前置规则") && understand.system.includes("【标题自洽规则"));
  const prefilter = requests.find((q) => q.marker === "CLEAR" && q.step === "prefilter")!;
  assert.ok(JSON.parse(prefilter.user).includes("【材料质量】"), "the material context, sent as a JSON string");
});

test("a near-selected item is written like a selected one; below the floor it is translated", async () => {
  const near = await analyzeArticle(await article("RESCUE"));
  assert.deepEqual([near!.output!.selected, near!.output!.reasonZh], [false, "理由 RESCUE"], "56 + 50 = 106 > 100");
  const lowId = await article("LOW");
  const low = await analyzeArticle(lowId);
  assert.deepEqual([low!.output!.selected, low!.output!.titleZh, low!.output!.reasonZh], [false, "翻译标题 LOW", null]);
  assert.deepEqual(calls("LOW").sort(), ["prefilter", "score", "score", "structure", "summarize"]);
  const summarize = requests.find((q) => q.marker === "LOW" && q.step === "summarize")!;
  assert.equal(summarize.body.messages.length, 1, "the title/summary prompt is one user message");
  assert.equal(summarize.body.response_format, undefined, "answered in its own text format");
  assert.deepEqual((await row(lowId)).tags, ["研究发现", "认知", "WHO"], "structure tags");
});

test("the prefilter's BLOCK stops everything; UNKNOWN goes on like PASS", async () => {
  const off = await analyzeArticle(await article("OFFTOPIC"));
  assert.deepEqual([off!.output!.relevance, off!.output!.selected], ["block", false]);
  assert.deepEqual(calls("OFFTOPIC"), ["prefilter"]);
  // An UNKNOWN with material is judged and written like a PASS, up to 精选 (60 + 62 ≥ 2 × 60).
  const vagueId = await article("VAGUE");
  const vague = await analyzeArticle(vagueId);
  assert.deepEqual([vague!.output!.relevance, vague!.output!.selected, vague!.output!.titleZh], ["pass", true, "理解标题 VAGUE"]);
  assert.equal((await row(vagueId)).output.prefilter.label, "UNKNOWN", "the prefilter's own answer stays on record");
  // Nothing but a title and no page to fetch: the BLOCK counts as UNKNOWN, but a title is not scored
  // or written up, so it waits for material instead of being published.
  const bare = await analyzeArticle(await article("BARE", { bodyText: null, excerpt: null, bodyStatus: "none" }));
  assert.deepEqual([bare!.output!.relevance, bare!.output!.selected, bare!.output!.score], ["unknown", false, null]);
  assert.deepEqual(calls("BARE"), ["prefilter"]);
});

test("a DeepSeek content-filter refusal in the prefilter becomes UNKNOWN and continues through scoring", async () => {
  const id = await article("RISK_PREFILTER");
  const result = await analyzeArticle(id);
  assert.deepEqual([result!.output!.relevance, result!.output!.selected, result!.output!.score], ["pass", true, 80]);
  const r = await row(id);
  assert.deepEqual(r.output.prefilter, { label: "UNKNOWN", reason: "模型内容安全拒绝" });
  assert.deepEqual(calls("RISK_PREFILTER").sort(), ["prefilter", "score", "score", "structure", "understand"]);
  const [state] = await sql`SELECT processing_state, processing_error FROM articles WHERE id = ${id}`;
  assert.deepEqual([state!.processing_state, state!.processing_error], ["analyzed", null]);
  assert.equal(result!.reused, false);
  assert.equal(result!.receiptIds.length, 4, "only the successful steps' receipts are linked and completed");
  assert.ok(result!.receiptIds.every((id) => typeof id === "number"));
  assert.deepEqual(r.receipt_ids, result!.receiptIds);
  const [refusal] = await sql`SELECT status, error FROM receipts WHERE purpose = 'prefilter_article' AND subject = ${`article:${id}@1`}`;
  assert.equal(refusal!.status, "failed", "the rejected request's receipt remains failed");
  assert.match(refusal!.error, /HTTP 400:.*Content Exists Risk/);
});

test("a DeepSeek content-filter refusal in scoring is recorded as refused without failing the article", async () => {
  const id = await article("RISK_SCORE");
  const result = await analyzeArticle(id);
  assert.deepEqual([result!.output!.scoreRefused, result!.output!.selected, result!.output!.score], [true, false, null]);
  const r = await row(id);
  assert.equal(r.output.scoreRefused, true);
  assert.deepEqual(calls("RISK_SCORE").sort(), ["prefilter", "score", "structure", "summarize"]);
  const [state] = await sql`SELECT processing_state, processing_error FROM articles WHERE id = ${id}`;
  assert.deepEqual([state!.processing_state, state!.processing_error], ["analyzed", null]);
});

test("an ordinary HTTP 400 still rejects analysis instead of becoming UNKNOWN", async () => {
  const id = await article("BAD_REQUEST");
  await assert.rejects(analyzeArticle(id), (error: unknown) => {
    assert.ok(error instanceof ProviderRejectedError);
    assert.equal(error.status, 400);
    assert.equal(error.retryable, false);
    assert.match(error.message, /Invalid request body/);
    return true;
  });
  assert.deepEqual(calls("BAD_REQUEST"), ["prefilter"]);
  assert.equal(await row(id), undefined, "no analysis is committed");
});

test("DeepSeek's content-risk wording on a non-400 response is not a content-filter fallback", async () => {
  const id = await article("RISK_STATUS");
  await assert.rejects(analyzeArticle(id), (error: unknown) => error instanceof ProviderRejectedError && error.status === 403 && !error.retryable);
  assert.deepEqual(calls("RISK_STATUS"), ["prefilter"]);
});

test("a journal feed's metadata is no abstract: only the prefilter runs and nothing is published", async () => {
  const meta = `Publication date: Available online 2 October 2026 Source: Clinical Psychology Review Author(s): A. Author, B. Author (${T} META)`;
  const res = await analyzeArticle(await article("CLEAR", { url: `https://example.com/meta-${T}`, title: `CLEAR meta only ${T}`, bodyText: null, excerpt: meta, bodyStatus: "unconfirmed" }));
  assert.deepEqual([res!.output!.relevance, res!.output!.selected, res!.output!.score, res!.output!.summaryZh], ["unknown", false, null, ""]);
  const id = res!.analysisId;
  assert.ok(id, "the judgement is recorded, to be redone when an abstract arrives");
});

test("thin material: feed metadata, a citation line or a lone dot; an abstract sentence is enough", () => {
  const thin = (excerpt: string | null, bodyText: string | null = null) => thinMaterial({ excerpt, bodyText } as never);
  assert.equal(thin("Publication date: November 2026 Source: Behaviour Research and Therapy, Volume 206 Author(s): S. Azevedo, R. A. Bryant"), true);
  assert.equal(thin("World Psychiatry, Volume 25, Issue 3, Page 386-387, October 2026."), true);
  assert.equal(thin("."), true);
  assert.equal(thin(null), true);
  assert.equal(thin("This cohort study investigates changes in the genetic risk profile of individuals diagnosed with autism spectrum disorder over years."), false);
  assert.equal(thin(null, "A full body text."), false);
});

test("a feed summary alone: the article page is fetched first, then the whole article is judged", async () => {
  const id = await article("THIN", { bodyText: null, bodyStatus: "pending", excerpt: `THIN: a short feed summary (${T}).` });
  // The queue sends it to extraction although its source does not ask for full text (the safety net
  // does the same after a failed fetch, so extraction failures add up to "unconfirmed" and end).
  await queueProcessing(id);
  const [job] = await sql<{ name: string }[]>`SELECT name FROM pgboss.job WHERE data->>'articleId' = ${id}`;
  assert.equal(job?.name, QUEUES.extractBody);
  const first = await analyzeArticle(id);
  assert.deepEqual([first!.needsBody, first!.output], [true, null]);
  assert.deepEqual(calls("THIN"), [], "no model call before the page");
  assert.equal((await sql`SELECT 1 FROM analyses WHERE article_id = ${id}`).length, 0, "nothing committed");
  // What extraction does: the body lands as a new revision.
  await sql`UPDATE articles SET body_text = ${`THIN: ${LONG} (${T}) full page`}, body_status = 'ok', revision = revision + 1 WHERE id = ${id}`;
  const second = await analyzeArticle(id);
  assert.deepEqual([second!.needsBody ?? false, second!.output!.selected], [false, true]);
});

test("a short post in Chinese is its own copy; a content-filter refusal is translated instead", async () => {
  // The tag rides as a hashtag, which the language check strips.
  const text = `推文：今天把智能体接进了工作流，效果不错。#t${T}`;
  const { articleId } = await upsertMaterial({
    sourceId: X_SOURCE, url: `https://x.com/test/status/1${Date.now()}`, title: text, via: "fetch", publishedAt: new Date(),
    xPost: { tweetId: `1${Date.now()}`, authorName: "测试", handle: "test", text },
  });
  const post = await analyzeArticle(articleId);
  assert.deepEqual([post!.output!.titleZh, post!.output!.summaryZh], [text, text]);
  assert.ok(!calls("推文").includes("summarize"), "no translation call");
  const sensitive = await analyzeArticle(await article("SENSITIVE"));
  assert.deepEqual([sensitive!.output!.selected, sensitive!.output!.titleZh], [true, "翻译标题 SENSITIVE"]);
  assert.deepEqual(calls("SENSITIVE").filter((s) => s === "understand" || s === "summarize"), ["understand", "summarize"]);
});

test("a DeepSeek content-filter refusal in understanding uses the existing translation fallback case-insensitively", async () => {
  const result = await analyzeArticle(await article("RISK_UNDERSTAND"));
  assert.deepEqual([result!.output!.selected, result!.output!.titleZh], [true, "翻译标题 RISK_UNDERSTAND"]);
  assert.deepEqual(calls("RISK_UNDERSTAND").filter((s) => s === "understand" || s === "summarize"), ["understand", "summarize"]);
});

test("guards: a company the input does not name is not written in; long summaries are cut at sentences", () => {
  const input = { title: "某研究团队发表睡眠与情绪研究", text: "某研究团队发表了一项睡眠与情绪的研究，样本量和效应量都有说明。", sourceKind: "rss" };
  const guarded = enforceIdentity(input, { titleZh: "哈佛研究发现睡眠影响情绪", summaryZh: "某研究团队发表睡眠与情绪研究。" });
  assert.deepEqual([guarded.titleZh, guarded.summaryZh, guarded.identityGuard.outcome], ["某研究团队发表睡眠与情绪研究", "某研究团队发表睡眠与情绪研究。", "fallback"]);
  // The identity lexicon: a Chinese rendering of an institution the input names in English is no invention.
  const harvard = { title: "Harvard study links sleep to mood", text: "Harvard researchers reported a sleep and mood study with effect sizes.", sourceKind: "rss" };
  assert.equal(enforceIdentity(harvard, { titleZh: "哈佛研究发现睡眠与情绪有关", summaryZh: "哈佛大学研究者报告了睡眠与情绪的研究。" }).identityGuard.outcome, "pass");
  const long = "第一句交代了谁做了什么以及关键结果，这一句本身已经足够说明核心事件的来龙去脉。".repeat(3) + "第二句补充数字。".repeat(20);
  assert.ok(compactAnswerFirstSummary(long).length <= 190);
  assert.deepEqual(parseTranslateOutput("title_zh: 标题\nsummary_zh: 第一句。\n第二句。"), { titleZh: "标题", summaryZh: "第一句。\n第二句。", bodyZh: "" });
  assert.equal(parseTranslateOutput("title_zh: 标题\nbody_zh: 我们懂你。\n\n来源：X：PixVerse (@PixVerse)").bodyZh, "我们懂你。", "a repeated prompt line is dropped");
});

test("analysing the same revision again reuses every paid answer", async () => {
  scoreAnswers.CLEAR = [80, 70];
  const id = await article("CLEAR", { url: `https://example.com/CLEAR-again-${T}`, title: `CLEAR model release again ${T}` });
  const first = await analyzeArticle(id);
  assert.equal(first!.reused, false);
  const hits = provider.hits();
  const again = await analyzeArticle(id);
  assert.equal(provider.hits(), hits, "no new requests");
  assert.deepEqual([again!.reused, again!.receiptIds], [true, first!.receiptIds]);
});
