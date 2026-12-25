import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { loadItemDetail } from "@aihot/backend/publication/detail";
import { loadPool } from "@aihot/backend/publication/pool";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { loadTopicPage, seedTopics } from "@aihot/backend/publication/topics";
import { stopBoss } from "@aihot/backend/jobs/queue";

const T = tag(), JOURNAL = `test-context-journal-${T}`, ACCOUNT = `test-context-account-${T}`;
let paper = "", report = "";
before(async () => {
  await seedTopics();
  await sql`INSERT INTO sources (id,name,kind,tier,tags,first_party,track,content_role,interval_minutes) VALUES
    (${JOURNAL},'测试期刊','rss','T1',${["期刊"]},true,'academic','literature',30), (${ACCOUNT},'测试公众号','mp_account','T2','{}',false,'academic','coverage',1440)`;
  paper = (await upsertMaterial({ sourceId: JOURNAL, title: `A paper ${T}`, url: `https://example.org/${T}`, via: "fetch", publishedAt: new Date() })).articleId;
  report = (await upsertMaterial({ sourceId: ACCOUNT, title: "一篇解读", url: `https://mp.weixin.qq.com/s/${T}`, via: "fetch", publishedAt: new Date() })).articleId;
  await sql`INSERT INTO publications (article_id,title,summary,source_id,channel,url,discovered_at,timeline_at,sort_at,eligible,selected,visible_after,visibility,category,tags,score)
    VALUES (${paper},${`论文 ${T}`},'摘要',${JOURNAL},'news',${`https://example.org/${T}`},now(),now(),now(),true,true,now() - interval '1 minute','public','research',${["元分析/综述"]},80)`;
  await sql`INSERT INTO paper_references (report_id,input_revision,reference_key,doi,paper_id,status,is_primary)
    SELECT ${report},revision,${`doi:10.1234/${T}`},${`10.1234/${T}`},${paper},'resolved',true FROM articles WHERE id=${report}`;
});
after(async () => {
  await sql`DELETE FROM articles WHERE source_id IN (${JOURNAL},${ACCOUNT})`;
  await sql`DELETE FROM sources WHERE id IN (${JOURNAL},${ACCOUNT})`;
  await stopBoss(); await closeDb();
});

const filters = { channel: "all" as const, category: null, tag: null, topic: null };
/** The paper as each page of the site shows it. */
async function shown() {
  const timeline = await loadTimeline({ ...filters, cursor: null, limit: 40 });
  const pool = await loadPool({ ...filters, q: null, tab: "time", page: 1 });
  const topic = await loadTopicPage("meta-analyses", 1);
  const detail = await loadItemDetail(paper);
  return {
    timeline: timeline.cards.find((c) => c.item.id === paper)?.item, pool: pool.items.find((i) => i.id === paper),
    topic: topic?.items.find((i) => i.id === paper), detail: detail.kind === "found" ? detail.detail : undefined,
  };
}

test("every page that shows a paper carries its coverage, and drops it once the report is withdrawn", async () => {
  for (const [page, item] of Object.entries(await shown())) {
    assert.ok(item, `${page} shows the paper`);
    assert.deepEqual(item.discussions?.map((d) => [d.id, d.title, d.source]), [[report, "一篇解读", "测试公众号"]], page);
  }
  await sql`INSERT INTO editorial_overrides (article_id,fields,visibility,updated_by) VALUES (${report},'{}','withdrawn','test')`;
  for (const [page, item] of Object.entries(await shown())) {
    assert.ok(item, `${page} still shows the paper`);
    assert.ok(!item.discussions?.length, page);
  }
});
