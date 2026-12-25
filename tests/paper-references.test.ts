import assert from "node:assert/strict";
import { test } from "node:test";
import { extractPaperReferences, paperDoiFromUrl, paperPiiFromUrl, normalizePaperTitle } from "@aihot/backend/content/paper-references";

test("DOIs in prose and publisher links retain balanced parentheses and deduplicate", () => {
  const refs = extractPaperReferences("doi: 10.1016/S2215-0366(26)00326-3. https://doi.org/10.1016/S2215-0366(26)00326-3；");
  assert.deepEqual(refs, [{ key: "doi:10.1016/s2215-0366(26)00326-3", doi: "10.1016/s2215-0366(26)00326-3", title: null, pii: null, primary: true }]);
  assert.equal(paperDoiFromUrl("https://www.nature.com/articles/s44184-026-00249-8?utm_source=wechat"), "10.1038/s44184-026-00249-8");
  assert.equal(paperDoiFromUrl("https://www.nature.com.evil.test/articles/s44184-026-00249-8"), null);
  assert.equal(paperDoiFromUrl("https://www.thelancet.com/journals/lanpsy/article/PIIS2215-0366(26)00274-9/fulltext?rss=yes"),"10.1016/s2215-0366(26)00274-9");
  assert.equal(paperPiiFromUrl("https://www.thelancet.com/journals/lanpsy/article/PIIS2215-0366(26)00274-9/fulltext"),"S2215036626002749");
  assert.equal(normalizePaperTitle('[Articles] A clinical trial'),normalizePaperTitle('A clinical trial'));
  assert.notEqual(normalizePaperTitle('[18F] Binding in the brain'),normalizePaperTitle('[11C] Binding in the brain'));
});

test("explicit titles, bibliographies and ScienceDirect links yield bounded references", () => {
  const refs = extractPaperReferences("论文信息 原题 Benchmarking Language Models for Clinical Safety: A Primer for Mental Health Professionals 期刊 Psychotherapy and Psychosomatics 作者 A. B. DOI https://doi.org/10.1159/000553576");
  assert.equal(refs.length, 1, "a title alongside one DOI is the same reference");
  assert.equal(refs[0]!.title, "Benchmarking Language Models for Clinical Safety: A Primer for Mental Health Professionals");
  assert.equal(extractPaperReferences("文献来源 Hald, A. N. (2026). Divorce conflict and health across the divorce process: A 10-year observational study. British Journal of Health Psychology, 31.")[0]!.title, "Divorce conflict and health across the divorce process: A 10-year observational study");
  assert.equal(extractPaperReferences("https://www.sciencedirect.com/science/article/pii/S0165032726001234")[0]!.pii, "S0165032726001234");
  assert.equal(extractPaperReferences(Array.from({ length: 30 }, (_, i) => `10.1234/paper-${i}`).join(" ")).length, 8);
});

const primary = (text: string, html?: string) => extractPaperReferences(text, html).filter((r) => r.primary).map((r) => r.doi ?? r.pii ?? r.title);

test("ordinary Chinese headlines and arbitrary or private URLs never become fetch targets", () => {
  assert.deepEqual(extractPaperReferences("论文让我们认识自己 https://127.0.0.1/private https://example.org/a https://sciencedirect.com.evil.test/science/article/pii/S0165032726001234"), []);
  assert.equal(normalizePaperTitle("Anxiety–depression: A trial"), normalizePaperTitle("Anxiety-depression: A trial"));
  assert.equal(extractPaperReferences("论文标题：青少年情绪调节与心理健康的纵向关系 期刊 心理学报")[0]?.title,"青少年情绪调节与心理健康的纵向关系");
});

test("the reported paper's metadata section precedes incidental background citations at the scan limit",()=>{
  const background=Array.from({length:12},(_,i)=>`10.1234/background-${i}`).join(' ');
  const refs=extractPaperReferences(background+' 论文信息 DOI 10.1159/main-study');
  assert.equal(refs[0]?.doi,'10.1159/main-study');assert.equal(refs[0]?.primary,true);assert.equal(refs.length,8);
  assert.ok(refs.slice(1).every((r) => !r.primary));
});

test("the December cognitive reappraisal report identifies the October paper from its original-paper section", () => {
  const refs = extractPaperReferences("12 月 3 日，认知重评研究解读\n论文信息\nDOI: 10.1038/s41586-026-11203-1\n参考文献\n10.1234/background");
  assert.deepEqual(refs.map((r) => [r.doi, r.primary]), [["10.1038/s41586-026-11203-1", true], ["10.1234/background", false]]);
});

test("WeChat accounts name their paper under a label, at the head, or as the only work listed", () => {
  // 认知神经科学前沿文献分享
  assert.deepEqual(primary("论文信息： A shared meaning component across languages in the human brain 发表时间： 2026-11-23 发表期刊： Nature Neuroscience DOI： 10.1038/s41593-026-02523-6 作者： Andrea Gregor de Varda"), ["10.1038/s41593-026-02523-6"]);
  // MindSeek opens with the citation, and some have no DOI.
  assert.deepEqual(primary("情绪与大脑 · 科普系列 | 参考文献：Morgan, J., Thompson, B., Jennings, E., & Murgatroyd, C. (2026). Epigenetic clocks and adverse childhood experiences: a meta-analysis. Molecular Psychiatry. 人们常说"),
    ["Epigenetic clocks and adverse childhood experiences: a meta-analysis"]);
  // 医脉通 closes with one entry; 中国科学报 breaks the address and may cover three papers of one team.
  assert.deepEqual(primary(`${"正文。".repeat(700)}文献索引：Yano OL, Perrotte G, et al. Lithium for suicide prevention: umbrella review and meta-analysis. Am J Psychiatry. 2026 Nov 18 [Epub ahead of print]. doi: 10.1176/appi.ajp.20260631. 点击`), ["10.1176/appi.ajp.20260631"]);
  assert.deepEqual(primary(`${"正文。".repeat(700)}相关论文信息： h ttps://doi.org/10.1002/mds.70562 https://doi.org/10.1002/mds.70346 https://doi.org/10.1016/j.ebiom.2026.106503`),
    ["10.1002/mds.70562", "10.1002/mds.70346", "10.1016/j.ebiom.2026.106503"]);
  assert.deepEqual(primary(`${"正文。".repeat(700)}参考文献 Huang, A., & Talhelm, T. (2026). Traditional sea fishing combines collectivist and individualist cultural traits. Proceedings of the National Academy of Sciences.`),
    ["Traditional sea fishing combines collectivist and individualist cultural traits"]);
});

test("two papers under one label are both interpreted; a bibliography, a digest and a passing footnote are not", () => {
  assert.deepEqual(primary("锂盐研究汇总\n论文信息\nDOI: 10.1234/lithium-a\nDOI: 10.1234/lithium-b"), ["10.1234/lithium-a", "10.1234/lithium-b"]);
  const body = "担忧，活在未来的痛苦。".repeat(120);
  assert.deepEqual(primary(`${body}参考文献 [1] Berenbaum, H. (2007). The relation between worrying and concerns. Behaviour Research and Therapy, 45(2), 301–311. https://doi.org/10.1016/j.brat.2006.03.009 [2] LaFreniere, L. S. (2020). Exposing Worry’s Deceit. Behavior Therapy, 51(3), 413–423. https://doi.org/10.1016/j.beth.2019.07.003`), []);
  assert.deepEqual(primary(`${body}参考文献 1. Goldstone, R. (2009). A. Vision Research, 49. 2. Landy, D. (2011). B. Frontiers, 2. doi:10.3389/fpsyg.2011.00385 3. Fine, I. (2002). C. Cognition, 3.`), [], "the one DOI among three works says nothing");
  assert.deepEqual(primary([1, 2, 3, 4, 5].map((n) => `0${n}｜论文： Study ${n} 期刊： NeuroImage DOI： https://doi.org/10.1016/j.neuroimage.2026.12224${n} 正文。`).join("\n")), []);
  assert.deepEqual(extractPaperReferences("12 月 15 日新闻：2024 年的一篇综述重新审视了心理健康研究"), []);
});

test("a news story's own study is told from the ones it links along the way", () => {
  const link = (doi: string, words: string) => `<a href="https://doi.org/${doi}">${words}</a>`;
  // PsyPost: the closing credit decides, whatever else is "new" or "published".
  const psypost = `<p>Researchers have just published ${link("10.1016/j.newer.2026.1", "a new paper")} on a related question.</p><p>Earlier work appeared in ${link("10.1016/j.old.2019.1", "Cognition")}.</p>
    <p>The study, “${link("10.1016/j.bpsc.2026.10.001", "Neurobehavioral Correlates of Intention Attribution")},” was authored by Buket Sen and Gianluigi Giannini.</p>`;
  assert.deepEqual(primary("", psypost), ["10.1016/j.bpsc.2026.10.001"]);
  // The Transmitter and MedPage name it in the first paragraphs.
  assert.deepEqual(primary("", `<p>Neurons keep track of the best outcome, according to a <a href="https://www.science.org/doi/10.1126/science.aeh5125">study</a> published today in Science.</p><p>Grid cells have been found in ${link("10.1038/nature03721", "rats")}.</p>`), ["10.1126/science.aeh5125"]);
  assert.deepEqual(primary("", `<p>The pooled risk was HR 1.08, they wrote in <a href="https://alz-journals.onlinelibrary.wiley.com/doi/10.1002/alz.72067">Alzheimer's &amp; Dementia</a>.</p><p>${link("10.1016/s2666-7568(25)00122-9", "Another review")} found no evidence.</p>`), ["10.1002/alz.72067"]);
  // A round-up of old studies has no study of its own; a story resting on a single one does.
  const old = (doi: string, year: number) => `<p>A ${year} study published in ${link(doi, "Appetite")} surveyed 170 students.</p>`;
  assert.deepEqual(primary("", old("10.1016/j.appet.2015.11.020", 2015) + old("10.1016/j.appet.2006.01.019", 2006)), []);
  assert.deepEqual(primary("", old("10.1016/j.appet.2015.11.020", 2015)), ["10.1016/j.appet.2015.11.020"]);
  assert.deepEqual(primary("", `<p>Is he built this way? In a 2022 fMRI ${link("10.3389/fpsyg.2022.800275", "study")}, surfers watched videos.</p>`), []);
  assert.deepEqual(primary("", `<p>Loss carries a ${link("10.1093/pubmed/fdt101", "heightened risk of death")}.</p>`), []);
});

test("one paper written several ways is one reference", () => {
  const id = "3z3rm";
  assert.deepEqual(primary(`论文信息 https://www.psyarxiv.org/preprint/${id}/v1 DOI: 10.31234/${id}_v1`, `<a href="https://osf.io/preprints/psyarxiv/${id}_v1">原文</a>`).length, 1);
  const lancet = extractPaperReferences("论文信息 https://www.sciencedirect.com/science/article/pii/S2215036626003068 DOI: 10.1016/S2215-0366(26)00306-8");
  assert.deepEqual(lancet.map((r) => r.key), ["doi:10.1016/s2215-0366(26)00306-8"]);
  assert.deepEqual(extractPaperReferences("数据：https://doi.org/10.5281/zenodo.123456 https://doi.org/10.17605/OSF.IO/ABCDE"), [], "deposits are not papers");
});

test("a Nature reply link and the conflicting original DOI cannot confirm either paper", () => {
  const refs = extractPaperReferences("讨论原文： https://nature.com/articles/s41583-026-01118-1\nDOI: 10.1038/s41583-026-01119-0");
  assert.deepEqual(new Set(refs.map((ref) => ref.doi)), new Set(["10.1038/s41583-026-01118-1", "10.1038/s41583-026-01119-0"]));
  assert.ok(refs.every((ref) => !ref.primary));
});

test("contact details and identifiers inside arbitrary URLs are excluded from metadata leads", () => {
  assert.deepEqual(extractPaperReferences("原题：Effects of Sleep on Attention contact: researcher@example.com"), []);
  assert.deepEqual(extractPaperReferences("论文题名：Effects of Sleep on Attention +1 (212) 555-0100"), []);
  assert.deepEqual(extractPaperReferences("原文链接：https://example.org/10.1038/s41586-026-11203-1?reader=private"), []);
});
