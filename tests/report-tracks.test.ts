// Reports for one reader, a researcher: a daily is one set of sections in category order with one lead, a
// week or month one set of themes with one overview. Issues of the two-track period (a lead, sections
// and an overview per side) and older ones still open whole.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { dailyEmail } from "@aihot/backend/notify/email-render";
import { loadReport } from "@aihot/backend/publication/reports";
import { publishArticle } from "@aihot/backend/publication/publish";
import { composeDaily, composeWeekly } from "@aihot/backend/reports/compose";

const T = tag();
const SOURCE = `test-report-tracks-${T}`;
const DAILY = "2020-03-02";
const WEEK = "2020-W09"; // 2020-02-24 to 2020-03-01
const EMPTY_DAILY = "2020-03-05";
const TWO_TRACK_DAILY = "2020-03-04";
const LEGACY_DAILY = "2020-03-03";
const TWO_TRACK_WEEK = "2020-W07";
const LEGACY_WEEK = "2020-W08";
const prompts: Array<{ system: string; user: string }> = [];
const provider = await stub((hit, req) => {
  const messages = JSON.parse(req.body).messages as Array<{ role: string; content: string }>;
  const system = messages[0]!.content;
  const user = messages[1]!.content;
  prompts.push({ system, user });
  let content: unknown;
  if (system.includes("日报主编")) {
    content = { title: "今日头条", leadParagraph: "今天的一段导语。", highlights: [2, 1, 99] };
  } else {
    content = {
      headline: "本周主线",
      overview: "2020-02-24 至 2020-03-01，本周总述。",
      themes: [{ heading: "主题一", summary: "主题一的概述。", refs: [1, 2] }, { heading: "主题二", summary: "主题二的概述。", refs: [3, 99] }],
    };
  }
  return { id: `report-tracks-${T}-${hit}`, choices: [{ message: { content: JSON.stringify(content) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
});
process.env.DEEPSEEK_BASE_URL = `${provider.url}/v1`;
process.env.DEEPSEEK_API_KEY = "test-key";

before(async () => {
  // Items of an earlier run would fall in the same days.
  await sql`UPDATE publications SET selected = false WHERE source_id LIKE 'test-report-tracks-%'`;
  await sql`INSERT INTO sources (id, name, kind, content_role, tier, participation_mode, next_fetch_at) VALUES (${SOURCE}, 'Report tracks test', 'rss', 'literature', 'T1', 'editorial', '2100-01-01')`;
});
after(async () => {
  await sql`DELETE FROM reports WHERE (kind = 'daily' AND key IN (${DAILY}, ${LEGACY_DAILY}, ${TWO_TRACK_DAILY}, ${EMPTY_DAILY})) OR (kind = 'weekly' AND key IN (${WEEK}, ${LEGACY_WEEK}, ${TWO_TRACK_WEEK}))`;
  await provider.close();
  await stopBoss();
  await closeDb();
});

async function selected(label: string, category: string, score: number): Promise<string> {
  const at = new Date("2020-03-01T12:00:00Z");
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/report-tracks-${T}-${label}`, title: `Report tracks ${label}`, bodyText: `Report tracks ${label} body`,
    bodyStatus: "ok", publishedAt: at, discoveredAt: at, via: "fetch",
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', ${category}, ${`标题 ${label}-${T}`}, ${`摘要 ${label}`}, ${score}, true)`;
  await publishArticle(articleId, { now: at, releasedAt: at });
  return articleId;
}

const ids: Record<string, string> = {};
const store = (kind: "daily" | "weekly", key: string, content: Record<string, unknown>) => sql`
  INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, model, origin)
  VALUES (${kind}, ${key}, now() - interval '1 day', now(), ${sql.json(content as never)}, now(), 'test', 'model')`;
const citation = (itemId: string) => ({ itemId, title: `旧 ${itemId}`, summary: "s", sourceName: "x", sourceUrl: "https://example.com/x", sourceId: SOURCE, firstParty: false, role: null, storyPublicId: null, publishedAt: null });

test("a daily is one set of sections in category order, with one lead from one model call", async () => {
  // Nine research items: eight in the section, one over as a flash.
  for (let i = 1; i <= 9; i++) ids[`r${i}`] = await selected(`r${i}`, "research", 90 - i);
  ids.o1 = await selected("o1", "opinion", 70);
  ids.g1 = await selected("g1", "research_policy", 95); // the day's top story
  ids.c1 = await selected("c1", "clinical", 60);
  // Stored before the scope narrowed: a retired category takes no place in an issue.
  ids.p1 = await selected("p1", "policy", 99);
  await sql`UPDATE publications SET eligible = true, selected = true WHERE article_id = ${ids.p1}`;
  await composeDaily(DAILY);

  const leads = prompts.filter((p) => p.system.includes("日报主编"));
  assert.equal(leads.length, 1);
  assert.match(leads[0]!.user, new RegExp(`^1\\. 标题 g1-${T}｜摘要 g1\\n2\\. 标题 r1-`), "the entries best first, numbered in one list");
  assert.doesNotMatch(leads[0]!.user + leads[0]!.system, /学界|业界|标题 p1/);

  const [row] = await sql<{ content: Record<string, any> }[]>`SELECT content FROM reports WHERE kind = 'daily' AND key = ${DAILY}`;
  const c = row!.content;
  assert.deepEqual(c.sections.map((s: any) => [s.label, s.items.length]), [["研究发现", 8], ["临床与治疗", 1], ["观点与解读", 1], ["科研政策与出版", 1]]);
  assert.deepEqual(c.flashes.map((f: any) => f.itemId), [ids.r9]);
  assert.deepEqual(c.lead, { title: "今日头条", leadParagraph: "今天的一段导语。" });
  assert.deepEqual(c.highlights, [ids.r1, ids.g1], "the model's order; a number that is no entry is dropped");
  assert.equal(Object.hasOwn(c, "tracks"), false);

  const read = (await loadReport("daily", DAILY))!;
  assert.equal(read.lead?.title, "今日头条");
  assert.deepEqual(read.leadParts, []);
  assert.deepEqual(read.sections.map((s) => s.label), ["研究发现", "临床与治疗", "观点与解读", "科研政策与出版"]);
  assert.deepEqual(read.highlights.map((h) => h.itemId), [ids.r1, ids.g1]);
  assert.equal(read.metrics.totalEvents, 11, "the flash is not one of the day's events");
  const mail = dailyEmail(read, "https://example.test/unsubscribe?t=x")!;
  for (const text of ["今日头条", "今天的一段导语。", "科研政策与出版", "标题 g1", "标题 r1"]) assert.ok(mail.text.includes(text), text);
  assert.doesNotMatch(mail.text + mail.subject, /学界|业界/);
});

test("a day without papers is kept as an empty issue: no model call, and no mail", async () => {
  const calls = prompts.length;
  assert.deepEqual(await composeDaily(EMPTY_DAILY), { key: EMPTY_DAILY, entries: 0 });
  assert.equal(prompts.length, calls);
  const read = (await loadReport("daily", EMPTY_DAILY))!;
  assert.deepEqual([read.lead, read.sections, read.metrics.totalEvents], [null, [], 0]);
  assert.equal(dailyEmail(read, "https://example.test/unsubscribe?t=x"), null);
});

test("a weekly has one overview and one list of themes", async () => {
  await composeWeekly(WEEK);
  const prompt = prompts.find((p) => p.system.includes("周报主编"))!;
  assert.match(prompt.user, /\n1\. \[科研政策与出版\] 标题 g1/);
  assert.doesNotMatch(prompt.user + prompt.system, /学界|业界/);
  const [row] = await sql<{ content: Record<string, any> }[]>`SELECT content FROM reports WHERE kind = 'weekly' AND key = ${WEEK}`;
  const c = row!.content;
  assert.deepEqual(c.themes.map((t: any) => [t.heading, t.storyRefs.map((r: any) => r.itemId)]), [["主题一", [ids.g1, ids.r1]], ["主题二", [ids.r2]]]);
  assert.equal(c.overview, "2020-02-24 至 2020-03-01，本周总述。");
  const read = (await loadReport("weekly", WEEK))!;
  assert.deepEqual([read.trackSplit, read.leadParts, read.lead?.title, read.overview], [false, [], "本周主线", "2020-02-24 至 2020-03-01，本周总述。"]);
  assert.deepEqual(read.sections.map((s) => s.label), ["主题一", "主题二"]);
});

test("a daily of the two-track period opens whole, whatever side its address asks for", async () => {
  await store("daily", TWO_TRACK_DAILY, {
    date: TWO_TRACK_DAILY, lead: { title: "业界头条", leadParagraph: "业界的一段导语。" }, highlights: [ids.p1, ids.r1], metrics: { totalEvents: 2 },
    tracks: {
      academic: { lead: { title: "学界头条", leadParagraph: "另一段导语。" }, highlights: [ids.r1] },
      industry: { lead: { title: "业界头条", leadParagraph: "业界的一段导语。" }, highlights: [ids.p1] },
    },
    sections: [{ label: "研究发现", track: "academic", items: [citation(ids.r1!)] }, { label: "行业与政策", track: "industry", items: [citation(ids.p1!)] }],
    flashes: [],
  });
  // The policy item has left the pool since (publications re-derived in the new scope).
  await publishArticle(ids.p1!);
  assert.equal((await sql<{ eligible: boolean }[]>`SELECT eligible FROM publications WHERE article_id = ${ids.p1!}`)[0]!.eligible, false);
  for (const track of [null, "academic", "industry"] as const) {
    const read = (await loadReport("daily", TWO_TRACK_DAILY, track))!;
    assert.equal(read.track, null);
    assert.deepEqual(read.sections.map((s) => s.label), ["研究发现", "行业与政策"]);
    assert.deepEqual(read.lead, { title: "业界头条", leadParagraph: "业界的一段导语。另一段导语。" }, "both leads read on as one");
    assert.deepEqual(read.sections[1]!.items.map((i) => [i.title, i.available, i.summary]), [[`旧 ${ids.p1}`, true, "s"]], "what left the pool is still cited as published");
    assert.deepEqual(read.highlights.map((h) => h.itemId), [ids.p1, ids.r1]);
  }
  // Withdrawn is another matter: it is marked and its words are not sent.
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${ids.p1!}`;
  const after = (await loadReport("daily", TWO_TRACK_DAILY))!;
  assert.deepEqual(after.sections[1]!.items.map((i) => [i.available, i.summary]), [[false, null]]);
});

test("a weekly of the two-track period, and issues from before it, open whole", async () => {
  const ref = (itemId: string) => ({ itemId, title: "旧", summary: "s", sourceName: "x", sourceUrl: "https://example.com/z" });
  await store("weekly", TWO_TRACK_WEEK, {
    kind: "weekly", title: "旧周报", headline: "旧主线", overview: "学界总述。\n\n业界总述。", trackOverviews: { academic: "学界总述。", industry: "业界总述。" }, storyOrder: [], metrics: {},
    themes: [{ heading: "学界主题", track: "academic", summary: "s", storyRefs: [ref(ids.r1!)] }, { heading: "业界主题", track: "industry", summary: "s", storyRefs: [ref(ids.r2!)] }],
  });
  const split = (await loadReport("weekly", TWO_TRACK_WEEK, "industry"))!;
  assert.deepEqual([split.track, split.overview, split.leadParts], [null, "学界总述。\n\n业界总述。", []]);
  assert.deepEqual(split.sections.map((s) => s.label), ["学界主题", "业界主题"]);

  await store("weekly", LEGACY_WEEK, { kind: "weekly", title: "旧周报", headline: "旧主线", overview: "旧总述。", themes: [{ heading: "旧主题", summary: "s", storyRefs: [ref(ids.r1!)] }], storyOrder: [], metrics: {} });
  const week = (await loadReport("weekly", LEGACY_WEEK, "industry"))!;
  assert.deepEqual([week.track, week.trackSplit, week.overview], [null, false, "旧总述。"]);
  assert.deepEqual(week.sections.map((s) => s.label), ["旧主题"]);

  await store("daily", LEGACY_DAILY, {
    date: LEGACY_DAILY, lead: { title: "旧导语", leadParagraph: "旧段落。" }, highlights: [ids.r1], metrics: { totalEvents: 2 },
    sections: [{ label: "研究发现", items: [citation(ids.r1!)] }, { label: "行业与政策", items: [citation(ids.r2!)] }],
    flashes: [{ itemId: ids.r2, title: "旧快讯", sourceName: "x", sourceUrl: "https://example.com/y", publishedAt: new Date().toISOString() }],
  });
  const day = (await loadReport("daily", LEGACY_DAILY, "industry"))!;
  assert.deepEqual(day.lead, { title: "旧导语", leadParagraph: "旧段落。" });
  assert.deepEqual([day.sections.length, day.flashes.length, day.metrics.totalEvents], [2, 1, 2]);
});
