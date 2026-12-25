// Reads one conference notice into a calendar entry. No one looks at it afterwards, so the model decides nothing by
// itself: it first sorts the notice (topic, purpose, host, call for papers) and the rules here say what is taken
// (judge), then it copies the dates with the words they stand in, and each has to be found in the notice (checkNotice).
import { z } from "zod";
import type { CalendarDeadline, CalendarEvent } from "@aihot/contracts/calendar";
import { addDays, isValidDate } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { daysNamed } from "../lib/date-text.ts";
import { modelFor } from "./models.ts";
import { promptText, promptVersion } from "./prompts.ts";

const PROMPT = "conference-notice", REVIEW = "conference-review";
/** A detail that runs too long is left out rather than costing the whole meeting; a quote is cut. */
const text = (max: number) => z.string().trim().nullish().transform((v) => (v && v.length <= max ? v : null));
const quote = z.string().trim().nullish().transform((v) => v?.slice(0, 400) || null);
const day = z.string().trim().nullish().transform((v) => v?.slice(0, 10) || null);

export const NoticeReading = z.object({
  kind: z.enum(["academic_meeting", "summer_school", "student_competition", "other"]),
  // What the notice does to a meeting announced before: new days, no days yet, called off, or a deadline put back.
  change: z.enum(["none", "moved", "postponed", "cancelled", "deadline"]).nullish().transform((v) => v ?? "none"),
  name: z.string().trim().max(200), short_name: text(30), organizer: text(300),
  start: day, end: day, when: text(60), date_quote: quote,
  country: text(40), city: text(40), online: z.boolean().nullish().transform((v) => v ?? false),
  deadlines: z.array(z.object({ group: z.enum(["submission", "attendance", "application"]), label: z.string().trim().min(1).transform((v) => v.slice(0, 30)), date: day, quote })).transform((v) => v.slice(0, 12)),
  student_forum: text(40), student_fee: text(80), url: text(300),
});
export type NoticeReading = z.infer<typeof NoticeReading>;

export const NoticeReview = z.object({
  topic: z.enum(["psychology", "cognition", "mental_health", "neurobiology", "other"]),
  purpose: z.enum(["research", "student_program", "practice", "training", "other"]),
  host: z.enum(["national_society", "university", "institute", "journal", "local_association", "company", "unknown"]),
  host_quote: quote, call_quote: quote, agent: z.boolean(), pay_to_publish: z.boolean(), reason: quote,
});
export type NoticeReview = z.infer<typeof NoticeReview>;

export interface Notice {
  title: string;
  publisher: string | null;
  publishedOn: string;
  url: string;
  text: string;
  /** Found by searching WeChat, where anyone may have written it. */
  open?: boolean;
}

const TYPES = { academic_meeting: "conference", summer_school: "summer_school", student_competition: "competition" } as const;

/** Letters and digits only: a quote may differ from the notice in spaces, line breaks and punctuation width. */
const bare = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const numbers = (s: string) => (s.normalize("NFKC").match(/\d+/g) ?? []).map(Number);
const HOST = /大学|学院|学会|协会|研究院|研究所|研究会|科学院|委员会|医院|出版社|杂志|学报|期刊|编辑部|universit|institute|society|association|academy|college|hospital/i;
/** A meeting put off or called off. "如因故取消参会" and "投稿延期" are neither. */
const putOff = (notice: Pick<Notice, "title" | "text">) => (/取消|延期|推迟|改期|暂缓|停办/.test(notice.title) && !/投稿|征文|截止|报名|注册|提交/.test(notice.title))
  || /原定于(?![^。；]{0,20}截止)|决定(取消|延期|推迟|暂缓)/.test(notice.text.replace(/\s+/g, ""));
/** Said of the meeting somewhere, once what holds only if someone cannot come is left aside. */
const saysOff = (notice: Pick<Notice, "title" | "text">) => /取消|延期|推迟|改期|暂缓|停办|cancell?ed|postponed/i.test(`${notice.title}\n${notice.text}`.replace(/\s+/g, "").replace(/(如|若|因故|不可|不得|无法)[^。；，,]*?(取消|延期|推迟)[^。；，,]*/g, (m) => (/^因故(取消|延期|推迟)(?!参会|参加|报名|注册)/.test(m) ? m : "")));
/** A day an author waits for, not one to be met. */
const NOT_CLOSING = /录用|录取|审稿|评审结果|退费|退款|入住|报到/;
const CLOSING = /截止|截至|前|止|为期|deadline|due|until|\bby\b/i;

/** The words stand in the notice and name that very day: the year too, or null when they leave it out. */
function yearIn(date: string, words: string | null, body: string): { year: number | null } | null {
  if (!words || !body.includes(bare(words))) return null;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const days = daysNamed(words).filter((n) => n.month === m && n.day === d);
  return days.find((n) => n.year === y) ?? days.find((n) => n.year === null) ?? null;
}

const inYear = (year: number, date: string) => `${year}${date.slice(4)}`;

/** Why a notice is not taken, or null. A local association's meeting has to ask for research to be one. */
export function judge(r: NoticeReview, notice: Pick<Notice, "text" | "open">): string | null {
  const why = (fault: string) => (r.reason ? `${fault}（${r.reason}）` : fault);
  if (r.topic === "neurobiology" || r.topic === "other") return why("主题不属于心理学及相关领域");
  if (r.purpose !== "research" && r.purpose !== "student_program") return why("不是以交流研究为主");
  if (r.host === "company" || r.host === "unknown") return why("主办方不是学会、高校、科研机构或期刊");
  if (notice.open && !(r.host_quote && HOST.test(r.host_quote) && bare(notice.text).includes(bare(r.host_quote)))) return why("正文里找不到写明主办单位的原句");
  if (r.agent) return why("中介代为组团或报名，不是主办方的通知");
  if (r.pay_to_publish) return why("以论文发表和检索为卖点");
  if (r.host === "local_association" && !(r.call_quote && bare(notice.text).includes(bare(r.call_quote)))) return why("地方协会的活动，没有公开征集研究");
  return null;
}

export type NoticeResult = { event: Omit<CalendarEvent, "id">; problems: [] } | { event: null; problems: string[]; final: boolean };

/** The meeting's site as the notice gives it. A questionnaire is where one signs up, not where one reads about it. */
function pageIn(address: string | null, body: string): string | null {
  if (!address || /[\s\p{Cc}]/u.test(address) || !body.includes(address) || /wjx\.|jinshuju|docs\.qq|wenjuan|weixin\.qq/.test(address) || !URL.canParse(address)) return null;
  const url = new URL(address);
  return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
}

/** The calendar entry a reading makes, or why it makes none. `final`: a judgement, not a slip another reading may mend. */
export function checkNotice(r: NoticeReading, notice: Notice): NoticeResult {
  const no = (...problems: string[]): NoticeResult => ({ event: null, problems, final: true });
  if (r.kind === "other") return no("不是学术会议、暑期学校或学生竞赛");

  const body = bare(`${notice.title}\n${notice.text}`), problems: string[] = [];
  const type = TYPES[r.kind], foreign = !/\p{Script=Han}/u.test(notice.title);
  const off = r.change === "cancelled" || r.change === "postponed" ? r.change : null;
  // Such a notice speaks of a meeting already in the calendar and need not repeat its days.
  const partial = off !== null || r.change === "deadline";
  if (r.change === "none" && putOff(notice)) problems.push("通知提到会议取消或改期，change 却是 none");
  if (off && !saysOff(notice)) problems.push("原文没有说会议取消或延期");
  if (r.name.length < 4 || (!foreign && !body.includes(bare(r.name)))) problems.push(`名称“${r.name}”与原文不一致`);
  let start = off ? null : r.start, end = off ? null : r.end ?? r.start;
  if (start && end) {
    const from = yearIn(start, r.date_quote, body), to = yearIn(end, r.date_quote, body);
    if (!isValidDate(start) || !isValidDate(end) || start > end) problems.push(`会期 ${start} 至 ${end} 不成立`);
    else if (!from || !to) problems.push(`会期 ${start} 至 ${end} 在原文里找不到依据`);
    else {
      // Without a year in the words it is the first such day after the notice.
      if (from.year === null) {
        const year = Number(notice.publishedOn.slice(0, 4)), first = inYear(year, start) >= notice.publishedOn ? year : year + 1;
        end = inYear(first + Number(end.slice(0, 4)) - Number(start.slice(0, 4)), end);
        start = inYear(first, start);
      }
      if (start < notice.publishedOn || start > addDays(notice.publishedOn, 550)) problems.push(`会期 ${start} 与通知日期 ${notice.publishedOn} 对不上`);
      if (type === "conference" && end > addDays(start, 10)) problems.push("会期超过十天");
    }
  } else if (!partial && (!r.when || !/20\d\d/.test(r.when) || !body.includes(bare(r.when)))) problems.push("没有写明会期");
  if (!foreign && r.city && !body.includes(bare(r.city))) problems.push(`城市“${r.city}”没有出现在原文里`);
  if (!r.city && !r.online && type === "conference" && !partial) problems.push("没有写明地点");

  const deadlines = off ? [] : r.deadlines.flatMap((d): CalendarDeadline[] => {
    if (!d.date) return [];
    const said = isValidDate(d.date) ? yearIn(d.date, d.quote, body) : null;
    if (!said) { problems.push(`${d.label}截止 ${d.date} 在原文里找不到依据`); return []; }
    let date = d.date;
    // Without a year it is the last such day before the meeting ends, or the first after the notice.
    if (said.year === null) {
      const years = [-1, 0, 1, 2].map((n) => inYear(Number(notice.publishedOn.slice(0, 4)) + n, d.date!));
      date = (end ? years.findLast((y) => y <= end!) : years.find((y) => y >= notice.publishedOn)) ?? date;
    }
    if (!isValidDate(date) || (end && date > end) || date < addDays(notice.publishedOn, -200)) problems.push(`${d.label}截止 ${date} 与会期对不上`);
    else if ((NOT_CLOSING.test(d.quote!) && !/截止|截至|deadline|提交|投稿|报名|注册|缴/i.test(d.quote!)) || (start && date >= start && !CLOSING.test(d.quote!))) problems.push(`${d.label} ${date} 的原文说的不是截止日期`);
    else return [{ group: d.group, label: d.label.replace(/截止(日期|时间)?$/, "") || "投稿", date, sourceUrl: notice.url }];
    return [];
  }).sort((a, b) => a.date!.localeCompare(b.date!));
  if (r.change === "deadline" ? deadlines.length === 0 : !off && !start && deadlines.length === 0) problems.push("会期和截止日期都没有公布");
  if (problems.length) return { event: null, problems, final: false };

  // What cannot be found in the notice is left out rather than refused: a reader loses a detail, not the meeting.
  const forum = r.student_forum && body.includes(bare(r.student_forum)) ? r.student_forum : null;
  const known = new Set(numbers(notice.text));
  const fee = r.student_fee && numbers(r.student_fee).length > 0 && numbers(r.student_fee).every((n) => known.has(n)) ? r.student_fee : null;
  const site = notice.open ? null : pageIn(r.url, notice.text);
  const organizer = r.organizer && r.organizer.split("、").every((o) => body.includes(bare(o))) ? r.organizer : notice.publisher;
  return {
    event: {
      type, shortName: foreign ? r.short_name ?? "" : "", name: r.name, fullName: foreign ? notice.title : r.name, organizer,
      start, end, ...(start || partial || !r.when ? {} : { when: r.when.split(/[，,。；]/)[0]!.replace(/(举行|举办|召开)$/, "") }), ...(off ? { off } : {}),
      country: r.country ?? (foreign ? null : "中国"), city: r.city, ...(r.online ? { online: true } : {}),
      url: site ?? notice.url, sourceUrl: notice.url, checkedOn: notice.publishedOn, deadlines,
      ...(forum || fee ? { students: { ...(forum ? { forum } : {}), ...(fee ? { fee } : {}) } } : {}), via: "notice",
    },
    problems: [],
  };
}

/** Reads a notice; an answer the notice does not bear out is asked for once more, with what was wrong with it. */
export async function readNotice(notice: Notice): Promise<NoticeResult> {
  const input = `标题：${notice.title}\n发布方：${notice.publisher ?? "未知"}\n发布日期：${notice.publishedOn}\n\n正文：\n${notice.text.slice(0, 12_000)}`;
  const ask = async <S extends z.ZodType>(capability: "conference" | "conferenceReview", prompt: string, purpose: string, schema: S, user: string) => {
    const answer = await chatJson({
      model: await modelFor(capability), purpose, subject: `conference:${notice.url.slice(0, 180)}`, promptVersion: promptVersion(prompt),
      system: promptText(prompt), user, schema, temperature: 0, maxTokens: 2000,
    });
    await completeReceipt(sql, answer.receiptId);
    return answer.data;
  };
  const refused = judge(await ask("conferenceReview", REVIEW, "conference_review", NoticeReview, input), notice);
  if (refused) return { event: null, problems: [refused], final: true };
  let result: NoticeResult | null = null;
  for (let turn = 0; turn < 2; turn++) {
    const wrong = result?.problems.length ? `\n\n上一次抽取有这些问题，请对照正文重新抽取，正文没写的填 null：\n${result.problems.join("\n")}` : "";
    result = checkNotice(await ask("conference", PROMPT, "conference_notice", NoticeReading, input + wrong), notice);
    if (result.event || result.final) break;
  }
  return result!;
}
