// 站点身份和读者看得到的文案。换成你的行业时，先改这个文件。
// 网页和后端都读它；改完重新构建（docker compose up --build）即可生效。
// 域名不在这里：部署时用环境变量 SITE_URL 设置。

export const SITE = {
  /** 站名：导航、页面标题、分享图、RSS、MCP、后台都用它。 */
  name: "PsyHOT",
  /**
   * 行业词：拼进默认说法里，比如“AI 日报”“AI 动态”。
   * 改成“法律”“HR”“黄金”之类，页面上就会变成“法律日报”“法律动态”。
   */
  subject: "心理学",
  /** 首页的完整标题（浏览器标签、搜索结果）。 */
  homeTitle: "PsyHOT — 心理学前沿研究 · 每日精选与日报",
  /** 一句话介绍：搜索引擎、分享卡片、RSS、llms.txt 会用。 */
  description: "收录心理学与精神医学的期刊论文、预印本、临床指南和科研政策，逐篇打分、精选，写成中文摘要；相关解读附在论文下面，每天早上 8 点出一份日报。",
  /** 首页左上角和侧边栏下面的一行小字。 */
  tagline: "值得关注的心理学进展",
  /** 界面语言（HTML lang、og:locale）。 */
  locale: "zh-CN",
  /** 默认域名，只在没设置 SITE_URL 时使用。 */
  defaultUrl: "http://localhost:3000",
  /**
   * MCP 工具名的前缀（小写字母、数字、下划线），工具会叫 myhot_get_latest、myhot_search……
   * 已经有人接入后就不要再改。
   */
  mcpPrefix: "psyhot",
  /** 对外联系邮箱（选填）：使用规则、llms.txt、响应头里会写；查摘要时报给 Crossref、OpenAlex，走它们的礼貌通道。 */
  contactEmail: "18920138631@163.com" as string | null,
  /** 页脚的一行小字（选填）。 */
  footerNote: "内容不构成诊断或治疗建议 · 由 AIHOT 开源框架驱动",
  /** 中国大陆网站的 ICP 备案号（选填），填了就显示在页脚并链接到工信部备案系统。 */
  icp: null as string | null,
  /** 结构化数据里的网站运营者（搜索引擎用）。 */
  organization: {
    name: "PsyHOT",
    /** 创始人（选填）：{ name, url, description }。 */
    founder: null as null | { name: string; url?: string; description?: string },
  },
  /** 抓取信源时报上的名字（User-Agent 里用），不要冒用别的站。 */
  crawlerName: "PsyHOTBot",
} as const;

/** 关于页的文案。数字（信源数、收录数、精选数、日报期数）来自站内实时统计，不用写在这里。 */
export const ABOUT = {
  kicker: `关于 ${SITE.name}`,
  /** 大标题：第一行正常颜色，第二行强调色。 */
  headline: ["心理学每天都有新研究，", "值得看的，只有几条。"] as [string, string],
  /** 标题下面的一段话。{sources} 会换成实时的信源数。 */
  lead: `${SITE.name} 替你盯着 {sources} 个信源：期刊、预印本平台、学会、科研机构和媒体。每篇论文单独打分，挑出值得读的写成中文摘要，每天早上 8 点出一份日报。免费，不用注册。`,
  /** 信源河动画下面的四个环节。 */
  steps: {
    collect: "心理学和精神医学期刊、预印本平台、学会与科研机构官网都在看；公众号和媒体的文章，用来找到它们讲的那篇论文。",
    store: "同一项研究的论文、预印本和各方解读归到一起。解读放在论文下面，点开就能看；热点榜也从这里算出来。",
    select: "模型先看是不是心理学的事、证据站不站得住，再写中文标题、摘要和推荐理由。分数只看论文本身，不因为报道的人多就加分。",
    publish: "每天 08:00 出日报，周一出周报，每月 1 日出月报；最精选的几条可以推到飞书群。",
  },
  /**
   * 作者块：已启用；设为 null 可隐藏。姓名和介绍留空，待站点作者自行填写。
   * name：姓名；greeting：介绍段落，每个字符串一段；wechat.title / note：微信卡片文案。
   * avatarSourceId：一个 X 账号信源的 id，头像取它的（选填）。
   * 二维码在后台“设置”里上传，或者放进 industry/brand/contact/；没有二维码就不显示那张卡片。
   */
  maker: {
    name: "张鹤清，很高兴认识你",
    greeting: [
      "希望这个网站能帮到从事科研工作和心理学业界的每一位老师～",
      "本人目前仍是英本心理学系准大一，距离入学还有半年时间。希望借着这半年做一些我热爱的、有价值的事情，也想认识更多厉害的人～",
      "如果您愿意提些反馈，或是加入我共同为这个网站做贡献，又或者只是想日常交流，都欢迎添加我的微信🫶",
      "（网站制作者才疏学浅，因此需要您的专业知识来帮网站提升信息筛选质量！）"
    ],
    wechat: { kind: "微信", title: "我的个人微信", note: "想认识更多厉害的老师～" },
  } as null | {
    name: string;
    greeting: string[];
    avatarSourceId?: string | null;
    wechat?: { kind?: string; title: string; note: string };
    feishu?: { title: string; note: string };
  },
  /** 页面底部的版权与下架说明（结尾会接“反馈页”的链接）。 */
  copyright: `${SITE.name} 是聚合摘要和阅读索引，原文版权归各来源所有。如果你是来源方，希望更正、下架或调整展示方式，可以通过`,
} as const;

/** “AI 日报”这类说法：行业词和名词之间，英文词加空格，中文词不加。 */
export function withSubject(noun: string): string {
  return /[A-Za-z0-9]$/.test(SITE.subject) ? `${SITE.subject} ${noun}` : `${SITE.subject}${noun}`;
}
