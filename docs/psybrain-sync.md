# PsyBrain 同步与「认知与脑科学」主题

PsyBrain（https://psybrain.com.cn）决定「认知与脑科学」主题页收哪些论文、显示什么分数；PsyHOT 只加读者条件。它的评分不进首页、日报和其他主题，也不改 PsyHOT 自己的 `score` 与 `selected`。

## 读什么

`sources/psybrain.ts` 的 `syncPsyBrain()` 每小时第 17 分运行（任务 `sources.psybrain`，`COLLECT_ENABLED=false` 时不跑），匿名只读三个公开接口：

| 接口 | 用途 |
| --- | --- |
| `/api/v1/selected/changes` | 上次之后的新增、改分和撤下 |
| `/api/v1/selected/snapshot` | 首次同步、游标被拒（409）或积压超过 10 页时，读完整精选；本地有而它没有的视为撤下 |
| `/api/v1/items?mode=selected&track=paper&window=7d` | 近 7 天论文的物种和研究设计，前两个接口不给 |

表 `psybrain_papers` 只存：对方 id、论文原题、DOI、论文标识、评分、是否选中、物种、设计、类别、发现与发表时间、对方页面地址，以及本地的挑选和收录状态。不存对方的中文标题、摘要和推荐语。

首次只收最近 7 天（起始日记在 `psybrain_sync.since`），更早的论文不补。论文按 PsyBrain 发现它的时间排进时间线，首次同步或中断后补收都不会挤在同一天。

读完全部接口才开始写库，写入在一个事务里。超时、非 200、跳转、半页、空返回、格式不符都会让这次同步整体放弃，已有数据和「上次成功时间」不变。遇到 429 或 503，按 `Retry-After` 等待（至少 1 分钟）。单条数据不合格（页面地址不是 `https://psybrain.com.cn/items/<id>`、分数不在 0–100、发现时间在未来等）只跳过这一条，计入 `invalid`。

## 怎么挑

条件写在 `industry/selection.ts` 的 `psybrain`：

- `species` 必须是 `human`。取值有 human、rodent、nhp、model、multi、other 和空。`multi` 里多是跨物种研究或通用工具，不算人类研究。
- `design` 不能是 `method`。PsyBrain 把工具、数据集、教程、方法论文都标成 `method`，没有更细的区分，所以也会挡掉个别用了新方法的实证研究（例如 2026-12-21 的「人群特异性脑图谱」，73 分）。`meta`（元分析、综述）保留；没标设计的不挡。
- 评分至少 65，并且有可用的 DOI。
- 按它发现论文的北京日期，每天取分数最高的 2 篇。当天和前一天会随新数据重排；更早的定下来不再变，除非对方撤下。中断几天后恢复时，还没定的日子会一起重排。

DOI 与原文地址矛盾时不用这个 DOI（真实例子：`nature.com/articles/s41583-026-01118-1` 被填成 `…01119-0`）。地址里看不出 DOI 的（ScienceDirect、eLife），收录时由 `importPaperByDoi` 按原题核对。

## 怎么收录

挑中的论文按 DOI 用 `importPaperByDoi` 收进 PsyHOT，之后走自己的预筛、评分和写作；没通过预筛的不会出现在主题页。查不到或出错时隔 1、6、24、72、168 小时再试，之后放弃；信源在后台暂停的，每天看一次，不占次数。bioRxiv 的 DOI 往往晚几天才在 Crossref 登记，头一两次查不到是正常的。

每次同步还会用 DOI、预印本编号、ScienceDirect 编号匹配近 45 天已收的论文。两边都有的，即使没被挑中，也能在主题页和详情页显示 PsyBrain 分数。

## 主题页

条目是全站精选中属于本主题的，加上挑中的论文（不看本地标签，只要在内容池里公开）。按北京日期从新到旧，同一天内 PsyBrain 分数高的在前，没有分数的在后。

原来的本地领域补选只用于 `since` 之前的日期。PsyBrain 超过 72 小时没有同步成功时，本地补选对所有日期恢复，已挑中的论文照常显示。

## 查看状态

`job_runs` 里 `sources.psybrain` 的 `detail` 给出每次的数字：`window` 近 7 天读到的篇数、`changes` 变更数、`picked`、`matched`、`imported`、`notFound`、`paused`、`failed`、`noDoi`、`doiMismatch`、`invalid`。收录不了的原因在 `psybrain_papers.import_status` 和 `last_error`。
