// Finds meetings for the academic calendar and reads their notices (docs/calendar.md). The lists of the Chinese
// Psychological Society, the Chinese Neuroscience Society and Elsevier are free; a notice that stands only on WeChat is
// paid for once, and WeChat itself is searched once a week. The last two list a meeting's own page, which changes in
// place, so it is read again every week until the meeting has begun. No one reviews what is found: a notice is published when
// the model takes it for a sound academic meeting of the field and its dates are borne out by its own words.
import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import type { CalendarDeadline, CalendarEvent } from "@aihot/contracts/calendar";
import { addDays, beijingDate, isoWeekLabel, isValidDate } from "@aihot/contracts/time";
import { config } from "../config.ts";
import { sql } from "../db.ts";
import { readNotice } from "../editorial/conference.ts";
import { describeError } from "../lib/error-text.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { collapseWhitespace } from "../lib/text.ts";
import { normalizeUrl } from "../lib/url.ts";
import { sameEdition, updated } from "../publication/calendar.ts";
import { everyInfraCall, everyInfraMpArticle, everyInfraMpHistory } from "../providers/everyinfra.ts";
import { BudgetExceededError, completeReceipt, ProviderRejectedError, ReceiptBusyError } from "../providers/receipts.ts";

export type NoticeSource = "cps" | "camh" | "cns" | "elsevier" | "search";
interface Found { url: string; title: string; publisher: string; publishedOn: string; source: NoticeSource }

const LISTS = {
  cps: "https://www.cpsbeijing.org/cms/show.action?code=publish_4028807663014aa8016304ceba0f00b9&siteid=100000&channelid=0000000036",
  cns: "https://meetings.cns.org.cn/",
  elsevier: "https://www.elsevier.com/en-gb/events/conferences/all",
};
const CAMH_ACCOUNT = "gh_d1f7488e321b";
const POOL = "everyinfra:calendar";
/** A notice older than this when first seen is left alone: its meeting is over or a later round covers it. */
const FRESH_DAYS = 30;
/** Notices read in one run, and those the weekly search may add. */
const READS_PER_RUN = 8, SEARCH_ADDS = 4, MAX_ATTEMPTS = 4;

/** A society's title that announces a meeting, not a report on one or an errand around it. */
const ANNOUNCES = /(年会|会议|论坛|研讨|大会|工作坊|竞赛).*(通知|征文|征稿|公告|邀请)|(征文|征稿|通知).*(年会|会议|论坛|研讨|大会)/;
const ERRAND = /承办单位|资助|缴费|参会说明|接收公告|会费|评选|表彰|考核|注册系统/;
/** The sources whose addresses are a meeting's own page. */
const PAGES: NoticeSource[] = ["cns", "elsevier"];
/** What the search returns besides notices. */
const NOISE = /招聘|招生|招募|保研|冬令营|夏令营|培训|课程|汇总|合集|讲师|直播|督导|考研|圆满|召开|举行|回顾|顺利/;
const FIELD_EN = /psycholog|psychiat|\bmental|brain|neuro|cognit|behavio|emotion|social science/i;

const load = async (url: string) => {
  const response = await guardedFetch(url, { timeoutMs: 30_000 });
  if (response.status !== 200) throw new Error(`HTTP ${response.status} (${new URL(url).hostname})`);
  return cheerio.load(response.text());
};

/** A list without a single row, whatever it is about, is a page that has changed and not a quiet month. */
function rowsOf<T>(rows: T[], list: string): T[] {
  if (rows.length === 0) throw new Error(`${list}: nothing in the list`);
  return rows;
}

export function parseCps(html: string): Found[] {
  const $ = cheerio.load(html);
  return rowsOf($(".conlist11").toArray(), "cps").flatMap((row) => {
    const link = $(row).find("a[href]").first(), title = collapseWhitespace(link.attr("title") ?? link.text()), publishedOn = $(row).text().match(/20\d\d-\d\d-\d\d/)?.[0];
    const url = link.attr("href");
    return url?.startsWith("http") && publishedOn && ANNOUNCES.test(title) && !ERRAND.test(title) ? [{ url, title, publisher: "中国心理学会", publishedOn, source: "cps" as const }] : [];
  });
}

/** Its meeting system lists meetings by the day they begin and never says when an entry was added. */
export function parseCns(html: string, today: string): Found[] {
  const $ = cheerio.load(html);
  return rowsOf($("p > a[href]").toArray(), "cns").flatMap((a) => {
    const title = collapseWhitespace($(a).text()), when = $(a).closest(".row").text().match(/(20\d\d)年(\d\d)月(\d\d)日/);
    if (!when || `${when[1]}-${when[2]}-${when[3]}` <= today) return [];
    return [{ url: new URL($(a).attr("href")!, LISTS.cns).href, title, publisher: "中国神经科学学会", publishedOn: today, source: "cns" as const }];
  });
}

export function parseElsevier(html: string, today: string): Array<Found & { text: string }> {
  const $ = cheerio.load(html);
  return rowsOf($("a[href]").toArray().filter((a) => $(a).text().trim().startsWith("Visit website")), "elsevier").flatMap((a) => {
    let card = $(a).parent();
    while (card.length && card.find("p").length === 0) card = card.parent();
    const lines = card.find("p").toArray().flatMap((p) => $(p).text().split("\n")).map(collapseWhitespace).filter(Boolean);
    const title = lines[0];
    if (!title || lines.length < 2 || !FIELD_EN.test(title)) return [];
    return [{ url: new URL($(a).attr("href")!, LISTS.elsevier).href, title, publisher: "Elsevier", publishedOn: today, source: "elsevier" as const, text: lines.join("\n") }];
  });
}

/** "Abstract submission deadline – 22 January 2027" on the meeting's page. */
export function elsevierDeadlines(text: string, url: string): CalendarDeadline[] {
  const kinds: Array<[RegExp, CalendarDeadline["group"], string]> = [
    [/abstract submission deadline/i, "submission", "摘要投稿"], [/early[- ]bird(?: registration)? deadline/i, "attendance", "早鸟注册"], [/author registration deadline/i, "attendance", "报告人注册"],
  ];
  return kinds.flatMap(([name, group, label]) => {
    const m = new RegExp(`${name.source}\\s*[:–—-]?\\s*(\\d{1,2}) ([A-Z][a-z]+) (20\\d\\d)`, "i").exec(text);
    const day = m && new Date(`${m[1]} ${m[2]} ${m[3]} UTC`);
    if (!day || Number.isNaN(day.getTime())) return [];
    const date = day.toISOString().slice(0, 10);
    return isValidDate(date) ? [{ group, label, date, sourceUrl: url }] : [];
  });
}

/** One notice reposted by other accounts, with a label before it or after. */
const key = (title: string) => title.normalize("NFKC").replace(/^.{0,8}[|丨】]/, "").replace(/关于(召开|举办)|的?通知|[^\p{L}\p{N}]/gu, "");

async function store(found: Found[], weekly: boolean): Promise<number> {
  const oldest = addDays(beijingDate(Date.now()), -FRESH_DAYS);
  let added = 0;
  for (const f of found) {
    // An article has one address however it was shared; the societies' pages keep theirs as it is linked.
    const url = f.url.includes("mp.weixin.qq.com") ? normalizeUrl(f.url) : f.url;
    if (!url || f.publishedOn < oldest) continue;
    const rows = await sql`INSERT INTO conference_notices (url, title, source, publisher, published_on) VALUES (${url}, ${f.title.slice(0, 300)}, ${f.source}, ${f.publisher}, ${f.publishedOn})
      ON CONFLICT (url) DO NOTHING RETURNING id`;
    added += rows.length;
    if (weekly && rows.length === 0 && PAGES.includes(f.source)) await sql`UPDATE conference_notices SET recheck = true, attempts = 0, next_try_at = now() WHERE url = ${url} AND status IN ('published', 'skipped', 'failed')`;
  }
  return added;
}

async function searchWechat(today: string): Promise<Found[]> {
  // The year the next meetings are in; the one query that found the most in the trial of 2026-12-25.
  const year = Number(today.slice(0, 4)) + (today.slice(5) >= "10-15" ? 1 : 0);
  const { results, receiptId } = await everyInfraCall<Array<Record<string, unknown>>>({
    platform: "wechat_oa", action: "article_search", params: { keyword: `心理学 学术会议 第一轮通知 ${year}年`, category: "LATEST", date_range: "last_6_months" },
    subject: "conference-search", purpose: "conference_search", window: isoWeekLabel(today), pool: POOL, timeoutMs: 120_000,
  });
  const known = (await sql<{ title: string }[]>`SELECT title FROM conference_notices WHERE published_on > ${addDays(today, -200)}`).map((r) => key(r.title)).filter((k) => k.length >= 8);
  const picked: Found[] = [];
  const rows = (Array.isArray(results) ? results : []).flatMap((r) => {
    const at = Date.parse(String(r.posted_at)), title = collapseWhitespace(String(r.title ?? ""));
    return typeof r.url === "string" && title && Number.isFinite(at) && beijingDate(at) >= addDays(today, -FRESH_DAYS) ? [{ url: r.url, title, publisher: String(r.account_name ?? ""), publishedOn: beijingDate(at), source: "search" as const }] : [];
  });
  // A university or a society before the accounts that pass their notices on.
  const rank = (f: Found) => (/大学|学院|学会|研究所|研究院/.test(f.publisher) ? 0 : 1);
  for (const f of rows.sort((a, b) => rank(a) - rank(b))) {
    const k = key(f.title);
    if (picked.length >= SEARCH_ADDS || !/会议|年会|论坛|研讨|大会|竞赛|conference/i.test(f.title) || NOISE.test(f.title) || k.length < 6 || known.some((o) => o.includes(k) || k.includes(o))) continue;
    known.push(k);
    picked.push(f);
  }
  await completeReceipt(sql, receiptId);
  return picked;
}

/** Looks through the lists; a list that fails leaves the others alone and fails the run at its end. */
export async function findNotices(opts: { weekly?: boolean } = {}): Promise<{ added: number }> {
  const today = beijingDate(Date.now()), faults: unknown[] = [];
  let added = 0;
  const from = async (read: () => Promise<Found[]>) => { try { added += await store(await read(), !!opts.weekly); } catch (error) { faults.push(error); } };
  await from(async () => parseCps((await load(LISTS.cps)).html()));
  await from(async () => parseCns((await load(LISTS.cns)).html(), today));
  if (opts.weekly) {
    await from(async () => parseElsevier((await load(LISTS.elsevier)).html(), today));
    await from(async () => {
      const { posts, receiptId } = await everyInfraMpHistory(CAMH_ACCOUNT, { subject: "conference-camh", window: isoWeekLabel(today), pool: POOL });
      await completeReceipt(sql, receiptId);
      return rowsOf(posts, "camh").filter((p) => p.postedAt && ANNOUNCES.test(p.title) && !ERRAND.test(p.title))
        .map((p) => ({ url: p.url, title: p.title, publisher: "中国心理卫生协会", publishedOn: beijingDate(p.postedAt!), source: "camh" as const }));
    });
    await from(() => searchWechat(today));
  }
  if (faults.length) throw new AggregateError(faults, `conference lists: ${faults.map((f) => describeError(f)).join("; ")}`);
  return { added };
}

interface Row { id: number; url: string; title: string; source: NoticeSource; publisher: string | null; published_on: string; status: string; attempts: number; recheck: boolean; content_hash: string | null; event: CalendarEvent | null }

function pageText($: cheerio.CheerioAPI): string {
  $("script, style, nav, header, footer").remove();
  $("p, div, li, h1, h2, h3, h4, br, td").after("\n");
  return $("body").text().replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

async function noticeText(row: Row): Promise<{ text: string; deadlines?: CalendarDeadline[]; receiptId?: number }> {
  if (row.source === "elsevier") {
    // Elsevier reserves text mining: the model sees only the list entry (name, place, days), and the deadlines are
    // read off the meeting's page by their fixed wording.
    const entry = parseElsevier((await load(LISTS.elsevier)).html(), row.published_on).find((e) => e.url === row.url);
    if (!entry) throw new Error("no longer in the list");
    const page = collapseWhitespace((await load(row.url))("body").text());
    return { text: entry.text, deadlines: elsevierDeadlines(page, row.url) };
  }
  if (row.source === "cns") {
    // The meeting's own small site: what it says of the call for papers and the fees stands on pages of their own.
    const front = await load(row.url), base = row.url.replace(/[^/]*$/, "");
    const more = [...new Set(front("a[href]").toArray().filter((a) => /摘要|投稿|征文|缴费|注册信息/.test(front(a).text())).map((a) => new URL(front(a).attr("href")!, base).href))]
      .filter((u) => u.startsWith(base) && u !== row.url).slice(0, 3);
    const pages = [front, ...await Promise.all(more.map(load))];
    return { text: pages.map(pageText).join("\n\n") };
  }
  const { text, html, receiptId } = await everyInfraMpArticle(row.url, { subject: `conference:${row.url.slice(-80)}`, identity: row.url, pool: POOL });
  const body = text ?? (html ? cheerio.load(html).text() : "");
  if (body.length < 80) throw new Error("the notice has no text");
  return { text: body, receiptId };
}

/** Reads what is due: new notices, the newest first, then the pages to look at again. */
export async function readNotices(limit = READS_PER_RUN): Promise<{ published: number; skipped: number; failed: number }> {
  const done = { published: 0, skipped: 0, failed: 0 };
  if (!config.modelCallsEnabled) return done;
  const rows = await sql<Row[]>`
    SELECT id, url, title, source, publisher, published_on::text, status, attempts, recheck, content_hash, event FROM conference_notices
    WHERE (status = 'new' OR recheck) AND next_try_at <= now() ORDER BY recheck, published_on DESC, id LIMIT ${limit}`;
  for (const row of rows) {
    try {
      const { text, deadlines, receiptId } = await noticeText(row);
      const page = PAGES.includes(row.source), today = beijingDate(Date.now());
      const hash = createHash("sha256").update(JSON.stringify([text, deadlines])).digest("hex");
      if (row.recheck && hash === row.content_hash) {
        await sql`UPDATE conference_notices SET recheck = false, event = event || ${sql.json({ checkedOn: today })} WHERE id = ${row.id}`;
        continue;
      }
      const result = await readNotice({ title: row.title, publisher: row.publisher, publishedOn: row.published_on, url: row.url, text, open: row.source === "search" });
      const { problems } = result;
      let event = result.event;
      const before = row.recheck && row.status === "published" ? row.event : null;
      if (before && !event) {
        // A page under repair, or read badly: what it said before stands until it can be read.
        await sql`UPDATE conference_notices SET recheck = false, content_hash = NULL, reason = ${problems.join("；").slice(0, 500)}, updated_at = now() WHERE id = ${row.id}`;
        done.failed++;
        continue;
      }
      if (event && page) Object.assign(event, { via: "page", checkedOn: today });
      if (event && deadlines) event.deadlines = deadlines.filter((d) => !event!.end || d.date! <= event!.end);
      // "Postponed" on the page itself may stand alone; the days it was to have are in what we read before.
      if (before && event && !event.start && !event.when) event = updated(before, { ...event, id: before.id });
      // A later round of a meeting the admin took down stays down with it.
      const down = event && (await sql<{ event: CalendarEvent }[]>`SELECT event FROM conference_notices WHERE status = 'withdrawn'`).some((r) => sameEdition(r.event, { ...event, id: "" }));
      await sql`UPDATE conference_notices SET status = ${!event ? "skipped" : down ? "withdrawn" : "published"}, reason = ${problems.join("；").slice(0, 500) || null},
        event = ${event ? sql.json({ ...event, id: `notice-${row.id}` } satisfies CalendarEvent as never) : null}, attempts = attempts + 1, recheck = false,
        changed_on = ${page ? today : null}, content_hash = ${result.event || result.final ? hash : null}, updated_at = now() WHERE id = ${row.id}`;
      if (receiptId) await completeReceipt(sql, receiptId);
      done[event ? "published" : "skipped"]++;
    } catch (error) {
      // Out of budget or credit, or another run holds the request: nothing was tried, and what is free may still be read.
      if (error instanceof BudgetExceededError || error instanceof ReceiptBusyError || (error instanceof ProviderRejectedError && error.status === 402)) continue;
      const last = row.attempts + 1 >= MAX_ATTEMPTS;
      await sql`UPDATE conference_notices SET attempts = attempts + 1, status = ${row.recheck ? row.status : last ? "failed" : "new"}, recheck = ${row.recheck && !last}, reason = ${describeError(error).slice(0, 500)},
        next_try_at = now() + ${`${6 * 2 ** row.attempts} hours`}::interval, updated_at = now() WHERE id = ${row.id}`;
      done.failed++;
    }
  }
  return done;
}

export async function syncConferenceNotices(opts: { weekly?: boolean } = {}) {
  let fault: unknown, added = 0;
  try { ({ added } = await findNotices(opts)); } catch (error) { fault = error; }
  const read = await readNotices();
  if (fault) throw fault;
  return { added, ...read };
}
