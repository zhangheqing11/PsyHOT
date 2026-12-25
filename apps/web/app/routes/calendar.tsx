import { SITE } from "@aihot/industry/site";
import {
  CALENDAR_FILTERS, CALENDAR_FILTER_LABELS, comingDeadlines, daysLeft, deadlineStatus, inCalendarFilter, isCalendarFilter, placeOf,
  type CalendarEvent, type CalendarFilter, type CalendarResponse, type PastEdition,
} from "@aihot/contracts/calendar";
import { beijingDate, beijingWeekday, monthDay } from "@aihot/contracts/time";
import { useState } from "react";
import { Link, useLoaderData } from "react-router";
import { apiGet } from "../lib/api.server";
import { copyText } from "../lib/export";
import { pageMeta, siteUrl } from "../lib/seo";
import { Menu, MenuItem } from "../components/ui/Menu";
import { PillTabs } from "../components/ui/Tabs";
import { IconArrowUpRight, IconCalendar, IconChevronDown, IconCopy, IconDownload } from "../components/icons";

/** Rows of 近期截止 shown before the reader asks for the rest. */
const COMING_SHOWN = 6;

export async function loader({ request }: { request: Request }) {
  const show = new URL(request.url).searchParams.get("show");
  const data = await apiGet<CalendarResponse>("/api/site/calendar", { signal: request.signal });
  return { ...data, filter: (isCalendarFilter(show) ? show : "all") as CalendarFilter };
}

export function meta() {
  return pageMeta({
    title: "学术日历", path: "/calendar", image: "/og/pages/calendar.png",
    description: `${SITE.subject}会议和暑期学校的会期、地点、投稿和注册截止时间，对照官网整理，可订阅到手机日历。`,
  });
}

export function headers() {
  return { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" };
}

const hrefOf = (filter: CalendarFilter) => (filter === "all" ? "/calendar" : `/calendar?show=${filter}`);

/** "3月11日–13日", "6月30日–7月3日". */
function days(start: string, end: string | null): string {
  if (!end || end === start) return monthDay(start);
  return `${monthDay(start)}–${end.slice(0, 7) === start.slice(0, 7) ? `${Number(end.slice(8))}日` : monthDay(end)}`;
}

function period(e: CalendarEvent): string {
  if (e.off) return e.start ? `原定 ${days(e.start, e.end)}` : e.when ? `原定 ${e.when}` : "";
  if (!e.start) return e.when ? `${e.when}，具体日期待公布` : "日期待公布";
  return days(e.start, e.end);
}

const OFF_LABEL = { cancelled: "已取消", postponed: "已延期，新日期待公布" } as const;
const TYPE_LABEL = { conference: null, summer_school: "暑期学校", competition: "学生竞赛" } as const;

function Subscribe({ filter }: { filter: CalendarFilter }) {
  const [copied, setCopied] = useState(false);
  const address = `${siteUrl()}/calendar.ics${filter === "all" ? "" : `?show=${filter}`}`;
  const name = filter === "all" ? "订阅到日历" : `订阅“${CALENDAR_FILTER_LABELS[filter]}”到日历`;
  return (
    <div className="flex items-center gap-2.5">
      <Menu
        align="left"
        label={name}
        triggerClassName="h-9 gap-1.5 border border-line-strong px-3.5 text-[13px] font-medium !rounded-full"
        trigger={<><IconCalendar size={15} /> {name} <IconChevronDown size={14} /></>}
      >
        {(close) => (
          <>
            <MenuItem icon={<IconCalendar size={15} />} href={address.replace(/^https?:/, "webcal:")} onSelect={close}>打开日历 App 订阅</MenuItem>
            <MenuItem icon={<IconCopy size={15} />} onSelect={async () => { close(); setCopied(await copyText({ text: address })); }}>复制订阅地址</MenuItem>
            <MenuItem icon={<IconDownload size={15} />} href={address} download onSelect={close}>下载日历文件</MenuItem>
          </>
        )}
      </Menu>
      <span role="status" className="text-[12.5px] text-ink-3">{copied && "地址已复制，在日历 App 里选“添加订阅日历”后粘贴"}</span>
    </div>
  );
}

function Coming({ events, now }: { events: CalendarEvent[]; now: Date }) {
  const [all, setAll] = useState(false);
  const rows = comingDeadlines(events, now);
  const today = beijingDate(now);
  if (rows.length === 0) return null;
  return (
    <section aria-labelledby="coming" className="pt-6">
      <h2 id="coming" className="text-[15px] font-bold text-ink">近期截止 <span className="ml-1 text-[12px] font-normal text-ink-4">未来 60 天</span></h2>
      <ul className="card mt-3 divide-y divide-line-soft overflow-hidden">
        {rows.slice(0, all ? undefined : COMING_SHOWN).map(({ event, deadline }) => {
          const days = daysLeft(deadline.date, now);
          const left = deadline.date < today ? "当地可能已截止" : days === 0 ? "今天截止" : <>还有 <span className="num">{days}</span> 天</>;
          const tone = days <= 7 ? "font-medium text-hot" : "text-ink-3";
          return (
            <li key={`${event.id}-${deadline.label}-${deadline.date}`}>
              <a href={`#${event.id}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 px-4 py-3 transition-colors hover:bg-bg-sunk sm:grid-cols-[152px_minmax(0,1fr)_auto]">
                <span className="order-2 whitespace-nowrap text-right text-[13px] leading-[1.6] text-ink-2 sm:order-none sm:text-left">
                  <span className="num">{monthDay(deadline.date, today)}</span> <span className="hidden text-ink-4 sm:inline">{beijingWeekday(deadline.date).replace("星期", "周")}</span>
                  <span className={`block text-[12.5px] sm:hidden ${tone}`}>{left}</span>
                </span>
                <span className="min-w-0 text-[14px] leading-[1.6] text-ink">
                  {event.shortName && <span className="font-semibold">{event.shortName} </span>}
                  <span className={event.shortName ? "text-ink-2" : "font-semibold"}>{event.name}</span>{" "}
                  <span className="block text-[13px] text-ink-3 sm:ml-1 sm:inline sm:text-[14px]">{deadline.label}</span>
                </span>
                <span className={`hidden text-[12.5px] sm:inline ${tone}`}>{left}</span>
              </a>
            </li>
          );
        })}
      </ul>
      {rows.length > COMING_SHOWN && (
        <button type="button" onClick={() => setAll(!all)} aria-expanded={all} className="mt-2.5 text-[12.5px] font-medium text-accent hover:text-accent-ink">
          {all ? "收起" : <>展开其余 <span className="num">{rows.length - COMING_SHOWN}</span> 条</>}
        </button>
      )}
    </section>
  );
}

const GROUP_CLOSED = { submission: "投稿已截止", attendance: "注册已截止", application: "申请已截止" } as const;

function Deadlines({ event, now }: { event: CalendarEvent; now: Date }) {
  const today = beijingDate(now);
  const rows = event.deadlines.map((d) => ({ ...d, status: deadlineStatus(event, d, now) }));
  const current = rows.filter((d) => d.status !== "closed");
  // A kind of deadline that has passed altogether is worth one word, not its dates.
  const over = (["submission", "attendance", "application"] as const).filter((g) => rows.some((d) => d.group === g) && !current.some((d) => d.group === g));
  if (rows.length === 0) return <p className="mt-2 text-[13px] text-ink-4">{event.type === "summer_school" ? "没有公布申请截止日期" : "投稿和注册时间待公布"}</p>;
  return (
    <ul className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ink-2">
      {current.map((d) => (
        <li key={`${d.label}-${d.date}`}>
          <a href={d.sourceUrl} target="_blank" rel="noopener noreferrer" title={d.time} className="hover:text-accent">
            {d.label}{" "}
            <span className="num text-ink-3">
              {d.status === "upcoming" && `${monthDay(d.opens!, today)}开放`}
              {d.status === "upcoming" && d.date && "，"}
              {d.date ? `${monthDay(d.date, today)}截止` : d.status === "open" && "已开放，截止待公布"}
            </span>
          </a>
        </li>
      ))}
      {over.map((g) => <li key={g} className="text-ink-4">{GROUP_CLOSED[g]}</li>)}
    </ul>
  );
}

function Entry({ event, now }: { event: CalendarEvent; now: Date }) {
  return (
    <li id={event.id} className="scroll-mt-20 px-4 py-4 transition-colors target:bg-accent-soft lg:px-5">
      <div className="grid gap-x-5 sm:grid-cols-[136px_minmax(0,1fr)]">
        <div className="num text-[13px] font-medium leading-[1.7] text-accent sm:pt-px">{period(event)}</div>
        <div className="min-w-0">
          <h3 className="text-[15.5px] font-semibold leading-[1.55] text-ink">
            <a href={event.url} target="_blank" rel="noopener noreferrer" className="hover:text-accent">
              {event.shortName && <>{event.shortName} </>}
              <span className={event.shortName ? "font-normal" : undefined}>{event.name}</span>
            </a>
            {event.off && <span className="ml-2 text-[12.5px] font-medium text-hot">{OFF_LABEL[event.off]}</span>}
            {TYPE_LABEL[event.type] && <span className="ml-2 inline-block rounded-mark bg-bg-sunk px-1.5 text-[11.5px] font-normal leading-[1.7] text-ink-3">{TYPE_LABEL[event.type]}</span>}
          </h3>
          <p className="mt-0.5 text-[13px] text-ink-3">{placeOf(event)}</p>
          {!event.off && <Deadlines event={event} now={now} />}
          {event.students && (
            <p className="mt-1.5 text-[13px] leading-[1.7] text-ink-2">
              {[event.students.forum && `设${event.students.forum}`, event.students.fee && `学生注册费：${event.students.fee}`].filter(Boolean).join("；")}
            </p>
          )}
          {event.note && <p className="mt-1.5 text-[12.5px] leading-[1.7] text-ink-4">{event.note}</p>}
          <p className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[12px] text-ink-4">
            <a href={event.sourceUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 hover:text-accent">{event.via === "notice" ? "通知原文" : "官网"} <IconArrowUpRight size={12} /></a>
            <span>{event.via === "notice" ? <>自动摘自 <span className="num">{monthDay(event.checkedOn, beijingDate(now))}</span>的通知</> : <><span className="num">{monthDay(event.checkedOn, beijingDate(now))}</span>{event.via === "page" ? "自动对照官网" : "核对"}</>}</span>
            {event.via === "psybrain" && (
              <a href="https://psybrain.com.cn/conferences?utm_source=psyhot&utm_medium=referral&utm_content=calendar" target="_blank" rel="noopener" className="inline-flex items-center gap-0.5 text-psybrain hover:underline">
                来自 PsyBrain <IconArrowUpRight size={12} />
              </a>
            )}
          </p>
        </div>
      </div>
    </li>
  );
}

/** Last year's dates, for planning ahead: marked as such, never as this year's. */
function Past({ rows }: { rows: PastEdition[] }) {
  return (
    <section aria-labelledby="past" className="pt-9">
      <h2 id="past" className="text-[15px] font-bold text-ink">往年开过，下一届待公布</h2>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-4">下面是上一届的日期，供提前准备参考。下一届可能改期，公布后会移到上面。</p>
      <ul className="card mt-3 divide-y divide-line-soft overflow-hidden">
        {rows.map((e) => (
          <li key={e.url}>
            <a href={e.url} target="_blank" rel="noopener noreferrer" className="grid gap-x-5 px-4 py-3 transition-colors hover:bg-bg-sunk sm:grid-cols-[164px_minmax(0,1fr)] lg:px-5">
              <span className="num text-[13px] leading-[1.7] text-ink-4">{Number(e.start.slice(0, 4))}年{days(e.start, e.end)}</span>
              <span className="min-w-0 text-[14px] leading-[1.6] text-ink-2">
                {e.name}
                <span className="block text-[12.5px] text-ink-4">{[e.city, e.submission && `上届投稿 ${monthDay(e.submission)}截止`].filter(Boolean).join("，")}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function CalendarPage() {
  const { events, past, asOf, filter } = useLoaderData<typeof loader>();
  // The server's moment, so that both renderings agree.
  const now = new Date(asOf);
  const shown = events.filter((e) => inCalendarFilter(e, filter));
  const months = new Map<string, CalendarEvent[]>();
  for (const e of shown) {
    const month = e.start ? `${e.start.slice(0, 4)} 年 ${Number(e.start.slice(5, 7))} 月` : "日期待公布";
    months.set(month, [...(months.get(month) ?? []), e]);
  }
  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-12">
      <header className="pt-5 lg:pt-1">
        <h1 className="text-[24px] font-semibold leading-[1.3] text-ink">学术日历</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-3">{SITE.subject}会议、暑期学校和学生竞赛，日期来自主办方官网和通知。国外的截止日期是当地日期，不是北京时间；请以官网为准，提前提交。</p>
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
          <PillTabs
            size="sm" layoutId="calendar-filter" label="筛选" active={filter}
            items={CALENDAR_FILTERS.map((key) => ({ key, label: CALENDAR_FILTER_LABELS[key], to: hrefOf(key), replace: true }))}
          />
          <Subscribe filter={filter} />
        </div>
      </header>
      <Coming key={filter} events={shown} now={now} />
      {[...months].map(([month, list]) => (
        <section key={month} aria-label={month} className="pt-7">
          <h2 className="num text-[15px] font-bold text-ink">{month}</h2>
          <ul className="card mt-3 divide-y divide-line-soft overflow-hidden">{list.map((e) => <Entry key={e.id} event={e} now={now} />)}</ul>
        </section>
      ))}
      {shown.length === 0 && <p className="pt-10 text-center text-[13px] text-ink-3">暂时没有已公布的会议。</p>}
      {(filter === "all" || filter === "china") && past.length > 0 && <Past rows={past} />}
      <p className="mt-6 text-[12.5px] leading-relaxed text-ink-4">
        日期有变动，或者想补充会议？<Link to="/feedback" className="text-accent hover:underline">告诉我们</Link>
      </p>
    </div>
  );
}
