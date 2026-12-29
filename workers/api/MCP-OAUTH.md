# ChatGPT からのリモート MCP 接続

工程表の接続先は /mcp、会員向けの検索を含む接続先は /v2/mcp。既存の API コードによる Bearer 接続も引き続き利用できる。

## 有効化の前提

- 対象の D1 に mcp-oauth.sql を適用する。既存の api_keys と usage を共有する。変更の適用前は OAuth を有効にしない。
- REMOTE_MCP_ENABLED を true にし、MCP_OAUTH_ORIGIN に公開 HTTPS オリジンを末尾のスラッシュなしで指定する。未設定時は従来の認証を使う。
- 同じオリジンの /mcp、/.well-known/oauth-protected-resource、/.well-known/oauth-protected-resource/mcp、/.well-known/oauth-authorization-server、/oauth/authorize、/oauth/token を同じ Worker に配信する。
- ChatGPT で CIMD、PKCE S256、公開クライアント認証方式 none、スコープ schedule:use を使用する。管理画面でクライアント ID が https://chatgpt.com/oauth/client.json 、戻り先が https://chatgpt.com/connector_platform_oauth_redirect と一致することを確認する。共通とCon-Sche専用の両方について、管理画面と公式CIMDで照合したIDと戻り先を事前登録する。更新時は両方のCIMDでID、戻り先、公開クライアント対応を照合する。専用IDで対象が省略された場合は各発行元に対応するリソースに限定する。IDが変わる場合は再照合する。
- [認証仕様](https://developers.openai.com/plugins/build/auth)と[ラベルの基準](https://developers.openai.com/plugins/plugin-guidelines)を参照。

## 権限と利用枠

未接続でもツール一覧を取得できる。実行には認証が必要。認可コードは2分、アクセストークンは最長1時間、接続は同意から最長30日間有効。更新時に両トークンを交換し、使用済み更新トークンの再利用を検知すると接続を失効させる。API コードの停止、再発行、顧客変更後は元の接続を利用できない。

作成、CPM 計算、変換は成功時に2ポイントを消費し、取り消せないため readOnlyHint=false、destructiveHint=true。検証と利用量照会は readOnlyHint=true、destructiveHint=false。処理対象は入力された工程と認証済みの利用枠に限るため、全ツールで openWorldHint=false。

## ローカル確認の範囲

mcpOAuth.test.ts は Node.js 24 の SQLite と模擬クライアント情報を使用する。remoteMcp.test.ts は既存の API コード接続を扱う。本番では OPENAI_APPS_CHALLENGE を設定し、管理画面でドメイン認証、OAuth接続、ツール検出まで確認した。


## 共通会員と検索

- 既存の会員DBに shared-members.sql を適用し、移行担当者が登録元ごとの会員IDと利用停止状態を照合する。会員DBを増やさない。SHARED_MEMBERS を true にし、外部から直接接続できない検索用 Worker を MEMBER_SEARCH で参照する。
- /mcp は工程表と利用枠の確認に限定する。/v2/mcp では事例と公告の検索、出典の取得、工事の候補の絞り込みも提供する。検索の権限は catalog:read で、ポイントは消費しない。旧版の認可は引き継がない。
- /v2/mcp のリソース情報は /.well-known/oauth-protected-resource/v2/mcp にある。発行元は公開オリジンに /v2 を付けたURL。認可サーバーの情報は /.well-known/oauth-authorization-server/v2 で取得できる。認可には /v2/oauth/authorize、トークンの交換には /v2/oauth/token を使う。
- 工程表と検索の両方を利用する場合は schedule:use と catalog:read を指定する。検索だけを許可した利用者には工程表の操作を許可しない。
