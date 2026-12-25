// Publication rules. Each rule is defined once here and used by every exit.
import { isCategoryKey, isRetiredCategory } from "@aihot/contracts/taxonomy";

export interface SourceFacts {
  id: string;
  name: string;
  kind: string;
  tier: string;
  participation_mode: string;
  first_party: boolean;
  site_fulltext: boolean;
  syndicate_fulltext: boolean;
  content_role: ContentRole;
}

export const CONTENT_ROLES = ["literature", "notice", "coverage"] as const;
/** What a source's items may become: a paper, an official notice, or coverage of papers. */
export type ContentRole = (typeof CONTENT_ROLES)[number];

/** The categories an official notice may stand on its own in. */
const NOTICE_CATEGORIES: readonly string[] = ["research_policy", "clinical"];

/**
 * The site's content is papers, plus research-policy and guideline notices from their issuers. Coverage
 * (WeChat accounts, media, blogs) is shown under the paper it discusses and never stands on its own.
 */
export function inResearchScope(role: ContentRole, category: string | null): boolean {
  if (role === "literature") return category === null || (isCategoryKey(category) && !isRetiredCategory(category));
  return role === "notice" && category !== null && NOTICE_CATEGORIES.includes(category);
}

export function channelOf(sourceKind: string, hasXPost: boolean): "x" | "news" {
  return sourceKind === "x_search" || hasXPost ? "x" : "news";
}

/** Public pool (/all): in the research scope, relevant, with a Chinese title and summary. */
export function isPoolEligible(input: {
  participationMode: string;
  contentRole: ContentRole;
  category: string | null;
  relevance: string | null;
  title: string | null;
  summary: string | null;
  score?: number | null;
  poolMinScore?: number;
}): boolean {
  return input.participationMode === "editorial" && inResearchScope(input.contentRole, input.category) && input.relevance === "pass" && !!input.title && !!input.summary &&
    (input.poolMinScore === undefined || (input.score != null && input.score >= input.poolMinScore));
}

/**
 * Item detail page (and its Markdown export): every unwithdrawn item from an editorial source has one,
 * with or without a Chinese summary (noindex unless indexable). hot_signal material is heat evidence
 * only and has none. A paused source keeps its pages.
 */
export function hasItemPage(p: { visibility: string; sourceMode: string }): boolean {
  return p.visibility !== "withdrawn" && p.sourceMode === "editorial";
}

/**
 * Selected: pool eligible, judged selected, the source tier may enter the selection, and not a
 * promotion (which never is, whatever the score or an override of `selected` says).
 */
export function isSelectable(eligible: boolean, judgedSelected: boolean | null, tier: string, promotion = false): boolean {
  return eligible && judgedSelected === true && tier !== "EXCLUDE_MP" && !promotion;
}

/**
 * A promotion (the industry's own advertising): the editor's override wins over the structure step.
 * It is listed in the full feed only, never selected, grouped into events or exported (API, RSS, MCP).
 */
export function isPromotion(override: unknown, judged: unknown): boolean {
  return typeof override === "boolean" ? override : judged === true;
}

/**
 * Site full text: the source licence allows showing it and we have confirmed body text.
 * WeChat and paywalled content never get it just because it was fetchable (source flag false).
 */
export function bodyModeOf(source: SourceFacts, bodyStatus: string, hasBody: boolean): "full" | "summary" {
  return source.site_fulltext && bodyStatus === "ok" && hasBody ? "full" : "summary";
}

/** Full-RSS redistribution whitelist: only sources that explicitly allow it. */
export function mayRedistribute(source: SourceFacts, bodyMode: "full" | "summary"): boolean {
  return source.syndicate_fulltext && bodyMode === "full";
}

/**
 * Detail pages are noindex by default. Selected items are indexed automatically; an editor
 * can mark any other public page for indexing, or exclude a page, which then stays out.
 */
export function isIndexable(p: { visibility: string; hasSummary: boolean; selected: boolean; seoIndexedAt: Date | null; seoExcludedAt: Date | null }): boolean {
  return p.visibility === "public" && p.hasSummary && p.seoExcludedAt === null && (p.selected || p.seoIndexedAt !== null);
}

/** Display tags exclude internal entity markers. */
export function displayTags(tags: string[]): string[] {
  return tags.filter((t) => !t.startsWith("entity:"));
}
