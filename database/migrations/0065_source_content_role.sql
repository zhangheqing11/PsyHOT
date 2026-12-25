-- What a source's items may become (packages/backend/src/publication/rules.ts inResearchScope).
ALTER TABLE sources ADD COLUMN content_role text NOT NULL DEFAULT 'coverage'
  CHECK (content_role IN ('literature', 'notice', 'coverage'));

COMMENT ON COLUMN sources.content_role IS
  'literature：期刊与预印本，独立参加评分和精选；notice：官方通知与科研诚信报道，只收科研政策与出版、临床指南；coverage：公众号、媒体、博客，只作论文的解读与讨论，不独立进内容流';

UPDATE sources SET content_role = 'literature'
WHERE kind <> 'mp_account' AND participation_mode = 'editorial' AND (tags @> ARRAY['期刊'] OR tags @> ARRAY['预印本']);

UPDATE sources SET content_role = 'notice'
WHERE id IN ('rss-center-open-science', 'rss-retraction-watch', 'rss-data-colada', 'web-nice-news', 'web-psychiatry-org-news',
  'web-rcpsych-news', 'json-who-news', 'web-ncmhc-news', 'web-ncmhc-notice', 'json-govcn-policy-jingshenweisheng', 'json-govcn-policy-jingshenzhangai');

-- 心理学与精神医学预印本按期刊的五维门槛（14/20）；arXiv 仍按 15。
UPDATE sources SET tier = 'T1' WHERE id IN ('json-psyarxiv', 'rss-medrxiv-psychiatry');

-- 普通业界内容退出（2026-12-25 站长确定）：只报道机构、市场、药械审批和执业事务的信源停止采集，历史条目保留。
UPDATE sources SET enabled = false, health = 'paused'
WHERE id IN (
  'json-govcn-policy-jingshenyaopin', 'json-govcn-policy-xinli', 'wechat-cps-registration', 'wechat-mh686', 'wechat-ncmhc', 'wechat-nhc',
  'wechat-nmpa', 'wechat-psychforum', 'rss-apna-news', 'rss-babcp-news', 'rss-characterai-blog', 'rss-ema-news', 'rss-fda-press', 'rss-ftc-press',
  'web-aca-news', 'web-anthropic-news', 'web-asca-press', 'web-bacp-news', 'web-cac-zcfg', 'web-camh-news', 'web-chinacpb-news',
  'web-chinacpb-notice', 'web-cps-notice', 'web-hcpc-news', 'web-moe-central-policy', 'web-moe-news', 'web-moe-policy-news', 'web-nasp-press',
  'web-nasw-news', 'web-nhsa-interpretations', 'web-nhsa-notices', 'web-nhsa-policy', 'web-ukcp-policy', 'rss-bhbusiness',
  'rss-fierce-healthcare', 'rss-kff-mental-health', 'rss-psychedelic-alpha', 'web-jkb-news', 'web-psychina-industry', 'web-psychina-policy',
  'web-psychina-yaowen', 'xhs-creator-dongyu-xiyu');
