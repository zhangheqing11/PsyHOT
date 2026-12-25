-- 心理科学 from the journal's own site, free of charge, in place of its WeChat account (0070). The first run takes the
-- whole issue (about 20 papers), so that all of it is placed by its publication date.
INSERT INTO sources (id, name, kind, config, tier, first_party, participation_mode, interval_minutes, min_interval_minutes, tags, track, region, content_role, next_fetch_at)
SELECT 'web-xinlikexue', '心理科学', 'web_list', '{"url": "https://jps.ecnu.edu.cn/CN/1671-6981/current.shtml", "itemSelector": "li.noselectrow", "linkSelector": ".j-title-1 a", "titleSelector": ".j-title-1 a", "detail": {"maxFetches": 30, "publishedAtRegex": "发布日期[^\\d]*(\\d{4}-\\d{2}-\\d{2})"}, "_aihot": {"initialBackfillLimit": 30}}'::jsonb,
  'T1', true, 'editorial', 360, 360, ARRAY['期刊', '中文'], 'academic', 'domestic', 'literature', now()
WHERE EXISTS (SELECT 1 FROM sources WHERE id = 'web-xinlikexuejinzhan')
ON CONFLICT (id) DO NOTHING;

-- NIH's grants site and openRxiv answer the server with a robot check, which is not to be worked around
-- (checked from the server on 2026-12-25). They wait, configured, until the sites let the crawler in.
UPDATE sources SET enabled = false, tags = array_append(tags, '暂停：拒绝服务器访问'), updated_at = now()
WHERE id IN ('web-nih-policy-notices', 'rss-nih-extramural-nexus', 'rss-openrxiv') AND NOT ('暂停：拒绝服务器访问' = ANY(tags));

-- Crossref refuses several requests at once (HTTP 429), and the moves of 0068 and 0069 made all its journals
-- due together. Two minutes apart here; every source keeps its own rhythm from then on.
UPDATE sources s SET next_fetch_at = now() + q.n * interval '2 minutes'
FROM (SELECT id, row_number() OVER (ORDER BY id) AS n FROM sources WHERE enabled AND kind = 'json_list' AND config->>'url' LIKE 'https://api.crossref.org/%') q
WHERE s.id = q.id;
