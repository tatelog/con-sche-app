import { sha256Hex, type Env } from './index';
import { authenticate } from './v1';

const client = 'https://chatgpt.com/oauth/client.json';
const appCallback = 'https://chatgpt.com/connector/oauth/2DVwekylO70a';
const appClient = 'https://chatgpt.com/oauth/2DVwekylO70a/client.json';
// 公式CIMDと照合した共通・専用クライアントだけを事前登録。戻り先は完全一致で検査する。
function clientFor(p: URLSearchParams, env: Env) {
  const id = p.get('client_id');
  if (id === client) return {id, callback:'https://chatgpt.com/connector_platform_oauth_redirect'};
  if (!env.MCP_SERVICE && id === appClient) return {id, callback:appCallback};
}
function grantHash(id:string, token:string) {
  return sha256Hex(id === client ? token : id + ':' + token);
}
function validResource(p:URLSearchParams, id:string, issuer:string, refresh=false) {
  return p.has('resource') ? p.get('resource')===issuer+'/mcp' : refresh || id===appClient;
}
const protectedPrefix = '/.well-known/oauth-protected-resource';
const serverMetadata = '/.well-known/oauth-authorization-server';
// 旧統合版の認可、リソース情報、ツールをほかの接続先に転送しない。
export function retiredMcpPath(path:string) {
  return path==='/v2/mcp' || path===protectedPrefix+'/v2/mcp' ||
    path===serverMetadata+'/v2' || path==='/v2/oauth/authorize' || path==='/v2/oauth/token';
}
export const scope = 'schedule:use';
export const catalogScope = 'catalog:read';
export const scopeFor = (env:Env) => env.MCP_SERVICE ? catalogScope : scope;
function available(env:Env) {
  return [scopeFor(env)];
}
function canonicalScopes(raw:string|null,env:Env) {
  const allowed=scopeFor(env);
  return raw===null || raw===allowed ? allowed : null;
}
const headers = {'Cache-Control':'no-store', 'Referrer-Policy':'strict-origin',
  'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com; base-uri 'none'",
  'X-Content-Type-Options':'nosniff'};
const invalid = (error='invalid_request', status=400) => Response.json({error},{status,headers});
const grantLifetime = 30 * 24 * 3600;
const codeLifetime = 120;
const now = () => Math.floor(Date.now()/1000);
const encode = (bytes:Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));

export function issuerFor(url:URL, env:Env) {
  if(url.protocol!=='https:' || url.origin!==env.MCP_OAUTH_ORIGIN)return;
  if (!retiredMcpPath(url.pathname)) return url.origin;
}
export function challenge(issuer:string,required:string=scope) {
  const base=new URL(issuer);
  const resource=base.origin+protectedPrefix+'/mcp';
  return 'Bearer resource_metadata="'+resource+'", scope="'+required+'"';
}

// 旧版が理解できない権限は、旧版のキー照合に一致させない。
// 検索専用の許可が、切り戻しや権限行の欠落で工程表の許可に変わるのを防ぐ。
function grantPrefix(env:Env) {
  return env.MCP_SERVICE ? catalogScope+':'+env.MCP_SERVICE+':' : '';
}
// 許可を確認するサービスはサーバーの設定だけで決め、リクエストからは受け取らない。
const memberAccess = (env:Env) => `EXISTS (SELECT 1 FROM free_members f WHERE f.id=k.customer_id AND f.active=1
  AND NOT EXISTS (SELECT 1 FROM member_services s WHERE s.customer_id=f.id AND s.service='${env.MCP_SERVICE==='library'?'library':env.MCP_SERVICE==='kouji'?'kouji':'consche'}'
    AND (s.suspended_at IS NOT NULL OR s.withdrawn_at IS NOT NULL)))`;
async function codeAuth(req:Request,env:Env) {
  const auth=await authenticate(req,env);
  if(auth instanceof Response || env.SHARED_MEMBERS!=='true')return auth;
  const enabled=await env.DB.prepare(`SELECT 1 FROM api_keys k WHERE k.id=? AND k.customer_id=?
    AND k.status='active' AND ${memberAccess(env)}`).bind(auth.keyId,auth.customerId).first();
  return enabled ? auth : invalid('access_denied',403);
}
const active = (env:Env) => `EXISTS (SELECT 1 FROM api_keys k WHERE k.id=mcp_grants.key_id
  AND k.customer_id=mcp_grants.customer_id AND mcp_grants.key_hash=(? || k.key_hash) AND k.status='active'
  ${env.SHARED_MEMBERS==='true'?'AND '+memberAccess(env):''})`;

export async function mcpAuth(req:Request, env:Env, issuer?:string) {
  const token = req.headers.get('Authorization')?.match(/^Bearer (mca_[\w-]{43})$/i)?.[1];
  if (!issuer || !token) return env.MCP_SERVICE ? invalid('invalid_token',401) : codeAuth(req,env);
  const shared=env.SHARED_MEMBERS==='true';
  const permissions=shared ? 'LEFT JOIN mcp_grant_scopes s ON s.grant_id=g.code_hash' : '';
  const granted=shared ? "COALESCE(s.scopes,'schedule:use')" : "'schedule:use'";
  const auth = await env.DB.prepare(`SELECT k.id AS keyId,k.customer_id AS customerId,k.plan,${granted} AS granted
    FROM mcp_grants g JOIN api_keys k ON k.id=g.key_id AND k.customer_id=g.customer_id
    ${permissions}
    WHERE g.access_hash=? AND g.issuer=? AND g.access_until>? AND g.expires>? AND k.status='active' AND g.key_hash=(? || k.key_hash)
      ${shared?'AND '+memberAccess(env):''}`)
    .bind(await sha256Hex(token),issuer,now(),now(),grantPrefix(env)).first<{keyId:string;customerId:string;plan:string;granted:string}>();
  return auth?.granted===scopeFor(env) ? auth : invalid('invalid_token',401);
}

async function form(req:Request) {
  if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers.get('Content-Type')??'')) return;
  const reader = req.body?.getReader();
  if (!reader) return;
  let body='';
  const decoder=new TextDecoder();
  while (true) {
    const {done,value}=await reader.read();
    if (done) break;
    body+=decoder.decode(value,{stream:true});
    if (body.length>8192) { await reader.cancel(); return; }
  }
  const p=new URLSearchParams(body+decoder.decode());
  if (unique(p)) return p;
}
function unique(p:URLSearchParams) {
  const seen=new Set<string>();
  for (const key of p.keys()) {
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

async function authorize(req:Request,env:Env,url:URL,issuer:string) {
  const p=url.searchParams;
  const pkce=p.get('code_challenge')??'';
  const registration=clientFor(p,env);
  if (!registration) return invalid();
  const {id,callback}=registration;
  if (!unique(p) || p.has('api_code') || p.get('redirect_uri')!==callback ||
      p.get('response_type')!=='code' || !validResource(p,id,issuer) ||
      p.get('code_challenge_method')!=='S256' || !/^[\w-]{43}$/.test(pkce)) return invalid();
  const requested=canonicalScopes(p.get('scope'),env);
  if (!requested) return invalid('invalid_scope');
  const prompt=(status=200) => {
    const nonce=random();
    return new Response(consentPage(nonce,env.MCP_SERVICE,status!==200),{status,headers:{...headers,
      'Content-Type':'text/html; charset=utf-8',
      'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://chatgpt.com https://platform.openai.com; style-src 'nonce-"+nonce+"'",
    }});
  }
  if (req.method==='GET') return prompt();
  if (req.method!=='POST' || req.headers.get('Origin')!==url.origin) return invalid('invalid_request',403);
  const data=await form(req);
  const dest=new URL(callback);
  dest.searchParams.set('iss',issuer);
  if (p.has('state')) dest.searchParams.set('state',p.get('state')!);
  if (data?.get('decision')==='deny') dest.searchParams.set('error','access_denied');
  else {
    if (data?.get('decision')!=='allow') return invalid();
    const key=data.get('api_code')?.trim()??'';
    if (!/^cs_live_[a-f0-9]{1,248}$/i.test(key)) return prompt(400);
    const h=new Headers(req.headers);
    h.set('Authorization','Bearer '+key);
    const auth=await codeAuth(new Request(req.url,{headers:h}),env);
    if (auth instanceof Response) return prompt(403);
    const code=random(), t=now(), grantId=await grantHash(id,code);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM mcp_grants WHERE expires<=?').bind(t),
      env.DB.prepare(`INSERT INTO mcp_grants(code_hash,issuer,key_hash,key_id,customer_id,challenge,code_until,expires)
        VALUES(?,?,?,?,?,?,?,?)`).bind(grantId,issuer,grantPrefix(env)+await sha256Hex(key),auth.keyId,auth.customerId,pkce,t+codeLifetime,t+codeLifetime),
      ...(env.SHARED_MEMBERS==='true' ? [env.DB.prepare('INSERT INTO mcp_grant_scopes(grant_id,scopes) VALUES(?,?)')
        .bind(grantId,requested)] : [])
    ]);
    dest.searchParams.set('code',code);
  }
  return new Response(null,{status:303,headers:{...headers,Location:dest.href}});
}

async function exchange(req:Request,env:Env,issuer:string) {
  const p=await form(req);
  const registration=p && clientFor(p,env);
  if (!p || !registration || p.has('client_secret') || req.headers.has('Authorization')) return invalid('invalid_client');
  const {id,callback}=registration;
  const refresh=p.get('grant_type')==='refresh_token';
  if (!refresh && p.get('grant_type')!=='authorization_code') return invalid('unsupported_grant_type');
  if (!validResource(p,id,issuer,refresh)) return invalid('invalid_target');
  const requested=canonicalScopes(p.get('scope'),env);
  if (!requested) return invalid('invalid_scope');
  const hash=await grantHash(id,p.get(refresh?'refresh_token':'code')??'');
  let granted:string=scope;
  if(env.SHARED_MEMBERS==='true'){
    const saved=await env.DB.prepare(`SELECT s.scopes FROM mcp_grants g LEFT JOIN mcp_grant_scopes s ON s.grant_id=g.code_hash
      WHERE g.issuer=? AND g.${refresh?'refresh_hash':'code_hash'}=?`).bind(issuer,hash).first<{scopes:string|null}>();
    granted=saved?.scopes??scope;
    if(saved && requested!==granted)return invalid('invalid_scope');
  }
  const t=now(), access='mca_'+random(), next='mcr_'+random();
  const args=[await sha256Hex(access),t+3600,await grantHash(id,next),issuer,t,hash];
  if (!refresh) {
    const verifier=p.get('code_verifier')??'';
    if (p.get('redirect_uri')!==callback || !/^[\w.~-]{43,128}$/.test(verifier)) return invalid('invalid_grant');
    args.push(encode(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)))),t);
  }
  // 条件付き更新で同じコード・更新トークンの二重交換を防ぐ。
  const condition=refresh?'refresh_hash=?':'code_hash=? AND challenge=? AND code_until>? AND access_hash IS NULL';
  const result=await env.DB.prepare(`UPDATE mcp_grants SET access_hash=?,access_until=?,refresh_hash=?,
    expires=${refresh?'expires':'code_until+'+(grantLifetime-codeLifetime)}
    WHERE issuer=? AND expires>? AND ${condition} AND ${active(env)}`).bind(...args,grantPrefix(env)).run();
  if (!result.meta.changes) {
    if (refresh) await env.DB.prepare(`DELETE FROM mcp_grants WHERE issuer=? AND code_hash IN
      (SELECT grant_id FROM mcp_spent WHERE token_hash=?)`).bind(issuer,hash).run();
    return invalid('invalid_grant');
  }
  return Response.json({access_token:access,refresh_token:next,expires_in:3600,token_type:'Bearer',scope:granted},{headers});
}

export async function oauthRoute(req:Request,env:Env,url:URL) {
  const issuer=issuerFor(url,env);
  if (!issuer) return;
  const path=url.pathname;
  if (req.method==='GET' && (path===protectedPrefix+'/mcp' || path===protectedPrefix))
    return Response.json({resource:issuer+'/mcp',authorization_servers:[issuer],scopes_supported:available(env),bearer_methods_supported:['header']},{headers});
  if (req.method==='GET' && path===serverMetadata)
    return Response.json({issuer,authorization_endpoint:issuer+'/oauth/authorize',token_endpoint:issuer+'/oauth/token',
      response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
      scopes_supported:available(env),token_endpoint_auth_methods_supported:['none'],code_challenge_methods_supported:['S256'],
      client_id_metadata_document_supported:true,authorization_response_iss_parameter_supported:true},{headers});
  if (path==='/oauth/authorize') return authorize(req,env,url,issuer);
  if (path==='/oauth/token') return req.method==='POST'?exchange(req,env,issuer):invalid('invalid_request',405);
}

function consentPage(nonce:string,service:Env['MCP_SERVICE'],retry:boolean) {
  const name=service==='library'?'建設AIライブラリ':service==='kouji'?'建ログ 工事公告ライブラリ':'Con-Sche';
  const site=service==='library'?'https://library.tatelog.biz/':'https://kouji.tatelog.biz/';
  const color=service==='library'?'#0c6660':'#10354a';
  const mark=service==='library'
    ? '<svg viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="9" fill="#0c6660"/><path d="M9 11h5v19H9zm9 0v19m4-18 5-1 5 18-5 1z" stroke="white" fill="none" stroke-width="2.2"/></svg>'
    : '<svg viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="8" fill="#10354a"/><path d="M8 31V13l12-5 12 5v18M20 8v23M13 17v3m0 4v3m14-10v3m0 4v3" stroke="white" stroke-width="2.5" fill="none"/><path stroke="#fab94b" stroke-width="3" d="M5 32h30"/></svg>';
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ChatGPT との連携 | ${name}</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#f5f8fc;color:#182439;font:14px/1.55 'Noto Sans JP','Yu Gothic UI',sans-serif;display:grid;place-items:center;min-height:100svh;padding:24px 14px}
main{width:min(100%,490px);background:white;border:1px solid #e2e8f0;border-radius:20px;padding:clamp(20px,5vw,32px);box-shadow:0 12px 38px #1e3a8a0d}
header{display:flex;align-items:center;gap:10px;font:700 21px Arial,sans-serif;letter-spacing:-.6px}svg{width:36px;height:36px}
h1{font-size:clamp(19px,4vw,24px);line-height:1.4;margin:18px 0 5px}p{margin:0;color:#475569}
section{background:#f0f6ff;border-radius:12px;padding:14px 16px;margin:16px 0;color:#1e3a8a;font-size:13px}
section div{display:flex;justify-content:space-between;gap:8px;align-items:center}section div+div{margin-top:7px}b{white-space:nowrap}
small{display:block;color:#52627a;font-size:12px;margin-top:8px}
label{font-weight:700}input,button{width:100%;font:inherit;border-radius:10px;padding:11px 14px}
input{display:block;margin-top:6px;border:1px solid #b9c6d8;font-size:16px}input:focus-visible,button:focus-visible{outline:3px solid #93c5fd;outline-offset:2px}
button{border:0;font-weight:700;cursor:pointer;color:#fff;background:#2563eb;margin-top:22px}button:hover{background:#1d4ed8}
button+button{background:white;color:#475569;margin-top:4px}button+button:hover{background:#f1f5f9}
a{color:#1d4ed8;text-underline-offset:3px}a:focus-visible,summary:focus-visible{outline:2px solid #2563eb}
summary{color:#1d4ed8;cursor:pointer;font-weight:600}details{font-size:13px;margin-top:12px}
details p{margin-top:10px}.sources{display:flex;flex-wrap:wrap;gap:8px}
.sources a{background:#f1f5f9;border-radius:8px;padding:8px 10px;text-decoration:none;font-weight:600}
.legal{border-top:1px solid #e2e8f0;padding-top:14px;margin-top:10px;text-align:center}
.legal a{color:#475569;white-space:nowrap}.error{background:#fff1f2;border-radius:10px;color:#9f1239;margin-bottom:12px;padding:10px 12px;font-size:13px}
section small+div{border-top:1px solid #d5e4fa;padding-top:11px;margin-top:11px}
@media(max-width:420px){body{padding:0;background:#fff}main{border:0;border-radius:0;box-shadow:none;padding:18px}section{padding:12px}header{font-size:19px}}
@media(max-height:800px){body{place-items:start center;padding-block:10px}main{padding-block:18px}}
${service?`section{background:#f0f7f8;color:${color}}button[value=allow]{background:${color}}button[value=allow]:hover{filter:brightness(.92)}`:''}
</style></head>
<body><main><header>${service?mark:'<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="11" fill="#3b82f6"/><path d="M11 13H28L37 24L28 35H11" fill="none" stroke="white" stroke-width="3"/><path d="M11 24H37" stroke="#ef4444" stroke-width="3"/><g fill="white"><circle cx="11" cy="13" r="4"/><circle cx="11" cy="24" r="4"/><circle cx="11" cy="35" r="4"/><circle cx="37" cy="24" r="4"/></g></svg>'}${name}</header>
<h1>ChatGPT と連携する</h1>
<p>許可すると、ChatGPT から最長30日間、次の機能を使えます。</p>
<section>${!service ? '<div><span>工程表の作成・CPM計算・形式変換</span><b>各2ポイント</b></div><div><span>工程の検証・利用量の確認</span><b>消費なし</b></div><small>工程データを建ログが処理し、結果をChatGPTに返します。作成・計算・変換が成功した場合だけ月間利用枠から差し引きます。消費したポイントは戻せません。</small>' : ''}
${service==='library' ? '<div><span>建設AIの事例・論文の検索と出典の確認</span><b>読み取り専用</b></div><small>検索語を建ログに送り、資料の要旨と出典をChatGPTに返します。会員情報は取得できません。</small>' : ''}
${service==='kouji' ? '<div><span>工事公告の検索と参加候補の絞り込み</span><b>読み取り専用</b></div><small>地域、工種、資格などの検索条件を建ログに送り、公告と出典をChatGPTに返します。会員情報の取得や入札の申し込みはできません。</small>' : ''}
</section>
<form method="post">
${retry?'<p class="error" role="alert">接続コードを確認できませんでした。最新のコードを先頭から末尾までコピーして、もう一度お試しください。</p>':''}
<label for="api">${service?'建ログ共通の接続コード':'Con-Sche の接続コード（APIコード）'}</label>
<input id="api" type="password" name="api_code" required maxlength="256" autocomplete="off" spellcheck="false" autocapitalize="none" aria-describedby="hint" placeholder="cs_live_…">
<small id="hint">コードはこの画面だけに入力してください。ChatGPTの会話には貼り付けないでください。</small>
<details><summary>接続コードをお持ちでない方</summary>
${service?`<p><a href="${site}" target="_blank" rel="noopener noreferrer">${name}にログイン</a>して、<a href="https://con-sche.tatelog.biz/start?connect=chatgpt#from=${service}" target="_blank" rel="noopener noreferrer">接続コードを発行</a>してください。建ログの接続コードをお持ちの方は、そのまま使えます。</p>`:'<p>初めての方は<a href="https://con-sche.tatelog.biz/start" target="_blank" rel="noopener noreferrer">Con-Scheで登録</a>し、メール確認後に表示されるコードをコピーしてください。</p>'}
<p>紛失した方は<a href="https://con-sche-docs.pages.dev/reissue/" target="_blank" rel="noopener noreferrer">再発行</a>できます。再発行すると、以前のコードとそのコードを使った連携は無効になります。</p></details>
<button name="decision" value="allow">連携を許可する</button><button name="decision" value="deny" formnovalidate>キャンセル</button></form>
<small class="legal">${service?'<a href="https://tatelog.biz/contact/" target="_blank" rel="noopener noreferrer">お問い合わせ</a>':'<a href="https://con-sche.tatelog.biz/terms" target="_blank" rel="noopener noreferrer">利用規約</a>'}　<a href="https://tatelog.biz/privacy/" target="_blank" rel="noopener noreferrer">プライバシーポリシー</a></small></main></body></html>`;
}
