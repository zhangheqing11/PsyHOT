// PsyBrain's selected papers, read from its public API: which ones PsyHOT's neuroscience topic takes,
// and the import of those papers by DOI. The papers then go through PsyHOT's own scoring and writing;
// nothing here touches a score or a selection. See docs/psybrain-sync.md.
import { z } from "zod";
import { SELECTION } from "@aihot/industry/selection";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { importPaperByDoi } from "../content/paper-import.ts";
import { normalizeDoi, paperDoiFromUrl, paperPiiFromUrl } from "../content/paper-references.ts";
import { sql, type Tx } from "../db.ts";
import { describeError } from "../lib/error-text.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { doiFromUrl } from "../lib/url.ts";
import { PSYBRAIN_URL } from "../publication/psybrain.ts";

/** The first sync, and the window its species and design fields are published for. */
const WINDOW_DAYS = 7;
/** Hours to the next import try after each miss; given up after the last. */
const RETRY_HOURS = [1, 6, 24, 72, 168];
const IMPORTS_PER_RUN = 20;
/** Local articles that a PsyBrain paper may turn out to be. */
const MATCH_DAYS = 45;
/** Page limits: the anonymous quota is 60 requests a minute. A longer backlog restarts from the snapshot. */
const MAX_WINDOW_PAGES = 25;
const MAX_CHANGE_PAGES = 10;
const MAX_SNAPSHOT_PAGES = 10;
const DAY = 86400_000;

const Item = z.object({
  id: z.string().regex(/^[a-z0-9]{20,32}$/),
  originalTitle: z.string().nullish(),
  doi: z.string().nullish(),
  score: z.number().min(0).max(100),
  selected: z.boolean(),
  category: z.string().nullable(),
  publishedAt: z.iso.datetime().nullable(),
  discoveredAt: z.iso.datetime(),
  links: z.object({ aihot: z.string(), original: z.url({ protocol: /^https?$/ }) }),
  paperMeta: z.object({ species: z.string().nullable(), design: z.string().nullable() }).nullish(),
}).refine((i) => i.links.aihot === `${PSYBRAIN_URL}/items/${i.id}`, "page address does not match the id")
  .refine((i) => Date.parse(i.discoveredAt) < Date.now() + DAY, "discovered in the future");
type Item = z.infer<typeof Item>;

const WindowPage = z.object({
  schemaVersion: z.literal(1), items: z.array(z.unknown()),
  page: z.object({ count: z.number(), hasMore: z.boolean(), nextCursor: z.string().nullish() }),
});
const SnapshotPage = z.object({
  schemaVersion: z.literal(1), cursor: z.string().min(1), count: z.number(), hasMore: z.boolean(), nextPage: z.string().nullish(), items: z.array(z.unknown()),
});
const ChangesPage = z.object({
  schemaVersion: z.literal(1), cursor: z.string().min(1), count: z.number(), hasMore: z.boolean(),
  changes: z.array(z.union([z.object({ op: z.literal("remove"), id: z.string() }), z.object({ op: z.literal("upsert"), item: z.unknown() })])),
});

class PsyBrainHttpError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number;
  constructor(status: number, path: string, retryAfter: string | null) {
    super(`PsyBrain HTTP ${status} (${path})`);
    this.status = status;
    this.retryAfterSeconds = Math.min(86_400, Math.max(60, Number(retryAfter) || 0));
  }
}

async function get<T extends z.ZodType>(path: string, params: Record<string, string>, schema: T): Promise<z.infer<T>> {
  const url = `${process.env.PSYBRAIN_API_URL ?? PSYBRAIN_URL}/api/v1/${path}?${new URLSearchParams(params)}`;
  // A redirect would leave the one address this module is allowed to read.
  const response = await guardedFetch(url, { timeoutMs: 30_000, maxRedirects: 0, headers: { accept: "application/json" } });
  if (response.status !== 200) throw new PsyBrainHttpError(response.status, path, response.headers.get("retry-after"));
  return schema.parse(JSON.parse(response.text()));
}

/** Refuses a page cut short, and a cursor that does not move. */
function nextOf(path: string, page: { count: number; hasMore: boolean }, received: number, next: string | null | undefined, current: string | undefined): string | null {
  if (page.count !== received) throw new Error(`PsyBrain ${path}: ${received} of ${page.count} entries received`);
  if (!page.hasMore) return null;
  if (!next || next === current) throw new Error(`PsyBrain ${path}: no next page although more is announced`);
  return next;
}

/** The last 7 days with species and design, which the two sync endpoints leave out. */
async function readWindow(): Promise<unknown[]> {
  const items: unknown[] = [];
  let cursor: string | undefined;
  for (let n = 0; n < MAX_WINDOW_PAGES; n++) {
    const page = await get("items", { mode: "selected", track: "paper", window: `${WINDOW_DAYS}d`, limit: "30", ...(cursor ? { cursor } : {}) }, WindowPage);
    items.push(...page.items);
    const next = nextOf("items", page.page, page.items.length, page.page.nextCursor, cursor);
    if (!next) {
      if (items.length === 0) throw new Error("PsyBrain items: empty window");
      return items;
    }
    cursor = next;
  }
  throw new Error("PsyBrain items: too many pages");
}

type Change = { op: "remove"; id: string } | { op: "upsert"; item?: unknown };
interface Updates { cursor: string; changes: Change[]; /** The whole selection: whatever it lacks was withdrawn. */ complete: boolean }

async function readSnapshot(): Promise<Updates> {
  const items: unknown[] = [];
  let next: string | undefined;
  for (let n = 0; n < MAX_SNAPSHOT_PAGES; n++) {
    const page = await get("selected/snapshot", { limit: "1000", ...(next ? { page: next } : {}) }, SnapshotPage);
    items.push(...page.items);
    const following = nextOf("snapshot", page, page.items.length, page.nextPage, next);
    if (!following) {
      if (items.length === 0) throw new Error("PsyBrain snapshot: empty selection");
      return { cursor: page.cursor, changes: items.map((item) => ({ op: "upsert", item })), complete: true };
    }
    next = following;
  }
  throw new Error("PsyBrain snapshot: too many pages");
}

/** Everything changed since the cursor; null when the cursor is refused or too far behind. */
async function readChanges(from: string): Promise<Updates | null> {
  const changes: Change[] = [];
  let cursor = from;
  for (let n = 0; n < MAX_CHANGE_PAGES; n++) {
    let page: z.infer<typeof ChangesPage>;
    try {
      page = await get("selected/changes", { cursor }, ChangesPage);
    } catch (error) {
      if (error instanceof PsyBrainHttpError && error.status === 409) return null;
      throw error;
    }
    changes.push(...page.changes);
    if (!nextOf("changes", page, page.changes.length, page.cursor, cursor)) return { cursor: page.cursor, changes, complete: false };
    cursor = page.cursor;
  }
  return null;
}

/**
 * Identities of one paper. A preprint has several spellings besides the versions normalizeDoi removes: an
 * arXiv number with or without its DOI, a PsyArXiv id under osf.io or psyarxiv.org, in its DOI with or
 * without "osf.io/".
 */
export function paperKeys(doi: string | null, url: string): string[] {
  const keys = new Set<string>();
  for (const found of [doi, paperDoiFromUrl(url), normalizeDoi(doiFromUrl(url) ?? "")]) {
    if (!found) continue;
    const arxiv = /^10\.48550\/arxiv\.(.+)$/.exec(found);
    const osf = /^10\.\d{4,5}\/osf\.io\/([a-z0-9]{5,})$/.exec(found) ?? /^10\.31234\/([a-z0-9]{5})(?:_v\d+)?$/.exec(found);
    keys.add(arxiv ? `arxiv:${arxiv[1]}` : osf ? `osf:${osf[1]}` : `doi:${found}`);
  }
  const arxiv = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})/i.exec(url);
  if (arxiv) keys.add(`arxiv:${arxiv[1]}`);
  const osf = /^https?:\/\/(?:osf\.io\/(?:preprints\/(?:\w+\/)?)?|(?:www\.)?psyarxiv\.org\/preprint\/)([a-z0-9]{5})(?:_v\d+)?\/?(?:[?#]|$)/i.exec(url);
  if (osf) keys.add(`osf:${osf[1]!.toLowerCase()}`);
  const pii = paperPiiFromUrl(url);
  if (pii) keys.add(`pii:${pii}`);
  return [...keys];
}

/**
 * PsyBrain has filed a paper under its neighbour's DOI (…01119-0 for nature.com/articles/s41583-026-01118-1):
 * a DOI that contradicts the original address is not used. An address without an identity proves nothing.
 */
function checkedDoi(item: Item): { doi: string | null; issue: "missing" | "mismatch" | null; keys: string[] } {
  const doi = item.doi ? normalizeDoi(item.doi) : null;
  const fromUrl = paperKeys(null, item.links.original);
  if (!doi) return { doi: null, issue: "missing", keys: fromUrl };
  const own = paperKeys(doi, "https://doi.org/");
  const comparable = fromUrl.filter((key) => !key.startsWith("pii:"));
  if (comparable.length > 0 && !own.some((key) => comparable.includes(key))) return { doi: null, issue: "mismatch", keys: fromUrl };
  return { doi, issue: null, keys: [...new Set([...own, ...fromUrl])] };
}

const isPaper = (item: Item) => item.category === "journal" || item.category === "preprint";

/**
 * A paper found before the first synced day is updated when it is already here and never added. The sync
 * endpoints omit species and design, and often the DOI: an absent value keeps the known one.
 */
async function store(tx: Tx, item: Item, since: string): Promise<void> {
  if (!item.selected || !isPaper(item)) {
    await tx`UPDATE psybrain_papers SET selected = false, updated_at = now() WHERE id = ${item.id} AND selected`;
    return;
  }
  const { doi, issue, keys } = checkedDoi(item);
  const [known] = await tx<{ id: string }[]>`
    UPDATE psybrain_papers SET
      score = ${item.score}, selected = true, category = ${item.category}, published_at = ${item.publishedAt ? new Date(item.publishedAt) : null},
      title = coalesce(${item.originalTitle ?? null}, title),
      species = coalesce(${item.paperMeta?.species ?? null}, species), design = coalesce(${item.paperMeta?.design ?? null}, design), updated_at = now()
    WHERE id = ${item.id} RETURNING id`;
  if (known) {
    // A corrected DOI names another paper: match and import it again.
    if (issue !== "missing") await tx`
      UPDATE psybrain_papers SET doi = ${doi}, doi_issue = ${issue}, paper_keys = ${keys}, article_id = NULL, import_status = NULL, attempts = 0, next_try_at = now(), last_error = NULL
      WHERE id = ${item.id} AND (doi IS DISTINCT FROM ${doi} OR doi_issue IS DISTINCT FROM ${issue})`;
    return;
  }
  if (beijingDate(item.discoveredAt) < since) return;
  await tx`
    INSERT INTO psybrain_papers (id, title, doi, doi_issue, paper_keys, url, score, selected, species, design, category, discovered_at, published_at)
    VALUES (${item.id}, ${item.originalTitle ?? null}, ${doi}, ${issue}, ${keys}, ${item.links.aihot}, ${item.score}, true, ${item.paperMeta?.species ?? null}, ${item.paperMeta?.design ?? null},
      ${item.category}, ${new Date(item.discoveredAt)}, ${item.publishedAt ? new Date(item.publishedAt) : null})`;
}

/** The best few of every day not yet final. An earlier day keeps its picks; a withdrawn one is hidden on reading. */
async function pick(tx: Tx, settledThrough: string): Promise<void> {
  const { minScore, perDay, species, excludedDesigns } = SELECTION.psybrain;
  await tx`
    WITH ranked AS (
      SELECT id, row_number() OVER (PARTITION BY pick_day ORDER BY score DESC, discovered_at, id) AS place
      FROM psybrain_papers
      WHERE pick_day > ${settledThrough}::date AND selected AND doi IS NOT NULL AND score >= ${minScore}
        AND species = ${species} AND (design IS NULL OR design <> ALL(${excludedDesigns}::text[])))
    UPDATE psybrain_papers p SET picked = EXISTS (SELECT 1 FROM ranked r WHERE r.id = p.id AND r.place <= ${perDay})
    WHERE p.pick_day > ${settledThrough}::date`;
}

/** Papers already collected here, whether or not they are picks: both sites' readers can compare them. */
async function matchArticles(tx: Tx, now: Date): Promise<void> {
  const from = new Date(now.getTime() - MATCH_DAYS * DAY);
  const papers = await tx<{ id: string; paper_keys: string[] }[]>`
    SELECT id, paper_keys FROM psybrain_papers WHERE article_id IS NULL AND selected AND discovered_at > ${from}`;
  if (papers.length === 0) return;
  const articles = await tx<{ id: string; url: string; doi: string | null }[]>`
    SELECT coalesce(a.duplicate_of, a.id) AS id, a.url, coalesce(r.doi, lower(l.doi)) AS doi
    FROM articles a JOIN sources s ON s.id = a.source_id
    LEFT JOIN paper_doi_registry r ON r.article_id = a.id LEFT JOIN abstract_lookups l ON l.article_id = a.id
    WHERE s.content_role = 'literature' AND a.discovered_at > ${from}
    ORDER BY a.discovered_at, a.id`;
  const byKey = new Map<string, string>();
  for (const article of articles) for (const key of paperKeys(article.doi, article.url)) if (!byKey.has(key)) byKey.set(key, article.id);
  for (const paper of papers) {
    const articleId = paper.paper_keys.map((key) => byKey.get(key)).find(Boolean);
    if (articleId) await tx`UPDATE psybrain_papers SET article_id = ${articleId}, import_status = NULL, last_error = NULL, updated_at = now() WHERE id = ${paper.id}`;
  }
}

type ImportPaper = typeof importPaperByDoi;

/** A paper is dated by when PsyBrain found it, so the opening week, or one after an outage, does not pile up on one day. */
async function importPicks(importPaper: ImportPaper) {
  const due = await sql<{ id: string; title: string | null; doi: string; attempts: number; discovered_at: Date }[]>`
    SELECT id, title, doi, attempts, discovered_at FROM psybrain_papers
    WHERE picked AND selected AND doi IS NOT NULL AND article_id IS NULL AND attempts < ${RETRY_HOURS.length} AND next_try_at <= now()
    ORDER BY pick_day DESC, score DESC, id LIMIT ${IMPORTS_PER_RUN}`;
  const result = { imported: 0, notFound: 0, paused: 0, failed: 0 };
  const miss = (id: string, status: "not_found" | "paused" | "failed", attempts: number, hours: number, error: string | null) => sql`
    UPDATE psybrain_papers SET import_status = ${status}, attempts = ${attempts}, next_try_at = now() + make_interval(hours => ${hours}), last_error = ${error}, updated_at = now()
    WHERE id = ${id}`;
  for (const paper of due) {
    const retry = RETRY_HOURS[paper.attempts]!;
    try {
      const { articleId, status } = await importPaper(paper.doi, { via: "psybrain", title: paper.title ?? undefined, discoveredAt: paper.discovered_at });
      if (articleId) {
        await sql`UPDATE psybrain_papers SET article_id = ${articleId}, import_status = NULL, last_error = NULL, updated_at = now() WHERE id = ${paper.id} AND doi = ${paper.doi}`;
        result.imported++;
      } else if (status === "paused") {
        // Our own source is paused: look again tomorrow without spending a try.
        await miss(paper.id, "paused", paper.attempts, 24, null);
        result.paused++;
      } else {
        await miss(paper.id, "not_found", paper.attempts + 1, retry, null);
        result.notFound++;
      }
    } catch (error) {
      await miss(paper.id, "failed", paper.attempts + 1, retry, describeError(error));
      result.failed++;
    }
  }
  return result;
}

/**
 * One sync. Everything is read before anything is written, so a failed or cut-short answer leaves the
 * stored papers, and the time of the last good sync, as they were.
 */
export async function syncPsyBrain(options: { now?: Date; importPaper?: ImportPaper } = {}) {
  if (process.env.COLLECT_ENABLED === "false") return { skipped: "COLLECT_ENABLED=false" };
  const now = options.now ?? new Date();
  const [state] = await sql<{ cursor: string | null; since: string | null; waiting: boolean }[]>`
    SELECT cursor, since::text, coalesce(retry_at > ${now}, false) AS waiting FROM psybrain_sync`;
  if (state!.waiting) return { skipped: "Retry-After" };

  let updates: Updates;
  let window: unknown[];
  try {
    updates = (state!.cursor ? await readChanges(state!.cursor) : null) ?? await readSnapshot();
    window = await readWindow();
  } catch (error) {
    if (error instanceof PsyBrainHttpError && (error.status === 429 || error.status === 503)) {
      await sql`UPDATE psybrain_sync SET retry_at = ${new Date(now.getTime() + error.retryAfterSeconds * 1000)}`;
    }
    throw error;
  }

  const since = state!.since ?? beijingDate(now.getTime() - WINDOW_DAYS * DAY);
  let invalid = 0;
  const parse = (raw: unknown): Item | null => {
    const result = Item.safeParse(raw);
    if (!result.success) invalid++;
    return result.success ? result.data : null;
  };
  const recent = window.map(parse).filter((item) => item !== null);
  if (recent.length === 0) throw new Error("PsyBrain items: no valid entry");

  const counts = await sql.begin(async (tx) => {
    const [current] = await tx<{ settled_through: string | null }[]>`SELECT settled_through::text FROM psybrain_sync FOR UPDATE`;
    // The window may be a cached answer a few minutes older than the changes: it must not bring back what they removed.
    const removed = new Set<string>();
    for (const change of updates.changes) {
      if (change.op === "remove") removed.add(change.id);
      else removed.delete((change.item as { id?: string } | null)?.id ?? "");
      if (change.op === "remove") await tx`UPDATE psybrain_papers SET selected = false, updated_at = now() WHERE id = ${change.id} AND selected`;
      else {
        const item = parse(change.item);
        if (item) await store(tx, item, since);
      }
    }
    if (updates.complete) {
      const ids = updates.changes.map((change) => (change.op === "upsert" ? (change.item as { id?: unknown })?.id : null)).filter((id) => typeof id === "string");
      await tx`UPDATE psybrain_papers SET selected = false, updated_at = now() WHERE selected AND id <> ALL(${ids}::text[])`;
    }
    for (const item of recent) if (!removed.has(item.id)) await store(tx, item, since);
    await pick(tx, current!.settled_through ?? addDays(since, -1));
    await matchArticles(tx, now);
    // Today and yesterday stay open to better papers.
    await tx`UPDATE psybrain_sync SET cursor = ${updates.cursor}, since = ${since}, synced_at = ${now}, retry_at = NULL,
      settled_through = greatest(settled_through, ${addDays(beijingDate(now), -2)}::date)`;
    const [row] = await tx<{ papers: number; noDoi: number; doiMismatch: number; picked: number; matched: number }[]>`
      SELECT count(*)::int AS papers, count(*) FILTER (WHERE doi_issue = 'missing')::int AS "noDoi", count(*) FILTER (WHERE doi_issue = 'mismatch')::int AS "doiMismatch",
        count(*) FILTER (WHERE picked)::int AS picked, count(*) FILTER (WHERE article_id IS NOT NULL)::int AS matched
      FROM psybrain_papers WHERE selected AND discovered_at > ${new Date(now.getTime() - WINDOW_DAYS * DAY)}`;
    return row!;
  });
  return { window: recent.length, changes: updates.changes.length, invalid, ...counts, ...await importPicks(options.importPaper ?? importPaperByDoi) };
}
