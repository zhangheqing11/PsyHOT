// Cron-style schedules (Asia/Shanghai). Each run is recorded in job_runs; missed slots run once.
import type { PgBoss } from "pg-boss";
import { FEATURES } from "@aihot/industry/features";
import { credential } from "@aihot/backend/config";
import { ensureQueue, recordRun } from "@aihot/backend/jobs/queue";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";
import { enrichThinAbstracts } from "@aihot/backend/content/abstracts";
import { backfillReferencedPapers, fetchCoverageMetrics } from "@aihot/backend/content/paper-backfill";
import { lookupCitations } from "@aihot/backend/content/citations";
import { translatePending } from "@aihot/backend/editorial/translate";
import { translateAbstracts } from "@aihot/backend/editorial/abstract-translate";
import { adaptIntervals, scheduleDueSources } from "@aihot/backend/sources/collect";
import { syncPsyBrain } from "@aihot/backend/sources/psybrain";
import { syncPsyBrainConferences } from "@aihot/backend/sources/conferences";
import { syncConferenceNotices } from "@aihot/backend/sources/conference-notices";
import { scheduleMpReconcile } from "@aihot/backend/sources/mp";
import { refreshSourceIcons } from "@aihot/backend/sources/icons";
import { computeHotRanking, snapshotHeat } from "@aihot/backend/events/hot";
import { pickIndustryHot } from "@aihot/backend/events/industry-hot";
import { refreshStoryStatuses } from "@aihot/backend/events/digest";
import { linkRelatedStories } from "@aihot/backend/events/group";
import { lookupStoryCoverage } from "@aihot/backend/events/web-lookup";
import { lookupStoryX } from "@aihot/backend/events/x-lookup";
import { catchUpReports, composeDaily, composeMonthly, composeWeekly } from "@aihot/backend/reports/compose";
import { addDays, beijingDate, isoWeekLabel } from "@aihot/contracts/time";
import { runLeaderboardRound } from "@aihot/backend/leaderboard/method/run";
import { refreshLeaderboard } from "@aihot/backend/leaderboard/fetch/refresh";
import { monitorTick } from "@aihot/backend/monitor/scan";
import { dailyRetention } from "@aihot/backend/operations/retention";
import { submitIndexNow } from "@aihot/backend/operations/indexnow";
import { checkAlerts, sendDigest } from "@aihot/backend/operations/alerts";
import { autoReleaseUnknownReceipts } from "@aihot/backend/admin/runs";
import { forwardPendingFeedback } from "@aihot/backend/operations/feedback";
import { backupConfigured, runBackup } from "@aihot/backend/operations/backup";
import { sourceHealthWeekly } from "@aihot/backend/operations/reports";
import { markStalePendingReceipts } from "@aihot/backend/providers/receipts";
import { markStaleDeliveries } from "@aihot/backend/notify/deliver";
import { sendDailyEmails } from "@aihot/backend/notify/subscriptions";
import { weeklyReviewBatch } from "@aihot/backend/admin/labels";

interface Scheduled {
  name: string;
  cron: string;
  run: () => Promise<unknown>;
  missed?: "skip" | "once";
}

const collecting = process.env.COLLECT_ENABLED !== "false";

export const SCHEDULES: Scheduled[] = [
  { name: "content.sweep", cron: "*/5 * * * *", run: sweepUnprocessed },
  // Full-text translations of newly selected items (model calls; off with MODEL_CALLS_ENABLED=false).
  { name: "content.translate", cron: "*/5 * * * *", run: () => translatePending() },
  // Abstract translations for recent journal and preprint items. This reads only article.excerpt; page
  // loads never call a model. The configurable day window bounds model work; full-text translations
  // continue through content.translate unchanged.
  { name: "content.abstract-translations", cron: "*/5 * * * *", run: () => translateAbstracts() },
  { name: "hot.rank", cron: "*/5 * * * *", run: async () => {
    const ranking = await computeHotRanking();
    await pickIndustryHot();
    return ranking;
  } },
  { name: "hot.snapshot", cron: "2 * * * *", run: () => snapshotHeat() },
  { name: "stories.status", cron: "7 * * * *", run: refreshStoryStatuses },
  { name: "stories.links", cron: "12 * * * *", run: linkRelatedStories },
  { name: "reports.daily", cron: "0 8 * * *", missed: "once", run: () => composeDaily(beijingDate(Date.now())) },
  // The period reports call the model: before 9:00, while the provider still charges the off-peak price.
  { name: "reports.weekly", cron: "30 8 * * 1", missed: "once", run: () => composeWeekly(isoWeekLabel(addDays(beijingDate(Date.now()), -7))) },
  {
    name: "reports.monthly",
    cron: "40 8 1 * *",
    missed: "once",
    run: () => {
      const [y, m] = beijingDate(Date.now()).split("-").map(Number) as [number, number];
      return composeMonthly(m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`);
    },
  },
  { name: "reports.catch-up", cron: "15 * * * *", run: () => catchUpReports() },
  // Today's daily report to confirmed subscribers, once it exists (off unless EMAIL_ENABLED).
  { name: "email.daily", cron: "*/10 * * * *", run: () => sendDailyEmails() },
  { name: "ops.retention", cron: "30 3 * * *", missed: "once", run: () => dailyRetention() },
  { name: "sources.icons", cron: "40 4 * * *", missed: "once", run: () => refreshSourceIcons() },
  // IndexNow for new indexable pages (off unless INDEXNOW_SUBMIT_ENABLED).
  { name: "seo.indexnow", cron: "50 5 * * *", missed: "once", run: () => submitIndexNow() },
  // Work a stopped process left half way becomes visible, and unknown paid requests get their one
  // automatic release, before the alerts look.
  {
    name: "ops.recover",
    cron: "*/10 * * * *",
    run: async () => ({ receipts: await markStalePendingReceipts(), released: await autoReleaseUnknownReceipts(), deliveries: await markStaleDeliveries() }),
  },
  { name: "ops.alerts", cron: "*/10 * * * *", run: () => checkAlerts() },
  // One message with the follow-ups that do not touch readers (nothing when there are none).
  { name: "ops.digest", cron: "0 9 * * *", missed: "once", run: () => sendDigest() },
  // Feedback that did not reach the internal Feishu chat when it was sent (off with FEISHU_INTERNAL_ENABLED).
  { name: "feedback.forward", cron: "*/10 * * * *", run: () => forwardPendingFeedback() },
  ...(backupConfigured() ? [{ name: "ops.backup", cron: "10 4 * * *", missed: "once" as const, run: () => runBackup() }] : []),
  { name: "reports.source-health", cron: "0 9 * * 1", missed: "once", run: () => sourceHealthWeekly() },
  // A review batch for the labelling queue (promotions, prefilter blocks, scores near the threshold); no model calls.
  { name: "labels.review", cron: "0 7 * * 1", missed: "once", run: () => weeklyReviewBatch() },
  // Four upstream checks a day; a new run is published only when the evidence changed. With collection
  // off only the computation runs, over the snapshots already stored.
  ...(FEATURES.leaderboard
    ? [{ name: "leaderboard.round", cron: "5 2,8,14,20 * * *", missed: "once" as const, run: () => (collecting ? refreshLeaderboard() : runLeaderboardRound()) }]
    : []),
  ...(collecting
    ? [
        { name: "sources.schedule", cron: "* * * * *", run: () => scheduleDueSources() },
        { name: "sources.adapt-intervals", cron: "20 4 * * *", run: adaptIntervals },
        // Fixed WeChat accounts (EveryInfra, paid per call), each once per its interval.
        { name: "sources.mp-reconcile", cron: "*/15 * * * *", run: () => scheduleMpReconcile() },
        // Abstracts for journal items that have only a title, from open scholarly metadata (free).
        { name: "content.abstracts", cron: "*/20 * * * *", run: () => enrichThinAbstracts() },
        // Papers that coverage is about, by DOI from open scholarly metadata (free).
        { name: "content.paper-backfill", cron: "3,13,23,33,43,53 * * * *", run: () => backfillReferencedPapers() },
        // Bibliographic records for citation export, from Crossref and the journals' own pages (free).
        { name: "content.citations", cron: "6,16,26,36,46,56 * * * *", run: () => lookupCitations() },
        // Reads of WeChat reports on the same paper (EveryInfra, paid per report, once each).
        { name: "content.paper-metrics", cron: "38 */3 * * *", run: () => fetchCoverageMetrics() },
        // PsyBrain's selected papers for the neuroscience topic (its public API, free).
        { name: "sources.psybrain", cron: "17 * * * *", run: () => syncPsyBrain() },
        // PsyBrain's conferences and summer schools for the academic calendar (its public API, free).
        { name: "calendar.psybrain", cron: "25 5,17 * * *", run: () => syncPsyBrainConferences() },
        // Meetings from the societies' own lists every day; Elsevier's list and one WeChat search on Mondays
        // (EveryInfra, paid per call: the search, and each notice that stands only on WeChat).
        { name: "calendar.notices", cron: "35 6 * * 0,2-6", run: () => syncConferenceNotices() },
        { name: "calendar.notices-weekly", cron: "35 6 * * 1", missed: "once" as const, run: () => syncConferenceNotices({ weekly: true }) },
        // Web coverage of hot stories (DeepSeek Search, paid per call; off with WEB_STORY_LOOKUP_ENABLED=false).
        { name: "hot.web-lookup", cron: "25 */6 * * *", run: () => lookupStoryCoverage() },
        // X discussion of hot stories (EveryInfra, paid per call, at most 3 searches per run; off with X_STORY_LOOKUP_ENABLED=false).
        { name: "hot.x-lookup", cron: "40 */6 * * *", run: () => lookupStoryX() },
      ]
    : []),
  // Codex reset monitor: checked every minute, scanned every 5 (every 3 while hot). It reads X through
  // SocialData, so without that key there is nothing to run.
  ...(collecting && FEATURES.codexResetMonitor && credential("collectors", "SOCIALDATA_API_KEY")
    ? [
        { name: "monitor.tick", cron: "* * * * *", run: () => monitorTick() },
        { name: "monitor.lookback", cron: "40 4 * * *", run: () => monitorTick({ lookbackHours: 48 }) },
      ]
    : []),
];

export async function registerSchedules(boss: PgBoss) {
  for (const s of SCHEDULES) {
    const queue = `cron.${s.name}`;
    await ensureQueue(queue, { policy: "singleton", retryLimit: 1, expireInSeconds: 3600 });
    await boss.schedule(queue, s.cron, {}, { tz: "Asia/Shanghai", missed: s.missed ?? "skip" });
    // Schedules fire at minute boundaries; a 15 s pickup keeps them on time with a third of the polling.
    await boss.work(queue, { pollingIntervalSeconds: 15, includeMetadata: true }, async ([job]) => {
      if (!job) return;
      return recordRun(s.name, s.run, job);
    });
  }
  // A schedule removed from the table (a module switched off) must not keep firing from an earlier run.
  const names = new Set(SCHEDULES.map((s) => `cron.${s.name}`));
  for (const existing of await boss.getSchedules()) {
    if (existing.name.startsWith("cron.") && !names.has(existing.name)) await boss.unschedule(existing.name);
  }
}
