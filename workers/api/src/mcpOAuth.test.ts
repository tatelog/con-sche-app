import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import worker, { type Env, sha256Hex } from './index';
import catalog from './catalogMcp';

type Tokens = {access_token:string;refresh_token:string};
type Rpc = {result:{
  tools:{name:string;annotations:unknown;securitySchemes:unknown;_meta:{securitySchemes:unknown}}[];
  _meta:Record<string,string[]>;isError?:boolean;
  structuredContent:{usedPoints:number;error:{code:string}};
}};
const origin='https://api.example.test';
const client_id='https://chatgpt.com/oauth/client.json';
const redirect_uri='https://chatgpt.com/connector_platform_oauth_redirect';
const resource=origin+'/mcp';
const code_verifier='a'.repeat(50);
const code_challenge=createHash('sha256').update(code_verifier).digest('base64url');
const params={client_id,redirect_uri,resource,response_type:'code',state:'test&state',code_challenge,code_challenge_method:'S256'};
const key='cs_live_012345abcdef';
afterEach(()=>vi.unstubAllGlobals());

async function setup() {
  const db=new DatabaseSync(':memory:');
  for (const file of ['schema.sql','mcp-oauth.sql']) db.exec(readFileSync(new URL('../'+file,import.meta.url),'utf8'));
  for (const id of ['one','two']) {
    db.prepare("INSERT INTO customers(id,name,company,email,created_at) VALUES(?,?,?,?,datetime('now'))").run(id,id,id,id);
    db.prepare("INSERT INTO api_keys(id,customer_id,key_hash,created_at) VALUES(?,?,?,datetime('now'))")
      .run(id,id,await sha256Hex(id==='one'?key:key+'1'));
  }
  const DB={
    prepare(sql:string) {
      const stmt=db.prepare(sql.replace(/\?\d+/g,'?'));
      return {bind(...args:(string|number|null)[]) {
        return {first:()=>stmt.get(...args),run:()=>({meta:stmt.run(...args)})};
      }};
    },
    batch:async (stmts:{run:()=>unknown}[])=>stmts.map(s=>s.run()),
  };
  const env={DB,REMOTE_MCP_ENABLED:'true',MCP_OAUTH_ORIGIN:origin} as unknown as Env;
  const send=(path:string,init?:RequestInit)=>worker.fetch(new Request(origin+path,init),env,{} as ExecutionContext);
  vi.stubGlobal('fetch',async (url:string)=>{
    expect(url).toBe(client_id);
    return Response.json({client_id,redirect_uris:[redirect_uri],token_endpoint_auth_methods_supported:['none']});
  });
  const page='/oauth/authorize?'+new URLSearchParams(params);
  const consent=(source=origin,decision='allow')=>send(page,{method:'POST',headers:{Origin:source},
    body:new URLSearchParams({decision,api_code:key})});
  const token=(data:Record<string,string>)=>send('/oauth/token',{method:'POST',body:new URLSearchParams({client_id,resource,...data})});
  const rpc=(bearer?:string,method='tools/call',name='get_usage',args={})=>send('/mcp',{method:'POST',
    headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:method==='tools/call'?{name,arguments:args}:{}})});
  async function grant(){
    const res=await consent();
    expect(res.status).toBe(303);
    const url=new URL(res.headers.get('location')!);
    expect(url.origin+url.pathname).toBe(redirect_uri);
    expect(url.searchParams.get('state')).toBe(params.state);
    expect(url.searchParams.get('iss')).toBe(origin);
    return {grant_type:'authorization_code',code:url.searchParams.get('code')!,redirect_uri,code_verifier};
  }
  return {send,page,consent,grant,token,rpc,db,env};
}

it('公開メタデータ、5ツールの権限とポイント消費、未接続時の認可要求',async()=>{
  const {send,rpc,db}=await setup();
  expect(await (await send('/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject({resource,authorization_servers:[origin]});
  expect(await (await send('/.well-known/oauth-authorization-server')).json()).toMatchObject({issuer:origin,code_challenge_methods_supported:['S256']});
  const {result}=await (await rpc(undefined,'tools/list')).json<Rpc>();
  expect(result.tools).toHaveLength(5);
  for (const tool of result.tools) {
    const read=['validate_schedule','get_usage'].includes(tool.name);
    expect(tool.annotations).toMatchObject({readOnlyHint:read,destructiveHint:!read,openWorldHint:false});
    expect(tool.securitySchemes).toEqual([{type:'oauth2',scopes:['schedule:use']}]);
    expect(tool._meta.securitySchemes).toEqual(tool.securitySchemes);
  }
  expect((await (await rpc()).json<Rpc>()).result._meta['mcp/www_authenticate'][0]).toContain('resource_metadata');
  expect(db.prepare('SELECT * FROM usage_logs').all()).toEqual([]);
});

it('同意、送信元、転送先、PKCE、対象リソース、認可コードの使い捨て',async()=>{
  const {send,page,consent,grant,token}=await setup();
  vi.stubGlobal('fetch',vi.fn().mockRejectedValue(Error('offline')));
  expect((await send(page)).status).toBe(200);
  expect((await send(page.replace('chatgpt.com','untrusted.example'))).status).toBe(400);
  expect((await send(page.replace('connector_platform_oauth_redirect','connector_platform_oauth_redirect_extra'))).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();
  expect((await send(page.replace('chatgpt.com%2Fconnector','evil.test%2Fconnector'))).status).toBe(400);
  expect((await consent('https://evil.test')).status).toBe(403);
  expect((await consent(origin,'deny')).headers.get('location')).toContain('access_denied');
  const g=await grant();
  expect((await token({...g,code_verifier:'b'.repeat(50)})).status).toBe(400);
  expect((await token({...g,resource:origin+'/api/v1'})).status).toBe(400);
  expect((await token(g)).status).toBe(200);
  expect((await token(g)).status).toBe(400);
});

it('APIコードと利用枠を共有し、別顧客、停止、期限切れ、更新トークン再利用を拒否',async()=>{
  const {rpc,grant,token,db}=await setup();
  const {access_token,refresh_token}=await (await token(await grant())).json<Tokens>();
  const usage=async (bearer:string)=>(await (await rpc(bearer)).json<Rpc>()).result.structuredContent.usedPoints;
  const args={activities:[{id:'A',name:'Test',category:'planned',startDate:'2027-01-01',endDate:'2027-01-02'}]};
  const create=()=>rpc(access_token,'tools/call','create_schedule_from_activities',args);
  expect((await (await create()).json<Rpc>()).result.isError).not.toBe(true);
  expect(await usage(key)).toBe(2);
  expect(await usage(key+'1')).toBe(0);
  db.exec("UPDATE usage SET count=89 WHERE key_id='one'");
  expect((await (await create()).json<Rpc>()).result.structuredContent.error.code).toBe('QUOTA_EXCEEDED');
  db.exec("UPDATE api_keys SET customer_id='two' WHERE id='one'");
  expect((await rpc(access_token)).status).toBe(401);
  db.exec("UPDATE api_keys SET customer_id='one',status='suspended' WHERE id='one'");
  expect((await rpc(access_token)).status).toBe(401);
  const renew=()=>token({grant_type:'refresh_token',refresh_token});
  expect((await renew()).status).toBe(400);
  db.exec("UPDATE api_keys SET status='active'; UPDATE mcp_grants SET access_until=0");
  expect((await rpc(access_token)).status).toBe(401);
  const next=await (await renew()).json<Tokens>();
  expect(await usage(next.access_token)).toBe(89);
  expect((await renew()).status).toBe(400);
  expect((await rpc(next.access_token)).status).toBe(401);
});

it('登録済みの個別CIMDは対象省略を許し、他クライアントとのコード・更新トークン混用を拒否',async()=>{
  const {send,token}=await setup();
  const id='https://chatgpt.com/oauth/2DVwekylO70a/client.json';
  const cb='https://chatgpt.com/connector/oauth/2DVwekylO70a';
  vi.stubGlobal('fetch',async (url:string)=>{
    expect(url).toBe(id);
    return Response.json({client_id:id,redirect_uris:[cb],token_endpoint_auth_methods_supported:['none']});
  });
  const q=new URLSearchParams({...params,client_id:id,redirect_uri:cb});
  q.delete('resource');
  const path='/oauth/authorize?'+q;
  expect((await send(path+'&resource=https://example.org')).status).toBe(400);
  expect((await send(path.replace('connector%2Foauth','another'))).status).toBe(400);
  const page=await send(path);
  expect(page.status).toBe(200);
  expect(page.headers.get('Referrer-Policy')).toBe('strict-origin');
  const consent=await send(path,{method:'POST',headers:{Origin:origin},body:new URLSearchParams({decision:'allow',api_code:key})});
  const code=new URL(consent.headers.get('location')!).searchParams.get('code')!;
  const grant={grant_type:'authorization_code',code,code_verifier};
  expect((await token({...grant,redirect_uri})).status).toBe(400);
  const exchange=(data:Record<string,string>)=>send('/oauth/token',{method:'POST',body:new URLSearchParams({client_id:id,...data})});
  const ok=await exchange({...grant,redirect_uri:cb});
  expect(ok.status).toBe(200);
  const refresh={grant_type:'refresh_token',refresh_token:(await ok.json<Tokens>()).refresh_token};
  expect((await token(refresh)).status).toBe(400);
  expect((await exchange(refresh)).status).toBe(200);
});

async function splitSetup() {
  const base=await setup();
  const {db,env}=base;
  for (const file of ['company-number.sql','shared-members.sql']) db.exec(readFileSync(new URL('../'+file,import.meta.url),'utf8'));
  const calls:{tool:string;access:{library:number;kouji:number}}[]=[];
  env.SHARED_MEMBERS='true';
  env.MEMBER_SEARCH={async fetch(request:Request) {
    calls.push(await request.json());
    return Response.json({results:[]});
  }};
  function service(kind:'library'|'kouji') {
    const host='https://'+kind+'.example.test';
    const config={...env,MCP_OAUTH_ORIGIN:host,MCP_SERVICE:kind};
    const resource=host+'/mcp';
    const send=(path:string,init?:RequestInit)=>catalog.fetch(new Request(host+path,init),config);
    const consent=(changes:Record<string,string>={},post=false)=>send(
      '/oauth/authorize?'+new URLSearchParams({...params,resource,scope:'catalog:read',...changes}),
      post ? {method:'POST',headers:{Origin:host},body:new URLSearchParams({decision:'allow',api_code:key})} : {});
    const token=(data:Record<string,string>)=>send('/oauth/token',{method:'POST',body:new URLSearchParams({client_id,resource,...data})});
    const invoke=(bearer?:string,name?:string,args:unknown={})=>send('/mcp',{method:'POST',
      headers:{Accept:'application/json, text/event-stream','Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:args}:{}})});
    async function authorize() {
      const page=await consent({},true);
      expect(page.status).toBe(303);
      const location=new URL(page.headers.get('location')!);
      expect(location.searchParams.get('iss')).toBe(host);
      return {grant_type:'authorization_code',code:location.searchParams.get('code')!,redirect_uri,code_verifier};
    }
    return {host,config,resource,send,consent,token,invoke,authorize};
  }
  return {base,calls,library:service('library'),kouji:service('kouji')};
}

it('工程表は従来の接続先で使え、統合版はメタデータも含めて無効になる',async()=>{
  const {base,library}=await splitSetup();
  for(const path of ['/v2/mcp','/v2/oauth/authorize','/v2/oauth/token',
    '/.well-known/oauth-protected-resource/v2/mcp','/.well-known/oauth-authorization-server/v2'])
    expect((await base.send(path)).status).toBe(410);
  const {result}=await (await base.rpc(undefined,'tools/list')).json<Rpc>();
  expect(result.tools.map(t=>t.name).sort()).toEqual(['calculate_cpm','convert_schedule','create_schedule_from_activities','get_usage','validate_schedule']);
  expect((await base.send(base.page+'&scope=catalog%3Aread')).status).toBe(400);
  expect(await (await base.send(base.page)).text()).toContain('https://con-sche.tatelog.biz/terms');
  const auth=await (await base.token(await base.grant())).json<Tokens>();
  expect((await base.rpc(auth.access_token)).status).toBe(200);
  expect((await library.invoke(auth.access_token)).status).toBe(401);
  expect((await catalog.fetch(new Request(library.resource),base.env)).status).toBe(503);
  expect((await catalog.fetch(new Request(resource),library.config)).status).toBe(404);
  expect((await library.send('/api/member/enter')).status).toBe(404);
  base.db.close();
});

it.each(['library','kouji'] as const)('接続先 %s の許可、ツール、検索範囲を限定する',async(kind)=>{
  const all=await splitSetup();
  const mine=all[kind],other=all[kind==='library'?'kouji':'library'],isAI=kind==='library';
  const page=await (await mine.consent()).text();
  expect(page).toContain(isAI?'建設AIライブラリ':'建ログ 公示情報ライブラリ');
  expect(page).not.toContain(isAI?'建ログ 公示情報ライブラリ':'建設AIライブラリ');
  expect(page).not.toContain('Con-Sche');
  expect(page).not.toContain('工程表');
  expect(page).not.toContain('https://con-sche.tatelog.biz/terms');
  expect(page).toContain('https://tatelog.biz/privacy/');
  expect(page).toContain('https://tatelog.biz/contact/');
  for (const scope of ['schedule:use','schedule:use catalog:read','catalog:read catalog:read'])
    expect((await mine.consent({scope})).status).toBe(400);
  expect((await mine.consent({resource:other.resource})).status).toBe(400);
  expect((await mine.consent({client_id:'https://chatgpt.com/oauth/2DVwekylO70a/client.json',
    redirect_uri:'https://chatgpt.com/connector/oauth/2DVwekylO70a'})).status).toBe(400);
  expect(await (await mine.send('/.well-known/oauth-protected-resource/mcp')).json()).toMatchObject(
    {resource:mine.resource,authorization_servers:[mine.host],scopes_supported:['catalog:read']});
  const {result}=await (await mine.invoke()).json<Rpc>();
  expect(result.tools.map(t=>t.name)).toEqual(isAI?['search','fetch']:['search','fetch','find_bid_candidates']);
  for(const t of result.tools) {
    expect(t.securitySchemes).toEqual([{type:'oauth2',scopes:['catalog:read']}]);
    expect(t._meta.securitySchemes).toEqual(t.securitySchemes);
    expect(t.annotations).toMatchObject({readOnlyHint:true,destructiveHint:false,openWorldHint:false});
  }
  expect((await (await mine.invoke(undefined,'search',{query:'test'})).json<Rpc>()).result._meta['mcp/www_authenticate'][0])
    .toContain(mine.host+'/.well-known/oauth-protected-resource/mcp');
  expect((await mine.invoke(key)).status).toBe(401);
  const code=await mine.authorize();
  expect((await other.token(code)).status).toBe(400);
  const {access_token,refresh_token}=await (await mine.token(code)).json<Tokens>();
  expect((await other.invoke(access_token)).status).toBe(401);
  expect((await all.base.rpc(access_token)).status).toBe(401);
  expect((await other.token({grant_type:'refresh_token',refresh_token})).status).toBe(400);
  expect((await mine.token({grant_type:'refresh_token',refresh_token,scope:'schedule:use'})).status).toBe(400);
  const call=async(name:string,args={})=>(await mine.invoke(access_token,name,args)).json<Rpc & {error?:unknown}>();
  for(const name of ['get_usage','create_schedule_from_activities',...(isAI?['find_bid_candidates']:[])]) {
    const rpc=await call(name,{query:'点群'});
    expect(Boolean(rpc.error || rpc.result?.isError)).toBe(true);
  }
  expect((await call('fetch',{id:(isAI?'notice_':'ai_')+'0'.repeat(32)})).result.isError).toBe(true);
  expect((await call('search',{query:'test',access:{library:1,kouji:1}})).result.isError).toBe(true);
  expect(all.calls).toHaveLength(0);
  await call('search',{query:isAI?'点群':'高専'});
  await call('fetch',{id:(isAI?'ai_':'notice_')+'0'.repeat(32)});
  if(!isAI)await call('find_bid_candidates',{query:'電気工事'});
  expect(all.calls.map(c=>c.tool)).toEqual(result.tools.map(t=>t.name));
  for(const c of all.calls)expect(c.access).toEqual({library:isAI?1:0,kouji:isAI?0:1});
  const disabled=(svc:string)=>all.base.db.prepare("INSERT INTO member_services(customer_id,service,subject,first_used_at,suspended_at) VALUES('one',?,'subject',1,1)").run(svc);
  disabled(other.config.MCP_SERVICE);
  expect((await mine.invoke(access_token)).status).toBe(200);
  disabled(kind);
  expect((await mine.invoke(access_token)).status).toBe(401);
  expect((await mine.consent({},true)).status).toBe(403);
  expect((await mine.token({grant_type:'refresh_token',refresh_token})).status).toBe(400);
  all.base.db.close();
});
