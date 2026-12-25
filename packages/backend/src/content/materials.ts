// The single entrance for new material from every channel (collectors, external reports, imports).
// It owns identity, revisions and the timeline rule, so no entrance can bypass them.
import { sql, type Db } from "../db.ts";
import { newArticleId, sha256 } from "../lib/ids.ts";
import { identityKeyForUrl, xhsNoteIdFromUrl } from "../lib/url.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { journalAbstractIssue } from "./journal-abstract.ts";
import { doiForms, paperDoiFromUrl, paperPiiFromUrl, psyarxivId, psyarxivIdentities } from "./paper-references.ts";

export interface MediaItem {
  kind: "image" | "video";
  url: string;
  width?: number | null;
  height?: number | null;
  alt?: string | null;
  poster?: string | null;
}

export interface XPostData {
  tweetId: string;
  authorName: string;
  handle: string;
  avatarUrl?: string | null;
  text: string;
  quoted?: { authorName: string; handle: string; text: string; url: string; media?: MediaItem[] } | null;
  media?: MediaItem[];
  lang?: string | null;
  replyTo?: string | null;
}

export interface MaterialInput {
  sourceId: string;
  url: string;
  title: string;
  identityKey?: string;
  author?: string | null;
  language?: string | null;
  publishedAt?: Date | null;
  sourceUpdatedAt?: Date | null;
  excerpt?: string | null;
  bodyHtml?: string | null;
  bodyText?: string | null;
  bodyStatus?: "pending" | "ok" | "unconfirmed" | "none";
  media?: MediaItem[];
  xPost?: XPostData | null;
  raw?: unknown;
  via: "fetch" | "ingest" | "import";
  discoveredAt?: Date;
  /** Explicit backfill: first import of a new source, or a report flagged as backfill. */
  backfill?: string | null;
  /** How old material may be when found and still count as found today; STALE_ON_DISCOVERY_MS by default. */
  staleAfterMs?: number;
  /** Keep an existing id when importing history. */
  id?: string;
}

export interface MaterialResult {
  articleId: string;
  created: boolean;
  revised: boolean;
  backfill: boolean;
}

// Material first discovered more than this long after its source time is archived by source time,
// stays out of "today" and is never pushed. Must not be wider than the 72 h the v1 contract states;
// only papers imported by DOI count as new for longer (content/paper-import.ts).
export const STALE_ON_DISCOVERY_MS = 48 * 3600 * 1000;
// Source times more than an hour in the future are not trusted.
export const FUTURE_TOLERANCE_MS = 3600 * 1000;

export interface TimelineDecision {
  publishedAt: Date | null;
  timelineAt: Date;
  backfill: boolean;
  backfillReason: string | null;
}

/** The one timeline rule shared by every entrance. */
export function decideTimeline(claimed: Date | null | undefined, discoveredAt: Date, explicitBackfill?: string | null, staleAfterMs = STALE_ON_DISCOVERY_MS): TimelineDecision {
  let publishedAt: Date | null = claimed && Number.isFinite(claimed.getTime()) ? claimed : null;
  if (publishedAt && publishedAt.getTime() > discoveredAt.getTime() + FUTURE_TOLERANCE_MS) publishedAt = null;
  let backfillReason: string | null = null;
  if (explicitBackfill) backfillReason = explicitBackfill;
  else if (publishedAt && discoveredAt.getTime() - publishedAt.getTime() > staleAfterMs) backfillReason = "stale-on-discovery";
  const backfill = backfillReason !== null;
  const timelineAt = backfill && publishedAt ? publishedAt : discoveredAt;
  return { publishedAt, timelineAt, backfill, backfillReason };
}

/**
 * History rather than news: a backfill (a new source's first import, stale on discovery, flagged by
 * a report) whose source time is unknown or was already past the stale threshold when found. It is
 * archived and analysed like anything else, but waits behind live work and founds no event and adds
 * no heat (it stays out of the event graph). A new source's post from this morning is news.
 */
export function isHistorical(a: { backfill: boolean; published_at: Date | null; discovered_at: Date }): boolean {
  return a.backfill && (!a.published_at || a.discovered_at.getTime() - a.published_at.getTime() > STALE_ON_DISCOVERY_MS);
}

/** Identity of stored content: the revision changes exactly when this does. */
export function contentHash(c: { title: string; bodyText?: string | null; excerpt?: string | null }): string {
  return sha256([collapseWhitespace(c.title), collapseWhitespace(c.bodyText ?? ""), collapseWhitespace(c.excerpt ?? "")].join("\u0001"));
}

const LOST = "\uFFFD";

/**
 * Whether two renderings of a text differ only where a character was lost in transit: a U+FFFD (a run
 * of them, from an older decode) on either side stands for any one character. Some feeds garble a
 * few characters at random on every load, so no two loads of its articles are the same text.
 */
function sameBarringLoss(a: string | null | undefined, b: string | null | undefined): boolean {
  const chars = (s: string | null | undefined) => Array.from(collapseWhitespace(s ?? "").replace(/\uFFFD+/g, LOST));
  const x = chars(a);
  const y = chars(b);
  return x.length === y.length && x.every((c, i) => c === y[i] || c === LOST || y[i] === LOST);
}

export function identityKeyFor(m: MaterialInput): string {
  if (xhsNoteIdFromUrl(m.url)) return identityKeyForUrl(m.url)!;
  if (m.identityKey) return m.identityKey;
  if (m.xPost?.tweetId) return `x:${m.xPost.tweetId}`;
  const fromUrl = identityKeyForUrl(m.url);
  if (fromUrl) return fromUrl;
  return `src:${m.sourceId}:${sha256(m.url + "\u0001" + m.title).slice(0, 32)}`;
}

/**
 * Stores material. Existing identities get a discovery record, and a new revision only when the
 * stored content really changes. Concurrent reports of the same material are serialised on the row,
 * so every change gets its own revision number. Returns whether processing is needed.
 */
// Public counts a listing reports on every pass (Xiaohongshu, X): the newest replace the stored ones
// without a new revision or analysis. The participant is kept from the first sighting.
const OBSERVED_COUNTS = ["like_count", "collect_count", "comment_count", "share_count", "favorite", "retweet", "views"] as const;

async function refreshObserved(db: Db, articleId: string, raw: MaterialInput["raw"]) {
  if (!raw || typeof raw !== "object") return;
  const r = raw as Record<string, unknown>;
  const counts: Record<string, number> = {};
  for (const k of OBSERVED_COUNTS) if (typeof r[k] === "number" && Number.isFinite(r[k])) counts[k] = r[k] as number;
  const participant = typeof r.participant === "string" && r.participant ? r.participant : null;
  if (Object.keys(counts).length === 0 && !participant) return;
  await db`
    UPDATE articles SET raw = CASE WHEN ${participant}::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('participant', ${participant}::text) END
                              || coalesce(raw, '{}'::jsonb) || ${db.json(counts as never)}
    WHERE id = ${articleId}
      AND NOT (coalesce(raw, '{}'::jsonb) @> ${db.json(counts as never)} AND (${participant}::text IS NULL OR coalesce(raw, '{}'::jsonb) ? 'participant'))`;
}

export async function upsertMaterial(m: MaterialInput, db: Db = sql): Promise<MaterialResult> {
  const run = (tx: Db) => upsertIn(tx, m);
  return "begin" in db ? (db as typeof sql).begin(run) : run(db);
}

/** Serialises everything that may create the paper of this DOI, whichever way the DOI is spelled. */
export async function lockPaperDoi(db: Db, doi: string): Promise<void> {
  await db`SELECT pg_advisory_xact_lock(hashtextextended(${`paper-doi:${doiForms(doi).sort()[0]!}`},0))`;
}

/**
 * A literature feed listing a paper that is already here lists that article: one imported by its DOI
 * (content/paper-import.ts), matched by the DOI or publisher id in the address, else by the same title in
 * the same source; or a PsyArXiv paper stored under any of its addresses or versions.
 */
async function paperIdentity(db: Db, m: MaterialInput): Promise<string | null> {
  const [literature] = await db`SELECT 1 FROM sources WHERE id=${m.sourceId} AND first_party AND kind<>'mp_account' AND tags && ARRAY['期刊','预印本']::text[]`;
  if (!literature) return null;
  const doi = paperDoiFromUrl(m.url), pii = paperPiiFromUrl(m.url);
  if (doi) await lockPaperDoi(db, doi);
  if (pii) await db`SELECT pg_advisory_xact_lock(hashtextextended(${`paper-pii:${pii}`},0))`;
  const known = await db<{ identity_key: string }[]>`SELECT DISTINCT a.identity_key FROM paper_doi_registry r
    JOIN articles original ON original.id=r.article_id JOIN articles a ON a.id=coalesce(original.duplicate_of,original.id)
    WHERE r.doi=ANY(${doi ? doiForms(doi) : []}::text[]) OR (${doi}::text IS NULL AND r.publisher_ids @> ARRAY[${pii}]::text[])
      OR (${doi}::text IS NULL AND ${pii}::text IS NULL AND a.source_id=${m.sourceId} AND lower(a.title)=lower(${collapseWhitespace(m.title)})) LIMIT 2`;
  if (known.length) return known.length === 1 ? known[0]!.identity_key : null;
  const psyarxiv = doi ? psyarxivId(doi) : null;
  if (!psyarxiv) return null;
  const identities = psyarxivIdentities(psyarxiv);
  const stored = await db<{ identity_key: string; paper: boolean }[]>`SELECT a.identity_key,s.content_role='literature' AS paper
    FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.identity_key=ANY(${identities}::text[])`;
  // A page kept as coverage may hold one of the addresses; it does not become the paper.
  return stored.find((s) => s.paper)?.identity_key ?? identities.find((key) => !stored.some((s) => s.identity_key === key)) ?? m.identityKey ?? null;
}

async function upsertIn(db: Db, m: MaterialInput): Promise<MaterialResult> {
  const identityKey = await paperIdentity(db, m) ?? identityKeyFor(m);
  const discoveredAt = m.discoveredAt ?? new Date();
  const title = collapseWhitespace(m.title).slice(0, 1000) || m.url;

  const t = decideTimeline(m.publishedAt, discoveredAt, m.backfill, m.staleAfterMs);
  const newId = m.id ?? newArticleId();
  const hash = contentHash({ title, bodyText: m.bodyText, excerpt: m.excerpt });
  const [inserted] = await db<{ id: string }[]>`
    INSERT INTO articles (id, source_id, identity_key, url, title, author, language, published_at, published_at_claim,
      discovered_at, source_updated_at, timeline_at, backfill, backfill_reason, revision, content_hash, excerpt,
      body_text, body_html, body_status, media, x_post, raw)
    VALUES (${newId}, ${m.sourceId}, ${identityKey}, ${m.url}, ${title}, ${m.author ?? null}, ${m.language ?? null},
      ${t.publishedAt}, ${m.publishedAt ?? null}, ${discoveredAt}, ${m.sourceUpdatedAt ?? null}, ${t.timelineAt},
      ${t.backfill}, ${t.backfillReason}, 1, ${hash}, ${m.excerpt ?? null}, ${m.bodyText ?? null}, ${m.bodyHtml ?? null},
      ${m.bodyStatus ?? (m.bodyText ? "ok" : "pending")}, ${db.json((m.media ?? []) as never)},
      ${m.xPost ? db.json(m.xPost as never) : null}, ${m.raw === undefined ? null : db.json(m.raw as never)})
    ON CONFLICT (identity_key) DO NOTHING RETURNING id`;
  if (inserted) {
    await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
             VALUES (${newId}, 1, ${hash}, ${title}, ${m.bodyText ?? null})`;
    await db`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at)
             VALUES (${newId}, ${m.sourceId}, ${m.via}, ${discoveredAt}) ON CONFLICT DO NOTHING`;
    return { articleId: newId, created: true, revised: false, backfill: t.backfill };
  }

  const [existing] = await db<{ id: string; source_id: string; revision: number; content_hash: string | null; backfill: boolean; title: string; body_text: string | null; excerpt: string | null; journal: boolean; abstract_identified: boolean }[]>`
    SELECT a.id, a.source_id, a.revision, a.content_hash, a.backfill, a.title, a.body_text, a.excerpt,
      (s.kind <> 'mp_account' AND a.x_post IS NULL AND s.tags @> ARRAY['期刊']::text[]) AS journal,
      EXISTS (SELECT 1 FROM abstract_lookups l WHERE l.article_id = a.id AND l.found_at IS NOT NULL) AS abstract_identified
    FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.identity_key = ${identityKey} FOR UPDATE OF a`;
  await db`INSERT INTO article_discoveries (article_id, source_id, via, discovered_at)
           VALUES (${existing!.id}, ${m.sourceId}, ${m.via}, ${discoveredAt}) ON CONFLICT DO NOTHING`;
  const unchanged: MaterialResult = { articleId: existing!.id, created: false, revised: false, backfill: existing!.backfill };
  await refreshObserved(db, existing!.id, m.raw);
  // Another source listing the same material (an aggregator, a translated mirror, a hot signal) is a
  // discovery only: its title and summary are its own rendering, and taking them made the article flip
  // between the two sources' versions on every fetch. Only the article's own source revises it.
  if (existing!.source_id !== m.sourceId) return unchanged;
  // What the row will hold after this report: a listing without body keeps the stored (extracted) body.
  const bodyText = m.bodyText ?? existing!.body_text;
  // A feed's teaser must not replace a verified recovered abstract, including when its title/body
  // genuinely changed. Also retain a usable source abstract when a later feed emits only metadata.
  const preserveAbstract = existing!.journal && !journalAbstractIssue(existing!.excerpt, { identified: existing!.abstract_identified })
    && (existing!.abstract_identified || !!journalAbstractIssue(m.excerpt));
  const excerpt = preserveAbstract ? existing!.excerpt : m.excerpt ?? existing!.excerpt;
  const next = contentHash({ title, bodyText, excerpt });
  if (existing!.content_hash === next) return unchanged;
  if (existing!.content_hash === null) {
    // Imported history carries no hash of this form (its collectors normalised differently): the
    // first report here records the baseline instead of a revision, so an import does not send
    // every article a source still lists back to paid analysis. The baseline joins the history, so
    // a later return to it is recognised as a version seen before.
    await db`UPDATE articles SET content_hash = ${next}, excerpt = coalesce(excerpt, ${m.excerpt ?? null}) WHERE id = ${existing!.id}`;
    await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
             VALUES (${existing!.id}, ${existing!.revision}, ${next}, ${title}, ${bodyText}) ON CONFLICT DO NOTHING`;
    return unchanged;
  }
  // A version this article already had is no new material (listings that alternate between two
  // renderings, pages that rotate promotions): the current revision was analysed and published once
  // already. Any earlier version counts, however long ago: a rotation with many variants would
  // otherwise start over, and a real edit reverted later is rare and loses nothing.
  const [seen] = await db`SELECT 1 FROM article_revisions WHERE article_id = ${existing!.id} AND content_hash = ${next} LIMIT 1`;
  if (seen) return unchanged;
  // Nor is the stored version with other characters lost in transit, or with them restored.
  if (sameBarringLoss(existing!.title, title) && sameBarringLoss(existing!.body_text, bodyText) && sameBarringLoss(existing!.excerpt, excerpt)) return unchanged;

  const [row] = await db<{ revision: number }[]>`
    UPDATE articles SET
      title = ${title}, author = coalesce(${m.author ?? null}, author), language = coalesce(${m.language ?? null}, language),
      source_updated_at = ${m.sourceUpdatedAt ?? null}, excerpt = ${excerpt},
      body_text = coalesce(${m.bodyText ?? null}, body_text), body_html = coalesce(${m.bodyHtml ?? null}, body_html),
      body_status = CASE WHEN ${m.bodyText ?? null}::text IS NULL THEN body_status ELSE ${m.bodyStatus ?? "ok"} END,
      media = CASE WHEN ${m.media ? db.json(m.media as never) : null}::jsonb IS NULL THEN media ELSE ${m.media ? db.json(m.media as never) : null}::jsonb END,
      x_post = coalesce(${m.xPost ? db.json(m.xPost as never) : null}, x_post),
      revision = revision + 1, content_hash = ${next}, processing_state = 'new', updated_at = now()
    WHERE id = ${existing!.id}
    RETURNING revision`;
  await db`INSERT INTO article_revisions (article_id, revision, content_hash, title, body_text)
           VALUES (${existing!.id}, ${row!.revision}, ${next}, ${title}, ${bodyText})`;
  return { articleId: existing!.id, created: false, revised: true, backfill: existing!.backfill };
}
