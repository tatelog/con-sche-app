-- Con-Sche 利用者登録・APIキー台帳
-- 平文のAPIキーは保存しない（SHA-256ハッシュのみ）。
-- stripe_customer_id は有償化時に紐づける（それまでは NULL）。

CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  stripe_customer_id TEXT,
  created_at TEXT NOT NULL,
  ip TEXT,
  deleted_at TEXT,  -- 論理削除（NULL=有効）。削除時はapi_keysもstatus='suspended'にすること
  opt_out_at TEXT,  -- 案内メール配信停止の申し出日時（NULL=配信可。宛先抽出時にWHERE除外）
  last_seen_at TEXT  -- アプリを最後に開いた日時。/api/ping で更新（NULL=一度も記録されていない）
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  key_hash TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

-- APIキーごとの月間利用量（ポイント集計。上限判定に使う）
-- count の単位: 読み取り系=2pt / 更新系=3pt、無料枠=月90pt（更新30回相当）
CREATE TABLE IF NOT EXISTS usage (
  key_id TEXT NOT NULL REFERENCES api_keys(id),
  month TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, month)
);

-- 連携APIの全リクエストログ（誰が・いつ・何を・何pt消費したか）
CREATE TABLE IF NOT EXISTS usage_logs (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES api_keys(id),
  endpoint TEXT NOT NULL,
  status INTEGER NOT NULL,
  units INTEGER NOT NULL DEFAULT 0,
  ip TEXT,
  created_at TEXT NOT NULL
);

-- 登録を受け付けないメールドメイン（運営が管理。サブドメインも一致する）
-- 追加: INSERT INTO blocked_domains (domain, note, created_at) VALUES ('example.com', '理由メモ', datetime('now'));
-- 削除: DELETE FROM blocked_domains WHERE domain = 'example.com';
CREATE TABLE IF NOT EXISTS blocked_domains (
  domain TEXT PRIMARY KEY,
  note TEXT,
  created_at TEXT NOT NULL
);

-- 登録不可の会社名キーワード（部分一致・大小文字無視で customers.company と照合）
-- ドメインを変えて登録してくるケースへの二重の網。
-- ブロック済みドメインを持つ会社から別ドメインで登録された事例による（2026-10-04）。
-- キーワードの中身はここには書かない（このリポジトリは公開）。運用でD1に入れる。
CREATE TABLE IF NOT EXISTS blocked_companies (
  keyword TEXT PRIMARY KEY,
  note TEXT,
  created_at TEXT NOT NULL
);

-- メール確認待ちの登録（RESEND_API_KEY設定時のみ使用。確認完了で customers へ移行）
CREATE TABLE IF NOT EXISTS pending_registrations (
  token TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS idx_pending_email ON pending_registrations(email);

-- LPのお問い合わせフォームの受け皿
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  company TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  position TEXT,
  department TEXT,
  role TEXT,
  topics TEXT,
  contact_method TEXT,
  message TEXT,
  created_at TEXT NOT NULL,
  ip TEXT
);

CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);
CREATE INDEX IF NOT EXISTS idx_api_keys_customer ON api_keys(customer_id);
CREATE INDEX IF NOT EXISTS idx_contacts_created ON contacts(created_at);
CREATE INDEX IF NOT EXISTS idx_usage_logs_key ON usage_logs(key_id, created_at);

-- 接続コード再発行のワンタイムトークン（24時間有効・1回きり）
-- 発行: POST /api/admin/reissue（管理者） / 引き換え: POST /api/reissue/redeem（公開）
CREATE TABLE IF NOT EXISTS reissue_tokens (
  token TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_reissue_customer ON reissue_tokens(customer_id);

-- アプリ内「お知らせ」の配信元（投稿はwrangler d1 executeのINSERTで行う）
CREATE TABLE IF NOT EXISTS announcements (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  published INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_announcements_created ON announcements(created_at);

-- WebMCPツール利用ログ（誰が・どのツールを・いつ。工程表データは持たない）
-- 記録: POST /api/webmcp-event（フロント src/webmcp/ のツール実行時）
-- 将来の有料課金時は customer_id × 月 で集計して課金判定に使う
CREATE TABLE IF NOT EXISTS webmcp_logs (
  id TEXT PRIMARY KEY,
  customer_id TEXT,  -- customers.id（未登録・匿名は NULL）
  tool TEXT NOT NULL,
  ip TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webmcp_logs_customer ON webmcp_logs(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_webmcp_logs_created ON webmcp_logs(created_at);

-- 認証に失敗したAPIリクエスト。「使おうとしたが弾かれた」利用者を把握するための記録。
-- 認証前で key_id が確定しないため usage_logs には入れられず、別テーブルにする。
-- APIコードは全体を保存しない（先頭12文字のみ。同一人物の再試行を追える最小限）
CREATE TABLE IF NOT EXISTS auth_failures (
  id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,  -- missing_header（未提示/形式不正） | invalid_code（該当なし） | suspended（停止中）
  endpoint TEXT NOT NULL,
  key_prefix TEXT,
  ip TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_failures_created ON auth_failures(created_at);

-- アプリ起動の日次ユニーク訪問。
-- last_seen_at だけでは「登録者の身元が分かる端末」しか数えられず、2026-08-21 時点で
-- 85人中1人しか記録されていなかった。誰か分からなくても人数だけは取れるようにする。
-- visitor_id: 身元が分かるときは customers.id、分からないときはサーバー発行の匿名ID。
CREATE TABLE IF NOT EXISTS app_pings (
  day TEXT NOT NULL,          -- YYYY-MM-DD（UTC）
  visitor_id TEXT NOT NULL,
  customer_id TEXT,           -- 身元が判明している場合のみ入る
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (day, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_app_pings_day ON app_pings(day);
CREATE INDEX IF NOT EXISTS idx_app_pings_customer ON app_pings(customer_id, day);

-- ブラウザ側で起きたエラー。
-- 「エラーが出ます」という問い合わせだけが届いて何も分からない状態をなくすための記録。
-- 記録: POST /api/client-error（src/lib/errorReporter.ts が送る）／確認: GET /api/admin/errors
-- 工程表の中身は受け取らない。同一端末×同一指紋×同一時間は1行にまとめ occurrences を増やす
-- （エラーループに陥った端末1台でDBが埋まるのを防ぐ）。
CREATE TABLE IF NOT EXISTS client_errors (
  hour TEXT NOT NULL,            -- YYYY-MM-DDTHH（UTC）
  fingerprint TEXT NOT NULL,     -- 可変部分を伏せたメッセージ×経路のハッシュ（同じ不具合を束ねる）
  visitor_id TEXT NOT NULL,      -- customers.id / 匿名ID / 'unknown'
  customer_id TEXT,              -- 身元が判明している場合のみ
  source TEXT NOT NULL,          -- window.onerror | unhandledrejection | react | fetch | manual | unknown
  message TEXT NOT NULL,
  stack TEXT,
  page_url TEXT,
  app_version TEXT,              -- どのビルドで起きたか
  sw_state TEXT,                 -- Service Workerの状態（旧SW×新デプロイの切り分け用）
  user_agent TEXT,
  ip TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  PRIMARY KEY (hour, fingerprint, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_client_errors_last ON client_errors(last_at);
CREATE INDEX IF NOT EXISTS idx_client_errors_fingerprint ON client_errors(fingerprint, last_at);

-- 別端末から入り直すときの「登録済み照合」の試行記録。
-- 記録: POST /api/lookup（フロントの「すでに登録済みの方はこちら」）
-- 目的は2つ。IP単位のレート制限（総当たりで名簿の当たり判定をさせない）と、
-- 「登録したはずなのに入れない」という問い合わせが来たときに追えるようにすること。
-- メールアドレスは保存しない（照合のためだけに使い、記録には残さない）。
CREATE TABLE IF NOT EXISTS lookup_attempts (
  id TEXT PRIMARY KEY,
  ip TEXT,
  found INTEGER NOT NULL,  -- 1=登録が見つかった / 0=見つからなかった
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lookup_attempts_ip ON lookup_attempts(ip, created_at);

-- 判定履歴には送信者のメールアドレスやIPを保存しない。
CREATE TABLE IF NOT EXISTS contact_review_history (
  receipt_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  domain TEXT NOT NULL,
  company TEXT NOT NULL,
  message TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('blocked', 'review')),
  reason TEXT,
  evidence TEXT NOT NULL,
  scores TEXT,
  rule_version TEXT NOT NULL,
  human_verdict TEXT CHECK (human_verdict IN ('keep', 'reject'))
);

CREATE TABLE IF NOT EXISTS contact_submission_window (
  fingerprint TEXT PRIMARY KEY,
  receipt_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
