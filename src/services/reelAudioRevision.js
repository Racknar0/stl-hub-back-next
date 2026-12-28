import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertDestination, hasRealResults, invalid, ORIGINAL_PREFIX } from '../utils/reelOriginals.js';

const run = promisify(execFile);
const guard = (ok, message) => { if (!ok) throw invalid(message,409); };
const sha = async file => createHash('sha256').update(await fs.readFile(file)).digest('hex');

export function checkRevision(rows, { assetId, from, to, ids }) {
  guard(/^[a-f0-9]{64}$/.test(from) && /^[a-f0-9]{64}$/.test(to) && from !== to, 'Huellas inválidas');
  guard(rows.length > 0 && rows.length === ids.length && new Set(ids).size === ids.length, 'Destinos distintos');
  for (const r of rows) {
    guard(r.videoPath === rows[0].videoPath && r.videoPath.startsWith(ORIGINAL_PREFIX+from+'-') &&
      path.posix.dirname(r.videoPath) === 'reels' && !r.videoPath.includes('\\') &&
      r.assetId === assetId && ids.includes(r.id), 'Original distinto');
    guard(!r.publishing && r.status === 'PENDING' && r.approved && !hasRealResults(r) &&
      +r.scheduledAt > Date.now()+300000, 'Se requiere un original aprobado con margen de cinco minutos');
    assertDestination(r);
  }
}

async function inspect(file) {
  const {stdout} = await run('ffprobe',['-v','error','-show_streams','-of','json',file]);
  const {streams} = JSON.parse(stdout);
  const v = streams.find(s=>s.codec_type==='video');
  const a = streams.find(s=>s.codec_type==='audio');
  guard(streams.length===2 && v?.codec_name==='h264' && a?.codec_name==='aac' &&
    Math.abs(+v.duration-Number(a.duration))<0.1, 'Pistas incompatibles');
  const check = await run('ffmpeg',['-v','error','-xerror','-i',file,'-map','0:v','-c:v','copy','-f','hash','-hash','sha256','-','-map','0:a','-f','null','-']);
  return [v.nb_frames,v.duration,v.avg_frame_rate,v.width,v.height,check.stdout.trim()].join('/');
}

// Operación de mantenimiento explícita. La copia anterior queda recuperable en privado.
export async function reviseOriginalAudio(db, plan, apply = false) {
  const {from,to} = plan;
  const rows = await db.reelPost.findMany({where:{videoPath:{startsWith:ORIGINAL_PREFIX+from+'-'}}});
  checkRevision(rows,plan);
  const previous = rows[0].videoPath;
  const videoPath = previous.replace(from,to);
  const old = path.resolve('uploads',previous);
  const target = path.resolve('uploads',videoPath);
  const media = path.resolve('private-media','audio-'+to+'.mp4');
  guard((await fs.lstat(media)).isFile() && await sha(old)===from && await sha(media)===to, 'Huella no verificada');
  guard(await inspect(old)===await inspect(media), 'Imagen o tiempo distinto');
  const fileSizeB = (await fs.stat(media)).size;
  const details = {videoPath,fileSizeB,ids:plan.ids,apply};
  if (!apply) return details;
  await fs.link(media,target);
  // Si hay error ambiguo de base de datos conservar los dos archivos para poder verificar.
  await db.$transaction(async tx => {
    const current = await tx.reelPost.findMany({where:{videoPath:previous}});
    checkRevision(current,plan);
    guard(!await tx.reelPost.count({where:{videoPath:{startsWith:ORIGINAL_PREFIX+to+'-'}}}), 'MP4 ya registrado');
    for (const {id,updatedAt} of rows) {
      await tx.reelPost.update({where:{id,updatedAt,videoPath:previous,publishing:false,approved:true},
        data:{videoPath,fileSizeB}});
    }
  },{isolationLevel:'Serializable'});
  await fs.unlink(media);
  if (!await db.reelPost.count({where:{videoPath:previous}})) {
    await fs.rename(old,path.resolve('private-media','original-'+from+'.mp4'));
  }
  return details;
}
