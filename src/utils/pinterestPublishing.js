import { hasRealResults, isOriginal } from './reelOriginals.js';

// Pinterest pide segundos enteros. El plan compartido con Instagram conserva milisegundos.
export function pinCoverSeconds(seconds) {
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : 1;
}

// Un rechazo explícito de Pinterest permite reintentar. Un timeout podría ocultar un pin ya creado.
export function canRetryPin(post, now = Date.now()) {
  return isOriginal(post) && post.status === 'FAILED' && post.approved === true && !post.publishing &&
    post.scheduledAt != null && +new Date(post.scheduledAt) <= now && !hasRealResults(post) &&
    post.platforms?.length === 1 && post.platforms[0] === 'pinterest' &&
    post.trendInfo?.plan?.platform === 'pinterest' &&
    /^Pinterest: Error de Pinterest al crear el pin de video: .*"message"\s*:\s*"Invalid request:/i.test(post.errorMessage || '');
}

// Los descartes por palabras no deben agotar la reserva. Se alternan ambas fuentes sin repetir modelos.
export function pinReserve(classic, explore, used) {
  const seen = new Set(used);
  const reserve = [];
  for (let i = 0; i < Math.max(classic.length, explore.length); i++) {
    for (const [type, assetId] of [['classic', classic[i]], ['explore', explore[i]]]) {
      if (assetId == null || seen.has(assetId)) continue;
      seen.add(assetId);
      reserve.push({ assetId, keyword: null, type });
    }
  }
  return reserve;
}
