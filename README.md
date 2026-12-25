<p align="center">
  <img src="industry/brand/icon.png" width="88" alt="PsyHOT 图标：深色底上的薰衣草色 Ψ">
</p>

<h1 align="center">PsyHOT</h1>

<p align="center">
  <b>每天读完心理学和精神医学的新研究，挑出值得看的几条。</b><br>
  62 个期刊和预印本信源，15 个学会、资助机构和主管部门的官方发布；模型筛选、五维评分、中文摘要，每天早上 8 点出一份心理学日报。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5e4a8e?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-24-5e4a8e?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 24">
  <img src="https://img.shields.io/badge/PostgreSQL-16%20%7C%2017-5e4a8e?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 16 或 17">
  <a href="https://github.com/KKKKhazix/AIHOT"><img src="https://img.shields.io/badge/based%20on-AIHOT-241f35?style=flat-square" alt="基于 AIHOT"></a>
</p>

<p align="center">
  在线站点：<a href="https://psyhot.cn"><b>psyhot.cn</b></a>
</p>

<p align="center">
  <a href="#跑起来">跑起来</a> ·
  <a href="#它怎么挑">它怎么挑</a> ·
  <a href="#信源">信源</a> ·
  <a href="#调整口味">调整口味</a> ·
  <a href="#免责声明">免责声明</a>
</p>

<p align="center">
  <img src="docs/assets/psyhot-featured-page.png" alt="PsyHOT 精选页：当前热点和按日期排列的精选卡片" width="100%">
</p>

<p align="center">
  <img src="docs/assets/psyhot-hot-page.png" alt="PsyHOT 热点榜：按热度排列的心理学事件和参与信源" width="100%">
</p>

<p align="center">
  <img src="docs/assets/psyhot-daily-page.png" alt="PsyHOT 日报页：当期头版、分栏内容和日报历史" width="100%">
</p>

## 这是什么

心理学的新研究每天散落在几十本期刊、预印本服务器、学会官网里，其中大部分是窄范式的小改进、横断面的小样本相关，或者夸大了结论的新闻稿。PsyHOT 替你把这些都读一遍，只把真正值得知道的几条写成中文标题和摘要，放到首页和每天的日报里。

它面向有专业基础、时间有限的读者：心理学研究者和学生、关注研究的临床与咨询工作者。独立成条的只有论文、预印本、临床指南与诊断标准、科研政策与出版。公众号和媒体的解读附在对应论文下面，点“解读与讨论”展开。

PsyHOT 基于 [AIHOT](https://github.com/KKKKhazix/AIHOT) 开源框架改造。框架负责采集、精选、聚簇、热度和日报；本仓库把信源、分类、提示词和视觉都换成了心理学方向。

## 它怎么挑

一条资料从信源进来，依次经过：

1. **采集与判重**：RSS、网页列表和接口，同一篇只留一份。新信源第一次只导入最近几条，旧文按原文时间归档，不刷屏。
2. **预筛**：是不是心理学、精神医学或心理健康的事。星座、塔罗、伪心理测试、借“心理学”包装的营销，以及婚恋情感、灵性疗愈、泛健康养生、成功学这些相邻行业直接拦下；神经科学和遗传研究要落到情绪、认知、行为或心理障碍上才放行。
3. **评分**：先独立打两次分。均分达到 30 后，由思考模型按重要性、新颖性、可信度、关联性和实用性五个维度各打 1–4 分，等权相加换算到 0–100，再按信源分级门槛判断是否入选。论文按自身评分，不因为有人报道就加分。评分关注以下价值与边界：
   - **证据强度**按研究设计判断：随机对照、预注册、大样本、纵向、成功的重复验证和高质量元分析证据强；横断面相关、小样本、只有自评问卷、只在动物上的结果、只有新闻稿转述的结论证据弱。科研政策与出版不按研究设计评，看的是规则是否正式发布、对研究者做研究和发论文有多大改变。
   - **要压住的噪声**：心灵鸡汤、贩卖焦虑的流行概念、机构和课程营销、把相关写成因果的“研究发现”、细分范式里的小幅改进；单次基金申报、征稿、会议和培训通知。
   - **要正常评价的价值**：改写认识的大研究、高质量元分析、经典效应的重复验证（包括“没能重复”）、DSM 与 ICD 的修订、临床指南、精神科新药与神经调控的关键试验、资助与出版规则的重要变化、科研诚信事件。
4. **写作**：中文标题、答案先行的摘要、推荐理由和标签，外文全文翻译。写作规则要求保留原文的结论强度，相关不写成因果；涉及自杀和自伤的内容按世界卫生组织的报道指南来写，也不写成个人诊疗建议。
5. **聚簇**：同一项研究的预印本和正式发表、论文和针对它的评论挂在同一条故事线上。公众号和媒体文章里写明的论文按 DOI 查到原文收进来，文章作为解读附在它下面（[做法](docs/paper-backfill.md)）。
6. **热点与成刊**：热度 = 模型评分 × 报道它的独立信源数，统计 7 天、按 3 天半衰期衰减，只有一个信源的要进精选才上榜（`industry/selection.ts` 的 `HOT`）；每天 08:00 出日报，每周一出周报，每月 1 日出月报。

每一步的提示词原文都在 [`industry/prompts/`](industry/prompts/)，入选门槛在 [`industry/selection.ts`](industry/selection.ts)，改标准不用改代码。

日报页会展示当期头版、分栏内容和往期日报入口。

## 信源

62 个论文信源（期刊、PsyArXiv 和 medRxiv 是 T1，arXiv 是 T2，入选门槛更高）和 15 个官方发布信源会独立成条；83 个公众号、媒体和学者账号只用来找到它们讲的论文、附作解读或算作讨论热度。站内默认只显示摘要和原文链接。“认知与脑科学”主题另外同步 [PsyBrain](https://psybrain.com.cn) 的精选和评分（[做法](docs/psybrain-sync.md)）。

学术日历列出心理学会议、暑期学校和学生竞赛，日期对照官网，并每天自动读取学会的新通知，可订阅到手机日历（[数据来源和规则](docs/calendar.md)）。论文详情页和收藏页可以导出 APA、BibTeX、RIS 引用，书目信息只取自 Crossref、期刊官网和 arXiv，查不到就不显示。

| 方向 | 信源 |
|---|---|
| 综合与综述 | Nature Human Behaviour、Communications Psychology、Nature Reviews Psychology、Psychological Science、Perspectives on Psychological Science、Current Directions in Psychological Science、Psychological Science in the Public Interest |
| 精神医学与心理健康 | The Lancet Psychiatry、BMJ Open（Mental health collection）、JAMA Psychiatry、American Journal of Psychiatry、World Psychiatry、Nature Mental Health、Biological Psychiatry |
| 临床、治疗与咨询 | Clinical Psychological Science、Clinical Psychology Review、Behaviour Research and Therapy、Psychotherapy Research、Psychotherapy and Psychosomatics、Counselling and Psychotherapy Research、Journal of Counseling & Development |
| 认知 | Trends in Cognitive Sciences、Cognition、Cognitive Psychology、Cognitive Science |
| 社会、人格与跨文化 | Personality and Social Psychology Review、Journal of Experimental Social Psychology、Journal of Cross-Cultural Psychology |
| 发展与教育 | Developmental Science、Journal of Child Psychology and Psychiatry、Autism、British Journal of Educational Psychology、Learning and Instruction、Contemporary Educational Psychology、Educational Psychologist、npj Science of Learning |
| 生理、神经与进化 | Psychoneuroendocrinology、Nature Neuroscience、Evolution and Human Behavior |
| 组织、健康、积极与司法 | Journal of Organizational Behavior、Personnel Psychology、Health Psychology Review、The Journal of Positive Psychology、Legal and Criminological Psychology、Psychology, Crime & Law、Criminal Justice and Behavior |
| 方法与元科学 | Advances in Methods and Practices in Psychological Science |
| 数字心理健康与 AI | Journal of Medical Internet Research（只收心理相关）、JMIR Mental Health、JMIR AI |
| 预印本 | PsyArXiv、medRxiv 精神医学与临床心理 |
| 科研政策与出版 | 国家自然科学基金委、SIPS、FABBS、Center for Open Science、Retraction Watch、Data Colada |
| 临床指南与主管部门 | 英国 NICE、WHO、美国精神医学学会、英国皇家精神科医学院、中国政府网政策文件库、国家心理健康和精神卫生防治中心（只收临床指南和科研政策） |
| 附作解读 | PsyPost、The Transmitter、Psyche、MedPage Today、Psychiatric Times 等媒体，以及心理学和精神医学公众号 |

完整配置见 [`industry/sources.json`](industry/sources.json)。《美国精神病学杂志》的官网会拦截机房 IP，所以改走 Europe PMC 的公开接口（有标题和摘要）；JAMA Psychiatry 和 World Psychiatry 的官网同样拦截服务器，改从 Crossref 取；PsyArXiv 2026 年 12 月迁站后也走 Crossref。取舍和已知局限见 [科研信源](docs/research-sources.md)。欢迎补充，见 [贡献说明](CONTRIBUTING.md)。

## 跑起来

需要 [Docker](https://docs.docker.com/get-docker/) 和一个 OpenAI 兼容的模型 API Key（DeepSeek、千问、智谱都可以）。

```bash
git clone https://github.com/zhangheqing11/PsyHOT.git psyhot
cd psyhot
node scripts/init-env.ts --llm-key <你的模型 API Key>
docker compose up -d --build
```

打开 <http://localhost:3000>，后台在 `/admin`，管理员密码在 `.env` 的 `ADMIN_PASSWORD` 里。第一次导入的资料大约要处理半小时到一小时。

几个注意事项：

- **在中国大陆运行**：SAGE 等海外信源可能被 DNS 污染挡住，在 `.env` 里设置 `EGRESS_PROXY_URL` 指向你的代理（容器里用 `http://host.docker.internal:<端口>`）。
- **思考模式**：默认关闭（`LLM_EXTRA_JSON={"thinking":{"type":"disabled"}}`）。全局打开会让评分等步骤的输出被思考占满而失败；想让评分用思考模式，设置 `SCORE_MODEL=deepseek-flash-think` 并填 `DEEPSEEK_BASE_URL`、`DEEPSEEK_API_KEY`。
- 不用 Docker、配域名和 HTTPS、费用估算，见 [部署](docs/deploy.md)。

## 调整口味

要改的东西几乎都在 [`industry/`](industry/)：

| 文件 | 内容 |
|---|---|
| `site.ts` | 站名、首页和关于页文案 |
| `taxonomy.ts`、`topics.json` | 分类（研究、综述、临床、方法、观点、科研政策与出版）、标签词表、机构名录、主题页。业界四类已停用，只为旧内容保留（`features.ts` 的 `tracks`） |
| `sources.json` | 信源。`content_role` 决定条目能成为什么：`literature` 论文，`notice` 官方发布，`coverage` 只作论文的解读 |
| `prompts/` | 预筛、评分、写作、聚簇、日报的提示词；`rules-mental-health-safety.md` 是心理健康内容的安全写作规则 |
| `selection.ts` | 入选门槛 |
| `brand/`、`pages/` | 图标、报头字、使用规则和隐私说明 |

**入选门槛还需要校准**：后台“标注”页可以逐条标“该选 / 不该选 / 两可”，`scripts/sample-labels.ts` 从真实条目里抽样放进队列，每周一还会自动补一批复核样本；标够以后导出成 gold.jsonl，用 `scripts/eval-selection.ts` 评测，再调整评分标准和门槛，做法见 [精选与校准](docs/selection.md)。

视觉方面，配色、字体和圆角都在 [`apps/web/app/app.css`](apps/web/app/app.css) 的设计变量里；罗夏墨迹由 [`apps/web/app/components/inkblot-shape.ts`](apps/web/app/components/inkblot-shape.ts) 按种子生成。

## 免责声明

PsyHOT 汇总的是心理学与精神医学的研究与科研政策信息，只用于了解领域进展，不构成医疗、诊断、心理咨询或治疗建议，也不能替代专业人员的评估。标题和摘要由模型生成，可能有误，请以原文为准。

如果你或身边的人正处于危机中，请立即拨打 120 或 110，或拨打全国统一心理援助热线 **12356**。

## 文档

`docs/` 下是 AIHOT 框架的文档，同样适用于本项目：[定制](docs/customize.md) · [信源](docs/sources.md) · [精选与校准](docs/selection.md) · [事件归组](docs/grouping.md) · [部署](docs/deploy.md) · [架构](docs/architecture.md)。改代码前先读 [AGENTS.md](AGENTS.md)。

身份异常的确定性扫描、dry-run、审计和保守合并见 [`docs/identity-repair.md`](docs/identity-repair.md)。确定性模块只做扫描和 dry-run；经管理员复核后，历史合并通过 `scripts/repair-material-identities.ts --apply --actor admin:<id> --reason "..."` 执行。

技术栈：Node.js 24 · TypeScript · React Router（服务端渲染）· Fastify · PostgreSQL · pg-boss · Tailwind CSS · Docker Compose。内部包名沿用 `@aihot/*`，方便合并上游更新。

## 致谢与许可

感谢 [数字生命卡兹克](https://github.com/KKKKhazix) 开源 [AIHOT](https://github.com/KKKKhazix/AIHOT)，PsyHOT 的整个处理流程都建立在它之上。

代码使用 [MIT 许可证](LICENSE)。AIHOT 的名字和 Logo 不在许可范围内，PsyHOT 没有使用它们；字体和第三方标志的许可见 [NOTICE](NOTICE)。信源内容的版权归各来源所有。

---

<sub>**In English:** PsyHOT is a daily digest of psychology and psychiatry research. It reads 94 public sources (journals, preprint servers, societies and media), filters and scores every item twice with a language model against an evidence-aware rubric, writes Chinese headlines and summaries under mental-health-safe writing rules, clusters coverage of the same study into one story, and publishes a daily briefing. It is built on the open-source [AIHOT](https://github.com/KKKKhazix/AIHOT) framework; everything specific to psychology lives in `industry/`. Not medical advice.</sub>
