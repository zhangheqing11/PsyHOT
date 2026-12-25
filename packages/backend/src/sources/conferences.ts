// PsyBrain's conference calendar, read once a day from its public API (docs/calendar.md). It is kept as one
// snapshot and shown beside our own list (industry/conferences.json); admissions are left out.
import { z } from "zod";
import type { CalendarDeadline, CalendarEvent } from "@aihot/contracts/calendar";
import { isValidDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { guardedFetch } from "../lib/http-fetch.ts";
import { PSYBRAIN_URL } from "../publication/psybrain.ts";

const Day = z.string().refine(isValidDate);
const Page = z.url({ protocol: /^https?$/ });

const Edition = z.object({
  id: z.number().int(), entryType: z.enum(["conference", "summer_school"]),
  shortName: z.string().min(1).max(60), nameZh: z.string().min(1).max(200).nullable(), fullName: z.string().min(1).max(300), organizer: z.string().max(300).nullable(),
  startDate: Day.nullable(), endDate: Day.nullable(), year: z.number().int(),
  country: z.string().max(40).nullable(), city: z.string().max(40).nullable(), format: z.enum(["in_person", "hybrid", "online"]),
  website: Page.nullable(), editionUrl: Page.nullable(), sourceUrl: Page, checkedAt: z.iso.datetime(), note: z.string().max(1000).nullable(),
  deadlines: z.array(z.object({
    kind: z.string(), label: z.string().max(40).nullable(), opensOn: Day.nullable(), date: Day.nullable(), timeNote: z.string().max(200).nullable(), sourceUrl: Page,
  })),
});

const KINDS: Record<string, [CalendarDeadline["group"], string]> = {
  symposium: ["submission", "专题研讨投稿"], submission: ["submission", "投稿"], abstract: ["submission", "摘要投稿"], oral: ["submission", "口头报告投稿"],
  poster: ["submission", "海报投稿"], roundtable: ["submission", "圆桌投稿"], forum: ["submission", "论坛投稿"], paper: ["submission", "全文投稿"], late_breaking: ["submission", "最新研究投稿"],
  early_bird: ["attendance", "早鸟注册"], registration: ["attendance", "注册"], presenter_registration: ["attendance", "报告人注册"],
  school_apply: ["application", "申请"], scholarship: ["application", "奖学金申请"], application: ["application", "申请"],
};

export function eventFromPsyBrain(raw: unknown): CalendarEvent | null {
  const parsed = Edition.safeParse(raw);
  if (!parsed.success) return null;
  const e = parsed.data;
  const deadlines = e.deadlines.flatMap((d): CalendarDeadline[] => {
    const kind = KINDS[d.kind];
    if (!kind || (!d.date && !d.opensOn)) return [];
    const own = d.label ? (kind[0] === "submission" && !/投稿|征稿/.test(d.label) ? `${d.label}投稿` : d.label) : kind[1];
    return [{ group: kind[0], label: own, date: d.date, ...(d.opensOn ? { opens: d.opensOn } : {}), ...(d.timeNote ? { time: d.timeNote } : {}), sourceUrl: d.sourceUrl }];
  }).sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
  // A Chinese short form only repeats the name; an acronym is what people search for.
  const acronym = e.nameZh && !/\p{Script=Han}/u.test(e.shortName) ? e.shortName : "";
  return {
    id: `psybrain-${e.id}`, type: e.entryType, shortName: acronym, name: e.nameZh ?? e.shortName, fullName: e.fullName, organizer: e.organizer,
    start: e.startDate, end: e.endDate, ...(e.startDate ? {} : { when: `${e.year} 年` }), country: e.country, city: e.city, ...(e.format === "in_person" ? {} : { online: true }),
    url: e.editionUrl ?? e.website ?? e.sourceUrl, sourceUrl: e.sourceUrl, checkedOn: e.checkedAt.slice(0, 10), ...(e.note ? { note: e.note } : {}), deadlines, via: "psybrain",
  };
}

export async function syncPsyBrainConferences(): Promise<{ kept: number; refused: number }> {
  const url = `${process.env.PSYBRAIN_API_URL ?? PSYBRAIN_URL}/api/v1/conferences?scope=all&months=12`;
  const response = await guardedFetch(url, { timeoutMs: 30_000, maxRedirects: 0, headers: { accept: "application/json" } });
  if (response.status !== 200) throw new Error(`PsyBrain HTTP ${response.status} (conferences)`);
  const { editions } = z.object({ schemaVersion: z.literal(1), editions: z.array(z.looseObject({ entryType: z.string() })) }).parse(JSON.parse(response.text()));
  const wanted = editions.filter((e) => e.entryType === "conference" || e.entryType === "summer_school");
  const events = wanted.map(eventFromPsyBrain).filter((e) => e !== null);
  // An empty or unreadable answer is a fault there, not a year without conferences.
  if (events.length === 0) throw new Error(`PsyBrain conferences: none of ${editions.length} entries readable`);
  await sql`UPDATE conference_sync SET events = ${sql.json(events as never)}, synced_at = now()`;
  return { kept: events.length, refused: wanted.length - events.length };
}
