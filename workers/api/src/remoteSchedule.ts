import { z } from 'zod';
import { detectCycle } from '../../../src/utils/admCpm';
import { createActivity, createEventNode } from '../../../src/types/adm';

const day = 86400000;
const date = z.iso.date().refine(d => d >= '1900-01-01' && d <= '2199-12-31');
const id = z.string().min(1).max(120);
const duration = z.number().int().min(0).max(4997);
const label = z.string().trim().min(1).max(250);
const workday = z.number().int().min(0).max(6);
export const graphSchema = z.object({
  name: label.optional(),
  calendar: z.object({
    startDate: date,
    workDays: z.array(workday).min(1).max(7).optional(),
    holidays: z.array(z.object({date, name: z.string().max(250).optional(), status: z.enum(['holiday', 'workday']).optional()})).max(2000).optional(),
  }).optional(),
  nodes: z.array(z.object({
    id, number: z.number().int().min(0).optional(), label: z.string().max(250).optional(),
    position: z.object({x: z.number().finite(), y: z.number().finite()}).optional(),
  })).min(1).max(2000),
  activities: z.array(z.object({
    id, name: label.optional(), fromNodeId: id, toNodeId: id, duration,
    isDummy: z.boolean().optional(), rowIndex: z.number().int().min(0).max(999).optional(),
  })).max(5000),
});
export type Graph = z.infer<typeof graphSchema>;
export const createSchema = z.object({
  name: label.optional(),
  activities: z.array(z.object({
    id: id.optional(), name: label.max(230), startDate: date, endDate: date.optional(),
    duration: duration.min(1).optional(), category: label.max(16).default('planned'),
  })).min(1).max(500),
  dependencyMode: z.enum(['explicit', 'infer_from_dates', 'none']).default('none'),
  dependencies: z.array(z.object({from: id, to: id})).max(2000).default([]),
  projectStartDate: date.optional(),
});
const offset = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / day;
const add = (d: string, n: number) => new Date(Date.parse(d) + n * day).toISOString().slice(0, 10);
type Issue = {code: string, ids?: string[]};

export function validateGraph(g: Graph) {
  const errors: Issue[] = [], warnings: Issue[] = [];
  const nodes = new Set(g.nodes.map(n => n.id));
  if (nodes.size !== g.nodes.length) errors.push({code:'DUPLICATE_NODE_ID'});
  if (new Set(g.activities.map(a => a.id)).size !== g.activities.length) errors.push({code:'DUPLICATE_ACTIVITY_ID'});
  const connected = new Set<string>();
  for (const a of g.activities) {
    if (!nodes.has(a.fromNodeId) || !nodes.has(a.toNodeId)) {
      errors.push({code:'MISSING_NODE',ids:[a.id]});
      continue;
    }
    connected.add(a.fromNodeId); connected.add(a.toNodeId);
    const start = g.nodes.find(n=>n.id===a.fromNodeId)?.position;
    const end = g.nodes.find(n=>n.id===a.toNodeId)?.position;
    if (start && end && end.x < start.x) warnings.push({code:'VISUAL_END_BEFORE_START',ids:[a.id]});
  }
  const isolated = [...nodes].filter(n => !connected.has(n));
  if (isolated.length) warnings.push({code:'ISOLATED_NODES',ids:isolated});
  if (!errors.length && detectCycle(g.nodes.map((n,i) => createEventNode({...n,number:n.number ?? i+1})), g.activities.map(a => createActivity({...a,name:a.name ?? a.id})))) {
    errors.push({code:'CYCLE'});
  }
  return { valid: !errors.length, errors, warnings };
}

export function buildGraph(input: z.infer<typeof createSchema>) {
  const rows = input.activities.map((r, i) => {
    const length = r.endDate ? offset(r.startDate, r.endDate) + 1 : r.duration;
    if (length === undefined || length < 1 || length > 4997 || (r.duration !== undefined && r.duration !== length)) throw Error('INCONSISTENT_DATES_OR_DURATION');
    const endDate = add(r.startDate, length - 1);
    if (!date.safeParse(endDate).success) throw Error('DATE_RANGE');
    return {...r, id:r.id ?? 'row-' + (i + 1), endDate, duration:length};
  });
  const byId = new Map(rows.map(r => [r.id,r]));
  if (byId.size !== rows.length) throw Error('DUPLICATE_ACTIVITY_ID');
  if (input.dependencyMode !== 'explicit' && input.dependencies.length) throw Error('EXPLICIT_MODE_REQUIRED');
  const origin = input.projectStartDate ?? rows.map(r => r.startDate).sort()[0];
  if (rows.some(r => offset(origin,r.startDate) < 0 || offset(origin,r.endDate) > 4996)) throw Error('DATE_OUTSIDE_PROJECT_RANGE');
  const schedule: Graph = {
    name: input.name,
    calendar: {startDate:origin, workDays:[0,1,2,3,4,5,6]},
    nodes:[{id:'origin',position:{x:0,y:20}}],
    activities:[],
  };
  const refs = new Map(rows.map((r,i)=>[r.id,i]));
  rows.forEach((r,i) => {
    const y = 40 + i * 40;
    schedule.nodes.push({id:'s'+i,position:{x:offset(origin,r.startDate)*30,y}},{id:'e'+i,position:{x:(offset(origin,r.endDate)+1)*30,y}});
    schedule.activities.push({id:'release-'+i,name:'Date anchor',fromNodeId:'origin',toNodeId:'s'+i,duration:offset(origin,r.startDate),isDummy:true,rowIndex:i});
    schedule.activities.push({id:'task-'+i,name:'['+r.category+'] '+r.name,fromNodeId:'s'+i,toNodeId:'e'+i,duration:r.duration,rowIndex:i});
  });
  const seen = new Set<string>();
  for (const link of input.dependencies) {
    const a = byId.get(link.from), b = byId.get(link.to);
    if (!a || !b || a === b || a.category !== b.category || offset(a.endDate,b.startDate) < 1) throw Error('INVALID_FS_DEPENDENCY');
    const from = 'e'+refs.get(a.id), to = 's'+refs.get(b.id);
    const key = from+'>'+to;
    if (seen.has(key)) throw Error('DUPLICATE_DEPENDENCY');
    seen.add(key);
    schedule.activities.push({id:'fs-'+seen.size,name:'FS',fromNodeId:from,toNodeId:to,duration:0,isDummy:true});
  }
  const proposedDependencies = [];
  if (input.dependencyMode === 'infer_from_dates') {
    outer: for (const a of rows) for (const b of rows) {
      if (a.category !== b.category || offset(a.endDate,b.startDate) !== 1) continue;
      if (proposedDependencies.length === 500) break outer;
      proposedDependencies.push({from:a.id,to:b.id,type:'FS',status:'unconfirmed'});
    }
  }
  return {
    schedule, sourceActivities:rows.map((r,i)=>({...r, graphActivityId:'task-'+i})),
    proposedDependencies,
    warnings:[
      {code:'CALENDAR_DAYS_INCLUSIVE'},
      {code:'SOURCE_DATES_AS_RELEASE_ANCHORS'},
      ...(input.dependencyMode === 'infer_from_dates' ? [{code:'INFERRED_LINKS_NOT_APPLIED'},{code:'OVERLAP_NOT_INFERRED'}] : []),
      ...(proposedDependencies.length === 500 ? [{code:'CANDIDATE_LIMIT_REACHED'}] : []),
    ],
  };
}
