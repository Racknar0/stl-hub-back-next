import fs from 'node:fs/promises'
import path from 'node:path'
import { isAppleDouble } from './batchSourceFolder.js'

const models = new Set(('stl obj 3mf amf ply glb gltf fbx dae 3ds 3dm blend blend1 ztl zpr zbp ' +
  'step stp stpz igs iges scad csg fcstd f3d f3z sldprt sldasm x_t x_b ipt iam sat x3d wrl ' +
  'dxf dwg skp max c4d ma mb usdz usd usda usdc lwo lws mesh goz b9l b9j ' +
  'lys lyt chitubox chitu ctb ctbv4 cbddlp goo photon photons pwmo pwma pwmx pm3 pws ' +
  'sl1 sl1s slice cxdlp klipper gcode bgcode gco gx g x3g cura prusa').split(' '))
const projects = new Set('3mf lys lyt fcstd f3d f3z usdz amf stpz chitubox sl1 sl1s cura prusa'.split(' '))
const active = /\.(?:exe|dll|msi|msp|com|scr|cpl|bat|cmd|ps[1m]|psm1|psd1|vbs?|vbe|ws[fh]|jse?|mjs|cjs|hta|sct|reg|lnk|url|website|webloc|desktop|sh|bash|zsh|fish|command|appimage|apk|jar|class|dmg|pkg|py[cozw]?|rb|pl|php\d*|lua|pif|gadget|run|so|dylib|html?|xhtml|chm|cmdline|docm|xlsm|xll|vxd|sys|iso|msix|action|workflow)$/i
const media = /\.(?:jpe?g|png|webp|gif|bmp|tiff?)$/i
const textures = /(?:^|[/_. -])(?:textures?|maps?|materials?|uvs?|albedo|diffuse|roughness|specular|normals?|metallic|displacement|basecolor|base_color|bump|ao|opacity|emission|decal|heightmap)(?:[/_. -]|$)/i
const promo = /(?:telegram|t\.me\/|discord\.gg\/|telegram\.me\/|join (our|my) (group|channel)|canal de descargas|suscr[ií]bete)/i
const docs = /licen[sc]|copyright|credit|author|attribution|terms|read[-_ ]?me|instructions?|manual|guide|leeme|gu[ií]a|instrucciones|montaje|assembly|permis|rights reserved|personal use|do not distribute|not allowed|redistribu|print settings|supports?|layer height/i

async function firstBytes(file, size) {
  const fd = await fs.open(file, 'r')
  try {
    const head = Buffer.alloc(Math.min(size, 65536))
    await fd.read(head, 0, head.length, 0)
    return head
  } finally { await fd.close() }
}

function archiveSignature(bytes) {
  const magic = bytes.subarray(0, 6).toString('hex')
  if (/^504b(?:0304|0506|0708)/.test(magic)) return 'zip'
  if (magic === '377abcaf271c') return '7z'
  if (magic === '526172211a07') return 'rar'
  if (magic.startsWith('1f8b08')) return 'gz'
  if (magic === 'fd377a585a00') return 'xz'
  if (magic.startsWith('425a68')) return 'bz2'
  if (bytes.toString('ascii', 257, 262) === 'ustar') return 'tar'
  return ''
}

// El tamaño estructural permite reconocer un STL binario incluso con un nombre
// incorrecto o una cabecera arbitraria. Los proyectos ZIP nativos son indivisibles.
export async function identifyFile(entry) {
  const { file, relative, size } = entry
  const name = path.basename(relative)
  const ext = path.extname(name).slice(1).toLowerCase()
  if (isAppleDouble(file) || /^(?:thumbs\.db|desktop\.ini|\.DS_Store)$/i.test(name)) return 'omit'
  const head = await firstBytes(file, size)
  const text = head.toString('utf8').replace(/^\uFEFF/, '').trimStart()
  const magic = archiveSignature(head)
  const binaryMesh = size > 84 && head.readUInt32LE(80) * 50 + 84 === size
  const asciiMesh = /^solid\b/i.test(text) && /\bfacet\s+normal\b/i.test(text)
  if (binaryMesh || asciiMesh) {
    if (ext !== 'stl' && (active.test(name) || !models.has(ext))) entry.rename = relative + '.stl'
    return 'model'
  }
  if (magic === 'zip' && projects.has(ext)) return 'project'
  if (magic && (['zip', 'rar', '7z'].includes(magic) || !models.has(ext)) &&
      !/\.(?:zip|rar|7z|zipx|tar|gz|tgz|xz|bz2|txz|001)$/i.test(name)) {
    entry.rename = relative.replace(/\.[^./]+$/, '') + '.' + magic
    return 'archive'
  }
  const executable = /^(?:4d5a|7f454c46|feedface|feedfacf|cffaedfe|cefaedfe)/.test(head.subarray(0, 4).toString('hex')) ||
    /^(?:#!\s*\/|@?echo\s+off\b|<script\b|<!doctype\s+html|<html\b|\[InternetShortcut\])/i.test(text)
  if (executable) {
    if (models.has(ext)) throw Error('El contenido no corresponde al formato del modelo')
    return 'omit'
  }
  if (active.test(name)) return 'omit'
  if (models.has(ext)) {
    if (!size) throw Error('Pieza de modelo vacía')
    if (magic && magic !== 'gz') throw Error('Modelo comprimido con formato inesperado')
    return 'model'
  }
  if (magic || /\.(?:rar|zip|zipx|7z|tar|gz|tgz|xz|txz|bz2|zst)$/i.test(name)) return 'archive'
  if (/(?:^|\/)[^/]+\.app\//i.test(relative)) return 'omit'
  if (media.test(name)) return textures.test(relative) ? 'texture' : 'image'
  if (/^(?:txt|md|nfo|rtf)$/.test(ext) && size <= 65536 && !docs.test(text) &&
      !/licen[sc]|credit|author|copyright|attribution|terms/i.test(name) &&
      (promo.test(name + ' ' + text) || /^(?:https?:\/\/\S+\s*)+$/i.test(text))) return 'omit'
  return 'support'
}

// Conservar las imágenes que puedan ser parte del modelo. No tratar un mapa
// UV como portada. Las referencias explícitas prevalecen sobre el nombre.
export async function classifyImages(files) {
  const refs = new Set()
  const images = files.filter(f => f.kind === 'image')
  if (!images.length) return
  let implicit = false
  let remaining = 16 * 1024 ** 2
  for (const entry of files) {
    if (/\.(?:fbx|blend\d*|max|c4d|ma|mb|3ds)$/i.test(entry.relative)) implicit = true
    if (!/\.(?:mtl|gltf|dae|wrl|scad|x3d)$/i.test(entry.relative)) continue
    remaining -= entry.size
    if (remaining < 0 || images.length > 512) { implicit = true; break }
    const contents = (await fs.readFile(entry.file, 'utf8')).toLowerCase()
    for (const image of images) {
      const name = path.basename(image.relative).toLowerCase()
      if (contents.includes(name) || contents.includes(encodeURIComponent(name).toLowerCase())) {
        refs.add(name)
      }
    }
  }
  for (const image of images) {
    if (refs.has(path.basename(image.relative).toLowerCase()) ||
        (implicit && !/(?:^|[/_. -])(?:foto|photo|preview|render|cover|screenshot|portada|vista)[_ .-]*\d*\./i.test(image.relative))) image.kind = 'texture'
  }
}

// Agrupar solo series reales en la misma ruta, sin confundir números del
// nombre de una pieza con volúmenes. No se procesa una parte huérfana.
export function groupVolumes(files) {
  const groups = new Map()
  const loose = []
  function add(base, number, entry) {
    const key = base.toLowerCase()
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ number, entry })
  }
  for (const f of files) {
    const n = f.relative
    let match
    if ((match = n.match(/^(.+)\.part(\d+)\.rar$/i))) add(match[1] + '.part.rar', Number(match[2]), f)
    else if ((match = n.match(/^(.+\.(?:zip|7z|rar))\.(\d{3,})$/i))) add(match[1] + '.split', Number(match[2]), f)
    else if ((match = n.match(/^(.+)\.r(\d{2,})$/i))) add(match[1] + '.rar', Number(match[2]) + 2, f)
    else if ((match = n.match(/^(.+)\.z(\d{2,})$/i))) add(match[1] + '.zip', Number(match[2]) + 1, f)
    else loose.push(f)
  }
  const results = []
  for (const f of loose) {
    if (groups.has(f.relative.toLowerCase())) add(f.relative, 1, f)
    else results.push(f)
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.number - b.number)
    if (group.some((e, i) => e.number !== i + 1)) throw Error('Faltan volúmenes de un comprimido')
    const first = group[0].entry
    first.volumes = group.map(e => e.entry)
    results.push(first)
  }
  return results
}
