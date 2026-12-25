// The sources of the research edition (docs/research-sources.md): each configuration of industry/sources.json
// read against a trimmed copy of its real response (fetched 2026-12-25), and migration 0068, which gives an
// existing database the same sources.
import { stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { closeDb, sql } from "@aihot/backend/db";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { identityKeyForUrl } from "@aihot/backend/lib/url";
import { collectSource, noiseFilterReason } from "@aihot/backend/sources/collect";
import { assertSupportedConfig } from "@aihot/backend/sources/config-keys";
import { parseJsonListDetailed } from "@aihot/backend/sources/json-list";
import { parseRss } from "@aihot/backend/sources/rss";
import type { Candidate, SourceRow } from "@aihot/backend/sources/types";
import { fromHtml } from "@aihot/backend/sources/web-list";

const T = tag().toLowerCase().replace(/[^a-z0-9]/g, "");
const file = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const fixture = (name: string) => file(`./fixtures/research-sources/${name}`);
const seeds = JSON.parse(file("../industry/sources.json")).sources as Array<SourceRow & { content_role: string; region: string; tags: string[]; track: string }>;
const seed = (id: string) => seeds.find((s) => s.id === id)!;
const migration = file("../database/migrations/0068_research_sources.sql");

const MOVED = ["rss-jama-psychiatry", "rss-world-psychiatry", "json-psyarxiv"];
const ADDED = ["json-psychotherapy-psychosomatics", "json-jmir", "web-nih-policy-notices", "rss-nih-extramural-nexus", "rss-openrxiv", "rss-sips", "rss-fabbs", "web-nsfc-guides", "web-nsfc-notices"];

const pages = new Map<string, string>();
const server = http.createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://stub").pathname;
  const body = pages.get(path) ?? (path.startsWith("/p1/") ? pages.get("/detail") : undefined);
  res.writeHead(body === undefined ? 404 : 200, { "content-type": path.endsWith(".json") ? "application/json" : "text/html; charset=utf-8" });
  res.end(body ?? "");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const provider = await stub(() => ({}));
config.allowPrivateNetworkFetch = true;
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await provider.close();
  await stopBoss();
  await closeDb();
});

/** What a run would keep, and why the rest is left out. */
function read(id: string, name: string): { kept: Candidate[]; dropped: Record<string, string> } {
  const s = seed(id);
  const text = fixture(name);
  const dropped: Record<string, string> = {};
  let found: Candidate[];
  if (s.kind === "json_list") {
    const data = JSON.parse(text);
    const parsed = parseJsonListDetailed(data, s);
    for (const e of parsed.exclusions) dropped[data.message.items[e.index].DOI] = e.reason;
    found = parsed.candidates;
  } else if (s.kind === "rss") found = parseRss(text, s, s.config.feedUrl);
  else found = fromHtml(text, s.config.url, s);
  const kept = found.filter((c) => {
    const reason = noiseFilterReason(c, s);
    if (reason) dropped[c.title] = reason;
    return !reason;
  });
  return { kept, dropped };
}
const day = (c: Candidate) => c.publishedAt?.toISOString().slice(0, 10) ?? null;
const brief = (cs: Candidate[]) => cs.map((c) => [day(c), c.url]);

test("every new or moved source has a supported configuration and the role its items need", () => {
  for (const id of [...MOVED, ...ADDED]) assertSupportedConfig(seed(id).kind, seed(id).config);
  for (const id of [...MOVED, "json-psychotherapy-psychosomatics", "json-jmir"]) {
    assert.deepEqual([seed(id).content_role, seed(id).tier, seed(id).first_party], ["literature", "T1", true], id);
    assert.ok(seed(id).tags.some((t) => t === "期刊" || t === "预印本"), id);
  }
  for (const id of ADDED.filter((x) => !x.startsWith("json-"))) assert.equal(seed(id).content_role, "notice", id);
});

test("JAMA Psychiatry: papers under the addresses already stored, without mastheads, errata or cover pages", () => {
  const { kept, dropped } = read("rss-jama-psychiatry", "crossref-jama-psychiatry.json");
  const page = "https://jamanetwork.com/journals/jamapsychiatry/fullarticle/";
  assert.deepEqual(brief(kept), [
    ["2026-12-23", `${page}2858007`], ["2026-12-23", `${page}2858008`], ["2026-12-16", `${page}2857984`],
    ["2026-08-26", `${page}2852854`], // stored from the feed on 2026-10-01 under this address
  ]);
  assert.deepEqual(Object.keys(dropped).sort(), ["10.1001/jamapsychiatry.2025.2846", "10.1001/jamapsychiatry.2026.4388", "10.1001/jamapsychiatry.2026.4422"]);
  // A one-line teaser is no abstract; the abstract lookup fills it by title.
  assert.equal(kept[0]!.excerpt, null);
  assert.match(kept[1]!.excerpt!, /^Abstract text/);
  assert.match(seed("rss-jama-psychiatry").config.url, /journals\/2168-622X\/.*has-abstract:true/, "letters and replies have no abstract; the electronic ISSN lists nothing");
});

test("World Psychiatry: the online date, not the later registration, and the feed's own addresses", () => {
  const { kept } = read("rss-world-psychiatry", "crossref-world-psychiatry.json");
  assert.deepEqual(brief(kept), ["94", "95", "113"].map((n) => ["2026-09-15", `https://onlinelibrary.wiley.com/doi/10.1002/wps.70${n.padStart(3, "0")}?af=R`]));
  assert.equal(kept[1]!.title.includes("<"), false, "Crossref's small-caps markup leaves the title");
});

test("Psychotherapy and Psychosomatics and JMIR: published papers by online date, no corrections, JMIR on the subject only", () => {
  const pps = read("json-psychotherapy-psychosomatics", "crossref-psychotherapy-psychosomatics.json");
  assert.deepEqual(brief(pps.kept), [["2026-12-22", "https://doi.org/10.1159/pps/aemag030"], ["2026-12-02", "https://doi.org/10.1159/pps/aemag022"]]);
  assert.deepEqual(Object.keys(pps.dropped), ["10.1159/pps/aemag011"]);
  const jmir = read("json-jmir", "crossref-jmir.json");
  assert.deepEqual(brief(jmir.kept), [["2026-12-24", "https://doi.org/10.2196/108791"]]);
  assert.equal(Object.values(jmir.dropped).filter((r) => r === "requireMarkers").length, 2);
  assert.ok(jmir.dropped["10.2196/117368"] && jmir.dropped["10.2196/116560"], "a correction and a retraction notice");
  // JMIR registers manuscripts under review months ahead: sorted by registration, they came in as papers.
  assert.match(seed("json-jmir").config.url, /sort=published-online/);
});

test("PsyArXiv: new papers by first posting; papers of the OSF years and version records stay out", () => {
  const { kept, dropped } = read("json-psyarxiv", "crossref-psyarxiv.json");
  assert.deepEqual(brief(kept), [
    ["2026-12-24", "https://www.psyarxiv.org/preprint/3z3rm"],
    ["2026-12-04", "https://www.psyarxiv.org/preprint/k5ghw"], // revised on 12-07: Crossref's posted date follows the latest version
  ]);
  // q8jrd is stored since October; its DOI was registered again on 12-17 with that day as its posted date.
  assert.deepEqual(Object.keys(dropped).sort(), ["10.31234/26jgs_v1", "10.31234/osf.io/2d38g", "10.31234/osf.io/pwat2", "10.31234/osf.io/q8jrd"]);
});

test("policy sources: titles, dates, addresses, and what their rules leave out", () => {
  const nih = read("web-nih-policy-notices", "nih-policy-notices.html").kept;
  assert.deepEqual(nih.map((c) => [day(c), c.title, c.url]).slice(0, 1),
    [["2026-12-18", "Users Are Not Permitted to Connect to the eRA System from Designated Countries of Concern", "https://grants.nih.gov/grants/guide/notice-files/NOT-OD-27-020.html"]]);
  assert.equal(nih.length, 6);

  const nexus = read("rss-nih-extramural-nexus", "rss-nih-extramural-nexus.xml");
  assert.deepEqual(nexus.kept.map((c) => [day(c), c.title.slice(0, 28)]), [["2026-12-18", "Keeping eRA Commons Secure: "], ["2026-10-07", "NIH Director Statement on Tr"]]);
  assert.deepEqual(Object.values(nexus.dropped), ["dropMarkersTitleOnly"]);

  assert.deepEqual(read("rss-openrxiv", "rss-openrxiv.xml").kept.map(day), ["2026-11-05", "2026-10-20"]);
  assert.deepEqual(read("rss-sips", "rss-sips.xml").kept.map((c) => [day(c), c.url])[0], ["2026-12-04", "https://improvingpsych.org/2026/12/04/psyarxiv-has-a-new-home/"]);

  const fabbs = read("rss-fabbs", "rss-fabbs.xml");
  assert.deepEqual(fabbs.kept.map((c) => c.title), ["NIH Update: New Funding Principles, Preprint Requirement, and Institute Leadership Changes"]);
  assert.equal(Object.keys(fabbs.dropped).length, 2, "a researcher's portrait and the federation's own news");

  assert.deepEqual(brief(read("web-nsfc-guides", "nsfc-guides.html").kept), [
    ["2026-01-19", "https://www.nsfc.gov.cn/p1/2931/3971/3972/qy2026.html"],
    ["2026-10-15", "https://www.nsfc.gov.cn/p1/3381/2824/144015.html"],
    ["2026-10-08", "https://www.nsfc.gov.cn/p1/3381/2824/143611.html"],
  ]);
  assert.deepEqual(read("web-nsfc-notices", "nsfc-notices.html").kept.map(day), ["2026-12-11", "2026-08-26", "2026-09-18"]);
});

/** A source of this configuration whose listing is served here, past its first import as the online ones are. */
async function running(id: string, path: string, body: string): Promise<string> {
  const s = seed(id);
  const own = `${id}-${T}`;
  pages.set(path, body);
  await sql`INSERT INTO sources (id, name, kind, config, tier, first_party, tags, content_role, cursor, next_fetch_at)
    VALUES (${own}, ${own}, ${s.kind}, ${sql.json({ ...s.config, url: `${base}${path}` } as never)}, 'T1', true, ${s.tags}, ${s.content_role},
            ${sql.json({ initializedAt: "2026-10-01T06:10:55.056Z" })}, '2100-01-01')`;
  return own;
}
const stored = (sourceId: string) => sql<{ url: string; title: string; backfill: boolean; backfill_reason: string | null; timeline_at: Date; published_at: Date }[]>`
  SELECT url, title, backfill, backfill_reason, timeline_at, published_at FROM articles WHERE source_id = ${sourceId} ORDER BY published_at DESC, url`;

test("papers stored from the old feeds are the same material; the gap comes in dated and archived", async () => {
  // This run's own article numbers, so a second run on the same database starts clean; a month earlier, so
  // every paper is older than two days whenever this runs.
  const body = fixture("crossref-jama-psychiatry.json").replaceAll(/fullarticle\/(\d+)/g, `fullarticle/$1${T}`).replaceAll('"2026-12-', '"2026-11-');
  const id = await running("rss-jama-psychiatry", "/jama.json", body);
  const url = `https://jamanetwork.com/journals/jamapsychiatry/fullarticle/2852854${T}`;
  const old = await upsertMaterial({ sourceId: id, url, title: "The title the feed gave", via: "fetch", publishedAt: new Date("2026-10-01"), excerpt: null } as never);
  const run = await collectSource(id);
  assert.deepEqual([run.status, run.created], ["ok", 3], JSON.stringify(run));
  const rows = await stored(id);
  assert.equal(rows.length, 4);
  assert.equal((await sql`SELECT id FROM articles WHERE url = ${url}`)[0]!.id, old.articleId);
  for (const r of rows.filter((x) => x.url !== url)) {
    assert.deepEqual([r.backfill, r.backfill_reason], [true, "stale-on-discovery"], r.url);
    assert.equal(r.timeline_at.getTime(), r.published_at.getTime(), "listed on its own day, not on the day of the catch-up");
  }
  assert.equal((await collectSource(id)).created, 0, "a second run adds nothing");
});

test("a PsyArXiv paper stored under osf.io is not stored again under the new server's address", async () => {
  // The stored OSF page and the re-registered DOI of one paper, and a new paper listed twice.
  const body = fixture("crossref-psyarxiv.json").replaceAll(/\b(3z3rm|k5ghw|q8jrd|pwat2|2d38g|26jgs)\b/g, `$1${T}`).replaceAll("26jgs_v1", `26jgs${T}_v1`);
  const id = await running("json-psyarxiv", "/psyarxiv.json", body);
  const osf = `https://osf.io/q8jrd${T}`;
  await upsertMaterial({ sourceId: id, url: osf, title: "Stored in October", via: "fetch", publishedAt: new Date("2026-10-22") } as never);
  assert.equal((await collectSource(id)).created, 2);
  assert.deepEqual((await stored(id)).map((r) => r.url), [`https://www.psyarxiv.org/preprint/3z3rm${T}`, `https://www.psyarxiv.org/preprint/k5ghw${T}`, osf]);
  // Even let through by the pattern, the old paper would meet its stored page.
  await sql`UPDATE sources SET config = config - 'excludePatterns' WHERE id = ${id}`;
  await collectSource(id);
  const pagesOf = await sql`SELECT url FROM articles WHERE identity_key IN (${identityKeyForUrl(osf)}, ${`url:https://psyarxiv.org/preprint/q8jrd${T}`})`;
  assert.deepEqual(pagesOf.map((r) => r.url), [osf]);
});

test("NSFC: a title the listing cuts short comes from the notice's page", async () => {
  pages.set("/detail", fixture("nsfc-detail.html"));
  const id = await running("web-nsfc-guides", "/zntg.html", fixture("nsfc-guides.html").replaceAll(".html\"", `.html?t=${T}"`));
  assert.equal((await collectSource(id)).created, 3);
  const row = (await stored(id)).find((r) => r.url.includes("143611"))!;
  assert.match(row.title, /^关于发布2026年度国家自然科学基金专项项目\s?——“脑机接口大模型解码算法研发及其在线应用”申请指南的通告$/);
});

class Rollback extends Error {}
/** Runs in a transaction that is always undone: the ids are the real ones. */
async function undone(run: (tx: any) => Promise<void>): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`DELETE FROM sources WHERE id = ANY(${[...MOVED, ...ADDED]})`;
    await run(tx);
    throw new Rollback();
  }).catch((error) => { if (!(error instanceof Rollback)) throw error; });
}
// The three sources as they are online (backup of 2026-12-21), cut to what the migration touches.
const before: Record<string, { kind: string; config: object; cursor: object }> = {
  "rss-jama-psychiatry": { kind: "rss", config: { feedUrl: "https://jamanetwork.com/rss/site_14/70.xml", _aihot: { initialBackfillLimit: 5 } }, cursor: { rss: { etag: "x" }, listingKeys: ["a"], lastOkAt: "2026-10-23T12:02:38.344Z", initializedAt: "2026-10-01T06:10:55.056Z" } },
  "rss-world-psychiatry": { kind: "rss", config: { feedUrl: "https://onlinelibrary.wiley.com/feed/20515545/most-recent" }, cursor: { rss: { etag: null }, listingKeys: ["b"], initializedAt: "2026-10-01T06:10:55.543Z" } },
  "json-psyarxiv": { kind: "json_list", config: { url: "https://api.osf.io/v2/preprints/?filter%5Bprovider%5D=psyarxiv", poolMinScore: 40 }, cursor: { listingKeys: ["c"], initializedAt: "2026-10-01T06:11:09.426Z" } },
};

test("migration 0068 gives an existing database the sources of sources.json, and a second run changes nothing", async () => {
  await undone(async (tx) => {
    for (const [id, b] of Object.entries(before)) {
      await tx`INSERT INTO sources (id, name, kind, config, cursor, tier, health, fail_count, last_error, enabled, next_fetch_at)
        VALUES (${id}, ${seed(id).name}, ${b.kind}, ${tx.json(b.config)}, ${tx.json(b.cursor)}, 'T1', 'failing', 238, 'HTTP 403', ${id !== "rss-world-psychiatry"}, '2100-01-01')`;
    }
    const all = () => tx`SELECT * FROM sources WHERE id = ANY(${[...MOVED, ...ADDED]}) ORDER BY id`;
    await tx.unsafe(migration);
    const rows = await all();
    assert.deepEqual(rows.map((r: any) => r.id), [...MOVED, ...ADDED].sort());
    for (const r of rows) {
      const s = seed(r.id);
      assert.deepEqual([r.kind, r.config, r.name], [s.kind, s.config, s.name], r.id);
      assert.deepEqual([r.health, r.fail_count, r.last_error, r.next_fetch_at.getTime() <= Date.now() + 1000], ["unknown", 0, null, true], r.id);
      if (!ADDED.includes(r.id)) continue;
      assert.deepEqual([r.tier, r.first_party, r.owner_entity_id, r.participation_mode, r.interval_minutes, r.min_interval_minutes, r.tags, r.track, r.region, r.content_role, r.site_fulltext, r.syndicate_fulltext, r.enabled, r.cursor],
        [s.tier, s.first_party, null, s.participation_mode, s.interval_minutes, s.interval_minutes, s.tags.filter((x) => !x.startsWith("暂停")), s.track, s.region, s.content_role, false, false, true, null], r.id);
    }
    const by = Object.fromEntries(rows.map((r: any) => [r.id, r]));
    // An ordinary next run: the import watermark stays, the old listing's baseline does not.
    assert.deepEqual(by["rss-jama-psychiatry"].cursor, { lastOkAt: "2026-10-23T12:02:38.344Z", initializedAt: "2026-10-01T06:10:55.056Z" });
    assert.equal(by["rss-world-psychiatry"].enabled, false, "a source an admin paused stays paused");
    await tx`UPDATE sources SET fail_count = 1 WHERE id = ANY(${[...MOVED, ...ADDED]})`;
    const once = await all();
    await tx.unsafe(migration);
    assert.deepEqual(await all(), once);
  });
});

test("migration 0068 adds nothing to a database without these sources: a fresh one is seeded, another field's stays its own", async () => {
  await undone(async (tx) => {
    await tx.unsafe(migration);
    assert.equal((await tx`SELECT count(*)::int AS n FROM sources WHERE id = ANY(${[...MOVED, ...ADDED]})`)[0]!.n, 0);
  });
});

test("migration 0069 moves the nine other Wiley journals off their blocked feeds, to the configurations of sources.json", async () => {
  const wiley = seeds.filter((s) => /onlinelibrary\.wiley\.com/.test(JSON.stringify(s.config)) && s.id !== "rss-world-psychiatry");
  assert.equal(wiley.length, 9);
  assert.equal(seeds.some((s) => /wiley\.com\/feed/.test(JSON.stringify(s.config))), false, "no Wiley feed is left");
  const ids = wiley.map((s) => s.id);
  await sql.begin(async (tx) => {
    await tx`DELETE FROM sources WHERE id = ANY(${ids})`;
    for (const s of wiley) {
      assertSupportedConfig(s.kind, s.config);
      await tx`INSERT INTO sources (id, name, kind, config, cursor, tier, health, fail_count, last_error, enabled, next_fetch_at)
        VALUES (${s.id}, ${s.name}, 'rss', ${tx.json({ feedUrl: "https://onlinelibrary.wiley.com/feed/1/most-recent" })},
          ${tx.json({ rss: { etag: null }, listingKeys: ["a"], initializedAt: "2026-10-01T06:10:55.056Z" })}, 'T1', 'failing', 21, 'HTTP 403', true, '2100-01-01')`;
    }
    await tx.unsafe(file("../database/migrations/0069_wiley_journals.sql"));
    const rows = await tx`SELECT * FROM sources WHERE id = ANY(${ids})`;
    for (const r of rows) assert.deepEqual([r.kind, r.config, r.health, r.fail_count, r.cursor], ["json_list", seed(r.id).config, "unknown", 0, { initializedAt: "2026-10-01T06:10:55.056Z" }], r.id);
    assert.equal(rows.length, 9);
    throw new Rollback();
  }).catch((error) => { if (!(error instanceof Rollback)) throw error; });
});

test("migration 0070 leaves the paid sources of sources.json running, under a daily limit", async () => {
  const paid = seeds.filter((s) => s.kind === "mp_account" || /everyinfra_xhs/.test(JSON.stringify(s.config)));
  const on = (s: { enabled?: boolean }) => s.enabled !== false;
  assert.deepEqual(paid.filter(on).map((s) => s.id).sort(), ["wechat-china-sci", "wechat-medlive-psy", "wechat-mindseek", "wechat-psybrain-frontier", "wechat-psyculture", "wechat-xinqingju"]);
  const sql70 = file("../database/migrations/0070_paid_sources.sql");
  await sql.begin(async (tx) => {
    await tx`DELETE FROM sources WHERE id = ANY(${paid.map((s) => s.id)})`;
    // As online before it: those stopped earlier stay stopped, and nothing else is touched.
    for (const s of paid) await tx`INSERT INTO sources (id, name, kind, config, tier, enabled, interval_minutes, next_fetch_at)
      VALUES (${s.id}, ${s.name}, ${s.kind}, ${tx.json(s.config)}, 'T2', ${on(s) || sql70.includes(`'${s.id}'`)}, ${s.id === "wechat-xinqingju" ? 1440 : s.interval_minutes}, '2100-01-01')`;
    await tx`UPDATE budgets SET per_day = 115 WHERE service = 'everyinfra'`;
    await tx`UPDATE budgets SET per_day = 50 WHERE service = 'everyinfra:wechat_oa'`;
    await tx.unsafe(sql70);
    const rows = await tx`SELECT id, enabled, interval_minutes FROM sources WHERE id = ANY(${paid.map((s) => s.id)})`;
    for (const r of rows) assert.deepEqual([r.enabled, r.interval_minutes], [on(seed(r.id)), seed(r.id).interval_minutes], r.id);
    assert.deepEqual((await tx`SELECT service, per_day FROM budgets WHERE service IN ('everyinfra','everyinfra:wechat_oa') ORDER BY 1`).map((b: any) => [b.service, b.per_day]), [["everyinfra", 35], ["everyinfra:wechat_oa", 15]]);
    throw new Rollback();
  }).catch((error) => { if (!(error instanceof Rollback)) throw error; });
});

test("migration 0071: 心理科学 as in sources.json, the sites with a robot check stopped, Crossref's journals apart", async () => {
  const blocked = ["web-nih-policy-notices", "rss-nih-extramural-nexus", "rss-openrxiv"];
  const crossref = ["rss-jcpp", "rss-bjep", "json-jmir"];
  assert.ok(blocked.every((id) => seed(id).enabled === false));
  await sql.begin(async (tx) => {
    const ids = [...blocked, ...crossref, "web-xinlikexue", "web-xinlikexuejinzhan"];
    await tx`DELETE FROM sources WHERE id = ANY(${ids})`;
    for (const id of ids.filter((x) => x !== "web-xinlikexue")) await tx`INSERT INTO sources (id, name, kind, config, tier, enabled, next_fetch_at)
      VALUES (${id}, ${id}, ${seed(id).kind}, ${tx.json(seed(id).config)}, 'T1', true, now())`;
    const file71 = file("../database/migrations/0071_source_access.sql");
    await tx.unsafe(file71);
    const by = Object.fromEntries((await tx`SELECT * FROM sources WHERE id = ANY(${ids})`).map((r: any) => [r.id, r]));
    const s = seed("web-xinlikexue"), r = by["web-xinlikexue"];
    assertSupportedConfig(s.kind, s.config);
    assert.deepEqual([r.name, r.kind, r.config, r.tags, r.content_role, r.interval_minutes, r.enabled], [s.name, s.kind, s.config, s.tags, s.content_role, s.interval_minutes, true]);
    assert.ok(blocked.every((id) => by[id].enabled === false));
    const times = crossref.map((id) => by[id].next_fetch_at.getTime()).sort((a, b) => a - b);
    assert.ok(times.every((at, i) => i === 0 || at - times[i - 1]! >= 119_000), "two minutes apart");
    throw new Rollback();
  }).catch((error) => { if (!(error instanceof Rollback)) throw error; });
});
