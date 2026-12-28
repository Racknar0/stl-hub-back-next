import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';

const run = promisify(execFile);
const settings = { windowsHide: true, timeout: 180000, maxBuffer: 1024 * 1024 };
const ff = args => run('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-xerror', '-filter_complex_threads', '2', ...args], settings);
const encoding = ['-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-threads', '4',
  '-pix_fmt', 'yuv420p', '-video_track_timescale', '24000', '-frames:v', '240'];
const windows = process.platform === 'win32';
const themes = {
  ozaru_art: { name:'Ozaru_art', tone:'#FFAF51', font:windows?'Arial':'Lato', italic:true, es:'TALLER DE PINTURA', en:'PAINT STUDIO' },
  stlgratis: { name:'stlgratis', tone:'#F6D79A', font:windows?'Georgia':'DejaVu Serif', es:'PIEZAS DE COLECCIÓN', en:'COLLECTOR SERIES' },
  'stl-gratis': { name:'stl-gratis', tone:'#58EBD1', font:windows?'Segoe UI':'DejaVu Sans', es:'IMPRESIÓN EN RESINA', en:'RESIN PRINTING' },
};

async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v','error','-show_streams','-show_format','-of','json',file], settings);
  const { streams, format } = JSON.parse(stdout);
  return { video:streams.find(s => s.codec_type === 'video'), audio:streams.find(s => s.codec_type === 'audio'), format };
}

async function mediaPath(dir, rel, ext) {
  if (typeof rel !== 'string' || path.isAbsolute(rel) || !ext.test(rel)) throw Error('Ruta de medio inválida');
  const root = await fs.realpath(dir);
  const file = await fs.realpath(path.resolve(root, rel));
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !(await fs.stat(file)).isFile()) {
    throw Error('Medio fuera de su carpeta');
  }
  return file;
}

const esc = s => s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const svg = body => Buffer.from('<svg width="1920" height="1080" xmlns="http://www.w3.org/2000/svg" font-family="' + (windows?'Arial':'DejaVu Sans') + '" fill="#fff">' + body + '</svg>');
const two = n => String(n).padStart(2, '0');

// Medir con Pango para admitir títulos largos, acentos y fuentes distintas en Linux y Windows.
async function heading(model, theme) {
  const name = String(model.assetTitle || model.title || ('STL ' + model.assetId))
    .replace(/^#?\d*\s*STL\s*[-–:]\s*/i, '').replace(/[\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const title = name.length > 68 ? name.slice(0,65).replace(/\s+\S*$/, '') + '…' : name;
  const font = theme.font + ' Bold ' + (theme.italic ? 'Italic ' : '') + '90';
  return sharp({ text:{ text:'<span foreground="#ffffff">' + esc(title.toUpperCase() || 'STL') + '</span>', font, width:1120, height:170,
    wrap:'word-char', rgba:true, spacing:4 } }).png().toBuffer({ resolveWithObject:true });
}

async function frame(model, index, count, theme, lang, file) {
  const { tone } = theme;
  const title = await heading(model, theme);
  const track = Array.from({ length:count }, (_,i) => {
    const dx = 1160 / count;
    return '<rect x="' + (76 + i*dx) + '" y="1002" width="' + (dx-6) + '" height="6" fill="' +
      (i <= index ? tone : '#ffffff') + '" opacity="' + (i <= index ? 1 : .25) + '"/>';
  }).join('');
  const art = svg(`
    <defs>
      <linearGradient id="shade" x2="0" y2="1">
        <stop stop-color="#05080e" stop-opacity=".76"/>
        <stop offset=".26" stop-color="#05080e" stop-opacity="0"/>
        <stop offset=".46" stop-color="#05080e" stop-opacity="0"/>
        <stop offset=".87" stop-color="#05080e" stop-opacity=".91"/>
        <stop offset="1" stop-color="#05080e" stop-opacity=".99"/>
      </linearGradient>
    </defs>
    <rect width="1312" height="1080" fill="url(#shade)"/>
    <rect x="1307" width="5" height="1080" fill="${tone}"/>
    <rect x="76" y="64" width="7" height="40" fill="${tone}"/>
    <text x="104" y="96" font-size="32" font-weight="bold">${theme.name}</text>
    <text x="1235" y="96" text-anchor="end" font-size="24" font-weight="bold" letter-spacing="5">${theme[lang]}</text>
    <text x="76" y="${925-title.info.height}" fill="${tone}" font-weight="bold" font-size="34" letter-spacing="3">${two(index+1)} / ${two(count)}</text>
    <text x="1235" y="${925-title.info.height}" text-anchor="end" font-size="26" letter-spacing="2">STL  #${model.assetId || model.id}</text>
    ${track}`);
  await sharp(art).composite([{input:title.data, left:76, top:964-title.info.height}]).png().toFile(file);
}

async function segment({file:source, seconds}, layer, out) {
  // Las dos ventanas conservan el mismo reloj. La vista derecha mantiene íntegra la pieza.
  // Distribuir el movimiento de los clips breves en los 10 s completos. El relleno solo cubre redondeos.
  const speed = Math.max(1,10/seconds).toFixed(8);
  const filter = [
    '[0:v]setpts=(PTS-STARTPTS)*'+speed+',fps=24,tpad=stop_mode=clone:stop_duration=0.5,trim=end_frame=240,split=2[v1][v2]',
    '[v1]scale=1312:1080:force_original_aspect_ratio=increase,crop=1312:1080:(iw-ow)/2:(ih-oh)*(0.42+0.025*t/10),setsar=1[detail]',
    '[v2]scale=608:1080:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=608:1080:(ow-iw)/2:(oh-ih)/2,setsar=1[full]',
    '[detail][full]hstack=inputs=2[spread]',
    '[spread][1:v]overlay=0:0:format=auto,format=yuv420p[out]',
  ].join(';');
  await ff(['-threads','2','-i',source,'-i',layer,'-filter_complex',filter,'-map','[out]',...encoding,out]);
}

async function closing(logo, theme, lang, sources, tmp, out) {
  const layers = [];
  const side = 620;
  for (const [i,source] of [sources[0],sources.at(-1)].entries()) {
    const still = path.join(tmp, 'side' + i + '.png');
    await ff(['-ss',String(Math.min(source.seconds-0.5,9)),'-i',source.file,'-frames:v','1','-vf','scale=620:1080:force_original_aspect_ratio=increase,crop=620:1080',still]);
    layers.push({ input:still, left:i ? 1920-side : 0, top:0 });
  }
  const { tone } = theme;
  layers.push({ input:svg(`
    <defs><linearGradient id="curtain">
      <stop stop-color="#060b13" stop-opacity=".27"/>
      <stop offset=".315" stop-color="#060b13"/>
      <stop offset=".685" stop-color="#060b13"/>
      <stop offset="1" stop-color="#060b13" stop-opacity=".27"/>
    </linearGradient></defs>
    <rect width="1920" height="1080" fill="url(#curtain)"/>
    <g text-anchor="middle" font-weight="bold">
      ${logo ? '' : '<text x="960" y="408" font-size="155" font-style="italic">STL<tspan fill="#26c9fa">FREE</tspan></text>'}
      <text x="960" y="655" font-size="104" fill="${tone}">${lang==='es' ? '+1.000.000 DE STLS' : '1,000,000+ STLS'}</text>
      <path d="M 835 724 H 1085" stroke="${tone}" stroke-width="5"/>
      <text x="960" y="850" font-size="62" letter-spacing="8">STLGRATIS.COM</text>
    </g>`) });
  if (logo) {
    const mark = await sharp(logo).resize(830,330,{fit:'inside'}).png().toBuffer({resolveWithObject:true});
    layers.push({ input:mark.data, left:Math.round(960-mark.info.width/2), top:Math.round(340-mark.info.height/2) });
  }
  const image = path.join(tmp,'end.png');
  await sharp({create:{width:1920,height:1080,channels:3,background:'#060b13'}}).composite(layers).png().toFile(image);
  await ff(['-loop','1','-framerate','24','-i',image,'-vf','fade=in:d=0.35,fade=out:st=9.3:d=0.7',...encoding,out]);
}

export function showcasePlaylist(catalog, seed, channel, seconds) {
  const tracks = catalog.filter(t => t.aprobada !== false && Number(t.duracion_s) > 3);
  if (new Set(tracks.map(t => t.archivo)).size !== tracks.length) throw Error('Pista repetida en el catálogo');
  const openings = tracks.filter(t=>t.canal===channel);
  const opening = openings[seed % openings.length];
  const rank = t => createHash('sha256').update(String(seed)+'|'+channel+'|'+t.archivo).digest('hex');
  tracks.sort((a,b) => rank(a).localeCompare(rank(b)));
  const first = tracks.indexOf(opening);
  if (first > 0) tracks.unshift(...tracks.splice(first,1));
  const picked = [];
  let available = 0;
  for (const t of tracks) {
    available += Number(t.duracion_s) - (picked.length ? 1.2 : 0);
    picked.push(t);
    if (available >= seconds + 1) return picked;
  }
  throw Error('Música aprobada insuficiente para la duración prevista');
}

async function soundtrack(list, tracks, seconds, out) {
  const args = ['-f','concat','-safe','1','-i',list];
  const graph = [];
  for (const [i,track] of tracks.entries()) {
    args.push('-i',track);
    graph.push(`[${i+1}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}]`);
    if (i) graph.push(`[${i===1?'a0':'mix'+(i-1)}][a${i}]acrossfade=d=1.2:c1=qsin:c2=qsin[mix${i}]`);
  }
  const end = tracks.length === 1 ? 'a0' : 'mix' + (tracks.length-1);
  graph.push(`[${end}]atrim=duration=${seconds},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,afade=in:d=0.25,afade=out:st=${seconds-2}:d=2[music]`);
  await ff([...args,'-filter_complex',graph.join(';'),'-map','0:v','-map','[music]','-c:v','copy',
    '-c:a','aac','-b:a','192k','-ar','48000','-ac','2','-movflags','+faststart',out]);
}

export async function renderShowcase(models, {channel, language='es', logoPath, seed, preview=false}={}) {
  const theme = themes[String(channel).toLowerCase()];
  if (!theme?.tone || !['en','es'].includes(language)) throw Error('Canal o idioma inválido');
  if (!Array.isArray(models) || models.length < (preview === true ? 3 : 18) || models.length > 24) {
    throw Error('Se requieren entre 18 y 24 figuras');
  }
  const ids = models.map(m => m.assetId || m.id);
  if (!ids.every(id => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== models.length ||
      new Set(models.map(m => m.videoPath)).size !== models.length) throw Error('Figuras duplicadas o inválidas');
  const durationSec = (models.length + 1) * 10;
  const uploads = path.resolve('uploads');
  const musicDir = path.resolve('private-media/horizontal/music');
  const sources = [];
  for (const m of models) {
    const file = await mediaPath(uploads,m.videoPath,/\.mp4$/i);
    const { video } = await probe(file);
    if (!video || !(Number(video.duration) >= 5)) throw Error('Vídeo sin 5 segundos completos para #' + m.id);
    sources.push({file,seconds:Number(video.duration)});
  }
  const catalog = JSON.parse((await fs.readFile('assets/horizontal/music/catalogo.json','utf8')).replace(/^\uFEFF/,''));
  const available = [];
  for (const t of catalog.filter(t => t.aprobada !== false)) {
    try {
      const file = await mediaPath(musicDir,t.archivo,/\.mp3$/i);
      available.push({...t, file});
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const music = showcasePlaylist(available,seed,theme.name,durationSec);
  const tracks = [];
  for (const t of music) {
    const file = t.file;
    const hash = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if (hash !== t.sha256.toLowerCase()) throw Error('Pista modificada respecto al catálogo aprobado');
    tracks.push(file);
  }
  const relPath = 'horizontal/completed/compilation_' + randomUUID() + '.mp4';
  const dest = path.join(uploads,relPath);
  await fs.mkdir(path.dirname(dest),{recursive:true});
  const tmp = await fs.mkdtemp(path.join(uploads,'horizontal','render-'));
  try {
    const clips = [];
    for (const [i,m] of models.entries()) {
      const layer = path.join(tmp,'frame.png');
      const name = 'clip' + i + '.mp4';
      await frame(m,i,models.length,theme,language,layer);
      await segment(sources[i],layer,path.join(tmp,name));
      clips.push(name);
    }
    await closing(logoPath,theme,language,sources,tmp,path.join(tmp,'end.mp4'));
    const list = path.join(tmp,'concat.txt');
    await fs.writeFile(list,[...clips,'end.mp4'].map(name => 'file '+name).join('\n')+'\n');
    const result = path.join(tmp,'output.mp4');
    await soundtrack(list,tracks,durationSec,result);
    const { video, audio, format } = await probe(result);
    if (video?.width !== 1920 || video.height !== 1080 || video.codec_name !== 'h264' ||
      Number(video.nb_frames) !== durationSec*24 || video.avg_frame_rate !== '24/1' ||
      audio?.codec_name !== 'aac' || Number(audio.sample_rate) !== 48000 || audio.channels !== 2 ||
      !(Math.abs(Number(audio.duration)-durationSec) < .05 && Math.abs(Number(format.duration)-durationSec) < .05)) {
      throw Error('La recopilación no pasó el control de imagen, audio o duración');
    }
    await fs.rename(result,dest);
    return { relPath, sizeB:Number(format.size), durationSec, music:music.map(t => t.archivo) };
  } finally {
    await fs.rm(tmp,{recursive:true,force:true});
  }
}
