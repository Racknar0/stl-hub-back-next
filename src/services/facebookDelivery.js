import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const opts = { timeout: 600000, windowsHide: true };
// Presupuesto interno para la carga multipart, no es un límite publicado por Meta.
export const ceiling = 80_000_000;
export function videoRate(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Duración de vídeo inválida');
  const rate = Math.floor(ceiling * 0.91 * 8 / seconds / 1000 - 160);
  if (rate < 850) throw new Error('Duración excesiva para la copia de Facebook');
  return Math.min(rate, 4500);
}

async function duration(file) {
  const { stdout } = await run('ffprobe', ['-v','error','-show_entries','format=duration','-of','csv=p=0',file], opts);
  return Number(stdout.trim());
}

export async function deliverHorizontal(file, send) {
  if ((await stat(file)).size <= ceiling) return send(file);
  const seconds = await duration(file);
  const rate = videoRate(seconds);
  const dir = await mkdtemp(path.join(tmpdir(), 'stl-horizontal-'));
  try {
    const copy = path.join(dir, 'video.mp4');
    await run('ffmpeg', ['-v','error','-nostdin','-xerror','-threads','2','-i',file,
      '-map','0:v:0','-map','0:a:0','-c:v','libx264','-preset','veryfast','-threads','4',
      '-pix_fmt','yuv420p','-crf','19','-maxrate',rate+'k','-bufsize',2*rate+'k',
      '-c:a','aac','-b:a','160k','-movflags','+faststart',copy], opts);
    const bytes = (await stat(copy)).size;
    const length = await duration(copy);
    if (!bytes || bytes > ceiling || !Number.isFinite(length) || Math.abs(length-seconds) > 0.15) {
      throw new Error('La copia de Facebook no pasó la comprobación de tamaño y duración');
    }
    console.log('[HORIZONTAL][FB] Copia verificada', bytes, length);
    return await send(copy);
  } finally {
    await rm(dir, { recursive:true, force:true }).catch(() => {});
  }
}

export function canRetry413(record, pageId) {
  const fb = record.tags?.facebook;
  return !!pageId && fb?.pageId === pageId && record.status === 'PUBLISHED' && !!record.youtubeVideoId &&
    !record.fbSynced && !record.fbPostId && !fb.url && !fb.publishedAt &&
    fb.error === 'Facebook no pudo recibir el video: HTTP 413';
}
