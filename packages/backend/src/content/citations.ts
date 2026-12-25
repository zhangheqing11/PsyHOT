// Bibliographic records for citation export. A reader's reference list must be right, so a record comes only
// from whoever registers or publishes the paper: Crossref by DOI, publisher article number or exact title;
// the Chinese journals' own pages (their Chinese names and titles are not in Crossref); arXiv's listing for
// arXiv papers. A paper none of them identifies has no citation. Runs in the worker; all sources are free.
import * as cheerio from "cheerio";
import { z } from "zod";
import type { CitationAuthor, CitationRecord } from "@aihot/contracts/citation";
import { sql } from "../db.ts";
import { describeError } from "../lib/error-text.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { sameTitle } from "./abstracts.ts";
import { crossref } from "./paper-metadata.ts";
import { doiForms, normalizeDoi, normalizePaperTitle, paperDoiFromUrl, paperPiiFromUrl, psyarxivId } from "./paper-references.ts";

/** Days to the next look after a miss; given up after the last. */
const RETRY_DAYS = [1, 3, 7, 14, 30, 60];
/** A paper online ahead of its issue is looked up again until it has a volume, for this long. */
const ISSUE_WAIT_DAYS = 14;
const ISSUE_WAIT_LIMIT_DAYS = 400;
const DAY = 86400_000;
/** Crossref takes one list request at a time, about one a second. */
const PAUSE_MS = 1_500;
const PER_BATCH = 40;
/** Journals whose article pages state their own bibliographic record in citation_* tags. */
const JOURNAL_PAGES = /^https:\/\/(?:journal\.psych\.ac\.cn|jps\.ecnu\.edu\.cn)\/.*\/?CN\//;

const Dates = z.object({ "date-parts": z.array(z.array(z.number().nullable())) }).optional();
const Work = z.object({
  DOI: z.string(), type: z.string(),
  title: z.array(z.string()).min(1), subtitle: z.array(z.string()).default([]),
  "container-title": z.array(z.string()).default([]), "group-title": z.string().optional(),
  resource: z.object({ primary: z.object({ URL: z.string() }) }).nullish(),
  author: z.array(z.object({ given: z.string().optional(), family: z.string().optional(), name: z.string().optional(), suffix: z.string().optional() })).default([]),
  volume: z.string().optional(), issue: z.string().optional(), page: z.string().optional(), "article-number": z.string().optional(),
  "published-print": Dates, "published-online": Dates, issued: Dates, posted: Dates,
  "alternative-id": z.array(z.string()).default([]), "updated-by": z.array(z.object({ type: z.string().optional() })).default([]),
});
const SELECT = "DOI,type,title,subtitle,container-title,group-title,resource,author,volume,issue,page,article-number,published-print,published-online,issued,posted,alternative-id,updated-by";
const LIST = { timeoutMs: 60_000, maxBytes: 12_000_000 };

/** The server that hosts a preprint; one that cannot be named is not cited. */
function preprintServer(w: z.infer<typeof Work>): string {
  if (w["group-title"] === "PsyArXiv" || /^10\.31234\//.test(w.DOI)) return "PsyArXiv";
  const host = /^https?:\/\/([^/]+)/.exec(w.resource?.primary.URL ?? "")?.[1] ?? "";
  return /(?:^|\.)biorxiv\.org$/.test(host) ? "bioRxiv" : /(?:^|\.)medrxiv\.org$/.test(host) ? "medRxiv" : /(?:^|\.)researchsquare\.com$/.test(host) ? "Research Square" : "";
}

/** Wiley writes the typographic hyphen, which a search or a reference manager does not match. */
const plain = (s: string | undefined) => collapseWhitespace(stripTags(s ?? "")).replace(/‐/g, "-");
/** Italics and indices are part of a word: "5-HT<sub>1A</sub>", "(<i>DSM-5</i>)". */
const titleText = (s: string | undefined) => plain(s?.replace(/<\/?(?:i|b|em|strong|su[bp]|sc|scp|u|tt)\b[^>]*>/gi, "")).replace(/\(\s+/g, "(").replace(/\s+([),:;?])/g, "$1");

const CAPITALS = /^\p{Lu}[\p{Lu}'’ -]{2,}$/u;
const capitalised = (name: string) => name.toLowerCase().replace(/(^|[\s'’-])(\p{L})/gu, (_, gap: string, c: string) => gap + c.toUpperCase());
const SUFFIX = /[\s,]+(J[rR]\.?|S[rR]\.?|II|III|IV)$/;

/** A person's name as registered: some publishers use capitals ("SMITH, MATTHEW D."), some run "Jr." into the name. */
function person(rawFamily: string, rawGiven: string, stated = ""): CitationAuthor {
  const suffix = stated || SUFFIX.exec(rawGiven)?.[1] || SUFFIX.exec(rawFamily)?.[1];
  const family = rawFamily.replace(SUFFIX, ""), shouted = CAPITALS.test(family) || /^\p{Lu}{2}$/u.test(family);
  // Up to three capitals are initials ("JPM"), unless they read as a name beside a family name in capitals ("ANN SMITH").
  const given = rawGiven.replace(SUFFIX, "").split(" ").map((w) => (CAPITALS.test(w) && (w.length > 3 || (shouted && /[AEIOUY]/.test(w))) ? capitalised(w) : w)).join(" ");
  return { family: shouted ? capitalised(family) : family, given, ...(suffix ? { suffix: suffix.replace(/^([js]r)\.?$/i, (_, s: string) => `${s[0]!.toUpperCase()}r.`) } : {}) };
}

function ymd(dates: z.infer<typeof Dates>): Pick<CitationRecord, "year" | "month" | "day"> | null {
  const [year, month, day] = dates?.["date-parts"][0] ?? [];
  return year ? { year, ...(month ? { month } : {}), ...(month && day ? { day } : {}) } : null;
}

export function recordFromCrossref(raw: unknown): (CitationRecord & { doi: string }) | null {
  const parsed = Work.safeParse(raw);
  if (!parsed.success) return null;
  const w = parsed.data;
  const doi = normalizeDoi(w.DOI);
  const preprint = w.type === "posted-content";
  if (!doi || (!preprint && w.type !== "journal-article")) return null;
  // A retracted paper is not offered for citing.
  if (w["updated-by"].some((u) => /retract|withdraw|removal/i.test(u.type ?? ""))) return null;
  // JMIR's record keeps the mark of the manuscript's preprint until the article's own is deposited.
  const main = titleText(w.title[0]).replace(/\s*\(Preprint\)$/, ""), sub = titleText(w.subtitle[0]);
  const title = sub && !normalizePaperTitle(main).includes(normalizePaperTitle(sub)) ? `${main}${/[:?!–—]$/.test(main) ? "" : ":"} ${sub}` : main;
  const container = preprint ? preprintServer(w) : plain(w["container-title"][0]);
  // The year of a paper in an issue is the issue's; before that, the year it went online.
  const date = (w.volume ? ymd(w["published-print"]) : null) ?? ymd(w.posted) ?? ymd(w["published-online"]) ?? ymd(w.issued);
  if (!title || !container || !date) return null;
  const authors = w.author.map((a): CitationAuthor => {
    const family = plain(a.family), given = plain(a.given);
    return given && family ? person(family, given, plain(a.suffix)) : { family: family || plain(a.name) || given };
  }).filter((a) => a.family);
  // Ahead of its issue a paper has no place in it: publishers register the manuscript's own pages ("1-18") or a serial number.
  const page = w.volume ? plain(w.page) : "";
  const number = (w.volume && plain(w["article-number"])) || (/^[a-z]?\d{5,}$|^e\d+$/i.test(page) ? page : "");
  return {
    type: preprint ? "preprint" : "article", title, authors, container, ...date, doi, url: `https://doi.org/${doi}`,
    ...(w.volume ? { volume: w.volume } : {}), ...(w.issue ? { issue: w.issue } : {}),
    ...(number ? { articleNumber: number } : page ? { pages: page } : {}),
  };
}

/** The citation_* tags of a Chinese journal's article page. */
export function recordFromJournalPage(html: string, url: string): CitationRecord | null {
  const $ = cheerio.load(html);
  const meta = (name: string) => {
    const tags = $(`meta[name="${name}"]`).toArray();
    const zh = tags.find((el) => $(el).attr("xml:lang") === "zh") ?? tags.find((el) => !$(el).attr("xml:lang"));
    return zh ? plain($(zh).attr("content")) : "";
  };
  const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(meta("citation_publication_date") || meta("citation_online_date"));
  const title = meta("citation_title").replace(/\s*[*＊]+$/, ""), container = meta("citation_journal_title");
  const authors = meta("citation_authors").split(/[,，;；]\s*/).map((name) => ({ family: name.trim() })).filter((a) => a.family);
  // A notice of the journal's office has no author.
  if (!date || !title || !container || authors.length === 0) return null;
  const stated = meta("citation_doi"), doi = normalizeDoi(stated) === stated.toLowerCase() ? stated : null, volume = meta("citation_volume"), issue = meta("citation_issue");
  const pages = [meta("citation_firstpage"), meta("citation_lastpage")].filter(Boolean).join("-");
  // "0" stands for a volume not assigned yet.
  const inIssue = Number(volume) > 0;
  return {
    type: "article", title, authors, container, year: Number(date[1]), month: Number(date[2]), day: Number(date[3]), zh: true, url,
    ...(doi ? { doi } : {}), ...(inIssue ? { volume, ...(Number(issue) > 0 ? { issue } : {}), ...(pages ? { pages } : {}) } : {}),
  };
}

const PARTICLE = /^(?:van|von|der|den|de|del|della|di|da|dos|das|du|la|le|ter|ten|al|el|bin)$/i;

/** "Mary van der Berg" → van der Berg, Mary. arXiv lists names in reading order. */
function splitName(name: string): CitationAuthor {
  const parts = name.replace(SUFFIX, "").split(/\s+/);
  let at = parts.length - 1;
  while (at > 1 && PARTICLE.test(parts[at - 1]!)) at -= 1;
  return at > 0 ? person(parts.slice(at).join(" "), parts.slice(0, at).join(" "), SUFFIX.exec(name)?.[1]) : { family: name };
}

interface Row { id: string; url: string; title: string; original_title: string | null; doi: string | null; attempts: number; held: boolean; year: number }

/** arXiv's own API: its feed runs affiliations and TeX accents into the author names. */
async function arxivRecords(ids: string[]): Promise<Map<string, CitationRecord>> {
  const url = `${process.env.ARXIV_API_URL ?? "https://export.arxiv.org/api"}/query?id_list=${ids.map(encodeURIComponent).join(",")}&max_results=${ids.length}`;
  const response = await guardedFetch(url, LIST);
  if (response.status !== 200) throw new Error(`arXiv HTTP ${response.status}`);
  const $ = cheerio.load(response.text(), { xml: true });
  const records = new Map<string, CitationRecord>();
  for (const el of $("entry").toArray()) {
    const text = (tag: string) => collapseWhitespace($(el).children(tag).first().text());
    const id = /\/abs\/(.+?)(?:v\d+)?$/.exec(text("id"))?.[1], date = /^(\d{4})-(\d{2})-(\d{2})/.exec(text("published"));
    const authors = $(el).children("author").toArray().map((a) => collapseWhitespace($(a).children("name").text())).filter(Boolean).map(splitName);
    if (!id || !date || authors.length === 0) continue;
    records.set(id, {
      type: "preprint", title: text("title"), authors, container: "arXiv", year: Number(date[1]), month: Number(date[2]), day: Number(date[3]),
      doi: `10.48550/arXiv.${id}`, url: `https://arxiv.org/abs/${id}`,
    });
  }
  return records;
}

async function store(row: Row, record: CitationRecord | null): Promise<void> {
  const published = record ? Date.UTC(record.year, (record.month ?? 12) - 1, record.day ?? 1) : 0;
  const awaitsIssue = record?.type === "article" && !record.volume && Date.now() - published < ISSUE_WAIT_LIMIT_DAYS * DAY;
  const days = record ? (awaitsIssue ? ISSUE_WAIT_DAYS : null) : row.held ? (row.attempts * ISSUE_WAIT_DAYS < ISSUE_WAIT_LIMIT_DAYS ? ISSUE_WAIT_DAYS : null) : RETRY_DAYS[row.attempts] ?? null;
  // A miss never takes back a record found before.
  await sql`
    INSERT INTO paper_citations (article_id, record, attempts, next_try_at)
    VALUES (${row.id}, ${record ? sql.json(record as never) : null}, 1, ${days === null ? null : new Date(Date.now() + days * DAY)})
    ON CONFLICT (article_id) DO UPDATE SET record = coalesce(EXCLUDED.record, paper_citations.record),
      attempts = paper_citations.attempts + 1, next_try_at = EXCLUDED.next_try_at, checked_at = now()`;
}

const pause = () => new Promise((resolve) => setTimeout(resolve, Number(process.env.CROSSREF_PAUSE_MS ?? PAUSE_MS)));

interface Found { record: CitationRecord & { doi: string }; /** The publisher's own article numbers. */ ids: string[] }
const bare = (id: string) => id.replace(/[^a-z0-9]/gi, "").toUpperCase().replace(/^PII/, "");

async function crossrefList(query: string, rows: number): Promise<Found[]> {
  const data = z.object({ message: z.object({ items: z.array(z.unknown()) }) }).parse(await crossref(`/works?${query}&rows=${rows}&select=${SELECT}`, LIST));
  return data.message.items.flatMap((raw) => {
    const record = recordFromCrossref(raw);
    return record ? [{ record, ids: Work.parse(raw)["alternative-id"].map(bare) }] : [];
  });
}

/** A DOI taken from a list or a page may be a neighbour's: the title has to agree as well. */
const matches = (row: Row, record: CitationRecord) => [row.original_title, row.title].some((t) => t && (sameTitle(t, record.title) || solid(record.title).startsWith(solid(t))));
/** Feeds and registrars space "5-HT 1A" and "CO 2" differently. */
const solid = (title: string) => normalizePaperTitle(title).replaceAll(" ", "");

/** The registered spellings a paper's DOI may have. PsyArXiv registers by version, with or without "osf.io/". */
function registeredForms(doi: string): string[] {
  const id = psyarxivId(doi);
  return id ? [...doiForms(doi), `10.31234/osf.io/${id}_v1`, `10.31234/${id}_v1`] : [doi];
}

function doiOf(row: Row): string | null {
  const osf = /^https:\/\/osf\.io\/([a-z0-9]{5})(?:_v\d+)?\/?$/.exec(row.url)?.[1];
  return paperDoiFromUrl(row.url) ?? (osf ? `10.31234/osf.io/${osf}` : null) ?? (row.doi ? normalizeDoi(row.doi) : null);
}

const chunk = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export interface CitationRun { looked: number; found: number; errors: string[] }

/** Looks up papers of the public pool that have no record yet, or whose record waits for its issue; picks first. */
export async function lookupCitations(limits = { arxiv: 100, byNumber: 120, byTitle: 6, pages: 8 }): Promise<CitationRun> {
  const rows = await sql<Row[]>`
    SELECT a.id, a.url, a.title, p.original_title, al.doi, coalesce(c.attempts, 0) AS attempts,
      c.record IS NOT NULL AS held, extract(year FROM coalesce(a.published_at, a.discovered_at))::int AS year
    FROM publications p JOIN articles a ON a.id = p.article_id JOIN sources s ON s.id = a.source_id
    LEFT JOIN abstract_lookups al ON al.article_id = a.id
    LEFT JOIN paper_citations c ON c.article_id = a.id
    WHERE p.eligible AND s.content_role = 'literature' AND a.duplicate_of IS NULL
      AND (c.article_id IS NULL OR c.next_try_at <= now())
    ORDER BY (c.article_id IS NULL) DESC, p.selected DESC, a.discovered_at DESC, a.id LIMIT 600`;
  const run: CitationRun = { looked: 0, found: 0, errors: [] };
  const done = async (row: Row, record: CitationRecord | null) => {
    await store(row, record);
    run.looked += 1;
    if (record) run.found += 1;
  };
  // An outage leaves the papers due, without using up a try.
  const attempt = async (work: () => Promise<void>) => {
    try { await work(); } catch (error) { run.errors.push(describeError(error)); }
    await pause();
  };

  const arxiv: Row[] = [], pages: Row[] = [], titles: Row[] = [], numbered: Array<{ row: Row; doi: string }> = [], articles: Array<{ row: Row; pii: string }> = [];
  for (const row of rows) {
    const doi = doiOf(row), pii = paperPiiFromUrl(row.url);
    if (JOURNAL_PAGES.test(row.url)) pages.push(row);
    else if (doi?.startsWith("10.48550/arxiv.")) arxiv.push(row);
    else if (doi) numbered.push({ row, doi });
    else if (pii) articles.push({ row, pii });
    else titles.push(row);
  }

  if (arxiv.length > 0 && limits.arxiv > 0) await attempt(async () => {
    const batch = arxiv.slice(0, limits.arxiv), idOf = (row: Row) => doiOf(row)!.replace("10.48550/arxiv.", "");
    const found = await arxivRecords(batch.map(idOf));
    for (const row of batch) await done(row, found.get(idOf(row)) ?? null);
  });

  for (const batch of chunk(numbered.slice(0, limits.byNumber), PER_BATCH)) await attempt(async () => {
    const forms = new Map(batch.map(({ row, doi }) => [row.id, registeredForms(doi)]));
    const found = await crossrefList(`filter=${[...forms.values()].flat().map((doi) => `doi:${encodeURIComponent(doi)}`).join(",")}`, 200);
    // normalizeDoi drops the version, so the first version answers for the paper.
    const byDoi = new Map(found.map(({ record }) => [record.doi, record]));
    for (const { row, doi } of batch) {
      const record = doiForms(doi).map((form) => byDoi.get(form)).find((r) => r && matches(row, r));
      await done(row, record ?? null);
    }
  });

  for (const batch of chunk(articles.slice(0, limits.byNumber), PER_BATCH)) await attempt(async () => {
    const found = await crossrefList(`filter=${batch.map(({ pii }) => `alternative-id:${encodeURIComponent(pii)}`).join(",")}`, 200);
    for (const { row, pii } of batch) await done(row, found.find((f) => f.ids.includes(pii) && matches(row, f.record))?.record ?? null);
  });

  for (const row of titles.slice(0, limits.byTitle)) await attempt(async () => {
    const title = row.original_title ?? row.title;
    const found = await crossrefList(`query.bibliographic=${encodeURIComponent(title)}`, 5);
    // Nothing but the title identifies it here, so the title has to agree in full, and the year with it.
    const exact = found.filter(({ record }) => record.type === "article" && normalizePaperTitle(title) === normalizePaperTitle(record.title) && Math.abs(record.year - row.year) <= 1);
    // Editorials share titles: two exact matches identify neither.
    await done(row, exact.length === 1 ? exact[0]!.record : null);
  });

  // One page that does not answer waits its turn like a miss, so that it cannot hold up the others.
  for (const row of pages.slice(0, limits.pages)) {
    let record: CitationRecord | null = null;
    await attempt(async () => {
      const response = await guardedFetch(row.url, { timeoutMs: 20_000, maxBytes: 3_000_000 });
      if (response.status !== 200) throw new Error(`${new URL(row.url).host} HTTP ${response.status}`);
      record = recordFromJournalPage(response.text(), row.url);
    });
    await done(row, record);
  }
  if (run.looked === 0 && run.errors.length > 0) throw new Error(`citations: ${run.errors[0]}`);
  return run;
}
