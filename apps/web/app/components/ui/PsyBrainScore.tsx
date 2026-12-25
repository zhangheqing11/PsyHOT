import { useEffect, useRef } from "react";
import type { PsyBrainRef } from "@aihot/contracts/site";
import { countPsyBrain, psyBrainHref, type PsyBrainPlace } from "../../lib/psybrain";

/** Counts one showing per mount, once half of the element is on screen. */
export function usePsyBrainView<T extends Element>(place: PsyBrainPlace, paper: string | null) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      countPsyBrain("view", place, paper);
    }, { threshold: 0.5 });
    seen.observe(el);
    return () => seen.disconnect();
  }, [place, paper]);
  return ref;
}

/** PsyBrain's score of a paper, in its own blue; it opens the paper there. */
export function PsyBrainScore({ psybrain, place, paperId, compact = false }: { psybrain: PsyBrainRef; place: PsyBrainPlace; paperId: string; compact?: boolean }) {
  const ref = usePsyBrainView<HTMLAnchorElement>(place, paperId);
  const value = Math.round(psybrain.score);
  return (
    <a
      ref={ref}
      href={psyBrainHref(psybrain.url, place)}
      target="_blank"
      rel="noopener"
      title={`PsyBrain 评分 ${value}/100，点击去 PsyBrain 看这篇论文`}
      aria-label={`PsyBrain 评分 ${value} 分，去 PsyBrain 看这篇论文（新窗口）`}
      onClick={(e) => { e.stopPropagation(); countPsyBrain("click", place, paperId); }}
      className="relative z-10 inline-flex h-[20px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-psybrain-soft px-2 text-psybrain ring-1 ring-inset ring-psybrain/30 transition-colors before:absolute before:-inset-2 before:content-[''] hover:bg-psybrain hover:text-psybrain-contrast"
    >
      {/* Phones keep the name too: a bare blue number would not say whose score it is. */}
      <span className={`${compact ? "text-[10.5px]" : "text-[11px]"} font-medium leading-none`}>PsyBrain</span>
      <span className="h-2.5 w-px bg-current opacity-25" aria-hidden="true" />
      <span className="mono text-[12.5px] font-bold leading-none tabular-nums">{value}</span>
    </a>
  );
}
