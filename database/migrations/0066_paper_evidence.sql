-- Whether a report is about the paper or only cites it (content/paper-references.ts): only the former is
-- fetched, shown under the paper, and counted as evidence of its heat.
ALTER TABLE paper_references ADD COLUMN is_primary boolean NOT NULL DEFAULT false;
-- Earlier scans did not tell the two apart.
DELETE FROM paper_reference_scans;

DROP INDEX paper_references_due_idx;
CREATE INDEX paper_references_due_idx ON paper_references(next_try_at,id) WHERE is_primary AND status <> 'resolved';

-- A WeChat report's public counts are bought once, about two days after it appeared.
ALTER TABLE paper_reference_scans ADD COLUMN metrics_asked_at timestamptz;
INSERT INTO budgets (service, per_minute, per_hour, per_day, note)
VALUES ('everyinfra:metrics', 5, 5, 5, 'EveryInfra 公众号互动数：只用于同一论文下解读的排序')
ON CONFLICT (service) DO NOTHING;
