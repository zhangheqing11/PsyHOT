-- Meetings found by the site itself (packages/backend/src/sources/conference-notices.ts): one row per notice or
-- list entry, kept after the decision so that no page is paid for or judged twice.
CREATE TABLE conference_notices (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  url          text NOT NULL UNIQUE,
  title        text NOT NULL,
  source       text NOT NULL CHECK (source IN ('cps', 'camh', 'cns', 'elsevier', 'search')),
  -- The account or society that published it, and the day it did.
  publisher    text,
  published_on date NOT NULL,
  -- new: not read yet; skipped: not for this calendar, or a date the notice does not bear out; failed: could not
  -- be read; withdrawn: taken down by the admin.
  status       text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'published', 'skipped', 'failed', 'withdrawn')),
  -- Why it was skipped or failed.
  reason       text,
  event        jsonb,
  -- A meeting's own page is read again every week; what it said last and since when, and
  -- whether it is due.
  content_hash text,
  changed_on   date,
  recheck      boolean NOT NULL DEFAULT false,
  attempts     integer NOT NULL DEFAULT 0,
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conference_notices_status_idx ON conference_notices (status, published_on DESC);

-- Its own share, so a busy season neither takes collection's calls nor runs past a few notices a day.
INSERT INTO budgets (service, per_minute, per_hour, per_day, note)
VALUES ('everyinfra:calendar', 12, 12, 12, 'EveryInfra 学术日历：会议通知正文、每周一次搜索')
ON CONFLICT (service) DO NOTHING;
