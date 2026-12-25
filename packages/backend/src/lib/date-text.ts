// The calendar days a short piece of text names: "2027年5月8日至10日", "2027.5.8-5.10", "June 27 - July 1, 2027".
import { numeral } from "@aihot/contracts/calendar";

export interface NamedDay { year: number | null; month: number; day: number }

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";

function chinese(text: string): NamedDay[] {
  const s = text.replace(/[〇零一二三四五六七八九]{4}(?=年)/g, (y) => [...y].map((c) => "〇一二三四五六七八九".indexOf(c === "零" ? "〇" : c)).join(""))
    .replace(/[一二三四五六七八九十]{1,3}(?=[月日号])/g, (n) => String(numeral(n)))
    .replace(/\s+/g, " ").replace(/(?<!\d) | (?!\d)/g, "").replace(/[\[［【(][^()\d\]］】]*[)\]］】]/g, "").replace(/号/g, "日")
    .replace(/(20\d\d)[-./](\d{1,2})[-./](\d{1,2})(?!\d)日?/g, "$1年$2月$3日")
    .replace(/日([-–—~至到]+)(\d{1,2})[-./](\d{1,2})(?!\d)/g, "日$1$2月$3日")
    .replace(/(?<![\d.:])(\d{1,2})[./](\d{1,2})(?![\d.:%])日?/g, "$1月$2日")
    .replace(/(\d{1,2}月\d{1,2})(?![\d日:])/g, "$1日")
    .replace(/(?<!\d)(\d{1,2})([-–—~至到、]+)(\d{1,2})日/g, "$1日$2$3日")
    .replace(/日([-–—~至到]+)(\d{1,2})(?![\d日月年:./])/g, "日$1$2日");
  const out: NamedDay[] = [];
  let year: number | null = null, month: number | null = null, last = -1;
  for (const token of s.matchAll(/(20\d\d)年|(\d{1,2})月|(?<!\d)(\d{1,2})日/g)) {
    const [whole, y, m, d] = token;
    if (y) { year = Number(y); month = null; last = -1; }
    else if (m) {
      // A year holds for the other end of its range ("12月31日至1月3日": the year after), not for the next thing said.
      if (last >= 0) year = !/^[-–—~至到]+$/.test(s.slice(last, token.index)) ? null : year && month && Number(m) < month ? year + 1 : year;
      month = Number(m);
    } else if (month) { out.push({ year, month, day: Number(d) }); last = token.index + whole.length; }
  }
  return out;
}

function english(text: string): NamedDay[] {
  const s = text.toLowerCase(), years = [...s.matchAll(/\b(20\d\d)\b/g)].map((m) => Number(m[1]));
  const year = new Set(years).size === 1 ? years[0]! : null;
  const day = "(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)", range = `${day}(?:\\s*(?:[-–—~]|to|and)\\s*${day})?`;
  const found = [
    ...[...s.matchAll(new RegExp(`${MONTH}\\s*${range}`, "g"))].map((m) => [m[1]!, m[2], m[3]]),
    ...[...s.matchAll(new RegExp(`(?<!\\d)${range}\\s*(?:of\\s+)?${MONTH}`, "g"))].map((m) => [m[3]!, m[1], m[2]]),
  ];
  return found.flatMap(([m, ...days]) => days.filter(Boolean).map((d) => ({ year, month: MONTHS.indexOf(m!) + 1, day: Number(d) })));
}

export const daysNamed = (text: string): NamedDay[] => {
  const s = text.normalize("NFKC");
  return [...chinese(s), ...english(s)];
};
