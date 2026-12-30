import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { SEVEN_ZIP } from './archiveExtractor.js'

const exec = promisify(execFile)
const MiB = 1024 ** 2

// Todas las herramientas son locales. Nunca se abre un archivo con la aplicación
// asociada, ni se interpreta el nombre de una entrada como comando.
async function run(program, args, cwd) {
  const { stdout } = await exec(program, args, {
    cwd, windowsHide: true, timeout: 10 * 60_000, killSignal: 'SIGKILL', maxBuffer: 16 * MiB,
  })
  return stdout
}

export function safeMember(name) {
  const relative = name.replaceAll('\\', '/').replace(/\/$/, '')
  if (!relative || /[:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ufffd]/u.test(relative) ||
      relative.split('/').some(s => !s || /[. ]$/.test(s) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s))) {
    throw Error('Ruta no admitida dentro del paquete')
  }
  return relative
}

export function parseArchiveList(out) {
  const lines = out.replaceAll('\r\n', '\n')
  const divider = '\n----------\n'
  const at = lines.indexOf(divider)
  if (at < 0) throw Error('Listado de comprimido incompleto')
  const header = lines.slice(0, at)
  const type = [...header.matchAll(/^Type = (.+)$/gm)].at(-1)?.[1]?.toLowerCase()
  if (!['zip', 'rar', 'rar5', '7z', 'tar', 'gzip', 'bzip2', 'xz', 'zstd'].includes(type) ||
      /^Offset = [1-9]|^Tail Size = [1-9]|^Warnings?:|^Errors?:/mi.test(header)) {
    throw Error('Contenedor no reconocido o con datos adicionales')
  }
  const members = new Map()
  const names = new Set()
  let bytes = 0
  for (const block of lines.slice(at + divider.length).replace(/\n+$/, '').split(/\n\n+/)) {
    const fields = new Map()
    for (const line of block.split('\n')) {
      const pos = line.indexOf(' = ')
      if (pos < 1 || fields.has(line.slice(0, pos))) throw Error('Listado de comprimido ambiguo')
      fields.set(line.slice(0, pos), line.slice(pos + 3))
    }
    const name = safeMember(fields.get('Path') || '')
    const key = name.normalize('NFC').toLowerCase()
    if (names.has(key)) throw Error('El paquete contiene rutas repetidas')
    names.add(key)
    const attr = fields.get('Attributes') || fields.get('Mode') || ''
    if (fields.get('Encrypted') === '+' || fields.get('Symbolic Link') || fields.get('Hard Link') ||
        fields.get('Copy Link') || fields.get('Alternate Stream') === '+' || fields.get('Anti') === '+' ||
        /(?:^|\s)[lbpcs][-rwxstST]{9}/.test(attr) || /^[A-Z]*L/.test(attr)) {
      throw Error('Contenido cifrado, especial o con enlaces de sistema')
    }
    if (fields.get('Folder') === '+' || /^(?:D|d[rwx-])/.test(attr)) continue
    const size = Number(fields.get('Size'))
    if (!Number.isSafeInteger(size) || size < 0) throw Error('Tamaño de entrada desconocido')
    bytes += size
    members.set(name, size)
  }
  return { type, members, bytes, volumes: Number(header.match(/^Volumes = (\d+)/m)?.[1]) }
}

export async function listBatchArchive(file, budget) {
  if (--budget.archives < 0) throw Error('Demasiados comprimidos en un modelo')
  const out = await run(SEVEN_ZIP, ['l', '-slt', '-spd', '-sccUTF-8', '-p-', '--', file])
  const listing = parseArchiveList(out)
  budget.files -= listing.members.size
  budget.bytes -= listing.bytes
  if (budget.files < 0 || budget.bytes < 0) throw Error('El contenido descomprimido supera el límite de inspección')
  return listing
}

export async function readPackageFiles(dir) {
  const files = []
  async function visit(root, depth) {
    if (depth > 60) throw Error('Demasiadas subcarpetas en el modelo')
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      const file = path.join(root, entry.name)
      if (entry.isDirectory()) { await visit(file, depth + 1); continue }
      if (!entry.isFile()) throw Error('Enlace o archivo especial en la carpeta')
      const relative = safeMember(path.relative(dir, file))
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.nlink !== 1) throw Error('Archivo enlazado en la carpeta')
      files.push({ file, relative, size: stat.size, stamp: [stat.ino, stat.mtimeMs, stat.ctimeMs] })
      if (files.length > 50_000) throw Error('Demasiados archivos en la carpeta')
    }
  }
  if (!(await fs.lstat(dir)).isDirectory()) throw Error('Origen inválido')
  await visit(dir, 0)
  return files.sort((a, b) => a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0)
}

export async function unpackBatchArchive(file, listing, scratch, reserveBytes) {
  const disk = await fs.statfs(scratch)
  if (disk.bavail * disk.bsize < reserveBytes + listing.bytes) throw Error('Espacio insuficiente para inspeccionar el paquete')
  let dir = await fs.mkdtemp(path.join(scratch, 'in-'))
  try {
    await run(SEVEN_ZIP, ['x', '-bd', '-spd', '-y', '-aos', '-p-', '-o' + dir, '--', file])
  } catch (error) {
    // Algunos 7z de Linux listan RAR5 pero no implementan su método de extracción.
    if (!listing.type.startsWith('rar') || process.platform === 'win32' ||
        !/unsupported method|not implemented/i.test(error.message)) throw error
    dir = await fs.mkdtemp(path.join(scratch, 'rar-'))
    await run('unrar', ['x', '-idq', '-o-', '-p-', '-y', '--', file, dir + path.sep])
  }
  const files = await readPackageFiles(dir)
  if (files.length !== listing.members.size ||
      files.some(f => listing.members.get(f.relative) !== f.size)) {
    throw Error('La extracción no coincide con el inventario del comprimido')
  }
  return files
}

// Una sola lista literal por grupo. Los ZIP, RAR y 7z ya inspeccionados se
// almacenan tal cual. Las mallas sueltas usan compresión rápida.
export async function packBatchFiles(scratch, payload) {
  const dir = await fs.mkdtemp(path.join(scratch, 'out-'))
  const output = path.join(scratch, 'download.7z')
  const seen = new Set()
  for (const entry of payload) {
    const key = safeMember(entry.relative).normalize('NFC').toLowerCase()
    if (seen.has(key)) throw Error('Dos piezas ocuparían el mismo nombre')
    seen.add(key)
    const target = path.join(dir, entry.relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.copyFile(entry.file, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  }
  for (const level of [1, 0]) {
    const names = payload.filter(f => (f.packed ? 0 : 1) === level).map(f => f.relative)
    if (!names.length) continue
    const list = path.join(scratch, 'files-' + level)
    await fs.writeFile(list, names.join('\n') + '\n')
    await run(SEVEN_ZIP, ['a', '-t7z', '-mx' + level, '-mmt=2', '-bd', '-spd', '-scsUTF-8', output, '@' + list], dir)
  }
  await verifyInventory(output, payload)
  return output
}

async function verifyInventory(file, entries) {
  const { members } = await listBatchArchive(file, { files: 50_000, bytes: 128 * 1024 ** 3, archives: 1 })
  if (members.size !== entries.length || entries.some(e => members.get(e.relative) !== e.size)) {
    throw Error('Faltan piezas en el paquete final')
  }
}

// Al quitar publicidad o renders de un ZIP no hay que volver a comprimir los STL.
// Si 7z no puede hacer la edición literal se reconstruye desde los datos inspeccionados.
export async function pruneZip(scratch, source, listing, keep) {
  const wanted = new Set(keep.map(e => e.relative))
  if (keep.some(e => listing.members.get(e.relative) !== e.size || e.changed)) return null
  const removed = [...listing.members.keys()].filter(n => !wanted.has(n))
  if (!removed.length) return null
  const dir = await fs.mkdtemp(path.join(scratch, 'zip-'))
  const output = path.join(dir, 'download.zip')
  const list = path.join(dir, 'removed.txt')
  try {
    await fs.copyFile(source, output, fs.constants.COPYFILE_FICLONE)
    await fs.writeFile(list, removed.join('\n') + '\n')
    await run(SEVEN_ZIP, ['d', '-bd', '-spd', '-scsUTF-8', output, '@' + list], dir)
    await verifyInventory(output, keep)
    return output
  } catch {
    return null
  }
}
