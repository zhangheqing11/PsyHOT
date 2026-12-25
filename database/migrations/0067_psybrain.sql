-- PsyBrain's own selection, read from its public API (packages/backend/src/sources/psybrain.ts). Only the
-- fields the choice needs are kept: never its summaries or recommendation reasons.
CREATE TABLE psybrain_papers (
  id            text PRIMARY KEY,
  -- The paper's own title: a DOI registered under an unrelated one is not imported.
  title         text,
  -- NULL when PsyBrain gives none, or gives one that belongs to another paper (doi_issue says which).
  doi           text,
  doi_issue     text CHECK (doi_issue IN ('missing', 'mismatch')),
  -- Identities of the paper (DOI, PII, preprint number) that find it among the articles already here.
  paper_keys    text[] NOT NULL DEFAULT '{}',
  url           text NOT NULL,
  score         numeric(5,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  selected      boolean NOT NULL,
  species       text,
  design        text,
  category      text NOT NULL CHECK (category IN ('journal', 'preprint')),
  discovered_at timestamptz NOT NULL,
  published_at  timestamptz,
  -- The Beijing day PsyBrain found the paper: picks are limited per day.
  pick_day      date NOT NULL GENERATED ALWAYS AS ((discovered_at AT TIME ZONE 'Asia/Shanghai')::date) STORED,
  picked        boolean NOT NULL DEFAULT false,
  article_id    text REFERENCES articles(id) ON DELETE SET NULL,
  import_status text CHECK (import_status IN ('not_found', 'paused', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  next_try_at   timestamptz NOT NULL DEFAULT now(),
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX psybrain_papers_article_idx ON psybrain_papers (article_id) WHERE article_id IS NOT NULL;
CREATE INDEX psybrain_papers_day_idx ON psybrain_papers (pick_day);

-- One row: where the sync stands.
CREATE TABLE psybrain_sync (
  id              boolean PRIMARY KEY DEFAULT true CHECK (id),
  cursor          text,
  -- The first Beijing day covered; earlier days keep the topic's local picks.
  since           date,
  -- Picks up to this Beijing day are final.
  settled_through date,
  synced_at       timestamptz,
  -- Not before this moment (the Retry-After of a 429 or 503).
  retry_at        timestamptz
);
INSERT INTO psybrain_sync DEFAULT VALUES;
