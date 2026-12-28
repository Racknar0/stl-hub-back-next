import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { invalid, ORIGINAL_PREFIX } from '../utils/reelOriginals.js';

const catalog = JSON.parse(fs.readFileSync(new URL('../../assets/horizontal/music/catalogo.json',import.meta.url),'utf8'));
const privateDir = path.resolve('private-media/horizontal/music');
const cutDir = path.resolve('uploads/horizontal/clean');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const musicFile = t => path.join(privateDir,t.archivo);
export function resolveCut(post) {
  return 'horizontal/clean/' + post.assetId + '-' + hash(post.videoPath).slice(0,24) + '.mp4';
}
export function mediaExists(rel) {
  const root = path.resolve('uploads') + path.sep;
  const abs = path.resolve(root, rel);
  return abs.startsWith(root) && fs.statSync(abs,{throwIfNoEntry:false})?.isFile();
}
export function libraryStats() {
  return {
    tracks: catalog.filter(t => t.aprobada && fs.existsSync(musicFile(t))).length,
    uploadedCuts: fs.existsSync(cutDir) ? fs.readdirSync(cutDir).filter(s=>/^\d+-[a-f0-9]{24}\.mp4$/.test(s)).length : 0,
  };
}

export async function validateMedia(db, file, kind) {
  const digest = hash(await fs.promises.readFile(file.path));
  if (kind === 'music') {
    const track = catalog.find(t => t.aprobada && t.sha256.toLowerCase() === digest);
    if (!track) throw invalid('El MP3 no pertenece al catálogo aprobado');
    return musicFile(track);
  }
  const assetId = Number(/^(\d+)(?:-10s)?\.mp4$/i.exec(file.originalname)?.[1]);
  if (!Number.isSafeInteger(assetId) || assetId<=0 || assetId>2147483647) throw invalid('Se espera ID-10s.mp4');
  const posts = await db.reelPost.findMany({where:{assetId,videoPath:{startsWith:ORIGINAL_PREFIX}},select:{videoPath:true},distinct:['videoPath']});
  if (posts.length!==1) throw invalid('Se necesita un único original para el modelo ' + assetId,409);
  const dest = path.resolve('uploads',resolveCut({assetId, videoPath:posts[0].videoPath}));
  if (fs.existsSync(dest) && hash(await fs.promises.readFile(dest))!==digest) throw invalid('Ya hay otro corte del modelo '+assetId,409);
  const exec = promisify(execFile);
  const options = {windowsHide:true,timeout:30000,maxBuffer:128*1024};
  const input = ['-v','error','-protocol_whitelist','file','-f','mov','-i',file.path];
  try {
    const probe = await exec('ffprobe',[...input,'-show_streams','-of','json'],options);
    const streams = JSON.parse(probe.stdout).streams;
    const [v] = streams.filter(s=>s.codec_type==='video');
    if (streams.filter(s=>s.codec_type==='video').length!==1 || streams.some(s=>!['audio','video'].includes(s.codec_type)) ||
      v?.codec_name!=='h264' || v.width!==1080 || v.height!==1920 || !(Math.abs(Number(v.duration)-10)<0.05) ||
      v.avg_frame_rate!=='24/1' || Number(v.nb_frames)!==240) throw Error();
    await exec('ffmpeg',['-nostdin','-xerror','-threads','2',...input,'-map','0:v:0','-f','null','-'],options);
  } catch { throw invalid('Corte inválido. Se requiere MP4 H.264 de 1080×1920, 24 fps, 10 s'); }
  return dest;
}

export async function importMedia(db, files, kind) {
  if (!files.length) throw invalid('Selecciona al menos un archivo');
  const plans = new Map();
  for (const file of files) {
    const dest = await validateMedia(db,file,kind);
    if (plans.has(dest)) throw invalid('Archivo repetido en la carga');
    plans.set(dest,file);
  }
  for (const [dest,file] of plans) {
    await fs.promises.mkdir(path.dirname(dest),{recursive:true});
    const tmp = dest+'.'+randomUUID()+'.tmp';
    try {
      await fs.promises.copyFile(file.path,tmp,fs.constants.COPYFILE_EXCL);
      try { await fs.promises.link(tmp,dest); }
      catch(e) {
        if (e.code!=='EEXIST' || hash(await fs.promises.readFile(tmp))!==hash(await fs.promises.readFile(dest))) throw e;
      }
    } finally { await fs.promises.rm(tmp,{force:true}); }
  }
  return {count:plans.size,...libraryStats()};
}
