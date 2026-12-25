// The paper's citation, ready to copy or to take into a reference manager. The hidden COinS span is what
// Zotero's browser button reads on this page.
import { SITE } from "@aihot/industry/site";
import { apaHtml, apaRuns, apaText, coins, toBibtex, toRis, type CitationRecord } from "@aihot/contracts/citation";
import { copyText, downloadText, RIS_TYPE } from "../../lib/export";
import { IconCopy, IconDownload } from "../../components/icons";

export function CitationSection({ id, citation, notify }: { id: string; citation: CitationRecord; notify: (text: string) => void }) {
  const copy = async (text: string, html?: string) => notify(await copyText({ text, html }) ? "引用已复制" : "没能复制，请手动选中文字");
  const button = "inline-flex h-8 items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3 text-[12.5px] font-medium text-ink-2 transition-colors hover:border-ink-4 hover:text-ink";
  return (
    <section className="mt-7 border-t border-line pt-4 xl:mt-8" aria-labelledby="citation-label">
      <h2 id="citation-label" className="text-[12px] text-ink-4">引用 · APA 第 7 版</h2>
      <p className="mt-3 text-[14px] leading-[1.75] text-ink-2 [overflow-wrap:anywhere]">
        {apaRuns(citation).map((run, i) => (run.i ? <i key={i}>{run.text}</i> : <span key={i}>{run.text}</span>))}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={button} onClick={() => copy(apaText(citation), apaHtml(citation))}>
          <IconCopy size={13} /> 复制 APA
        </button>
        <button type="button" className={button} onClick={() => copy(toBibtex([citation]))}>
          <IconCopy size={13} /> 复制 BibTeX
        </button>
        <button type="button" className={button} onClick={() => downloadText(`${SITE.mcpPrefix}-${id}.ris`, toRis([citation]), RIS_TYPE)} title="Zotero、EndNote、NoteExpress 都能导入">
          <IconDownload size={13} /> 下载 RIS（Zotero 等）
        </button>
      </div>
      <span className="Z3988" title={coins(citation)} />
    </section>
  );
}
