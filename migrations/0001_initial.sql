-- 0001: the document store, audit log and rate-limit counters.
-- Written with IF NOT EXISTS so it also adopts databases created before migrations existed
-- (the store used to create these tables itself on boot).

CREATE TABLE IF NOT EXISTS docs (
  coll    TEXT   NOT NULL,
  id      TEXT   NOT NULL,
  body    TEXT   NOT NULL,
  updated BIGINT NOT NULL,
  PRIMARY KEY (coll, id)
);
CREATE INDEX IF NOT EXISTS docs_updated_idx ON docs (updated);
CREATE INDEX IF NOT EXISTS docs_coll_updated_idx ON docs (coll, updated DESC);

CREATE TABLE IF NOT EXISTS audit (
  seq     BIGSERIAL PRIMARY KEY,
  at      BIGINT NOT NULL,
  actor   TEXT   NOT NULL,
  action  TEXT   NOT NULL,
  subject TEXT,
  payload TEXT
);
CREATE INDEX IF NOT EXISTS audit_action_idx ON audit (action);

CREATE TABLE IF NOT EXISTS rate_hits (
  key TEXT    NOT NULL,
  win BIGINT  NOT NULL,
  n   INTEGER NOT NULL,
  PRIMARY KEY (key, win)
);
