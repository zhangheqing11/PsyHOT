-- Bibliographic records for citation export (packages/backend/src/content/citations.ts): what Crossref, the
-- journal's own page or arXiv says about a paper. `record` is NULL while no source has identified it.
CREATE TABLE paper_citations (
  article_id  text PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
  record      jsonb,
  attempts    integer NOT NULL DEFAULT 0,
  -- NULL when there is nothing more to learn.
  next_try_at timestamptz,
  checked_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX paper_citations_due_idx ON paper_citations (next_try_at) WHERE next_try_at IS NOT NULL;

-- One row: PsyBrain's public conference calendar as last read (packages/backend/src/sources/conferences.ts).
CREATE TABLE conference_sync (
  id        boolean PRIMARY KEY DEFAULT true CHECK (id),
  events    jsonb NOT NULL DEFAULT '[]',
  synced_at timestamptz
);
INSERT INTO conference_sync DEFAULT VALUES;
