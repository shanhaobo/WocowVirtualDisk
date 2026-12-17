export function formatBytes(bytes: number | undefined | null, decimals = 2): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes === 0) return '0 B'
  const k = 1024
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), units.length - 1)
  const val = bytes / Math.pow(k, i)
  return `${val.toFixed(i === 0 ? 0 : val >= 100 ? 1 : decimals)} ${units[i]}`
}

export function formatDateTime(msOrIso?: number | string): string {
  if (!msOrIso) return '—'
  const d = typeof msOrIso === 'number' ? new Date(msOrIso) : new Date(msOrIso)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatPercent(part: number, total: number): string {
  if (!total || total <= 0 || part <= 0) return '0%'
  const pct = Math.min(100, (part / total) * 100)
  return pct < 0.1 ? '<0.1%' : `${pct.toFixed(pct >= 10 ? 0 : 1)}%`
}

export function formatDuration(seconds: number | null | undefined, locale = 'zh-CN'): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (locale === 'zh-CN') {
    if (h > 0) return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`
    if (m > 0) return sec > 0 && m < 10 ? `${m} 分 ${sec} 秒` : `${m} 分钟`
    return `${Math.max(1, sec)} 秒`
  }
  if (locale === 'ja') {
    if (h > 0) return m > 0 ? `${h}時間${m}分` : `${h}時間`
    if (m > 0) return sec > 0 && m < 10 ? `${m}分${sec}秒` : `${m}分`
    return `${Math.max(1, sec)}秒`
  }
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`
  if (m > 0) return sec > 0 && m < 10 ? `${m}m ${sec}s` : `${m}m`
  return `${Math.max(1, sec)}s`
}
