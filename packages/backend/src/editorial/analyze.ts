// analyzeArticle: the judging and writing steps, each with its own prompt from the industry pack
// (industry/prompts/):
//   1. prefilter: does the material belong to this industry at all (wide recall). Only BLOCK stops an
//      item; UNKNOWN goes on like PASS (a BLOCK given while material is missing counts as UNKNOWN);
//   2. score: two independent scores against the source tier's threshold (industry/selection.ts) decide 精选;
//      academic items past the coarse gate get one reasoning call for five equally weighted dimensions;
//   3. writing: the Chinese title, summary and reason by the content understanding for selected and
//      near-selected items, by the cheaper title/summary prompts for the rest;
//   4. structure (no reader-facing text): category, tags, subject companies and the fact frame the
//      topics and the event grouping need; it runs beside the scoring. An official notice is structured
//      first: outside the categories a notice may stand in, it is neither scored nor written.
// Material with only a title or a feed summary has its article page fetched before it is judged.
import { createHash } from "node:crypto";
import { z } from "zod";
import { CATEGORY_KEYS, industryRoleScoringOn, isRoleKey, type RoleKey } from "@aihot/contracts/taxonomy";
import { CATEGORIES, PRACTITIONER_ROLES, IMPACT_TYPES, ROLE_KEYS, IMPACT_KEYS } from "@aihot/industry/taxonomy";
import { SELECTION } from "@aihot/industry/selection";
import { sql } from "../db.ts";
import { chatJson, MODELS, ModelOutputError, type ContentPart } from "../providers/llm.ts";
import { completeReceipt, ProviderRejectedError, ReceiptUnknownError } from "../providers/receipts.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { modelFor } from "./models.ts";
import { buildMaterial, firstImagePart, loadAnalyzeInput, type AnalyzeInputArticle } from "./input.ts";
import { pageFetchable } from "../content/extract.ts";
import { inResearchScope, type ContentRole } from "../publication/rules.ts";
import { shutdownSignal } from "../jobs/queue.ts";
import {
  buildArticlePrompt, buildLongTweetPrompt, buildShortTweetPrompt, finalizeCopy, isShortTweetInput, looksZh, MAX_BODY_CHARS, missingEvidence, thinMaterial,
  needsShortTweetTranslation, parseTranslateOutput, PREFILTER_SYSTEM, prefilterUser, translateInputOf, UNDERSTAND_SYSTEM, understandUser,
  type IdentityGuard,
} from "./writing.ts";
import {
  CATEGORY_BY_ITEM_TYPE, CATEGORY_TAGS, categoryForSource, ENTITIES, ENTITY_TAGS, ITEM_TYPES, normalizeTags, TOPIC_TAGS,
  trackGuide, trackOfCategory, zhCount,
} from "./vocabulary.ts";
import { systemOne } from "../providers/typesafe.ts";
import { JEV_ROLE_QUESTIONS, jevRoleValues, calculateJevRoleScores, type JevRoleScoringValues } from "./roles-jev.ts";
import { promptText, promptVersion } from "./prompts.ts";

export { buildMaterial, loadAnalyzeInput, type AnalyzeInputArticle };

// The category, role and impact guides are filled into the structure prompt from the pack's vocabulary (not
// from the file), so they are part of its version: rewording a guide makes older results rerunnable.
const STRUCTURE_VOCABULARY_VERSION = createHash("sha256").update(JSON.stringify([CATEGORIES, PRACTITIONER_ROLES, IMPACT_TYPES])).digest("hex").slice(0, 10);

export const PROMPT_VERSIONS = {
  prefilter: promptVersion("prefilter"),
  score: promptVersion("selection-score"),
  dims: promptVersion("selection-dims"),
  roles: SELECTION.industryRoles.engine === "jev"
    ? `jev@${createHash("sha256").update(JSON.stringify(JEV_ROLE_QUESTIONS)).digest("hex").slice(0, 10)}`
    : promptVersion("selection-roles"),
  understand: promptVersion("understand"),
  summarize: promptVersion("summarize-article", "summarize-article-empty", "summarize-short-post", "summarize-short-post-quoted", "summarize-long-post", "summarize-long-post-quoted", "identity-context"),
  structure: `${promptVersion("structure")}+vocabulary@${STRUCTURE_VOCABULARY_VERSION}`,
} as const;
/** Every step's prompt, as stored on each judgement. */
export const SELECTION_PROMPT_VERSION = [PROMPT_VERSIONS.prefilter, PROMPT_VERSIONS.score].join("+");
export const ANALYZE_PROMPT_VERSION = Object.values(PROMPT_VERSIONS).join("+");

// ── Scoring ───────────────────────────────────────────────────────────────────────────────

/** Independent score calls per article; their sum decides, their mean (floored) is shown. */
export const SCORE_CALLS = 2;

/**
 * The thresholds on the mean score, per source tier and track (industry/selection.ts): selected when
 * score1 + score2 >= 2 × threshold. Tiers without a threshold are not scored for 精选.
 */
export function tierThreshold(tier: string, track?: string | null): number | null {
  const base = SELECTION.thresholds[tier];
  if (base === undefined) return null;
  return (track ? SELECTION.trackThresholds[track]?.[tier] : undefined) ?? base;
}

/** The track a threshold is read for: the item's category's, else its source's (mixed has none). */
function thresholdTrack(category: string | null, sourceTrack: string | undefined): string | null {
  return trackOfCategory(category) ?? (sourceTrack === "academic" || sourceTrack === "industry" ? sourceTrack : null);
}

/** Unselected items above this mean are written like selected ones. */
export const UNDERSTAND_FLOOR = SELECTION.understandFloor;

/**
 * Call parameters per score model. The GLM scorer runs at temperature 1 with high reasoning (the model
 * registry adds top_p and thinking) and up to 180 s per call.
 */
const SCORE_CALL: Record<string, { temperature: number; maxTokens: number; timeoutMs: number }> = {
  "glm-5.3-flash-selection": { temperature: 1, maxTokens: 65_536, timeoutMs: 180_000 },
};
const scoreCall = (model: string) => SCORE_CALL[model] ?? { temperature: 0.2, maxTokens: 1024, timeoutMs: 120_000 };

/** The score prompt: the industry's taste (industry/prompts/selection-score.md). */
export const SCORE_SYSTEM = promptText("selection-score");

export const ScoreSchema = z.object({ attentionScore: z.coerce.number().int().min(0).max(100) });

const DIMS_AXES = ["sig", "nov", "cred", "reson", "act"] as const;
const DimAxisSchema = z.object({ score: z.number().int().min(1).max(4), why: z.string().transform((v) => v.slice(0, 200)) });
const DimsSchema = z.object({
  event: z.string(), contentType: z.string(),
  sig: DimAxisSchema, nov: DimAxisSchema, cred: DimAxisSchema, reson: DimAxisSchema, act: DimAxisSchema,
});
const DIMS_SYSTEM = promptText("selection-dims");
const dimsDisplayScore = (sum: number) => Math.round((sum - 5) / 15 * 100);

const RoleScoreSchema = z.object({
  why: z.string().transform((v) => v.slice(0, 200)),
  rel: z.number().int().min(1).max(4), act: z.number().int().min(1).max(4),
  verdict: z.enum(["must", "maybe", "skip"]),
});
export const RolesSchema = z.object({
  event: z.string(), nov: DimAxisSchema, cred: DimAxisSchema,
  roles: z.object({ counselor: RoleScoreSchema, psychiatry: RoleScoreSchema, school: RoleScoreSchema, community: RoleScoreSchema, operator: RoleScoreSchema }),
  primary: z.array(z.unknown()).transform((v) => [...new Set(v.filter(isRoleKey))].slice(0, 2)),
});
export type RoleScoringValues = (z.infer<typeof RolesSchema> & { engine?: "llm" }) | JevRoleScoringValues;
const ROLES_SYSTEM = promptText("selection-roles");

/** Frozen offline rule: role selection and browse labels do not change the legacy quality score. */
export function calculateRoleScores(values: RoleScoringValues) {
  if (values.engine === "jev") return calculateJevRoleScores(values);
  const conclusion = { must: 2, maybe: 1, skip: 0 };
  const roleScores = Object.fromEntries(ROLE_KEYS.map((key) => {
    const r = values.roles[key];
    return [key, r.rel + r.act + values.nov.score + 3 * conclusion[r.verdict]];
  })) as Record<RoleKey, number>;
  const selectedRoles = ROLE_KEYS.filter((key) => values.roles[key].verdict !== "skip" && roleScores[key] >= SELECTION.industryRoles.thresholds[key]);
  const browseRoles = ROLE_KEYS.filter((key) => values.roles[key].rel >= SELECTION.industryRoles.browseMinRel)
    .sort((a, b) => roleScores[b] - roleScores[a] || ROLE_KEYS.indexOf(a) - ROLE_KEYS.indexOf(b))
    .slice(0, SELECTION.industryRoles.maxBrowseRoles);
  return { roleScores, selectedRoles, browseRoles };
}

const SCORE_TIME = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
});

/** The score input's time: Beijing time, ISO 8601 with +08:00 (the form the prompt was tuned on). */
export function scoreInputTime(at: Date): string {
  const ms = at.getTime() % 1000;
  return `${SCORE_TIME.format(at).replace(" ", "T")}${ms ? `.${String(ms).padStart(3, "0")}` : ""}+08:00`;
}

/**
 * The score input: no source facts (the prompt forbids guessing them), the publication time, the
 * original title (items are scored before any Chinese copy exists) and the whole body.
 */
export function buildScoreInput(a: AnalyzeInputArticle): string {
  let body: string;
  if (a.xPost) {
    const quoted = a.xPost.quoted?.text ? `\n\n[引用 ${a.xPost.quoted.handle ? `@${a.xPost.quoted.handle}` : "原推文"}]：${a.xPost.quoted.text}` : "";
    body = `${String(a.xPost.text ?? "").trim()}${quoted}`.trim();
  } else {
    body = (a.bodyText ?? a.excerpt ?? "").trim();
  }
  if (!body) body = a.title;
  const at = a.publishedAt ?? a.discoveredAt ?? null;
  return [
    "请按系统规则评估以下单篇材料所代表的事件。只输出 attentionScore。",
    `【发布时间（北京时间）】\n${at ? scoreInputTime(at) : ""}`,
    `【标题】\n${a.title.trim()}`,
    `【完整正文】\n${body.length > MAX_BODY_CHARS ? body.slice(0, MAX_BODY_CHARS) : body}`,
  ].join("\n\n");
}

// ── Step outputs ──────────────────────────────────────────────────────────────────────────

const PrefilterSchema = z.object({
  label: z.preprocess((v) => String(v ?? "").trim().toUpperCase(), z.enum(["PASS", "BLOCK", "UNKNOWN"])),
  reason: z.string().max(200).catch(""),
});

const FactSchema = z
  .object({
    title: z.string().max(80),
    subject: z.string().max(80).nullable().optional(),
    action: z.string().max(80).nullable().optional(),
    object: z.string().max(160).nullable().optional(),
    occurredAt: z.string().nullable().optional(),
  })
  .nullable()
  .catch(null);

const StructureSchema = z.object({
  category: z.enum(CATEGORY_KEYS).nullable().catch(null),
  tags: z.array(z.string()).max(12).catch([]),
  subjects: z.array(z.string()).max(6).catch([]),
  fact: FactSchema,
  promotion: z.boolean().catch(false),
  roles: z.array(z.string()).max(6).catch([]),
  impact: z.string().nullable().catch(null),
});

const UnderstandSchema = z.object({
  itemType: z.enum(ITEM_TYPES),
  authorRole: z.enum(["principal", "observer", "relayer"]).catch("relayer"),
  tags: z.array(z.string()).max(12).catch([]),
  editorialJudgment: z.string().max(400).catch(""),
  titleZh: z.string().trim().min(1).max(200),
  summaryZh: z.string().trim().min(1).max(4000),
});

const SummarizeSchema = z.object({ titleZh: z.string(), summaryZh: z.string(), bodyZh: z.string() });

/** The structure step's prompt (it writes nothing a reader sees), filled from the pack's vocabulary. */
export const STRUCTURE_SYSTEM = promptText("structure", {
  roleGuide: PRACTITIONER_ROLES.map((r) => `- ${r.key}（${r.label}）：${r.guide}`).join("\n"),
  impactGuide: IMPACT_TYPES.map((i) => `- ${i.key}（${i.label}）：${i.guide}`).join("\n"),
  categoryCount: zhCount(CATEGORIES.length),
  academicGuide: trackGuide("academic"),
  industryGuide: trackGuide("industry"),
  categoryTags: CATEGORY_TAGS.join("、"),
  topicTags: TOPIC_TAGS.join("、"),
  entityTags: ENTITY_TAGS.join("、"),
  entities: Object.entries(ENTITIES).map(([id, e]) => `${id}（${e.aliases.slice(0, 3).join("/")}）`).join("，"),
});

export interface AnalysisRun {
  prefilter: { label: "PASS" | "BLOCK" | "UNKNOWN"; reason: string; model: string; receiptId: number | null; reused: boolean };
  /**
   * The independent score calls and the tier threshold they are held against; absent when the material
   * is not scored. `refused`: the model's content filter declined it, so it is not selected.
   */
  scores: { model: string; threshold: number; values: number[]; receiptIds: number[]; reused: boolean; refused?: boolean } | null;
  /** Academic second-stage result; absent for the legacy and selection-only paths. */
  dims?: {
    model: string; threshold: number; gate: number; sum: number; receiptId: number; reused: boolean;
    values: Record<typeof DIMS_AXES[number], number> & {
      why: Record<typeof DIMS_AXES[number], string>; contentType: string; event: string;
    };
  };
  /** Industry second stage, separate from the structure step's browse roles. */
  roleScoring?: {
    model: string; receiptId: number; reused: boolean; values: RoleScoringValues;
    roleScores: Record<RoleKey, number>; selectedRoles: RoleKey[]; browseRoles: RoleKey[];
  };
  /** The reader-facing copy: `understand` (selected, near-selected), `summarize`, `verbatim` (a Chinese short post), `none`. */
  writing: {
    kind: "understand" | "summarize" | "verbatim" | "none";
    model: string | null;
    titleZh: string;
    summaryZh: string;
    reasonZh: string | null;
    tags: string[] | null;
    itemType?: string;
    authorRole?: string;
    identityGuard?: IdentityGuard;
    receiptIds: number[];
    reused: boolean;
  } | null;
  /**
   * `promotion`: the industry's own advertising (apps, courses, exams, conferences, jobs). It is shown
   * only in the full feed: never selected, grouped or exported, and written the cheap way.
   */
  structure: {
    model: string; category: string | null; tags: string[]; subjects: string[]; fact: z.infer<typeof FactSchema>; promotion: boolean; roles: string[]; impact: string | null;
    receiptId: number; reused: boolean;
  } | null;
}

// Zhipu: legacy contentFilter responses and code 1301 (https://docs.bigmodel.cn/cn/api/api-code).
// DeepSeek: HTTP 400 + "Content Exists Risk" from the B2 refusal sample; its general HTTP codes are
// documented at https://api-docs.deepseek.com/zh-cn/quick_start/error_codes.
const isContentFilter = (error: unknown) => error instanceof ProviderRejectedError && !error.retryable
  && (/contentFilter|"1301"/.test(error.message) || (error.status === 400 && /Content Exists Risk/i.test(error.message)));

/** Only a title or a feed summary, and a page to fetch: the article is judged on the page. */
export function waitsForPage(a: AnalyzeInputArticle): boolean {
  return a.bodyStatus === "pending" && !a.bodyText && !a.xPost && pageFetchable(a.url, a.source.kind);
}

type StepOpts = {
  /** The source's content role (publication/rules.ts); literature when not given. */
  contentRole?: ContentRole;
  attemptTag?: string;
  structureAttemptTag?: string;
  /** 角色步骤单独用这个标签，用来复用某次重跑的角色回执。 */
  roleAttemptTag?: string;
  scoreModel?: string;
};
type ReceiptObserver = (receiptId: number) => void;
export class AnalysisInterruptedError extends Error {}

const observableReceiptId = (error: unknown): number | null =>
  error instanceof ModelOutputError || error instanceof ReceiptUnknownError ? error.receiptId : null;

function checkAnalysisRunning() {
  if (shutdownSignal.signal.aborted) throw new AnalysisInterruptedError("worker shutting down between analysis stages");
}

const subjectOf = (a: AnalyzeInputArticle) => `article:${a.id}@${a.revision}`;
const tagged = (attemptTag: string | undefined, step: string) => [attemptTag, step].filter(Boolean).join(":") || undefined;

async function runPrefilter(a: AnalyzeInputArticle, opts: StepOpts): Promise<AnalysisRun["prefilter"]> {
  const model = await modelFor("prefilter");
  checkAnalysisRunning();
  try {
    const res = await chatJson({
      model,
      purpose: "prefilter_article",
      subject: subjectOf(a),
      promptVersion: PROMPT_VERSIONS.prefilter,
      system: PREFILTER_SYSTEM,
      user: prefilterUser(a),
      schema: PrefilterSchema,
      temperature: 0,
      maxTokens: 512,
      attemptTag: opts.attemptTag,
    });
    // A BLOCK without material to back it counts as UNKNOWN (which goes on).
    const label = res.data.label === "BLOCK" && missingEvidence(a) ? "UNKNOWN" : res.data.label;
    return { label, reason: res.data.reason, model: res.model, receiptId: res.receiptId, reused: res.reused };
  } catch (error) {
    if (!isContentFilter(error)) throw error;
    // ProviderRejectedError does not expose the failed receipt's id.
    return { label: "UNKNOWN", reason: "模型内容安全拒绝", model, receiptId: null, reused: false };
  }
}

/** The production prefilter step, exposed separately so SelectBench can preserve partial receipt evidence. */
export async function runSelectionPrefilter(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<AnalysisRun["prefilter"]> {
  try {
    const result = await runPrefilter(a, opts);
    if (result.receiptId !== null) onReceipt?.(result.receiptId);
    return result;
  } catch (error) {
    const receiptId = observableReceiptId(error);
    if (receiptId !== null) onReceipt?.(receiptId);
    throw error;
  }
}

async function runScores(
  a: AnalyzeInputArticle,
  threshold: number,
  opts: StepOpts,
  onReceipt?: ReceiptObserver,
): Promise<NonNullable<AnalysisRun["scores"]>> {
  const model = opts.scoreModel ?? (await modelFor("score"));
  const call = scoreCall(model);
  const input = buildScoreInput(a);
  const values: number[] = [];
  const receiptIds: number[] = [];
  let reused = true;
  // One after the other: the second call reuses the provider's cached prompt.
  for (let i = 0; i < SCORE_CALLS; i++) {
    checkAnalysisRunning();
    try {
      const res = await chatJson({
        model, purpose: "score_article", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.score, system: SCORE_SYSTEM, user: input,
        schema: ScoreSchema, temperature: call.temperature, maxTokens: call.maxTokens, timeoutMs: call.timeoutMs,
        // Each call is its own paid request; an explicit re-evaluation gets new ones.
        attemptTag: tagged(opts.attemptTag, `score-${i + 1}`),
      });
      onReceipt?.(res.receiptId);
      values.push(res.data.attentionScore);
      receiptIds.push(res.receiptId);
      reused &&= res.reused;
    } catch (error) {
      const receiptId = observableReceiptId(error);
      if (receiptId !== null) onReceipt?.(receiptId);
      // The model's content filter declines the material: not scored, so not selected.
      if (isContentFilter(error)) return { model, threshold, values, receiptIds, reused: false, refused: true };
      throw error;
    }
  }
  return { model, threshold, values, receiptIds, reused };
}

/** The production score step; its threshold stays case-specific even when an evaluator shares model output. */
export async function runSelectionScores(
  a: AnalyzeInputArticle,
  opts: StepOpts = {},
  onReceipt?: ReceiptObserver,
): Promise<AnalysisRun["scores"]> {
  const threshold = tierThreshold(a.source.tier);
  return threshold === null ? null : runScores(a, threshold, opts, onReceipt);
}

/** Retry once only when the model answered unusably; rejections, budget, unknown receipts and interrupts propagate. */
async function retryOnBadOutput<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ModelOutputError)) throw error;
    return call();
  }
}

async function runDims(a: AnalyzeInputArticle, threshold: number, opts: StepOpts): Promise<NonNullable<AnalysisRun["dims"]>> {
  const model = await modelFor("scoreDims");
  const input = buildScoreInput(a).replace(
    "请按系统规则评估以下单篇材料所代表的事件。只输出 attentionScore。",
    "请按系统规则评估以下单篇材料所代表的事件。只输出规定格式的 JSON。",
  );
  const call = () => {
    checkAnalysisRunning();
    return chatJson({
      model, purpose: "score_dims", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.dims,
      system: DIMS_SYSTEM, user: input, schema: DimsSchema, maxTokens: 4000, temperature: 0.2,
      timeoutMs: 180_000,
      // Same logical receipt on retry: failed output can be retried, an unknown paid outcome cannot.
      attemptTag: tagged(opts.attemptTag, "dims"),
    });
  };
  // One retry; a second failure reaches the job queue, never a legacy fallback.
  const res = await retryOnBadOutput(call);
  const d = res.data;
  return {
    model: res.model, threshold, gate: SELECTION.academicDims.gate,
    sum: DIMS_AXES.reduce((sum, axis) => sum + d[axis].score, 0), receiptId: res.receiptId, reused: res.reused,
    values: {
      sig: d.sig.score, nov: d.nov.score, cred: d.cred.score, reson: d.reson.score, act: d.act.score,
      why: { sig: d.sig.why, nov: d.nov.why, cred: d.cred.why, reson: d.reson.why, act: d.act.why },
      contentType: d.contentType, event: d.event,
    },
  };
}

/** One reasoning call for all five roles; retry uses the same logical receipt, never legacy fallback. */
export async function runRoleScores(a: AnalyzeInputArticle, opts: StepOpts = {}): Promise<NonNullable<AnalysisRun["roleScoring"]>> {
  if (SELECTION.industryRoles.engine === "jev") {
    checkAnalysisRunning();
    const at = a.publishedAt ?? a.discoveredAt;
    const body = a.bodyText && a.bodyText !== "None" ? [...a.bodyText].slice(0, 4000).join("") : "";
    const res = await systemOne({
      state: { "标题": a.title, "发布时间": at ? scoreInputTime(at) : null, "正文": body || a.excerpt },
      questions: JEV_ROLE_QUESTIONS, subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.roles,
      attemptTag: tagged(opts.roleAttemptTag ?? opts.attemptTag, "roles"),
    });
    const values = jevRoleValues(res.answers);
    return { model: res.model, receiptId: res.receiptId, reused: res.reused, values, ...calculateRoleScores(values) };
  }
  const model = await modelFor("scoreRoles");
  const input = buildScoreInput(a).replace(
    "请按系统规则评估以下单篇材料所代表的事件。只输出 attentionScore。",
    "请按系统规则评估以下单篇材料所代表的事件。只输出规定格式的 JSON。",
  );
  const call = () => {
    checkAnalysisRunning();
    return chatJson({
      model, purpose: "score_roles", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.roles,
      system: ROLES_SYSTEM, user: input, schema: RolesSchema, maxTokens: 4000, temperature: 0.2,
      timeoutMs: 180_000,
      attemptTag: tagged(opts.roleAttemptTag ?? opts.attemptTag, "roles"),
    });
  };
  const res = await retryOnBadOutput(call);
  return { model: res.model, receiptId: res.receiptId, reused: res.reused, values: res.data, ...calculateRoleScores(res.data) };
}

async function runStructure(a: AnalyzeInputArticle, opts: StepOpts): Promise<NonNullable<AnalysisRun["structure"]>> {
  const model = await modelFor("structure");
  checkAnalysisRunning();
  const res = await chatJson({
    model,
    purpose: "structure_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.structure,
    system: STRUCTURE_SYSTEM,
    user: buildMaterial(a),
    schema: StructureSchema,
    temperature: 0.2,
    maxTokens: 800,
    attemptTag: tagged(opts.structureAttemptTag ?? opts.attemptTag, "structure"),
  });
  const subjects = [...new Set(res.data.subjects.map((s) => s.trim().toLowerCase()).filter((s) => s in ENTITIES))];
  const promotion = res.data.promotion;
  // A promotion is filed under the industry's institutions and market; anything else stays on its source's side.
  const category = promotion ? "industry" : categoryForSource(res.data.category, a.source.track);
  const roles = trackOfCategory(category) === "industry" && !promotion
    ? [...new Set(res.data.roles.map((r) => r.trim().toLowerCase()).filter((r) => (ROLE_KEYS as readonly string[]).includes(r)))].slice(0, 3)
    : [];
  const roleImpact = roles.length || (industryRoleScoringOn() && trackOfCategory(category) === "industry" && !promotion);
  const impact = roleImpact && res.data.impact !== null && (IMPACT_KEYS as readonly string[]).includes(res.data.impact) ? res.data.impact : null;
  return {
    model: res.model, category, tags: normalizeTags(res.data.tags), subjects, fact: promotion ? null : res.data.fact, promotion, roles, impact,
    receiptId: res.receiptId, reused: res.reused,
  };
}

/** The content understanding; null when the model's content filter declines the material. */
async function runUnderstand(a: AnalyzeInputArticle, opts: StepOpts): Promise<AnalysisRun["writing"]> {
  const model = await modelFor("understand");
  const text = understandUser(a);
  const call = (image: ContentPart | null) => {
    checkAnalysisRunning();
    return chatJson({
      model, purpose: "understand_article", subject: subjectOf(a), promptVersion: PROMPT_VERSIONS.understand, system: UNDERSTAND_SYSTEM,
      user: image ? [{ type: "text", text }, image] : text, schema: UnderstandSchema, temperature: 0.2, maxTokens: 16_384,
      timeoutMs: 180_000, attemptTag: tagged(opts.attemptTag, "understand"),
    });
  };
  // A model that is known not to read images gets the text only.
  const image = MODELS[model]?.vision === false ? null : await firstImagePart(a);
  let res: Awaited<ReturnType<typeof call>>;
  try {
    res = await call(image);
  } catch (error) {
    if (isContentFilter(error)) return null;
    // The model refused the image (download, format): the text is written without it.
    if (!image || !(error instanceof ProviderRejectedError) || error.retryable) throw error;
    try {
      res = await call(null);
    } catch (retryError) {
      if (isContentFilter(retryError)) return null;
      throw retryError;
    }
  }
  const d = res.data;
  const copy = finalizeCopy(translateInputOf(a), { titleZh: d.titleZh, summaryZh: d.summaryZh });
  return {
    kind: "understand", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: d.editorialJudgment.trim() || null,
    tags: normalizeTags(d.tags, { fallbackCategory: CATEGORY_BY_ITEM_TYPE[d.itemType] }), itemType: d.itemType, authorRole: d.authorRole,
    identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused,
  };
}

/** The title/summary prompts (articles, long and short posts). */
async function runSummarize(a: AnalyzeInputArticle, opts: StepOpts): Promise<NonNullable<AnalysisRun["writing"]>> {
  const t = translateInputOf(a);
  const isX = t.sourceKind === "x_search";
  const short = isShortTweetInput(t);
  const main = collapseWhitespace(t.mainText || t.title);
  const plain = { reasonZh: null, tags: null, receiptIds: [] as number[], reused: true };
  // A short post already in Chinese is its own copy, and too little text is not written up from a title.
  if (short && !needsShortTweetTranslation(main)) return { kind: "verbatim", model: null, titleZh: main, summaryZh: main, ...plain };
  if (!short && t.text.trim().length < 20) return { kind: "none", model: null, titleZh: looksZh(t.title) ? t.title : "", summaryZh: "", ...plain };
  const model = await modelFor("summarize");
  checkAnalysisRunning();
  const res = await chatJson({
    model,
    purpose: "summarize_article",
    subject: subjectOf(a),
    promptVersion: PROMPT_VERSIONS.summarize,
    system: "",
    user: short ? buildShortTweetPrompt(t) : isX ? buildLongTweetPrompt(t) : buildArticlePrompt(t),
    schema: SummarizeSchema,
    json: false,
    parse: parseTranslateOutput,
    temperature: 0.2,
    maxTokens: 2048,
    attemptTag: tagged(opts.attemptTag, "summarize"),
  });
  const p = res.data;
  const draft = short
    ? { titleZh: p.titleZh || (looksZh(main) ? main : ""), summaryZh: p.bodyZh || p.summaryZh }
    : isX
      ? { titleZh: p.titleZh, summaryZh: p.summaryZh || p.bodyZh }
      : { titleZh: p.titleZh || (looksZh(t.title) ? t.title : ""), summaryZh: p.summaryZh };
  const copy = finalizeCopy(t, draft);
  return { kind: "summarize", model: res.model, titleZh: copy.titleZh, summaryZh: copy.summaryZh, reasonZh: null, tags: null, identityGuard: copy.identityGuard, receiptIds: [res.receiptId], reused: res.reused };
}

/**
 * Runs the steps on the material as it is (or reuses their receipts) without writing business results.
 * `stages: "selection"` stops after the scores (SelectBench).
 */
export async function runAnalysis(a: AnalyzeInputArticle, opts: StepOpts & { stages?: "selection" | "all" } = {}): Promise<AnalysisRun> {
  checkAnalysisRunning();
  const prefilter = await runSelectionPrefilter(a, opts);
  // UNKNOWN is let through (its material is as complete as it will get); BLOCK stops here.
  if (prefilter.label === "BLOCK") return { prefilter, scores: null, writing: null, structure: null };
  // Only a title to go on: not scored and not written up, so it is not published until its material arrives.
  if (thinMaterial(a) && opts.stages !== "selection") {
    const plain = { reasonZh: null, tags: null, receiptIds: [] as number[], reused: true };
    return { prefilter, scores: null, writing: { kind: "none", model: null, titleZh: looksZh(a.title) ? a.title : "", summaryZh: "", ...plain }, structure: null };
  }
  if (opts.stages === "selection") {
    const scores = await runSelectionScores(a, opts);
    return { prefilter, scores, writing: null, structure: null };
  }
  const notice = opts.contentRole === "notice";
  // A guideline or a research rule may come from any issuer, whichever side its source is filed under.
  if (notice) a = { ...a, source: { ...a.source, track: "mixed" } };
  // The structure step needs nothing from the scores: it runs beside them. The writing waits for both:
  // the category sets the threshold's track, and a promotion is written the cheap way.
  const structure = runStructure(a, opts).then((value) => ({ value }), (error: unknown) => ({ error }));
  if (notice) {
    // Most notices are approvals, services and events the site does not publish: no paid scoring for them.
    const s = await structure;
    if ("error" in s) throw s.error;
    if (!inResearchScope("notice", s.value.category)) return { prefilter, scores: null, writing: null, structure: s.value };
  }
  try {
    const scored = await runSelectionScores(a, opts);
    const s = await structure;
    if ("error" in s) throw s.error;
    const track = thresholdTrack(s.value.category, a.source.track);
    const threshold = scored ? tierThreshold(a.source.tier, track) : null;
    const scores = scored && threshold !== null ? { ...scored, threshold } : scored;
    const sum = scores && !scores.refused && scores.values.length === SCORE_CALLS ? scores.values.reduce((total, v) => total + v, 0) : null;
    const dimsThreshold = SELECTION.academicDims.thresholds[a.source.tier];
    const dims = SELECTION.academicDims.enabled && track === "academic" && !s.value.promotion
      && sum !== null && sum >= SELECTION.academicDims.gate * SCORE_CALLS && dimsThreshold !== undefined
      ? await runDims(a, dimsThreshold, opts) : undefined;
    // Keep the legacy mean's half-point boundary; dimensions use their final, rounded display score.
    const finalScore = dims ? dimsDisplayScore(dims.sum) : sum === null ? null : sum / SCORE_CALLS;
    const roleScoring = industryRoleScoringOn() && track === "industry" && !s.value.promotion && sum !== null
      ? await runRoleScores(a, opts) : undefined;
    const near = !s.value.promotion && (roleScoring
      ? roleScoring.selectedRoles.length > 0 || (finalScore !== null && finalScore > UNDERSTAND_FLOOR)
      : finalScore !== null && (finalScore >= (dims?.threshold ?? scores!.threshold) || finalScore > UNDERSTAND_FLOOR));
    const writing = (near ? await runUnderstand(a, opts) : null) ?? (await runSummarize(a, opts));
    return { prefilter, scores, writing, structure: s.value, ...(dims ? { dims } : {}), ...(roleScoring ? { roleScoring } : {}) };
  } finally {
    // A score/writing error or deploy must not let the job finish while a paid structure request
    // still owns a response. It settles and stores its receipt before shutdown can close the DB.
    await structure;
  }
}

/** One judgement from the steps: the selection rule, the reader-facing copy and the structure. */
export function normalizeAnalysis(run: AnalysisRun) {
  const label = run.prefilter.label;
  const titleZh = collapseWhitespace(run.writing?.titleZh ?? "");
  const summaryZh = (run.writing?.summaryZh ?? "").trim();
  // Past the prefilter (PASS or UNKNOWN) an item is relevant, but without a usable Chinese title and
  // summary it cannot be published: it waits.
  const relevance = label === "BLOCK" ? "block" : run.writing && (!titleZh || !summaryZh) ? "unknown" : "pass";
  // Selected when the two scores add up to twice the tier threshold; the mean, floored,
  // is the score shown (it never decides a half point on its own).
  const values = run.scores && !run.scores.refused ? run.scores.values : null;
  const sum = values?.length === SCORE_CALLS ? values.reduce((total, v) => total + v, 0) : null;
  const score = run.dims ? dimsDisplayScore(run.dims.sum) : sum === null ? null : Math.floor(sum / SCORE_CALLS);
  const threshold = run.dims?.threshold ?? run.scores?.threshold ?? null;
  const promotion = run.structure?.promotion ?? false;
  const selected = relevance === "pass" && !promotion && (run.roleScoring ? run.roleScoring.selectedRoles.length > 0
    : score !== null && threshold !== null && (run.dims ? score >= threshold : sum !== null && sum >= threshold * SCORE_CALLS));
  const roles = run.roleScoring?.browseRoles ?? run.structure?.roles ?? [];
  const subjects = run.structure?.subjects ?? [];
  const tags = [...(run.writing?.tags ?? run.structure?.tags ?? [])];
  for (const s of subjects) {
    const display = ENTITIES[s]?.displayTag;
    if (display && !tags.includes(display)) tags.push(display);
  }
  return {
    relevance,
    selected,
    score,
    scores: values,
    scoreModel: run.scores?.model ?? null,
    scoreRefused: run.scores?.refused ?? false,
    threshold,
    scoringPath: run.roleScoring ? "roles" as const : run.dims ? "dims" as const : "legacy" as const,
    ...(run.roleScoring ? { roleScoring: { values: run.roleScoring.values, roleScores: run.roleScoring.roleScores, selectedRoles: run.roleScoring.selectedRoles } } : {}),
    dims: run.dims?.values ?? null,
    dimsSum: run.dims?.sum ?? null,
    dimsModel: run.dims?.model ?? null,
    gate: run.dims?.gate ?? null,
    category: run.structure?.category ?? null,
    tags,
    subjects,
    roles,
    impact: roles.length ? run.structure?.impact ?? null : null,
    titleZh,
    summaryZh,
    reasonZh: promotion ? null : run.writing?.reasonZh ?? null,
    fact: run.structure?.fact ?? null,
    promotion,
  };
}

export interface AnalyzeResult {
  analysisId: number | null;
  stale: boolean;
  /** The article page is to be fetched first; nothing was committed. */
  needsBody?: boolean;
  output: ReturnType<typeof normalizeAnalysis> | null;
  receiptIds: number[];
  reused: boolean;
}

/**
 * Analyses the current revision and commits the judgement. A result computed for an older revision
 * is kept for traceability but never overwrites a newer input (stale = true).
 */
export async function analyzeArticle(articleId: string, opts: StepOpts = {}): Promise<AnalyzeResult | null> {
  const input = await loadAnalyzeInput(articleId);
  if (!input) return null;
  // Its page first; extraction queues the analysis again (normally the queue already routed it there).
  if (waitsForPage(input)) return { analysisId: null, stale: false, needsBody: true, output: null, receiptIds: [], reused: true };
  const [source] = await sql<{ content_role: ContentRole }[]>`SELECT s.content_role FROM articles a JOIN sources s ON s.id = a.source_id WHERE a.id = ${articleId}`;
  const run = await runAnalysis(input, { ...opts, contentRole: source?.content_role });
  const out = normalizeAnalysis(run);
  const receiptIds = [
    run.prefilter.receiptId, ...(run.scores?.receiptIds ?? []), ...(run.dims ? [run.dims.receiptId] : []),
    ...(run.roleScoring ? [run.roleScoring.receiptId] : []),
    ...(run.writing?.receiptIds ?? []), ...(run.structure ? [run.structure.receiptId] : []),
  ].filter((id): id is number => id !== null);
  const w = run.writing;
  const detail = {
    prefilter: { label: run.prefilter.label, reason: run.prefilter.reason },
    scores: out.scores, scoreModel: out.scoreModel, threshold: out.threshold, ...(out.scoreRefused ? { scoreRefused: true } : {}),
    scoringPath: out.scoringPath,
    ...(out.roleScoring ? { roleScoring: { ...out.roleScoring, model: run.roleScoring!.model, promptVersion: PROMPT_VERSIONS.roles } } : {}),
    ...(out.dims ? { dims: out.dims, dimsSum: out.dimsSum, dimsModel: out.dimsModel, gate: out.gate } : {}),
    ...(w ? { writer: w.kind, writerModel: w.model, itemType: w.itemType ?? null, authorRole: w.authorRole ?? null } : {}),
    ...(w?.identityGuard?.outcome === "fallback" ? { identityGuard: w.identityGuard } : {}),
    fact: out.fact,
    ...(trackOfCategory(out.category) === "industry" ? { roles: out.roles, ...(out.roles.length ? { impact: out.impact } : {}) } : {}),
    ...(out.promotion ? { promotion: true } : {}),
    // A notice left out after the structure step, and why it has no score.
    ...(run.structure && !w ? { outOfScope: true } : {}),
  };
  const committed = await sql.begin(async (tx) => {
    const [current] = await tx<{ revision: number }[]>`SELECT revision FROM articles WHERE id = ${articleId} FOR UPDATE`;
    const stale = !current || current.revision !== input.revision;
    const [row] = await tx<{ id: number }[]>`
      INSERT INTO analyses (article_id, input_revision, origin, model, prompt_version, receipt_ids, relevance, category, tags,
        subjects, title_zh, summary_zh, reason_zh, score, selected, output)
      VALUES (${articleId}, ${input.revision}, 'model', ${w?.model ?? run.prefilter.model}, ${ANALYZE_PROMPT_VERSION}, ${receiptIds},
        ${out.relevance}, ${out.category}, ${out.tags}, ${out.subjects}, ${out.titleZh}, ${out.summaryZh}, ${out.reasonZh},
        ${out.score}, ${out.selected}, ${tx.json(detail as never)})
      RETURNING id`;
    for (const id of receiptIds) await completeReceipt(tx, id);
    if (!stale) {
      await tx`UPDATE articles SET processing_state = ${out.relevance === "block" ? "blocked" : "analyzed"}, processing_error = NULL WHERE id = ${articleId}`;
    }
    return { analysisId: row!.id, stale };
  });
  const reused = run.prefilter.reused && (run.scores?.reused ?? true) && (run.dims?.reused ?? true) && (run.roleScoring?.reused ?? true) && (w?.reused ?? true) && (run.structure?.reused ?? true);
  return { analysisId: committed.analysisId, stale: committed.stale, output: out, receiptIds, reused };
}
