import fs from 'node:fs'
import path from 'node:path'

// MySQL puede reutilizar el nombre de un lote anterior con distinta capitalización.
// Solo recuperar una carpeta raíz de Telegram que identifiquen todas las fotos.
export function telegramFolderFromPhotos(root, batchName, item) {
  if (!batchName || item.folderName !== '' || !Array.isArray(item.images) || !item.images.length) return null
  const paths = item.images.map(image => typeof image === 'string' ? image.split('/') : [])
  const name = paths[0][1]
  if (!name || name === batchName || name.toLowerCase() !== batchName.toLowerCase()) return null
  if (paths.some(parts => parts.length < 3 || parts[0] !== path.basename(root) || parts[1] !== name ||
    parts.some(part => !part || part === '.' || part === '..' || part.includes('\\')))) return null
  const folder = path.join(root, name)
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return null
  const prefix = fs.realpathSync(folder) + path.sep
  for (const parts of paths) {
    const file = path.join(folder, ...parts.slice(2))
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile() || !fs.realpathSync(file).startsWith(prefix)) return null
  }
  return folder
}
