import path from 'node:path'
import { inspectOrganizerTrash, purgeOrganizerTrash } from '../services/organizerTrash.service.js'

const source = path.resolve('uploads', 'telegram_downloads')

function trashError(res, error) {
  if (['TRASH_CHANGED', 'ENOENT', 'ENOTDIR'].includes(error.code)) {
    return res.status(409).json({ success: false, message: 'La papelera cambió o contiene rutas no válidas.' })
  }
  console.error('[ORGANIZER][TRASH]', error.code)
  return res.status(500).json({ success: false, message: 'No se pudo procesar la papelera del Organizer.' })
}

export async function getTrash(req, res) {
  res.set('Cache-Control', 'no-store')
  try {
    res.json({ success: true, ...await inspectOrganizerTrash(source) })
  } catch (error) {
    return trashError(res, error)
  }
}

export async function purgeTrash(req, res) {
  const { confirm, version } = req.body ?? {}
  if (confirm !== 'PAPELERA' || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
    return res.status(400).json({ success: false, message: 'Falta confirmar la papelera seleccionada.' })
  }
  try {
    const result = await purgeOrganizerTrash(source, version)
    res.json({ success: !result.skipped, ...result })
  } catch (error) {
    return trashError(res, error)
  }
}
