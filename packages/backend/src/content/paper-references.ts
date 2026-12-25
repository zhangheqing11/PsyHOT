// Only public identifiers and explicitly labelled bibliographic titles reach scholarly metadata APIs.
import * as cheerio from "cheerio";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { sha256 } from "../lib/ids.ts";

export interface PaperReference {
  key: string;
  doi: string | null;
  title: string | null;
  pii: string | null;
  /** The report is about this paper; the others are only cited along the way. */
  primary: boolean;
}

/** A report on more papers than this is a digest: it interprets none of them in particular. */
const MAX_PRIMARY = 3;
const DOI = /\b10\.\d{4,9}\/[a-z0-9._;()/:+\-]+/gi;
/** Data and code deposits, not papers. */
const DEPOSIT = /^10\.(?:57760|5281|17605|6084|5061|7910|17632|7303)\//;
const PUBLISHER = /(?:^|\.)(?:doi\.org|nature\.com|thelancet\.com|sciencedirect\.com|elsevier\.com|cell\.com|wiley\.com|sagepub\.com|springer\.com|springeropen\.com|biomedcentral\.com|tandfonline\.com|apa\.org|science\.org|pnas\.org|oup\.com|cambridge\.org|bmj\.com|jamanetwork\.com|nejm\.org|karger\.com|jmir\.org|plos\.org|frontiersin\.org|mdpi\.com|neurology\.org|psychiatryonline\.org|jneurosci\.org|eneuro\.org|royalsocietypublishing\.org|liebertpub\.com|annualreviews\.org|mitpress\.mit\.edu|arxiv\.org|psyarxiv\.com|psyarxiv\.org|osf\.io|biorxiv\.org|medrxiv\.org|ncbi\.nlm\.nih\.gov)$/i;
/** Labels under which a report names the study it is about, and labels that open a list of background reading. */
const FOCUS = "(?:相关)?论文信息|原文信息|文献信息|文献来源|文献索引|本研究原文|研究原文|(?:讨论|评论|回应)?原文(?:链接|讨论)|(?:讨论|评论|回应)原文|讨论的论文|原论文(?:链接)?|论文(?:原文|链接|地址|题目|题名|标题)|原文标题|原题|(?:发表)?期刊|(?:Original (?:[Pp]aper|[Ss]tudy|[Aa]rticle|[Tt]itle)|Paper discussed|Journal [Rr]eference|Citation)(?=\\s*(?:[:：]|\\n))";
const BACKGROUND = "(?:本章|本文|主要|部分)*参考(?:文献|资料)|相关阅读|延伸阅读|背景文献|推荐阅读|(?:References?|REFERENCES?|Bibliography|Further [Rr]eading)(?=\\s*[:：\\n]|\\s+[\\p{Lu}\\d\\[])";
const LABEL = new RegExp(`(?<![\\p{L}\\p{N}])(?:(${FOCUS})|(${BACKGROUND}))(?=\\s*[:：】\\]|｜]|\\s+\\S|\\s*$)`, "gu");
const TITLE = /(?:原题|论文(?:标题|题目|题名)|原文标题|文章标题|Original title|Article title)\s*[:：]?\s*[“"]?([^\n”"]{6,350}?)(?=[”"\n]|\s+(?:期刊|发表期刊|作者|类型|DOI\b|PII\b|Journal\b|Authors?\b)|$)/gi;
const APA_TITLE = /\(\d{4}[a-z]?(?:,[^)]{1,20})?\)\.\s+([^\n\u0002]{6,350}?)\.\s+[A-Z\u4e00-\u9fff]/g;
/** A bibliography entry carries its year: "(2026).", "2026;55(3)", ", 2026, 12(1)". */
const ENTRY = /\((?:19|20)\d{2}[a-z]?(?:,[^)]{1,20})?\)[.,]|\b(?:19|20)\d{2}\s?;\s?\d{1,4}\b|,\s(?:19|20)\d{2},\s\d{1,4}\s?[(:,]/g;

export const normalizePaperTitle = (s: string) => collapseWhitespace(stripTags(s).replace(/^\[(?:Articles?|Reviews?|Personal View|Comment|Correspondence|Editorial|News|Letters?)\]\s*/i, "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " "));

export function hasPaperContactDetails(text: string): boolean {
  return /[@＠]|(?:https?:\/\/|www\.)|(?:电子邮件|邮箱|联系方式|微信号|手机号|联系(?:方式|电话|微信|作者|投稿))|\b(?:e-?mail|mailto|wechat\s*(?:id|:)|whatsapp|telegram|telephone|(?:contact|phone)\s*[:：])\b|(?:\+?\d[\s().-]*){8,}/iu.test(text.normalize("NFKC"));
}

export function publicBibliographicTitle(raw: string): string | null {
  const title = collapseWhitespace(raw).replace(/[。.”"]+$/, "");
  if (title.length > 350 || hasPaperContactDetails(title) || /[<>]|\b(?:[\w-]+\.)+(?:com|cn|org|net|edu)\b/i.test(title)) return null;
  return (/[a-z]{3}/i.test(title) && normalizePaperTitle(title).split(" ").length >= 4) ||
    (title.match(/\p{Script=Han}/gu)?.length ?? 0) >= 6 ? title : null;
}

function webUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

export function normalizePaperPii(raw: string): string | null {
  if (!/^S?[0-9X()\-]{16,24}$/i.test(raw)) return null;
  const pii = raw.replace(/[()\-]/g, "").toUpperCase();
  return /^S?[0-9X]{16,17}$/.test(pii) ? pii : null;
}

export function paperPiiFromUrl(raw: string): string | null {
  const u = webUrl(raw);
  if (!u || !/(?:^|\.)(?:sciencedirect\.com|thelancet\.com|elsevier\.com|cell\.com)$/i.test(u.hostname)) return null;
  const candidate = /(?:\/pii\/|\/PII|\/fulltext\/|\/abstract\/)(S?[0-9X()\-]{16,24})(?:\/|$)/i.exec(u.pathname)?.[1];
  return candidate ? normalizePaperPii(candidate) : null;
}

export function normalizeDoi(raw: string): string | null {
  let s = raw;
  try { s = decodeURIComponent(s); } catch { /* keep literal text */ }
  s = s.match(DOI)?.[0]?.replace(/[.,;:]+$/, "") ?? "";
  while (s.endsWith(")") && (s.match(/\)/g)?.length ?? 0) > (s.match(/\(/g)?.length ?? 0)) s = s.slice(0, -1);
  return s.length > 6 && s.length <= 300 ? withoutVersion(s.toLowerCase()) : null;
}

/** Every version of a preprint is one paper: bioRxiv/medRxiv …v2(.full), PsyArXiv and OSF …_v3, arXiv …v2. */
function withoutVersion(doi: string): string {
  return doi
    .replace(/^(10\.(?:1101|64898)\/(?:\d{4}\.\d{2}\.\d{2}\.)?\d{6,8})(?:v\d|\.).*$/, "$1")
    .replace(/^(10\.(?:31234\/|\d{4,5}\/osf\.io\/)[a-z0-9]{5,})_v\d+$/, "$1")
    .replace(/^(10\.48550\/arxiv\.(?:\d{4}\.\d{4,5}|[a-z-]+\/\d{7}))(?:v\d+)?.*$/, "$1");
}

/** The PsyArXiv id in a DOI: 10.31234/osf.io/2d38g, or 10.31234/3z3rm since the server left OSF (2026-12-03). */
export function psyarxivId(doi: string): string | null {
  return /^10\.31234\/(?:osf\.io\/)?([a-z0-9]{5,})$/.exec(doi)?.[1] ?? null;
}

/**
 * The spellings under which one paper may be registered. A PsyArXiv id is one page whichever way its DOI
 * is written, and a link to that page does not tell which way, so both are looked up.
 */
export function doiForms(doi: string): string[] {
  const id = psyarxivId(doi);
  return id ? [...new Set([doi, `10.31234/${id}`, `10.31234/osf.io/${id}`])] : [doi];
}

/** Identity keys of a PsyArXiv paper's pages, the current address first; the old ones lead there. */
export function psyarxivIdentities(id: string): string[] {
  return ["psyarxiv.org/preprint", "osf.io", "osf.io/preprints/psyarxiv", "psyarxiv.com"].map((base) => `url:https://${base}/${id}`);
}

export function paperDoiFromUrl(raw: string): string | null {
  const u = webUrl(raw);
  if (!u) return null;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "arxiv.org") {
    const id = /^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5}|[a-z-]+\/\d{7})/.exec(u.pathname)?.[1];
    return id ? `10.48550/arxiv.${id}` : null;
  }
  const psyarxiv = host === "psyarxiv.org" ? /^\/preprint\/([a-z0-9]{5,})(?:_v\d+)?(?:\/|$)/i.exec(u.pathname)
    : host === "psyarxiv.com" ? /^\/([a-z0-9]{5,})(?:_v\d+)?(?:\/|$)/i.exec(u.pathname)
    : host === "osf.io" ? /^\/preprints\/psyarxiv\/([a-z0-9]{5,})(?:_v\d+)?(?:\/|$)/i.exec(u.pathname) : null;
  if (psyarxiv) return `10.31234/osf.io/${psyarxiv[1]!.toLowerCase()}`;
  // Reader views and Oxford's article number follow the DOI in the path; PLOS keeps it in the query.
  const path = (host.endsWith("plos.org") ? u.searchParams.get("id") ?? "" : u.pathname)
    .replace(/(?:\/(?:full|abstract|fulltext|summary|pdf|epdf|html|meta))?\/?$/i, "");
  const doi = normalizeDoi(host === "academic.oup.com" ? path.replace(/\/\d{6,}$/, "") : path);
  if (doi) return doi;
  const nature = /^(?:www\.)?nature\.com$/i.test(u.hostname) && /^\/articles\/(s\d{5}-[a-z0-9-]+)\/?$/i.exec(u.pathname);
  if (nature) return `10.1038/${nature[1]!.toLowerCase()}`;
  const lancet = /^(?:www\.)?thelancet\.com$/i.test(u.hostname) && /\/PII(S\d{4}-\d{4}\(\d{2}\)\d{5}-[0-9X])/i.exec(u.pathname);
  return lancet ? `10.1016/${lancet[1]!.toLowerCase()}` : null;
}

/** Only WeChat article addresses, retaining the article identity fields of a long link. */
export function publicWechatArticleUrl(raw: string): string | null {
  const u = webUrl(raw);
  if (!u || u.protocol !== "https:" || u.hostname !== "mp.weixin.qq.com") return null;
  if (/^\/s\/[A-Za-z0-9_-]{1,128}\/?$/.test(u.pathname)) return `https://mp.weixin.qq.com${u.pathname.replace(/\/$/, "")}`;
  if (u.pathname !== "/s" && u.pathname !== "/s/") return null;
  const biz = u.searchParams.get("__biz"), mid = u.searchParams.get("mid"), idx = u.searchParams.get("idx"), sn = u.searchParams.get("sn");
  if (!biz || !/^[A-Za-z0-9+/_-]{1,64}={0,2}$/.test(biz) || !mid || !/^\d{1,20}$/.test(mid) ||
      !idx || !/^\d{1,4}$/.test(idx) || (sn !== null && !/^[a-f0-9]{32}$/i.test(sn))) return null;
  const keys = ["__biz", "mid", "idx", "sn"];
  if (keys.some((key) => u.searchParams.getAll(key).length > 1)) return null;
  const params = new URLSearchParams({ __biz: biz, mid, idx });
  if (sn) params.set("sn", sn);
  return `https://mp.weixin.qq.com/s?${params}`;
}

const LINK = /\u0001([^\u0001\u0002]*)\u0002/g;

/** The HTML as text with every link's address, between control characters, right after its words. */
function linkedText(html: string): string {
  const $ = cheerio.load(html);
  $("script,style").remove();
  $("a[href]").each((_, el) => { $(el).prepend("\u0003").append(`\u0001${$(el).attr("href")}\u0002`); });
  $("p,div,li,br,h1,h2,h3,h4,section").each((_, el) => { $(el).before("\n"); });
  return $.root().text().slice(0, 200_000);
}

const STUDY = "(?:study|studies|research|paper|findings?|results|work|analysis|review|meta-analysis|trial|preprint|report|experiments?|survey|article)";
/** The study a news story presents as its own, as opposed to one it mentions in passing. */
const REPORTED = new RegExp(`(?:^|[\\s“"])(?:the|this|these|new|latest|current|recent|their|his|her|our)\\s+(?:[\\w-]+\\s+){0,4}${STUDY}\\b`, "i");
const CREDIT = new RegExp(`(?:^|[.!?”"\\n]\\s*)(?:the|this)\\s+(?:[\\w-]+\\s+){0,3}${STUDY}\\s*[,:]\\s*[“"‘']*\\s*$`, "i");
const SOURCED = new RegExp(`(?:^|[\\s“"])(?:these|the|this)\\s+(?:[\\w-]+\\s+){0,2}${STUDY}\\s+(?:was|were|is|are|appears?|appeared)\\s+(?:\\w+\\s+)?(?:published\\b|in\\s)|\\bour\\s+(?:new|latest|recent)\\s+(?:[\\w-]+\\s+){0,2}${STUDY}$`, "i");
const FRESH = new RegExp(`\\b(?:new|latest)\\s+(?:[\\w-]+\\s+){0,3}${STUDY}\\s*$|\\b(?:wrote|write|reported|report)\\s+(?:\\w+\\s+)?in\\s+(?:an?\\s+|the\\s+)?[^.]{0,80}$`, "i");
const IN_JOURNAL = new RegExp(`\\b${STUDY}\\s+(?:\\([^)]*\\)\\s+)?(?:(?:was\\s+|were\\s+)?published\\s+)?in\\s+(?:the\\s+)?(?:\\p{Lu}|$)`, "u");
const YEARED = new RegExp(`^(?:19|20)\\d{2}\\b.*\\b${STUDY}$`, "i");
const PUBLISHED = /\b(?:publish(?:ed|es|ing)|appear(?:s|ed)?|posted|out)\b/i;
const DATED = /^[^.!?\n]{0,40}\b(?:published|posted)\s+(?:online\s+)?(?:on\s+)?(?:today|yesterday|this week|(?:Mon|Tues|Wednes|Thurs|Fri)day|(?:\d{1,2}\s+)?(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b(?!\.?\s*(?:\d{1,2},\s*)?\d{4}))/i;
/** News names its study early on; what is linked further down is context. */
const LEDE = 1800;

type Strength = 0 | 1 | 2 | 3;
/** 3: the closing credit line; 2: presented as the news; 1: a study in the linked journal, news or not. */
function introduced(before: string, anchor: string, after: string, at: number): Strength {
  if (CREDIT.test(before) && !/^(?:published|posted)\b/i.test(anchor)) return 3;
  if (/^[\s,.”"’']*(?:was|were)\s+(?:co-?)?(?:authored|written|conducted|led)\s+by\b/i.test(after)) return 3;
  const sentence = before.split(/[.!?。！？]["”’]?\s+(?=[\p{Lu}“"‘])|\n/u).at(-1)! + anchor;
  if (SOURCED.test(sentence) && !/\balso\b/i.test(sentence)) return 2;
  if (at > LEDE) return IN_JOURNAL.test(sentence) ? 1 : 0;
  // A day without a year is this news cycle's: "published today", "published 4 December in".
  if (DATED.test(after)) return 2;
  const inJournal = YEARED.test(anchor) || IN_JOURNAL.test(sentence) || IN_JOURNAL.test(sentence + after);
  // "A 2019 study published in" looks back, unless it is all the story has.
  if (/\b(?:19|20)\d{2}\b/.test(sentence + /^[^.!?\n]{0,30}/.exec(after)![0])) return inJournal ? 1 : 0;
  if (/^[^.!?\n]{0,60}\b(?:published|posted|appeared)\b/i.test(after) && REPORTED.test(sentence + " ")) return 2;
  if (FRESH.test(sentence) || (REPORTED.test(sentence) && PUBLISHED.test(sentence))) return 2;
  return inJournal ? 1 : 0;
}

interface Reading { focused: Set<string>; introduced: Array<{ key: string; strength: Strength }>; printed: Set<string>; titles: string[]; listed: string[]; entries: number; scholarly: Set<string> }

/** One rendering of the report: its text, or its HTML, which adds the links (`linksOnly`) to what the text already says. */
function read(text: string, add: (doi: string | null, pii: string | null) => string, linksOnly = false): Reading {
  const out: Reading = { focused: new Set(), introduced: [], printed: new Set(), titles: [], listed: [], entries: text.match(ENTRY)?.length ?? 0, scholarly: new Set() };
  const labels = [...text.matchAll(LABEL)].map((m) => ({ at: m.index, end: m.index + m[0].length, focus: Boolean(m[1]), field: /期刊$/.test(m[0]) }));
  // MindSeek opens with "参考文献：" for the one study the article explains; elsewhere it heads the bibliography.
  const head = labels[0] && !labels[0].focus && labels[0].at < 400 ? labels[0] : undefined;
  const inFocus = (at: number) => {
    const label = labels.findLast((l) => l.end <= at);
    if (!label) return false;
    return at - label.end < (label.field ? 300 : label === head ? 900 : 1200) && (label.focus || label === head);
  };
  const plain = (from: number, to: number) => text.slice(Math.max(0, from), to).replace(LINK, "").replace(/\u0003/g, "");

  const pages = new Map<number, string>(); // publisher page addresses printed in the text, by where they end
  const note = (raw: string, at: number, end: number, start = at) => {
    const u = webUrl(raw);
    if (!u || !PUBLISHER.test(u.hostname)) return;
    const doi = paperDoiFromUrl(raw), pii = paperPiiFromUrl(raw);
    if (doi && DEPOSIT.test(doi)) return;
    // PubMed and JAMA number their pages; such a link still counts as another paper being cited.
    if (!doi && !pii) { if (/\d{5,}/.test(u.pathname)) out.scholarly.add(u.hostname + u.pathname); return; }
    const key = add(doi, pii);
    if (inFocus(start)) out.focused.add(key);
    if (end > at) out.introduced.push({ key, strength: introduced(plain(start - 260, start), plain(start, at).trim(), plain(end, end + 90), start) });
    else out.printed.add(key);
    if (end === at && !/doi\.org$/i.test(u.hostname)) pages.set(at + raw.length, key);
  };
  let masked = text.replace(LINK, (link: string, raw: string, at: number) => {
    const start = text.lastIndexOf("\u0003", at);
    note(raw, at, at + link.length, start < 0 ? at : start);
    return " ".repeat(link.length);
  });
  if (linksOnly) return out;
  masked = masked.replace(/h\s?ttps?:\/\/[^\s<>"'，。；、）]+/gi, (url: string, at: number) => {
    note(url.replace(/^h\s/, "h"), at, at);
    return "\u0002".repeat(url.length);
  });
  for (const m of masked.matchAll(DOI)) {
    const doi = normalizeDoi(m[0]);
    if (!doi || DEPOSIT.test(doi) || /Erratum (?:in|for)[^\n]{0,160}$/i.test(masked.slice(Math.max(0, m.index - 180), m.index))) continue;
    const key = add(doi, null);
    out.printed.add(key);
    if (!inFocus(m.index)) continue;
    // A page address and the DOI given for it that disagree (a reply linked, its target cited) settle neither.
    const page = /\u0002(\s*DOI\s*[:：]?\s*)$/i.exec(masked.slice(Math.max(0, m.index - 30), m.index));
    const linked = page && pages.get(m.index - page[1]!.length);
    if (linked && linked !== key && linked.startsWith("doi:")) out.focused.delete(linked);
    else out.focused.add(key);
  }
  const words = masked.replace(/\u0003/g, " ");
  for (const pattern of [TITLE, APA_TITLE]) for (const m of words.matchAll(pattern)) {
    const at = m.index + m[0].indexOf(m[1]!);
    const title = publicBibliographicTitle(m[1]!);
    if (!title) continue;
    if (inFocus(at)) out.titles.push(title);
    else if (labels.findLast((l) => l.end <= at)?.focus === false) out.listed.push(title);
  }
  return out;
}

/**
 * The papers a report cites, those it is about first. A report is about a paper when it names it under a
 * label ("论文信息", "文献来源"), at the head of the article, or as the study being reported ("The study,
 * “…,” was authored by", "a new study published in"); or when it is the only paper cited and nothing
 * suggests mere background. More than three such papers make a digest, about none of them.
 */
export function extractPaperReferences(text: string, html?: string | null): PaperReference[] {
  const refs = new Map<string, PaperReference>();
  const add = (doi: string | null, pii: string | null): string => {
    const psyarxiv = doi ? psyarxivId(doi) : null;
    const key = psyarxiv ? `doi:10.31234/osf.io/${psyarxiv}` : doi ? `doi:${doi}` : `pii:${pii}`;
    const known = refs.get(key);
    if (!known) refs.set(key, { key, doi, pii, title: null, primary: false });
    else known.pii ??= pii;
    return key;
  };
  const readings = [read(text.slice(0, 200_000), add), ...(html ? [read(linkedText(html), add, Boolean(text.trim()))] : [])];

  // A DOI and its publisher's equivalent PII are the same candidate.
  const alias = new Map<string, string>();
  for (const { doi, pii, key } of refs.values()) {
    const own = pii ?? (doi ? normalizePaperPii(doi.split("/")[1]!) : null);
    if (doi && own) alias.set(`pii:${own}`, key);
  }
  for (const key of alias.keys()) refs.delete(key);
  const same = (key: string) => alias.get(key) ?? key;
  const all = (pick: (r: Reading) => Iterable<string>) => new Set(readings.flatMap((r) => [...pick(r)]).map(same));

  let primary = all((r) => r.focused);
  if (!primary.size) {
    const links = readings.flatMap((r) => r.introduced);
    const strongest = Math.max(0, ...links.map((l) => l.strength));
    const only = refs.size === 1 && !readings.some((r) => r.scholarly.size);
    if (strongest >= 2) primary = new Set(links.filter((l) => l.strength === strongest).map((l) => same(l.key)));
    else if (only && (strongest === 1 || (all((r) => r.printed).size === 1 && readings.every((r) => r.entries <= 2)))) primary = new Set(refs.keys());
  }
  if (primary.size <= MAX_PRIMARY) for (const key of primary) refs.get(key)!.primary = true;

  // Without an identifier, a title is looked up only when it is the one study labelled, or the one work listed.
  const labelled = readings.flatMap((r) => r.titles);
  const named = labelled.length || refs.size || readings.some((r) => r.entries > 1 || r.scholarly.size) ? labelled : readings.flatMap((r) => r.listed);
  const titles = [...new Map(named.map((t) => [normalizePaperTitle(t), t]))];
  if (titles.length === 1 && primary.size <= 1) {
    const [normalized, title] = titles[0]!;
    if (primary.size) refs.get([...primary][0]!)!.title = title;
    else {
      const key = `title:${sha256(normalized)}`;
      refs.set(key, { key, doi: null, pii: null, title, primary: true });
    }
  }
  return [...refs.values()].sort((a, b) => Number(b.primary) - Number(a.primary)).slice(0, 8);
}
