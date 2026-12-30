import type { Env } from './index';
import { oauthRoute } from './mcpOAuth';
import { handleRemoteMcp } from './remoteMcp';

// 検索サービスごとに別のオリジンで稼働する。登録・管理用の API や工程表は公開しない。
export default {
  async fetch(request:Request, env:Env):Promise<Response> {
    const url=new URL(request.url);
    if ((env.MCP_SERVICE!=='library' && env.MCP_SERVICE!=='kouji') ||
        env.REMOTE_MCP_ENABLED!=='true' || env.SHARED_MEMBERS!=='true' ||
        !env.MEMBER_SEARCH || !env.DB || !env.MCP_OAUTH_ORIGIN) {
      return new Response(null,{status:503});
    }
    if (url.protocol!=='https:' || url.origin!==env.MCP_OAUTH_ORIGIN) return new Response(null,{status:404});
    if (url.pathname==='/mcp') return handleRemoteMcp(request,env);
    if (url.pathname==='/.well-known/openai-apps-challenge' &&
        (request.method==='GET' || request.method==='HEAD') && env.OPENAI_APPS_CHALLENGE) {
      return new Response(request.method==='GET'?env.OPENAI_APPS_CHALLENGE:null,{
        headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}
      });
    }
    return await oauthRoute(request,env,url) ?? new Response(null,{status:404});
  },
};
