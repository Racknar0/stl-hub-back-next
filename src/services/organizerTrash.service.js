import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

const changed = () => Object.assign(new Error('La papelera cambió. Revisa el total antes de vaciarla.'), { code: 'TRASH_CHANGED' })
const fingerprint = stat => [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':')

// El único destino posible es la papelera del Organizer. También contiene
// descartes antiguos agrupados en subcarpetas que la limpieza por edad omite.
async function snapshot(source) {
  const root = path.resolve(source, '.trash')
  const files = []
  const folders = []
  const digest = createHash('sha256')
  let bytes = 0
  let rootStat
  try {
    rootStat = await fs.promises.lstat(root)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  async function visit(folder) {
    const entries = await fs.promises.readdir(folder)
    for (const name of entries.sort()) {
      const file = path.join(folder, name)
      const stat = await fs.promises.lstat(file)
      if (stat.dev !== rootStat.dev || (!stat.isDirectory() && !stat.isFile())) throw changed()
      const key = fingerprint(stat)
      digest.update(JSON.stringify([path.relative(root, file), key]))
      if (stat.isDirectory()) {
        await visit(file)
        folders.push(file)
      } else {
        files.push({ file, key, size: stat.size })
        bytes += stat.size
      }
    }
  }

  if (rootStat) {
    if (!rootStat.isDirectory() || await fs.promises.realpath(root) !== root) throw changed()
    digest.update(fingerprint(rootStat))
    await visit(root)
  }
  return { files, folders, summary: { count: files.length, bytes, version: digest.digest('hex') } }
}

export async function inspectOrganizerTrash(source) {
  return (await snapshot(source)).summary
}

export async function purgeOrganizerTrash(source, version) {
  const { files, folders, summary } = await snapshot(source)
  if (version !== summary.version) throw changed()

  // Nunca borrar recursivamente. Si llega otro archivo después del recuento,
  // ni ese archivo ni un reemplazo con el mismo nombre se deben tocar.
  let removed = 0
  let bytes = 0
  for (const { file, key, size } of files) {
    try {
      if (await fs.promises.realpath(file) !== file) continue
      // Sin ceder el turno entre validar y borrar, para no intercalar un Deshacer.
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || fingerprint(stat) !== key) continue
      fs.unlinkSync(file)
      removed++
      bytes += size
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[ORGANIZER][TRASH] No se pudo eliminar un archivo', error.code)
    }
  }
  for (const folder of folders) {
    try {
      if (await fs.promises.realpath(folder) === folder) await fs.promises.rmdir(folder)
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) console.warn('[ORGANIZER][TRASH] No se pudo quitar una carpeta vacía', error.code)
    }
  }
  return { removed, bytes, skipped: files.length - removed }
}
