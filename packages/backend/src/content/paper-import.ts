// The one way a paper enters by its DOI, for papers found through coverage (paper-backfill.ts) and
// through PsyBrain. Metadata is read before the transaction; inside it the DOI is locked, so any number
// of concurrent imports, preprint versions and publisher addresses end in one article, which then takes
// the ordinary processing, scoring and publication path.
import { sql, type Db } from "../db.ts";
import { sha256 } from "../lib/ids.ts";
import { cjkRatio } from "../lib/text.ts";
import { identityKeyForUrl } from "../lib/url.ts";
import { queueProcessing } from "../jobs/content.ts";
import { journalAbstractIssue } from "./journal-abstract.ts";
import { lockPaperDoi, upsertMaterial } from "./materials.ts";
import { fetchPaperByDoi, type PaperMetadata } from "./paper-metadata.ts";
import { doiForms, normalizeDoi, normalizePaperTitle, paperDoiFromUrl, paperPiiFromUrl, psyarxivId, psyarxivIdentities } from "./paper-references.ts";

/** A paper found this long after it appeared is still news on the day it is found; an older one is archived. */
export const PAPER_NEWS_MS = 90 * 24 * 3600 * 1000;
export const PAPER_ARCHIVE = "paper-archive";

export interface PaperImportOptions {
  via: "coverage" | "psybrain";
  /** The paper's title as the finder has it: a DOI registered under an unrelated title is refused. */
  title?: string;
  discoveredAt?: Date;
}
export interface PaperImportResult { articleId: string | null; status: "existing" | "created" | "not_found" | "paused" }

export async function importPaperByDoi(doi: string, opts: PaperImportOptions, db: Db = sql): Promise<PaperImportResult> {
  const key = normalizeDoi(doi);
  if (!key) return { articleId: null, status: "not_found" };
  const known = await paperByDoi(db, key);
  if (known) return { articleId: known, status: "existing" };
  const work = await fetchPaperByDoi(key);
  if (!work || (opts.title && !sameWork(opts.title, work.title))) return { articleId: null, status: "not_found" };
  return importPaper(work, opts, db);
}

/** Stores a paper whose metadata is already confirmed. */
export async function importPaper(work: PaperMetadata, opts: PaperImportOptions, db: Db = sql): Promise<PaperImportResult> {
  const run = (tx: Db) => store(tx, work, opts);
  return "begin" in db ? (db as typeof sql).begin(run) : run(db);
}

async function paperByDoi(db: Db, doi: string): Promise<string | null> {
  const [row] = await db<{ id: string }[]>`SELECT coalesce(a.duplicate_of,a.id) AS id FROM paper_doi_registry r
    JOIN articles a ON a.id=r.article_id WHERE r.doi=ANY(${doiForms(doi)}::text[]) LIMIT 1`;
  return row?.id ?? null;
}

/** Titles in one script that share under a third of the shorter one's words belong to different works. */
function sameWork(a: string, b: string): boolean {
  if ((cjkRatio(a) > 0.3) !== (cjkRatio(b) > 0.3)) return true; // a translated title proves nothing
  const words = (s: string) => new Set(cjkRatio(s) > 0.3 ? s.match(/\p{Script=Han}/gu) : normalizePaperTitle(s).split(" ").filter((w) => w.length > 3));
  const [x, y] = [words(a), words(b)];
  const shorter = Math.min(x.size, y.size);
  return shorter === 0 || [...x].filter((w) => y.has(w)).length / shorter >= 1 / 3;
}

async function store(tx: Db, work: PaperMetadata, opts: PaperImportOptions): Promise<PaperImportResult> {
  await lockPaperDoi(tx, work.doi);
  const publisherIds = [...new Set([...work.alternativeIds, work.doi.split("/")[1] ?? "", paperPiiFromUrl(work.url) ?? ""]
    .map((s) => s.replace(/[^a-z0-9]/gi, "").toUpperCase()).filter((s) => /^S?[0-9X]{16,17}$/.test(s)))].sort();
  for (const pii of publisherIds) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`paper-pii:${pii}`},0))`;
  const known = await paperByDoi(tx, work.doi);
  if (known) return { articleId: known, status: "existing" };

  let id = await storedPaper(tx, work, publisherIds);
  let status: PaperImportResult["status"] = "existing";
  if (id) await fillAbstract(tx, id, work);
  else {
    const sourceId = await sourceFor(tx, work);
    if (!sourceId) return { articleId: null, status: "paused" };
    // News of a paper can come before the day it is registered as published: it is dated no earlier than that day.
    const found = opts.discoveredAt ?? new Date();
    const discoveredAt = work.publishedAt && work.publishedAt > found && work.publishedAt <= new Date() ? work.publishedAt : found;
    // Without a reliable date nobody can tell a new paper from an old one, so it is archived too.
    const archived = !work.publishedAt || discoveredAt.getTime() - work.publishedAt.getTime() > PAPER_NEWS_MS;
    // A page kept as coverage (a web lookup's result) may hold this address; it does not become the paper.
    const [taken] = await tx`SELECT 1 FROM articles WHERE identity_key=${identityKeyForUrl(work.url)}`;
    const result = await upsertMaterial({
      sourceId, url: work.url, identityKey: taken ? `doi:${work.doi}` : undefined, title: work.title, author: work.author, language: cjkRatio(work.title) > 0.3 ? "zh" : "en",
      publishedAt: work.publishedAt, discoveredAt, excerpt: work.abstract, bodyStatus: "unconfirmed", via: "fetch",
      backfill: archived ? PAPER_ARCHIVE : null, staleAfterMs: PAPER_NEWS_MS,
      raw: { paperImport: { doi: work.doi, via: opts.via } },
    }, tx);
    id = result.articleId;
    if (result.created) {
      status = "created";
      // The editor's own switch, so every exit follows it and the admin shows why (and can clear it).
      if (archived) await tx`INSERT INTO editorial_overrides (article_id,fields,reason,updated_by)
        VALUES (${id},${tx.json({ selected: false })},'发现时发表已超过 90 天（或没有可靠的发表日期），只收录归档，不参加精选','paper-import')
        ON CONFLICT (article_id) DO NOTHING`;
      if (work.abstract) await tx`INSERT INTO abstract_lookups (article_id,doi,found_at,provider)
        VALUES (${id},${work.doi},now(),${work.abstractProvider}) ON CONFLICT (article_id) DO NOTHING`;
    }
    if (result.created || result.revised) await queueProcessing(id, { db: tx });
  }
  await tx`INSERT INTO paper_doi_registry (doi,article_id,publisher_ids) VALUES (${work.doi},${id},${publisherIds}) ON CONFLICT DO NOTHING`;
  return { articleId: id, status };
}

/** The paper as a journal or preprint feed already stored it: by DOI, address or publisher id, else by its exact title. */
async function storedPaper(tx: Db, work: PaperMetadata, publisherIds: string[]): Promise<string | null> {
  const tag = work.preprint ? "预印本" : "期刊";
  // A short title ("Reply", "In this issue") is shared by many works.
  const title = normalizePaperTitle(work.title);
  const distinctive = title.length >= 20 || (title.match(/\p{Script=Han}/gu)?.length ?? 0) >= 8;
  const psyarxiv = psyarxivId(work.doi);
  const identities = [identityKeyForUrl(work.url), identityKeyForUrl(`https://doi.org/${work.doi}`), ...(psyarxiv ? psyarxivIdentities(psyarxiv) : [])].filter((k) => k !== null);
  const candidates = await tx<{ id: string; url: string; identity_key: string; lookup_doi: string | null; source_id: string; name: string; config: string }[]>`
    SELECT DISTINCT a.id,a.url,a.identity_key,l.doi AS lookup_doi,s.id AS source_id,s.name,s.config::text AS config FROM articles a JOIN sources s ON s.id=a.source_id
    LEFT JOIN abstract_lookups l ON l.article_id=a.id
    WHERE a.duplicate_of IS NULL AND s.first_party AND s.kind <> 'mp_account' AND s.tags @> ARRAY[${tag}]::text[]
      AND (lower(l.doi)=${work.doi}
        OR a.identity_key=ANY(${identities}::text[])
        OR lower(a.url) LIKE ${`%${work.doi.replace(/[\\%_]/g, "\\$&")}%`}
        OR regexp_replace(lower(a.url),'[^a-z0-9]','','g') LIKE ANY(${publisherIds.map((x) => `%${x.toLowerCase()}%`)}::text[])
        OR (${distinctive} AND btrim(lower(regexp_replace(regexp_replace(a.title,'^[[](Articles?|Reviews?|Personal View|Comment|Correspondence|Editorial|News|Letters?)[]][[:space:]]*','','gi'),'[^[:alnum:]]+',' ','g')))=${title}))
      AND NOT EXISTS (SELECT 1 FROM paper_doi_registry d WHERE d.article_id=a.id AND NOT d.doi=ANY(${doiForms(work.doi)}::text[]))
    LIMIT 10`;
  const doiOf = (a: { url: string; lookup_doi: string | null }) => paperDoiFromUrl(a.url) ?? (a.lookup_doi ? normalizeDoi(a.lookup_doi) : null);
  const forms = doiForms(work.doi);
  const matches = candidates.filter((a) => forms.includes(doiOf(a) ?? work.doi));
  const direct = matches.filter((a) => forms.includes(doiOf(a) ?? "") || publisherIds.includes(paperPiiFromUrl(a.url) ?? "") || identities.includes(a.identity_key));
  if (direct.length) return direct[0]!.id;
  // "Treatment-resistant depression" is a title in many journals: it only names a paper within its own, and not against another publisher id.
  const titled = matches.filter((a) => sameVenue({ id: a.source_id, name: a.name, config: a.config }, work) && !(publisherIds.length && paperPiiFromUrl(a.url)));
  if (titled.length > 1) throw new Error("题名匹配到多篇已入库论文，需核对 DOI");
  return titled[0]?.id ?? null;
}

/** A stored paper that never got its abstract takes the one just found and is analysed again. */
async function fillAbstract(tx: Db, id: string, work: PaperMetadata): Promise<void> {
  if (!work.abstract) return;
  const [a] = await tx`SELECT a.source_id,a.url,a.title,a.excerpt,a.published_at,s.enabled,s.participation_mode,
      EXISTS(SELECT 1 FROM abstract_lookups l WHERE l.article_id=a.id AND l.found_at IS NOT NULL) AS identified
    FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.id=${id} FOR UPDATE OF a`;
  if (!a?.enabled || a.participation_mode !== "editorial" || !journalAbstractIssue(a.excerpt, { identified: a.identified })) return;
  const result = await upsertMaterial({ sourceId: a.source_id, url: a.url, title: a.title, excerpt: work.abstract, publishedAt: a.published_at ?? work.publishedAt, via: "fetch" }, tx);
  await tx`INSERT INTO abstract_lookups (article_id,doi,found_at,provider) VALUES (${id},${work.doi},now(),${work.abstractProvider})
    ON CONFLICT (article_id) DO UPDATE SET doi=EXCLUDED.doi,found_at=EXCLUDED.found_at,provider=EXCLUDED.provider,updated_at=now()`;
  if (result.revised) await queueProcessing(id, { db: tx });
}

/** Connected preprint feeds by server; arXiv has one per category (rss-arxiv-cs-hc). */
const PREPRINT_SOURCES: Record<string, string> = { PsyArXiv: "json-psyarxiv", medRxiv: "rss-medrxiv-psychiatry" };
const T1_SERVERS = ["PsyArXiv", "medRxiv", "bioRxiv"];

const journalName = (s: string) => normalizePaperTitle(s.split(" · ")[0]!.replace(/&/g, " and ")).replace(/^the /, "");

const connectedPreprints = (work: PaperMetadata) => work.arxivCategory ? `rss-arxiv-${work.arxivCategory.toLowerCase().replace(".", "-")}` : PREPRINT_SOURCES[work.journal];

/** The name readers see: a server says it holds preprints, as PsyArXiv's own source does. */
const venueName = (work: PaperMetadata) => work.preprint ? `${work.journal} 预印本` : work.journal;

/** Whether a source is the work's journal or preprint server. */
function sameVenue(s: { id: string; name: string; config: string }, work: PaperMetadata): boolean {
  if (work.preprint) return s.id === connectedPreprints(work) || s.name === venueName(work);
  return journalName(s.name) === journalName(work.journal) || work.issns.some((issn) => s.config.includes(issn));
}

/** The connected source of the journal or server, else an on-demand one; null when it is paused. */
async function sourceFor(tx: Db, work: PaperMetadata): Promise<string | null> {
  const tag = work.preprint ? "预印本" : "期刊";
  const sources = await tx<{ id: string; name: string; config: string; active: boolean }[]>`
    SELECT id,name,config::text AS config,(enabled AND participation_mode='editorial') AS active FROM sources
    WHERE first_party AND kind <> 'mp_account' AND tags @> ARRAY[${tag}]::text[] ORDER BY active DESC,(kind='external'),id`;
  const source = sources.find((s) => s.id === connectedPreprints(work)) ?? sources.find((s) => sameVenue(s, work));
  if (source) return source.active ? source.id : null;
  const id = `paper-${work.preprint ? "preprint" : "journal"}-${sha256(work.issns[0] ?? work.journal.toLowerCase()).slice(0, 16)}`;
  await tx`INSERT INTO sources (id,name,kind,tier,tags,track,content_role,first_party,site_fulltext,syndicate_fulltext,imported_from,config)
    VALUES (${id},${venueName(work)},'external',${work.preprint && !T1_SERVERS.includes(work.journal) ? "T2" : "T1"},${[tag, "按需补收"]},'academic','literature',true,false,false,'paper-import',${tx.json({ issn: work.issns[0] ?? null })})
    ON CONFLICT (id) DO NOTHING`;
  return id;
}
