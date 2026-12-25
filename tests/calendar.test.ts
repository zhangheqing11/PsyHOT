import { Reply, stub } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { comingDeadlines, daysLeft, deadlineStatus, inCalendarFilter, isCurrent, placeOf, type CalendarEvent } from "@aihot/contracts/calendar";
import { addDays, beijingDate, isValidDate } from "@aihot/contracts/time";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { setNoticeShown } from "@aihot/backend/admin/calendar";
import { daysNamed } from "@aihot/backend/lib/date-text";
import { checkNotice, judge, type NoticeReading, type NoticeReview } from "@aihot/backend/editorial/conference";
import { calendarIcs, loadCalendar, OWN_EVENTS, pastEditions, withNotices } from "@aihot/backend/publication/calendar";
import { elsevierDeadlines, parseCns, parseCps, parseElsevier, readNotices } from "@aihot/backend/sources/conference-notices";
import { eventFromPsyBrain, syncPsyBrainConferences } from "@aihot/backend/sources/conferences";
import { buildApp } from "../apps/api/src/app.ts";

const event = (e: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: "x-2027", type: "conference", shortName: "XYZ", name: "测试年会", fullName: "Annual Meeting", organizer: null, start: "2027-05-01", end: "2027-05-03", country: "美国", city: "纽约",
  url: "https://example.org", sourceUrl: "https://example.org", checkedOn: "2026-12-25", deadlines: [], ...e,
});
const submission = (date: string | null, extra: object = {}) => ({ group: "submission" as const, label: "投稿", date, sourceUrl: "https://example.org", ...extra });

let answer: () => unknown = () => ({});
const api = await stub(() => answer());
process.env.PSYBRAIN_API_URL = api.url;
config.allowPrivateNetworkFetch = true;
const app = await buildApp();
after(async () => { await sql`UPDATE conference_sync SET events = '[]', synced_at = NULL`; await api.close(); await app.close(); await stopBoss(); await closeDb(); });

test("our own list: every entry has a source, real dates in order, and an id of its own", () => {
  assert.equal(new Set(OWN_EVENTS.map((e) => e.id)).size, OWN_EVENTS.length);
  for (const e of OWN_EVENTS) {
    assert.match(e.id, /^[a-z0-9-]+-?\d*$/, e.id);
    assert.ok(["conference", "summer_school", "competition"].includes(e.type), e.id);
    for (const url of [e.url, e.sourceUrl, ...e.deadlines.map((d) => d.sourceUrl)]) assert.match(url, /^https?:\/\/[^/]+\./, e.id);
    assert.ok(isValidDate(e.checkedOn), e.id);
    if (e.start) assert.ok(isValidDate(e.start) && isValidDate(e.end!) && e.start <= e.end!, e.id);
    else assert.ok(e.when, `${e.id}: say what is known of the date`);
    assert.ok(e.name && e.fullName && (e.country || e.online), e.id);
    for (const d of e.deadlines) {
      assert.ok(["submission", "attendance", "application"].includes(d.group) && d.label, e.id);
      assert.ok(d.date || d.opens, `${e.id}: ${d.label} has no date`);
      for (const day of [d.date, d.opens]) if (day) assert.ok(isValidDate(day), `${e.id}: ${day}`);
      if (d.date && e.end) assert.ok(d.date <= e.end, `${e.id}: ${d.label} closes after the meeting`);
      if (d.date && d.opens) assert.ok(d.opens <= d.date, `${e.id}: ${d.label} closes before it opens`);
    }
  }
});

test("a closing day ends at midnight in China, and abroad when it has ended everywhere", () => {
  const abroad = event(), home = event({ country: "中国", city: "北京" }), d = submission("2027-01-10");
  assert.equal(deadlineStatus(home, d, new Date("2027-01-10T23:59:00+08:00")), "open");
  assert.equal(deadlineStatus(home, d, new Date("2027-01-11T00:00:00+08:00")), "closed");
  assert.equal(deadlineStatus(abroad, d, new Date("2027-01-11T19:59:00+08:00")), "open");
  assert.equal(deadlineStatus(abroad, d, new Date("2027-01-11T20:00:00+08:00")), "closed");
  assert.equal(daysLeft("2027-01-10", new Date("2027-01-11T10:00:00+08:00")), 0);
  assert.equal(deadlineStatus(abroad, submission("2027-01-20", { opens: "2027-01-05" }), new Date("2027-01-04T12:00:00+08:00")), "upcoming");
  assert.equal(deadlineStatus(abroad, submission(null, { opens: "2027-01-05" }), new Date("2027-01-06T12:00:00+08:00")), "open");
});

test("an event leaves when it is over; one without dates, when its year is", () => {
  assert.equal(isCurrent(event(), new Date("2027-05-03T12:00:00+08:00")), true);
  assert.equal(isCurrent(event(), new Date("2027-05-05T12:00:00+08:00")), false);
  const undated = event({ start: null, end: null, when: "2027 年 11 月" });
  assert.equal(isCurrent(undated, new Date("2027-12-31T12:00:00+08:00")), true);
  assert.equal(isCurrent(undated, new Date("2028-01-01T12:00:00+08:00")), false);
});

test("coming deadlines: within the window, soonest first, none that has closed", () => {
  const now = new Date("2027-01-10T12:00:00+08:00");
  const rows = comingDeadlines([event({ deadlines: [submission("2027-03-30"), submission("2027-02-01"), submission("2027-01-01"), submission(null, { opens: "2027-01-01" })] }), event({ id: "y", deadlines: [submission("2027-01-12")] })], now);
  assert.deepEqual(rows.map((r) => r.deadline.date), ["2027-01-12", "2027-02-01"]);
});

test("filters go by the place; an online meeting says so", () => {
  const hongKong = event({ country: "中国", city: "香港" }), school = event({ type: "summer_school" });
  assert.deepEqual([inCalendarFilter(hongKong, "china"), inCalendarFilter(hongKong, "abroad"), inCalendarFilter(school, "summer"), inCalendarFilter(school, "abroad"), inCalendarFilter(event(), "summer")], [true, false, true, true, false]);
  assert.equal(placeOf(event({ online: true })), "美国 · 纽约（可线上参加）");
  assert.equal(placeOf(event({ country: null, city: null, online: true })), "线上");
  assert.equal(placeOf(event({ country: null, city: null })), "地点待公布");
});

const edition = (e: object = {}) => ({
  id: 901, entryType: "conference", shortName: "TEST", nameZh: "测试学会年会", fullName: "Test Society Meeting", organizer: "Test Society", startDate: "2099-05-01", endDate: "2099-05-03", year: 2099,
  country: "美国", city: "测试城", format: "in_person", website: "https://example.org", editionUrl: null, sourceUrl: "https://example.org/2099", checkedAt: "2026-12-07T00:00:00.000Z", note: null,
  deadlines: [{ kind: "early_bird", label: null, opensOn: null, date: "2099-02-01", timeNote: null, sourceUrl: "https://example.org/fees" }, { kind: "visa", label: null, opensOn: null, date: "2099-02-02", timeNote: null, sourceUrl: "https://example.org" }], ...e,
});

test("PsyBrain's entry: known deadline kinds only, a Chinese short form is dropped, bad dates and links are refused", () => {
  const e = eventFromPsyBrain(edition())!;
  assert.deepEqual([e.id, e.shortName, e.via, e.checkedOn, e.deadlines.map((d) => d.label)], ["psybrain-901", "TEST", "psybrain", "2026-12-07", ["早鸟注册"]]);
  assert.equal(eventFromPsyBrain(edition({ shortName: "测试年会" }))!.shortName, "");
  assert.equal(eventFromPsyBrain(edition({ startDate: null, endDate: null }))!.when, "2099 年");
  assert.equal(eventFromPsyBrain(edition({ startDate: "2099-02-30" })), null);
  assert.equal(eventFromPsyBrain(edition({ sourceUrl: "javascript:alert(1)" })), null);
});

test("sync keeps conferences and summer schools; a fault there keeps yesterday's list", async () => {
  answer = () => ({ schemaVersion: 1, editions: [edition(), edition({ id: 902, entryType: "admission" }), edition({ id: 903, startDate: "soon" })] });
  assert.deepEqual(await syncPsyBrainConferences(), { kept: 1, refused: 1 });
  for (const bad of [() => new Reply(500, {}), () => ({ schemaVersion: 1, editions: [] }), () => ({ schemaVersion: 2, editions: [edition()] })]) {
    answer = bad;
    await assert.rejects(syncPsyBrainConferences());
  }
  assert.ok((await loadCalendar()).some((e) => e.id === "psybrain-901"));
});

test("a meeting in both lists is shown once, ours first", async () => {
  const ours = OWN_EVENTS.find((e) => e.shortName && e.start && e.city && e.type === "conference")!;
  const now = new Date(`${ours.start}T00:00:00+08:00`);
  const same = { entryType: ours.type, startDate: ours.start, endDate: ours.end, year: Number(ours.start!.slice(0, 4)) };
  answer = () => ({ schemaVersion: 1, editions: [
    edition({ ...same, id: 904, shortName: ours.shortName, city: "另一种译名" }), edition({ ...same, id: 905, shortName: "中文简称", city: ours.city }),
    edition({ ...same, id: 906, shortName: "OTHER", city: ours.city }), edition({ ...same, id: 907 }),
    edition({ ...same, id: 908, shortName: ours.shortName, startDate: "2099-05-01", endDate: "2099-05-03", year: 2099 }), edition({ ...same, id: 909, shortName: "OTHER", city: ours.city, website: ours.url }),
  ] });
  await syncPsyBrainConferences();
  const ids = (await loadCalendar(now)).map((e) => e.id);
  assert.deepEqual([ours.id, "psybrain-904", "psybrain-905", "psybrain-906", "psybrain-907", "psybrain-908", "psybrain-909"].map((id) => ids.includes(id)), [true, false, false, true, true, true, false]);
});

test("the calendar file: folded lines, whole-day events that end the next day, deadlines as their own days", async () => {
  const text = calendarIcs([event({ fullName: "很长的会议全名".repeat(12), note: "a, b; c", via: "psybrain", deadlines: [submission("2027-01-10", { time: "23:59 AoE" }), submission(null, { opens: "2027-01-01" })] })], "all");
  assert.ok(text.split("\r\n").every((line) => Buffer.byteLength(line) <= 75));
  const unfolded = text.replace(/\r\n /g, "");
  assert.match(unfolded, /DTSTART;VALUE=DATE:20270501\r\nDTEND;VALUE=DATE:20270504\r\nSUMMARY:XYZ 测试年会/);
  assert.match(unfolded, /SUMMARY:截止：XYZ 投稿/);
  assert.match(unfolded, /a\\, b\\; c\\n/);
  assert.match(unfolded, /信息来自 PsyBrain/);
  assert.equal(unfolded.match(/BEGIN:VEVENT/g)!.length, 2);
  const uids = unfolded.match(/UID:.+/g)!;
  assert.equal(new Set(uids).size, uids.length);

  const res = await app.inject({ method: "GET", url: "/calendar.ics?show=china" });
  assert.match(String(res.headers["content-type"]), /^text\/calendar/);
  assert.match(res.body, /学术日历 · 国内/);
  assert.equal((await app.inject({ method: "GET", url: "/api/site/calendar" })).json().events.length, (await loadCalendar()).length);
});

const reading = (e: Partial<NoticeReading> = {}): NoticeReading => ({
  kind: "academic_meeting", change: "none", name: "中国心理学会测试专业委员会2099年学术年会", short_name: null, organizer: "中国心理学会测试专业委员会", start: "2099-05-08", end: "2099-05-10", when: null, date_quote: "会议时间：2099年5月8日至10日",
  country: "中国", city: "桂林", online: false, deadlines: [{ group: "submission", label: "投稿截止日期", date: "2099-04-15", quote: "投稿截止日期：2099 年 4 月 15 日" }], student_forum: "硕博论坛", student_fee: "学生 600 元", url: null, ...e,
});
const NOTICE = {
  title: "中国心理学会测试专业委员会2099年学术年会第一轮通知", publisher: "中国心理学会", publishedOn: "2099-03-01", url: "https://mp.weixin.qq.com/s/test",
  text: "中国心理学会测试专业委员会2099年学术年会将召开。\n会议时间：2099年5月8日至\n10日\n地点：广西桂林市\n投稿截止日期：2099年4月15日。设硕博论坛。注册费：学生600元。会议网站 https://meeting.example.org/2099",
};
const review = (e: Partial<NoticeReview> = {}): NoticeReview => ({ topic: "psychology", purpose: "research", host: "national_society", host_quote: null, call_quote: null, agent: false, pay_to_publish: false, reason: null, ...e });

test("a notice becomes an entry only with dates that stand in its text", () => {
  const { event } = checkNotice(reading({ url: "https://meeting.example.org/2099" }), NOTICE);
  assert.deepEqual([event!.start, event!.end, event!.city, event!.url, event!.via, event!.checkedOn], ["2099-05-08", "2099-05-10", "桂林", "https://meeting.example.org/2099", "notice", "2099-03-01"]);
  assert.deepEqual(event!.deadlines, [{ group: "submission", label: "投稿", date: "2099-04-15", sourceUrl: NOTICE.url }]);
  assert.deepEqual(event!.students, { forum: "硕博论坛", fee: "学生 600 元" });
  const refused = (e: Partial<NoticeReading>) => checkNotice(reading(e), NOTICE).event === null;
  assert.ok(refused({ start: "2099-05-09" }), "a day the quote does not name");
  assert.ok(refused({ start: "2098-05-08", end: "2098-05-10" }), "another year");
  assert.ok(refused({ date_quote: "会议时间：2099年5月8日至12日", end: "2099-05-12" }), "a quote that is not in the notice");
  assert.ok(refused({ deadlines: [{ group: "submission", label: "投稿", date: "2099-04-20", quote: "投稿截止日期：2099年4月15日" }] }), "a deadline the quote contradicts");
  assert.ok(refused({ deadlines: [{ group: "submission", label: "投稿", date: "2099-05-10", quote: null }] }), "a deadline without its words");
  assert.ok(refused({ city: "南宁" }) && refused({ name: "另一个学术年会" }) && refused({ kind: "other" }));
  assert.ok(refused({ start: null, end: null }), "no date at all");
  // Small things that cannot be found are left out; the meeting stays.
  const plain = checkNotice(reading({ student_fee: "学生 500 元", student_forum: "博士论坛", url: "https://www.wjx.cn/x" }), NOTICE).event!;
  assert.deepEqual([plain.students, plain.url], [undefined, NOTICE.url]);
});

test("an English list entry: months by name, places in Chinese", () => {
  const notice = { title: "Brain Conference 2099 (BC 2099)", publisher: "Elsevier", publishedOn: "2099-01-01", url: "https://example.org/bc", text: "Brain Conference 2099 (BC 2099)\nLyon, France\nJune 27 - July 1, 2099" };
  const r = reading({ name: "脑科学大会", short_name: "BC", organizer: null, start: "2099-06-27", end: "2099-07-01", date_quote: "June 27 - July 1, 2099", country: "法国", city: "里昂", deadlines: [], student_forum: null, student_fee: null });
  assert.deepEqual([checkNotice(r, notice).event?.fullName, checkNotice(r, notice).event?.city], [notice.title, "里昂"]);
  assert.equal(checkNotice({ ...r, end: "2099-08-01" }, notice).event, null);
});

test("what is taken: research of the field by a society, a university, an institute or a journal", () => {
  assert.equal(judge(review(), NOTICE), null);
  assert.equal(judge(review({ purpose: "student_program", host: "university" }), NOTICE), null);
  for (const no of [{ topic: "neurobiology" }, { topic: "other" }, { purpose: "training" }, { purpose: "practice" }, { host: "company" }, { host: "unknown" }, { agent: true }, { pay_to_publish: true }, { host: "local_association" }, { host: "local_association", call_quote: "欢迎投稿" }] as Array<Partial<NoticeReview>>)
    assert.notEqual(judge(review(no), NOTICE), null, JSON.stringify(no));
  assert.equal(judge(review({ host: "local_association", call_quote: "投稿截止日期：2099年4月15日" }), NOTICE), null);
});

test("later rounds: the newer dates win and take the old deadlines with them, committees are not mixed up", () => {
  const first = event({ id: "notice-1", shortName: "", name: "中国心理学会测试专业委员会2099年学术年会", fullName: "中国心理学会测试专业委员会2099年学术年会", start: "2099-05-08", end: "2099-05-10", country: "中国", city: "桂林", checkedOn: "2099-03-01", via: "notice", deadlines: [submission("2099-04-15"), { ...submission("2099-05-01"), group: "attendance", label: "注册" }] });
  const second = { ...first, id: "notice-2", start: "2099-05-15", end: "2099-05-17", checkedOn: "2099-04-01", deadlines: [submission("2099-04-25")] };
  const other = { ...first, id: "notice-3", name: "中国心理学会另外专业委员会2099年学术年会", fullName: "中国心理学会另外专业委员会2099年学术年会" };
  const [merged, ...rest] = withNotices([], [second, other, first]).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual([merged!.id, merged!.start, merged!.deadlines.map((d) => d.date)], ["notice-1", "2099-05-15", ["2099-04-25"]]);
  assert.deepEqual(rest.map((e) => e.id), ["notice-3"]);
  // Our own entry is kept until a notice newer than its last check.
  const own = { ...first, id: "own-2099", via: undefined, checkedOn: "2099-03-15", note: "自己核对过" };
  assert.deepEqual(withNotices([own], [first]).map((e) => [e.id, e.start]), [["own-2099", "2099-05-08"]]);
  assert.deepEqual(withNotices([own], [first, second]).map((e) => [e.id, e.start, e.note]), [["own-2099", "2099-05-15", undefined]]);
});

const round = (e: Partial<CalendarEvent> = {}): CalendarEvent => event({
  id: "notice-1", shortName: "", name: "中国心理学会测试专业委员会2099年学术年会", start: "2099-05-08", end: "2099-05-10", country: "中国", city: "桂林", checkedOn: "2099-03-01", via: "notice",
  deadlines: [submission("2099-04-15"), submission("2099-04-10", { label: "硕博论坛投稿" }), { ...submission("2099-05-01"), group: "attendance", label: "注册" }], ...e, fullName: e.fullName ?? e.name ?? "中国心理学会测试专业委员会2099年学术年会",
});

test("what a later notice changes: a deadline, the days, or whether it is held at all", () => {
  const first = round(), later = (e: Partial<CalendarEvent>) => round({ id: "notice-2", checkedOn: "2099-04-01", deadlines: [], ...e });
  const extended = withNotices([], [first, later({ start: null, end: null, deadlines: [submission("2099-04-25")] })]);
  assert.deepEqual(extended.map((e) => [e.start, e.deadlines.map((d) => d.date)]), [["2099-05-08", ["2099-04-10", "2099-04-25", "2099-05-01"]]]);
  const off = withNotices([], [first, later({ start: null, end: null, off: "postponed" })]);
  assert.deepEqual(off.map((e) => [e.off, e.start, e.deadlines]), [["postponed", "2099-05-08", []]]);
  assert.deepEqual([comingDeadlines(off, new Date("2099-04-02T12:00:00+08:00")), calendarIcs(off, "all").includes("VEVENT")], [[], false]);
  // A longer call for papers does not bring back days that no longer hold.
  assert.deepEqual(withNotices(off, [later({ id: "notice-4", start: null, end: null, checkedOn: "2099-04-20", deadlines: [submission("2099-08-30")] })]).map((e) => [e.off, e.deadlines]), [["postponed", []]]);
  // The new days, however far off, bring it back.
  const moved = withNotices([], [first, later({ start: null, end: null, off: "postponed" }), later({ id: "notice-3", start: "2099-11-12", end: "2099-11-14", checkedOn: "2099-06-01" })]);
  assert.deepEqual(moved.map((e) => [e.off, e.start, e.deadlines]), [[undefined, "2099-11-12", []]]);
  // Without the meeting there is nothing to change; a correction of the same day counts.
  assert.deepEqual(withNotices([], [later({ start: null, end: null, off: "cancelled" })]), []);
  assert.equal(withNotices([], [first, later({ start: "2099-05-09", checkedOn: "2099-03-01" })])[0]!.start, "2099-05-09");
});

test("two editions are not one: by number, by year, by society, by kind", () => {
  const n = (name: string, start: string, e: Partial<CalendarEvent> = {}) => round({ id: `notice-${name}${start}`, name, start, end: start, ...e });
  for (const [a, b] of [
    [n("中国心理学会测试专业委员会2098年学术年会", "2098-12-19"), n("中国心理学会测试专业委员会2099年学术年会", "2099-04-16")],
    [n("第十四届测试学术年会", "2099-01-15"), n("第十五届测试学术年会", "", { start: null, end: null, when: "2099年12月" })],
    [n("中国心理学会测试专业委员会学术研讨会", "2099-04-10"), n("中国心理学会测试专业委员会学术年会", "2099-08-10")],
    [n("中国心理学会测试专业委员会学术年会", "2099-04-10"), n("中国心理卫生协会测试专业委员会学术年会", "2099-05-10")],
  ] as const) assert.equal(withNotices([], [a, { ...b, checkedOn: "2099-04-01" }]).length, 2, `${a.name} / ${b.name}`);
  assert.equal(withNotices([], [n("第14届测试学术年会", "2099-05-08"), n("第十四届测试学术年会", "2099-11-12", { checkedOn: "2099-04-01" })]).length, 1);
});

test("an entry of our own keeps its names; only what the notice says of dates and place is taken over", () => {
  const own = round({ id: "own-2099", via: undefined, name: "测试年会", fullName: "测试专业委员会学术年会", organizer: "三家主办", deadlines: [submission("2099-04-15", { time: "17:00", opens: "2099-01-01" })] });
  const [e] = withNotices([own], [round({ checkedOn: "2099-04-01", via: "page", organizer: "一家", fullName: "测试专业委员会学术年会", deadlines: [submission("2099-04-15")] })]);
  assert.deepEqual([e!.id, e!.name, e!.organizer, e!.via, e!.checkedOn, e!.deadlines[0]!.time], ["own-2099", "测试年会", "三家主办", "page", "2099-04-01", "17:00"]);
});

test("a page looked at again without a change does not outrank what was learnt since", () => {
  const page = { ...round({ via: "page", checkedOn: "2099-04-20" }), since: "2099-03-01" };
  const own = round({ id: "own-2099", via: undefined, checkedOn: "2099-04-01", start: "2099-09-10", end: "2099-09-12", deadlines: [] });
  assert.equal(withNotices([own], [page])[0]!.start, "2099-09-10");
  assert.equal(withNotices([], [page, round({ id: "notice-2", start: null, end: null, off: "postponed", deadlines: [], checkedOn: "2099-04-01" })])[0]!.off, "postponed");
});

test("days as people write them", () => {
  const days = (s: string) => daysNamed(s).map((d) => `${d.year ?? "?"}-${d.month}-${d.day}`);
  assert.deepEqual(days("会议时间：2099年5月8日（周五，报到）至\n10日"), ["2099-5-8", "2099-5-10"]);
  assert.deepEqual(days("2099年5月8-10日"), ["2099-5-8", "2099-5-10"]);
  assert.deepEqual(days("2099年12月31日—1月3日"), ["2099-12-31", "2100-1-3"]);
  assert.deepEqual(days("2099.5.8-2099.5.10"), ["2099-5-8", "2099-5-10"]);
  assert.deepEqual(days("2099-05-08~05-10"), ["2099-5-8", "2099-5-10"]);
  assert.deepEqual(days("二〇九九年五月八日至二十日"), ["2099-5-8", "2099-5-20"]);
  assert.deepEqual(days("2099年5月8日至10日召开，4月15日截止投稿"), ["2099-5-8", "2099-5-10", "?-4-15"]);
  assert.deepEqual(days("2099-05-08 17:00"), ["2099-5-8"]);
  assert.deepEqual(days("4月15日 17:00"), ["?-4-15"]);
  assert.deepEqual(days("截止 3 月 4 日"), ["?-3-4"]);
  assert.deepEqual(days("June 27 - July 1, 2099").sort(), ["2099-6-27", "2099-7-1"]);
  assert.deepEqual(days("17–20 June 2099"), ["2099-6-17", "2099-6-20"]);
});

test("a slip of the reading is caught: a swapped day, an hour for a day, another kind of day, a change unsaid", () => {
  const notice = (line: string, title = NOTICE.title) => ({ ...NOTICE, title, text: `${NOTICE.text}\n${line}` });
  const due = (date: string, quote: string) => checkNotice(reading({ deadlines: [{ group: "submission", label: "投稿", date, quote }] }), notice(quote)).event?.deadlines[0]?.date ?? null;
  assert.equal(due("2099-03-04", "征文截止3月4日"), "2099-03-04");
  assert.equal(due("2099-04-03", "征文截止3月4日"), null);
  assert.equal(due("2099-04-17", "征文截止4月15日17:00"), null);
  assert.equal(due("2099-04-20", "4月20日前发出录用通知"), null);
  assert.equal(due("2099-04-20", "4月20日前完成缴费，未缴费者报到时现场缴费"), "2099-04-20");
  assert.equal(due("2099-04-25", "原定于4月15日截止的投稿延长至4月25日"), "2099-04-25");
  assert.equal(due("2099-05-08", "会议时间：2099年5月8日至10日"), null);
  // No year in the words: the last such day before the meeting, whatever year the reading gave.
  assert.equal(due("2099-12-31", "征文截止12月31日"), "2098-12-31");
  assert.equal(checkNotice(reading(), notice("", "关于中国心理学会测试专业委员会2099年学术年会延期的通知")).event, null);
  assert.equal(checkNotice(reading(), notice("", "关于中国心理学会测试专业委员会2099年学术年会延期投稿的通知")).event?.start, "2099-05-08");
  const gone = reading({ change: "cancelled", start: null, end: null, city: null, deadlines: [] });
  assert.equal(checkNotice(gone, notice("因故取消本届年会。")).event?.off, "cancelled");
  assert.equal(checkNotice(gone, notice("如因故取消参会，注册费可退。")).event, null);
  assert.equal(checkNotice(reading({ change: "deadline", start: null, end: null, city: null }), NOTICE).event?.deadlines.length, 1);
});

test("a notice found by searching must name its host in its own words, and links to itself", () => {
  const open = { ...NOTICE, open: true };
  assert.notEqual(judge(review(), open), null);
  assert.equal(judge(review({ host_quote: "中国心理学会测试专业委员会2099年学术年会将召开" }), open), null);
  const url = "https://meeting.example.org/2099";
  assert.equal(checkNotice(reading({ url }), open).event!.url, NOTICE.url);
  for (const bad of ["https://www.cpsbeijing.org@evil.example/", "https://evil.example/a\nBEGIN:VEVENT"]) assert.equal(checkNotice(reading({ url: bad }), { ...NOTICE, text: `${NOTICE.text} ${bad}` }).event!.url, NOTICE.url);
});

test("past editions: the year before, gone once the next one is announced", () => {
  const now = new Date("2099-12-01T12:00:00+08:00");
  const held = event({ id: "a", name: "中国心理学会测试专业委员会第十届学术年会", start: "2099-05-08", end: "2099-05-10", country: "中国", city: "桂林", deadlines: [submission("2099-04-15")] });
  assert.deepEqual(pastEditions([held], now).map((e) => [e.name, e.submission]), [[held.name, "2099-04-15"]]);
  assert.deepEqual(pastEditions([held, { ...held, id: "b", name: "中国心理学会测试专业委员会第十一届学术年会", start: null, end: null, when: "2100 年" }], now), []);
  assert.deepEqual(pastEditions([held, event({ id: "c", country: "美国", start: "2099-06-01", end: "2099-06-02" })], new Date("2100-08-01T12:00:00+08:00")), []);
  const kept = pastEditions([], new Date("2026-12-25T12:00:00+08:00"));
  assert.ok(kept.length > 30 && kept.every((e) => isValidDate(e.start) && isValidDate(e.end) && e.start <= e.end && (!e.submission || e.submission <= e.end) && e.city && /^https:/.test(e.url)));
});

test("the lists: meetings only, days as they stand, Elsevier's deadlines by their wording", () => {
  const row = (title: string, day: string) => `<div class="conlist11"><div class="left"><a href="https://mp.weixin.qq.com/s/${title.length}" title="${title}">${title}</a></div><span> ${day} </span></div>`;
  const cps = parseCps(["测试专业委员会2099年学术年会第一轮通知", "关于征集第二十七届全国心理学学术会议承办单位的通知", "测试专业委员会2099年学术年会在桂林举行", "关于缴纳会费的通知"].map((t) => row(t, "2099-03-01")).join(""));
  assert.deepEqual(cps.map((f) => [f.title, f.publishedOn]), [["测试专业委员会2099年学术年会第一轮通知", "2099-03-01"]]);
  const cns = parseCns(`<div class="row"><div class="row"><p><a href="/A2099/">分会年会</a></p><p>2099年03月27日 广州</p></div></div><div class="row"><div class="row"><p><a href="/B/">旧会</a></p><p>2098年03月27日 广州</p></div></div>`, "2099-01-01");
  assert.deepEqual(cns.map((f) => f.url), ["https://meetings.cns.org.cn/A2099/"]);
  const els = parseElsevier(`<div><p>Psychology Conference 2099</p><p>Shenzhen, China\nJune 17-20, 2099</p><div><a href="/en-gb/x">Visit website(opens in new tab/window)</a></div></div><div><p>Environmental Congress</p><p>Rome</p><a href="/y">Visit website</a></div>`, "2099-01-01");
  assert.deepEqual(els.map((f) => [f.url, f.text]), [["https://www.elsevier.com/en-gb/x", "Psychology Conference 2099\nShenzhen, China\nJune 17-20, 2099"]]);
  assert.deepEqual(elsevierDeadlines("Abstract submission deadline – 22 January 2099 Early bird deadline - 26 March 2099", "https://e.org").map((d) => [d.group, d.date]), [["submission", "2099-01-22"], ["attendance", "2099-03-26"]]);
});

test("a list that has changed its make-up is a fault, not a quiet month", () => {
  for (const parse of [parseCps, (h: string) => parseCns(h, "2099-01-01"), (h: string) => parseElsevier(h, "2099-01-01")]) assert.throws(() => parse("<html><body>维护中</body></html>"));
});

test("a meeting's page read again: unchanged costs nothing, a page under repair changes nothing, called off is said", async () => {
  let page = "", asked = 0, readings: Record<string, unknown> = {};
  const site = await stub(() => page), llm = await stub((_n, req) => {
    asked++;
    const json = req.body.includes("把关") ? { ...review(), purpose: page.includes("维护") ? "other" : "research" } : readings;
    return { id: "x", model: "deepseek", choices: [{ finish_reason: "stop", message: { content: JSON.stringify(json) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  });
  Object.assign(process.env, { DEEPSEEK_API_KEY: "test", DEEPSEEK_BASE_URL: llm.url });
  const today = beijingDate(Date.now()), start = addDays(today, 60), cn = (d: string) => `${d.slice(0, 4)}年${Number(d.slice(5, 7))}月${Number(d.slice(8))}日`;
  const name = "中国神经科学学会测试分会学术年会", line = `会议时间：${cn(start)}`;
  const [row] = await sql<{ id: number }[]>`INSERT INTO conference_notices (url, title, source, publisher, published_on) VALUES (${`${site.url}/a/`}, ${name}, 'cns', '中国神经科学学会', ${today}) RETURNING id`;
  const again = async () => {
    await sql`UPDATE conference_notices SET recheck = true, next_try_at = now() WHERE id = ${row!.id}`;
    const before = asked;
    await readNotices();
    const [r] = await sql<{ status: string; recheck: boolean; event: CalendarEvent }[]>`SELECT status, recheck, event FROM conference_notices WHERE id = ${row!.id}`;
    return [r!.status, r!.recheck, r!.event.start, r!.event.off ?? null, asked - before];
  };
  try {
    page = `<p>${name}</p><p>${line}</p><p>地点：桂林</p>`;
    readings = reading({ name, organizer: null, start, end: start, date_quote: line, deadlines: [], student_forum: null, student_fee: null });
    await readNotices();
    assert.deepEqual(await again(), ["published", false, start, null, 0]);
    page = "<p>网站维护中</p>";
    assert.deepEqual(await again(), ["published", false, start, null, 1]);
    page = `<p>${name}</p><p>经研究，决定取消本届年会。</p>`;
    readings = reading({ change: "cancelled", name, organizer: null, start: null, end: null, date_quote: null, city: null, deadlines: [], student_forum: null, student_fee: null });
    assert.deepEqual(await again(), ["published", false, start, "cancelled", 2]);
  } finally { await sql`DELETE FROM conference_notices WHERE id = ${row!.id}`; await site.close(); await llm.close(); }
});

test("withdrawing takes every round down, and a restore brings them back", async () => {
  const e = event({ via: "notice", name: "测试专业委员会2099年学术年会", fullName: "测试专业委员会2099年学术年会", start: "2099-05-08", end: "2099-05-10", country: "中国", city: "桂林" });
  const ids: number[] = [];
  for (const [i, day] of ["2099-03-01", "2099-04-01"].entries()) {
    const [r] = await sql<{ id: number }[]>`INSERT INTO conference_notices (url, title, source, published_on, status, event) VALUES (${`https://example.org/round-${i}`}, '通知', 'cps', ${day}, 'published', ${sql.json({ ...e, id: `notice-test-${i}`, checkedOn: day } as never)}) RETURNING id`;
    ids.push(Number(r!.id));
  }
  const shown = async () => (await loadCalendar()).filter((x) => x.id.startsWith("notice-test")).map((x) => x.id);
  try {
    assert.deepEqual(await shown(), ["notice-test-0"]);
    assert.ok(await setNoticeShown(ids[1]!, false, "test"));
    assert.deepEqual(await shown(), []);
    assert.equal(await setNoticeShown(ids[1]!, false, "test"), null);
    assert.ok(await setNoticeShown(ids[0]!, true, "test"));
    assert.deepEqual(await shown(), ["notice-test-0"]);
  } finally { await sql`DELETE FROM conference_notices WHERE id = ANY(${ids})`; }
});
