-- Paid collection serves one purpose now: the readings listed under a paper. From 2026-11-21 to 12-21 six WeChat
-- accounts led to nearly nine in ten of the papers found; the rest and Xiaohongshu led to few or none. Stopping a
-- source keeps what it brought: its reports are still read for papers and shown under them. Equal to
-- industry/sources.json.
UPDATE sources SET enabled = false, updated_at = now() WHERE enabled AND id IN (
  'xhs-search-psychology-new-research', 'xhs-search-depression-research', 'xhs-search-autism-research',
  'xhs-search-neuroscience-findings', 'xhs-search-brain-science-research', 'xhs-search-psychiatric-drugs',
  'xhs-creator-bohe-ai-mental-health', 'xhs-creator-neixiang-sikaozhe', 'xhs-creator-nobel-autism',
  'xhs-creator-caoya-psy', 'wechat-camh', 'wechat-psych-cas',
  'wechat-cps', 'wechat-xlxb', 'wechat-xlkxjz',
  'wechat-xlkx', 'wechat-psychcomm', 'wechat-psychology-open-science',
  'wechat-ibraintalk', 'wechat-affective-computing', 'wechat-psyengine',
  'wechat-psynote', 'wechat-zhonghua-psychiatry', 'wechat-psychiatry-new-views',
  'wechat-psychiatry-navigator', 'wechat-yxj-psych', 'wechat-cog-neuro-frontier',
  'wechat-cjcp', 'wechat-openscience', 'wechat-neurohub',
  'wechat-neureality', 'wechat-drxin', 'wechat-ye',
  'wechat-melab', 'wechat-psylens', 'wechat-kyxy');
UPDATE sources SET interval_minutes = 2880, updated_at = now() WHERE id = 'wechat-xinqingju' AND interval_minutes < 2880;

-- About twelve WeChat calls a day are needed. At fifteen they cannot cost more than about twenty yuan a month;
-- articles over the limit come the next day. The total leaves room for story lookups on X and public counts.
UPDATE budgets SET per_day = 15, note = 'EveryInfra 公众号：六个解读论文的号，文章列表与新文章正文', updated_at = now()
WHERE service = 'everyinfra:wechat_oa' AND per_day > 15;
UPDATE budgets SET per_day = 35, note = 'EveryInfra 总上限', updated_at = now() WHERE service = 'everyinfra' AND per_day > 35;
