// The bibliographic record behind a citation, and its export formats: APA 7, BibTeX, RIS and COinS (what
// Zotero's browser button reads). Pure functions, used by the web app and by the tests.

export interface CitationAuthor {
  /** The whole name for a group or a Chinese author, who have no `given`. */
  family: string;
  given?: string;
  /** "Jr.", "III". */
  suffix?: string;
}

export interface CitationRecord {
  type: "article" | "preprint";
  title: string;
  authors: CitationAuthor[];
  /** The journal, or the preprint server. */
  container: string;
  year: number;
  month?: number;
  day?: number;
  volume?: string;
  issue?: string;
  /** "123-145", or the first page alone when the journal states no more. */
  pages?: string;
  articleNumber?: string;
  doi?: string;
  url: string;
  zh?: boolean;
}

/** One run of text; `i` marks what APA sets in italics. */
export interface CitationRun { text: string; i?: boolean }

const link = (r: CitationRecord) => (r.doi ? `https://doi.org/${r.doi}` : r.url);
const enDash = (pages: string) => pages.replace(/\s*[-–—]+\s*/g, "–");
const ended = (text: string) => (/[.!?。！？…]$/.test(text) ? text : `${text}.`);

/** "Jean-Luc A." → "J.-L. A."; initials already written as "JA" or "J.A." are taken apart. */
function initials(given: string): string {
  return given.replace(/\./g, ". ").split(/\s+/).filter(Boolean).map((token) => {
    if (/^\p{Lu}{2,3}$/u.test(token)) return [...token].map((c) => `${c}.`).join(" ");
    return token.split(/[-‐]/).map((part) => /\p{L}/u.exec(part)?.[0].toLocaleUpperCase()).filter(Boolean).map((c) => `${c}.`).join("-");
  }).filter(Boolean).join(" ");
}

function apaAuthors(authors: CitationAuthor[], zh: boolean): string {
  const names = authors.map((a) => [a.family, a.given && initials(a.given), a.suffix].filter(Boolean).join(", "));
  const shown = names.length > 20 ? [...names.slice(0, 19), `… ${names.at(-1)}`] : names;
  // The Chinese journals that follow APA separate all names alike, without an ampersand.
  if (zh || names.length > 20 || names.length === 1) return shown.join(", ");
  return `${shown.slice(0, -1).join(", ")}, & ${shown.at(-1)}`;
}

/** APA capitalises the first word of a subtitle; a registered title often does not. */
const apaTitle = (title: string) => title.replace(/([:?!—] )(\p{Ll}[\p{Ll}-]*)(?=[\s,]|$)/gu, (_, gap: string, word: string) => gap + word[0]!.toUpperCase() + word.slice(1));

export function apaRuns(r: CitationRecord): CitationRun[] {
  const title = ended(apaTitle(r.title));
  const year = `(${r.year}).`;
  const byline = r.authors.length > 0 ? `${ended(apaAuthors(r.authors, !!r.zh))} ${year} ` : "";
  // Without an author the title takes the first place.
  const lead = (run: CitationRun): CitationRun[] => (byline ? [{ text: byline }, run, { text: " " }] : [run, { text: ` ${year} ` }]);
  if (r.type === "preprint") return [...lead({ text: title, i: true }), { text: `${r.container}. ${link(r)}` }];
  const runs: CitationRun[] = [...lead({ text: title }), { text: r.container, i: true }];
  if (r.volume) {
    const where = r.articleNumber ? `, ${r.zh ? "" : "Article "}${r.articleNumber}` : r.pages ? `, ${enDash(r.pages)}` : "";
    runs.push({ text: ", " }, { text: r.volume, i: true }, { text: `${r.issue ? `(${r.issue})` : ""}${where}. ` });
  } else {
    runs.push({ text: r.zh ? ". 网络首发. " : ". Advance online publication. " });
  }
  return [...runs, { text: link(r) }];
}

export const apaText = (r: CitationRecord) => apaRuns(r).map((run) => run.text).join("");
const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** Pasted into a word processor, the italics stay. */
export const apaHtml = (r: CitationRecord) => apaRuns(r).map((run) => (run.i ? `<i>${escapeHtml(run.text)}</i>` : escapeHtml(run.text))).join("");

/** A reference list: alphabetical, one entry per paper. */
export const sortedForList = (records: CitationRecord[]) => [...records].sort((a, b) => apaText(a).localeCompare(apaText(b), "en", { sensitivity: "base" }));

const TEX: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "%": "\\%", "&": "\\&", "_": "\\_", "#": "\\#", "$": "\\$", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}",
};
const tex = (s: string) => s.replace(/[\\{}%&_#$~^]/g, (c) => TEX[c]!);
/** BibTeX styles lower-case titles: acronyms and names with inner capitals are braced against that. */
const texTitle = (s: string) => s.split(/(\s+)/).map((word) => (/\p{L}.*\p{Lu}/u.test(word) ? `{${tex(word)}}` : tex(word))).join("");

const STOP = new Set(["a", "an", "the", "of", "in", "on", "at", "to", "for", "with", "by", "from", "and", "or", "is", "are", "do", "does", "how", "what", "why"]);
const ascii = (s: string) => s.normalize("NFKD").replace(/[^a-zA-Z0-9]+/g, "").toLowerCase();

/** surname + year + first title word; a Chinese name and title leave the year and the DOI's tail. */
function citeKey(r: CitationRecord, used: Set<string>): string {
  const word = r.title.split(/[^\p{L}\p{N}]+/u).map(ascii).find((w) => w.length > 1 && !STOP.has(w)) ?? ascii(r.doi?.split("/").pop() ?? "").slice(-8);
  const base = `${ascii(r.authors[0]?.family ?? "") || "paper"}${r.year}${word}`;
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  used.add(key);
  return key;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function bibtexEntry(r: CitationRecord, used: Set<string>): string {
  const arxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(r.doi ?? "")?.[1];
  const fields: Array<[string, string | undefined]> = [
    ["title", `{${texTitle(r.title)}}`],
    ["author", r.authors.length > 0 ? `{${r.authors.map((a) => (a.given ? [a.family, a.suffix, a.given].filter((part) => part !== undefined).map(tex).join(", ") : `{${tex(a.family)}}`)).join(" and ")}}` : undefined],
    [r.type === "article" ? "journal" : "publisher", `{${tex(r.container)}}`],
    ["year", `{${r.year}}`],
    ["month", r.month ? MONTHS[r.month - 1] : undefined],
    ["volume", r.volume && `{${tex(r.volume)}}`],
    ["number", r.issue && `{${tex(r.issue)}}`],
    ["pages", r.articleNumber ? `{${tex(r.articleNumber)}}` : r.pages && `{${tex(enDash(r.pages)).replace("–", "--")}}`],
    ["doi", r.doi && `{${tex(r.doi)}}`],
    ["eprint", arxiv && `{${arxiv}}`],
    ["archivePrefix", arxiv && "{arXiv}"],
    ["note", r.type === "preprint" ? "{Preprint}" : undefined],
    ["url", `{${link(r)}}`],
  ];
  return `@${r.type === "article" ? "article" : "misc"}{${citeKey(r, used)},\n${fields.filter(([, v]) => v).map(([k, v]) => `  ${k} = ${v}`).join(",\n")}\n}\n`;
}

export function toBibtex(records: CitationRecord[]): string {
  const used = new Set<string>();
  return records.map((r) => bibtexEntry(r, used)).join("\n");
}

const two = (n: number) => String(n).padStart(2, "0");

/** RIS, read by Zotero, EndNote and NoteExpress. UNPD keeps a preprint from being filed as a journal article. */
export function toRis(records: CitationRecord[]): string {
  return records.map((r) => {
    const [first, last] = r.articleNumber ? [r.articleNumber] : enDash(r.pages ?? "").split("–");
    const lines: Array<[string, string | number | undefined]> = [
      ["TY", r.type === "article" ? "JOUR" : "UNPD"],
      ["TI", r.title],
      ...r.authors.map((a): [string, string] => ["AU", [a.family, a.given, a.suffix].filter(Boolean).join(", ")]),
      [r.type === "article" ? "T2" : "PB", r.container],
      ["PY", r.year],
      ["DA", r.month ? `${r.year}/${two(r.month)}/${r.day ? two(r.day) : ""}` : undefined],
      ["VL", r.volume], ["IS", r.issue], ["SP", first], ["EP", last],
      ["DO", r.doi], ["UR", link(r)],
      ["N1", r.type === "preprint" ? "Preprint" : undefined],
    ];
    return `${lines.filter(([, v]) => v).map(([k, v]) => `${k}  - ${String(v).replace(/\s+/g, " ").trim()}\r\n`).join("")}ER  - \r\n`;
  }).join("\r\n");
}

/** The OpenURL string of a COinS <span class="Z3988" title="…">. */
export function coins(r: CitationRecord): string {
  const article = r.type === "article";
  const q = new URLSearchParams({ ctx_ver: "Z39.88-2004", rft_val_fmt: `info:ofi/fmt:kev:mtx:${article ? "journal" : "dc"}` });
  const add = (key: string, value: string | number | undefined) => { if (value) q.append(key, String(value)); };
  add(article ? "rft.genre" : "rft.type", article ? "article" : "preprint");
  add(article ? "rft.atitle" : "rft.title", r.title);
  add(article ? "rft.jtitle" : "rft.publisher", r.container);
  add("rft.date", [r.year, r.month && two(r.month), r.month && r.day && two(r.day)].filter(Boolean).join("-"));
  if (article) {
    add("rft.volume", r.volume);
    add("rft.issue", r.issue);
    add("rft.pages", r.articleNumber ?? r.pages);
  }
  if (article && r.authors[0]?.given) {
    add("rft.aulast", r.authors[0].family);
    add("rft.aufirst", r.authors[0].given);
  }
  for (const a of r.authors) add(article ? "rft.au" : "rft.creator", [a.given, a.family, a.suffix].filter(Boolean).join(" "));
  if (r.doi) add(article ? "rft_id" : "rft.identifier", `info:doi/${r.doi}`);
  else add(article ? "rft_id" : "rft.identifier", r.url);
  return q.toString();
}
