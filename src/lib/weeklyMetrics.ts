const endpoint = 'https://con-sche-weekly-metrics.ishikawa-yutaka.workers.dev/api/weekly-metrics'
type Metric = 'visit_first' | 'visit_next' | 'line_under_minute' | 'line_under_five' | 'line_over_five'
  | 'preview' | 'pdf_attempt' | 'pdf_success' | 'pdf_generation_error' | 'pdf_download_error'

export function countMetric(metric: Metric, cohortOffset = 0) {
  if (!import.meta.env.PROD) return
  void fetch(endpoint, {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ metric, cohortOffset }),
  }).catch(() => {})
}

const dayMs = 86400000
const localDay = () => Math.floor((Date.now() + 9 * 3600000) / dayMs)
const week = (day: number) => Math.floor((day + 3) / 7)
const firstKey = 'consche.metrics.firstDay'
const openedKey = 'consche.metrics.editorStarted'

export function startEditorMetrics() {
  try {
    if (!localStorage.getItem(openedKey) && !localStorage.getItem('consche.metrics.line')) {
      localStorage.setItem(openedKey, String(Date.now()))
    }
    const today = localDay()
    const first = localStorage.getItem(firstKey)
    if (first === null) {
      localStorage.setItem(firstKey, String(today))
      countMetric('visit_first')
    } else {
      const age = today - Number(first)
      if (age >= 7 && age <= 13 && !localStorage.getItem('consche.metrics.returned')) {
        localStorage.setItem('consche.metrics.returned', '1')
        countMetric('visit_next', week(today) - week(Number(first)))
      }
    }
  } catch { /* Storage may be disabled. */ }
}

export function firstLineMetric() {
  try {
    const openedAt = Number(localStorage.getItem(openedKey))
    if (!openedAt || localStorage.getItem('consche.metrics.line')) return
    localStorage.setItem('consche.metrics.line', '1')
    localStorage.removeItem(openedKey)
    const elapsed = Date.now() - openedAt
    countMetric(elapsed < 60000 ? 'line_under_minute' : elapsed <= 300000 ? 'line_under_five' : 'line_over_five')
  } catch { /* Storage may be disabled. */ }
}
