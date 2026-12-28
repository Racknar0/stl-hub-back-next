import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { sceneFor } from './horizontalScenes.js';

const run = promisify(execFile);
const width = 1280;
const height = 720;
const svg = (w, h, content) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${content}</svg>`);

// Cada identidad tiene sus propias luces, fondos y titulares bilingües.
const styles = {
  ozaru_art: {
    theme: 'atelier',
    colors: [
      ['vermillon', '#210a0d', '#d43b19', '#ffbd32'], ['cobalt', '#061129', '#276abc', '#ffe68c'],
      ['copper', '#22100c', '#d8682c', '#ffe7b3'], ['plum', '#240d1e', '#d33266', '#ffc975']
    ],
    es: ['¿CUÁL PINTAS?', 'A TODO COLOR', 'PURO COLOR', 'PINCEL Y RESINA', 'COLOR EN 3D'],
    en: ['PAINT ONE', 'FULL COLOR', 'PURE COLOR', 'RESIN & PAINT', 'COLOR IN 3D']
  },
  stlgratis: {
    theme: 'gallery',
    colors: [
      ['sapphire', '#050e23', '#324caa', '#ffd778'], ['emerald', '#021815', '#128272', '#ffdda7'],
      ['amethyst', '#130c22', '#783dbe', '#ffe390'], ['ruby', '#240810', '#a62243', '#ffd49c']
    ],
    es: ['ELIGE UNA', '¿CUÁL GANA?', 'A TU VITRINA', 'DE COLECCIÓN', 'TU FAVORITA'],
    en: ['PICK ONE', 'WHICH WINS?', 'YOUR SHELF', 'COLLECT THEM', 'YOUR FAVORITE']
  },
  'stl-gratis': {
    theme: 'studio',
    colors: [
      ['graphite', '#091625', '#266777', '#ffda32'], ['slate', '#111426', '#435592', '#a0edff'],
      ['petrol', '#001b20', '#06869a', '#edff6d'], ['titanium', '#161829', '#48547a', '#ff994b']
    ],
    es: ['¿CUÁL IMPRIMES?', 'EN RESINA', 'TU PRÓXIMO STL', 'RESINA EN 3D', 'RETO EN 3D'],
    en: ['PRINT FIRST?', 'IN RESIN', 'YOUR NEXT STL', 'RESIN PRINTS', '3D CHALLENGE']
  }
};

const backgrounds = ['sunrise', 'rays', 'rings', 'arc', 'grid', 'eclipse', 'strata', 'flare', 'shards', 'horizon'];
// [x, y, ancho, alto] del protagonista, secundarios y área de texto. El reloj de YouTube ocupa la esquina inferior derecha.
const layouts = {
  summit: [[416, 128, 448, 592], [0, 174, 412, 546], [868, 174, 412, 546], [174, 19, 932, 99]],
  east: [[786, 0, 494, 720], [0, 180, 389, 540], [393, 156, 389, 564], [36, 28, 708, 110]],
  west: [[0, 0, 494, 720], [498, 154, 389, 566], [891, 184, 389, 536], [535, 28, 704, 110]],
  podium: [[403, 0, 474, 558], [0, 0, 399, 510], [881, 0, 399, 510], [149, 568, 982, 108]],
  ascending: [[794, 0, 486, 720], [0, 0, 384, 488], [388, 0, 402, 532], [31, 555, 720, 116]],
  descending: [[0, 0, 494, 720], [498, 0, 403, 546], [905, 0, 375, 496], [520, 558, 644, 95]]
};

const faces = {
  engraved: ['Georgia,DejaVu Serif Bold', 1900, 0],
  brush: ['Arial Black,Lato Heavy Italic', -3500, -2],
  condensed: ['Impact,DejaVu Sans Bold', 1800, 0],
  industrial: ['Arial,Lato Black', -3200, 0],
  stencil: ['Consolas,DejaVu Sans Mono Bold Italic', -2600, -1]
};

function design(channel, seed) {
  const name = String(channel).toLowerCase();
  const style = Object.hasOwn(styles, name) && styles[name];
  if (!style || !Number.isSafeInteger(seed) || seed < 0) throw new Error('Canal o semilla de miniatura inválidos');
  // Cada vuelta desplaza el ciclo siguiente. Se recorren 10 × 6 × 5 × 4 combinaciones sin repetir consecutivos.
  const n = seed % 1200;
  const offset = { gallery: 0, atelier: 1, studio: 2 }[style.theme];
  const bg = n % 10;
  const layout = Object.keys(layouts)[(n + Math.floor(n / 10) + offset) % 6];
  const typography = Object.keys(faces)[(n + Math.floor(n / 60) + offset) % 5];
  const [palette, base, light, ink] = style.colors[(n + Math.floor(n / 300)) % 4];
  return { style, bg, base, light, ink, key: { background: style.theme + '-' + backgrounds[bg], layout, typography, palette } };
}

export function thumbnailDesign(channel, seed) {
  return design(channel, seed).key;
}

function backdrop({ style, bg, base, light, ink }) {
  const cx = 240 + (bg * 239) % 820;
  const cy = bg % 2 ? 598 : 108;
  const shapes = [
    '<path d="M-50 440 Q420 -260 1330 130 L1330 240 Q420 -140 -50 440"/>',
    '<path d="M-90 0 L110 0 640 580 Z M200 0 L255 0 640 580 Z M1050 0 L1240 0 640 580 Z"/>',
    '<circle cx="640" cy="370" r="330" fill="none" stroke-width="34"/><circle cx="640" cy="370" r="370" fill="none"/>',
    '<path d="M0 0 Q300 90 1280 320 V460 Q240 140 0 0"/>',
    '<path d="M0 0 H1280 V720 H0Z" fill="url(#tiles)"/>',
    '<ellipse cx="640" cy="345" rx="610" ry="297" fill="none" stroke-width="44"/>',
    '<path d="M0 76 L1280 0 M0 95 L1280 19 M0 680 L1280 603 M0 660 L1280 583" stroke-width="11"/>',
    '<path d="M0 720 L432 0 H556 L0 720 M1280 0 L990 720 H845 L1280 0"/>',
    '<path d="M0 0 H240 L0 420 Z M1280 720 H860 L1280 210 Z"/>',
    '<path d="M0 94 H1280 M0 590 H1280" stroke-width="32"/>'
  ];
  const motif = style.theme === 'atelier'
    ? Array.from({ length: 65 }, (_, i) => `<circle cx="${(i * 137 + bg * 63) % width}" cy="${(i * 523 + 52) % height}" r="${1 + i % 5}"/>`).join('')
    : style.theme === 'gallery' ? '<path d="M0 0 H260 L490 720 H300 Z M1280 0 H1020 L790 720 H980 Z"/>'
      : '<rect width="1280" height="720" fill="url(#tiles)"/>';
  return svg(width, height, `<defs>
    <radialGradient id="glow" gradientUnits="userSpaceOnUse" cx="${cx}" cy="${cy}" r="740">
      <stop stop-color="${light}"/><stop offset="1" stop-color="${base}"/>
    </radialGradient>
    <pattern id="tiles" width="36" height="36" patternUnits="userSpaceOnUse"><path d="M0 0 H36 M0 0 V36" stroke="${ink}" fill="none"/></pattern>
  </defs><rect width="100%" height="100%" fill="url(#glow)"/>
  <g fill="${ink}" stroke="${ink}" opacity=".12">${shapes[bg]}</g>
  <g opacity="${style.theme === 'atelier' ? '.34' : '.15'}" fill="${ink}">${motif}</g>`);
}

async function frame(videoPath, w, h, seconds) {
  if (typeof videoPath !== 'string' || !videoPath || path.isAbsolute(videoPath)) throw new Error('Ruta de vídeo inválida');
  const root = await fs.realpath('uploads');
  const file = await fs.realpath(path.resolve(root, videoPath));
  const relative = path.relative(root, file);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !/\.(mp4|mov|webm|mkv)$/i.test(file)) {
    throw new Error('Vídeo fuera de uploads o formato no admitido');
  }
  const { stdout } = await run('ffmpeg', [
    '-nostdin', '-loglevel', 'error', '-threads', '1', '-protocol_whitelist', 'file,pipe',
    '-ss', String(Math.min(7.75, (Number(seconds) || 6) * .8)), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
    '-vcodec', 'png', '-f', 'image2pipe', 'pipe:1'
  ], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 30000, windowsHide: true });
  if (!stdout.length) throw new Error('No hay un fotograma disponible para la miniatura');
  return stdout;
}

async function portrait(model, [left, top, w, h], theme, primary) {
  const photo = await frame(model.videoPath, w - 32, h, model.durationSec);
  const { width: pw, height: ph } = await sharp(photo).metadata();
  const pad = Math.floor((w - pw) / 2);
  const y = Math.floor((h - ph) / 2);
  // La diagonal y el filete quedan en el margen extendido. Nunca se recorta la foto para llenar el panel.
  const angle = Math.min(pad - 2, theme.style.theme === 'atelier' ? 47 : theme.style.theme === 'gallery' ? 12 : 28);
  const points = top ? `0,0 ${w-angle},0 ${w},${h} ${angle},${h}` : `${angle},0 ${w},0 ${w-angle},${h} 0,${h}`;
  const mask = svg(w, h, `<polygon points="${points}" fill="white"/>`);
  const trim = svg(w, h, `<polygon points="${points}" fill="none" stroke="${theme.ink}" stroke-width="${primary ? 7 : 3}" opacity="${primary ? .85 : .48}"/>`);
  const input = await sharp(photo).resize(w, h, { fit:'cover' }).blur(18).modulate({ brightness: .65 })
    .composite([{ input:photo, left:pad, top:y }, { input:trim }, { input:mask, blend:'dest-in' }])
    .png().toBuffer();
  return { input, left, top };
}

async function heading({ style, key, ink, base }, language, seed, [x, y, w, h], custom) {
  const [font, spacing, angle] = faces[key.typography];
  const phrase = custom || style[language][(seed + Math.floor(seed / 5)) % 5];
  const text = `<span letter_spacing="${spacing}">${phrase.replaceAll('&','&amp;')}</span>`;
  const glyphs = await sharp({ text: { text, font:font + ' 155', rgba:true } })
    .resize(w, h, { fit:'fill' }).png().toBuffer();
  const gold = style.theme === 'gallery';
  const fill = svg(w, h, `<defs><linearGradient id="metal" x1="0" x2="0" y1="0" y2="1">
    <stop stop-color="#fffde5"/><stop offset=".4" stop-color="${gold ? ink : '#fff'}"/>
    <stop offset=".52" stop-color="${ink}"/><stop offset="1" stop-color="${gold ? '#de9533' : ink}"/>
  </linearGradient></defs><rect width="100%" height="100%" fill="url(#metal)"/>`);
  const face = await sharp(fill).composite([{ input:glyphs, blend:'dest-in' }]).png().toBuffer();
  const shadow = await sharp(glyphs).extractChannel('alpha').toBuffer();
  const dark = await sharp({ create:{ width:w, height:h, channels:3, background:base } }).joinChannel(shadow).png().toBuffer();
  const title = await sharp({ create:{ width:w+12, height:h+14, channels:4, background:'#0000' } })
    .composite([{ input:dark, left:8, top:12 }, { input:dark, left:5, top:8 }, { input:face, left:5, top:3 }])
    .png().toBuffer();
  const { data, info } = await sharp(title).rotate(angle, { background:'#0000' })
    .resize(w, h + 12, { fit:'fill' }).png().toBuffer({ resolveWithObject:true });
  return { input:data, left:x + Math.floor((w - info.width) / 2), top:y + Math.floor((h - info.height) / 2) };
}

async function composeHybrid(theme, scene, models, count, language, seed, logoPath) {
  const {ink,base,style,key} = theme;
  const layout = Object.keys(layouts).indexOf(key.layout);
  const flipped = layout % 2 === 1;
  const variant = Math.floor(layout / 2);
  const x = flipped ? 793 : 50;
  const y = [0,-26,24][variant];
  const photo = sharp(scene.data);
  if (flipped) photo.flop();
  const plate = await photo.resize(width,height).modulate({ saturation:1.12 }).png().toBuffer();
  const shade = svg(width,height,`<defs>
    <linearGradient id="shade" x1="${flipped?1:0}" x2="${flipped?0:1}" y1="0" y2="0">
      <stop stop-color="${base}" stop-opacity=".43"/><stop offset=".31" stop-color="#060713" stop-opacity=".70"/>
      <stop offset=".68" stop-color="#05040b" stop-opacity=".12"/>
    </linearGradient></defs><rect width="1280" height="720" fill="url(#shade)"/>`);
  const layers = [{input:shade}];
  // Los márgenes, y no las figuras, absorben la inclinación del marco.
  const boxes = [
    [[488,32,404,656],[917,31,313,321],[917,368,313,321]],
    [[856,24,405,672],[509,31,313,321],[509,368,313,321]],
    [[692,40,366,600],[477,115,204,298],[1069,296,204,298]]
  ][variant];
  for (const i of [1,2,0]) {
    const [bx,by,w,h] = boxes[i];
    const left = flipped ? width - bx - w : bx;
    const panel = await portrait(models[i],[left,by,w,h],theme,i===0);
    layers.push(panel);
  }
  const phrase = style[language][(seed + Math.floor(seed / 5)) % 5];
  const words = phrase.split(' ');
  const middle = words.length === 2 ? 1 : words[0].length >= words.at(-1).length ? 1 : 2;
  const lines = [words.slice(0,middle).join(' '), words.slice(middle).join(' ')];
  for (const [i,line] of lines.entries()) {
    const w = Math.min(414, line.length * (i ? 102 : 82));
    const h = Math.min(i ? 130 : 95, Math.floor(w / line.length * 1.8));
    layers.push(await heading(i ? theme : {...theme,ink:'#ffffff'},language,seed,
      [x + Math.floor((414-w)/2),y + (i ? 341 : 314-h),w,h],line));
  }
  const label = count + (language === 'es' ? ' MODELOS STL' : ' STL MODELS');
  const labelText = await sharp({text:{text:'<span foreground="'+ink+'" letter_spacing="3000">'+label+'</span>',
    font:'Arial,DejaVu Sans Bold 46',rgba:true}}).resize(318,33,{fit:'fill'}).png().toBuffer();
  layers.push({input:svg(414,70,`<path stroke="${ink}" stroke-width="3" d="M0 0H414 M0 68H414"/>`),left:x,top:511+y},
    {input:labelText,left:x+48,top:529+y});
  if (logoPath) {
    const logo = await sharp(logoPath).trim().resize(225,102,{fit:'inside'}).png().toBuffer({resolveWithObject:true});
    layers.push({input:logo.data,left:x+Math.floor((414-logo.info.width)/2),top:82+y});
  }
  return sharp(plate).composite(layers).jpeg({quality:93,chromaSubsampling:'4:4:4'}).toBuffer();
}

export async function renderThumbnail(models, { channel, language, seed, outputPath, logoPath, hybrid=false, prepare=false, getScene=sceneFor }) {
  const theme = design(channel, seed);
  if (!['es', 'en'].includes(language)) throw new Error('Idioma de miniatura inválido');
  if (!path.isAbsolute(outputPath) || !/\.jpe?g$/i.test(outputPath)) throw new Error('Se requiere una ruta absoluta JPG');
  const selection = [];
  for (const model of models) {
    if (!selection.some(m => m.videoPath === model.videoPath || (m.assetId && m.assetId === model.assetId))) selection.push(model);
    if (selection.length === 3) break;
  }
  if (selection.length < 3) throw new Error('La miniatura requiere tres modelos distintos');
  let reason;
  if (hybrid) {
    try {
      const scene = await getScene(theme.style.theme, {prepare});
      const jpg = await composeHybrid(theme,scene,selection,models.length,language,seed,logoPath);
      if (jpg.length >= 2000000) throw new Error('JPG demasiado grande');
      await fs.writeFile(outputPath,jpg);
      return {...theme.key,mode:'hybrid',background:theme.style.theme+'-v1',cached:scene.cached,costMicroUsd:scene.cost};
    } catch (e) {
      reason = e.sceneCode || (e.publicError ? e.message : 'COMPOSITION');
    }
  }
  const boxes = layouts[theme.key.layout];
  const layers = [];
  for (const [i, model] of selection.entries()) layers.push(await portrait(model, boxes[i], theme, i === 0));
  layers.push(await heading(theme, language, seed, boxes[3]));
  const jpeg = await sharp(backdrop(theme)).composite(layers).jpeg({ quality:93, chromaSubsampling:'4:4:4' }).toBuffer();
  if (jpeg.length >= 2000000) throw new Error('La miniatura supera el límite de 2 MB');
  await fs.writeFile(outputPath, jpeg);
  return hybrid ? {...theme.key,mode:'local',reason} : theme.key;
}
