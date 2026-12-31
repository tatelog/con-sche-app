# ChatGPT からのリモート MCP 接続

Con-Sche は工程表専用。建設AIライブラリと建ログ 工事公告ライブラリは、それぞれ別のオリジンで提供する。既存の API コードによる直接接続は工程表でのみ利用できる。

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


## 共通会員と接続先の分離

| ChatGPTの接続名 | Worker | 権限 | 提供する機能 |
| --- | --- | --- | --- |
| Con-Sche | con-sche-api | schedule:use | 工程表の作成、検証、計算、変換、利用量の確認 |
| 建設AIライブラリ | construction-ai-library-mcp | catalog:read | 事例と論文の search、fetch |
| 建ログ 工事公告ライブラリ | kouji-library-mcp | catalog:read | 工事公告の search、fetch、find_bid_candidates |

各サービスの接続先は専用オリジンの `/mcp`。認可コード・アクセストークン・更新トークンは発行元と許可したサービスの組み合わせで照合する。検索用の接続では工程表用のクライアントIDを許可しない。旧統合版の `/v2/mcp` と関連する認可経路は廃止した。旧URLを転送したり、旧版の許可を引き継いだりしない。

既存の会員DBに shared-members.sql が適用されていることを確認する。会員DBは作成しない。検索Workerはサービスごとに別の公開オリジンを設定し、既存の非公開の検索サービスを MEMBER_SEARCH で参照する。検索対象はサーバー設定と会員の利用権で絞り込み、リクエストからは受け取らない。工程表側は検索サービスに接続しない。

検索Workerのビルドには `node scripts/build-catalog.mjs <library|kouji> <workers.devのサブドメイン> <既存の会員DBのID> <出力先>` を使う。出力はサービス別のディレクトリに保存される。公開前に接続先・認可元・DBの一致を確認する。審査用の検証値やクライアントを別サービスから流用しない。ChatGPTの個人用リンクは一般向けのサイトに掲載しない。
