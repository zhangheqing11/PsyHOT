// The academic calendar readers see: our own list, the notices the site has read since, and PsyBrain's calendar for
// what both lack. The page, the site API and the calendar subscription read it here.
import held from "@aihot/industry/conferences-past.json" with { type: "json" };
import own from "@aihot/industry/conferences.json" with { type: "json" };
import { SITE } from "@aihot/industry/site";
import {
  byStart, CALENDAR_FILTER_LABELS, heldInChina, identityOf, inCalendarFilter, isCurrent, placeOf, seriesOf, titleOf,
  type CalendarDeadline, type CalendarEvent, type CalendarFilter, type PastEdition,
} from "@aihot/contracts/calendar";
import { addDays, beijingDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { siteUrl } from "./links.ts";

export const OWN_EVENTS = own.events as CalendarEvent[];

/** "ASSC 30" → "assc". */
const acronym = (e: CalendarEvent) => e.shortName.toLowerCase().replace(/\s*\d+$/, "");
const yearOf = (e: CalendarEvent) => /20\d\d/.exec(e.start ?? e.when ?? "")?.[0] ?? null;

const hostOf = (e: CalendarEvent) => new URL(e.url).hostname.replace(/^www\./, "");
/** Both link to one site of the meeting's own, not to a place where many are announced. */
const sameSite = (a: CalendarEvent, b: CalendarEvent) => hostOf(a) === hostOf(b) && !/weixin\.qq\.com|cpsbeijing\.org|cns\.org\.cn|elsevier\.com/.test(hostOf(a));

/** One series, going by names that may be longer in one place than in the other. */
function sameSeries(a: CalendarEvent, b: CalendarEvent): boolean {
  const [x, y] = [seriesOf(a.name), seriesOf(b.name)];
  return x.includes(y) || y.includes(x);
}

/**
 * The same meeting in both lists. Two societies may share an acronym ("SPR"), and one meeting may go by two: the
 * days have to overlap, and then the acronym, or the city with nothing speaking against it, decides.
 */
function sameMeeting(a: CalendarEvent, b: CalendarEvent): boolean {
  if (a.type !== b.type) return false;
  const named = !!acronym(a) && !!acronym(b), sameName = named && acronym(a) === acronym(b);
  if (!a.start || !b.start) return sameName && yearOf(a) === yearOf(b);
  if (a.start > (b.end ?? b.start) || b.start > (a.end ?? a.start)) return false;
  if (sameName || !a.city || a.city !== b.city) return sameName;
  if (named) return a.type === "conference" && sameSite(a, b);
  // Two Chinese names in one city that weekend are one meeting only if they are of one series.
  return !!acronym(a) || !!acronym(b) || sameSite(a, b) || sameSeries(a, b);
}

const apart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400_000;

const plain = (name: string) => name.normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "");

/** One edition of one meeting, from two of its notices: the days may have moved, the series has not. */
export function sameEdition(a: CalendarEvent, b: CalendarEvent): boolean {
  if (a.type !== b.type || (seriesOf(a.name) !== seriesOf(b.name) && seriesOf(a.fullName) !== seriesOf(b.fullName))) return false;
  const x = identityOf(a.fullName), y = identityOf(b.fullName);
  const says = (k: keyof typeof x) => (x[k] === null || y[k] === null ? null : x[k] === y[k]);
  if ([says("ordinal"), says("year"), says("society"), says("kind")].includes(false)) return false;
  if (says("ordinal") || (says("year") && plain(a.fullName) === plain(b.fullName))) return true;
  if (a.start && b.start) return apart(a.start, b.start) < 150;
  // A notice that only changes a meeting may not repeat when it is.
  const [bare, dated] = !a.start && !a.when ? [a, b] : [b, a];
  if (!bare.start && !bare.when) return !dated.start || (dated.start >= bare.checkedOn && apart(dated.start, bare.checkedOn) < 550);
  return yearOf(a) === yearOf(b);
}

/** Every notice of the meeting the chosen one is about, through the rounds between them. */
export function editionOf<T extends { event: CalendarEvent }>(chosen: T, all: T[]): T[] {
  const found = [chosen];
  for (const f of found) found.push(...all.filter((r) => !found.includes(r) && sameEdition(r.event, f.event)));
  return found;
}

/** What a deadline is for, as far as two notices can be compared: a forum's own call is not the meeting's. */
const purposeOf = (d: CalendarDeadline) => d.group + (/论坛|专题|海报|全文|早鸟/.exec(d.label.replace("优惠", "早鸟"))?.[0] ?? "");

/** An entry of our own list, however often notices have updated it. */
const isOwn = (e: CalendarEvent) => !e.id.startsWith("notice-");

/** The entry after a later notice. What the notice leaves out stays, unless the days it hung on have moved. */
export function updated(before: CalendarEvent, n: CalendarEvent): CalendarEvent {
  const { off: _, ...was } = before;
  const undated = !n.start && !n.when, off = n.off ?? (undated ? before.off : undefined);
  if (off) return { ...was, off, checkedOn: n.checkedOn, sourceUrl: n.sourceUrl, via: n.via, deadlines: [] };
  // A day's difference is whether the day of arrival is counted.
  const moved = !undated && !!before.start && (!n.start || apart(n.start, before.start) > 1);
  const again = new Set(n.deadlines.map(purposeOf)), over = n.end ?? before.end;
  const deadlines = [
    ...(moved || before.off ? [] : before.deadlines.filter((d) => !again.has(purposeOf(d)) && (!d.date || !over || d.date <= over))),
    // The same day in an entry of our own says more: the hour, when it opened.
    ...n.deadlines.map((d) => before.deadlines.find((x) => x.group === d.group && x.date === d.date) ?? d),
  ].filter((d, i, all) => all.findIndex((x) => x.group === d.group && x.label === d.label && x.date === d.date) === i).sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
  const students = { ...before.students, ...n.students };
  const { note, when: __, ...rest } = was;
  return {
    ...(!isOwn(before) && !undated ? { ...n, id: before.id, shortName: n.shortName || before.shortName } : rest),
    ...(undated ? { start: before.start, end: before.end, ...(before.when ? { when: before.when } : {}) }
      : { start: n.start, end: n.end, ...(n.when ? { when: n.when } : {}), country: n.country ?? before.country, city: n.city ?? before.city }),
    ...(note && (undated || n.start === before.start) ? { note } : {}), ...(Object.keys(students).length ? { students } : {}),
    deadlines, checkedOn: n.checkedOn, sourceUrl: n.sourceUrl, via: n.via,
  };
}

/** `since`: the day its source last said something new, which orders it; `checkedOn` only says when we looked. */
export type Announced = CalendarEvent & { since?: string };

/** Our entries with the notices read since, oldest first; one that only changes a meeting needs the meeting to be there. */
export function withNotices(events: CalendarEvent[], notices: Announced[]): CalendarEvent[] {
  const out = [...events], sinceOf = new Map(events.map((e) => [e.id, e.checkedOn]));
  for (const { since: own, ...n } of [...notices].sort((a, b) => (a.since ?? a.checkedOn).localeCompare(b.since ?? b.checkedOn))) {
    const since = own ?? n.checkedOn;
    const i = out.findIndex((e) => sameEdition(e, n) || (isOwn(e) && sameMeeting(e, n) && sameSeries(e, n)));
    const before = out[i];
    if (!before) {
      if (n.start || n.when) { out.push(n); sinceOf.set(n.id, since); }
      continue;
    }
    // On one day the notice read later is the correction; our own entry was checked by hand that day.
    if (before.via ? since < sinceOf.get(before.id)! : since <= sinceOf.get(before.id)!) continue;
    out[i] = updated(before, n);
    sinceOf.set(before.id, since);
  }
  return out;
}

async function announced(): Promise<CalendarEvent[]> {
  const rows = await sql<{ event: CalendarEvent; since: string }[]>`
    SELECT event, coalesce(changed_on, published_on)::text AS since FROM conference_notices WHERE status = 'published' ORDER BY since, id`;
  return withNotices(OWN_EVENTS, rows.map((r) => ({ ...r.event, since: r.since })));
}

export async function loadCalendar(now = new Date(), ours?: CalendarEvent[]): Promise<CalendarEvent[]> {
  const known = ours ?? await announced();
  const [row] = await sql<{ events: CalendarEvent[] }[]>`SELECT events FROM conference_sync`;
  const theirs = (row?.events ?? []).filter((e) => !known.some((o) => sameMeeting(o, e)));
  return [...known, ...theirs].filter((e) => isCurrent(e, now)).sort(byStart);
}

/** Meetings held in China over the past year whose next edition is not announced, in the order they came round. */
export function pastEditions(events: CalendarEvent[], now: Date): PastEdition[] {
  const today = beijingDate(now), latest = new Map<string, CalendarEvent>(), since = addDays(today, -370);
  for (const e of events) {
    const series = seriesOf(e.name), known = latest.get(series);
    if (e.type === "conference" && !e.off && heldInChina(e) && (!known || (e.start ?? "9999") > (known.start ?? "9999"))) latest.set(series, e);
  }
  const seen = [...latest.values()].flatMap((e): PastEdition[] => (e.start && !isCurrent(e, now)
    ? [{ name: e.name, start: e.start, end: e.end ?? e.start, city: e.city, url: e.url, submission: e.deadlines.findLast((d) => d.group === "submission")?.date ?? null }] : []));
  // The year before the site began to read notices, collected once.
  const before = held.editions.filter((e) => !latest.has(seriesOf(e.name)));
  return [...seen, ...before].filter((e) => e.start > since).sort((a, b) => a.start.localeCompare(b.start));
}

/** The page's two lists. */
export async function loadCalendarPage(now = new Date()): Promise<{ events: CalendarEvent[]; past: PastEdition[] }> {
  const known = await announced();
  return { events: await loadCalendar(now, known), past: pastEditions(known, now) };
}

const icsText = (s: string) => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\n");
const icsDay = (date: string) => date.replaceAll("-", "");

/** Lines longer than 75 bytes are folded (RFC 5545), never inside a character. */
function fold(line: string): string {
  const out: string[] = [];
  let part = "", size = 0;
  for (const c of line) {
    const bytes = Buffer.byteLength(c);
    if (size + bytes > 74) { out.push(part); part = " "; size = 1; }
    part += c; size += bytes;
  }
  return [...out, part].join("\r\n");
}

/** Every meeting, and every deadline as a day of its own, as an iCalendar subscription. */
export function calendarIcs(events: CalendarEvent[], filter: CalendarFilter): string {
  const host = new URL(siteUrl("/")).hostname, page = siteUrl("/calendar");
  const entry = (uid: string, e: CalendarEvent, summary: string, start: string, end: string, details: Array<string | false | undefined>, link: string) => [
    "BEGIN:VEVENT", `UID:${uid}@${host}`, `DTSTAMP:${icsDay(e.checkedOn)}T000000Z`,
    `DTSTART;VALUE=DATE:${icsDay(start)}`, `DTEND;VALUE=DATE:${icsDay(addDays(end, 1))}`,
    `SUMMARY:${icsText(summary)}`, `LOCATION:${icsText(placeOf(e))}`, `DESCRIPTION:${icsText(details.filter(Boolean).join("\n"))}`, `URL:${link.replace(/\s/g, "")}`,
    "TRANSP:TRANSPARENT", "END:VEVENT",
  ];
  const credit = (e: CalendarEvent) => (e.via === "notice" ? `自动摘自主办方 ${e.checkedOn} 的通知，以原文为准。` : `${e.via === "psybrain" ? "信息来自 PsyBrain，" : ""}核对于 ${e.checkedOn}，以官网为准。`);
  const deadline = (e: CalendarEvent, d: CalendarDeadline, i: number) => (d.date
    ? entry(`${e.id}-d-${d.group}-${icsDay(d.date)}-${i}`, e, `截止：${e.shortName || e.name} ${d.label}`, d.date, d.date, [titleOf(e), d.time && `截止时刻：${d.time}`, `官网：${d.sourceUrl}`, credit(e)], d.sourceUrl) : []);
  const name = `${SITE.name} 学术日历${filter === "all" ? "" : ` · ${CALENDAR_FILTER_LABELS[filter]}`}`;
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", `PRODID:-//${SITE.name}//Academic calendar//ZH`, "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(name)}`, "REFRESH-INTERVAL;VALUE=DURATION:PT12H", "X-PUBLISHED-TTL:PT12H",
    ...events.filter((e) => !e.off && inCalendarFilter(e, filter)).flatMap((e) => [
      ...(e.start ? entry(e.id, e, titleOf(e), e.start, e.end ?? e.start, [e.fullName, e.note, `官网：${e.url}`, credit(e), page], e.url) : []),
      ...e.deadlines.flatMap((d, i) => deadline(e, d, i)),
    ]),
    "END:VCALENDAR",
  ].map(fold).join("\r\n") + "\r\n";
}
