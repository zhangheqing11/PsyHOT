// What free scholarly registries say about a paper: Crossref (journals, bioRxiv, medRxiv, PsyArXiv), the
// OSF API (its preprint servers), the arXiv API, and bioRxiv's own for DOIs it has not registered yet. Only DOIs, PIIs and labelled titles are sent.
import * as cheerio from "cheerio";
import { z } from "zod";
import { SITE } from "@aihot/industry/site";
import { guardedFetch } from "../lib/http-fetch.ts";
import { stripTags, collapseWhitespace } from "../lib/text.ts";
import { doiForms, normalizeDoi, normalizePaperTitle, paperDoiFromUrl, psyarxivId, type PaperReference } from "./paper-references.ts";
import { journalAbstractIssue } from "./journal-abstract.ts";
import { invertedToText } from "./abstracts.ts";

const DateParts = z.object({ "date-parts": z.array(z.array(z.number().nullable())) }).optional();
const Work = z.object({
  DOI: z.string(), title: z.array(z.string()).min(1), type: z.string(), subtype: z.string().optional(),
  "container-title": z.array(z.string()).default([]), ISSN: z.array(z.string()).default([]),
  institution: z.array(z.object({ name: z.string() })).default([]), "group-title": z.string().optional(),
  "alternative-id": z.array(z.string()).default([]),
  "update-to": z.array(z.object({ type: z.string().optional() })).default([]),
  "updated-by": z.array(z.object({ type: z.string().optional() })).default([]),
  abstract: z.string().optional(), URL: z.string().optional(),
  resource: z.object({ primary: z.object({ URL: z.string() }) }).optional(),
  "published-online": DateParts, published: DateParts, issued: DateParts, posted: DateParts, created: DateParts,
  author: z.array(z.object({ given: z.string().optional(), family: z.string().optional() })).default([]),
});

export interface PaperMetadata {
  doi: string; title: string;
  /** The journal, or the preprint server. */
  journal: string;
  preprint: boolean;
  /** The arXiv primary category (cs.HC), which decides the connected source. */
  arxivCategory: string | null;
  issns: string[]; url: string;
  publishedAt: Date | null; abstract: string | null; author: string | null;
  alternativeIds: string[];
  abstractProvider: string | null;
}

/** Notices about a paper, and a journal's news pages: they carry a DOI but are no study. */
const NOT_A_PAPER = /^(?:(?:author|publisher|editorial)?\s*(?:correction|corrigendum|corrigenda|erratum|errata)\b(?:\s*(?:to|for|:|–|—|-)|$)|retraction(?: note| notice)?\s*(?:to|for|of|:|–|—|-)|retracted\s*(?::|article)|expression of concern\b|withdrawn\s*:)/i;
const NEWS_DOI = /^10\.(?:1038\/d\d{5}-|1126\/science\.z)/;

const day = (parts: Array<number | null> | undefined): Date | null => {
  if (parts?.length !== 3 || parts.some((p) => p === null)) return null;
  const [y, m, d] = parts as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() + 1 === m && date.getUTCDate() === d ? date : null;
};

/**
 * The day a work went online. An issue date is often only a month, or lies ahead of the online date
 * (Elsevier): the DOI's registration day stands in for it when the DOI existed before the issue closed.
 * Anything else stays unknown rather than claiming an invented day.
 */
function onlineDay(w: z.infer<typeof Work>): Date | null {
  const online = day(w.posted?.["date-parts"][0]) ?? day(w["published-online"]?.["date-parts"][0]);
  if (online) return online;
  const parts = (w.published ?? w["published-online"] ?? w.issued)?.["date-parts"][0];
  const exact = day(parts);
  const created = day(w.created?.["date-parts"][0]);
  if (!created) return exact;
  if (exact) return exact <= created ? exact : created;
  const [year, month] = parts ?? [];
  const issueCloses = year ? new Date(Date.UTC(year, month ?? 12, 1)) : null;
  return issueCloses && created < issueCloses ? created : null;
}

const usable = (abstract: string | null | undefined): string | null => {
  const text = collapseWhitespace(stripTags(abstract ?? "")).replace(/^abstract\s*[:.]?\s*/i, "");
  return journalAbstractIssue(text, { identified: true }) ? null : text;
};

const env = (name: string, base: string) => process.env[name] ?? base;

async function getJson(url: string, service: string, limits = { timeoutMs: 20_000, maxBytes: 1_000_000 }): Promise<unknown> {
  const response = await guardedFetch(url, { ...limits, headers: { accept: "application/json" } });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error(`${service} HTTP ${response.status}`);
  return JSON.parse(response.text());
}

export function crossref(path: string, limits?: { timeoutMs: number; maxBytes: number }): Promise<unknown> {
  const url = new URL(`${env("CROSSREF_API_URL", "https://api.crossref.org")}${path}`);
  if (SITE.contactEmail) url.searchParams.set("mailto", SITE.contactEmail);
  return getJson(url.toString(), "Crossref", limits);
}

function crossrefPaper(raw: unknown): PaperMetadata | null {
  const result = Work.safeParse(raw);
  if (!result.success) return null;
  const w = result.data;
  // PsyArXiv names itself in the group title, where the others keep the subject.
  const server = w["group-title"] === "PsyArXiv" ? "PsyArXiv" : w.institution[0]?.name ?? "";
  const preprint = w.type === "posted-content" && w.subtype === "preprint" && /^(?:bio|med|PsyA)rxiv$/i.test(server);
  if (w.type !== "journal-article" && !preprint) return null;
  const doi = normalizeDoi(w.DOI);
  const title = collapseWhitespace(stripTags(w.title[0]!));
  const journal = preprint ? server : collapseWhitespace(stripTags(w["container-title"][0] ?? ""));
  if (!doi || title.length < 6 || !journal || w["update-to"].some((u) => !/new.?version/i.test(u.type ?? "")) || NOT_A_PAPER.test(title) || NEWS_DOI.test(doi)) return null;
  // Many publishers leave a retracted paper's title as it was: only this record says so.
  if (w["updated-by"].some((u) => /retract|withdraw|removal/i.test(u.type ?? ""))) return null;
  // The version address is the bioRxiv/medRxiv page a reader opens; the registered one is a redirect.
  const psyarxiv = psyarxivId(doi);
  let url = psyarxiv ? `https://www.psyarxiv.org/preprint/${psyarxiv}` : preprint ? `https://www.${server.toLowerCase()}.org/content/${doi}v1` : `https://doi.org/${doi}`;
  if (!preprint) try {
    const candidate = new URL(w.resource?.primary.URL ?? w.URL ?? url);
    if (candidate.protocol === "https:" && !candidate.username && !candidate.password) url = candidate.toString();
  } catch { /* retain the DOI landing page */ }
  // A record whose address names another DOI identifies neither paper (a Nature reply filed under the original).
  if (!doiForms(doi).includes(paperDoiFromUrl(url) ?? doi)) return null;
  const abstract = usable(w.abstract);
  return {
    doi, title, journal, preprint, arxivCategory: null, issns: w.ISSN, url, alternativeIds: w["alternative-id"],
    publishedAt: onlineDay(w), abstract, abstractProvider: abstract ? "crossref" : null,
    author: w.author.map((a) => [a.given, a.family].filter(Boolean).join(" ")).filter(Boolean).join(", ").slice(0, 1000) || null,
  };
}

const OSF_SERVERS: Record<string, string> = { psyarxiv: "PsyArXiv", osf: "OSF Preprints", socarxiv: "SocArXiv", edarxiv: "EdArXiv", metaarxiv: "MetaArXiv" };
const OsfPreprint = z.object({ data: z.object({
  id: z.string(),
  attributes: z.object({ title: z.string(), description: z.string().nullish(), date_published: z.string().nullish(), date_withdrawn: z.string().nullish(), is_published: z.boolean().optional() }),
  relationships: z.object({ provider: z.object({ data: z.object({ id: z.string() }) }) }),
  embeds: z.object({ contributors: z.object({ data: z.array(z.object({ embeds: z.object({ users: z.object({ data: z.object({ attributes: z.object({ full_name: z.string() }) }).optional() }) }) })) }) }).optional(),
}) });

async function osfPaper(doi: string, id: string): Promise<PaperMetadata | null> {
  const base = `${env("OSF_API_URL", "https://api.osf.io/v2")}/preprints/${id}`;
  const parsed = OsfPreprint.safeParse(await getJson(`${base}/?embed=contributors`, "OSF"));
  if (!parsed.success) return null;
  const { data } = parsed.data, a = data.attributes;
  if (a.date_withdrawn || a.is_published === false) return null;
  const server = data.relationships.provider.data.id;
  let published = a.date_published;
  // Each version has its own date: the paper appeared with the first one.
  if (/_v(?!1$)\d+$/.test(data.id)) {
    const first = OsfPreprint.safeParse(await getJson(`${base}_v1/`, "OSF"));
    published = first.success ? first.data.data.attributes.date_published : null;
  }
  // The API's times are UTC without saying so.
  const publishedAt = published ? new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(published) ? published : `${published}Z`) : null;
  const abstract = usable(a.description);
  return {
    doi, title: collapseWhitespace(stripTags(a.title)), journal: OSF_SERVERS[server] ?? server, preprint: true, arxivCategory: null, issns: [],
    url: server === "psyarxiv" ? `https://www.psyarxiv.org/preprint/${id}` : `https://osf.io/${id}`, alternativeIds: [], publishedAt, abstract, abstractProvider: abstract ? "osf" : null,
    author: data.embeds?.contributors.data.map((c) => c.embeds.users.data?.attributes.full_name).filter(Boolean).join(", ").slice(0, 1000) || null,
  };
}

async function arxivPaper(doi: string, id: string): Promise<PaperMetadata | null> {
  const response = await guardedFetch(`${env("ARXIV_API_URL", "https://export.arxiv.org/api")}/query?id_list=${encodeURIComponent(id)}`, { timeoutMs: 20_000, maxBytes: 1_000_000 });
  if (response.status !== 200) throw new Error(`arXiv HTTP ${response.status}`);
  const $ = cheerio.load(response.text(), { xml: true });
  const entry = $("entry").first();
  const text = (tag: string) => collapseWhitespace(entry.children(tag).first().text());
  if (!text("id").includes(`/abs/${id}`) || /^This (?:paper|article|submission) has been withdrawn/i.test(text("summary"))) return null;
  const publishedAt = new Date(text("published"));
  const abstract = usable(text("summary"));
  return {
    doi, title: text("title"), journal: "arXiv", preprint: true, issns: [], alternativeIds: [],
    arxivCategory: entry.children("arxiv\\:primary_category").attr("term") ?? null,
    url: `https://arxiv.org/abs/${id}`, publishedAt: Number.isFinite(publishedAt.getTime()) ? publishedAt : null,
    abstract, abstractProvider: abstract ? "arxiv" : null,
    author: entry.children("author").toArray().map((x) => collapseWhitespace($(x).children("name").text())).filter(Boolean).join(", ").slice(0, 1000) || null,
  };
}

const RxivDetails = z.object({ collection: z.array(z.object({
  doi: z.string(), title: z.string(), authors: z.string().default(""), date: z.string(), version: z.string(), abstract: z.string().default(""), server: z.string(),
})) });

/** bioRxiv and medRxiv show a paper days before its DOI is registered; which of the two holds it is not in the DOI. */
async function rxivPaper(doi: string): Promise<PaperMetadata | null> {
  for (const server of ["biorxiv", "medrxiv"]) {
    const parsed = RxivDetails.safeParse(await getJson(`${env("BIORXIV_API_URL", "https://api.biorxiv.org")}/details/${server}/${doi}`, "bioRxiv"));
    const versions = parsed.success ? parsed.data.collection.filter((v) => normalizeDoi(v.doi) === doi).sort((a, b) => Number(a.version) - Number(b.version)) : [];
    const latest = versions.at(-1);
    if (!latest) continue;
    const title = collapseWhitespace(stripTags(latest.title));
    if (title.length < 6 || NOT_A_PAPER.test(title)) return null;
    const abstract = usable(latest.abstract);
    return {
      doi, title, journal: latest.server, preprint: true, arxivCategory: null, issns: [], alternativeIds: [],
      // The paper appeared with its first version.
      url: `https://www.${server}.org/content/${doi}v1`, publishedAt: exactDay(versions[0]!.date), abstract, abstractProvider: abstract ? server : null,
      author: latest.authors.split(";").map((a) => a.split(",").map((part) => part.trim()).filter(Boolean).reverse().join(" ")).filter(Boolean).join(", ").slice(0, 1000) || null,
    };
  }
  return null;
}

function exactDay(value: string | undefined): Date | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? date : null;
}

/** Fills a missing day or abstract from DOI-matched records of other free indexes. */
async function supplement(work: PaperMetadata): Promise<PaperMetadata> {
  const acceptAbstract = (raw: string | undefined, provider: string) => {
    const text = work.abstract ? null : usable(raw);
    if (text) { work.abstract = text; work.abstractProvider = provider; }
  };
  if (!work.publishedAt || !work.abstract) try {
    const data = z.object({ resultList: z.object({ result: z.array(z.object({ doi: z.string().optional(), firstPublicationDate: z.string().optional(), abstractText: z.string().optional() })) }) })
      .safeParse(await getJson(`${env("EUROPEPMC_API_URL", "https://www.ebi.ac.uk/europepmc/webservices/rest")}/search?query=${encodeURIComponent(`DOI:"${work.doi}"`)}&resultType=core&format=json`, "Europe PMC"));
    const hit = data.success ? data.data.resultList.result.find((r) => r.doi?.toLowerCase() === work.doi) : null;
    if (hit) { work.publishedAt ??= exactDay(hit.firstPublicationDate); acceptAbstract(hit.abstractText, "europepmc"); }
  } catch { /* index absence/outage does not discard confirmed metadata */ }
  if (!work.publishedAt || !work.abstract) try {
    const data = z.object({ doi: z.string(), publication_date: z.string().nullish(), abstract_inverted_index: z.record(z.string(), z.array(z.number())).nullish() })
      .safeParse(await getJson(`${env("OPENALEX_API_URL", "https://api.openalex.org")}/works/doi:${encodeURI(work.doi)}?select=doi,publication_date,abstract_inverted_index`, "OpenAlex"));
    if (data.success && normalizeDoi(data.data.doi) === work.doi) {
      // OpenAlex writes a known month as its first day, which is no day at all.
      if (!data.data.publication_date?.endsWith("-01")) work.publishedAt ??= exactDay(data.data.publication_date ?? undefined);
      acceptAbstract(invertedToText(data.data.abstract_inverted_index ?? null), "openalex");
    }
  } catch { /* the ordinary abstract-recovery job can retry after import */ }
  return work;
}

/** `undefined` when Crossref does not know the DOI, null when it is registered as something other than a paper. */
async function crossrefByDoi(doi: string): Promise<PaperMetadata | null | undefined> {
  const data = z.object({ message: z.unknown() }).safeParse(await crossref(`/works/${encodeURIComponent(doi)}`));
  return data.success ? crossrefPaper(data.data.message) : undefined;
}

/** PsyArXiv: Crossref under either spelling, the frozen OSF record of papers it holds only by version, then the first version. */
async function psyarxivPaper(doi: string, id: string): Promise<PaperMetadata | null> {
  for (const form of doiForms(doi)) {
    const work = await crossrefByDoi(form);
    if (work?.doi === form) return supplement(work);
  }
  const osf = await osfPaper(`10.31234/osf.io/${id}`, id);
  if (osf) return osf;
  for (const form of doiForms(doi)) {
    const work = await crossrefByDoi(`${form}_v1`);
    if (work?.doi === form) return supplement(work);
  }
  return null;
}

/** The paper registered under a normalised DOI; null for books, datasets, notices and unknown DOIs. Outages throw. */
export async function fetchPaperByDoi(doi: string): Promise<PaperMetadata | null> {
  const psyarxiv = psyarxivId(doi);
  if (psyarxiv) return psyarxivPaper(doi, psyarxiv);
  const osf = /^10\.\d{4,5}\/osf\.io\/([a-z0-9]{5,})$/.exec(doi)?.[1];
  if (osf) return osfPaper(doi, osf);
  const arxiv = /^10\.48550\/arxiv\.(.+)$/.exec(doi)?.[1];
  if (arxiv) return arxivPaper(doi, arxiv);
  const work = await crossrefByDoi(doi);
  if (work === undefined && /^10\.(?:1101|64898)\//.test(doi)) return rxivPaper(doi);
  return work?.doi === doi ? supplement(work) : null;
}

/** A DOI is authoritative; a PII or a title needs one unique, exact match. */
export async function resolvePaperReference(ref: PaperReference): Promise<PaperMetadata | null> {
  if (ref.doi) return fetchPaperByDoi(ref.doi);
  const query = ref.pii ? `filter=alternative-id:${encodeURIComponent(ref.pii)}` : `query.bibliographic=${encodeURIComponent(ref.title ?? "")}`;
  const data = z.object({ message: z.object({ items: z.array(z.unknown()) }) }).safeParse(await crossref(`/works?${query}&rows=5`));
  if (!data.success) return null;
  const hits = data.data.message.items.map(crossrefPaper).filter((w): w is PaperMetadata => !!w)
    .filter((w) => ref.pii ? w.alternativeIds.some((id) => id.replace(/[^a-z0-9]/gi, "").toUpperCase() === ref.pii) : normalizePaperTitle(w.title) === normalizePaperTitle(ref.title ?? ""));
  return new Set(hits.map((w) => w.doi)).size === 1 ? supplement(hits[0]!) : null;
}
