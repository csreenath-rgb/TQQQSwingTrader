CREATE TABLE IF NOT EXISTS paper_config (
  id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS paper_execution (
  session TEXT PRIMARY KEY, revision INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recovery (
  session TEXT PRIMARY KEY, body TEXT NOT NULL, active INTEGER NOT NULL,
  lease TEXT NOT NULL DEFAULT '', expires INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recovery_events (
  id TEXT PRIMARY KEY, body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS challenges (
  nonce TEXT PRIMARY KEY, purpose TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS expiry ON challenges(expires);
CREATE TABLE IF NOT EXISTS sessions (
  digest TEXT PRIMARY KEY, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS preferences (
  owner INTEGER PRIMARY KEY CHECK(owner = 1), revision INTEGER NOT NULL, body TEXT NOT NULL
);
INSERT OR IGNORE INTO preferences VALUES (1, 0, 'null');
CREATE TABLE IF NOT EXISTS notification_receipts (
  id TEXT NOT NULL, channel TEXT NOT NULL, ok INTEGER NOT NULL,
  detail TEXT NOT NULL, timestamp INTEGER NOT NULL, PRIMARY KEY(id,channel)
);
CREATE INDEX IF NOT EXISTS notification_time ON notification_receipts(channel,timestamp);
