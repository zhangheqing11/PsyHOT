-- The other nine Wiley journals: their feeds have answered the server with HTTP 403 since 2026-12-16, as World
-- Psychiatry's does (0068). Same way out: Crossref's records under the addresses already stored. The import
-- watermark stays, so the next run takes the whole gap. Configurations equal industry/sources.json
-- (tests/research-sources.test.ts).
UPDATE sources s SET kind = 'json_list', config = jsonb_build_object(
    'url', 'https://api.crossref.org/journals/' || j.issn || '/works?sort=created&order=desc&rows=25&filter=has-abstract:true,from-created-date:2026-08-01&select=title,DOI,created,published-online,abstract',
    'urlTemplate', j.page || '{raw:DOI}?af=R')
  || '{"itemsPath": "message.items", "titlePaths": ["title.0"], "summaryPaths": ["abstract"], "publishedAtPaths": ["published-online.date-parts.0", "created.date-time"], "externalIdPath": "DOI", "_aihot": {"initialBackfillLimit": 5}, "excludePatterns": {"title.0": "^(Correction|Corrigendum|Erratum|Retraction)\\b"}}'::jsonb,
  cursor = cursor - 'rss' - 'listingKeys', health = 'unknown', fail_count = 0, last_error = NULL, next_fetch_at = now(), updated_at = now()
FROM (VALUES
  ('rss-cognitive-science', '1551-6709', 'https://onlinelibrary.wiley.com/doi/'),
  ('rss-developmental-science', '1467-7687', 'https://onlinelibrary.wiley.com/doi/'),
  ('rss-jcpp', '1469-7610', 'https://acamh.onlinelibrary.wiley.com/doi/'),
  ('rss-journal-organizational-behavior', '1099-1379', 'https://onlinelibrary.wiley.com/doi/'),
  ('rss-personnel-psychology', '1744-6570', 'https://onlinelibrary.wiley.com/doi/'),
  ('rss-bjep', '2044-8279', 'https://bpspsychub.onlinelibrary.wiley.com/doi/'),
  ('rss-legal-criminological-psych', '2044-8333', 'https://bpspsychub.onlinelibrary.wiley.com/doi/'),
  ('rss-counselling-psychotherapy-research', '1746-1405', 'https://onlinelibrary.wiley.com/doi/'),
  ('rss-journal-counseling-development', '1556-6676', 'https://onlinelibrary.wiley.com/doi/')
) AS j(id, issn, page)
WHERE s.id = j.id AND s.kind = 'rss';
