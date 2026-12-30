// 共通会員DBの識別子と既存の検索サービスを指定する。DBや会員を作成しない。
import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const [kind,subdomain,id,output]=process.argv.slice(2);
assert.ok(['library','kouji'].includes(kind));
assert.match(subdomain,/^[a-z0-9][a-z0-9-]+$/);
assert.match(id,/^[a-f0-9-]{36}$/);
assert.ok(output);
const name=kind==='library'?'construction-ai-library-mcp':'kouji-library-mcp';
const origin='https://'+name+'.'+subdomain+'.workers.dev';
const text=value=>({type:'text',value});
const api=fileURLToPath(new URL('..',import.meta.url));
const home=resolve(output,name,'.cloudflare/output/v1');
const root=join(home,'workers/default');
await mkdir(join(root,'bundle'),{recursive:true});
await build({
  entryPoints:[join(api,'src/catalogMcp.ts')],alias:{'@':resolve(api,'../../src')},
  bundle:true,format:'esm',platform:'browser',conditions:['workerd','worker','browser'],
  external:['node:*'],minify:true,outfile:join(root,'bundle/worker.js'),
});
const config={
  name,compatibilityDate:'2026-06-01',workersDev:true,previewUrls:false,
  env:{
    DB:{type:'d1',name:'con-sche-api',id},
    MEMBER_SEARCH:{type:'worker',worker:'tatelog-log-member'},
    SHARED_MEMBERS:text('true'),REMOTE_MCP_ENABLED:text('true'),
    MCP_SERVICE:text(kind),MCP_OAUTH_ORIGIN:text(origin),
    ALLOWED_ORIGIN:text(origin),
  },
  manifest:{type:'complete',modules:{'worker.js':{type:'esm'}},mainModule:'worker.js'},
};
await writeFile(join(root,'worker.config.json'),JSON.stringify(config));
await writeFile(join(home,'config.json'),JSON.stringify({buildContext:{isPreview:false,mode:'production'}}));
