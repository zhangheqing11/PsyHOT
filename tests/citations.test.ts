import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { apaHtml, apaText, coins, sortedForList, toBibtex, toRis, type CitationRecord } from "@aihot/contracts/citation";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { lookupCitations, recordFromCrossref, recordFromJournalPage } from "@aihot/backend/content/citations";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { buildApp } from "../apps/api/src/app.ts";

const T = tag();
const SOURCE = `cite-${T}`;
const work = (doi: string, title: string, extra: object = {}) => ({
  DOI: doi, type: "journal-article", title: [title], "container-title": ["Journal of Tests"], author: [{ given: "Mary Ann", family: "Smith" }, { given: "Li", family: "Wang" }],
  volume: "12", issue: "3", page: "45-60", "published-print": { "date-parts": [[2026, 9]] }, "published-online": { "date-parts": [[2025, 12, 30]] }, ...extra,
});

/** What Crossref, arXiv and the journal page answer; a test fills in what it needs. */
let works: unknown[] = [], feed = "", down = false;
const asked: string[] = [];
const api = await stub((_n, req) => {
  asked.push(req.url);
  if (down) return new Reply(503, {});
  return { message: { items: works } };
});
process.env.CROSSREF_API_URL = api.url;
const arxiv = http.createServer((_req, res) => res.writeHead(200, { "content-type": "application/atom+xml" }).end(feed));
await new Promise<void>((resolve) => arxiv.listen(0, "127.0.0.1", resolve));
process.env.ARXIV_API_URL = `http://127.0.0.1:${(arxiv.address() as { port: number }).port}`;
process.env.CROSSREF_PAUSE_MS = "0";
config.allowPrivateNetworkFetch = true;
const app = await buildApp();

async function paper(url: string, title: string): Promise<string> {
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url, title, via: "fetch", publishedAt: new Date() });
  await sql`INSERT INTO analyses (article_id,input_revision,relevance,category,title_zh,summary_zh,score,selected,output,origin) VALUES (${articleId},1,'pass','research','中文标题','中文摘要',80,true,'{}','model')`;
  await publishArticle(articleId);
  return articleId;
}
const stored = async (id: string) => (await sql`SELECT * FROM paper_citations WHERE article_id = ${id}`)[0];

before(async () => {
  await sql`INSERT INTO sources (id, name, kind, tier, content_role, first_party, tags) VALUES (${SOURCE}, '引用测试期刊', 'rss', 'T1', 'literature', true, ${["期刊"]})`;
  // Papers other test files left in this database are not looked up here.
  await sql`INSERT INTO paper_citations (article_id) SELECT id FROM articles ON CONFLICT DO NOTHING`;
});
after(async () => {
  await sql`DELETE FROM articles WHERE source_id = ${SOURCE}`;
  await api.close(); arxiv.close(); await app.close(); await stopBoss(); await closeDb();
});

const record = (r: Partial<CitationRecord> = {}): CitationRecord => ({
  type: "article", title: "Sleep and memory: a meta-analysis", authors: [{ family: "Smith", given: "Jean-Luc A." }, { family: "Wang", given: "Li" }],
  container: "Journal of Tests", year: 2026, month: 9, volume: "12", issue: "3", pages: "45-60", doi: "10.1/a", url: "https://doi.org/10.1/a", ...r,
});

test("APA: initials, ampersand, subtitle capital, en dash, italics", () => {
  assert.equal(apaText(record()), "Smith, J.-L. A., & Wang, L. (2026). Sleep and memory: A meta-analysis. Journal of Tests, 12(3), 45–60. https://doi.org/10.1/a");
  assert.match(apaHtml(record()), /<i>Journal of Tests<\/i>, <i>12<\/i>\(3\), 45–60/);
  assert.match(apaText(record({ pages: undefined, articleNumber: "e105" })), /12\(3\), Article e105\. /);
  assert.match(apaText(record({ volume: undefined, issue: undefined, pages: undefined })), /Journal of Tests\. Advance online publication\. https/);
  assert.match(apaText(record({ title: "Is it so? mRNA and p-values" })), /Is it so\? mRNA and p-values\. /);
  assert.match(apaText(record({ authors: [] })), /^Sleep and memory: A meta-analysis\. \(2026\)\. Journal/);
});

test("APA, RIS and BibTeX each put a suffix in their own place", () => {
  const jr = record({ authors: [{ family: "Smith", given: "John A.", suffix: "Jr." }] });
  assert.match(apaText(jr), /^Smith, J\. A\., Jr\. \(2026\)/);
  assert.match(toRis([jr]), /AU {2}- Smith, John A\., Jr\.\r\n/);
  assert.match(toBibtex([jr]), /author = \{Smith, Jr\., John A\.\}/);
});

test("APA: a preprint has an italic title and its server; over 20 authors are cut", () => {
  const preprint = record({ type: "preprint", container: "PsyArXiv", volume: undefined, issue: undefined, pages: undefined });
  assert.match(apaHtml(preprint), /\(2026\)\. <i>Sleep and memory: A meta-analysis\.<\/i> PsyArXiv\. https/);
  const many = Array.from({ length: 22 }, (_, i) => ({ family: `N${i + 1}`, given: "A" }));
  assert.match(apaText(record({ authors: many })), /N19, A\., … N22, A\. \(2026\)/);
  assert.doesNotMatch(apaText(record({ authors: many })), /N20|&/);
});

test("APA: a Chinese paper keeps whole names and no English wording", () => {
  const zh = record({ zh: true, title: "睡眠与记忆", authors: [{ family: "王芳" }, { family: "李强" }], container: "心理学报" });
  assert.equal(apaText(zh), "王芳, 李强. (2026). 睡眠与记忆. 心理学报, 12(3), 45–60. https://doi.org/10.1/a");
  assert.match(apaText({ ...zh, volume: undefined }), /心理学报\. 网络首发\. /);
});

test("BibTeX: braces, escapes, page dashes and one key per entry", () => {
  const out = toBibtex([record({ title: "fMRI of 50% & more" }), record({ title: "fMRI of 50% & more" })]);
  assert.match(out, /@article\{smith2026fmri,\n/);
  assert.match(out, /@article\{smith2026fmri_2,\n/);
  assert.match(out, /title = \{\{fMRI\} of 50\\% \\& more\}/);
  assert.match(out, /pages = \{45--60\}/);
  assert.match(toBibtex([record({ type: "preprint", container: "arXiv", doi: "10.48550/arXiv.2612.00001" })]), /@misc[\s\S]*eprint = \{2612\.00001\}/);
});

test("RIS and COinS carry the fields Zotero files a paper by", () => {
  const ris = toRis([record(), record({ type: "preprint", container: "bioRxiv" })]);
  assert.match(ris, /^TY {2}- JOUR\r\nTI {2}- Sleep/);
  assert.match(ris, /AU {2}- Smith, Jean-Luc A\.\r\n/);
  assert.match(ris, /SP {2}- 45\r\nEP {2}- 60\r\n/);
  assert.match(ris, /TY {2}- UNPD\r\n[\s\S]*PB {2}- bioRxiv/);
  assert.equal(ris.match(/ER {2}- \r\n/g)!.length, 2);
  const q = new URLSearchParams(coins(record()));
  assert.deepEqual([q.get("rft.jtitle"), q.get("rft.aulast"), q.get("rft_id")], ["Journal of Tests", "Smith", "info:doi/10.1/a"]);
});

test("a reference list is alphabetical", () => {
  const list = sortedForList([record({ authors: [{ family: "Zhou" }] }), record({ authors: [{ family: "adams" }] })]);
  assert.deepEqual(list.map((r) => r.authors[0]!.family), ["adams", "Zhou"]);
});

test("Crossref: the issue's year, joined subtitle, article numbers", () => {
  const r = recordFromCrossref(work("10.1000/X.1", "Sleep", { subtitle: ["A trial"], author: [{ name: "The Sleep Group" }] }))!;
  assert.deepEqual([r.title, r.year, r.month, r.pages], ["Sleep: A trial", 2026, 9, "45-60"]);
  assert.equal(recordFromCrossref(work("10.1000/x.2", "Sleep", { page: "1234567" }))!.articleNumber, "1234567");
  // Ahead of the issue: Sage registers the tail of the DOI, Taylor & Francis the manuscript's own pages, Wiley a serial number.
  for (const place of [{ page: "21677026251396803" }, { page: "1-18" }, { "article-number": "jcpp.70269" }]) {
    const ahead = recordFromCrossref(work("10.1177/21677026251396803", "Sleep", { volume: undefined, issue: undefined, page: undefined, ...place }))!;
    assert.deepEqual([ahead.articleNumber, ahead.pages, ahead.year], [undefined, undefined, 2025]);
  }
});

test("Crossref: names in capitals, initials, suffixes and groups", () => {
  const names = (author: object[]) => recordFromCrossref(work("10.1000/n", "Sleep", { author }))!.authors;
  assert.deepEqual(names([{ given: "JOHN", family: "O'BRIEN", suffix: "Jr" }, { given: "MATTHEW D.", family: "Lieberman" }, { given: "JPM", family: "Smith" }, { given: "JPM", family: "SMITH" }, { given: "ANN", family: "SMITH" }, { given: "WEI", family: "LI" }]),
    [{ family: "O'Brien", given: "John", suffix: "Jr." }, { family: "Lieberman", given: "Matthew D." }, { family: "Smith", given: "JPM" }, { family: "Smith", given: "JPM" }, { family: "Smith", given: "Ann" }, { family: "Li", given: "Wei" }]);
  assert.deepEqual(names([{ given: "James B. III", family: "Wyngaarden" }, { given: "Joseph J. Jr.", family: "Doyle" }, { name: "ENIGMA" }, { family: "ABCD Study" }]),
    [{ family: "Wyngaarden", given: "James B.", suffix: "III" }, { family: "Doyle", given: "Joseph J.", suffix: "Jr." }, { family: "ENIGMA" }, { family: "ABCD Study" }]);
});

test("Crossref: italics and indices in a title leave no gaps; a retracted paper has no citation", () => {
  assert.equal(recordFromCrossref(work("10.1000/t", "Parents (<i>TPAC</i>) and 5-HT<sub>1A</sub>\n<i>DSM-5</i>\n: a trial"))!.title, "Parents (TPAC) and 5-HT1A DSM-5: a trial");
  assert.equal(recordFromCrossref(work("10.1000/t", "Sleep", { "updated-by": [{ type: "retraction" }] })), null);
  assert.ok(recordFromCrossref(work("10.1000/t", "Sleep", { "updated-by": [{ type: "correction" }] })));
});

test("Crossref: a preprint names its server, or is not cited; other types are not papers", () => {
  const posted = (doi: string, url?: string) => recordFromCrossref(work(doi, "Sleep", { type: "posted-content", "container-title": [], posted: { "date-parts": [[2026, 12, 1]] }, ...(url ? { resource: { primary: { URL: url } } } : {}) }));
  assert.equal(posted("10.1101/2026.12.01.1", "https://www.biorxiv.org/x")!.container, "bioRxiv");
  assert.equal(posted("10.31234/osf.io/abcde_v1")!.container, "PsyArXiv");
  assert.equal(posted("10.9999/unknown"), null);
  assert.equal(recordFromCrossref(work("10.1000/b", "Sleep", { type: "book-chapter" })), null);
});

test("a Chinese journal's page: the Chinese tags, and no volume while it says 0", () => {
  const page = (volume: string) => `<meta name="citation_title" xml:lang="en" content="Sleep"><meta name="citation_title" xml:lang="zh" content="睡眠与记忆*">
    <meta name="citation_journal_title" xml:lang="zh" content="心理学报"><meta name="citation_authors" xml:lang="zh" content="王芳, 李强"><meta name="citation_publication_date" content="2026-12-25">
    <meta name="citation_doi" content="10.3724/SP.J.1041.2026.2532"><meta name="citation_volume" content="${volume}"><meta name="citation_issue" content="12"><meta name="citation_firstpage" content="2532">`;
  const r = recordFromJournalPage(page("58"), "https://journal.psych.ac.cn/x")!;
  assert.deepEqual([r.title, r.authors.length, r.volume, r.pages, r.doi, r.zh], ["睡眠与记忆", 2, "58", "2532", "10.3724/SP.J.1041.2026.2532", true]);
  assert.deepEqual([recordFromJournalPage(page("0"), "x")!.volume, recordFromJournalPage(page("0"), "x")!.pages], [undefined, undefined]);
  assert.equal(recordFromJournalPage("<title>404</title>", "x"), null);
});

test("lookup: a paper is matched by DOI and title; a neighbour's record is refused and retried later", async () => {
  const good = `10.5555/${T}.good`, wrong = `10.5555/${T}.wrong`;
  const title = `Working memory training and 5-HT 1A in older adults ${T}`;
  const a = await paper(`https://doi.org/${good}`, title), b = await paper(`https://doi.org/${wrong}`, `Attachment styles in adolescence ${T}`);
  works = [work(good, title.replace("5-HT 1A", "5-HT<sub>1A</sub>")), work(wrong, "An entirely different paper about fish")];
  assert.deepEqual(await lookupCitations(), { looked: 2, found: 1, errors: [] });
  const [found, missed] = [await stored(a), await stored(b)];
  assert.equal(found!.record.volume, "12");
  assert.equal(found!.next_try_at, null);
  assert.equal(missed!.record, null);
  assert.ok(missed!.next_try_at > new Date());
  // Nothing is due now, so nothing is asked.
  asked.length = 0;
  assert.equal((await lookupCitations()).looked, 0);
  assert.equal(asked.length, 0);

  const got = await app.inject({ method: "GET", url: `/api/site/items/citations?ids=${a},${b},nobody` });
  assert.deepEqual(Object.keys(got.json()), [a]);
  assert.equal((await app.inject({ method: "GET", url: `/api/site/items/${a}` })).json().citation.doi, good);
});

test("lookup: a paper ahead of its issue is looked up again, and a later miss keeps the record", async () => {
  const doi = `10.5555/${T}.ahead`, title = `Rumination and sleep in students ${T}`;
  const id = await paper(`https://doi.org/${doi}`, title);
  works = [work(doi, title, { volume: undefined, issue: undefined, page: undefined, "published-print": undefined, "published-online": { "date-parts": [[new Date().getUTCFullYear(), 1, 5]] } })];
  await lookupCitations();
  assert.ok((await stored(id))!.next_try_at > new Date());
  works = [];
  await sql`UPDATE paper_citations SET next_try_at = now() WHERE article_id = ${id}`;
  await sql`UPDATE paper_citations SET attempts = 6 WHERE article_id = ${id}`;
  await lookupCitations();
  assert.equal((await stored(id))!.record.title, title);
  assert.ok((await stored(id))!.next_try_at > new Date(), "still waiting for its volume");
});

test("lookup: an outage uses up no try", async () => {
  const id = await paper(`https://doi.org/10.5555/${T}.outage`, `Loneliness across the lifespan ${T}`);
  down = true;
  await assert.rejects(lookupCitations(), /citations: /);
  down = false;
  assert.equal(await stored(id), undefined);
  await sql`DELETE FROM articles WHERE id = ${id}`;
});

test("lookup: with nothing but a title, the whole title and the year have to agree", async () => {
  const title = `Sleep quality and mood in primary school children ${T}`;
  const id = await paper(`https://example.org/articles/${T}`, title);
  const year = new Date().getUTCFullYear(), at = { "published-print": { "date-parts": [[year]] } };
  const again = () => sql`UPDATE paper_citations SET next_try_at = now() WHERE article_id = ${id}`;
  works = [work("10.5555/longer", `${title} and teens`, at), work("10.5555/older", title, { "published-print": { "date-parts": [[year - 5]] }, "published-online": undefined })];
  await lookupCitations();
  assert.equal((await stored(id))!.record, null);
  works = [work("10.5555/same", title, at)];
  await again();
  await lookupCitations();
  assert.equal((await stored(id))!.record.doi, "10.5555/same");
});

test("lookup: arXiv papers come from arXiv, with particles in the family name", async () => {
  const number = `2612.${String(Math.floor(Math.random() * 90000) + 10000)}`;
  const id = await paper(`https://arxiv.org/abs/${number}`, `Language models and theory of mind ${T}`);
  feed = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/${number}v2</id><published>2026-12-20T00:00:00Z</published><title>Language models and
    theory of mind ${T}</title><author><name>Anna van der Berg</name></author><author><name>John Smith Jr.</name></author></entry></feed>`;
  await lookupCitations();
  const { record: r } = (await stored(id))!;
  assert.deepEqual([r.container, r.doi, r.authors, r.title], ["arXiv", `10.48550/arXiv.${number}`, [{ family: "van der Berg", given: "Anna" }, { family: "Smith", given: "John", suffix: "Jr." }], `Language models and theory of mind ${T}`]);
});
