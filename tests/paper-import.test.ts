import http from "node:http";
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { sql, closeDb } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { importPaperByDoi } from "@aihot/backend/content/paper-import";
import { fetchPaperByDoi } from "@aihot/backend/content/paper-metadata";
import { doiForms, normalizeDoi, paperDoiFromUrl, paperPiiFromUrl } from "@aihot/backend/content/paper-references";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";

const T = tag();
const JOURNAL = `test-import-journal-${T}`, JOURNAL_NAME = `Import Test Journal ${T}`;
const NOW = new Date("2026-12-24T12:00:00Z");
const ABSTRACT = "Humans and other animals must detect, evaluate, and respond to threats while balancing the competing costs of defensive action and missed danger under uncertainty. Evolutionary, neurobiological, cognitive, and computational accounts each describe a part of this process, and the present article integrates them.";

/** What the registries answer, by path; arXiv answers XML. Anything else is a 404. */
const replies: Record<string, unknown> = {};
const asked: string[] = [];
const server = http.createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url!, "http://localhost").pathname) + (req.url!.includes("id_list=") ? new URL(req.url!, "http://localhost").search : "");
  asked.push(path);
  const body = replies[path];
  res.writeHead(body === undefined ? 404 : body === "outage" ? 503 : 200);
  res.end(typeof body === "string" ? body : JSON.stringify(body ?? {}));
});
const crossref = (doi: string, work: Record<string, unknown>) => { replies[`/crossref/works/${doi}`] = { message: { DOI: doi, ...work } }; };
const parts = (...p: number[]) => ({ "date-parts": [p] });
const article = (title: string, online: number[], extra: Record<string, unknown> = {}) => ({
  type: "journal-article", title: [title], "container-title": [JOURNAL_NAME], ISSN: ["1234-5678"], abstract: `<jats:p>${ABSTRACT}</jats:p>`,
  "published-online": parts(...online), ...extra,
});
// The records below are Crossref's and OSF's real answers of 2026-12-24, shortened to the fields read.
const psyarxiv = (doi: string, title: string, posted: number[], url: string) => crossref(doi, {
  type: "posted-content", subtype: "preprint", "group-title": "PsyArXiv", title: [title], "container-title": [], posted: parts(...posted), published: parts(...posted),
  resource: { primary: { URL: url } }, abstract: `<jats:p>${ABSTRACT}</jats:p>`,
});
const osf = (id: string, version: number, title: string, published: string, extra: Record<string, unknown> = {}) => ({ data: {
  id: `${id}_v${version}`, attributes: { title, description: ABSTRACT, date_published: published, date_withdrawn: null, is_published: true, ...extra },
  relationships: { provider: { data: { id: "psyarxiv" } } }, embeds: { contributors: { data: [{ embeds: { users: { data: { attributes: { full_name: "Rory Kirk" } } } } }] } },
} });

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  Object.assign(process.env, { CROSSREF_API_URL: `${base}/crossref`, OSF_API_URL: `${base}/osf`, ARXIV_API_URL: `${base}/arxiv`, BIORXIV_API_URL: `${base}/rxiv`, EUROPEPMC_API_URL: `${base}/epmc`, OPENALEX_API_URL: `${base}/openalex` });
  config.allowPrivateNetworkFetch = true;
  config.modelCallsEnabled = false;
  await sql`INSERT INTO sources (id,name,kind,tier,tags,first_party,track,content_role) VALUES
    (${JOURNAL},${JOURNAL_NAME},'rss','T1',${["期刊"]},true,'academic','literature'),
    ('json-psyarxiv','PsyArXiv 预印本','json_list','T1',${["预印本"]},true,'academic','literature'),
    ('rss-medrxiv-psychiatry','medRxiv 精神医学与临床心理','rss','T1',${["预印本"]},true,'academic','literature'),
    ('rss-arxiv-cs-hc','arXiv · 人机交互（cs.HC）','rss','T2',${["预印本"]},true,'academic','literature')
    ON CONFLICT (id) DO NOTHING`;
});
beforeEach(() => { asked.length = 0; });
after(async () => {
  await sql`DELETE FROM articles WHERE source_id IN (${JOURNAL},'json-psyarxiv','rss-medrxiv-psychiatry','rss-arxiv-cs-hc') OR source_id IN (SELECT id FROM sources WHERE imported_from='paper-import')`;
  await sql`DELETE FROM sources WHERE id IN (${JOURNAL},'json-psyarxiv','rss-medrxiv-psychiatry','rss-arxiv-cs-hc') OR imported_from='paper-import'`;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await stopBoss(); await closeDb();
});
const stored = async (id: string | null) => (await sql`SELECT a.*,s.kind,s.tier,s.tags,s.content_role,s.name AS source_name FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.id=${id}`)[0]!;
const coverage = { via: "coverage", discoveredAt: NOW } as const;

test("every version and address of a preprint is one DOI", () => {
  for (const [raw, doi] of [
    ["10.64898/2026.12.13.26369565v2.full.pdf", "10.64898/2026.12.13.26369565"], ["10.1101/2022.09.01.504602v1", "10.1101/2022.09.01.504602"],
    ["10.1101/lm.054000.125", "10.1101/lm.054000.125"], ["10.31234/osf.io/2d38g_v2", "10.31234/osf.io/2d38g"], ["10.31234/3z3rm_v1", "10.31234/3z3rm"],
    ["10.48550/arXiv.2612.31094v3", "10.48550/arxiv.2612.31094"],
  ] as const) assert.equal(normalizeDoi(raw), doi);
  for (const [url, doi] of [
    ["https://arxiv.org/pdf/2612.31094v2", "10.48550/arxiv.2612.31094"], ["https://www.medrxiv.org/content/10.64898/2026.12.17.26370737v1?rss=1", "10.64898/2026.12.17.26370737"],
    ["https://www.psyarxiv.org/preprint/3z3rm/v1", "10.31234/osf.io/3z3rm"], ["https://osf.io/preprints/psyarxiv/2d38g_v1", "10.31234/osf.io/2d38g"],
    ["https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2022.800275/full", "10.3389/fpsyg.2022.800275"],
    ["https://academic.oup.com/brain/advance-article/doi/10.1093/brain/awag123/8234567", "10.1093/brain/awag123"],
    ["https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3000273", "10.1371/journal.pbio.3000273"],
    ["https://osf.io/2d38g", null],
  ] as const) assert.equal(paperDoiFromUrl(url), doi, url);
  assert.deepEqual(new Set(doiForms("10.31234/3z3rm")), new Set(["10.31234/3z3rm", "10.31234/osf.io/3z3rm"]));
  assert.equal(paperPiiFromUrl("https://www.cell.com/trends/cognitive-sciences/fulltext/S1364-6613(26)00266-4?rss=yes"), "S1364661326002664");
});

test("a paper up to 90 days old is news of the day it is found; an older or undated one is archived and never selected", async () => {
  crossref(`10.5555/${T}-fresh`, article(`Fresh randomized trial of a sleep intervention ${T}`, [2026, 9, 26]));
  crossref(`10.5555/${T}-old`, article(`Older randomized trial of a sleep intervention ${T}`, [2026, 9, 24]));
  crossref(`10.5555/${T}-undated`, article(`Undated randomized trial of a sleep intervention ${T}`, [2026]));
  const results = await Promise.all(["fresh", "old", "undated"].map((k) => importPaperByDoi(`10.5555/${T}-${k}`, coverage)));
  assert.deepEqual(results.map((r) => r.status), ["created", "created", "created"]);
  const [fresh, old, undated] = await Promise.all(results.map((r) => stored(r.articleId)));
  assert.equal(fresh!.backfill, false);
  assert.equal(fresh!.timeline_at.toISOString(), NOW.toISOString());
  assert.equal(fresh!.published_at.toISOString(), "2026-09-26T00:00:00.000Z");
  assert.equal(old!.backfill, true);
  assert.equal(old!.timeline_at.toISOString(), "2026-09-24T00:00:00.000Z");
  assert.equal(undated!.backfill, true);
  assert.equal(undated!.published_at, null);
  // All three are judged worth selecting; only the new one is.
  for (const [a, selected] of [[fresh, true], [old, false], [undated, false]] as const) {
    await sql`INSERT INTO analyses (article_id,input_revision,relevance,category,title_zh,summary_zh,score,selected,output,origin) VALUES (${a!.id},1,'pass','research','中文标题','中文摘要',90,true,'{}','model')`;
    const published = await publishArticle(a!.id);
    assert.equal(published!.selected, selected);
    assert.equal((await sql`SELECT eligible FROM publications WHERE article_id=${a!.id}`)[0]!.eligible, true);
  }
});

test("an Elsevier issue dated ahead went online when its DOI was registered; a bare month stays unknown", async () => {
  const w = (published: number[], created: number[]) => ({ ...article(`Psychiatric advance directives ${T}`, []), "published-online": undefined, published: parts(...published), created: parts(...created) });
  crossref(`10.5555/${T}-ahead`, w([2027, 1], [2026, 12, 8]));
  crossref(`10.5555/${T}-reprint`, w([1998, 3], [2002, 7, 1]));
  assert.equal((await fetchPaperByDoi(`10.5555/${T}-ahead`))!.publishedAt!.toISOString(), "2026-12-08T00:00:00.000Z");
  assert.equal((await fetchPaperByDoi(`10.5555/${T}-reprint`))!.publishedAt, null);
});

test("books, datasets, notices about papers and unknown DOIs are not imported; an outage is an error, not a miss", async () => {
  crossref(`10.5555/${T}-book`, article(`A book about sleeping well ${T}`, [2026, 12, 1], { type: "book" }));
  crossref(`10.5555/${T}-data`, article(`A dataset about sleeping well ${T}`, [2026, 12, 1], { type: "dataset" }));
  crossref(`10.5555/${T}-correction`, article(`Correction: Sleep and memory ${T}`, [2026, 12, 1]));
  crossref(`10.5555/${T}-update`, article(`Sleep and memory in adults ${T}`, [2026, 12, 1], { "update-to": [{ type: "correction", DOI: "10.5555/x" }] }));
  // As Crossref records 10.1016/j.appdev.2022.101422: the notice is on the paper, whatever its title says.
  crossref(`10.5555/${T}-retracted`, article(`Parental investment and math achievement ${T}`, [2026, 12, 1], { "updated-by": [{ type: "erratum" }, { type: "retraction", source: "retraction-watch" }] }));
  crossref(`10.1038/d41586-026-${T}`, article(`News about sleep research ${T}`, [2026, 12, 1]));
  for (const doi of [`10.5555/${T}-book`, `10.5555/${T}-data`, `10.5555/${T}-correction`, `10.5555/${T}-update`, `10.5555/${T}-retracted`, `10.1038/d41586-026-${T}`, `10.5555/${T}-none`, "not a doi"]) {
    assert.deepEqual(await importPaperByDoi(doi, coverage), { articleId: null, status: "not_found" }, doi);
  }
  replies[`/crossref/works/10.5555/${T}-down`] = "outage";
  await assert.rejects(importPaperByDoi(`10.5555/${T}-down`, coverage), /503/);
});

test("a title correcting itself is a paper, and a DOI registered under an unrelated title is refused", async () => {
  crossref(`10.5555/${T}-correcting`, article(`Correcting misperceptions about therapy ${T}`, [2026, 12, 1]));
  assert.equal((await importPaperByDoi(`10.5555/${T}-correcting`, coverage)).status, "created");
  crossref(`10.5555/${T}-mixed`, article(`Reply to comments on hippocampal replay ${T}`, [2026, 12, 1]));
  assert.equal((await importPaperByDoi(`10.5555/${T}-mixed`, { ...coverage, title: "Emotion regulation capacity lacks shared neural signature" })).status, "not_found");
});

test("concurrent imports of one DOI create one article; a paused journal is not bypassed", async () => {
  crossref(`10.5555/${T}-race`, article(`A paper several reports find at once ${T}`, [2026, 12, 1]));
  const results = await Promise.all(Array.from({ length: 5 }, () => importPaperByDoi(`https://doi.org/10.5555/${T}-race`, { via: "psybrain", discoveredAt: NOW })));
  assert.equal(new Set(results.map((r) => r.articleId)).size, 1);
  assert.equal(results.filter((r) => r.status === "created").length, 1);
  assert.equal((await stored(results[0]!.articleId)).source_id, JOURNAL);
  asked.length = 0;
  assert.equal((await importPaperByDoi(`10.5555/${T}-race`, coverage)).status, "existing");
  assert.deepEqual(asked, [], "a known DOI asks nobody");
  await sql`UPDATE sources SET enabled=false WHERE id=${JOURNAL}`;
  crossref(`10.5555/${T}-paused`, article(`A paper of a paused journal ${T}`, [2026, 12, 1]));
  assert.deepEqual(await importPaperByDoi(`10.5555/${T}-paused`, coverage), { articleId: null, status: "paused" });
  await sql`UPDATE sources SET enabled=true WHERE id=${JOURNAL}`;
});

test("PsyArXiv after its move from OSF: both DOI spellings, versions and old addresses are one article", async () => {
  psyarxiv("10.31234/3z3rm", "Adaptive Threat Processing Under Uncertainty: Toward an Integrative Framework of Appraisal, Attention, and Behavior", [2026, 12, 24], "https://www.psyarxiv.org/preprint/3z3rm");
  psyarxiv("10.31234/3z3rm_v1", "Adaptive Threat Processing Under Uncertainty: Toward an Integrative Framework of Appraisal, Attention, and Behavior", [2026, 12, 24], "https://www.psyarxiv.org/preprint/3z3rm/v1");
  psyarxiv("10.31234/osf.io/2d38g", "Psychometric Decomposition of STAI-T and STAI-S: Estimating Trait-Like Variance with a Trait–State–Occasion Model", [2026, 7, 19], "https://www.psyarxiv.org/preprint/2d38g");
  psyarxiv("10.31234/osf.io/2d38g_v2", "Psychometric Decomposition of STAI-T and STAI-S: Estimating Trait-Like Variance with a Trait–State–Occasion Model", [2026, 12, 24], "https://www.psyarxiv.org/preprint/2d38g/v2");
  // A link to the page only says the id: the registered spelling is the one that is found.
  const linked = paperDoiFromUrl("https://www.psyarxiv.org/preprint/3z3rm")!;
  const created = await importPaperByDoi(linked, coverage);
  assert.equal(created.status, "created");
  assert.deepEqual((await sql`SELECT doi FROM paper_doi_registry WHERE article_id=${created.articleId}`).map((r) => r.doi), ["10.31234/3z3rm"]);
  const paper = await stored(created.articleId);
  assert.equal(paper.source_id, "json-psyarxiv");
  assert.equal(paper.url, "https://www.psyarxiv.org/preprint/3z3rm");
  assert.equal(paper.excerpt, ABSTRACT);
  for (const doi of ["10.31234/3z3rm", "10.31234/3z3rm_v1", "10.31234/osf.io/3z3rm"]) assert.deepEqual(await importPaperByDoi(doi, coverage), { articleId: created.articleId, status: "existing" });

  // Stored from the OSF feed before the move; the first version's date decides, not the new version's.
  const old = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://osf.io/2d38g", title: "Psychometric Decomposition of STAI-T and STAI-S", via: "fetch" });
  assert.equal((await fetchPaperByDoi("10.31234/osf.io/2d38g"))!.publishedAt!.toISOString(), "2026-07-19T00:00:00.000Z");
  assert.deepEqual(await importPaperByDoi("10.31234/osf.io/2d38g_v2", coverage), { articleId: old.articleId, status: "existing" });
  // The moved feed lists an old paper again under its new address, and a new one version by version.
  const before = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://osf.io/kuem5", title: `Moved ${T}`, via: "fetch" });
  const moved = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://www.psyarxiv.org/preprint/kuem5/v2", title: `Moved ${T}`, via: "fetch" });
  assert.equal(moved.articleId, before.articleId);
  const v1 = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://doi.org/10.31234/2tn54_v1", title: `Versions ${T}`, via: "fetch" });
  const v2 = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://www.psyarxiv.org/preprint/2tn54", title: `Versions ${T}`, via: "fetch" });
  assert.equal(v2.articleId, v1.articleId);
});

test("a PsyArXiv paper Crossref holds only by version is read from OSF; a withdrawn one is not imported", async () => {
  replies["/osf/preprints/kaxbu/"] = osf("kaxbu", 3, "Strong evidence for music to improve sleep: the role of subjective qualities and listener appraisal", "2026-12-03T16:19:01.511204");
  replies["/osf/preprints/kaxbu_v1/"] = osf("kaxbu", 1, "Strong evidence for music to improve sleep: the impact of preference", "2026-04-29T16:32:13.527000");
  const work = await fetchPaperByDoi("10.31234/osf.io/kaxbu");
  assert.equal(work!.title, "Strong evidence for music to improve sleep: the role of subjective qualities and listener appraisal");
  assert.equal(work!.publishedAt!.toISOString(), "2026-04-29T16:32:13.527Z");
  assert.equal(work!.author, "Rory Kirk");
  replies["/osf/preprints/gone1/"] = osf("gone1", 1, "A withdrawn preprint about memory", "2026-12-01T00:00:00", { date_withdrawn: "2026-12-02T00:00:00" });
  assert.equal(await fetchPaperByDoi("10.31234/osf.io/gone1"), null);
});

test("medRxiv joins its feed's row, bioRxiv gets an on-demand source, arXiv goes to its category", async () => {
  const preprint = (doi: string, server: string, title: string) => crossref(doi, { type: "posted-content", subtype: "preprint", "group-title": "Neuroscience", institution: [{ name: server }], title: [title],
    posted: parts(2026, 12, 15), abstract: `<jats:title>ABSTRACT</jats:title><jats:p>${ABSTRACT}</jats:p>`, resource: { primary: { URL: `http://${server.toLowerCase()}.org/lookup/doi/${doi}` } } });
  const med = "10.64898/2026.12.13.26369565";
  preprint(med, "medRxiv", "The association between antidepressant prescribing and mortality in older adults in English primary care");
  const feed = await upsertMaterial({ sourceId: "rss-medrxiv-psychiatry", url: `https://www.medrxiv.org/content/${med}v1?rss=1`, title: "The association between antidepressant prescribing and mortality", via: "fetch" });
  assert.deepEqual(await importPaperByDoi(`${med}v2`, coverage), { articleId: feed.articleId, status: "existing" });
  const later = await upsertMaterial({ sourceId: "rss-medrxiv-psychiatry", url: `https://www.medrxiv.org/content/${med}v2?rss=1`, title: "The association between antidepressant prescribing and mortality", via: "fetch" });
  assert.equal(later.articleId, feed.articleId, "the feed's next version is the same article");

  const bio = "10.64898/2026.12.02.770731";
  preprint(bio, "bioRxiv", "Testing causes prediction errors that expand hippocampal representations");
  const source = await stored((await importPaperByDoi(bio, coverage)).articleId);
  assert.deepEqual([source.source_name, source.kind, source.tier, source.content_role, source.tags.includes("预印本"), source.url],
    ["bioRxiv 预印本", "external", "T1", "literature", true, `https://www.biorxiv.org/content/${bio}v1`]);

  const atom = (id: string, category: string) => `<?xml version='1.0' encoding='UTF-8'?><feed xmlns:arxiv="http://arxiv.org/schemas/atom" xmlns="http://www.w3.org/2005/Atom"><id>https://arxiv.org/api/x</id><title>arXiv Query</title><entry><id>http://arxiv.org/abs/${id}v1</id><title>Small fine-tuned language models can be used to infer hidden personal information from people</title><summary>${ABSTRACT}</summary><published>2026-12-18T16:26:37Z</published><arxiv:primary_category term="${category}"/><author><name>Lennart Luettgau</name></author></entry></feed>`;
  replies["/arxiv/query?id_list=2612.31094"] = atom("2612.31094", "cs.HC");
  replies["/arxiv/query?id_list=2612.40000"] = atom("2612.40000", "q-bio.NC").replace("Small fine-tuned", "Biological");
  const hc = await stored((await importPaperByDoi("10.48550/arXiv.2612.31094v1", coverage)).articleId);
  assert.deepEqual([hc.source_id, hc.url, hc.author], ["rss-arxiv-cs-hc", "https://arxiv.org/abs/2612.31094", "Lennart Luettgau"]);
  const other = await stored((await importPaperByDoi("10.48550/arxiv.2612.40000", coverage)).articleId);
  assert.deepEqual([other.source_name, other.kind, other.tier], ["arXiv 预印本", "external", "T2"]);
});

test("a feed whose address carries no DOI finds the imported paper by its title", async () => {
  crossref(`10.5555/${T}-jama`, article(`Lithium and suicide prevention in bipolar disorder ${T}`, [2026, 12, 1]));
  const paper = await importPaperByDoi(`10.5555/${T}-jama`, coverage);
  const listed = await upsertMaterial({ sourceId: JOURNAL, url: `https://jamanetwork.com/journals/x/fullarticle/${T}`, title: `Lithium and suicide prevention in bipolar disorder ${T}`, via: "fetch" });
  assert.equal(listed.articleId, paper.articleId);
});

test("the same title in another journal is another paper; its stored abstract is left alone", async () => {
  const title = `Treatment-resistant depression ${T}`;
  const ours = await upsertMaterial({ sourceId: JOURNAL, url: `https://journal.example/${T}/fulltext`, title, excerpt: "A teaser.", via: "fetch" });
  crossref(`10.5555/${T}-other`, article(title, [2026, 12, 1], { "container-title": [`Another Journal ${T}`], ISSN: ["8765-4321"] }));
  const other = await importPaperByDoi(`10.5555/${T}-other`, coverage);
  assert.equal(other.status, "created");
  assert.notEqual(other.articleId, ours.articleId);
  assert.equal((await stored(ours.articleId)).excerpt, "A teaser.");
  crossref(`10.5555/${T}-same`, article(title, [2026, 12, 1]));
  assert.deepEqual(await importPaperByDoi(`10.5555/${T}-same`, coverage), { articleId: ours.articleId, status: "existing" });
});

test("a PsyArXiv paper whose page is already kept as coverage still comes in as a paper", async () => {
  const media = `test-import-media-${T}`;
  await sql`INSERT INTO sources (id,name,kind,tier,first_party,track,content_role) VALUES (${media},${media},'rss','T2',false,'academic','coverage')`;
  const page = await upsertMaterial({ sourceId: media, url: "https://www.psyarxiv.org/preprint/9xk2m", title: "A post about a preprint", via: "fetch" });
  psyarxiv("10.31234/9xk2m", `Loneliness and rumination in daily life ${T}`, [2026, 12, 20], "https://www.psyarxiv.org/preprint/9xk2m");
  const paper = await importPaperByDoi("10.31234/9xk2m", coverage);
  assert.equal(paper.status, "created");
  assert.notEqual(paper.articleId, page.articleId);
  const listed = await upsertMaterial({ sourceId: "json-psyarxiv", url: "https://www.psyarxiv.org/preprint/9xk2m", title: `Loneliness and rumination in daily life ${T}`, via: "fetch" });
  assert.equal(listed.articleId, paper.articleId);
  await sql`DELETE FROM articles WHERE source_id=${media}`;
  await sql`DELETE FROM sources WHERE id=${media}`;
});

test("a bioRxiv paper whose DOI Crossref has not registered yet is read from bioRxiv itself", async () => {
  // api.biorxiv.org's answers of 2026-12-25, when Crossref and doi.org still gave 404 (abstract shortened).
  const doi = "10.64898/2026.12.22.773976";
  const version = (n: number, date: string, title: string) => ({ title, authors: "Mo, F.; Zuo, X.-N.; Alzheimer's Disease Neuroimaging Initiative,  ; Yu, Y.", doi, date, version: String(n), type: "new results", category: "neuroscience", abstract: ABSTRACT, published: "NA", server: "bioRxiv" });
  const TITLE = "Shared hippocampal vulnerability across common brain disorders aligns with a lifespan growth axis";
  replies[`/rxiv/details/biorxiv/${doi}`] = { messages: [{ status: "ok", category: "all" }], collection: [version(1, "2026-12-23", "An earlier title"), version(2, "2026-12-24", TITLE)] };
  const work = await fetchPaperByDoi(doi);
  assert.deepEqual([work?.title, work?.journal, work?.publishedAt?.toISOString(), work?.author], [TITLE, "bioRxiv", "2026-12-23T00:00:00.000Z", "F. Mo, X.-N. Zuo, Alzheimer's Disease Neuroimaging Initiative, Y. Yu"], "the latest version's text, the first one's day");
  const imported = await importPaperByDoi(`${doi}v2`, { via: "psybrain", title: TITLE, discoveredAt: new Date("2026-12-24T12:00:00Z") });
  assert.equal(imported.status, "created");
  assert.equal((await importPaperByDoi(doi, { via: "coverage" })).articleId, imported.articleId, "registered later or not, it is the same paper");

  // medRxiv papers share the prefix; "no posts found" from both, or a 404, is a miss; an outage is not.
  const med = "10.64898/2026.12.13.26369565";
  replies[`/rxiv/details/biorxiv/${med}`] = { messages: [{ status: "no posts found" }], collection: [] };
  replies[`/rxiv/details/medrxiv/${med}`] = { messages: [{ status: "ok" }], collection: [{ ...version(1, "2026-12-15", "The association between antidepressant prescribing and mortality in older adults"), doi: med, server: "medRxiv" }] };
  assert.equal((await fetchPaperByDoi(med))?.journal, "medRxiv");
  assert.equal(await fetchPaperByDoi("10.64898/2099.01.01.999999"), null);
  replies["/rxiv/details/biorxiv/10.1101/2026.01.01.111111"] = "outage";
  await assert.rejects(fetchPaperByDoi("10.1101/2026.01.01.111111"), /HTTP 503/);
  // Crossref's word that a DOI is no paper stands.
  asked.length = 0;
  crossref("10.1101/2026.01.01.222222", { type: "dataset", title: ["Supplementary data"] });
  assert.equal(await fetchPaperByDoi("10.1101/2026.01.01.222222"), null);
  assert.ok(!asked.some((path) => path.startsWith("/rxiv/")));
});
