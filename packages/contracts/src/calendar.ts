// The academic calendar (/calendar): conferences and summer schools. Dates are the official local calendar
// dates; what has closed is judged here, for the page, the API and the calendar subscription alike.
import { addDays, beijingDate } from "./time.ts";

export interface CalendarDeadline {
  group: "submission" | "attendance" | "application";
  label: string;
  /** null: only the opening day is announced. */
  date: string | null;
  opens?: string;
  /** The hour and zone when the organiser states them. */
  time?: string;
  sourceUrl: string;
}

export interface CalendarEvent {
  id: string;
  type: "conference" | "summer_school" | "competition";
  /** An acronym or a host; empty when the name says it all. */
  shortName: string;
  name: string;
  fullName: string;
  organizer: string | null;
  start: string | null;
  end: string | null;
  /** What is known of a date not announced to the day ("2027 年 11 月"). */
  when?: string;
  country: string | null;
  city: string | null;
  /** Attendance online as well (with a place), or only online (without). */
  online?: boolean;
  url: string;
  sourceUrl: string;
  /** The day someone last compared the entry with the organiser's page. */
  checkedOn: string;
  note?: string;
  deadlines: CalendarDeadline[];
  /** What it offers students: a forum of their own, and what they pay. */
  students?: { forum?: string; fee?: string };
  /** Called off, or put off with no new days yet; `start` and `end` are then the days it was to have. */
  off?: "cancelled" | "postponed";
  /** Read from PsyBrain's calendar, or by the site itself: from the organiser's notice of `checkedOn`, or from the
      meeting's own page as it stood that day. */
  via?: "psybrain" | "notice" | "page";
}

/** Last year's edition of a meeting whose next one is not announced: its own dates, no forecast. */
export interface PastEdition {
  name: string;
  start: string;
  end: string;
  city: string | null;
  url: string;
  /** When its call for papers closed. */
  submission: string | null;
}

export interface CalendarResponse {
  events: CalendarEvent[];
  past: PastEdition[];
  /** The moment "today" and the closing days are judged at. */
  asOf: string;
}

export const CALENDAR_FILTERS = ["all", "china", "abroad", "summer"] as const;
export type CalendarFilter = (typeof CALENDAR_FILTERS)[number];
export const CALENDAR_FILTER_LABELS: Record<CalendarFilter, string> = { all: "全部", china: "国内", abroad: "国外", summer: "暑期学校" };
export const isCalendarFilter = (v: unknown): v is CalendarFilter => CALENDAR_FILTERS.includes(v as CalendarFilter);

export const heldInChina = (e: CalendarEvent) => e.country?.startsWith("中国") ?? false;

export function inCalendarFilter(e: CalendarEvent, filter: CalendarFilter): boolean {
  if (filter === "summer") return e.type === "summer_school";
  if (filter === "china") return heldInChina(e);
  return filter === "all" || !heldInChina(e);
}

export function placeOf(e: CalendarEvent): string {
  const place = [e.country, e.city].filter(Boolean).join(" · ");
  if (!place) return e.online ? "线上" : "地点待公布";
  return e.online ? `${place}（可线上参加）` : place;
}

export const titleOf = (e: CalendarEvent) => (e.shortName ? `${e.shortName} ${e.name}` : e.name);

/**
 * A date abroad ends later than ours: organisers often mean "anywhere on Earth", which is 20:00 the next
 * day in Beijing. In China it ends at midnight.
 */
function closesAt(e: CalendarEvent, date: string): number {
  return heldInChina(e) ? Date.parse(`${addDays(date, 1)}T00:00:00+08:00`) : Date.parse(`${addDays(date, 1)}T20:00:00+08:00`);
}

export type DeadlineStatus = "closed" | "open" | "upcoming";

export function deadlineStatus(e: CalendarEvent, d: CalendarDeadline, now: Date): DeadlineStatus {
  if (d.date && now.getTime() >= closesAt(e, d.date)) return "closed";
  return d.opens && beijingDate(now) < d.opens ? "upcoming" : "open";
}

/** Days from today (Beijing) to the date; 0 while a date that has passed here is still open there. */
export function daysLeft(date: string, now: Date): number {
  return Math.max(0, Math.round((Date.parse(date) - Date.parse(beijingDate(now))) / 86400_000));
}

/** An event leaves the calendar when it is over; one without dates, when its year is. */
export function isCurrent(e: CalendarEvent, now: Date): boolean {
  if (e.end) return now.getTime() < closesAt(e, e.end);
  if (e.start) return now.getTime() < closesAt(e, e.start);
  const year = /\d{4}/.exec(e.when ?? e.id)?.[0];
  return !year || year >= beijingDate(now).slice(0, 4);
}

const GENERIC = /中国心理学会|中国心理卫生协会|中国神经科学学会|学术年会|学术会议|学术大会|学术研讨会|研讨会|专业委员会?|分会|年会|大会|会议|（筹）|\(筹\)|第[一二三四五六七八九十百\d]+[届次]|\d{4}年?度?|[\s“”"'《》·—\-]/g;

/** What is left of a meeting's name without the society, the edition and the year: the same for every edition. */
export const seriesOf = (name: string): string => name.replace(/(学术年会|学术会议|学术大会)(暨|——).*$/, "$1").replace(GENERIC, "").replace(/心理学?$/, "") || name;

const DIGITS = "零一二三四五六七八九";
/** 二十七 → 27; "27" as it is. */
export function numeral(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  const [, hundreds, tens, , ones] = /^(?:(.)百零?)?(?:(.?)(十))?(.?)$/.exec(s) ?? [];
  const n = (c: string | undefined) => (c ? Math.max(0, DIGITS.indexOf(c)) : 0);
  return n(hundreds) * 100 + (s.includes("十") ? (n(tens) || 1) * 10 : 0) + n(ones);
}

/** What a name says of which meeting it is; what it leaves out is null and speaks for nothing. */
export function identityOf(name: string) {
  const ordinal = /第([一二三四五六七八九十百零\d]+)[届次]/.exec(name)?.[1], years = name.match(/20\d\d/g);
  const annual = /年会/.test(name), seminar = /研讨会|论坛/.test(name);
  return {
    ordinal: ordinal ? numeral(ordinal) : null, year: years ? Number(years[0]) : null,
    society: /中国心理学会|中国心理卫生协会|中国神经科学学会/.exec(name)?.[0] ?? null, kind: annual === seminar ? null : annual ? "annual" : "seminar",
  };
}

/** Events in the order they take place, the undated last. */
export const byStart = (a: CalendarEvent, b: CalendarEvent) =>
  (a.start ?? "9999").localeCompare(b.start ?? "9999") || (a.end ?? "").localeCompare(b.end ?? "") || a.name.localeCompare(b.name, "zh");

export interface ComingDeadline { event: CalendarEvent; deadline: CalendarDeadline & { date: string } }

/** What closes within the given days, soonest first. */
export function comingDeadlines(events: CalendarEvent[], now: Date, days = 60): ComingDeadline[] {
  const until = addDays(beijingDate(now), days);
  return events.filter((e) => !e.off).flatMap((event) => event.deadlines
    .filter((d): d is CalendarDeadline & { date: string } => !!d.date && d.date <= until && deadlineStatus(event, d, now) !== "closed")
    .map((deadline) => ({ event, deadline })))
    .sort((a, b) => a.deadline.date.localeCompare(b.deadline.date) || byStart(a.event, b.event));
}
