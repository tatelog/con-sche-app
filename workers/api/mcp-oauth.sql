-- MCP専用。APIコード・認可コード・トークンの平文は保存しない。
CREATE TABLE IF NOT EXISTS mcp_grants (
  code_hash TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  key_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  code_until INTEGER NOT NULL,
  access_hash TEXT UNIQUE,
  access_until INTEGER,
  refresh_hash TEXT UNIQUE,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_expiry ON mcp_grants(expires);
CREATE TABLE IF NOT EXISTS mcp_spent (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES mcp_grants(code_hash) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS mcp_spent_grant ON mcp_spent(grant_id);
CREATE TRIGGER IF NOT EXISTS mcp_rotate AFTER UPDATE OF refresh_hash ON mcp_grants
WHEN OLD.refresh_hash IS NOT NULL
BEGIN
  INSERT INTO mcp_spent VALUES (OLD.refresh_hash, OLD.code_hash);
END;
