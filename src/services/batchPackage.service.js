import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { classifyImages, groupVolumes, identifyFile } from './batchPackagePolicy.js'
import { batchPreviewKey, isAppleDouble } from './batchSourceFolder.js'
import { preparePreviewDirectory } from './batchPreviewAccess.js'
import { listBatchArchive, unpackBatchArchive, readPackageFiles, packBatchFiles, pruneZip } from '../utils/batchArchive.js'

const GiB = 1024 ** 3
const sha = value => createHash('sha256').update(value).digest('hex')
const preparing = new Map()
const MAX_DEPTH = 6

function locations(folder, root) {
  const uploads = path.join(root, 'uploads')
  const rel = path.relative(uploads, folder)
  const [base, name] = rel.split(path.sep)
  if (!['batch_imports', 'telegram_downloads_organized'].includes(base) || !name) throw Error('Origen de lote inválido')
  const key = batchPreviewKey(rel)
  return {
    uploads, root, key,
    cache: path.join(root, 'tmp', 'batch-packages', key),
    previews: path.join(uploads, 'batch_previews', key),
  }
}

function signature(files) {
  return sha(JSON.stringify(['clean-v1', ...files.map(f => [f.relative, f.size, f.stamp])]))
}

export function packageMatchesPhotos(folder, images, root = process.cwd()) {
  if (!images?.length) return true
  const { uploads, key } = locations(folder, root)
  const prefix = path.relative(uploads, folder).split(path.sep).join('/') + '/'
  return images.every(raw => {
    const name = String(raw).replaceAll('\\', '/').replace(/^\/+/, '').replace(/^uploads\//, '')
    return name.startsWith(prefix) || name.startsWith('batch_previews/' + key + '/')
  })
}

export async function batchSourceUnchanged(folder, version) {
  return signature(await readPackageFiles(folder)) === version
}

// Durante la copia y la subida larga pueden llegar piezas nuevas. La limpieza
// habitual de MAIN solo puede retirar la entrega que realmente se publicó.
export async function finishBatchPackage(folder, version, root = process.cwd()) {
  locations(folder, root)
  if (!await batchSourceUnchanged(folder, version)) return false
  await fs.rm(folder, { recursive: true })
  await clearBatchPackage(folder, root)
  return true
}

function insideEntry(entry, relative) {
  return { ...entry, relative, changed: true }
}

async function inspectTree(files, ctx, depth) {
  if (depth > MAX_DEPTH) throw Error('Demasiados niveles de comprimidos internos')
  const content = files.filter(f => !isAppleDouble(f.file))
  ctx.excluded += files.length - content.length
  const group = groupVolumes(content)
  for (const e of group) e.kind = e.volumes ? 'archive' : await identifyFile(e)
  await classifyImages(group)
  const payload = []
  let changed = files.length !== content.length
  for (const entry of group) {
    const { kind, relative } = entry
    let { file } = entry
    if (kind === 'image' || kind === 'omit') {
      changed = true
      if (kind === 'image') ctx.pictures.push({ ...entry, internal: depth > 0 })
      else ctx.excluded++
      continue
    }
    if (kind === 'model' || kind === 'project') ctx.models++
    if (kind !== 'archive' && kind !== 'project') {
      if (entry.rename) changed = true
      payload.push(entry.rename ? insideEntry(entry, entry.rename) : entry)
      continue
    }

    if (entry.rename) {
      const dir = await fs.mkdtemp(path.join(ctx.scratch, 'type-'))
      file = path.join(dir, 'source' + path.extname(entry.rename))
      await fs.copyFile(entry.file, file, fs.constants.COPYFILE_FICLONE)
    }
    const listing = await listBatchArchive(file, ctx.budget)
    const parts = entry.volumes || [entry]
    if ((listing.volumes || 1) !== parts.length) throw Error('Serie de volúmenes incompleta o ambigua')
    const extracted = await unpackBatchArchive(file, listing, ctx.scratch, ctx.reserveBytes)
    if (kind === 'project') {
      // No convertir 3MF, LYS, etc. en carpetas. Si hay contenido activo
      // dentro del proyecto no se mutila ni se entrega una copia insegura.
      if (/\.3mf$/i.test(relative) && !extracted.some(f => /\.model$/i.test(f.relative))) {
        throw Error('Proyecto 3MF sin modelo interno')
      }
      for (const member of extracted) {
        const type = await identifyFile(member)
        if (['archive', 'project', 'omit'].includes(type) || member.rename) {
          throw Error('Proyecto 3D con contenido interno no verificable')
        }
      }
      payload.push({ ...entry, packed: true })
      continue
    }

    const inner = await inspectTree(extracted, ctx, depth + 1)
    const originalName = entry.rename || relative
    const format = listing.type.replace(/^rar5$/, 'rar')
    const direct = ['zip', 'rar', '7z'].includes(format) && parts.length === 1 &&
      path.extname(originalName).toLowerCase() === '.' + format
    if (!inner.changed && inner.payload.length) {
      if (entry.rename) changed = true
      for (const part of parts) {
        payload.push({ ...part, relative: entry.rename || part.relative, packed: true,
          direct: direct ? format : null, changed: !!entry.rename })
      }
      continue
    }

    changed = true
    if (!inner.payload.length) continue
    if (direct && format === 'zip') {
      const pruned = await pruneZip(ctx.scratch, file, listing, inner.payload)
      if (pruned) {
        payload.push({ relative: originalName, file: pruned, size: (await fs.stat(pruned)).size,
          packed: true, direct: 'zip', changed: true })
        ctx.edited++
        continue
      }
    }
    // Cada archivo tiene su propio espacio para evitar que dos base.stl se sobrescriban.
    const prefix = originalName.replace(/(?:\.part\d+)?\.(?:zip|rar|7z|tar|gz|tgz|xz|bz2)(?:\.\d+)?$/i, '')
    for (const piece of inner.payload) {
      payload.push(insideEntry(piece, path.posix.join(prefix || 'modelo', piece.relative)))
    }
  }
  return { payload, changed }
}

async function collectGallery(pictures, loc) {
  const seen = new Set()
  const gallery = []
  let sharePreview
  for (const pic of pictures.sort((a, b) => Number(a.internal) - Number(b.internal))) {
    if (pic.size > 64 * 1024 ** 2 || !pic.size) continue
    const data = await fs.readFile(pic.file)
    const hash = sha(data)
    if (seen.has(hash)) continue
    let file = pic.file
    if (pic.internal) {
      // Las fotos siguen pasando por el mismo flujo de QR y portada. Fuera de
      // la carpeta de origen para que un reescaneo no las convierta en modelos.
      const format = (await sharp(data, { limitInputPixels: 70_000_000 }).metadata().catch(() => null))?.format
      if (!['jpeg', 'png', 'webp', 'gif', 'tiff'].includes(format)) continue
      sharePreview ??= await preparePreviewDirectory(loc.previews)
      const name = hash + '.' + (format === 'jpeg' ? 'jpg' : format)
      file = path.join(loc.previews, name)
      await fs.writeFile(file, data, { flag: 'wx', mode: 0o600 }).catch(async err => {
        if (err.code !== 'EEXIST' || sha(await fs.readFile(file)) !== hash) throw err
      })
      await sharePreview(name)
    }
    seen.add(hash)
    gallery.push(path.relative(loc.uploads, file).split(path.sep).join('/'))
  }
  return gallery
}

async function cached(loc, version, files) {
  try {
    const record = JSON.parse(await fs.readFile(path.join(loc.cache, 'manifest.json'), 'utf8'))
    if (record.version !== version || !['7z', 'rar', 'zip'].includes(record.ext)) return null
    const archive = record.source ? files.find(f => f.relative === record.source)?.file :
      path.join(loc.cache, 'download.' + record.ext)
    const stat = await fs.lstat(archive)
    if (!stat.isFile() || stat.size !== record.bytes || stat.mtimeMs !== record.mtime) return null
    let sharePreview
    const prefix = 'batch_previews/' + loc.key + '/'
    for (const photo of record.images) {
      if (photo.startsWith('batch_previews/')) {
        if (!photo.startsWith(prefix)) return null
        sharePreview ??= await preparePreviewDirectory(loc.previews)
        await sharePreview(photo.slice(prefix.length))
      } else {
        await fs.access(path.join(loc.uploads, photo))
      }
    }
    return { ...record, archive }
  } catch { return null }
}

async function prepare(folder, loc, reserveBytes) {
  if (await fs.realpath(folder) !== path.join(await fs.realpath(loc.uploads), path.relative(loc.uploads, folder))) {
    throw Error('Carpeta enlazada fuera del origen')
  }
  const files = await readPackageFiles(folder)
  const version = signature(files)
  const hit = await cached(loc, version, files)
  if (hit) return hit

  await fs.mkdir(loc.cache, { recursive: true, mode: 0o700 })
  // No hay otra preparación activa para esta clave. Recuperar solo directorios
  // de trabajo de intentos interrumpidos, nunca las fuentes.
  for (const entry of await fs.readdir(loc.cache, { withFileTypes: true })) {
    if (entry.isDirectory() && /^work-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      await fs.rm(path.join(loc.cache, entry.name), { recursive: true, force: true })
    }
  }
  const scratch = await fs.mkdtemp(path.join(loc.cache, 'work-'))
  try {
    const ctx = { scratch, reserveBytes, models: 0, pictures: [], excluded: 0, edited: 0,
      budget: { files: 50_000, bytes: 64 * GiB, archives: 500 } }
    const { payload } = await inspectTree(files, ctx, 0)
    if (!ctx.models || !payload.length) throw Error('No se encontró un modelo reconocible tras la inspección')
    const images = await collectGallery(ctx.pictures, loc)
    if (!images.length) throw Error('Sin imagen de galería utilizable')
    const single = payload.length === 1 && payload[0].direct ? payload[0] : null
    const ext = single?.direct || '7z'
    const source = single && files.find(f => f.file === single.file)?.relative
    let archive
    if (source) {
      archive = single.file
    } else {
      const disk = await fs.statfs(scratch)
      const required = single ? 0 : payload.reduce((sum, entry) => sum + entry.size, 0) * 2
      if (disk.bavail * disk.bsize < required + reserveBytes) throw Error('Espacio insuficiente para preparar la entrega')
      const result = single ? single.file : await packBatchFiles(scratch, payload)
      archive = path.join(loc.cache, 'download.' + ext)
      await fs.rename(result, archive)
    }
    const stat = await fs.stat(archive)
    if (!await batchSourceUnchanged(folder, version)) throw Error('Origen modificado durante la inspección')
    const record = { version, ext, source, bytes: stat.size, mtime: stat.mtimeMs, images,
      models: ctx.models, excluded: ctx.excluded, edited: ctx.edited }
    await fs.writeFile(path.join(scratch, 'manifest.json'), JSON.stringify(record))
    await fs.rename(path.join(scratch, 'manifest.json'), path.join(loc.cache, 'manifest.json'))
    console.info('[BATCH][PACKAGE] modelos=%d fotos=%d omitidos=%d zipEditados=%d bytes=%d', ctx.models, images.length, ctx.excluded, ctx.edited, stat.size)
    return { ...record, archive }
  } finally {
    await fs.rm(scratch, { recursive: true, force: true })
  }
}

// El escaneo y el worker comparten la preparación, incluso tras un reinicio.
// No hay acciones ni estados de aprobación adicionales.
export function prepareBatchPackage(folder, { root = process.cwd(), reserveBytes = (Number(process.env.BATCH_DISK_MIN_FREE_GB) || 50) * GiB } = {}) {
  const loc = locations(folder, root)
  if (!preparing.has(loc.cache)) {
    preparing.set(loc.cache, prepare(folder, loc, reserveBytes).finally(() => preparing.delete(loc.cache)))
  }
  return preparing.get(loc.cache)
}

export async function clearBatchPackage(folder, root = process.cwd()) {
  const loc = locations(folder, root)
  if (preparing.has(loc.cache)) return
  for (const dir of [loc.cache, loc.previews]) await fs.rm(dir, { recursive: true, force: true })
}
