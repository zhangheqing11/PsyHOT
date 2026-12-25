// Handing text to the reader: the clipboard, or a file made in the browser.

type Copied = { text: string; html?: string };

/**
 * With `html`, a word processor keeps the italics; plain text goes everywhere else. Content that has to be
 * fetched first is passed as a promise: Safari only allows a write that starts within the tap itself.
 */
export async function copyText(content: Copied | Promise<Copied>): Promise<boolean> {
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write && (content instanceof Promise || content.html)) {
      const ready = Promise.resolve(content);
      const blob = (type: string, pick: (c: Copied) => string) => ready.then((c) => new Blob([pick(c)], { type }));
      await navigator.clipboard.write([new ClipboardItem({
        "text/plain": blob("text/plain", (c) => c.text),
        "text/html": blob("text/html", (c) => c.html ?? c.text),
      })]);
    } else await navigator.clipboard.writeText((await content).text);
    return true;
  } catch {
    return false;
  }
}

export function downloadText(filename: string, text: string, type: string): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  a.click();
  // Safari on a phone reads the file only after the tap has been handled.
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

export const RIS_TYPE = "application/x-research-info-systems";
export const BIBTEX_TYPE = "application/x-bibtex";
