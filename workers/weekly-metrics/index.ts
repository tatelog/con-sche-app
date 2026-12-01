const allowed = new Set(['visit_first', 'visit_next', 'line_under_minute', 'line_under_five', 'line_over_five',
  'preview', 'pdf_attempt', 'pdf_success', 'pdf_generation_error', 'pdf_download_error'])

export default { async fetch(request: Request, env: {DB: D1Database}): Promise<Response> {
  const origin = request.headers.get('Origin')
  if (!['https://con-sche.tatelog.biz', 'https://con-sche.pages.dev'].includes(origin ?? '')) return new Response(null, {status: 403})
  const headers = { 'Access-Control-Allow-Origin': origin!, 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' }
  const reply = (status: number) => new Response(null, { status, headers })
  if (new URL(request.url).pathname !== '/api/weekly-metrics') return reply(404)
  if (request.method === 'OPTIONS') return reply(204)
  if (request.method !== 'POST') return reply(405)
  if (Number(request.headers.get('Content-Length') ?? 0) > 200) return reply(413)
  if (new URL(request.url).search || request.headers.get('Content-Type') !== 'application/json') return reply(400)
  const data = await request.json().catch(() => null) as Record<string, unknown> | null
  if (!data || Object.keys(data).length !== 2 || typeof data.metric !== 'string' || !allowed.has(data.metric)) return reply(400)
  const offset = data.cohortOffset
  if (offset !== 0 && !(data.metric === 'visit_next' && (offset === 1 || offset === 2))) return reply(400)
  await env.DB.prepare(`
    INSERT INTO weekly_metrics (week, metric, total)
    VALUES (date('now', '+9 hours', '-6 days', 'weekday 1', ?), ?, 1)
    ON CONFLICT(week, metric) DO UPDATE SET total = total + 1
  `).bind('-' + offset * 7 + ' days', data.metric).run()
  return reply(204)
} }
