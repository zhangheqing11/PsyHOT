import type { CalendarEvent } from "@aihot/contracts/calendar";
import { SITE } from "@aihot/industry/site";
import type { Route } from "./+types/calendar";
import { adminGet } from "../../lib/admin.server";
import { useAdminAction } from "../../features/admin/action";
import { AdminPage, Badge, Button, Card, Empty, FilterChips, Pager, Time } from "../../features/admin/ui";

interface Notice {
  id: number;
  url: string;
  title: string;
  source: string;
  publisher: string | null;
  published_on: string;
  status: string;
  reason: string | null;
  event: CalendarEvent | null;
  updated_at: string;
}

interface Data {
  page: number;
  rows: Notice[];
  counts: Record<string, number>;
}

export async function loader({ request }: Route.LoaderArgs) {
  return adminGet<Data>(request, `/api/admin/calendar${new URL(request.url).search}`);
}

export const meta: Route.MetaFunction = () => [{ title: `学术日历 · ${SITE.name} 后台` }];

const STATUS: Record<string, string> = { published: "已发布", skipped: "没有收", withdrawn: "已撤下", new: "待读取", failed: "读取失败" };
const TONE: Record<string, "accent" | "warn" | "ok" | "muted" | "bad"> = { published: "ok", skipped: "muted", withdrawn: "warn", new: "accent", failed: "bad" };
const SOURCE: Record<string, string> = { cps: "中国心理学会", camh: "中国心理卫生协会", cns: "中国神经科学学会", elsevier: "爱思唯尔", search: "公众号搜索" };

function NoticeRow({ n }: { n: Notice }) {
  const { run, pending } = useAdminAction();
  const show = (shown: boolean) => run("POST", `/api/admin/calendar/${n.id}/shown`, { shown }, { label: "shown", success: shown ? "已恢复" : "已从日历撤下" });
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-ink-3">
          <Badge tone={TONE[n.status] ?? "muted"}>{STATUS[n.status] ?? n.status}</Badge>
          <span>{SOURCE[n.source] ?? n.source}{n.source === "search" && n.publisher && ` · ${n.publisher}`}</span>
          <span className="num">{n.published_on}</span>
          <Time at={n.updated_at} />
        </div>
        <a href={n.url} target="_blank" rel="noreferrer" className="mt-1 block text-[14px] text-ink hover:text-accent">{n.title}</a>
        {n.event && (
          <p className="mt-0.5 text-[12.5px] text-ink-3">
            {[n.event.start ? `${n.event.start} 至 ${n.event.end}` : n.event.when, n.event.city, ...n.event.deadlines.map((d) => `${d.label} ${d.date}`)].filter(Boolean).join("，")}
          </p>
        )}
        {n.reason && n.status !== "published" && <p className="mt-0.5 text-[12.5px] text-ink-4">{n.reason}</p>}
      </div>
      {n.status === "published" && <Button size="sm" busy={!!pending} onClick={() => show(false)}>撤下</Button>}
      {n.status === "withdrawn" && <Button size="sm" busy={!!pending} onClick={() => show(true)}>恢复</Button>}
    </li>
  );
}

export default function CalendarAdmin({ loaderData }: Route.ComponentProps) {
  const { rows, counts, page } = loaderData;
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return (
    <AdminPage title="学术日历" subtitle="自动找到的会议通知和处理结果，不需要审核。发错了可以撤下，之后不会再自动收录同一篇。">
      <div className="mb-4">
        <FilterChips param="status" options={[{ value: "", label: "全部", count: total }, ...Object.entries(STATUS).map(([k, v]) => ({ value: k, label: v, count: counts[k] ?? 0 }))]} />
      </div>
      <Card>{rows.length ? <ul className="divide-y divide-line-soft">{rows.map((n) => <NoticeRow key={n.id} n={n} />)}</ul> : <Empty>还没有记录</Empty>}</Card>
      <Pager page={page} hasMore={rows.length === 50} />
    </AdminPage>
  );
}
