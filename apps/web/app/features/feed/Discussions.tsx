// Coverage of a paper (WeChat articles, news stories), folded under its card. Every link opens the original.
import { useState } from "react";
import type { PaperDiscussion } from "@aihot/contracts/site";
import { IconArrowUpRight } from "../../components/icons";
import { beijingDate, monthDay, shortSourceName } from "../../lib/format";
import { Panel, Toggle } from "./ReadingGroup";

export function DiscussionList({ discussions }: { discussions: PaperDiscussion[] }) {
  return (
    <ul className="divide-y divide-line-soft">
      {discussions.map((d) => (
        <li key={d.id}>
          <a href={d.url} target="_blank" rel="noopener noreferrer" className="group flex items-start gap-2 py-2">
            <span className="min-w-0 flex-1">
              <span lang={d.language === "zh" ? undefined : "en"} className="line-clamp-2 text-[13px] leading-[1.6] text-ink-2 group-hover:text-accent">{d.title}</span>
              <span className="mt-0.5 block text-[11.5px] text-ink-4">
                {shortSourceName(d.source)}
                {d.publishedAt && <> · <span className="num">{monthDay(beijingDate(d.publishedAt))}</span></>}
              </span>
            </span>
            <IconArrowUpRight size={13} className="mt-1 shrink-0 text-ink-4 group-hover:text-accent" />
          </a>
        </li>
      ))}
    </ul>
  );
}

/** "解读与讨论 2" on a card; absent when nothing about the paper has been found. */
export function Discussions({ discussions }: { discussions: PaperDiscussion[] | undefined }) {
  const [open, setOpen] = useState(false);
  if (!discussions?.length) return null;
  return (
    <div className={open ? "w-full" : undefined}>
      <Toggle open={open} onToggle={() => setOpen(!open)}>
        解读与讨论 <span className="num ml-1">{discussions.length}</span>
      </Toggle>
      <Panel open={open}>
        <DiscussionList discussions={discussions} />
      </Panel>
    </div>
  );
}
