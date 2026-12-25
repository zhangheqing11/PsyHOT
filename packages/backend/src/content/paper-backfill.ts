// From coverage to the papers it is about. Reports of coverage sources (WeChat accounts, media, blogs) are
// read for the papers they cite; a paper a report is about is imported by its DOI (paper-import.ts) and
// then shows the report under it. Bounded, and never recursive: a paper's own references are not followed.
import { credential } from "../config.ts";
import { sql } from "../db.ts";
import { describeError } from "../lib/error-text.ts";
import { syncPaperCoverage } from "../events/group.ts";
import { COVERAGE_SHOWN, PAPER_COVERAGE } from "../publication/paper-links.ts";
import { exportedPoolCondition } from "../publication/items.ts";
import { everyInfraMpMetrics } from "../providers/everyinfra.ts";
import { BudgetExceededError, completeReceipt, ProviderRejectedError, ReceiptBusyError } from "../providers/receipts.ts";
import { importPaper, importPaperByDoi, type PaperImportResult } from "./paper-import.ts";
import { resolvePaperReference } from "./paper-metadata.ts";
import { extractPaperReferences, type PaperReference } from "./paper-references.ts";

const RETRY_HOURS = [6, 24, 72, 168, 336];

/** A report (articles a) that may bring in a paper, whether or not it has a publication of its own yet. */
const SEED_FROM = sql`JOIN sources s ON s.id = a.source_id
  LEFT JOIN editorial_overrides eo ON eo.article_id = a.id LEFT JOIN publications rp ON rp.article_id = a.id`;
/** A stopped source brings nothing new, but what it brought is still read. */
const SEED = COVERAGE_SHOWN;

export async function discoverPaperReferences(limit = 100): Promise<number> {
  const rows = await sql<{ id: string; revision: number; body_text: string; body_html: string | null }[]>`
    SELECT a.id, a.revision, a.body_text, a.body_html FROM articles a ${SEED_FROM}
    LEFT JOIN paper_reference_scans scan ON scan.report_id = a.id
    WHERE ${SEED} AND coalesce(a.body_text, '') <> '' AND a.discovered_at >= now() - interval '30 days'
      AND (scan.report_id IS NULL OR scan.input_revision <> a.revision)
    ORDER BY a.discovered_at DESC, a.id LIMIT ${Math.min(200, Math.max(1, limit))}`;
  let scanned = 0;
  for (const row of rows) {
    const refs = extractPaperReferences(row.body_text, row.body_html);
    scanned += await sql.begin(async (tx) => {
      const [current] = await tx`SELECT revision FROM articles WHERE id = ${row.id} FOR UPDATE`;
      if (current?.revision !== row.revision) return 0;
      await tx`DELETE FROM paper_references WHERE report_id = ${row.id} AND NOT (reference_key = ANY(${refs.map((r) => r.key)}::text[]))`;
      for (const ref of refs) await tx`
        INSERT INTO paper_references (report_id, reference_key, input_revision, doi, title, pii, is_primary)
        VALUES (${row.id}, ${ref.key}, ${row.revision}, ${ref.doi}, ${ref.title}, ${ref.pii}, ${ref.primary})
        ON CONFLICT (report_id, reference_key) DO UPDATE SET title = EXCLUDED.title, is_primary = EXCLUDED.is_primary,
          input_revision = EXCLUDED.input_revision, updated_at = now()`;
      await tx`INSERT INTO paper_reference_scans (report_id, input_revision) VALUES (${row.id}, ${row.revision})
        ON CONFLICT (report_id) DO UPDATE SET input_revision = EXCLUDED.input_revision, scanned_at = now()`;
      return 1;
    });
  }
  return scanned;
}

const DUE = sql`r.is_primary AND r.status <> 'resolved' AND r.next_try_at <= now() AND r.attempts < ${RETRY_HOURS.length} AND r.input_revision = a.revision`;

/** The paper was found the day its report was: a rescan of older reports must not put all their papers on today. */
async function importReferenced(ref: PaperReference, discoveredAt: Date): Promise<PaperImportResult & { doi?: string }> {
  if (ref.doi) return importPaperByDoi(ref.doi, { via: "coverage", title: ref.title ?? undefined, discoveredAt });
  const work = await resolvePaperReference(ref);
  return work ? { ...await importPaper(work, { via: "coverage", discoveredAt }), doi: work.doi } : { articleId: null, status: "not_found" };
}

/** Claimed once before network I/O. An interrupted claim becomes due again without losing its citation. */
export async function resolveStoredPaperReference(id: number): Promise<boolean> {
  const [r] = await sql<(PaperReference & { attempts: number; input_revision: number; reported_at: Date })[]>`
    UPDATE paper_references r SET attempts = r.attempts + 1, next_try_at = now() + interval '15 minutes', updated_at = now()
    WHERE r.id = ${id} AND EXISTS (SELECT 1 FROM articles a ${SEED_FROM} WHERE a.id = r.report_id AND ${SEED} AND ${DUE})
    RETURNING r.reference_key AS key, r.doi, r.title, r.pii, r.is_primary AS primary, r.attempts, r.input_revision,
      (SELECT discovered_at FROM articles WHERE id = r.report_id) AS reported_at`;
  if (!r) return false;
  const retry = (hours: number) => sql`now() + make_interval(hours => ${hours})`;
  try {
    const paper = await importReferenced(r, r.reported_at);
    if (paper.articleId) {
      const done = await sql`UPDATE paper_references SET paper_id = ${paper.articleId}, doi = coalesce(doi, ${paper.doi ?? null}), status = 'resolved', last_error = NULL, updated_at = now()
        WHERE id = ${id} AND input_revision = ${r.input_revision} RETURNING id`;
      return done.length > 0;
    }
    // A paused journal is looked at again daily and uses up no attempt.
    if (paper.status === "paused") await sql`UPDATE paper_references SET status = 'paused', attempts = attempts - 1, last_error = '期刊信源已暂停',
      next_try_at = ${retry(24)}, updated_at = now() WHERE id = ${id}`;
    else await sql`UPDATE paper_references SET status = 'not_found', last_error = '未找到唯一可信的论文元数据',
      next_try_at = ${retry(RETRY_HOURS[r.attempts - 1]!)}, updated_at = now() WHERE id = ${id}`;
  } catch (error) {
    await sql`UPDATE paper_references SET status = 'failed', last_error = ${describeError(error, 500)},
      next_try_at = ${retry(RETRY_HOURS[r.attempts - 1]!)}, updated_at = now() WHERE id = ${id}`;
  }
  return false;
}

export async function backfillReferencedPapers(): Promise<{ scanned: number; tried: number; resolved: number }> {
  if (process.env.COLLECT_ENABLED === "false" || process.env.PAPER_BACKFILL_ENABLED === "false") return { scanned: 0, tried: 0, resolved: 0 };
  const scanned = await discoverPaperReferences();
  const refs = await sql<{ id: number }[]>`
    SELECT r.id FROM paper_references r JOIN articles a ON a.id = r.report_id ${SEED_FROM}
    WHERE ${SEED} AND ${DUE} ORDER BY r.next_try_at, r.id LIMIT 10`;
  let resolved = 0;
  for (const r of refs) if (await resolveStoredPaperReference(r.id)) resolved++;
  await syncPaperCoverage();
  return { scanned, tried: refs.length, resolved };
}

/** Counts have mostly settled two days after publication; a report older than a week is not paid for any more. */
const METRICS_AFTER = "48 hours", METRICS_UNTIL = "7 days";

/**
 * The reads and likes of WeChat reports, which order them under their paper: bought only where there is an
 * order to decide (two or more WeChat reports on one public paper), once per report (EveryInfra, paid).
 */
export async function fetchCoverageMetrics(): Promise<{ asked: number; counted: number }> {
  const result = { asked: 0, counted: 0 };
  if (process.env.COLLECT_ENABLED === "false" || process.env.PAPER_BACKFILL_ENABLED === "false" || !credential("collectors", "EVERYINFRA_API_KEY")) return result;
  const due = await sql<{ id: string; url: string }[]>`
    WITH wechat AS (
      SELECT c.paper_id, c.report_id, count(*) OVER (PARTITION BY c.paper_id) AS reports
      FROM ${PAPER_COVERAGE} c JOIN articles a ON a.id = c.report_id JOIN sources s ON s.id = a.source_id AND s.kind = 'mp_account'
      JOIN publications p ON p.article_id = c.paper_id WHERE ${exportedPoolCondition(new Date())}
    )
    SELECT DISTINCT a.id, a.url, a.published_at FROM wechat w JOIN articles a ON a.id = w.report_id JOIN paper_reference_scans scan ON scan.report_id = a.id
    WHERE w.reports >= 2 AND scan.metrics_asked_at IS NULL AND a.url LIKE 'https://mp.weixin.qq.com/%'
      AND a.published_at BETWEEN now() - ${METRICS_UNTIL}::interval AND now() - ${METRICS_AFTER}::interval
    ORDER BY a.published_at, a.id LIMIT 20`;
  for (const report of due) {
    try {
      const { counts, receiptId } = await everyInfraMpMetrics(report.url, { subject: report.id });
      await sql.begin(async (tx) => {
        await tx`UPDATE articles SET raw = coalesce(raw, '{}'::jsonb) || ${tx.json(counts)} WHERE id = ${report.id}`;
        await tx`UPDATE paper_reference_scans SET metrics_asked_at = now() WHERE report_id = ${report.id}`;
        await completeReceipt(tx, receiptId);
      });
      result.asked++;
      if (Object.keys(counts).length) result.counted++;
    } catch (error) {
      // Not sent, or refused for now: the next run may ask. Any other answer, a lost one included, was the one try.
      if (error instanceof ProviderRejectedError && (error.status ?? 0) >= 500) continue; // this page; the others may answer
      if (error instanceof BudgetExceededError || error instanceof ReceiptBusyError || (error instanceof ProviderRejectedError && (error.retryable || error.status === 401 || error.status === 402))) break;
      await sql`UPDATE paper_reference_scans SET metrics_asked_at = now() WHERE report_id = ${report.id}`;
      result.asked++;
      console.warn(`[paper] counts of ${report.id} not read: ${describeError(error, 200)}`);
    }
  }
  return result;
}
