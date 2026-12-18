-- Apply to the existing MODEL_DB database before deploying the owner-only panel.
CREATE TABLE IF NOT EXISTS panel_auth(token TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('login','session')),owner TEXT NOT NULL,expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS panel_auth_expiry ON panel_auth(expires);
CREATE TABLE IF NOT EXISTS panel_limits(action TEXT PRIMARY KEY,last_at INTEGER NOT NULL);
