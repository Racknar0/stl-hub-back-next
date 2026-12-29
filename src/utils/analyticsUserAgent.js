const indexer = /\b(?:google-safety|meta-webindexer|meta-externalagent|meta-externalfetcher|lightpanda|pubkywebindex)\b/i
const httpClient = /^(?:got \(https:\/\/|go-http-client\/)/i
const server = /^(?:mastodon|gotosocial)\/[^\s()]+\s+\(([^()]*)\)/i

// Excluir solo de analítica. Una mención a la red social en un navegador o app no basta.
export function isAutomatedAnalyticsAgent(userAgent) {
  if (typeof userAgent !== 'string') return false
  if (indexer.test(userAgent) || httpClient.test(userAgent)) return true
  if (/\bfriendica\b/i.test(userAgent) && /\brequest\/(?:siteinfo|contenttypechecker)\//i.test(userAgent)) return true
  const comment = server.exec(userAgent)?.[1]
  return Boolean(comment && /\+https:\/\/\S/i.test(comment))
}
