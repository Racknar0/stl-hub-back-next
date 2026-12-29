const DAY = 86400000
const offset = 5 * 3600000

// Fechas por calendario de Bogotá (UTC-5), intervalo semiabierto.
export function commerceRange(period, now = new Date()) {
  const localDay = Math.floor((now.getTime() - offset) / DAY) * DAY
  const end = new Date(localDay + offset + DAY)
  let start
  if (period === 'all') start = new Date('2025-09-01T05:00:00Z')
  else if (period === 'month') start = new Date(new Date(localDay).toISOString().slice(0, 7) + '-01T05:00:00Z')
  else if (['7','30','90','365'].includes(period)) start = new Date(end.getTime() - Number(period) * DAY)
  else return null
  const days = (end - start) / DAY
  return { start, end, prevStart: new Date(start.getTime() - days * DAY), days, now }
}
