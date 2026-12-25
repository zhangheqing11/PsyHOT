-- 科研信源（docs/research-sources.md）。Configurations equal industry/sources.json (tests/research-sources.test.ts):
-- a fresh database takes them from the seed, so here they only reach a database that already has sources.

-- JAMA Psychiatry and World Psychiatry: the publishers' feeds answer the server with HTTP 403. Crossref lists
-- the same papers, and the addresses built from it are the ones already stored. The import watermark stays, so
-- the next run is an ordinary one and takes the whole gap; the feed's validators and listing baseline go.
UPDATE sources SET kind = 'json_list', config = '{"url": "https://api.crossref.org/journals/2168-622X/works?sort=created&order=desc&rows=50&filter=has-abstract:true&select=title,DOI,created,abstract,resource", "itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPath": "created.date-time", "urlTemplate": "{raw:resource.primary.URL}", "urlTemplateFallback": "https://doi.org/{raw:DOI}", "externalIdPath": "DOI", "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"title.0": "^(Correction|Corrigendum|Erratum|Errors? in (Table|Figure|Methods|Results|Discussion|Abstract|Visual Abstract|Byline|Text|Supplement)|Retraction|Notice of Retraction|JAMA Psychiatry$)\\b"}}'::jsonb,
  cursor = cursor - 'rss' - 'listingKeys', health = 'unknown', fail_count = 0, last_error = NULL, next_fetch_at = now(), updated_at = now()
WHERE id = 'rss-jama-psychiatry' AND kind = 'rss';
UPDATE sources SET kind = 'json_list', config = '{"url": "https://api.crossref.org/journals/2051-5545/works?sort=created&order=desc&rows=25&filter=has-abstract:true,from-created-date:2026-08-01&select=title,DOI,created,published-online,abstract", "itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"], "urlTemplate": "https://onlinelibrary.wiley.com/doi/{raw:DOI}?af=R", "externalIdPath": "DOI", "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"title.0": "^(Correction|Corrigendum|Erratum|Retraction)\\b"}}'::jsonb,
  cursor = cursor - 'rss' - 'listingKeys', health = 'unknown', fail_count = 0, last_error = NULL, next_fetch_at = now(), updated_at = now()
WHERE id = 'rss-world-psychiatry' AND kind = 'rss';

-- PsyArXiv left OSF on 2026-12-03 and its OSF listing is frozen. Crossref lists the new server's papers; those
-- of the OSF years, registered again under 10.31234/osf.io/…, are excluded (they are stored or old).
UPDATE sources SET config = '{"url": "https://api.crossref.org/prefixes/10.31234/works?sort=created&order=desc&rows=80&filter=relation.type:has-version,from-posted-date:2026-12-03&select=title,DOI,created,abstract,resource", "itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPath": "created.date-time", "urlTemplate": "{raw:resource.primary.URL}", "externalIdPath": "DOI", "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"DOI": "/osf\\.io/|_v\\d+$"}, "poolMinScore": 40}'::jsonb,
  cursor = cursor - 'listingKeys', health = 'unknown', fail_count = 0, last_error = NULL, next_fetch_at = now(), updated_at = now(),
  icon_url = NULL, icon_checked_at = NULL
WHERE id = 'json-psyarxiv' AND config->>'url' LIKE 'https://api.osf.io/%';

-- The two JMIR journals already here: by registration date they also listed manuscripts still under review
-- ("(Preprint)", no abstract). By online date, with an abstract, as the main journal above.
UPDATE sources SET config = (config - 'publishedAtPath') || '{"url": "https://api.crossref.org/journals/2368-7959/works?sort=published-online&order=desc&rows=25&filter=has-abstract:true&select=title,DOI,created,published-online,abstract", "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"]}'::jsonb,
  cursor = cursor - 'listingKeys', updated_at = now()
WHERE id = 'json-jmir-mental-health' AND config->>'url' LIKE '%/journals/2368-7959/works?sort=created&%';
UPDATE sources SET config = (config - 'publishedAtPath') || '{"url": "https://api.crossref.org/journals/2817-1705/works?sort=published-online&order=desc&rows=25&filter=has-abstract:true&select=title,DOI,created,published-online,abstract", "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"]}'::jsonb,
  cursor = cursor - 'listingKeys', updated_at = now()
WHERE id = 'json-jmir-ai' AND config->>'url' LIKE '%/journals/2817-1705/works?sort=created&%';

INSERT INTO sources (id, name, kind, config, tier, first_party, participation_mode, interval_minutes, min_interval_minutes, tags, track, region, content_role, next_fetch_at)
SELECT v.id, v.name, v.kind, v.config, v.tier, v.first_party, 'editorial', v.minutes, v.minutes, v.tags, 'academic', v.region, v.content_role, now()
FROM (VALUES
  ('json-psychotherapy-psychosomatics', 'Psychotherapy and Psychosomatics', 'json_list', '{"url": "https://api.crossref.org/journals/1423-0348/works?sort=published-online&order=desc&rows=15&filter=has-abstract:true&select=title,DOI,created,published-online,abstract", "itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"], "urlTemplate": "https://doi.org/{raw:DOI}", "externalIdPath": "DOI", "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"title.0": "^(Correction|Corrigendum|Erratum|Retraction|Authors[’''] Reply)\\b"}}'::jsonb,
    'T1', true, 180, ARRAY['期刊', '心理治疗', '精神医学'], 'international', 'literature'),
  ('json-jmir', 'Journal of Medical Internet Research', 'json_list', '{"url": "https://api.crossref.org/journals/1438-8871/works?sort=published-online&order=desc&rows=50&filter=has-abstract:true&select=title,DOI,created,published-online,abstract", "itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"], "urlTemplate": "https://doi.org/{raw:DOI}", "externalIdPath": "DOI", "ingestNoiseFilter": {"requireMarkers": ["mental health", "mental disorder", "mental illness", "psychiatr", "psycholog", "psychotherap", "depress", "anxiety", "suicid", "self-harm", "schizophren", "bipolar", "psychosis", "psychotic", "autis", "adhd", "attention-deficit", "dementia", "alzheimer", "cognitive impairment", "cognitive behavio", "loneliness", "ptsd", "posttraumatic", "post-traumatic", "mindfulness", "burnout", "emotion regulation", "substance use", "addict", "eating disorder", "insomnia", "behavioral health", "behavioural health"]}, "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"title.0": "^(Correction|Corrigendum|Erratum|Retraction|Authors[’''] Reply)\\b"}}'::jsonb,
    'T1', true, 180, ARRAY['期刊', '数字医学'], 'international', 'literature'),
  ('web-nih-policy-notices', 'NIH · 资助政策变更通知', 'web_list', '{"url": "https://grants.nih.gov/policy-and-compliance/notice-of-policy-changes", "itemSelector": "#policynotice_table tr:lt(20)", "linkSelector": "td a", "titleSelector": "td:nth-of-type(2)", "publishedAtSelector": "td:nth-of-type(1)", "publishedAtUtcOffset": "-05:00", "allowUrlPrefixes": ["https://grants.nih.gov/grants/guide/notice-files/"], "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['机构', '科研政策', '美国'], 'international', 'notice'),
  ('rss-nih-extramural-nexus', 'NIH · Extramural Nexus', 'rss', '{"feedUrl": "https://grants.nih.gov/news-events/nih-extramural-nexus-news/rss-feed", "ingestNoiseFilter": {"dropMarkersTitleOnly": ["inside extramural", "webinar", "you’re invited", "closed for the federal holiday", "small business", "laboratory animal", "vertebrate animal", "cephalopod", "genomic", "loan repayment", "domestic manufacturer", "advisory council"]}, "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['机构', '科研政策', '美国'], 'international', 'notice'),
  ('rss-openrxiv', 'openRxiv（bioRxiv 与 medRxiv）', 'rss', '{"feedUrl": "https://openrxiv.org/feed/", "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['机构', '预印本平台', '学术出版'], 'international', 'notice'),
  ('rss-sips', 'SIPS（心理科学促进会，PsyArXiv 主办方）', 'rss', '{"feedUrl": "https://improvingpsych.org/feed/", "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['学会', '元科学', '学术出版'], 'international', 'notice'),
  ('rss-fabbs', 'FABBS（美国脑与行为科学联合会）', 'rss', '{"feedUrl": "https://fabbs.org/feed/", "denyCategories": ["Scientist Spotlight", "FABBS Announcements", "FABBS News"], "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T2', false, 360, ARRAY['学会', '科研政策', '美国'], 'international', 'notice'),
  ('web-nsfc-guides', '国家自然科学基金委 · 项目指南', 'web_list', '{"url": "https://www.nsfc.gov.cn/p1/3381/2824/zntg.html", "itemSelector": "li.wzy-item", "linkSelector": "a.wzy-box-c", "titleSelector": "a.wzy-box-c", "publishedAtRegex": "(\\d{4}-\\d{2}-\\d{2})", "ingestNoiseFilter": {"requireMarkers": ["国家自然科学基金项目指南", "申请与结题", "医学科学部", "生命科学部", "心理", "精神", "脑科学", "脑机接口", "认知"]}, "detail": {"maxFetches": 5, "titleSelector": ".detail-title", "titleAuthoritative": true}, "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['政府', '中文', '科研政策'], 'domestic', 'notice'),
  ('web-nsfc-notices', '国家自然科学基金委 · 通知公告', 'web_list', '{"url": "https://www.nsfc.gov.cn/p1/3381/2822/tzsm1.html", "itemSelector": "li.wzy-item", "linkSelector": "a.wzy-box-c", "titleSelector": "a.wzy-box-c", "publishedAtRegex": "(\\d{4}-\\d{2}-\\d{2})", "ingestNoiseFilter": {"requireMarkers": ["评审", "监督检查", "诚信", "不端", "伦理", "资金管理", "申请与结题", "医学科学部", "生命科学部", "心理", "精神", "脑科学", "认知"]}, "detail": {"maxFetches": 5, "titleSelector": ".detail-title", "titleAuthoritative": true}, "_aihot": {"initialBackfillLimit": 5}}'::jsonb,
    'T1', true, 360, ARRAY['政府', '中文', '科研政策'], 'domestic', 'notice')
) AS v (id, name, kind, config, tier, first_party, minutes, tags, region, content_role)
WHERE EXISTS (SELECT 1 FROM sources WHERE id = 'json-psyarxiv')
ON CONFLICT (id) DO NOTHING;
