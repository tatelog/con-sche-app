import { registerMemberSearch } from './memberSearch';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { challenge, issuerFor, mcpAuth, scopeFor } from './mcpOAuth';
import { handleV1, recordUsage } from './v1';
import type { Env } from './index';
import { buildGraph, createSchema, graphSchema, validateGraph, type Graph } from './remoteSchedule';

const toolNames = new Set(['create_schedule_from_activities', 'calculate_cpm', 'validate_schedule', 'convert_schedule', 'get_usage', 'search', 'fetch', 'find_bid_candidates']);
const maxBody = 4 * 1024 * 1024;
const maxBase64 = 3 * 1024 * 1024;
const headers = {'Cache-Control':'no-store'};
const success = (data: Record<string, unknown>) => ({
  content: [{type:'text' as const,text:JSON.stringify(data)}],
  structuredContent:data,
});
const failure = (code: string, additional: Record<string,unknown> = {}) => ({
  ...success({error:{code,...additional}}),isError:true,
});
const upstreamError = (status: number) => status === 429 ? 'QUOTA_EXCEEDED' :
  status === 401 || status === 403 ? 'AUTH_REQUIRED_OR_INVALID' : status < 500 ? 'INVALID_SCHEDULE_OR_CSA' : 'SERVICE_ERROR';

function encodeBase64(bytes: Uint8Array) {
  let result = '';
  for (let i = 0; i < bytes.length; i += 24576) {
    result += btoa(String.fromCharCode(...bytes.subarray(i,i+24576)));
  }
  return result;
}

async function parseBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw Error('INVALID_JSON');
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let body = '', size = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBody) { await reader.cancel(); throw Error('BODY_TOO_LARGE'); }
      body += decoder.decode(value,{stream:true});
    }
    return JSON.parse(body + decoder.decode());
  } finally { reader.releaseLock(); }
}

export async function handleRemoteMcp(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const reject = (status: number, code: string, extra: HeadersInit = {}) =>
    Response.json({error:{code}},{status,headers:{...headers,...extra}});
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return reject(403,'ORIGIN_NOT_ALLOWED');
  if (request.method !== 'POST') return reject(405,'POST_REQUIRED',{Allow:'POST'});
  const issuer = issuerFor(url,env);
  const required=scopeFor(env);
  const anonymous = issuer && !request.headers.has('Authorization');
  const auth = anonymous ? null : await mcpAuth(request,env,issuer);
  if (auth instanceof Response) return reject(auth.status,'AUTH_REQUIRED_OR_INVALID',
    auth.status === 401 ? {'WWW-Authenticate':issuer ? challenge(issuer,required) : 'Bearer'} : {});
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? '')) return reject(415,'JSON_REQUIRED');
  if (Number(request.headers.get('Content-Length')) > maxBody) return reject(413,'BODY_TOO_LARGE');
  let parsed: unknown;
  try { parsed = await parseBody(request); }
  catch(e) {
    if (e instanceof Error && e.message === 'BODY_TOO_LARGE') return reject(413,'BODY_TOO_LARGE');
    return Response.json({jsonrpc:'2.0',error:{code:-32700,message:'Parse error'},id:null},{status:400,headers});
  }

  if (Array.isArray(parsed)) return reject(400, 'BATCH_NOT_SUPPORTED');
  const msg=parsed as {method?:string;id?:unknown;params?:{name?:unknown}}|null;
  if(issuer && msg?.method==='tools/call') {
    const denied=auth && 'granted' in auth && auth.granted!==required;
    if(!auth||denied){
      const detail=challenge(issuer,required)+(denied
        ? ', error="insufficient_scope", error_description="Reconnect to allow this tool"'
        : env.MCP_SERVICE ? ', error="invalid_token", error_description="Sign in to Tatelog"'
        : ', error="invalid_token", error_description="Sign in to Con-Sche"');
      if(msg.id==null)return reject(401,'AUTH_REQUIRED_OR_INVALID',{'WWW-Authenticate':detail});
      return Response.json({jsonrpc:'2.0',id:msg.id,result:{
        ...failure(denied?'INSUFFICIENT_SCOPE':'AUTH_REQUIRED_OR_INVALID'),_meta:{'mcp/www_authenticate':[detail]},
      }},{headers});
    }
  }
  if (!auth && issuer) {
    if (!['initialize','notifications/initialized','ping','tools/list'].includes(msg?.method ?? ''))
      return reject(401,'AUTH_REQUIRED_OR_INVALID',{'WWW-Authenticate':challenge(issuer,required)});
  }
  const securitySchemes = [{type:'oauth2',scopes:[required]}];
  const policy = (charged:boolean) => ({
    annotations:{readOnlyHint:!charged,destructiveHint:charged,openWorldHint:false},
    ...(issuer ? {_meta:{securitySchemes}} : {}),
  });
  const server = new McpServer({
    name:env.MCP_SERVICE==='library'?'construction-ai-library':
      env.MCP_SERVICE==='kouji'?'kouji-library':'con-sche-remote',version:'0.1.0'
  });
  const transport = new WebStandardStreamableHTTPServerTransport({enableJsonResponse:true});
  if (env.MCP_SERVICE) {
    registerMemberSearch(server,env,auth);
  } else {
    registerSchedule(auth);
  }
  function registerSchedule(auth:Parameters<typeof handleV1>[3] | null) {
    const call = (path: 'cpm'|'convert'|'usage', body?: Graph|Uint8Array<ArrayBuffer>) => {
      if (!auth) throw Error('AUTH_REQUIRED');
      const target = new URL('/api/v1/'+path,url);
      const binary = body instanceof Uint8Array;
      const internalHeaders = new Headers();
      if (body) internalHeaders.set('Content-Type', binary ? 'application/zip' : 'application/json');
      return handleV1(new Request(target,{
        method:body ? 'POST' : 'GET',headers:internalHeaders,
        body: binary ? body : body ? JSON.stringify(body) : undefined,
      }),env,target,auth);
    };
    const toCsa = async (schedule: Graph) => {
      const res = await call('convert',schedule);
      if (!res.ok) return failure(upstreamError(res.status),{httpStatus:res.status});
      return {csaBase64:encodeBase64(new Uint8Array(await res.arrayBuffer())),usage:res.headers.get('X-ConSche-Usage')};
    };
    const safe = <T>(operation: (args: T) => Promise<ReturnType<typeof success>>) =>
      async (args:T) => { try {return await operation(args);} catch {return failure('SERVICE_ERROR');} };

    server.registerTool('create_schedule_from_activities',{
      ...policy(true),
      description:'Build an ADM graph from inclusive calendar-day rows. Explicit same-category FS links only; inferred links are candidates and not applied. Returns graph and base64 CSA. Charges 2 points on successful conversion.',
      inputSchema:createSchema,
    },safe(async input => {
      let data: ReturnType<typeof buildGraph>;
      try { data = buildGraph(input); } catch(e) { return failure('INVALID_ACTIVITIES',{reason:e instanceof Error ? e.message : 'INVALID_INPUT'}); }
      const csa = await toCsa(data.schedule);
      return 'isError' in csa ? csa : success({...data,...csa});
    }));
    server.registerTool('calculate_cpm',{
      ...policy(true),
      description:'Calculate critical path, floats and optional calendar dates for an ADM graph. Provisional links are not added. Costs 2 points on success.',
      inputSchema:z.object({schedule:graphSchema}),
    },safe(async ({schedule}) => {
      const check = validateGraph(schedule);
      if (!check.valid) return failure('INVALID_SCHEDULE',check);
      const res = await call('cpm',schedule);
      if (!res.ok) return failure(upstreamError(res.status),{httpStatus:res.status});
      return success({...(await res.json() as Record<string,unknown>),usage:res.headers.get('X-ConSche-Usage')});
    }));
    server.registerTool('validate_schedule',{
      ...policy(false),
      description:'Check graph references, duplicate IDs, cycles, isolated nodes and positions. Invalid calendar dates are rejected by input validation. No points charged.',
      inputSchema:z.object({schedule:graphSchema}),
    },async ({schedule})=>success(validateGraph(schedule)));
    server.registerTool('convert_schedule',{
      ...policy(true),
      description:'Convert an ADM graph into base64 CSA or a base64 CSA into the native editor data envelope. Costs 2 points on success.',
      inputSchema:z.object({
        direction:z.enum(['json_to_csa','csa_to_json']),
        schedule:graphSchema.optional(),
        csaBase64:z.base64().min(4).max(maxBase64).optional(),
      }),
    },safe(async ({direction,schedule,csaBase64}) => {
      if (direction === 'json_to_csa' && schedule && !csaBase64) {
        const check = validateGraph(schedule);
        if (!check.valid) return failure('INVALID_SCHEDULE',check);
        const result = await toCsa(schedule);
        return 'isError' in result ? result : success(result);
      }
      if (direction === 'csa_to_json' && !schedule && csaBase64) {
        const res = await call('convert',Uint8Array.from(atob(csaBase64), c => c.charCodeAt(0)));
        if (!res.ok) return failure(upstreamError(res.status),{httpStatus:res.status});
        return success({package:await res.json(),usage:res.headers.get('X-ConSche-Usage')});
      }
      return failure('CONVERSION_INPUT_MISMATCH');
    }));
    server.registerTool('get_usage',{
      ...policy(false),
      description:'Read current-month points used, limit, and remaining. No points charged.',
      inputSchema:z.object({}),
    },safe(async () => {
      const res = await call('usage');
      if (!res.ok) return failure(upstreamError(res.status),{httpStatus:res.status});
      const info = await res.json() as {usedPoints:number,limitPoints:number};
      const remainingPoints=Math.max(0,info.limitPoints-info.usedPoints);
      return success({...info,remainingPoints});
    }));
  }
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(request,{parsedBody:parsed});
    if (auth && parsed && typeof parsed === 'object' && 'method' in parsed &&
        parsed.method === 'tools/call' && 'id' in parsed) {
      const params = 'params' in parsed ? parsed.params : null;
      const name = params && typeof params === 'object' && 'name' in params ? params.name : null;
      const tool = typeof name === 'string' && toolNames.has(name) ? name : 'unknown';
      let status = response.status;
      if (response.ok) {
        const rpc = await response.clone().json() as {
          error?: unknown;
          result?: {isError?: boolean; structuredContent?: {error?: {httpStatus?: number; code?: string}}};
        };
        if (rpc.error || !rpc.result) status = 400;
        else if (rpc.result.isError) {
          const error = rpc.result.structuredContent?.error;
          status = error?.httpStatus ?? (error?.code === 'SERVICE_ERROR' ? 500 : 422);
        }
      }
      // Internal API calls already account for points.
      const prefix=env.MCP_SERVICE?'/mcp/'+env.MCP_SERVICE+'/tools/':'/mcp/tools/';
      await recordUsage(env, auth.keyId, prefix + tool, status, 0, null)
        .catch(() => console.error('[mcp] usage log failed'));
    }
    // SDK 1.29 はツール直下の securitySchemes を登録時に取り除く。
    if (issuer && response.ok && parsed && typeof parsed === 'object' && 'method' in parsed &&
        parsed.method === 'tools/list' && 'id' in parsed) {
      const rpc = await response.clone().json() as {result?:{tools?:Record<string,unknown>[]}};
      if (rpc.result?.tools) {
        for (const tool of rpc.result.tools) tool.securitySchemes = securitySchemes;
        return Response.json(rpc,{headers});
      }
    }
    const safeHeaders = new Headers(response.headers);
    safeHeaders.set('Cache-Control','no-store');
    return new Response(response.body,{status:response.status,headers:safeHeaders});
  } finally {
    await server.close();
  }
}
