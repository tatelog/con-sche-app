import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import worker, { type Env } from './index';
import { buildGraph, createSchema } from './remoteSchedule';

const url = new URL('http://localhost/mcp');
const sample = [
  {id:'A',name:'Temporary',category:'planned',startDate:'2027-01-04',endDate:'2027-01-08'},
  {id:'actual',name:'Temporary',category:'actual',startDate:'2027-01-04',endDate:'2027-01-09'},
  {id:'B',name:'Foundation',category:'planned',startDate:'2027-01-09',endDate:'2027-01-16'},
  {id:'C',name:'Structure',category:'planned',startDate:'2027-01-17',endDate:'2027-01-20'},
  {id:'D',name:'Structure',category:'planned',startDate:'2027-01-22',endDate:'2027-01-24'},
];

function harness() {
  let points = 0;
  const writes: {sql:string,args: unknown[]}[] = [];
  const db = {
    prepare(sql:string) {
      const info = {sql,args:[] as unknown[]};
      return {...info,bind(...args:unknown[]) {
        info.args=args;
        return {...info, first: async () => sql.includes('FROM api_keys') ? {id:'local-test',customer_id:'test',plan:'free',status:'active'} : {count:points},
          run:async () => {writes.push(info);}};
      }};
    },
    async batch(entries: typeof writes) {
      writes.push(...entries);
      for (const e of entries) if (e.sql.includes('INTO usage (')) points += Number(e.args[2]);
    },
  };
  const env = {DB:db,ALLOWED_ORIGIN:'https://example.test',REMOTE_MCP_ENABLED:'true'} as unknown as Env;
  const ctx = {} as ExecutionContext;
  const request = (x: RequestInfo|URL, init?: RequestInit) => worker.fetch(new Request(x,init),env,ctx);
  const client = new Client({name:'local-sdk-test',version:'1.0.0'});
  async function connect() {
    await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:{Authorization:'Bearer cs_live_0123456789'}},fetch:request}));
    return client;
  }
  return {request,client,connect,env,ctx,writes,setPoints:(n:number)=>{points=n}};
}

describe('stateless Remote MCP', () => {
  it('uses the official client to discover and call all five real Worker tools',async () => {
    const h = harness(), c = await h.connect();
    const call = (name:string,args:Record<string,unknown> = {})=>c.callTool({name,arguments:args});
    try {
      expect((await c.listTools()).tools.map(t=>t.name).sort()).toEqual(['calculate_cpm','convert_schedule','create_schedule_from_activities','get_usage','validate_schedule']);
      const created = await call('create_schedule_from_activities',{activities:sample,dependencyMode:'infer_from_dates'});
      expect(created.isError).not.toBe(true);
      const {schedule,csaBase64,proposedDependencies} = (created.structuredContent as Record<string,unknown>);
      expect(proposedDependencies).toEqual([{from:'A',to:'B',type:'FS',status:'unconfirmed'},{from:'B',to:'C',type:'FS',status:'unconfirmed'}]);
      const converted = await call('convert_schedule',{direction:'csa_to_json',csaBase64});
      expect(converted.isError).not.toBe(true);
      const pkg = (converted.structuredContent as Record<string,unknown>)?.package as {type:string,data:{nodes:unknown[],activities:{name:string}[]}};
      expect(pkg.type).toBe('full');
      expect(pkg.data.nodes).toHaveLength(11);
      expect(pkg.data.activities.filter(a=>a.name.startsWith('['))).toHaveLength(5);
      expect((await call('validate_schedule',{schedule})).structuredContent).toMatchObject({valid:true});
      const cpm = await call('calculate_cpm',{schedule});
      expect(cpm.structuredContent).toMatchObject({projectEndDate:'2027-01-24'});
      const activities = (cpm.structuredContent as Record<string,unknown>)?.activities as {id:string,startDate:string,endDate:string}[];
      expect(activities.find(a=>a.id==='task-2')).toMatchObject({startDate:'2027-01-09',endDate:'2027-01-16'});
      expect((await call('get_usage')).structuredContent).toMatchObject({usedPoints:6,remainingPoints:84});
      const logs = h.writes.filter(e => e.sql.includes('INTO usage_logs'));
      expect(logs.filter(e => String(e.args[2]).startsWith('/mcp/tools/'))).toHaveLength(5);
      expect(logs.every(e => String(e.args[2]).startsWith('/mcp/'))).toBe(true);
      expect(logs.reduce((sum,e) => sum + Number(e.args[4]),0)).toBe(6);
      expect(h.writes.every(e=>!/Temporary|Foundation|Structure|2027-01-04/.test(JSON.stringify(e.args)))).toBe(true);
      const malformed = await call('create_schedule_from_activities',{activities:[{...sample[0],duration:2}]});
      expect(malformed.structuredContent).toMatchObject({error:{code:'INVALID_ACTIVITIES'}});
      h.setPoints(89);
      const over = await call('calculate_cpm',{schedule});
      expect(over.structuredContent).toMatchObject({error:{code:'QUOTA_EXCEEDED',httpStatus:429}});
      expect((await call('get_usage')).structuredContent).toMatchObject({remainingPoints:1});
    } finally {await c.close();}
  });

  it('checks auth, request origin, and disabled default',async () => {
    const h = harness();
    const auth = await h.request(url,{method:'POST'});
    expect(auth.status).toBe(401);
    expect(auth.headers.get('WWW-Authenticate')).toBe('Bearer');
    const denied = await h.request(url,{method:'POST',headers:{Origin:'https://elsewhere.test'}});
    expect(denied.status).toBe(403);
    const disabled = await worker.fetch(new Request(url,{method:'POST'}),{...h.env,REMOTE_MCP_ENABLED:undefined},h.ctx);
    expect(disabled.status).toBe(404);
  });

  it('changes the downstream end only with an explicit approved dependency',async () => {
    const h = harness(), c = await h.connect();
    try {
      const input = {activities:sample.slice(0,3)};
      for (const explicit of [false,true]) {
        const {schedule} = buildGraph(createSchema.parse({...input,dependencyMode:explicit?'explicit':'none',dependencies:explicit?[{from:'A',to:'B'}]:[]}));
        schedule.activities.find(a=>a.id==='task-0')!.duration++;
        const result = await c.callTool({name:'calculate_cpm',arguments:{schedule}});
        const list = (result.structuredContent as Record<string,unknown>)?.activities as {id:string,endDate:string}[];
        expect(list.find(a=>a.id==='task-2')?.endDate).toBe(explicit?'2027-01-17':'2027-01-16');
      }
    } finally {await c.close();}
  });

  it('reports cycles, isolated nodes and impossible visual placement',async () => {
    const h = harness(), c = await h.connect();
    try {
      const result = await c.callTool({name:'validate_schedule',arguments:{schedule:{
        nodes:[{id:'a',position:{x:1,y:0}},{id:'b',position:{x:0,y:0}},{id:'island'}],
        activities:[{id:'ab',fromNodeId:'a',toNodeId:'b',duration:1},{id:'ba',fromNodeId:'b',toNodeId:'a',duration:1}],
      }}});
      expect(result.structuredContent).toMatchObject({valid:false,errors:[{code:'CYCLE'}],warnings:[{code:'VISUAL_END_BEFORE_START'},{code:'ISOLATED_NODES'}]});
    } finally {await c.close();}
  });
});
