// Una orden puede llegar por la confirmación del navegador y por el webhook.
// Primero se filtran los pagos COMPLETED en la consulta de cada informe.
export function uniqueReceipts(rows) {
  const orders = new Map()
  for (const row of rows) {
    const provider = String(row.provider ?? '').trim().toUpperCase()
    const order = String(row.externalOrderId ?? '').trim()
    const key = provider && order ? JSON.stringify([provider, order]) : 'payment:' + row.id
    const receipt = orders.get(key)
    if (!receipt) {
      orders.set(key, { row, ids: new Set([row.id]), ambiguousUser: false })
      continue
    }
    receipt.ids.add(row.id)
    if (receipt.row.userId !== row.userId) receipt.ambiguousUser = true
    const delta = +row.createdAt - +receipt.row.createdAt
    if (delta < 0 || (delta === 0 && row.id < receipt.row.id)) receipt.row = row
  }
  return Array.from(orders.values(), ({ row, ids, ambiguousUser }) => ({
    ...row, paymentIds: [...ids], ambiguousUser,
  }))
}

// Conserva intentos de filas repetidas sin repartir una misma orden entre cuentas.
export function receiptAttempts(receipts, attempts) {
  const canonical = new Map()
  for (const receipt of receipts) {
    if (receipt.ambiguousUser) continue
    for (const id of receipt.paymentIds || [receipt.id]) canonical.set(id, receipt.id)
  }
  return attempts.filter(a => canonical.has(a.paymentId))
    .map(a => ({ ...a, paymentId: canonical.get(a.paymentId) }))
}
