import fs from 'node:fs/promises'
import path from 'node:path'

// En producción uploads/batch_previews pertenece al grupo de Nginx (www-data).
// setgid conserva ese grupo. Nginx solo puede atravesar las carpetas y leer fotos.
async function share(target, directory, gid) {
  const invalid = stat => directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1
  if (process.platform === 'win32') {
    if (invalid(await fs.lstat(target))) throw Error('Vista previa enlazada o inválida')
    return
  }

  // La máscara del proceso puede ser 0077. Ajustar el descriptor ya abierto,
  // nunca seguir enlaces ni relajar la máscara para el resto del servidor.
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
    (directory ? fs.constants.O_DIRECTORY : fs.constants.O_NONBLOCK)
  const handle = await fs.open(target, flags)
  try {
    const stat = await handle.stat()
    if (invalid(stat)) throw Error('Vista previa enlazada o inválida')
    const mode = directory ? 0o2710 : 0o640
    const changeGroup = gid !== undefined && stat.gid !== gid
    if (changeGroup) await handle.chown(-1, gid)
    if (changeGroup || (stat.mode & 0o7777) !== mode) await handle.chmod(mode)
    return gid ?? stat.gid
  } finally {
    await handle.close()
  }
}

export async function preparePreviewDirectory(folder) {
  const base = path.dirname(folder)
  if (path.basename(base) !== 'batch_previews' || !/^[a-f0-9]{64}$/.test(path.basename(folder))) {
    throw Error('Directorio de vistas previas inválido')
  }
  await fs.mkdir(base, { recursive: true, mode: 0o710 })
  const group = await share(base, true)
  await fs.mkdir(folder, { recursive: true, mode: 0o710 })
  await share(folder, true, group)
  return async name => {
    if (!/^[a-f0-9]{64}\.(?:jpg|png|webp|gif|tiff)$/.test(name)) throw Error('Nombre de vista previa inválido')
    await share(path.join(folder, name), false, group)
  }
}
