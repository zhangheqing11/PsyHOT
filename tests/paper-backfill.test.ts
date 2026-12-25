import { stub, Reply, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { randomUUID } from "node:crypto";
import { discoverPaperReferences, resolveStoredPaperReference, backfillReferencedPapers, fetchCoverageMetrics } from "@aihot/backend/content/paper-backfill";
import { resolvePaperReference } from "@aihot/backend/content/paper-metadata";
import { loadPaperDiscussions, loadPaperLinks } from "@aihot/backend/publication/paper-links";
import { syncPaperCoverage } from "@aihot/backend/events/group";

const T = tag(), MP = `test-paper-mp-${T}`, MP2 = `test-paper-mp2-${T}`, MEDIA = `test-paper-media-${T}`, NOTICE = `test-paper-notice-${T}`, JOURNAL = `test-paper-journal-${T}`;
const TITLE = `Psychological treatment outcomes in a randomized clinical trial ${T}`;
const ABSTRACT = "Background A randomized clinical trial evaluated a psychological intervention in adults with depression. Methods Participants were randomized to treatment or a control condition and assessed at baseline and follow-up. Results The treatment group showed greater symptom improvements, with uncertainty around secondary outcomes. Conclusions Additional trials are needed to evaluate longer-term outcomes and generalizability.";
const works: Record<string, unknown> = {};
const supplements: Record<string,unknown> = {};
/** EveryInfra's answers by article address; the request is not one of these when it is absent. */
const metrics: Record<string, unknown> = {}, metricsAsked: string[] = [];
const api = await stub((_n, req) => {
  const u = new URL(req.url, "http://localhost");
  if (u.pathname === "/api/v1/social") {
    const body = JSON.parse(req.body) as { platform: string; action: string; params: { url: string } };
    assert.deepEqual([body.platform, body.action], ["wechat_oa", "article_metrics"]);
    metricsAsked.push(body.params.url);
    return metrics[body.params.url] ?? new Reply(503, {});
  }
  if(u.pathname==='/epmc/search')return {resultList:{result:[{doi:'10.1234/wrong',firstPublicationDate:'2026-01-01',abstractText:'wrong abstract'},supplements[u.searchParams.get('query')??'']].filter(Boolean)}};
  if(u.pathname.startsWith('/openalex/'))return new Reply(404,{});
  if (u.pathname.startsWith("/works/")) {
    const doi = decodeURIComponent(u.pathname.slice(7));
    if (doi.includes("temporary-error")) return new Reply(503, {});
    return works[doi] ? { message: works[doi] } : new Reply(404, {});
  }
  if (u.pathname === "/works") return { message: { items: [works[`10.1234/${T}-one`], works[`10.1234/${T}-two`]].filter(Boolean) } };
  throw Error("unexpected metadata request");
});
process.env.CROSSREF_API_URL = api.url;
process.env.EUROPEPMC_API_URL = api.url+'/epmc';
process.env.OPENALEX_API_URL = api.url+'/openalex';
process.env.EVERYINFRA_BASE_URL = api.url;
process.env.EVERYINFRA_API_KEY = "test-key";
config.allowPrivateNetworkFetch = true;
config.modelCallsEnabled = false;
function work(doi: string, title = TITLE) {
  return { DOI: doi, type: "journal-article", title: [title], "container-title": [`Backfill Test Journal ${T}`], ISSN: ["1234-5678"],
    abstract: `<jats:p>${ABSTRACT}</jats:p>`, "published-online": { "date-parts": [[2024, 2, 1]] }, URL: `https://doi.org/${doi}` };
}
before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,tags,first_party,track,interval_minutes,content_role) VALUES
    (${MP}, ${MP}, 'mp_account','T2', ${["研究"]},false,'academic',1440,'coverage'),
    (${MP2}, ${MP2}, 'mp_account','T2', ${["研究"]},false,'mixed',1440,'coverage'),
    (${MEDIA}, ${MEDIA}, 'rss','T2', ${["媒体"]},false,'academic',60,'coverage'),
    (${NOTICE}, ${NOTICE}, 'rss','T2', ${["媒体"]},false,'academic',60,'notice'),
    (${JOURNAL}, ${`Backfill Test Journal ${T}`}, 'rss','T1', ${["期刊"]},true,'academic',30,'literature')`;
});
after(async () => {
  const ours = [MP, MP2, MEDIA, NOTICE, JOURNAL];
  await sql`DELETE FROM facts WHERE title = ${`PAPER-${T}`}`;
  await sql`DELETE FROM stories WHERE title = ${`PAPER-${T}`}`;
  await sql`DELETE FROM articles WHERE source_id IN (SELECT id FROM sources WHERE id = ANY(${ours}) OR name=${`New Journal ${T}`})`;
  await sql`DELETE FROM sources WHERE id = ANY(${ours}) OR name=${`New Journal ${T}`}`;
  await sql`DELETE FROM receipts WHERE purpose = 'mp_metrics'`;
  await api.close(); await stopBoss(); await closeDb();
});
/** A report as coverage is stored: public, but outside the content pool. */
async function report(body: string, o: { source?: string; title?: string; url?: string; html?: string; hoursAgo?: number } = {}) {
  const source = o.source ?? MP, title = o.title ?? "报道一项心理研究", url = o.url ?? `https://mp.weixin.qq.com/s/${tag()}`;
  const r = await upsertMaterial({ sourceId: source, title, url, via: "fetch", bodyText: body, bodyHtml: o.html, bodyStatus: "ok", publishedAt: new Date(Date.now() - (o.hoursAgo ?? 1) * 3600_000) });
  await sql`INSERT INTO publications (article_id,title,source_id,channel,url,discovered_at,timeline_at,sort_at,eligible,visibility)
    VALUES (${r.articleId},${title},${source},'news',${url},now(),now(),now(),false,'public')`;
  return r.articleId;
}
async function publishPaper(id: string) {
  await sql`INSERT INTO publications (article_id,title,source_id,channel,url,discovered_at,timeline_at,sort_at,eligible,visibility,summary)
    SELECT id,'原论文标题',source_id,'news',url,now(),now(),now(),true,'public','论文摘要' FROM articles WHERE id=${id}`;
}
/** A public paper, and the reports about it already linked. */
async function linkedPaper(name: string, reports: Array<Parameters<typeof report>[1]>) {
  const doi = `10.1234/${T}-${name}`;
  works[doi] = work(doi, `${TITLE} ${name}`);
  const ids: string[] = [];
  for (const o of reports) { ids.push(await report(`论文信息 DOI: ${doi}`, o)); }
  await discoverPaperReferences(100);
  for (const r of await sql`SELECT id FROM paper_references WHERE report_id = ANY(${ids})`) await resolveStoredPaperReference(r.id);
  const [paper] = await sql`SELECT DISTINCT paper_id FROM paper_references WHERE report_id = ANY(${ids})`;
  await publishPaper(paper!.paper_id);
  return { paper: paper!.paper_id as string, ids };
}
async function reference(id: string) {
  await discoverPaperReferences(100);
  return (await sql`SELECT * FROM paper_references WHERE report_id = ${id} ORDER BY id`)[0]!;
}

test("DOI metadata must agree; title-only matches reject ambiguity and related protocols", async () => {
  const doi = `10.1234/${T}-one`;
  works[doi] = work(doi);
  const ref = { key: "title:test", title: TITLE, doi: null, pii: null, primary: true };
  assert.equal((await resolvePaperReference(ref))?.doi, doi);
  works[`10.1234/${T}-two`] = work(`10.1234/${T}-two`);
  assert.equal(await resolvePaperReference(ref), null);
  works[`10.1234/${T}-two`] = work(`10.1234/${T}-two`, `${TITLE}: protocol`);
  assert.equal((await resolvePaperReference(ref))?.doi, doi);
  works[doi] = work("10.1234/a-different-doi");
  assert.equal(await resolvePaperReference({ ...ref, doi }), null);
});

test("two reports and concurrent attempts create one historical paper and explicit citation links", async () => {
  const doi = `10.1234/${T}-shared`; works[doi] = {...work(doi),'alternative-id':['S0165032726999991']};
  const a = await report(`原题 ${TITLE} 期刊 Test DOI https://doi.org/${doi}`);
  const b = await report(`文献来源 doi: ${doi}.`);
  const ra = await reference(a), rb = await reference(b);
  await Promise.all([resolveStoredPaperReference(ra.id), resolveStoredPaperReference(rb.id)]);
  const links = await sql`SELECT paper_id,status FROM paper_references WHERE report_id IN (${a},${b})`;
  assert.equal(links.length, 2); assert.ok(links.every((r) => r.status === "resolved"));
  assert.equal(new Set(links.map((r) => r.paper_id)).size, 1);
  const [paper] = await sql`SELECT * FROM articles WHERE id = ${links[0]!.paper_id}`;
  assert.equal(paper!.source_id, JOURNAL);
  assert.equal(paper!.excerpt, ABSTRACT);
  assert.equal(paper!.backfill, true);
  assert.equal(paper!.timeline_at.toISOString(), "2024-02-01T00:00:00.000Z");
  assert.equal((await sql`SELECT * FROM paper_doi_registry WHERE doi = ${doi}`).length, 1);
  const hits = api.hits(); await resolveStoredPaperReference(ra.id); assert.equal(api.hits(), hits);
  // A later ordinary journal feed using another DOI URL reuses the same identity.
  const again = await upsertMaterial({ sourceId: JOURNAL, title: TITLE, url: `https://onlinelibrary.wiley.com/doi/${doi}`, via: "fetch" });
  assert.equal(again.articleId, paper!.id); assert.equal(again.created, false);
  const pii = await upsertMaterial({ sourceId:JOURNAL,title:TITLE,url:'https://www.sciencedirect.com/science/article/pii/S0165032726999991',via:'fetch' });
  assert.equal(pii.articleId,paper!.id);assert.equal(pii.created,false);
});

test("existing publisher rows are reused even without stored DOI metadata", async () => {
  const doi = `10.1234/${T}-existing`; works[doi] = work(doi);
  const existing = await upsertMaterial({ sourceId: JOURNAL, title: '[Articles] '+TITLE+" existing", url: `https://publisher.example/paper-${T}`, via: "fetch", bodyStatus:'unconfirmed' });
  works[doi] = work(doi,TITLE+" existing");
  const id = await report(`DOI: ${doi}`), ref = await reference(id);
  await resolveStoredPaperReference(ref.id);
  assert.equal((await sql`SELECT paper_id FROM paper_references WHERE id = ${ref.id}`)[0]!.paper_id, existing.articleId);
  assert.equal((await sql`SELECT excerpt FROM articles WHERE id=${existing.articleId}`)[0]!.excerpt,ABSTRACT,'a previously captured paper with no abstract becomes processable');
});

test("misses retry with backoff; revisions remove obsolete links; collection switch and withdrawal are respected", async () => {
  const id = await report(`DOI: 10.1234/${T}-missing`), ref = await reference(id);
  await resolveStoredPaperReference(ref.id);
  const [miss] = await sql`SELECT * FROM paper_references WHERE id = ${ref.id}`;
  assert.equal(miss!.status, "not_found"); assert.equal(miss!.attempts, 1);
  assert.ok(miss!.next_try_at.getTime() > Date.now());
  const hits = api.hits(); await resolveStoredPaperReference(ref.id); assert.equal(api.hits(),hits);
  await sql`UPDATE articles SET revision=revision+1,body_text='更正：本文没有引用研究论文。' WHERE id=${id}`;
  await discoverPaperReferences(100);
  assert.equal((await sql`SELECT * FROM paper_references WHERE report_id=${id}`).length,0);
  process.env.COLLECT_ENABLED="false";
  assert.deepEqual(await backfillReferencedPapers(),{scanned:0,tried:0,resolved:0});
  delete process.env.COLLECT_ENABLED;
  const withdrawn = await report(`DOI: 10.1234/${T}-withdrawn`), wr = await reference(withdrawn);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${withdrawn}`;
  await resolveStoredPaperReference(wr.id); assert.equal(api.hits(),hits);
});

test("public citation links are bidirectional and respect withdrawal, source mode and release gates", async () => {
  const doi=`10.1234/${T}-public`;works[doi]=work(doi,TITLE+" public");
  const id=await report(`doi: ${doi}`),ref=await reference(id);
  await resolveStoredPaperReference(ref.id);
  const [{paper_id:paper}]=await sql`SELECT paper_id FROM paper_references WHERE id=${ref.id}`;
  assert.deepEqual(await loadPaperLinks(id),[],"unprocessed paper is not leaked");
  await publishPaper(paper);
  assert.deepEqual(await loadPaperLinks(id),[{id:paper,title:'原论文标题',source:`Backfill Test Journal ${T}`,relation:'paper'}]);
  assert.equal((await loadPaperLinks(paper))[0]!.id,id);
  await sql`UPDATE publications SET selected=true,visible_after=now()+interval '1 day' WHERE article_id=${paper}`;
  assert.deepEqual(await loadPaperLinks(id),[]);
  await sql`UPDATE publications SET selected=false,visibility='withdrawn' WHERE article_id=${paper}`;
  assert.deepEqual(await loadPaperLinks(id),[]);
  await sql`UPDATE publications SET visibility='public' WHERE article_id=${paper}`;
  await sql`UPDATE sources SET participation_mode='isolated' WHERE id=${JOURNAL}`;
  assert.deepEqual(await loadPaperLinks(id),[]);
  await sql`UPDATE sources SET participation_mode='editorial' WHERE id=${JOURNAL}`;
  await sql`UPDATE articles SET revision=revision+1 WHERE id=${id}`;
  assert.deepEqual(await loadPaperLinks(paper),[],"a revised report's stale citation is hidden immediately");
  await discoverPaperReferences(100);
  assert.equal((await loadPaperLinks(paper))[0]?.id,id,"rescanning confirms an unchanged reference for the new revision");
});

test("temporary metadata errors back off; an unknown journal gets an on-demand source rather than a scheduled subscription",async()=>{
  const id=await report(`doi: 10.1234/${T}-temporary-error`),ref=await reference(id);
  await resolveStoredPaperReference(ref.id);
  assert.equal((await sql`SELECT status FROM paper_references WHERE id=${ref.id}`)[0]!.status,'failed');
  const doi=`10.1234/${T}-new-journal`;
  works[doi]={...work(doi,TITLE+' new journal'),'container-title':[`New Journal ${T}`],ISSN:[`ISSN-${T}`]};
  const second=await report(`doi: ${doi}`),r=await reference(second);
  await resolveStoredPaperReference(r.id);
  const [source]=await sql`SELECT s.* FROM paper_references r JOIN articles a ON a.id=r.paper_id JOIN sources s ON s.id=a.source_id WHERE r.id=${r.id}`;
  assert.equal(source!.kind,'external');assert.equal(source!.site_fulltext,false);assert.equal(source!.track,'academic');
});

test("partial issue dates use DOI-verified online metadata and never the provider's unrelated first hit",async()=>{
  const doi=`10.1234/${T}-partial-date`;
  const partial={...work(doi),abstract:undefined,'published-online':{'date-parts':[[2026,11]]}};
  works[doi]=partial;
  supplements[`DOI:"${doi}"`]={doi,firstPublicationDate:'2026-11-03',abstractText:ABSTRACT};
  const r={key:'doi:'+doi,doi,title:null,pii:null,primary:true};
  const hit=await resolvePaperReference(r);
  assert.equal(hit?.publishedAt?.toISOString(),'2026-11-03T00:00:00.000Z');
  assert.equal(hit?.abstractProvider,'europepmc');
  delete supplements[`DOI:"${doi}"`];
  const missing=await resolvePaperReference(r);
  assert.equal(missing?.publishedAt,null);assert.equal(missing?.abstract,null);
});

test("coverage outside the pool is read for papers, media by the links in its HTML, and those of a stopped source; notices, withdrawn and promoted reports are not", async () => {
  const text = "论文信息 DOI: 10.1038/s41586-026-11203-1";
  const media = await report("The study was authored by Buket Sen.", { source: MEDIA, url: `https://www.psypost.org/${tag()}/`,
    html: '<p>The study, “<a href="https://doi.org/10.1016/j.bpsc.2026.10.001">Intention Attribution</a>,” was authored by Buket Sen.</p>' });
  const fresh = (await upsertMaterial({ sourceId: MP, title: "先收到中文解读", url: `https://mp.weixin.qq.com/s/${tag()}`, via: "fetch", bodyText: text })).articleId;
  const notice = await report(text, { source: NOTICE, url: `https://notice.example/${tag()}` });
  const withdrawn = await report(text), promoted = await report(text), old = await report(text);
  await sql`INSERT INTO editorial_overrides (article_id, visibility, reason, updated_by) VALUES (${withdrawn}, 'withdrawn', 'test', 'test')`;
  await sql`UPDATE publications SET promotion = true WHERE article_id = ${promoted}`;
  await sql`UPDATE articles SET discovered_at = now() - interval '31 days' WHERE id = ${old}`;
  await sql`UPDATE sources SET enabled = false WHERE id = ${MP2}`;
  const stopped = await report(text, { source: MP2 });
  await discoverPaperReferences(100);
  await sql`UPDATE sources SET enabled = true WHERE id = ${MP2}`;
  const rows = await sql`SELECT report_id, doi, is_primary FROM paper_references WHERE report_id = ANY(${[media, fresh, notice, withdrawn, promoted, old, stopped]})`;
  assert.deepEqual(new Set(rows.map((r) => r.report_id)), new Set([media, fresh, stopped]));
  assert.equal(rows.find((r) => r.report_id === media)!.doi, "10.1016/j.bpsc.2026.10.001");
  assert.ok(rows.every((r) => r.is_primary));
});

test("a paper only cited is recorded but neither fetched nor shown", async () => {
  const doi = `10.1234/${T}-cited`; works[doi] = work(doi, `${TITLE} cited`);
  const id = await report(`论文信息 DOI: 10.1234/${T}-about 参考文献 [1] Doe, J. (2019). Another study. Cognition, 3. DOI: ${doi}`);
  await discoverPaperReferences(100);
  const [ref] = await sql`SELECT * FROM paper_references WHERE report_id = ${id} AND doi = ${doi}`;
  assert.equal(ref!.is_primary, false);
  const hits = api.hits();
  assert.equal(await resolveStoredPaperReference(ref!.id), false);
  assert.equal(api.hits(), hits);
  // Even a stored link of that kind stays out of sight.
  const known = await upsertMaterial({ sourceId: JOURNAL, title: `${TITLE} cited`, url: `https://doi.org/${doi}`, via: "fetch" });
  await publishPaper(known.articleId);
  await sql`UPDATE paper_references SET paper_id = ${known.articleId}, status = 'resolved' WHERE id = ${ref!.id}`;
  assert.equal((await loadPaperDiscussions([known.articleId])).size, 0);
  assert.deepEqual(await loadPaperLinks(id), []);
});

test("discussions come most read first, then newest, one per source, at the original address", async () => {
  const { paper, ids } = await linkedPaper("discussed", [
    { title: "较早的解读", hoursAgo: 60 },
    { title: "同一个号的第二篇", hoursAgo: 50 },
    { source: MP2, title: "点赞较多的解读", hoursAgo: 70 },
    { source: MEDIA, title: "A new study on treatment", url: `https://www.psypost.org/${T}/?utm_source=rss#comments`, hoursAgo: 2 },
  ]);
  const titles = async () => (await loadPaperDiscussions([paper, "absent"])).get(paper)?.map((d) => d.title);
  assert.deepEqual(await titles(), ["A new study on treatment", "同一个号的第二篇", "点赞较多的解读"], "nobody counted: newest first");
  await sql`UPDATE articles SET raw = '{"views": 900}' WHERE id = ${ids[0]!}`;
  await sql`UPDATE articles SET raw = '{"like_count": 30, "share_count": 12}' WHERE id = ${ids[2]!}`;
  assert.deepEqual(await titles(), ["较早的解读", "点赞较多的解读", "A new study on treatment"]);
  const media = (await loadPaperDiscussions([paper])).get(paper)!.at(-1)!;
  assert.deepEqual({ ...media, publishedAt: null }, { id: ids[3], title: "A new study on treatment", source: MEDIA, url: `https://www.psypost.org/${T}`, publishedAt: null, language: "other" });
  assert.equal((await loadPaperDiscussions([paper])).get(paper)![0]!.language, "zh");

  await sql`INSERT INTO editorial_overrides (article_id, visibility, reason, updated_by) VALUES (${ids[2]!}, 'withdrawn', 'test', 'test')`;
  await sql`UPDATE articles SET revision = revision + 1 WHERE id = ${ids[0]!}`;
  await sql`UPDATE publications SET promotion = true WHERE article_id = ${ids[1]!}`;
  assert.deepEqual(await titles(), ["A new study on treatment"], "withdrawn, revised and promotional reports are not shown");
  await sql`UPDATE publications SET eligible = false WHERE article_id = ${paper}`;
  assert.equal(await titles(), undefined, "nor anything of a paper outside the pool");
});

test("a paper shows at most ten discussions", async () => {
  const { paper, ids } = await linkedPaper("popular", [{}]);
  const sources = Array.from({ length: 11 }, (_, i) => `${MP}-many-${i}`);
  await sql`INSERT INTO sources (id,name,kind,tier,first_party,track,content_role,interval_minutes) SELECT id,id,'mp_account','T2',false,'academic','coverage',1440 FROM unnest(${sources}::text[]) AS id`;
  try {
    for (const source of sources) {
      const id = await report("解读", { source });
      await sql`INSERT INTO paper_references (report_id,reference_key,input_revision,is_primary,status,paper_id) SELECT id,'doi:x',revision,true,'resolved',${paper} FROM articles WHERE id=${id}`;
    }
    const list = (await loadPaperDiscussions([paper])).get(paper)!;
    assert.equal(list.length, 10);
    assert.ok(!list.some((d) => d.id === ids[0]), "the oldest gives way");
  } finally {
    await sql`DELETE FROM articles WHERE source_id = ANY(${sources})`;
    await sql`DELETE FROM sources WHERE id = ANY(${sources})`;
  }
});

test("coverage takes part in the heat of the paper's story, when it has one, until the link goes", async () => {
  const { paper, ids } = await linkedPaper("heat", [{ hoursAgo: 5 }, { hoursAgo: 3 }, { source: MP2, hoursAgo: 4 }]);
  const signals = () => sql`SELECT article_id, story_id, kind, participant_key, observed_at FROM story_signals WHERE article_id = ANY(${[...ids, paper]}) ORDER BY observed_at`;
  const stories = async () => (await sql`SELECT count(*)::int AS n FROM stories`)[0]!.n;
  const before = await stories();
  await syncPaperCoverage();
  assert.equal((await signals()).length, 0);
  assert.equal(await stories(), before, "coverage founds no story");

  const [story] = await sql`INSERT INTO stories (public_id, title) VALUES (${randomUUID()}, ${`PAPER-${T}`}) RETURNING id`;
  const [fact] = await sql`INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${randomUUID()}`}, ${story!.id}, ${`PAPER-${T}`}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${paper}, 'primary')`;
  await syncPaperCoverage();
  const rows = await signals();
  assert.deepEqual(rows.map((r) => [r.article_id, r.kind]), [[ids[0], "signal"], [ids[2], "signal"], [ids[1], "signal"]]);
  assert.equal(new Set(rows.map((r) => r.participant_key)).size, 2, "one account is one participant");
  const [first] = await sql`SELECT published_at FROM articles WHERE id = ${ids[0]!}`;
  assert.equal(rows[0]!.observed_at.getTime(), first!.published_at.getTime());
  assert.equal(await syncPaperCoverage(), 0, "nothing left to change");

  await sql`INSERT INTO editorial_overrides (article_id, visibility, reason, updated_by) VALUES (${ids[0]!}, 'withdrawn', 'test', 'test')`;
  await sql`UPDATE articles SET revision = revision + 1, body_text = '更正：本文与该论文无关。' WHERE id = ${ids[1]!}`;
  await syncPaperCoverage();
  assert.deepEqual((await signals()).map((r) => r.article_id), [ids[2]]);
});

test("the counts of WeChat reports are bought once, two days on, and only where there is an order to decide", async (t) => {
  const { ids } = await linkedPaper("metrics", [{ hoursAgo: 50 }, { source: MP2, hoursAgo: 60 }, { source: MEDIA, url: `https://www.psypost.org/${T}-metrics`, hoursAgo: 60 }]);
  await linkedPaper("metrics-alone", [{ hoursAgo: 50 }, { source: MEDIA, url: `https://www.psypost.org/${T}-alone`, hoursAgo: 60 }]);
  await linkedPaper("metrics-early", [{ hoursAgo: 40 }, { source: MP2, hoursAgo: 30 }]);
  await linkedPaper("metrics-late", [{ hoursAgo: 200 }, { source: MP2, hoursAgo: 190 }]);
  const [a, b] = await Promise.all([ids[0]!, ids[1]!].map(async (id) => (await sql`SELECT url FROM articles WHERE id = ${id}`)[0]!.url as string));
  metricsAsked.length = 0;
  // Calls of earlier test files on this database count towards the day.
  const limits = await sql`SELECT service, per_minute, per_hour, per_day FROM budgets WHERE service LIKE 'everyinfra%'`;
  await sql`UPDATE budgets SET per_minute = 1000, per_hour = 1000, per_day = 1000 WHERE service LIKE 'everyinfra%'`;
  t.after(async () => {
    for (const l of limits) await sql`UPDATE budgets SET per_minute = ${l.per_minute}, per_hour = ${l.per_hour}, per_day = ${l.per_day} WHERE service = ${l.service}`;
  });
  // Unavailable for now: nothing is given up, and one page's trouble does not hold up the others.
  assert.deepEqual(await fetchCoverageMetrics(), { asked: 0, counted: 0 });
  assert.deepEqual(metricsAsked, [b, a]);
  metrics[b!] = { id: "m1", results: { read: 5321, like: 40, share: "12", comment: null }, billing: { charged_usd: 0.005556 } };
  metrics[a!] = new Reply(422, { error: "deleted" });
  metricsAsked.length = 0;
  assert.deepEqual(await fetchCoverageMetrics(), { asked: 2, counted: 1 });
  assert.deepEqual(metricsAsked, [b, a]);
  assert.deepEqual((await sql`SELECT raw FROM articles WHERE id = ${ids[1]!}`)[0]!.raw, { views: 5321, like_count: 40, share_count: 12 });
  assert.equal(Number((await sql`SELECT cost FROM receipts WHERE subject = ${ids[1]!} AND purpose = 'mp_metrics'`)[0]!.cost), 0.005556);
  assert.deepEqual(await fetchCoverageMetrics(), { asked: 0, counted: 0 });
  assert.equal(metricsAsked.length, 2, "answered or refused, a report is asked about once");
});

test("a metadata response naming the original DOI cannot point at the different Nature reply address", async () => {
  const doi = "10.1038/s41583-026-01119-0";
  works[doi] = { ...work(doi), resource: { primary: { URL: "https://nature.com/articles/s41583-026-01118-1" } } };
  assert.equal(await resolvePaperReference({ key: `doi:${doi}`, doi, title: null, pii: null, primary: true }), null);
});
