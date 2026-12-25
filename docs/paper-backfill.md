# 从解读找到原论文

站内的内容主体是论文。公众号、媒体和博客（信源 `content_role = 'coverage'`）不独立成条：后台读它们的正文，找出它们在讲哪篇论文，按 DOI 收录论文，再把解读挂到论文下面。

## 扫描哪些报道

`content.paper-backfill` 每十分钟扫描至多一百篇：信源为 `coverage`、`editorial`（停用的信源不再有新报道，已有的照样读）；报道有正文、近三十天发现、不是重复条目、未撤回、未标为推广。报道不需要在内容池里，也不需要有 `publications` 行。扫描记录绑定正文版本，报道改版后旧关联立即失效，再按新正文重认。

## 主论文与顺带引用

每篇报道至多保留八条引用，分两种，存于 `paper_references.is_primary`：

- **主论文**（`true`）：报道讲的就是它。依据是论文信息标签区、文首或文末的题名引文、「The study … was authored by」句式、新闻开头对新研究的介绍，或全文唯一的引用。
- **顺带引用**（`false`）：参考文献、背景研究。只记录，不收录、不展示、不计热度。

认出超过三篇主论文的按简报处理，全部算顺带引用。页面地址与 DOI 对不上时都不算。判定只看正文，不调用模型；拿不准时算顺带引用，所以会漏，少误挂。实现与规则在 `content/paper-references.ts`。

## 按 DOI 收录论文

`importPaperByDoi`（`content/paper-import.ts`）是唯一入口，解读和 PsyBrain 联动都用它：

- 元数据来自 Crossref、Europe PMC、OpenAlex；arXiv、PsyArXiv 等预印本另有各自的来源。Crossref 未登记的 bioRxiv、medRxiv DOI 改查 `api.biorxiv.org`。都是免费接口，只发送学术标识或题名；Crossref 另带站点公开的联系邮箱（`SITE.contactEmail`），这是它对自动访问的要求。已撤稿的论文（Crossref 的 `updated-by` 里有撤稿、撤回）不收。
- 没有 DOI 时，用出版商 PII 或题名在 Crossref 里找，必须唯一且题名一致。
- 同一 DOI 只有一条，并发收录和后来的期刊采集都复用它。只有题名相同时，须是同一期刊才算同一篇。已有条目缺摘要时补上并重新处理。
- 期刊信源已存在就挂在它下面；已暂停的期刊不会被绕过，每天再看一次。站内没有的期刊建一个只收引用论文的 `external` 入口，不会因此订阅整本期刊。
- **发表九十天内**的论文算新论文，照常评分、可入选；在时间线上排在解读被发现的那天，所以首次上线重扫旧报道时不会挤在同一天；早于三天前的不再进当天的日报。更早的论文只归档：有详情页，能展示解读，不进精选。

收录后走现有的预筛、评分、摘要翻译和预算规则。被解读引用不影响论文评分。未找到或出错的引用按 6、24、72、168 小时退避，最多核验五次。

## 解读怎么展示

`loadPaperDiscussions`（`publication/paper-links.ts`）按论文取解读：每个信源一篇，至多十篇；有阅读量的按阅读量排，没有的按点赞、收藏、评论、分享之和排，都没有的按时间排。链接指向原文地址。撤回、隔离、推广、改版后未重认的报道不展示；论文不在公开内容池时也不展示。

## 热度

`syncPaperCoverage`（`events/group.ts`）在每轮补收后执行：论文已有事件时，它的解读作为讨论证据（`story_signals.kind = 'signal'`）计入，时间用解读的发表时间，同一账号只算一个参与方。解读不建事件。关联失效后，最迟下一轮移除。

## 公众号互动数据

`content.paper-metrics` 每三小时检查一次：一篇公开论文有两条以上公众号解读时，对其中发表满四十八小时、不超过七天的，向 EveryInfra 查一次阅读和互动数，写入 `articles.raw`。这是付费调用，每篇只查一次（`paper_reference_scans.metrics_asked_at`），用单独的额度 `everyinfra:metrics`（每天五次），不占公众号采集的份额。预算不足或接口暂时拒绝时下轮再试，其他失败不再查。查不到只影响排序。

## 开关与迁移

- `COLLECT_ENABLED=false` 或 `PAPER_BACKFILL_ENABLED=false`：停止扫描、收录、热度同步和互动数据查询。
- 没有 `EVERYINFRA_API_KEY`：不查互动数据。
- 迁移：`0064_paper_references.sql`、`0066_paper_evidence.sql`。0066 会清空旧扫描记录，上线后近三十天的报道按新规则重扫；每轮至多核验十篇论文，首轮补收需要几个小时。

## 测试

`tests/paper-references.test.ts`（识别规则）、`tests/paper-import.test.ts`（收录）、`tests/paper-backfill.test.ts`（扫描、关联、展示、热度、互动数据）。外部接口都用本地替身。

## 引用导出用的书目信息

worker 每 10 分钟为公开池里的论文补一批（`packages/backend/src/content/citations.ts`，存在 `paper_citations`）：

- 只取自登记或发表这篇论文的一方：Crossref、中文期刊自己的文章页、arXiv。除了标识符，题名也要吻合；只能按题名找的，题名须完全一致、年份相差不超过一年。都查不到，或查询时论文已撤稿，就不显示引用，不用 AI 补。书目信息齐全后不再重查，之后才撤稿的不会自动撤下引用。
- 查不到的隔 1、3、7、14、30、60 天再试，之后放弃。接口出错不占次数。
- 已上线、还没有卷期的论文不写页码，每 14 天重查一次，直到有卷号，最长 400 天。
