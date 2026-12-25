import { Reply, stub, tag } from "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { config } from "@aihot/backend/config";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { paperKeys, syncPsyBrain } from "@aihot/backend/sources/psybrain";
import { loadPsyBrainRefs } from "@aihot/backend/publication/psybrain";
import { addDays, beijingDate, beijingMidnight } from "@aihot/contracts/time";

const T = tag();
const SOURCE = `psybrain-${T}`;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
// Noon in Beijing, so hours around it stay on the same day.
const TODAY = beijingDate(Date.now());
const NOW = new Date(beijingMidnight(TODAY).getTime() + 12 * HOUR);

/** What the stubbed PsyBrain answers; every test sets what it needs. */
let remote: { window: unknown[]; snapshot: unknown[]; changes: unknown[]; cursor: string; fail: Record<string, () => unknown> };
let asked: string[] = [];
const api = await stub((_n, req) => {
  const u = new URL(req.url, "http://localhost");
  const path = u.pathname.replace("/api/v1/", "");
  asked.push(path);
  if (remote.fail[path]) return remote.fail[path]();
  if (path === "items") {
    assert.deepEqual([u.searchParams.get("mode"), u.searchParams.get("track"), u.searchParams.get("window")], ["selected", "paper", "7d"]);
    const from = Number(u.searchParams.get("cursor") ?? 0), items = remote.window.slice(from, from + 30), hasMore = from + 30 < remote.window.length;
    return { schemaVersion: 1, items, page: { count: items.length, hasMore, nextCursor: hasMore ? String(from + 30) : null } };
  }
  if (path === "selected/snapshot") return { schemaVersion: 1, cursor: remote.cursor, count: remote.snapshot.length, hasMore: false, nextPage: null, items: remote.snapshot };
  if (path === "selected/changes") return { schemaVersion: 1, cursor: remote.cursor, count: remote.changes.length, hasMore: false, changes: remote.changes };
  return new Reply(404, {});
});
process.env.PSYBRAIN_API_URL = api.url;
config.allowPrivateNetworkFetch = true;

let sequence = 0;
interface Fields { score?: number; day?: number; hour?: number; species?: string | null; design?: string | null; doi?: string | null; original?: string; category?: string; selected?: boolean; title?: string }
/** A PsyBrain entry as /api/v1/items gives it, private fields included. */
function paper(f: Fields = {}) {
  const n = String(++sequence).padStart(4, "0");
  const id = `test${T}${"x".repeat(25)}`.slice(0, 21) + n;
  const doi = f.doi === undefined ? `10.1234/${T}.${n}` : f.doi;
  return {
    id, title: "对方的中文标题", originalTitle: f.title ?? `Attention and memory in healthy adults ${n}`, summary: "对方的摘要", reason: "对方的推荐语", doi, score: f.score ?? 70, selected: f.selected ?? true,
    category: f.category ?? "journal", publishedAt: new Date(NOW.getTime() - DAY).toISOString(), discoveredAt: new Date(NOW.getTime() - (f.day ?? 0) * DAY - (f.hour ?? 0) * HOUR).toISOString(),
    links: { aihot: `https://psybrain.com.cn/items/${id}`, original: f.original ?? `https://doi.org/${doi}` },
    paperMeta: { species: f.species === undefined ? "human" : f.species, sampleSize: "N=40", design: f.design === undefined ? "causal" : f.design },
  };
}
type Paper = ReturnType<typeof paper>;
/** The same entry as the sync endpoints give it: no species, no design, no reason. */
const synced = ({ paperMeta: _meta, reason: _reason, ...rest }: Paper) => rest;

const calls: Array<{ doi: string; title?: string; discoveredAt?: Date }> = [];
let importer: (doi: string) => Promise<{ articleId: string | null; status: "existing" | "created" | "not_found" | "paused" }>;
const sync = (now = NOW) => syncPsyBrain({ now, importPaper: async (doi, opts) => {
  assert.equal(opts.via, "psybrain");
  calls.push({ doi, title: opts.title, discoveredAt: opts.discoveredAt });
  return importer(doi);
} });
const row = async (p: Paper) => (await sql`SELECT *, pick_day::text AS day FROM psybrain_papers WHERE id = ${p.id}`)[0]!;
const picked = async () => (await sql<{ id: string }[]>`SELECT id FROM psybrain_papers WHERE picked AND selected ORDER BY id`).map((r) => r.id);
const ids = (...papers: Paper[]) => papers.map((p) => p.id).sort();
async function article(url: string, doi?: string) {
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url, title: `Paper at ${url}`, via: "fetch", publishedAt: NOW });
  if (doi) await sql`INSERT INTO paper_doi_registry (doi, article_id) VALUES (${doi}, ${articleId})`;
  await sql`INSERT INTO publications (article_id, title, summary, source_id, channel, url, discovered_at, timeline_at, sort_at, eligible, score)
    VALUES (${articleId}, '论文', '摘要', ${SOURCE}, 'news', ${url}, now(), now(), now(), true, 41)`;
  return articleId;
}
async function reset() {
  await sql`DELETE FROM psybrain_papers`;
  await sql`UPDATE psybrain_sync SET cursor = NULL, since = NULL, settled_through = NULL, synced_at = NULL, retry_at = NULL`;
  await sql`DELETE FROM articles WHERE source_id = ${SOURCE}`;
}

before(() => sql`INSERT INTO sources (id, name, kind, tier, content_role, first_party, tags) VALUES (${SOURCE}, 'PsyBrain 测试期刊', 'rss', 'T1', 'literature', true, ${["期刊"]})`);
beforeEach(async () => {
  await reset();
  remote = { window: [], snapshot: [], changes: [], cursor: "c1", fail: {} };
  calls.length = 0;
  asked = [];
  importer = async () => ({ articleId: null, status: "not_found" });
  process.env.COLLECT_ENABLED = "true";
});
after(async () => {
  await reset();
  await sql`DELETE FROM sources WHERE id = ${SOURCE}`;
  await api.close();
  await stopBoss();
  await closeDb();
});
const serve = (...papers: Paper[]) => { remote.window = papers; remote.snapshot = papers.map(synced); };

test("only the fields the choice needs are stored, never PsyBrain's own writing", async () => {
  const p = paper();
  serve(p);
  await sync();
  const stored = await row(p);
  assert.equal(stored.doi, p.doi);
  assert.equal(stored.score, 70);
  assert.equal(stored.species, "human");
  assert.equal(stored.url, p.links.aihot);
  assert.equal(stored.title, p.originalTitle);
  assert.doesNotMatch(JSON.stringify(stored), /对方/);
});

test("readers' conditions: human studies, no tools or datasets, 65 and over, a usable DOI", async () => {
  const good = paper({ score: 65, day: 1 }), review = paper({ score: 66, day: 1, design: "meta" });
  const refused = [
    paper({ day: 2, score: 64.9 }), paper({ day: 2, species: "rodent" }), paper({ day: 2, species: "multi" }), paper({ day: 2, species: null }),
    paper({ day: 2, design: "method" }), paper({ day: 2, doi: null, original: "https://example.com/a" }),
  ];
  serve(good, review, ...refused);
  const result = await sync();
  assert.deepEqual(await picked(), ids(good, review));
  assert.equal("noDoi" in result && result.noDoi, 1);
  assert.deepEqual(calls.map((c) => c.doi).sort(), [good.doi, review.doi].sort());
  assert.equal(calls.find((c) => c.doi === good.doi)!.title, good.originalTitle);
});

test("at most two a Beijing day, best score first", async () => {
  // 23:30 and 00:30 Beijing are different days although both are the same UTC day.
  const midnight = beijingMidnight(TODAY).getTime();
  const late = paper({ score: 66 }), early = paper({ score: 67 });
  late.discoveredAt = new Date(midnight - HOUR / 2).toISOString();
  early.discoveredAt = new Date(midnight + HOUR / 2).toISOString();
  const a = paper({ score: 80 }), b = paper({ score: 75 }), c = paper({ score: 70 });
  serve(late, early, a, b, c);
  await sync();
  assert.deepEqual(await picked(), ids(late, a, b));
  assert.equal((await row(late)).day, addDays(TODAY, -1));
  assert.equal((await row(early)).day, TODAY);
});

test("today and yesterday follow better papers; earlier days are final until PsyBrain withdraws one", async () => {
  const old = [paper({ day: 3, score: 66 }), paper({ day: 3, score: 67 })], yesterday = [paper({ day: 1, score: 66 }), paper({ day: 1, score: 67 })];
  serve(...old, ...yesterday);
  await sync();
  assert.deepEqual(await picked(), ids(...old, ...yesterday));
  const lateOld = paper({ day: 3, score: 90 }), lateYesterday = paper({ day: 1, score: 90 });
  serve(...old, ...yesterday, lateOld, lateYesterday);
  remote.changes = [lateOld, lateYesterday].map((p) => ({ op: "upsert", changedAt: NOW.toISOString(), item: synced(p) }));
  await sync();
  assert.deepEqual(await picked(), ids(...old, yesterday[1]!, lateYesterday));
  // Two days on, what was yesterday is final as well.
  const later = new Date(NOW.getTime() + 2 * DAY), best = paper({ day: 1, score: 99 });
  remote.changes = [{ op: "remove", changedAt: later.toISOString(), id: old[0]!.id }];
  serve(old[1]!, ...yesterday, lateOld, lateYesterday, best);
  await sync(later);
  assert.deepEqual(await picked(), ids(old[1]!, lateYesterday, best), "the days missed since the last sync are decided now");
  remote.changes = [];
  serve(old[1]!, ...yesterday, lateOld, lateYesterday, best, paper({ day: 1, score: 100 }));
  await sync(later);
  assert.deepEqual(await picked(), ids(old[1]!, lateYesterday, best));
});

test("each paper is dated by its discovery at PsyBrain, not by the sync that brought it", async () => {
  const old = paper({ day: 4 });
  serve(old);
  await sync();
  assert.equal(calls.find((c) => c.doi === old.doi)!.discoveredAt?.toISOString(), old.discoveredAt);
  const later = paper();
  serve(old, later);
  await sync(new Date(NOW.getTime() + HOUR));
  assert.equal(calls.find((c) => c.doi === later.doi)!.discoveredAt?.toISOString(), later.discoveredAt);
});

test("a withdrawal is followed even when a cached window still lists the paper", async () => {
  const kept = paper(), gone = paper(), turned = paper();
  serve(kept, gone, turned);
  await sync();
  remote.changes = [{ op: "remove", changedAt: NOW.toISOString(), id: gone.id }, { op: "upsert", changedAt: NOW.toISOString(), item: { ...synced(turned), selected: false } }];
  remote.window = [kept, gone];
  await sync();
  assert.equal((await row(gone)).selected, false);
  assert.equal((await row(turned)).selected, false);
  assert.deepEqual(await picked(), ids(kept));
});

test("a refused cursor restarts from the snapshot, which also withdraws what it no longer lists", async () => {
  const kept = paper({ day: 1 }), gone = paper({ day: 1 });
  serve(kept, gone);
  await sync();
  assert.deepEqual(asked, ["selected/snapshot", "items"]);
  remote.fail["selected/changes"] = () => new Reply(409, { code: "snapshot_required" });
  serve(kept);
  remote.cursor = "c2";
  asked = [];
  await sync();
  assert.deepEqual(asked, ["selected/changes", "selected/snapshot", "items"]);
  assert.equal((await row(gone)).selected, false);
  assert.equal((await sql`SELECT cursor FROM psybrain_sync`)[0]!.cursor, "c2");
});

test("cut-short, empty, malformed and refused answers leave the stored papers and the last sync as they were", async () => {
  const p = paper();
  serve(p);
  await sync();
  const state = await sql`SELECT * FROM psybrain_sync`;
  const later = new Date(NOW.getTime() + HOUR);
  remote.changes = [{ op: "remove", changedAt: later.toISOString(), id: p.id }];
  remote.cursor = "c2";
  const bad: Record<string, unknown> = {
    "half a page": { schemaVersion: 1, items: [p], page: { count: 30, hasMore: false, nextCursor: null } },
    "no next page": { schemaVersion: 1, items: [p], page: { count: 1, hasMore: true, nextCursor: null } },
    empty: { schemaVersion: 1, items: [], page: { count: 0, hasMore: false, nextCursor: null } },
    "another shape": { schemaVersion: 2, items: [] },
    "nothing valid": { schemaVersion: 1, items: [{ ...p, score: 170 }], page: { count: 1, hasMore: false, nextCursor: null } },
    outage: new Reply(500, {}),
  };
  for (const [name, answer] of Object.entries(bad)) {
    remote.fail.items = () => answer;
    await assert.rejects(sync(later), Error, name);
    assert.equal((await row(p)).selected, true, name);
    assert.deepEqual(await sql`SELECT * FROM psybrain_sync`, state, name);
  }
  // An empty snapshot would withdraw everything.
  remote.fail = { "selected/changes": () => new Reply(409, {}) };
  remote.snapshot = [];
  await assert.rejects(sync(later), /empty selection/);
  assert.equal((await row(p)).selected, true);
});

test("after a 429 nothing is asked until the time PsyBrain names", async () => {
  serve(paper());
  remote.fail.items = () => new Reply(429, {});
  await assert.rejects(sync(), /HTTP 429/);
  remote.fail = {};
  asked = [];
  assert.deepEqual(await sync(new Date(NOW.getTime() + 30_000)), { skipped: "Retry-After" });
  assert.deepEqual(asked, []);
  await sync(new Date(NOW.getTime() + 61_000));
  assert.equal((await picked()).length, 1);
});

test("a redirect is not followed", async (t) => {
  serve(paper());
  const elsewhere = http.createServer((req, res) => { res.writeHead(302, { location: `${api.url}${req.url}` }).end(); });
  await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve));
  process.env.PSYBRAIN_API_URL = `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}`;
  t.after(() => { process.env.PSYBRAIN_API_URL = api.url; elsewhere.close(); });
  await assert.rejects(sync(), /Too many redirects/);
  assert.deepEqual(asked, []);
});

test("with collection off nothing is asked", async () => {
  process.env.COLLECT_ENABLED = "false";
  assert.deepEqual(await sync(), { skipped: "COLLECT_ENABLED=false" });
  assert.deepEqual(asked, []);
});

test("entries with a foreign address, a bad id, an impossible score or another column are refused one by one", async () => {
  const good = paper();
  const foreign = paper(), badId = paper(), badScore = paper(), future = paper(), tool = paper({ category: "tools" });
  foreign.links.aihot = `https://evil.example/items/${foreign.id}`;
  badId.id = "../admin";
  badScore.score = 101;
  future.discoveredAt = new Date(Date.now() + 5 * DAY).toISOString();
  serve(good, foreign, badId, badScore, future, tool);
  remote.snapshot = [synced(good)];
  const result = await sync();
  assert.equal("invalid" in result && result.invalid, 4);
  assert.deepEqual((await sql`SELECT id FROM psybrain_papers`).map((r) => r.id), [good.id]);
});

test("a DOI that contradicts the original address is not used (s41583-026-01118-1 filed as …01119-0)", async () => {
  const wrong = paper({ doi: "10.1038/s41583-026-01119-0", original: "https://www.nature.com/articles/s41583-026-01118-1" });
  // An Elsevier address says nothing about the DOI; the title check of the import covers it.
  const elsevier = paper({ doi: "10.1016/j.brs.2026.103285", original: "https://www.sciencedirect.com/science/article/pii/S1935861X26002627?dgcid=rss_sd_all" });
  serve(wrong, elsevier);
  const result = await sync();
  assert.equal("doiMismatch" in result && result.doiMismatch, 1);
  assert.equal((await row(wrong)).doi, null);
  assert.deepEqual(calls.map((c) => c.doi), [elsevier.doi]);
  // PsyBrain corrects it: the paper becomes a pick.
  const corrected = { ...wrong, doi: "10.1038/s41583-026-01118-1" };
  serve(corrected, elsevier);
  await sync();
  assert.equal((await row(wrong)).doi, corrected.doi);
  assert.ok(calls.some((c) => c.doi === corrected.doi));
});

test("the sync endpoints, which omit species, design and often the DOI, do not erase them", async () => {
  const p = paper({ score: 70 });
  serve(p);
  await sync();
  const { doi: _doi, ...bare } = synced(p);
  remote.window = [paper({ day: 1 })];
  remote.changes = [{ op: "upsert", changedAt: NOW.toISOString(), item: { ...bare, score: 72 } }];
  await sync();
  const stored = await row(p);
  assert.deepEqual([stored.score, stored.species, stored.design, stored.doi, stored.doi_issue], [72, "human", "causal", p.doi, null]);
});

test("papers from before the first synced day are never added", async () => {
  const recent = paper(), older = paper({ day: 20 });
  serve(recent);
  remote.snapshot.push(synced(older));
  await sync();
  assert.deepEqual((await sql`SELECT id FROM psybrain_papers`).map((r) => r.id), [recent.id]);
});

test("preprint spellings name one paper", () => {
  const same = (doi: string, ...urls: string[]) => { for (const url of urls) assert.ok(paperKeys(null, url).some((k) => paperKeys(doi, "https://doi.org/").includes(k)), url); };
  same("10.64898/2026.12.18.775198", "https://www.biorxiv.org/content/10.64898/2026.12.18.775198v1?rss=1", "https://www.biorxiv.org/content/10.64898/2026.12.18.775198v2.full");
  same("10.48550/arxiv.2612.34411", "https://arxiv.org/abs/2612.34411", "https://arxiv.org/pdf/2612.34411v2");
  same("10.31234/osf.io/9avsy", "https://osf.io/9avsy", "https://osf.io/preprints/psyarxiv/9avsy_v1", "https://doi.org/10.31234/osf.io/9avsy");
  same("10.31234/wuc9z", "https://www.psyarxiv.org/preprint/wuc9z", "https://doi.org/10.31234/wuc9z_v2");
  same("10.1371/journal.pbio.3004156", "https://journals.plos.org/plosbiology/article?id=10.1371/journal.pbio.3004156");
  assert.ok(!paperKeys("10.1038/s41583-026-01119-0", "https://doi.org/").some((k) => paperKeys(null, "https://www.nature.com/articles/s41583-026-01118-1").includes(k)));
});

test("imports: stored once, a miss waits, a paused source costs no try, an error is kept and retried", async () => {
  const [created, missing, paused, broken] = [paper({ day: 1 }), paper({ day: 2 }), paper({ day: 3 }), paper({ day: 4 })];
  serve(created, missing, paused, broken);
  const stored: string[] = [];
  importer = async (doi) => {
    if (doi === created.doi) return { articleId: (stored[0] = await article(`https://example.com/${T}/created`)), status: "created" };
    if (doi === paused.doi) return { articleId: null, status: "paused" };
    if (doi === broken.doi) throw new Error("Crossref HTTP 503");
    return { articleId: null, status: "not_found" };
  };
  const result = await sync();
  assert.ok("imported" in result);
  assert.deepEqual([result.imported, result.notFound, result.paused, result.failed], [1, 1, 1, 1]);
  assert.equal((await row(created)).article_id, stored[0]);
  assert.deepEqual([(await row(missing)).import_status, (await row(missing)).attempts], ["not_found", 1]);
  assert.deepEqual([(await row(paused)).import_status, (await row(paused)).attempts], ["paused", 0]);
  const failed = await row(broken);
  assert.deepEqual([failed.import_status, failed.attempts, failed.last_error], ["failed", 1, "Crossref HTTP 503"]);
  // Nothing is due yet.
  calls.length = 0;
  await sync();
  assert.equal(calls.length, 0);
  await sql`UPDATE psybrain_papers SET next_try_at = now() WHERE id = ${broken.id}`;
  await sql`UPDATE psybrain_papers SET next_try_at = now(), attempts = 5 WHERE id = ${missing.id}`;
  await sync();
  assert.deepEqual(calls.map((c) => c.doi), [broken.doi], "given up after the last try");
  // PsyHOT's own judgement is untouched.
  const [p] = await sql`SELECT score, selected FROM publications WHERE article_id = ${stored[0]!}`;
  assert.deepEqual([p!.score, p!.selected], [41, false]);
});

test("papers already here are matched without an import, and carry a score only while PsyBrain selects them", async () => {
  const byUrl = paper({ species: "rodent", score: 71.5, doi: "10.1038/s41593-026-02531-6", original: "https://www.nature.com/articles/s41593-026-02531-6" });
  const byPii = paper({ doi: `10.1016/${T}`, original: "https://www.sciencedirect.com/science/article/pii/S1053811926007317?dgcid=rss_sd_all" });
  const local = await article("https://www.nature.com/articles/s41593-026-02531-6");
  const elsevier = await article("https://www.sciencedirect.com/science/article/pii/S1053811926007317");
  const other = await article(`https://example.com/${T}/other`);
  serve(byUrl, byPii);
  await sync();
  assert.deepEqual(calls, []);
  const refs = await loadPsyBrainRefs([local, elsevier, other]);
  assert.deepEqual([...refs].sort(), [[local, { score: 71.5, url: byUrl.links.aihot }], [elsevier, { score: 70, url: byPii.links.aihot }]].sort());
  // A merged duplicate shows it on the article that stayed.
  await sql`UPDATE articles SET duplicate_of = ${other} WHERE id = ${elsevier}`;
  assert.deepEqual([...(await loadPsyBrainRefs([other, elsevier])).keys()], [other]);
  // A withdrawn item gets none, and neither does a paper PsyBrain dropped.
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${other}`;
  remote.changes = [{ op: "remove", changedAt: NOW.toISOString(), id: byUrl.id }];
  serve(byPii);
  await sync();
  assert.equal((await loadPsyBrainRefs([local, other])).size, 0);
});

test("a coverage source's article is never taken for the paper", async () => {
  const p = paper({ doi: `10.1234/${T}.coverage` });
  await article(`https://doi.org/${p.doi}`);
  await sql`UPDATE sources SET content_role = 'coverage' WHERE id = ${SOURCE}`;
  try {
    serve(p);
    await sync();
    assert.equal((await row(p)).article_id, null);
  } finally {
    await sql`UPDATE sources SET content_role = 'literature' WHERE id = ${SOURCE}`;
  }
});
