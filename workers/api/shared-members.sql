-- con-sche-api のみ。既存の顧客 ID、課金プラン、API キー、配信停止を維持する。
CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_mail ON customers(lower(trim(email)));
CREATE TABLE IF NOT EXISTS member_profile(
  customer_id TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  origin TEXT NOT NULL CHECK(origin IN ('consche','library','kouji')),
  position TEXT NOT NULL DEFAULT '',
  verified_at INTEGER,
  disabled_at INTEGER
);
CREATE TABLE IF NOT EXISTS member_services(
  customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  service TEXT NOT NULL CHECK(service IN ('library','kouji','consche')),
  subject TEXT NOT NULL,
  first_used_at INTEGER NOT NULL,
  accepted_at INTEGER,
  suspended_at INTEGER,
  withdrawn_at INTEGER,
  reviewed_at INTEGER,
  card_until INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(service,subject),
  PRIMARY KEY(customer_id,service)
);
INSERT OR IGNORE INTO member_profile(customer_id,origin) SELECT id,'consche' FROM customers;
CREATE TRIGGER IF NOT EXISTS customers_create_profile AFTER INSERT ON customers BEGIN
  INSERT INTO member_profile(customer_id,origin) VALUES(new.id,'consche');
END;
-- 利用権は参照時に判定する。無料枠や顧客をサービス別に複製しない。
CREATE VIEW IF NOT EXISTS free_members AS
SELECT c.id,c.name,c.company,c.email,c.corporate_number,c.created_at,p.origin,p.position,p.verified_at,
  CASE WHEN c.deleted_at IS NOT NULL OR p.disabled_at IS NOT NULL OR
   (EXISTS(SELECT 1 FROM api_keys k WHERE k.customer_id=c.id)
    AND NOT EXISTS(SELECT 1 FROM api_keys k WHERE k.customer_id=c.id AND k.status='active'))
   THEN 0 ELSE 1 END AS active
FROM customers c JOIN member_profile p ON p.customer_id=c.id;
CREATE INDEX IF NOT EXISTS member_key_status ON api_keys(customer_id,status);
CREATE VIEW IF NOT EXISTS ai_library_members AS
SELECT coalesce(s.subject,m.id) AS id,m.id AS customer_id,m.email,m.name AS full_name,m.position,
 m.verified_at AS email_verified_at,s.accepted_at AS privacy_accepted_at,
 coalesce(s.first_used_at,unixepoch(m.created_at)*1000) AS created_at,
 CASE WHEN m.active=0 THEN 1 ELSE coalesce(s.suspended_at,s.withdrawn_at) END AS suspended_at,
 m.company,m.corporate_number,s.first_used_at AS joined
 FROM free_members m LEFT JOIN member_services s ON s.customer_id=m.id AND s.service='library';
CREATE TABLE IF NOT EXISTS ai_library_sessions(
 token_hash TEXT PRIMARY KEY,member_id TEXT NOT NULL,csrf_token TEXT NOT NULL,
 created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_session_member ON ai_library_sessions(member_id);
CREATE TABLE IF NOT EXISTS ai_library_mcp_tokens(
 id TEXT PRIMARY KEY,member_id TEXT NOT NULL,token_hash TEXT NOT NULL UNIQUE,label TEXT NOT NULL,
 created_at INTEGER NOT NULL,last_used_at INTEGER,expires_at INTEGER NOT NULL,revoked_at INTEGER,
 scope TEXT NOT NULL DEFAULT 'read' CHECK(scope IN ('read','publisher'))
);
CREATE INDEX IF NOT EXISTS ai_token_member ON ai_library_mcp_tokens(member_id,revoked_at,expires_at);
CREATE TABLE IF NOT EXISTS ai_library_auth_challenges(
 token_hash TEXT PRIMARY KEY,email TEXT NOT NULL,purpose TEXT NOT NULL CHECK(purpose IN ('register','login','email_change')),
 member_id TEXT,full_name TEXT NOT NULL,position TEXT NOT NULL,privacy_accepted_at INTEGER,expires_at INTEGER NOT NULL,created_at INTEGER NOT NULL,
 company TEXT,corporate_number TEXT,mail_dispatched_at INTEGER
);
CREATE INDEX IF NOT EXISTS ai_challenge_email ON ai_library_auth_challenges(email);
CREATE TABLE IF NOT EXISTS consche_sessions(
 token_hash TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 version INTEGER NOT NULL,expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS consche_expiry ON consche_sessions(expires_at);
CREATE TABLE IF NOT EXISTS member_passes(
 token_hash TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 source TEXT NOT NULL CHECK(source IN ('library','kouji','consche')),
 target TEXT NOT NULL CHECK(target IN ('library','kouji','consche')),
 expires_at INTEGER NOT NULL, CHECK(source<>target)
);
CREATE INDEX IF NOT EXISTS passes_expiry ON member_passes(expires_at);
CREATE TABLE IF NOT EXISTS member_mail(
 token_hash TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS member_mail_limits(
 subject TEXT PRIMARY KEY,window_start INTEGER NOT NULL,requests INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS member_revoke AFTER UPDATE OF suspended_at,withdrawn_at ON member_services
WHEN new.suspended_at IS NOT NULL OR new.withdrawn_at IS NOT NULL BEGIN
 DELETE FROM consche_sessions WHERE customer_id=new.customer_id AND new.service='consche';
 DELETE FROM member_passes WHERE customer_id=new.customer_id;
 DELETE FROM ai_library_sessions WHERE member_id=new.subject AND new.service='library';
 UPDATE ai_library_mcp_tokens SET revoked_at=coalesce(revoked_at,unixepoch()*1000)
 WHERE member_id=new.subject AND new.service='library';
END;
CREATE TRIGGER IF NOT EXISTS member_delete AFTER UPDATE OF deleted_at,email ON customers
WHEN new.deleted_at IS NOT NULL OR new.email<>old.email BEGIN
 DELETE FROM consche_sessions WHERE customer_id=new.id;
 DELETE FROM member_passes WHERE customer_id=new.id;
 DELETE FROM ai_library_sessions WHERE member_id IN (SELECT subject FROM member_services WHERE service='library' AND customer_id=new.id);
 UPDATE ai_library_mcp_tokens SET revoked_at=coalesce(revoked_at,unixepoch()*1000) WHERE member_id IN
   (SELECT subject FROM member_services WHERE service='library' AND customer_id=new.id);
 DELETE FROM ai_library_auth_challenges WHERE email IN (old.email,new.email);
 DELETE FROM member_mail WHERE email IN (old.email,new.email);
 DELETE FROM kouji_entry WHERE email IN (old.email,new.email);
 DELETE FROM reissue_tokens WHERE customer_id=new.id;
 DELETE FROM pending_registrations WHERE email IN (old.email,new.email);
 UPDATE member_services SET version=version+1 WHERE customer_id=new.id;
END;

CREATE TABLE IF NOT EXISTS kouji_sessions(
 token_hash TEXT PRIMARY KEY,customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
 version INTEGER NOT NULL,expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS kouji_expiry ON kouji_sessions(expires_at);
CREATE TABLE IF NOT EXISTS kouji_entry(
 token_hash TEXT PRIMARY KEY,email TEXT NOT NULL,expires_at INTEGER NOT NULL
);

-- 旧版で発行した認可は工程表専用として扱う。
CREATE TABLE IF NOT EXISTS mcp_grant_scopes(
 grant_id TEXT PRIMARY KEY REFERENCES mcp_grants(code_hash) ON DELETE CASCADE,
 scopes TEXT NOT NULL CHECK(scopes IN ('schedule:use','catalog:read','schedule:use catalog:read'))
);

-- 連携の停止後に会員を復帰させても、停止前の認可は復活させない。
CREATE TRIGGER IF NOT EXISTS member_oauth_disabled AFTER UPDATE OF disabled_at ON member_profile
WHEN new.disabled_at IS NOT NULL BEGIN
 DELETE FROM mcp_grants WHERE customer_id=new.customer_id;
END;
CREATE TRIGGER IF NOT EXISTS member_oauth_closed AFTER UPDATE OF suspended_at,withdrawn_at ON member_services
WHEN new.service='consche' AND (new.suspended_at IS NOT NULL OR new.withdrawn_at IS NOT NULL) BEGIN
 DELETE FROM mcp_grants WHERE customer_id=new.customer_id;
END;
CREATE TRIGGER IF NOT EXISTS member_oauth_identity AFTER UPDATE OF deleted_at,email ON customers
WHEN new.deleted_at IS NOT NULL OR new.email<>old.email BEGIN
 DELETE FROM mcp_grants WHERE customer_id=new.id;
END;
