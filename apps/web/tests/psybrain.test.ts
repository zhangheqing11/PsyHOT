import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

const script = fileURLToPath(new URL("../../../deploy/psybrain.sh", import.meta.url));
let vite: ViteDevServer;
let lib: typeof import("../app/lib/psybrain.ts");
let Discussions: typeof import("../app/features/feed/Discussions.tsx")["Discussions"];
let PsyBrainScore: typeof import("../app/components/ui/PsyBrainScore.tsx")["PsyBrainScore"];
const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator");
before(async () => {
  vite = await createServer({ configFile: false, root: fileURLToPath(new URL("..", import.meta.url)), appType: "custom",
    server: { middlewareMode: true, ws: false }, ssr: { external: ["react", "react-dom", "react-router"] }, optimizeDeps: { noDiscovery: true } });
  lib = await vite.ssrLoadModule("/app/lib/psybrain.ts") as typeof lib;
  ({ Discussions } = await vite.ssrLoadModule("/app/features/feed/Discussions.tsx") as { Discussions: typeof Discussions });
  ({ PsyBrainScore } = await vite.ssrLoadModule("/app/components/ui/PsyBrainScore.tsx") as { PsyBrainScore: typeof PsyBrainScore });
});
after(async () => {
  if (navigatorBefore) Object.defineProperty(globalThis, "navigator", navigatorBefore);
  await vite?.close();
});

test("links to PsyBrain say where they came from and keep the address's own query", () => {
  assert.equal(lib.psyBrainHref("https://example.org/items/a?x=1", "topic"), "https://example.org/items/a?x=1&utm_source=psyhot&utm_medium=referral&utm_content=topic");
});

test("counts carry the place and the paper, and respect Do Not Track", () => {
  const sent: string[] = [];
  const browser = (doNotTrack: string | null) => Object.defineProperty(globalThis, "navigator", { configurable: true, value: { doNotTrack, sendBeacon: (url: string) => sent.push(url) } });
  browser("1");
  lib.countPsyBrain("click", "item", "p1");
  assert.deepEqual(sent, []);
  browser(null);
  lib.countPsyBrain("click", "item", "p1");
  lib.countPsyBrain("view", "header", null);
  assert.deepEqual(sent, ["/_ev?k=psybrain&a=click&w=item&id=p1", "/_ev?k=psybrain&a=view&w=header"]);
});

test("the score names PsyBrain, and a paper nobody has discussed shows no entry", () => {
  const score = renderToStaticMarkup(createElement(PsyBrainScore, { psybrain: { score: 72.6, url: "https://example.org/a" }, place: "topic", paperId: "p1" }));
  assert.match(score, /PsyBrain 评分 73 分/);
  assert.match(score, /target="_blank"/);
  assert.equal(renderToStaticMarkup(createElement(Discussions, { discussions: [] })), "");
  const some = renderToStaticMarkup(createElement(Discussions, { discussions: [{ id: "d", title: "解读", source: "某公众号", url: "https://example.org/d", publishedAt: null, language: "zh" }] }));
  assert.match(some, /解读与讨论/);
});

test("the report counts shown and clicked by day, place and paper, without crawlers", () => {
  const midnight = 1794931200; // 2026-11-18 00:00 Beijing
  const line = (uri: string, ts = midnight, ua = "iPhone") => JSON.stringify({ ts, request: { uri, headers: { "User-Agent": [ua] } } });
  const lines = [
    line(lib.psyBrainEventUrl("view", "topic", "p1")), line(lib.psyBrainEventUrl("view", "topic", "p2")), line(lib.psyBrainEventUrl("click", "topic", "p1")),
    line(lib.psyBrainEventUrl("view", "header", null), midnight - 1),
    line(lib.psyBrainEventUrl("click", "topic", "p1"), midnight, "SomeBot"),
    line("/_ev?k=depth&p=%2F&d=1&x=0"), line("/_ev?k=psybrain&a=click&w=elsewhere"), "not-json", "[]", "null",
  ].join("\n");
  const run = (...args: string[]) => spawnSync("sh", [script, "--stdin", ...args], { input: lines, encoding: "utf8" });
  const all = run();
  assert.equal(all.status, 0, all.stderr);
  for (const row of ["2026-11-17\t1\t0\t0.0%", "2026-11-18\t2\t1\t50.0%", "列表蓝分\t2\t1\t50.0%", "主题页入口\t1\t0\t0.0%", "/items/p1\t1\t1\t100.0%"]) assert.ok(all.stdout.includes(row), row);
  assert.doesNotMatch(run("--since", "2026-11-18").stdout, /2026-11-17/);
  assert.notEqual(spawnSync("sh", [script, "--stdin"], { input: '{"_log_read_failed":true}\n', encoding: "utf8" }).status, 0);
});
