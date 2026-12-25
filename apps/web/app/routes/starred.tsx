import { SITE } from "@aihot/industry/site";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { apaHtml, apaText, sortedForList, toBibtex, toRis, type CitationRecord } from "@aihot/contracts/citation";
import { Menu, MenuItem } from "../components/ui/Menu";
import { BIBTEX_TYPE, copyText, downloadText, RIS_TYPE } from "../lib/export";
import { Presence } from "../components/ui/Presence";
import { pageMeta } from "../lib/seo";
import { exportBundle, importBundle, removeStar, useStarred, type ImportReport } from "../lib/local-state";
import { fullDateTime, shortSourceName } from "../lib/format";
import { IconBookmark, IconCopy, IconDownload, IconClose } from "../components/icons";

/** Shared caches may keep this page for five minutes. */
export function headers() {
  return { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" };
}

export function meta() {
  return pageMeta({ title: "我的收藏", description: `保存在这台设备上的 ${SITE.name} 收藏。`, path: "/starred", noindex: true });
}

function reportText(r: ImportReport): string {
  const parts = [`新增收藏 ${r.starredAdded} 条`, `已读记录 ${r.readAdded} 条`];
  if (r.starredSkipped || r.readSkipped) parts.push(`超出上限或格式不对而跳过 ${r.starredSkipped + r.readSkipped} 条`);
  if (r.themeApplied) parts.push("已沿用导入的主题");
  if (r.readFailed) parts.push("已读记录没能保存（浏览器存储已满或不可用）");
  return parts.join("，");
}


export default function StarredPage() {
  const starred = useStarred();
  const [mounted, setMounted] = useState(false);
  const [availability, setAvailability] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => setMounted(true), []);

  const starredIds = starred.map((s) => s.id).join(",");
  useEffect(() => {
    if (!mounted || !starredIds) return;
    const controller = new AbortController();
    fetch(`/api/site/items/availability?ids=${encodeURIComponent(starredIds)}`, { signal: controller.signal })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => { if (!controller.signal.aborted) setAvailability(data); })
      .catch(() => {});
    return () => controller.abort();
  }, [mounted, starredIds]);

  const today = () => new Date().toISOString().slice(0, 10);
  const doExport = () => downloadText(`${SITE.mcpPrefix}-local-data-${today()}.json`, JSON.stringify(exportBundle(), null, 2), "application/json");

  const starredCitations = async (): Promise<CitationRecord[]> => {
    const found: Record<string, CitationRecord> = {};
    const ids = starred.map((s) => s.id);
    // A few requests, so that the address of a long list stays within what servers accept.
    for (let i = 0; i < ids.length; i += 100) {
      const response = await fetch(`/api/site/items/citations?ids=${encodeURIComponent(ids.slice(i, i + 100).join(","))}`);
      if (!response.ok) throw new Error();
      Object.assign(found, await response.json());
    }
    return ids.flatMap((id) => found[id] ?? []);
  };

  const cite = async (format: "ris" | "bibtex" | "apa") => {
    try {
      const pending = starredCitations();
      const copying = format === "apa" && copyText(pending.then((records) => {
        if (records.length === 0) throw new Error();
        const list = sortedForList(records);
        return { text: list.map(apaText).join("\n\n"), html: list.map((r) => `<p>${apaHtml(r)}</p>`).join("") };
      }));
      const records = await pending;
      const left = starred.length - records.length;
      if (records.length === 0) return setNotice({ kind: "error", text: "收藏里还没有能导出引用的论文。" });
      if (format === "ris") downloadText(`${SITE.mcpPrefix}-citations-${today()}.ris`, toRis(records), RIS_TYPE);
      else if (format === "bibtex") downloadText(`${SITE.mcpPrefix}-citations-${today()}.bib`, toBibtex(records), BIBTEX_TYPE);
      else if (!await copying) throw new Error();
      setNotice({ kind: "ok", text: `已${format === "apa" ? "复制" : "导出"} ${records.length} 篇论文的引用${left > 0 ? `；另有 ${left} 条不是论文或暂无完整书目信息，没有包含` : ""}。` });
    } catch {
      setNotice({ kind: "error", text: "没能导出引用，请稍后再试。" });
    }
  };

  const doImport = async (file: File | undefined) => {
    if (!file) return;
    try {
      const report = importBundle(await file.text());
      setNotice({ kind: report.readFailed ? "error" : "ok", text: `导入完成：${reportText(report)}` });
    } catch (e) {
      setNotice({ kind: "error", text: e instanceof Error ? e.message : "导入失败" });
    }
  };

  const action = "text-[12.5px] text-ink-3 transition-colors hover:text-accent";
  return (
    <div className="pb-12">
      <header className="flex flex-col gap-2 pb-4 pt-5 sm:flex-row sm:items-start sm:justify-between lg:pt-1">
        <div>
          <h1 className="text-[24px] font-semibold leading-[1.3] text-ink">收藏</h1>
          <p className="mt-1.5 text-[13px] text-ink-3">本机收藏的 {SITE.name} 内容，适合稍后阅读和回看。</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 sm:pt-1.5">
          <button type="button" onClick={() => fileRef.current?.click()} className={action}>
            导入备份
          </button>
          {mounted && starred.length > 0 && (
            <>
              <button type="button" onClick={doExport} className={action}>
                导出备份
              </button>
              <Menu label="导出引用" triggerClassName="h-7 gap-1 px-1.5 text-[12.5px]" trigger={<><IconDownload size={13} /> 导出引用</>}>
                {(close) => (
                  <>
                    <MenuItem icon={<IconDownload size={15} />} onSelect={() => { close(); void cite("ris"); }}>下载 RIS（Zotero 等）</MenuItem>
                    <MenuItem icon={<IconDownload size={15} />} onSelect={() => { close(); void cite("bibtex"); }}>下载 BibTeX</MenuItem>
                    <MenuItem icon={<IconCopy size={15} />} onSelect={() => { close(); void cite("apa"); }}>复制 APA 列表</MenuItem>
                  </>
                )}
              </Menu>
            </>
          )}
          <input ref={fileRef} type="file" accept="application/json,.json" className="sr-only" onChange={(e) => doImport(e.target.files?.[0])} />
        </div>
      </header>
      <p className="rounded-tile border border-line bg-surface px-4 py-2.5 text-[12.5px] text-ink-3">收藏只保存在当前浏览器；清除浏览器数据或换设备后不会同步。</p>
      <Presence show={!!notice} enter="anim-notice-in" exit="anim-fade-out" duration={160}>
        <div
          role="status"
          className={`mt-3 flex items-start justify-between gap-3 rounded-tile px-4 py-2.5 text-[13px] ${notice?.kind === "ok" ? "bg-accent-soft text-accent-ink dark:text-accent" : "bg-hot-soft text-hot"}`}
        >
          {notice?.text}
          <button type="button" aria-label="关闭" onClick={() => setNotice(null)} className="shrink-0 opacity-70 hover:opacity-100">
            <IconClose size={14} />
          </button>
        </div>
      </Presence>
      {!mounted ? null : starred.length === 0 ? (
        <div className="mt-3 flex flex-col items-center rounded-card border border-dashed border-line-strong px-6 py-12 text-center">
          <IconBookmark size={20} className="text-ink-4" />
          <p className="mt-3 text-[13px] text-ink-3">还没有收藏内容。点开任意一条内容，在详情页点击收藏即可添加。</p>
          <Link to="/" className="mt-4 text-[12.5px] font-medium text-accent hover:text-accent-ink">
            去看精选 →
          </Link>
        </div>
      ) : (
        <ul className="mt-3 lg:space-y-3">
          {starred.map((s) => {
            const status = availability[s.id];
            const unavailable = status === "unavailable";
            return (
              <li key={s.id} className={`relative border-b border-line-soft py-4 lg:card lg:px-[18px] lg:py-[15px] ${unavailable ? "opacity-70" : "lg:card-hover"}`}>
                <div className="flex items-center gap-2 text-[12.5px] text-ink-4">
                  <span className="min-w-0 truncate text-ink-3">{shortSourceName(s.sourceName)}</span>
                  {s.publishedAt && <span className="num shrink-0">· {fullDateTime(s.publishedAt)}</span>}
                  <span className="ml-auto hidden shrink-0 sm:inline">
                    收藏于 <span className="num">{fullDateTime(s.savedAt)}</span>
                  </span>
                  <button type="button" aria-label="取消收藏" title="取消收藏" onClick={() => removeStar(s.id)} className="relative z-10 -my-1 ml-auto grid size-7 shrink-0 place-items-center rounded-full text-ink-4 transition-colors hover:bg-bg-sunk hover:text-ink sm:ml-0">
                    <IconClose size={14} />
                  </button>
                </div>
                <h2 className="mt-1.5 text-[16px] font-[650] leading-[1.55] text-ink">
                  {unavailable ? (
                    s.title
                  ) : (
                    <Link to={`/items/${s.id}`} className="transition-colors after:absolute after:inset-0 after:content-[''] hover:text-accent">
                      {s.title}
                    </Link>
                  )}
                </h2>
                {s.summary && <p className="mt-1.5 line-clamp-2 text-[14px] leading-[1.75] text-ink-3">{s.summary}</p>}
                {unavailable && <p className="mt-2 text-[12.5px] text-hot">这条内容已不再公开，收藏会保留直到你手动移除。</p>}
                {status === "summary-only" && <p className="mt-2 text-[12.5px] text-amber-ink">应来源方要求，这条内容现在只提供摘要。</p>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
