# 科研信源

科研改版接入和改道的信源：为什么收、从哪里取、多久更新、样例和已知局限。核对日期 2026-12-25（用仓库自己的抓取函数各真实抓取一次）。配置在 `industry/sources.json`，已有数据库由迁移 `0068_research_sources.sql`、`0069_wiley_journals.sql`、`0071_source_access.sql` 更新，测试在 `tests/research-sources.test.ts`。

## 论文

期刊都从 Crossref 的公开接口取。共同规则：只要带摘要的记录（`has-abstract:true`）。更正、勘误、读者来信、封面和目录在 Crossref 里没有摘要，因此不会进来；少数带占位摘要的更正和撤稿声明再按标题排除。

| 信源 | 为什么收 | 取法 | 更新频率 | 样例标题 |
| --- | --- | --- | --- | --- |
| JAMA Psychiatry `rss-jama-psychiatry` | 精神医学主要期刊。出版社的 RSS 从 2026-10-23 起拒绝服务器访问（HTTP 403），并且只列当期 | ISSN 2168-622X，按登记时间（等于上线日）取最近 50 篇 | 每周约 3–4 篇 | Inflammatory and Anhedonic Response to Immune Challenge in Major Depression |
| World Psychiatry `rss-world-psychiatry` | 同上，RSS 从 2026-12-16 起 403 | ISSN 2051-5545，发表日取上线日 | 一年三期，每期约 7 篇长文 | Network analysis of the genetic relationships between twenty psychiatric and substance use disorders |
| 另外 9 本 Wiley 期刊（Cognitive Science、Developmental Science、JCPP、British Journal of Educational Psychology、Legal and Criminological Psychology、Counselling and Psychotherapy Research、Journal of Counseling & Development、Journal of Organizational Behavior、Personnel Psychology） | 原本就在收，RSS 从 2026-12-16 起全部 403 | 各自的电子刊号，按登记时间取最近 25 篇，沿用站内已存的地址 | 合计每周约 10–15 篇 | Language Universals in Sentence Length Across 35 Languages: Generality and Variation in EPNB Profiles |
| 心理科学 `web-xinlikexue` | 中国心理学会会刊之一，原来只靠付费公众号跟踪 | 期刊官网当期目录，日期取文章页的“发布日期”（刊出日期往往早两周） | 双月刊，每期约 20 篇 | 从时间折扣到单维占优：跨期选择中双策略机制的计算 |
| PsyArXiv `json-psyarxiv` | 心理学主要预印本平台。2026-12-03 离开 OSF，旧接口不再更新 | DOI 前缀 10.31234，按登记时间取最近 80 条 | 每天约 23 篇，最多约 50 篇 | Adaptive Threat Processing Under Uncertainty: Toward an Integrative Framework of Appraisal, Attention, and Behavior |
| Psychotherapy and Psychosomatics `json-psychotherapy-psychosomatics` | 心理治疗与心身医学的重要期刊 | ISSN 1423-0348，按上线日取最近 15 篇 | 每月 5–8 篇 | Heart Rate Variability in Psychotherapy: A Meta-Analysis of Treatment-Related Change |
| Journal of Medical Internet Research `json-jmir` | 数字心理健康研究的主要期刊 | ISSN 1438-8871，按上线日取最近 50 篇，标题或摘要须含心理、精神健康词 | 过滤后每天 1–2 篇 | Mental Health Benchmarks for Large Language Models: Systematic Scoping Review |

### 已知局限

- **JAMA Psychiatry**：电子刊号 2168-6238 在 Crossref 查不到文章，必须用印刷刊号。约一半条目是观点和研究短报，Crossref 只有一句导语，不算摘要。撤稿声明没有摘要，不会从这里进来，由 Retraction Watch 覆盖。
- **World Psychiatry**：出版社登记很晚。2026 年 9 月 15 日上线的一期到 11 月 6 日才进 Crossref，所以新一期可能晚几周出现，并按实际上线日归档。
- **《中国临床心理学杂志》**：官网拒绝名称里带 Bot 的访问，不绕过，没有接入。
- **Crossref 限流**：同时来几个请求就会返回 429。迁移 0071 把各刊的抓取错开两分钟，请求带站点公开的联系邮箱，进限流更宽的通道。
- **Wiley**：Counselling and Psychotherapy Research 和 Journal of Counseling & Development 在 2026 年 12 月换过子域名，当时有 69 篇论文按新地址又存了一份，至今仍是两条；改道后按原地址取，不会再增加。没有摘要的条目（多为短评）不再进来。
- **PsyArXiv**：见下一节。
- **JMIR**：投稿阶段的手稿也会登记 DOI（标题带“(Preprint)”），比发表早几周到几个月，所以按上线日排序，不按登记日。JMIR Mental Health 和 JMIR AI 原来按登记日取，每 25 条里约一半是这类手稿，2026-12-25 起同样改按上线日。关键词会放进少量只在摘要里提到焦虑、抑郁的一般医疗研究，由后面的预筛处理。

### PsyArXiv 怎么分清新论文和旧论文

看 DOI 的写法：

- `10.31234/osf.io/…` 是 OSF 时期的论文，不收。
- `10.31234/…`（没有 `osf.io`）是 12 月 3 日之后在新站首次发布的论文，收。
- 以 `_v1`、`_v2` 结尾的是版本记录，不收，每篇论文只留一条。

不能用 Crossref 的 `posted` 日期判断：它是最新一版的日期，旧论文改一版就变成当天。12 月 3 日到 24 日登记的 694 条论文记录中有 181 条是旧论文，其中 37 条站内早已收录。发表日用 `created`，即新站首次登记的时间。

实测误差：

- 收下的 513 条没有一条与站内旧条目同号。3 条与旧条目同题，是作者在新站重新上传、拿到新编号，会成为新条目（约 0.6%）。
- 12 月 2 日和 3 日在 OSF 发布的 50 篇里，有 13 篇旧接口停更前没有列出来（多半在等审核），按上面的规则也不会补进来。
- 旧论文的修订版不会更新站内条目。

地址用新站的 `www.psyarxiv.org/preprint/<编号>`。同一编号的 `osf.io` 地址和新站地址在入库时视为同一份材料（`content/materials.ts`）。

### 断更期间的补收

- **JAMA Psychiatry**：不用另外操作。迁移后的第一次抓取就取回 2026-09-16 以来的 50 篇。
- **World Psychiatry**：没有缺口，最近一期在断更前已收录。第一次抓取会给其中 7 篇长文补上摘要，并各重新分析一次。
- **Wiley 9 本期刊**：不用另外操作，第一次抓取会补回断更期间的论文。Crossref 的摘要与原来 RSS 的文字不同，约 90 篇旧文会各重新分析一次，约 ¥0.7。
- **PsyArXiv**：平时每次最多存 60 篇，第一次抓取只补到最近两天多。更早的部分用现有的“首次导入”流程一次取回：先等迁移后的第一次正常抓取完成，再执行

  ```sql
  UPDATE sources SET cursor = cursor - 'initializedAt' - 'listingKeys', next_fetch_at = now(),
    config = jsonb_set(jsonb_set(config, '{url}', to_jsonb(replace(config->>'url', 'rows=80', 'rows=1000'))), '{_aihot,initialBackfillLimit}', '1000')
  WHERE id = 'json-psyarxiv';
  ```

  等这一次抓取成功（`cursor` 里重新出现 `initializedAt`）后还原：

  ```sql
  UPDATE sources SET cursor = cursor - 'listingKeys',
    config = jsonb_set(jsonb_set(config, '{url}', to_jsonb(replace(config->>'url', 'rows=1000', 'rows=80'))), '{_aihot,initialBackfillLimit}', '5')
  WHERE id = 'json-psyarxiv';
  ```

  Crossref 一次最多给 1000 条，按目前的量要在 2027 年 1 月初之前做。补进来的论文会照常预筛和评分，执行前先看当天的模型预算。

补进来的旧论文不会挤进当天：发现时已超过 48 小时，或来自首次导入的条目，都按发表日排列，不推送，也不进日报。

## 科研政策与出版

2026-12-25 从香港服务器实测，NIH 的两个信源和 openRxiv 返回人机验证（HTTP 403）。不绕过，先停用（迁移 0071），配置保留；对方放行后在后台启用即可。

`content_role` 都是 `notice`：只有被归为“科研政策与出版”或“临床指南”的条目才会公开。每 6 小时查一次。

| 信源 | 为什么收 | 地址 | 更新频率 | 样例标题 | 已知局限 |
| --- | --- | --- | --- | --- | --- |
| NIH · 资助政策变更通知 `web-nih-policy-notices` | 精神健康研究最大资助方的正式规则 | grants.nih.gov/policy-and-compliance/notice-of-policy-changes | 每月 1–3 条 | Continuation of Modifications to Peer Review Practices | 面向全部生物医学；只读最近 19 条 |
| NIH · Extramural Nexus `rss-nih-extramural-nexus` | 同一机构对规则的解释和预告 | grants.nih.gov/news-events/nih-extramural-nexus-news/rss-feed | 每月 8–10 条 | NIH Director Statement on Transparency in Scientific Contributions | 含答疑和活动，按标题去掉放假、网络讲座、小企业、动物实验等 |
| openRxiv `rss-openrxiv` | bioRxiv 和 medRxiv 的运营方，发布收稿与 AI 规则 | openrxiv.org/feed | 每月约 1–2 条 | How we’re approaching AI at bioRxiv and medRxiv | 偶有人事和产品消息 |
| SIPS `rss-sips` | PsyArXiv 的主办方 | improvingpsych.org/feed | 每年约 8 条 | PsyArXiv has a new home! | 含奖项和年会消息 |
| FABBS `rss-fabbs` | 美国脑与行为科学学会的联合会，跟踪资助、出版和科研诚信政策 | fabbs.org/feed | 每月约 10 条 | NIH Update: New Funding Principles, Preprint Requirement, and Institute Leadership Changes | 不是规则发布方，定为 T2；已排除人物介绍和自身消息；订阅只列最近 10 条 |
| 国家自然科学基金委 · 项目指南 `web-nsfc-guides` | 国内基础研究的主要资助方 | nsfc.gov.cn/p1/3381/2824/zntg.html | 过滤后每月约 1–2 条 | 关于发布“脑科学与类脑研究”国家科技重大专项2027年度第一批项目申报指南的通告 | 见下 |
| 国家自然科学基金委 · 通知公告 `web-nsfc-notices` | 评审结果、监督检查、科研诚信处理 | nsfc.gov.cn/p1/3381/2822/tzsm1.html | 过滤后每月约 1 条 | 国家自然科学基金委员会关于2024-2025年度项目资金监督检查情况的通报 | 见下 |

基金委两个列表覆盖所有学科，只收标题含心理、精神、脑科学、认知、医学科学部、生命科学部，或申请、评审、诚信、伦理等规则词的条目。长标题在列表里被截断，由详情页补全；关键词若正好在被截掉的部分，会漏收。该网站有时不发完整的证书链，校验会失败（12 次访问中有 8 次，两小时后连续 10 次正常）。不关闭证书校验，失败后等下一次抓取。

## 查过但没有收的

| 候选 | 原因 |
| --- | --- |
| NIH 科学政策办公室、COPE、美国人类研究保护办公室（OHRP）、APA | 拒绝程序访问，不绕过 |
| NIMH 通知与信息 | 列表改由脚本加载，页面里没有条目 |
| 美国科研诚信办公室（ORI）、联邦公报“科研不端认定” | 最近一条分别是 2026 年 8 月和 5 月；Retraction Watch 已覆盖 |
| NIH 资助公告 RSS、NSF 资助 RSS、UKRI 资助机会 | 几乎全是单次申报通知，评分规则已写明不算；NSF 的还没有日期 |
| UKRI 新闻、NSF 新闻、Wellcome、ERC | 与心理和精神医学基本无关，或近期没有更新 |
| cOAlition S | 最近一条是 2026-06-30 |
| ICMJE | 与投稿规范直接相关，但页面只写月份，没有可用日期 |
| CoARA、DORA、DOAJ | 条目稳定但很泛，近三个月没有专门涉及心理或精神医学的内容 |
| Scholarly Kitchen、STM、Crossref 和 arXiv 博客 | 评论、行业立场或运维公告 |
| UKRIO、EASE、EQUATOR、PSA、OSF 博客 | 打不开或没有可读的列表 |
| 科技部、国家新闻出版署、中国政府网（科研诚信、科技伦理、学术期刊等检索）、全国哲社办 | 近三个月没有相关条目，或列表无法解析 |
