import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveShortLink } from '../src/services/shortLinks.service.js';
import { recordCampaignVisit, recordSiteVisit } from '../src/controllers/metrics.controller.js';
import { createCommerceHandler } from '../src/controllers/commerceMetrics.controller.js';
import { getCommerceContext } from '../src/utils/commerce.js';
import { isAutomatedAnalyticsAgent } from '../src/utils/analyticsUserAgent.js';

const safety = 'Mozilla/5.0 (compatible; Google-Safety/1.0)';
const browser = 'Mozilla/5.0 (Linux; Android 14; Google Pixel 8) Chrome/131.0 Mobile Safari/537.36';
const automated = [
  safety, 'google-safety', 'Meta-WebIndexer/1.0', 'meta-externalagent/1.1 (+https://example.com/)',
  'meta-externalfetcher/1.1', 'Mozilla/5.0 (compatible; Lightpanda/1.0)', 'PubkyWebIndex/0.1',
  'got (https://github.com/sindresorhus/got)', 'Go-http-client/2.0',
  'Friendica/2026.01 Request/SiteInfo/1.0', 'Friendica 2026.01 (site) Request/ContentTypeChecker/1.0',
  'Mastodon/4.2 (site/v; +https://example.org/)', 'gotosocial/0.19.0+git (+https://example.org/)',
];
const browsers = [
  browser, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/132.0 Safari/537.36',
  browser + ' Instagram 332.0.0.0 Android', browser + ' [FBAN/FB4A;FBAV/500.0.0.1;]',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 [FBAN/FBIOS]',
  'Mastodon/269 CFNetwork/1568.200.51 Darwin/24.1.0', 'Mastodon/2.0 (Android 14)',
  browser + ' Mastodon/4.2 (site/v; +https://example.org/)',
  'gotosocial/0.19.0 (example.org) +https://example.org/', 'Mastodon/4.2 (site/v; https://example.org/)',
  'Friendica/2026.01 Request/Other/1.0', 'Request/SiteInfo/1.0', 'Google-SafetyNet', 'Meta-WebIndexerMobile',
  browser + ' got (https://example.org/)',
];

test('el detector compartido reconoce los agentes declarados y conserva navegadores, apps y nombres parecidos', () => {
  for (const ua of automated) assert.equal(isAutomatedAnalyticsAgent(ua), true, ua);
  for (const ua of [...browsers, browser + ' Go-http-client/2.0', '', undefined]) {
    assert.equal(isAutomatedAnalyticsAgent(ua), false, ua);
  }
});

test('el enlace conserva su destino y solo incrementa los clics de navegadores y apps', async () => {
  const targetUrl = 'https://stlgratis.com/modelo?utm_campaign=reel-13';
  const writes = [];
  const database = {
    shortLink: {
      findUnique: async ({ where }) => where.code === 'abc23' ? { id: 7, targetUrl, source: 'youtube_short' } : null,
      update: ({ data }) => writes.push(data),
    },
    shortLinkClick: { create: ({ data }) => writes.push(data) },
    $transaction: async queries => queries,
  };
  for (const userAgent of [...automated, 'Googlebot', 'facebookexternalhit/1.1']) {
    assert.equal(await resolveShortLink('abc23', { userAgent }, database), targetUrl);
  }
  assert.equal(await resolveShortLink('missing', { userAgent: safety }, database), null);
  assert.deepEqual(writes, []);
  for (const userAgent of browsers) {
    assert.equal(await resolveShortLink('abc23', { userAgent }, database), targetUrl);
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[0].clicks, { increment: 1 });
    assert.deepEqual(writes[1], { shortLinkId: 7, source: 'youtube_short' });
    writes.length = 0;
  }
});

test('campañas y visitas excluyen los previsualizadores y mantienen las validaciones normales de navegación', async () => {
  const res = { status(code) { assert.equal(code, 200); return this; }, json(body) { return body; } };
  for (const handler of [recordCampaignVisit, recordSiteVisit]) {
    // Un origen ajeno detiene la visita antes de escribir y permite comprobar qué filtro se activó.
    const visit = userAgent => handler({ headers: { origin: 'https://outside.invalid', 'user-agent': userAgent }, body: {} }, res);
    for (const ua of automated) assert.deepEqual(await visit(ua), { ok: true, ignored: true, reason: 'bot_detected' }, ua);
    for (const ua of browsers) assert.equal((await visit(ua)).reason, 'invalid_origin', ua);
  }
});

test('los eventos comerciales excluyen las previsualizaciones sin afectar a las aplicaciones móviles', async () => {
  const rows = [];
  const db = { commerceEvent: {
    async findMany() { return []; },
    async createMany({ data }) { rows.push(...data); return { count: data.length }; },
  } };
  const handler = createCommerceHandler(db, {
    getCommerceContext, isAllowedTrackingHost: host => host === 'stlgratis.com', ipKey: () => 'test',
  });
  const post = ua => handler({
    headers: { origin: 'https://stlgratis.com', 'user-agent': ua },
    body: { anonId: 'visitor_test', sessionId: 'session_test',
      events: [{ eventName: 'model_view', assetId: 10, eventId: 'analytics_' + rows.length }] },
  }, { status(code) { assert.equal(code, 200); return this; }, json(body) { return body; } });
  for (const ua of automated) assert.deepEqual(await post(ua), { ok: true, inserted: 0, ignored: 1 }, ua);
  assert.equal(rows.length, 0);
  for (const ua of browsers) assert.equal((await post(ua)).inserted, 1, ua);
  assert.equal(rows.length, browsers.length);
});
