const DAY = 86400000
const offset = 5 * 3600000
const firstDay = Date.parse('2025-09-01T05:00:00Z')

function midnight(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const date = new Date(value + 'T05:00:00Z')
  // Date acepta días imposibles como 31 de abril y los traslada al mes siguiente.
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? +date : NaN
}

// Fechas por calendario de Bogotá (UTC-5), intervalo semiabierto.
export function commerceRange(period, now = new Date(), { from, to } = {}) {
  const today = Math.floor((now.getTime() - offset) / DAY) * DAY + offset
  let end = new Date(today + DAY)
  let start
  if (period === 'custom') {
    const first = midnight(from)
    const last = midnight(to)
    if (!(first >= firstDay && first <= last && last <= today)) return null
    start = new Date(first)
    end = new Date(last + DAY)
  } else if (period === 'yesterday') {
    start = new Date(today - DAY)
    end = new Date(today)
  } else if (period === 'today') start = new Date(today)
  else if (period === 'all') start = new Date(firstDay)
  else if (period === 'month') start = new Date(new Date(today).toISOString().slice(0, 7) + '-01T05:00:00Z')
  else if (['3','7','15','30','90','365'].includes(period)) start = new Date(end.getTime() - Number(period) * DAY)
  else return null
  const days = (end - start) / DAY
  return { start, end, prevStart: new Date(start.getTime() - days * DAY), days, now }
}

// Las series usan el límite de calendario y los registros individuales se cortan en el instante de consulta.
export function commerceQueryRange(range) {
  return { ...range, calendarEnd: range.end, end: range.end > range.now ? range.now : range.end }
}

// Las gráficas históricas usan SQL con toDate inclusivo y admiten hasta diez años.
// La agrupación modifica las etiquetas, nunca los extremos consultados.
export function buildDateRangeUtc5(fromRaw, toRaw, defaultDays = 30, now = new Date()) {
  const today = Math.floor((now.getTime() - offset) / DAY) * DAY + offset
  const last = toRaw === undefined ? today : midnight(toRaw)
  const first = fromRaw === undefined ? last - (defaultDays - 1) * DAY : midnight(fromRaw)
  if (!Number.isFinite(first) || !Number.isFinite(last)) return { error: 'invalid-dates' }
  const days = (last - first) / DAY + 1
  if (days < 1 || days > 3660 || last > today || first < Date.UTC(1000, 0, 1, 5)) return { error: 'invalid-range' }
  // 1M cubre 30 días y un mes natural puede tener hasta 31.
  const granularity = days === 1 ? 'hour' : days <= 31 ? 'day' : days <= 100 ? 'week' : 'month'
  return { fromDate: new Date(first), toDate: new Date(Math.min(last + DAY - 1, +now)), granularity }
}
