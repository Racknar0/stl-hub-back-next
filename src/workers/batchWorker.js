/**
 * batchWorker.js  –  Worker de procesamiento masivo (Batch Import)
 *
 * Flujo por cada BatchImportItem con status=PENDING:
 *   1. Extraer .rar/.zip/.7z internos
 *   2. Re-comprimir TODO en un único {slug}.7z (LZMA2 nivel 3)
 *   3. Subir a MEGA Main (proxy + stall detection)
 *   4. Replicar a cuentas Backup (proxy + stall detection)
 *   5. Crear registro Asset en BD
 *   6. Limpiar archivos locales
 *
 * Subidas en serie: Main1 → Main2 → … → Backup1 → Backup2 → …
 * NO interfiere con el uploader principal.
 */

import { PrismaClient } from '@prisma/client'
import fs from 'fs'
import path from 'path'
import { spawn, execSync } from 'child_process'
import sharp from 'sharp'
import crypto from 'crypto'
import { duringUpload } from '../utils/uploadsActiveFlag.js'
import { assertMegaAccount } from '../utils/megaIntegrity.js'
import { withMegaLock, cancelPendingAutoLogout } from '../utils/megaQueue.js'
import { applyMegaProxy, listMegaProxies, getStickyProxyForAccount } from '../utils/megaProxy.js'
import { decryptToJson } from '../utils/cryptoUtils.js'
import {
  registerActiveBatchUpload,
  updateActiveBatchUpload,
  clearActiveBatchUpload,
  consumeBatchProxySwitchRequest,
  hasBatchProxySwitchRequest,
  hasBatchStopRequest,
  clearBatchStopRequest,
} from '../utils/batchProxySwitch.js'
import { inspectBatchQrImage, blurBatchQrImage } from '../services/batchQrDetector.service.js'
import { inspectBatchPhotoImage } from '../services/batchPhotoOcr.service.js'
import { coverFirst, riskFor } from '../services/batchPhotoPolicy.js'
import { isAppleDouble, telegramFolderFromPhotos } from '../services/batchSourceFolder.js'
import { batchTransition } from '../services/telegramFileHistory.service.js'
import { batchQrReviewRequired, getValidatedBatchQrReview, queueBatchQrReview } from '../services/batchQrReview.service.js'
import qdrantMultimodalService from '../services/qdrantMultimodal.service.js'
import { runCmd, attachAutoAcceptTerms, safeMkdir } from '../utils/megaCmd.js'
import { extractArchiveWithFallback, run7z } from '../utils/archiveExtractor.js'
import { parseSizeToMB, parseStorageFromDfText } from '../utils/megaDfParser.js'
import { killProcessTreeBestEffort } from '../utils/megaTransfer.js'
import { megaLoginFull, megaLogoutSafe } from '../utils/megaSession.js'
import { ensureMegaHttps, isMegaHttpsError } from '../utils/megaHttps.js'
import { batchAccountLimitMb, batchAccountFreeMb, isActiveBatchBackup } from '../utils/batchAccountCapacity.js'
import { cleanDescription } from '../helpers/assetDescription.js'

const prisma = new PrismaClient()
const UPLOADS_DIR  = path.resolve('uploads')
const BATCH_DIR    = path.join(UPLOADS_DIR, 'batch_imports')
const TELEGRAM_DIR = path.join(UPLOADS_DIR, 'telegram_downloads_organized')
const ARCHIVES_DIR = path.join(UPLOADS_DIR, 'archives')
const IMAGES_DIR   = path.join(UPLOADS_DIR, 'images')
const STAGING_DIR  = path.join(UPLOADS_DIR, 'batch_staging')

const POLL_INTERVAL_MS = 5_000
const STALL_TIMEOUT_MS = Number(process.env.MEGA_STALL_TIMEOUT_MS) || 5 * 60 * 1000  // 5 min
const MAX_STALL_RETRIES = 4
const MEGA_CMD_TIMEOUT_MS = Number(process.env.MEGA_CMD_TIMEOUT_MS) || 90_000
const UPLOAD_PROGRESS_HEARTBEAT_MS = Number(process.env.BATCH_PROGRESS_HEARTBEAT_MS) || 10_000
const ARCHIVE_EXTS = ['.rar', '.zip', '.7z', '.tar', '.gz', '.tgz']
const IMAGE_EXTS   = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.tiff']
const NOTIFICATION_BODY_MAX = 0
let activeMegaSessionAccountId = 0
let activeMegaProxyUrl = ''
const preferredProxyByAccountId = new Map()
const sessionUploadedMbByAccountId = new Map()
const DISK_MIN_FREE_GB = Number(process.env.BATCH_DISK_MIN_FREE_GB) || 50

// ────────────────────────────── HELPERS ──────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

/** Devuelve los GB libres en la partición de uploads. */
function getDiskFreeGB() {
  try {
    const out = execSync("df --output=avail --block-size=1G / | tail -1", { timeout: 5000 }).toString().trim()
    return Number(out) || 0
  } catch {
    return Infinity // Si falla el chequeo, no bloquear el flujo
  }
}

/** Circuit breaker: si el disco baja del mínimo, desasigna todos los MAIN pendientes. */
async function diskSpaceCircuitBreaker() {
  const freeGB = getDiskFreeGB()
  if (freeGB >= DISK_MIN_FREE_GB) return false

  console.warn(`[BATCH][CIRCUIT-BREAKER] ⚠️ Disco bajo: ${freeGB} GB libres (mínimo: ${DISK_MIN_FREE_GB} GB). Desasignando items MAIN pendientes...`)

  const result = await prisma.batchImportItem.updateMany({
    where: {
      status: { in: ['QUEUED'] },
      mainStatus: { not: 'OK' },
    },
    data: {
      status: 'DRAFT',
      mainStatus: 'PENDING',
      targetAccount: null,
      error: `Auto-desasignado: disco bajo (${freeGB} GB libres). Reasignar cuando haya espacio.`,
    },
  })

  if (result.count > 0) {
    console.warn(`[BATCH][CIRCUIT-BREAKER] 🛑 ${result.count} items MAIN desasignados. Backup continuará liberando espacio.`)
  }

  return true
}

function envFlag(name, defaultValue = false) {
  const raw = process.env[name]
  if (raw == null) return !!defaultValue
  const v = String(raw).trim().toLowerCase()
  if (['1', 'true', 'yes', 'y', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'n', 'off'].includes(v)) return false
  return !!defaultValue
}

function removeEmptyDirsUp(startDir, stopDir) {
  try {
    let dir = path.resolve(startDir)
    const stop = path.resolve(stopDir)
    while (dir.startsWith(stop)) {
      if (!fs.existsSync(dir)) {
        dir = path.dirname(dir)
        continue
      }
      const items = fs.readdirSync(dir)
      if (items.length === 0) {
        fs.rmdirSync(dir)
        if (dir === stop) break
        dir = path.dirname(dir)
      } else {
        break
      }
    }
  } catch (e) {
    console.warn('[BATCH][CLEANUP] removeEmptyDirsUp warn:', e.message)
  }
}

function deleteLocalArchiveBestEffort(archiveAbsPath, ctx = '') {
  try {
    if (!envFlag('MEGA_DELETE_LOCAL_ARCHIVE_AFTER_UPLOAD', true)) return
    if (!archiveAbsPath) return
    const abs = path.resolve(archiveAbsPath)
    const root = path.resolve(ARCHIVES_DIR) + path.sep
    if (!abs.startsWith(root)) {
      console.warn(`[BATCH][CLEANUP] skip delete (outside archives) abs=${abs} ${ctx}`)
      return
    }
    if (!fs.existsSync(abs)) return
    fs.unlinkSync(abs)
    removeEmptyDirsUp(path.dirname(abs), ARCHIVES_DIR)
    console.log(`[BATCH][CLEANUP] deleted local archive ${path.basename(abs)} ${ctx}`)
  } catch (e) {
    console.warn(`[BATCH][CLEANUP] delete warn ${ctx}: ${e.message}`)
  }
}

// Borra un comprimido temporal de batch_staging (solo dentro de esa carpeta)
function deleteStagingArchiveBestEffort(stagingAbsPath, ctx = '') {
  try {
    if (!stagingAbsPath) return
    const abs = path.resolve(stagingAbsPath)
    if (!abs.startsWith(path.resolve(STAGING_DIR) + path.sep)) return
    if (!fs.existsSync(abs)) return
    fs.unlinkSync(abs)
    console.log(`[BATCH][CLEANUP] deleted staging ${path.basename(abs)} ${ctx}`)
  } catch (e) {
    console.warn(`[BATCH][CLEANUP] staging delete warn ${ctx}: ${e.message}`)
  }
}

// Limpia lo generado por una fase MAIN que no terminó (staging + copia en archives)
function cleanupMainArtifacts(artifacts, ctx = '') {
  deleteStagingArchiveBestEffort(artifacts?.stagingPath, ctx)
  if (artifacts?.finalPath) deleteLocalArchiveBestEffort(artifacts.finalPath, ctx)
}

// Marcador con los temporales del item que está en fase MAIN. Si el proceso se reinicia a mitad,
// al arrancar se borran SOLO esos (el item queda FAILED con su carpeta origen intacta). No se vacía
// batch_staging entero: ahí puede haber restos antiguos que sean la única copia de un modelo.
const IN_PROGRESS_MARKER = path.join(STAGING_DIR, '.in-progress.json')
function writeInProgressMarker(itemId, artifacts) {
  try { fs.writeFileSync(IN_PROGRESS_MARKER, JSON.stringify({ itemId, ...artifacts })) } catch {}
}
function clearInProgressMarker() {
  try { fs.rmSync(IN_PROGRESS_MARKER, { force: true }) } catch {}
}

// Al arrancar el worker no hay nada procesándose (corre en este mismo proceso), así que:
//  - un MAIN que quedó a medias por un reinicio pasa a FAILED para que se revise y se vuelva a confirmar
//    (no se reencola solo: si un item tumbara el proceso entraría en bucle con cada reinicio);
//  - un BACKUP a medias vuelve a PENDING (la copia local se conserva, reintentarlo es seguro).
async function recoverInterruptedWork() {
  try {
    if (fs.existsSync(IN_PROGRESS_MARKER)) {
      const marker = JSON.parse(fs.readFileSync(IN_PROGRESS_MARKER, 'utf8') || '{}')
      const interrupted = marker.itemId
        ? await prisma.batchImportItem.findUnique({ where: { id: Number(marker.itemId) }, select: { status: true } })
        : null
      if (interrupted?.status === 'PROCESSING') {
        cleanupMainArtifacts(marker, `item=${marker.itemId} recovery`)
      }
      clearInProgressMarker()
    }
  } catch (e) {
    console.warn('[BatchWorker][RECOVERY] Marcador de temporales:', e.message)
  }

  try {
    const mainInterrupted = await prisma.batchImportItem.updateMany({
      where: { status: 'PROCESSING' },
      data: {
        status: 'FAILED',
        mainStatus: 'ERROR',
        backupStatus: 'ERROR',
        mainProgress: 0,
        error: 'Interrumpido por un reinicio del servidor durante la subida. Revisa el item y vuelve a confirmarlo.',
      },
    })
    const backupInterrupted = await prisma.batchImportItem.updateMany({
      where: { status: 'COMPLETED', backupStatus: 'UPLOADING' },
      data: { backupStatus: 'PENDING', error: 'Backup reanudado tras reinicio del servidor.' },
    })
    if (mainInterrupted.count || backupInterrupted.count) {
      console.warn(`[BatchWorker][RECOVERY] MAIN interrumpidos -> FAILED: ${mainInterrupted.count} · BACKUP interrumpidos -> PENDING: ${backupInterrupted.count}`)
    }
    if (mainInterrupted.count > 0) {
      await notifyAutomation({
        title: `Batch: ${mainInterrupted.count} item(s) interrumpidos por reinicio`,
        body: 'La subida a MEGA se cortó por un reinicio del servidor. Están en FAILED: revísalos y vuelve a confirmarlos.',
        typeStatus: 'WARNING',
      })
    }
  } catch (e) {
    console.error('[BatchWorker][RECOVERY] Error recuperando items:', e.message)
  }
}

function toSafeNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

// parseSizeToMB y parseStorageFromDfText ahora vienen de módulos centralizados (megaDfParser.js)

function getSessionUploadedMb(accountId) {
  const id = Number(accountId) || 0
  return toSafeNumber(sessionUploadedMbByAccountId.get(id), 0)
}

function registerSessionUploadedMb(accountId, addedMb) {
  const id = Number(accountId) || 0
  if (!id) return
  const current = getSessionUploadedMb(id)
  sessionUploadedMbByAccountId.set(id, current + Math.max(0, toSafeNumber(addedMb, 0)))
}

// ¿Caben extraMb en la cuenta sin pasar del 95 % de su tamaño real? Cuenta lo subido en esta sesión.
function batchAccountFits(account, extraMb) {
  return toSafeNumber(extraMb, 0) <= batchAccountFreeMb(account, getSessionUploadedMb(account?.id))
}

// Todos los backups activos deben admitir el peso; sin backups activos no hay réplica sana.
function batchBackupsFit(backups, extraMb) {
  const active = (backups || []).filter(isActiveBatchBackup)
  return active.length > 0 && active.every((backup) => batchAccountFits(backup, extraMb))
}

function createProgressLogger(label) {
  let lastPct = -1
  return (pct) => {
    const normalized = Math.max(0, Math.min(100, Math.round(toSafeNumber(pct, 0))))
    if (normalized <= lastPct) return
    lastPct = normalized
    console.log(`[BATCH][PROGRESS] ${label} ${normalized}%`)
  }
}

function truncateText(text, max = NOTIFICATION_BODY_MAX) {
  const s = normalizeMetaText(text)
  const limit = Number(max)
  if (!Number.isFinite(limit) || limit <= 0) return s
  if (s.length <= limit) return s
  return `${s.slice(0, Math.max(0, limit - 1))}…`
}

function normalizeMetaText(value) {
  const plain = String(value || '').replace(/[\r\n\t]+/g, ' ')
  const compact = plain.replace(/\s{2,}/g, ' ').trim()
  return compact
}

async function notifyAutomation({ title, body, typeStatus = 'ERROR' }) {
  try {
    await prisma.notification.create({
      data: {
        title: truncateText(title, 120),
        body: truncateText(body, NOTIFICATION_BODY_MAX),
        status: 'UNREAD',
        type: 'BATCH_UPLOADER',
        typeStatus,
      },
    })
  } catch (e) {
    console.error('[BATCH][NOTIFY][WARN]', e.message)
  }
}

// Lee el uso real de la cuenta con la sesión MEGA ya abierta (sin login extra) y lo guarda.
// Devuelve null si MEGA no informa la cuota: quien llama decide no subir.
async function readLiveStorageInSession(accountId, ctx = '') {
  let parsed = null
  for (const args of [['-h'], []]) {
    try {
      const { out } = await runCmd('mega-df', args)
      const candidate = parseStorageFromDfText(out)
      if (toSafeNumber(candidate?.storageTotalMB, 0) > 0) { parsed = candidate; break }
    } catch (e) {
      console.warn(`[BATCH][ACCOUNT][LIVE][WARN] mega-df ${args.join(' ')} accId=${accountId}: ${e.message}`)
    }
  }
  if (!parsed) return null

  const storageUsedMB = Math.max(0, Math.round(toSafeNumber(parsed.storageUsedMB, 0)))
  const storageTotalMB = Math.round(toSafeNumber(parsed.storageTotalMB, 0))
  try {
    await prisma.megaAccount.update({
      where: { id: Number(accountId) },
      data: { storageUsedMB, storageTotalMB, lastCheckAt: new Date() },
    })
    // El dato real ya incluye lo subido en esta sesión
    sessionUploadedMbByAccountId.set(Number(accountId), 0)
  } catch (e) {
    console.warn(`[BATCH][ACCOUNT][LIVE][WARN] db update accId=${accountId}: ${e.message}`)
  }
  console.log(`[BATCH][ACCOUNT][LIVE] accId=${accountId} used=${storageUsedMB}MB total=${storageTotalMB}MB ${ctx}`)
  return { storageUsedMB, storageTotalMB }
}

async function refreshMainAccountStorageMetrics(mainAccount, extraCtx = '') {
  const accountId = Number(mainAccount?.id || 0)
  if (!accountId) return null

  const creds = mainAccount?.credentials
  if (!creds) return null

  let payload
  try {
    payload = decryptToJson(creds.encData, creds.encIv, creds.encTag)
  } catch (e) {
    console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] decrypt fail accId=${accountId}: ${e.message}`)
    return null
  }

  const baseFolder = (mainAccount?.baseFolder || '/').replace(/\\/g, '/')
  let storageUsedMB = 0
  let storageTotalMB = 0

  try {
    await withMegaLock(async () => {
      const ctx = `batch-main-metrics accId=${accountId}${extraCtx ? ` ${extraCtx}` : ''}`
      await ensureMegaSessionForAccount(payload, accountId, ctx)

      try {
        const { out } = await runCmd('mega-df', ['-h'])
        const parsed = parseStorageFromDfText(out)
        storageUsedMB = parsed.storageUsedMB
        storageTotalMB = parsed.storageTotalMB
      } catch (e) {
        console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] mega-df -h accId=${accountId}: ${e.message}`)
      }

      if (!storageTotalMB) {
        try {
          const { out } = await runCmd('mega-df', [])
          const parsed = parseStorageFromDfText(out)
          storageUsedMB = parsed.storageUsedMB
          storageTotalMB = parsed.storageTotalMB
        } catch (e) {
          console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] mega-df accId=${accountId}: ${e.message}`)
        }
      }

      if (!storageUsedMB) {
        try {
          const { out } = await runCmd('mega-du', ['-h', baseFolder || '/'])
          const mm = String(out || '').match(/[\r\n]*\s*([\d.,]+\s*[KMGT]?B)/i) || String(out || '').match(/([\d.,]+\s*[KMGT]?B)/i)
          if (mm) storageUsedMB = parseSizeToMB(mm[1])
        } catch (e) {
          console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] mega-du accId=${accountId}: ${e.message}`)
        }
      }
    }, `BATCH-MAIN-METRICS-${accountId}`)
  } catch (e) {
    console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] lock/session accId=${accountId}: ${e.message}`)
    return null
  }

  if (!(storageTotalMB > 0)) return null

  try {
    const updated = await prisma.megaAccount.update({
      where: { id: accountId },
      data: {
        storageUsedMB,
        storageTotalMB,
        status: 'CONNECTED',
        statusMessage: null,
        lastCheckAt: new Date(),
      },
      select: { id: true, storageUsedMB: true, storageTotalMB: true },
    })

    // Ya persistimos la métrica real; reseteamos el acumulado de sesión para evitar doble conteo.
    sessionUploadedMbByAccountId.set(accountId, 0)
    console.log(`[BATCH][ACCOUNT][REFRESH][OK] accId=${accountId} used=${updated.storageUsedMB}MB total=${updated.storageTotalMB}MB`)
    return updated
  } catch (e) {
    console.warn(`[BATCH][ACCOUNT][REFRESH][WARN] db update accId=${accountId}: ${e.message}`)
    return null
  }
}

// runCmd ahora viene del módulo centralizado (megaCmd.js)


// killProcessTreeBestEffort y attachAutoAcceptTerms ahora vienen de módulos centralizados

async function megaLogin(payload, ctx, accountId = null) {
  if (!accountId && ctx) {
    const match = String(ctx).match(/accId=(\d+)/);
    if (match) accountId = Number(match[1]);
  }
  const result = await megaLoginFull(prisma, accountId, payload, ctx, {
    skipStorageRefresh: true,
    skipProxySetup: true,  // batchWorker manages its own proxy via applyMegaProxy
    maxProxyRetries: 0,
  });
  console.log(`[BATCH][LOGIN][OK] ${ctx} metodo=${result.method}`);
}

async function ensureMegaSessionForAccount(payload, accountId, ctx, opts = {}) {
  const forceRelogin = !!opts?.forceRelogin

  if (!forceRelogin && activeMegaSessionAccountId === Number(accountId)) {
    try {
      await assertMegaAccount(prisma, runCmd, accountId)
      console.log(`[BATCH][LOGIN][SKIP] sesión reutilizada accId=${accountId} ${ctx}`)
      return
    } catch {
      activeMegaSessionAccountId = 0
    }
  }

  if (forceRelogin && activeMegaSessionAccountId === Number(accountId)) {
    try { await megaLogoutSafe(`FORCE_RELOGIN acc ${accountId} ${ctx}`) } catch {}
    activeMegaSessionAccountId = 0
  }

  if (activeMegaSessionAccountId > 0 && activeMegaSessionAccountId !== Number(accountId)) {
    try { await megaLogoutSafe(`SWITCH acc ${activeMegaSessionAccountId} -> ${accountId}`) } catch {}
    activeMegaSessionAccountId = 0
  }

  // Preemptive logout: if our tracker says 0 (unknown state) but a system-level
  // session might be lingering, clear it to avoid "Already logged in" errors.
  if (activeMegaSessionAccountId === 0) {
    try { await megaLogoutSafe(`PREEMPTIVE_CLEAR before login accId=${accountId} ${ctx}`) } catch {}
  }

  await megaLogin(payload, ctx, accountId)
  activeMegaSessionAccountId = Number(accountId) || 0
}

// ────────── mega-put CON stall detection (idéntico al uploader) ──────────

async function megaPutWithStall({
  srcPath,
  remotePath,
  logPrefix,
  onProgress,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  shouldAbort,
  onRegisterCancel,
  slowTimeoutMs = 10 * 60 * 1000, // 10 minutos
  isLastAttempt = false,
}) {
  await ensureMegaHttps(runCmd, logPrefix || 'BATCH PUT')
  if (typeof shouldAbort === 'function' && shouldAbort()) {
    throw new Error('FORCE_PROXY_SWITCH_REQUESTED')
  }

  return new Promise((resolve, reject) => {
    const child = spawn('mega-put', [srcPath, remotePath], { shell: true })
    attachAutoAcceptTerms(child, logPrefix || 'BATCH PUT')

    let settled = false, lastPct = -1, lastProgressAt = Date.now(), stallTimer = null, slowTimer = null
    let nextNoProgressLogSec = 10

    const noteProgress = (pct) => {
      if (pct > lastPct) {
        lastPct = pct
        lastProgressAt = Date.now()
        nextNoProgressLogSec = 10
      }
      try { onProgress && onProgress(pct) } catch {}
    }

    const parseProgress = (buf) => {
      const txt = buf.toString()
      if (txt && txt.trim()) {
        // Aunque MEGA no imprima porcentajes, hay actividad útil para evitar falsos stalls.
        lastProgressAt = Date.now()
      }
      // Detectar cuenta llena de inmediato sin esperar stall timeout
      if (/exceeded.*available storage|storage.*quota.*exceeded/i.test(txt)) {
        killProcessTreeBestEffort(child, logPrefix)
        fail(new Error('ACCOUNT_STORAGE_LIMIT_REACHED exceeded available storage'))
        return
      }
      const re = /([0-9]{1,3}(?:\.[0-9]+)?)\s*%/g
      let m, last = null
      while ((m = re.exec(txt)) !== null) last = m[1]
      if (last !== null) noteProgress(Math.max(0, Math.min(100, parseFloat(last))))
      if (/upload finished/i.test(txt)) noteProgress(100)
    }

    const cleanup = () => {
      if (stallTimer) clearInterval(stallTimer); stallTimer = null
      if (slowTimer) clearTimeout(slowTimer); slowTimer = null
    }
    const fail = (err) => { if (settled) return; settled = true; cleanup(); reject(err) }
    const ok   = ()    => { if (settled) return; settled = true; cleanup(); resolve() }

    if (typeof onRegisterCancel === 'function') {
      onRegisterCancel(() => {
        if (settled) return
        killProcessTreeBestEffort(child, logPrefix)
        fail(new Error('FORCE_PROXY_SWITCH_REQUESTED'))
      })
    }

    // Temporizador de subida lenta (10 minutos)
    if (slowTimeoutMs > 0 && !isLastAttempt) {
      slowTimer = setTimeout(() => {
        console.warn(`[BATCH][SLOW_TIMEOUT] ${logPrefix} superó el límite de ${Math.round(slowTimeoutMs / 60000)} minutos. Abortando para rotar proxy...`)
        killProcessTreeBestEffort(child, logPrefix)
        fail(new Error('SLOW_UPLOAD_TIMEOUT_ROTATE_PROXY'))
      }, slowTimeoutMs)
    }

    // Stall watchdog
    if (stallTimeoutMs > 0) {
      stallTimer = setInterval(() => {
        if (typeof shouldAbort === 'function' && shouldAbort()) {
          console.warn(`[BATCH][ABORT] cambio manual de proxy solicitado ${logPrefix}`)
          killProcessTreeBestEffort(child, logPrefix)
          fail(new Error('FORCE_PROXY_SWITCH_REQUESTED'))
          return
        }
        const idle = Date.now() - lastProgressAt
        const idleSec = Math.round(idle / 1000)
        while (idleSec >= nextNoProgressLogSec) {
          const pctText = lastPct >= 0 ? `${Math.round(lastPct)}%` : 'sin % aún'
          console.warn(`[BATCH][NO_PROGRESS] ${logPrefix} sin progreso hace ${nextNoProgressLogSec}s (pct=${pctText})`)
          nextNoProgressLogSec += 10
        }
        if (idle < stallTimeoutMs) return
        console.warn(`[BATCH][STALL] mega-put sin progreso ${Math.round(idle/1000)}s lastPct=${lastPct} ${logPrefix}`)
        killProcessTreeBestEffort(child, logPrefix)
        fail(new Error(`MEGA_PUT_STALL_TIMEOUT no progress for ${idle}ms`))
      }, 1000)
    }

    child.stdout.on('data', d => parseProgress(d))
    child.stderr.on('data', d => parseProgress(d))
    child.on('error', e => { killProcessTreeBestEffort(child, logPrefix); fail(e) })
    child.on('close', code => { if (!settled) code === 0 ? ok() : fail(new Error(`mega-put exited ${code}`)) })
  })
}

function megaExportLink(remoteFile) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const child = spawn('mega-export', ['-a', remoteFile], { shell: true })
    attachAutoAcceptTerms(child, 'BATCH EXPORT')
    child.stdout.on('data', d => (buf += d.toString()))
    child.stderr.on('data', d => (buf += d.toString()))
    child.on('close', code => {
      if (code !== 0) return reject(new Error('export failed'))
      const m = buf.match(/https?:\/\/mega\.nz\/\S+/i)
      resolve(m ? m[0] : null)
    })
  })
}

function getAllFiles(dir) {
  let results = []
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isFile()) results.push(p)
      else if (e.isDirectory()) results.push(...getAllFiles(p))
    }
  } catch {}
  return results
}

function slugify(str) {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120)
}

function safeSlugLikeUploader(str) {
  return String(str || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // eliminar diacríticos (á→a, é→e, ñ→n, etc.)
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
}

async function uniqueSlug(baseSlug) {
  let candidate = baseSlug, suffix = 1
  while (true) {
    const existing = await prisma.asset.findFirst({ where: { slug: candidate } })
    if (!existing) return candidate
    suffix++
    candidate = `${baseSlug}-${suffix}`
    console.log(`[BATCH][SLUG] "${baseSlug}" ya existe → "${candidate}"`)
  }
}

function normalizeTitleBase(raw) {
  const plain = String(raw || '').replace(/^\s*STL\s*-\s*/i, '').trim()
  return plain || 'Asset'
}

function withTitlePrefix(base) {
  return `STL - ${String(base || '').trim()}`
}

async function ensureUniqueAssetTitle(rawTitle) {
  const base = normalizeTitleBase(rawTitle)
  let attempt = 1

  while (attempt <= 500) {
    const candidateBase = attempt === 1 ? base : `${base} (${attempt})`
    const full = withTitlePrefix(candidateBase)
    const exists = await prisma.asset.findFirst({
      where: { OR: [{ title: full }, { titleEn: full }] },
      select: { id: true },
    })
    if (!exists) return full
    attempt += 1
  }

  throw new Error('No unique title available')
}

function ensurePrefixedTitle(rawTitle) {
  const t = String(rawTitle || '').trim()
  if (!t) return 'STL - Asset'
  return /^\s*stl\s*-/i.test(t) ? t : `STL - ${t}`
}

function normalizeToken(raw) {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

function firstNonEmpty(...values) {
  for (const v of values) {
    const s = String(v || '').trim()
    if (s) return s
  }
  return ''
}

function normalizeTagInput(rawTag) {
  if (typeof rawTag === 'string') {
    const value = firstNonEmpty(rawTag)
    return {
      id: 0,
      name: value,
      nameEn: value,
      slug: slugify(value) || 'tag',
      slugEn: slugify(value) || null,
    }
  }

  const id = Number(rawTag?.id || 0)
  const name = firstNonEmpty(rawTag?.name, rawTag?.es, rawTag?.label)
  const nameEn = firstNonEmpty(rawTag?.nameEn, rawTag?.en, name)
  const slug = firstNonEmpty(rawTag?.slug, slugify(nameEn || name), 'tag')
  const slugEn = firstNonEmpty(rawTag?.slugEn, slugify(nameEn), slugify(name), '')

  return {
    id,
    name,
    nameEn,
    slug,
    slugEn: slugEn || null,
  }
}

function collectTagKeys(tag) {
  return [
    normalizeToken(tag?.name),
    normalizeToken(tag?.nameEn),
    normalizeToken(tag?.slug),
    normalizeToken(tag?.slugEn),
  ].filter(Boolean)
}

function makeUniqueValue(base, usedSet, fallback = 'tag') {
  let candidate = String(base || '').trim() || fallback
  let idx = 1
  while (usedSet.has(normalizeToken(candidate))) {
    idx += 1
    candidate = `${String(base || fallback).trim() || fallback}-${idx}`
  }
  return candidate
}

async function resolveTagConnectIds(rawTags) {
  if (!Array.isArray(rawTags) || rawTags.length === 0) return []

  const parsed = rawTags.map(normalizeTagInput)
    .filter((t) => t.id > 0 || t.name || t.nameEn || t.slug)

  if (!parsed.length) return []

  const existing = await prisma.tag.findMany({
    select: { id: true, name: true, nameEn: true, slug: true, slugEn: true },
  })

  const byId = new Map(existing.map((t) => [Number(t.id), t]))
  const byKey = new Map()
  const usedName = new Set()
  const usedSlug = new Set()
  const usedSlugEn = new Set()

  for (const t of existing) {
    usedName.add(normalizeToken(t.name))
    usedSlug.add(normalizeToken(t.slug))
    if (t.slugEn) usedSlugEn.add(normalizeToken(t.slugEn))
    for (const key of collectTagKeys(t)) byKey.set(key, t)
  }

  const connectIds = []
  const seenIds = new Set()

  for (const input of parsed) {
    let found = null

    if (input.id > 0) {
      found = byId.get(input.id) || null
    }

    if (!found) {
      const inputKeys = collectTagKeys(input)
      found = inputKeys.map((k) => byKey.get(k)).find(Boolean) || null
    }

    if (!found) {
      const baseName = firstNonEmpty(input.name, input.nameEn, input.slug, 'tag')
      const baseNameEn = firstNonEmpty(input.nameEn, input.name, baseName)
      const baseSlug = firstNonEmpty(input.slug, slugify(baseNameEn), slugify(baseName), 'tag')
      const baseSlugEn = firstNonEmpty(input.slugEn, slugify(baseNameEn), slugify(baseName), '')

      const uniqueName = makeUniqueValue(baseName, usedName, 'tag')
      usedName.add(normalizeToken(uniqueName))

      const uniqueSlug = makeUniqueValue(baseSlug, usedSlug, 'tag')
      usedSlug.add(normalizeToken(uniqueSlug))

      const uniqueSlugEn = baseSlugEn ? makeUniqueValue(baseSlugEn, usedSlugEn, '') : ''
      if (uniqueSlugEn) usedSlugEn.add(normalizeToken(uniqueSlugEn))

      try {
        found = await prisma.tag.create({
          data: {
            name: uniqueName,
            nameEn: baseNameEn,
            slug: uniqueSlug,
            slugEn: uniqueSlugEn || null,
          },
          select: { id: true, name: true, nameEn: true, slug: true, slugEn: true },
        })
      } catch {
        const fallback = await prisma.tag.findFirst({
          where: {
            OR: [
              { slug: uniqueSlug },
              { name: uniqueName },
            ],
          },
          select: { id: true, name: true, nameEn: true, slug: true, slugEn: true },
        })
        found = fallback || null
      }

      if (found) {
        byId.set(Number(found.id), found)
        for (const key of collectTagKeys(found)) byKey.set(key, found)
      }
    }

    const foundId = Number(found?.id || 0)
    if (foundId > 0 && !seenIds.has(foundId)) {
      seenIds.add(foundId)
      connectIds.push(foundId)
    }
  }

  return connectIds
}

// ──────────────────── EXTRACT + RECOMPRESS ────────────────────

async function extractInnerArchives(folderPath) {
  const archives = getAllFiles(folderPath).filter(f => ARCHIVE_EXTS.includes(path.extname(f).toLowerCase()) && !isAppleDouble(f))
  for (const arc of archives) {
    try {
      const extraction = await extractArchiveWithFallback(arc, path.dirname(arc))
      fs.unlinkSync(arc)
      console.log(`[BATCH][EXTRACT] OK ${path.basename(arc)} (tool=${extraction.tool})`)
    } catch (e) { console.error(`[BATCH][EXTRACT] Error ${path.basename(arc)}: ${e.message}`) }
  }
}

// Empaquetado final en 7z (LZMA2) nivel 3. Antes era ZIP sin compresión (-mx0): lo subido ocupaba
// de media 2,3 veces el original y llenaba las cuentas MEGA. Prueba del 20-nov-2026 con 1,18 GB
// extraídos: ZIP -mx0 1.179 MB en 2 s · 7z -mx3 523 MB en 72 s (4 hilos).
const ARCHIVE_EXT = '7z'
const ARCHIVE_COMPRESS_THREADS = 4               // hilos de 7z; deja libres núcleos para web, API y MySQL
const ARCHIVE_COMPRESS_MS_PER_GB = 3 * 60 * 1000 // margen por GB extraído (medido ~1 min/GB)
const ARCHIVE_COMPRESS_MIN_TIMEOUT_MS = 10 * 60 * 1000

function folderSizeBytes(folderPath) {
  return getAllFiles(folderPath).reduce((sum, f) => {
    try { return sum + fs.statSync(f).size } catch { return sum }
  }, 0)
}

function stagingArchivePathFor(slug) {
  return path.join(STAGING_DIR, `${slug}.${ARCHIVE_EXT}`)
}

async function recompressFolder(folderPath, outputPath, folderBytes = folderSizeBytes(folderPath)) {
  fs.mkdirSync(STAGING_DIR, { recursive: true })
  // 7z "a" añade a un archivo existente: se parte siempre de cero.
  if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)

  const gb = folderBytes / (1024 ** 3)
  const timeoutMs = Math.max(ARCHIVE_COMPRESS_MIN_TIMEOUT_MS, Math.ceil(gb) * ARCHIVE_COMPRESS_MS_PER_GB)
  const startedAt = Date.now()
  await run7z(
    ['a', `-t${ARCHIVE_EXT}`, outputPath, path.join(folderPath, '*'), '-r', '-mx3', `-mmt=${ARCHIVE_COMPRESS_THREADS}`],
    { timeoutMs },
  )

  const outMB = fs.statSync(outputPath).size / (1024 * 1024)
  const inMB = folderBytes / (1024 * 1024)
  const secs = Math.round((Date.now() - startedAt) / 1000)
  console.log(`[BATCH][RECOMPRESS] OK → ${path.basename(outputPath)} (${outMB.toFixed(1)} MB de ${inMB.toFixed(1)} MB extraídos, ${secs} s)`)
  return { outputPath, ext: ARCHIVE_EXT }
}

function getFileHash(filePath) {
  try {
    const buffer = fs.readFileSync(filePath)
    return crypto.createHash('sha256').update(buffer).digest('hex')
  } catch {
    return null
  }
}

class BatchQrReviewRequired extends Error {
  constructor(images) {
    super('Revisa los avisos de QR y texto de esta fila antes de confirmar.')
    this.images = images
  }
}

async function extractImages(folderPath, slug, item, qrReview) {
  const allImages = getAllFiles(folderPath).filter(f => IMAGE_EXTS.includes(path.extname(f).toLowerCase()) && !isAppleDouble(f))
  const saved = []
  if (!allImages.length) return saved

  const excluded = qrReview?.exclusions || []
  const excludedPaths = new Set(excluded.map(image => image.path))
  const excludedHashes = new Set(excluded.map(image => image.sha256).filter(Boolean))
  const seenHashes = new Set()
  const images = []
  const preferred = qrReview?.cover && path.resolve(UPLOADS_DIR, qrReview.cover)
  for (const img of coverFirst(allImages, preferred)) {
    const relative = path.relative(UPLOADS_DIR, img).split(path.sep).join('/')
    if (excludedPaths.has(relative)) continue
    const hash = getFileHash(img)
    if (excludedHashes.has(hash)) continue
    if (hash) {
      if (seenHashes.has(hash)) {
        console.log(`[BATCH][IMG][DEDUPE] Omitiendo imagen duplicada: ${path.basename(img)}`)
        continue
      }
      seenHashes.add(hash)
    }
    images.push(img)
  }

  if (!images.length) return saved

  const plans = new Map()
  if (qrReview) {
    const reviewedImages = new Map(qrReview.images.map(image => [image.path, image]))
    const lateFindings = []
    for (const file of images) {
      const relative = path.relative(UPLOADS_DIR, file).split(path.sep).join('/')
      const source = await fs.promises.readFile(file)
      const sha256 = crypto.createHash('sha256').update(source).digest('hex')
      const review = reviewedImages.get(relative)
      if (review) {
        if (review.fingerprint.sha256 !== sha256) throw new BatchQrReviewRequired()
        plans.set(file, { sha256, review })
        continue
      }
      // Los lotes ya confirmados con el detector QR mantienen el análisis que aprobaron.
      const discovered = await (qrReview.textScanned ? inspectBatchPhotoImage : inspectBatchQrImage)(source)
      const findings = discovered.findings.map(finding => ({ ...finding, decision: 'blur' }))
      if (findings.some(finding => finding.kind !== 'decoded') ||
          riskFor({ ...discovered, findings }, images.length === 1)) lateFindings.push(relative)
      plans.set(file, { sha256, review: { ...discovered, findings } })
    }

    if (lateFindings.length) {
      throw new BatchQrReviewRequired([...new Set([...(item.images || []), ...lateFindings])])
    }

  }

  // Misma estructura que el uploader: images/{slug}/ + images/{slug}/thumbs/
  const imgDir = path.join(IMAGES_DIR, slug)
  const thumbsDir = path.join(imgDir, 'thumbs')
  fs.mkdirSync(imgDir, { recursive: true })
  fs.mkdirSync(thumbsDir, { recursive: true })

  // Convertir a WebP igual que el uploader (700px max, quality 80)
  for (let i = 0; i < images.length; i++) {
    const outName = `${Date.now()}_${i}.webp`
    const dest = path.join(imgDir, outName)
    try {
      const plan = plans.get(images[i])
      let source = images[i]
      if (plan) {
        source = await fs.promises.readFile(images[i])
        if (crypto.createHash('sha256').update(source).digest('hex') !== plan.sha256) {
          throw new BatchQrReviewRequired()
        }
        source = await blurBatchQrImage(source, plan.review) || source
      }
      await sharp(source)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .webp({ quality: 80, effort: 6 })
        .toFile(dest)
      saved.push(path.relative(UPLOADS_DIR, dest).replace(/\\/g, '/'))
    } catch (e) {
      // Si el desenfoque falla, la foto con el QR no llega a la galería.
      if (e instanceof BatchQrReviewRequired || plans.get(images[i])?.review.findings.some(finding => finding.decision === 'blur')) {
        for (const file of saved) await fs.promises.unlink(path.join(UPLOADS_DIR, file)).catch(() => {})
        await fs.promises.unlink(dest).catch(() => {})
        throw e
      }
      console.warn('[BATCH][IMG] Error procesando', images[i], e.message)
    }
  }

  // Generar thumbnails (primeras 2 imágenes, 400x400) igual que el uploader
  for (let i = 0; i < Math.min(2, saved.length); i++) {
    const src = path.join(UPLOADS_DIR, saved[i])
    const out = path.join(thumbsDir, `thumb_${i + 1}.webp`)
    try {
      await sharp(src)
        .resize(400, 400, { fit: 'inside' })
        .webp({ quality: 65, effort: 6 })
        .toFile(out)
    } catch {}
  }

  console.log(`[BATCH][IMG] ${saved.length} imágenes convertidas a WebP para ${slug}`)
  return saved
}

// ──────────────────── MEGA UPLOAD (con stall retry) ────────────────────

async function uploadToAccountWithRetry({ archivePath, slug, account, role, onProgress }) {
  const creds = account.credentials
  if (!creds) throw new Error(`Sin credenciales para account=${account.id}`)
  const payload = decryptToJson(creds.encData, creds.encIv, creds.encTag)
  const remoteBase = (account.baseFolder || '/').replace(/\\/g, '/')
  const remotePath = path.posix.join(remoteBase, slug)
  const itemIdCtx = Number(account.__batchItemId || 0)
  const ctx = `batch-${role} item=${itemIdCtx || '-'} accId=${account.id} alias=${account.alias || '--'}`
  const accountIdNum = Number(account.id) || 0
  if (!fs.existsSync(archivePath)) throw new Error('Local archive not found: ' + archivePath)
  const archiveSizeMb = fs.statSync(archivePath).size / (1024 * 1024)
  let publicLink = null
  const triedProxyUrls = new Set()
  let lastProxyUrl = preferredProxyByAccountId.get(accountIdNum) || ''
  const accountSwitching = activeMegaSessionAccountId > 0 && activeMegaSessionAccountId !== accountIdNum
  let forceReloginNextAttempt = false
  let forceSkipLastProxy = false
  let proxyAttempt = 0

  for (let attempt = 1; attempt <= MAX_STALL_RETRIES; attempt++) {
    try {
      if (hasBatchStopRequest(account.__batchItemId)) {
        throw new Error('BATCH_STOP_REQUESTED')
      }

      const manualSwitchRequested = consumeBatchProxySwitchRequest(account.__batchItemId)
      if (manualSwitchRequested && lastProxyUrl) {
        triedProxyUrls.add(lastProxyUrl)
      }

      const usedMb = toSafeNumber(account.storageUsedMB, 0)
      const sessionUploadedMb = getSessionUploadedMb(accountIdNum)
      const projectedMb = usedMb + sessionUploadedMb + archiveSizeMb
      const accountLimitMb = batchAccountLimitMb(account.storageTotalMB)
      if (projectedMb > accountLimitMb) {
        throw new Error(
          `ACCOUNT_STORAGE_LIMIT_REACHED_${Math.floor(accountLimitMb)}MB accId=${account.id} role=${role} used=${usedMb.toFixed(2)}MB session=${sessionUploadedMb.toFixed(2)}MB incoming=${archiveSizeMb.toFixed(2)}MB projected=${projectedMb.toFixed(2)}MB`
        )
      }

      await withMegaLock(async () => {
        let picked = null
        const shouldReuseLastProxy = Boolean(
          lastProxyUrl
          && attempt === 1
          && !forceSkipLastProxy
          && !manualSwitchRequested
          && !(accountSwitching && activeMegaProxyUrl && lastProxyUrl === activeMegaProxyUrl)
        )
        if (shouldReuseLastProxy) {
          for (let i = 0; i < 50; i++) {
            const p = getStickyProxyForAccount(account, i)
            if (p && p.proxyUrl === lastProxyUrl) {
              picked = p
              proxyAttempt = i
              break
            }
          }
          if (!picked) {
            picked = getStickyProxyForAccount(account, proxyAttempt)
          }
          if (picked?.proxyUrl) {
            console.log(`[BATCH][PROXY][REUSE] ${picked.proxyUrl} ${ctx}`)
          }
        } else {
          if (attempt > 1 || forceSkipLastProxy || manualSwitchRequested) {
            proxyAttempt++
          }
          picked = getStickyProxyForAccount(account, proxyAttempt)
        }

        if (!picked?.proxyUrl) {
          throw new Error('PROXY_REQUIRED_NO_VALID_PROXY')
        }

        const proxyResult = await applyMegaProxy(picked, { ctx, timeoutMs: 15000, clearOnFail: false })
        if (!proxyResult?.enabled) {
          throw new Error(`PROXY_REQUIRED_APPLY_FAIL: ${proxyResult?.error || 'unknown'}`)
        }
        triedProxyUrls.add(picked.proxyUrl)
        lastProxyUrl = picked.proxyUrl
        activeMegaProxyUrl = picked.proxyUrl
        preferredProxyByAccountId.set(accountIdNum, picked.proxyUrl)
        console.log(`[BATCH][PROXY][OK] ${picked.proxyUrl} ${ctx}`)

        let cancelUploadNow = null
        registerActiveBatchUpload(account.__batchItemId, {
          phase: role,
          accountId: account.id,
          proxyUrl: picked.proxyUrl,
          cancel: () => {
            if (typeof cancelUploadNow === 'function') cancelUploadNow()
          },
        })
        updateActiveBatchUpload(account.__batchItemId, { proxyUrl: picked.proxyUrl })

        if (forceReloginNextAttempt) {
          try { await megaLogoutSafe(`STALL_RECOVERY acc ${account.id} ${ctx}`) } catch {}
          activeMegaSessionAccountId = 0
        }

        await ensureMegaSessionForAccount(payload, account.id, ctx, { forceRelogin: forceReloginNextAttempt })

        // Garantía de espacio: con la sesión ya abierta se lee el uso REAL en MEGA antes de subir.
        // El dato guardado puede estar viejo (cuentas que figuran vacías y no lo están).
        const live = await readLiveStorageInSession(account.id, ctx)
        if (!live) throw new Error(`MEGA_DF_UNAVAILABLE: no se pudo leer el espacio real accId=${account.id}; no se sube a ciegas`)
        account.storageUsedMB = live.storageUsedMB
        account.storageTotalMB = live.storageTotalMB
        const liveLimitMb = batchAccountLimitMb(live.storageTotalMB)
        if (live.storageUsedMB + archiveSizeMb > liveLimitMb) {
          throw new Error(
            `ACCOUNT_STORAGE_LIMIT_REACHED_${Math.floor(liveLimitMb)}MB (real) accId=${account.id} role=${role} used=${live.storageUsedMB.toFixed(2)}MB incoming=${archiveSizeMb.toFixed(2)}MB total=${live.storageTotalMB}MB`
          )
        }

        await assertMegaAccount(prisma, runCmd, account.id)
        await safeMkdir(remotePath)
        forceReloginNextAttempt = false
        forceSkipLastProxy = false

        console.log(`[BATCH][UPLOAD][${role.toUpperCase()}] attempt=${attempt} ${path.basename(archivePath)} → ${remotePath}`)

        await megaPutWithStall({
          srcPath: archivePath,
          remotePath,
          logPrefix: `batch-${role} item=${itemIdCtx || '-'} accId=${account.id} attempt=${attempt}`,
          stallTimeoutMs: STALL_TIMEOUT_MS,
          onProgress,
          shouldAbort: () => hasBatchProxySwitchRequest(account.__batchItemId) || hasBatchStopRequest(account.__batchItemId),
          onRegisterCancel: (cancelFn) => { cancelUploadNow = cancelFn },
          isLastAttempt: attempt === MAX_STALL_RETRIES,
        })

        await assertMegaAccount(prisma, runCmd, account.id)
        // Link público solo en role=main
        if (role === 'main') {
          try {
            const remoteFile = path.posix.join(remotePath, path.basename(archivePath))
            publicLink = await megaExportLink(remoteFile)
            if (publicLink) console.log(`[BATCH][LINK] ${publicLink}`)
          } catch (e) { console.warn(`[BATCH][EXPORT] warn: ${e.message}`) }
        }

        clearActiveBatchUpload(account.__batchItemId)
      }, `BATCH-${role.toUpperCase()}-${account.id}`)

      console.log(`[BATCH][${role.toUpperCase()}][OK] accId=${account.id}`)
      registerSessionUploadedMb(accountIdNum, archiveSizeMb)
      return publicLink  // éxito → salir del retry loop

    } catch (e) {
      clearActiveBatchUpload(account.__batchItemId)
      const msg = String(e?.message || e)
      console.error(`[BATCH][${role.toUpperCase()}][FAIL] attempt=${attempt}/${MAX_STALL_RETRIES} accId=${account.id}: ${msg}`)
      if (isMegaHttpsError(e)) throw e
      if (/BATCH_STOP_REQUESTED/i.test(msg)) {
        throw new Error('BATCH_STOP_REQUESTED')
      }
      // Storage limit es condición permanente — reintentar no sirve de nada
      if (/ACCOUNT_STORAGE_LIMIT_REACHED/i.test(msg)) {
        console.warn(`[BATCH][${role.toUpperCase()}] Storage limit reached, skipping retries accId=${account.id}`)
        preferredProxyByAccountId.delete(accountIdNum)
        throw e
      }
      if (/FORCE_PROXY_SWITCH_REQUESTED/i.test(msg)) {
        // Reintento inmediato, sin consumir cupo por acción manual de "otro proxy".
        attempt -= 1
        forceSkipLastProxy = true
        forceReloginNextAttempt = true
        await sleep(350)
        continue
      }

      const looksLikeStall = /MEGA_PUT_STALL_TIMEOUT|timeout after|mega-put exited|SLOW_UPLOAD_TIMEOUT_ROTATE_PROXY/i.test(msg)
      if (looksLikeStall && lastProxyUrl) {
        triedProxyUrls.add(lastProxyUrl)
        forceSkipLastProxy = true
        forceReloginNextAttempt = true
        console.warn(`[BATCH][${role.toUpperCase()}][RECOVERY] stall/timeout/slow detectado, forzando logout+relogin+proxy-rotate accId=${account.id}`)
      }

      // "Already logged in" → stale session, force logout+relogin on next attempt
      const looksAlreadyLoggedIn = /already logged in/i.test(msg)
      if (looksAlreadyLoggedIn) {
        forceReloginNextAttempt = true
        activeMegaSessionAccountId = 0 // reset tracker so ensureMegaSession does full logout→login
        console.warn(`[BATCH][${role.toUpperCase()}][RECOVERY] 'Already logged in' detectado, forzando logout+relogin accId=${account.id}`)
        // Se cierra la sesión al reintentar, con el bloqueo adquirido.
      }

      if (attempt >= MAX_STALL_RETRIES) {
        preferredProxyByAccountId.delete(accountIdNum)
        throw e
      }
      // Espera antes de reintentar
      await sleep(5000)
    }
  }
}

// ──────────────────── CREAR ASSET EN BD (idéntico al uploader) ────────────────────

async function createAssetRecord({ itemId, slug, title, titleEn, description, descriptionEn, archiveName, images, account, megaLink, sizeBytes, tags, categories }) {
  const fullTitle = await ensureUniqueAssetTitle(title)
  const fullTitleEn = ensurePrefixedTitle(titleEn || title)
  const archiveSizeB = BigInt(sizeBytes || 0)
  const rawDescriptionEs = String(description || '').trim()
  const rawDescriptionEn = String(descriptionEn || '').trim()
  const descriptionEs = cleanDescription(rawDescriptionEs)
  const descriptionEnSafe = cleanDescription(rawDescriptionEn)

  const data = {
    title: fullTitle,
    titleEn: fullTitleEn,
    description: descriptionEs || descriptionEnSafe || null,
    descriptionEn: descriptionEnSafe || descriptionEs || null,
    slug,
    archiveName,
    archiveSizeB,
    fileSizeB: archiveSizeB,
    images: images || [],
    status: 'PUBLISHED',
    megaLink: megaLink || null,
    megaLinkAlive: !!megaLink,
    megaLinkCheckedAt: megaLink ? new Date() : null,
    accountId: account.id,
    isPremium: true,
  }

  // Conectar categorías/tags con relaciones si se enviaron
  if (Array.isArray(categories) && categories.length > 0) {
    data.categories = { connect: categories.map(c => ({ id: typeof c === 'object' ? c.id : Number(c) })).filter(c => c.id) }
  }
  if (Array.isArray(tags) && tags.length > 0) {
    const tagIds = await resolveTagConnectIds(tags)
    if (tagIds.length > 0) {
      data.tags = { connect: tagIds.map((id) => ({ id })) }
    }
  }

  const asset = await prisma.$transaction(async tx => {
    const created = await tx.asset.create({ data })
    await batchTransition(tx, [itemId], 'PUBLISHED', created.id)
    return created
  })
  console.log(`[BATCH][ASSET] Creado id=${asset.id} slug=${slug} title="${fullTitle}"`)
  return asset
}

// ──────────────────── MAIN PHASE (PREPARAR + SUBIR MAIN + CREAR ASSET) ────────────────────

async function prepareItemForMain(item, updateItem, artifacts = {}) {
  const batchFolder = await prisma.batchImport.findUnique({ where: { id: item.batchId } })
  // Resolver ruta: buscar primero en batch_imports (SCP), luego en telegram_downloads_organized
  let folderPath = path.join(BATCH_DIR, batchFolder?.folderName || '', item.folderName)
  if (!fs.existsSync(folderPath)) {
    const altPath = path.join(TELEGRAM_DIR, batchFolder?.folderName || '', item.folderName)
    if (fs.existsSync(altPath)) folderPath = altPath
    else folderPath = telegramFolderFromPhotos(TELEGRAM_DIR, batchFolder?.folderName, item) || folderPath
  }
  const friendlyName = item.title || item.folderName || `item-${item.id}`
  const titleForSlug = ensurePrefixedTitle(friendlyName)
  const baseSlug = safeSlugLikeUploader(titleForSlug) || slugify(item.folderName || friendlyName)
  const slug = await uniqueSlug(baseSlug)

  console.log(`\n${'='.repeat(60)}`)
  console.log(`[BATCH][MAIN] Procesando item #${item.id}: ${friendlyName} → slug="${slug}"`)
  console.log(`${'='.repeat(60)}\n`)

  if (!fs.existsSync(folderPath)) throw new Error(`Carpeta no encontrada: ${folderPath}`)
  if (!item.targetAccount) throw new Error('No tiene cuenta MEGA asignada')

  let mainAccount = await prisma.megaAccount.findUnique({
    where: { id: item.targetAccount },
    include: {
      credentials: true,
      backups: { include: { backupAccount: { include: { credentials: true } } } },
    },
  })
  if (!mainAccount) throw new Error(`Cuenta MEGA id=${item.targetAccount} no encontrada`)

  let backupAccounts = (mainAccount.backups || [])
    .map((b) => b.backupAccount)
    .filter((b) => b && b.type === 'backup')

  // Las filas confirmadas antes de incorporar QR conservan su subida.
  const needsQrReview = await batchQrReviewRequired(item)
  const qrReview = needsQrReview ? await getValidatedBatchQrReview(item) : null
  if (qrReview && qrReview.status !== 'ready') throw new BatchQrReviewRequired()

  await updateItem({ error: 'Extrayendo archivos internos...', mainStatus: 'EXTRACTING' })
  await extractInnerArchives(folderPath)

  await updateItem({ error: 'Procesando imágenes...' })
  const imagePaths = await extractImages(folderPath, slug, item, qrReview)

  // El marcador va antes de comprimir: si el backend se reinicia a mitad (tarda minutos),
  // el arranque borra el .7z a medio hacer.
  const stagingArchivePath = stagingArchivePathFor(slug)
  artifacts.stagingPath = stagingArchivePath
  writeInProgressMarker(item.id, artifacts)
  const folderBytes = folderSizeBytes(folderPath)
  const estimatedMin = Math.max(1, Math.ceil(folderBytes / (1024 ** 3)))
  await updateItem({ error: `Comprimiendo archivo final (7z, ~${estimatedMin} min)...`, mainStatus: 'COMPRESSING' })
  const packed = await recompressFolder(folderPath, stagingArchivePath, folderBytes)
  const archiveSizeBytes = fs.statSync(stagingArchivePath).size

  // -- SMART AUTO DISTRIBUTION: reasignación en bloque con validación de backups --
  const archiveSizeMb = archiveSizeBytes / (1024 * 1024)
  const usedMb = toSafeNumber(mainAccount.storageUsedMB, 0)
  const sessionUploadedMb = getSessionUploadedMb(mainAccount.id)
  const projectedMb = usedMb + sessionUploadedMb + archiveSizeMb

  // Los backups activos de la cuenta original también deben admitir el archivo antes de subir nada
  const originalActiveBackups = backupAccounts.filter(isActiveBatchBackup)
  const originalBackupsFit = originalActiveBackups.every((backup) => batchAccountFits(backup, archiveSizeMb))

  if (projectedMb > batchAccountLimitMb(mainAccount.storageTotalMB) || !originalBackupsFit) {
    const originalAccountId = item.targetAccount
    console.warn(`[BATCH][MAIN] Cuenta original ${originalAccountId} sin espacio en main o backup (Proyectado main: ${projectedMb.toFixed(2)} MB). Buscando alternativa con backups saludables...`)

    // Buscar TODOS los items pendientes de la misma cuenta para reasignar en bloque
    const remainingItems = await prisma.batchImportItem.findMany({
      where: {
        targetAccount: originalAccountId,
        status: 'QUEUED',
        id: { not: item.id },
      },
      select: { id: true, pesoMB: true },
    })
    const totalRemainingMb = archiveSizeMb + remainingItems.reduce((sum, i) => sum + toSafeNumber(i.pesoMB, 0), 0)

    // Buscar cuentas alternativas que tengan espacio en MAIN y en al menos 1 BACKUP vinculado
    const candidates = await prisma.megaAccount.findMany({
      where: { type: 'main', status: 'CONNECTED', suspended: false, ignoreInUploadBatch: false },
      include: {
        credentials: true,
        backups: { include: { backupAccount: { include: { credentials: true } } } },
      },
    })

    // Intento 1: Reasignar en bloque toda la cola restante
    let accountsWithSpace = candidates
      .map(acc => {
        const u = toSafeNumber(acc.storageUsedMB, 0)
        const s = getSessionUploadedMb(acc.id)
        const mainProjected = u + s + totalRemainingMb

        // Validar que al menos 1 backup vinculado tenga espacio
        const linkedBackups = (acc.backups || []).map(b => b.backupAccount).filter(b => b && b.type === 'backup')
        const hasHealthyBackup = batchBackupsFit(linkedBackups, totalRemainingMb)

        return { acc, mainProjected, hasHealthyBackup, backupCount: linkedBackups.length }
      })
      .filter(x => x.mainProjected <= batchAccountLimitMb(x.acc.storageTotalMB) && x.hasHealthyBackup)

    if (accountsWithSpace.length > 0) {
      // Priorizar la que tenga más espacio libre (menor projected)
      accountsWithSpace.sort((a, b) => a.mainProjected - b.mainProjected)
      const newAccount = accountsWithSpace[0].acc

      // Reasignar TODOS los items pendientes de la cuenta original en bloque
      const allItemIds = [item.id, ...remainingItems.map(i => i.id)]
      await prisma.batchImportItem.updateMany({
        where: { id: { in: allItemIds } },
        data: { targetAccount: newAccount.id },
      })

      console.log(`[BATCH][MAIN][BULK_REASSIGN] ${allItemIds.length} items reasignados: cuenta ${originalAccountId} → ${newAccount.id} (${newAccount.alias}) | totalMB=${totalRemainingMb.toFixed(2)}`)

      item.targetAccount = newAccount.id
      mainAccount = newAccount
      backupAccounts = (mainAccount.backups || []).map((b) => b.backupAccount).filter((b) => b && b.type === 'backup')
    } else {
      // FALLBACK: Si no caben todos juntos (o supera el límite de una sola cuenta), reasignar INDIVIDUALMENTE solo el item actual
      console.warn(`[BATCH][MAIN] La cola restante (${totalRemainingMb.toFixed(2)} MB) no cabe en ninguna cuenta. Reasignando únicamente el item actual #${item.id} (${archiveSizeMb.toFixed(2)} MB)...`)

      let accountsWithSpaceSingle = candidates
        .map(acc => {
          const u = toSafeNumber(acc.storageUsedMB, 0)
          const s = getSessionUploadedMb(acc.id)
          const mainProjected = u + s + archiveSizeMb

          // Validar que al menos 1 backup vinculado tenga espacio
          const linkedBackups = (acc.backups || []).map(b => b.backupAccount).filter(b => b && b.type === 'backup')
          const hasHealthyBackup = batchBackupsFit(linkedBackups, archiveSizeMb)

          return { acc, mainProjected, hasHealthyBackup, backupCount: linkedBackups.length }
        })
        .filter(x => x.mainProjected <= batchAccountLimitMb(x.acc.storageTotalMB) && x.hasHealthyBackup)

      if (accountsWithSpaceSingle.length > 0) {
        accountsWithSpaceSingle.sort((a, b) => a.mainProjected - b.mainProjected)
        const newAccount = accountsWithSpaceSingle[0].acc

        // Reasignar SOLO el item actual
        await prisma.batchImportItem.update({
          where: { id: item.id },
          data: { targetAccount: newAccount.id },
        })

        console.log(`[BATCH][MAIN][SINGLE_REASSIGN] Item #${item.id} reasignado individualmente: cuenta ${originalAccountId} → ${newAccount.id} (${newAccount.alias}) | MB=${archiveSizeMb.toFixed(2)}`)

        item.targetAccount = newAccount.id
        mainAccount = newAccount
        backupAccounts = (mainAccount.backups || []).map((b) => b.backupAccount).filter((b) => b && b.type === 'backup')
      } else {
        throw new Error(
          `NO_ACCOUNTS_WITH_SPACE_AND_HEALTHY_BACKUPS: cuenta original ${originalAccountId} llena. ` +
          `Necesita ${archiveSizeMb.toFixed(2)}MB para este item en main + backup. ` +
          `No hay cuentas alternativas con espacio suficiente y backups saludables.`
        )
      }
    }
  }
  // -- END SMART AUTO DISTRIBUTION --

  const archDir = path.join(ARCHIVES_DIR, slug)
  fs.mkdirSync(archDir, { recursive: true })
  const finalArchivePath = path.join(archDir, `${slug}.${packed.ext}`)
  try {
    fs.renameSync(stagingArchivePath, finalArchivePath)
  } catch (e) {
    if (e.code !== 'EXDEV') throw e
    fs.copyFileSync(stagingArchivePath, finalArchivePath) // otra partición: copiar y borrar
    fs.unlinkSync(stagingArchivePath)
  }
  artifacts.finalPath = finalArchivePath
  writeInProgressMarker(item.id, artifacts)
  const archiveName = path.relative(ARCHIVES_DIR, finalArchivePath).replace(/\\/g, '/')

  return {
    folderPath,
    friendlyName,
    slug,
    imagePaths,
    archiveSizeBytes,
    archiveName,
    stagingArchivePath,
    finalArchivePath,
    mainAccount,
    backupAccounts,
  }
}

async function processMainQueueItem(item) {
  // Cancelar auto-logout pendiente para que MEGAcmd no muera durante preparación
  cancelPendingAutoLogout()
  const updateItem = (data) => prisma.batchImportItem.update({ where: { id: item.id }, data })

  await updateItem({
    status: 'PROCESSING',
    mainStatus: 'PENDING',
    backupStatus: 'PENDING',
    mainProgress: 0,
    error: 'Iniciando fase MAIN...',
  })

  let ctx = null
  const artifacts = {} // staging/archives creados por esta fase (para limpiarlos si falla)

  try {
    ctx = await prepareItemForMain(item, updateItem, artifacts)

    await updateItem({ error: 'Subiendo a MEGA (Main)...', mainStatus: 'UPLOADING', mainProgress: 0 })
    const logMainProgress = createProgressLogger(`item=${item.id} role=MAIN acc=${ctx.mainAccount.id}`)
    const megaLink = await uploadToAccountWithRetry({
      archivePath: ctx.finalArchivePath,
      slug: ctx.slug,
      account: { ...ctx.mainAccount, __batchItemId: item.id },
      role: 'main',
      onProgress: async (pct) => {
        logMainProgress(pct)
        try { await updateItem({ mainProgress: Math.round(pct) }) } catch {}
      },
    })

    await updateItem({ mainStatus: 'OK', mainProgress: 100, error: 'Actualizando espacio de cuenta...' })
    const refreshedMain = await refreshMainAccountStorageMetrics(ctx.mainAccount, `item=${item.id}`)
    if (refreshedMain) {
      ctx.mainAccount.storageUsedMB = Number(refreshedMain.storageUsedMB || ctx.mainAccount.storageUsedMB || 0)
      ctx.mainAccount.storageTotalMB = Number(refreshedMain.storageTotalMB || ctx.mainAccount.storageTotalMB || 0)
    }
    await updateItem({ mainStatus: 'OK', mainProgress: 100, error: 'Guardando en base de datos...' })

    const asset = await createAssetRecord({
      itemId: item.id,
      slug: ctx.slug,
      title: item.title || ctx.friendlyName,
      titleEn: item.titleEn || item.title || ctx.friendlyName,
      description: item.description,
      descriptionEn: item.descriptionEn,
      archiveName: ctx.archiveName,
      images: ctx.imagePaths,
      account: ctx.mainAccount,
      megaLink,
      sizeBytes: ctx.archiveSizeBytes,
      tags: item.tags,
      categories: item.categories,
    })

    qdrantMultimodalService.upsertAssetMultimodalVector(asset.id).catch(err => console.error('[QDRANT][BATCH] Error generando vector multimodal:', err));

    const hasBackups = ctx.backupAccounts.length > 0
    await updateItem({
      status: 'COMPLETED',
      error: hasBackups ? 'Main completado. Pendiente fase BACKUP...' : null,
      createdAssetId: asset.id,
      archiveFile: path.basename(ctx.finalArchivePath),
      backupStatus: hasBackups ? 'PENDING' : 'N/A',
      mainStatus: 'OK',
      mainProgress: 100,
    })

    // Si no hay backups, el archivo local ya no es necesario tras MAIN.
    if (!hasBackups) {
      deleteLocalArchiveBestEffort(ctx.finalArchivePath, `item=${item.id} phase=main noBackups`)
    }

    try { if (fs.existsSync(ctx.stagingArchivePath)) fs.unlinkSync(ctx.stagingArchivePath) } catch {}
    try { if (fs.existsSync(ctx.folderPath)) fs.rmSync(ctx.folderPath, { recursive: true, force: true }) } catch {}
    console.log(`[BATCH][MAIN][OK] item=${item.id} asset=${asset.id}`)

    // ── AUTO-CLEANUP si no hay fase backup ──
    if (!hasBackups) {
      try {
        const batchRecord = await prisma.batchImport.findUnique({
          where: { id: item.batchId },
          select: { folderName: true },
        })
        const batchFolder = String(batchRecord?.folderName || '').trim()
        const itemFolder = String(item.folderName || '').trim()

        if (batchFolder && itemFolder) {
          for (const baseDir of [BATCH_DIR, TELEGRAM_DIR]) {
            const fp = path.join(baseDir, batchFolder, itemFolder)
            try {
              if (fs.existsSync(fp)) fs.rmSync(fp, { recursive: true, force: true })
            } catch {}
          }
        }

        await prisma.batchImportItem.delete({ where: { id: item.id } })
        console.log(`[BATCH][AUTO-CLEANUP] Item #${item.id} eliminado de BD (Main OK, sin backups)`)
      } catch (cleanupErr) {
        console.warn(`[BATCH][AUTO-CLEANUP] Error: ${cleanupErr.message}`)
      }
    }
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 500)
    const manualStop = /BATCH_STOP_REQUESTED/i.test(msg)

    if (err instanceof BatchQrReviewRequired) {
      const current = await updateItem({
        status: 'DRAFT',
        mainStatus: 'PENDING',
        backupStatus: 'PENDING',
        mainProgress: 0,
        error: msg,
        ...(err.images ? { images: err.images } : {}),
      })
      await queueBatchQrReview(current).catch(reviewError => {
        console.warn('[BATCH][QR] No se pudo preparar la revisión', item.id, reviewError.message)
      })
      cleanupMainArtifacts(artifacts, 'item=' + item.id + ' phase=main qr-review')
      return
    }

    if (manualStop) {
      await updateItem({
        status: 'DRAFT',
        mainStatus: 'PENDING',
        backupStatus: 'PENDING',
        mainProgress: 0,
        error: 'Detenido manualmente. Devuelto a borrador.',
      })
      clearBatchStopRequest(item.id)
      cleanupMainArtifacts(artifacts, `item=${item.id} phase=main manual-stop`)
      return
    }

    const accId = Number(ctx?.mainAccount?.id || item?.targetAccount || 0) || '-'
    const folderName = String(item?.folderName || '').trim() || '-'
    const slug = String(ctx?.slug || '').trim() || '-'
    const stackTop = String(err?.stack || '').split('\n').slice(0, 3).join(' | ').slice(0, 500)

    // ── CUENTA LLENA: marcar este item + todos los QUEUED de la misma cuenta como FAILED ──
    const isStorageFull = /ACCOUNT_STORAGE_LIMIT_REACHED|exceeded.*available storage/i.test(msg)
    if (isStorageFull && accId !== '-') {
      const storageLimitMsg = `Cuenta llena (accId=${accId}). Reasigna la cuenta y reintenta.`
      console.warn(`[BATCH][MAIN][STORAGE_FULL] item=${item.id} accId=${accId} — marcando items de esta cuenta como FAILED`)

      await updateItem({
        status: 'FAILED',
        mainStatus: 'ERROR',
        backupStatus: 'ERROR',
        error: storageLimitMsg,
      })

      // Marcar todos los demás items QUEUED asignados a la misma cuenta como FAILED
      try {
        const bulkResult = await prisma.batchImportItem.updateMany({
          where: {
            status: 'QUEUED',
            targetAccount: Number(accId),
            id: { not: item.id },
          },
          data: {
            status: 'FAILED',
            mainStatus: 'ERROR',
            backupStatus: 'ERROR',
            error: storageLimitMsg,
          },
        })
        if (bulkResult.count > 0) {
          console.warn(`[BATCH][MAIN][STORAGE_FULL] ${bulkResult.count} items adicionales de accId=${accId} marcados como FAILED`)
        }
      } catch (bulkErr) {
        console.error(`[BATCH][MAIN][STORAGE_FULL] Error marcando items en lote: ${bulkErr.message}`)
      }

      await notifyAutomation({
        title: `Cuenta MEGA llena (accId=${accId})`,
        body: `item=${item.id} folder=${folderName} — Todos los items asignados a esta cuenta fueron marcados como FAILED. Reasigna y reintenta.`,
        typeStatus: 'ERROR',
      })

      cleanupMainArtifacts(artifacts, `item=${item.id} phase=main storage-full`)
      return
    }

    console.error(`[BATCH][MAIN][FAIL] item=${item.id} acc=${accId} folder=${folderName} slug=${slug} err=${msg}`)
    if (stackTop) {
      console.error(`[BATCH][MAIN][ERROR_STACK] item=${item.id} ${stackTop}`)
    }
    await updateItem({
      status: 'FAILED',
      mainStatus: 'ERROR',
      backupStatus: 'ERROR',
      error: msg,
    })
    await notifyAutomation({
      title: `Batch MAIN falló (item #${item.id})`,
      body: `folder=${item.folderName || '-'} acc=${item.targetAccount || '-'} err=${msg}`,
      typeStatus: 'ERROR',
    })

    // Evita acumulación de archivos huérfanos (staging y /archives) si el MAIN falla.
    cleanupMainArtifacts(artifacts, `item=${item.id} phase=main failed`)
  } finally {
    clearInProgressMarker()
  }
}

// ──────────────────── BACKUP PHASE (SOLO REPLICACIÓN) ────────────────────

async function processBackupsForCompletedItem(item) {
  // Cancelar auto-logout pendiente para que MEGAcmd no muera durante preparación
  cancelPendingAutoLogout()
  const updateItem = (data) => prisma.batchImportItem.update({ where: { id: item.id }, data })

  try {
    if (hasBatchStopRequest(item.id)) throw new Error('BATCH_STOP_REQUESTED')

    if (!item.createdAssetId) throw new Error('createdAssetId faltante para fase backup')

    const asset = await prisma.asset.findUnique({
      where: { id: item.createdAssetId },
      select: {
        id: true,
        slug: true,
        title: true,
        accountId: true,
        archiveName: true,
      },
    })
    if (!asset) throw new Error(`Asset id=${item.createdAssetId} no encontrado`)

    const mainAccount = await prisma.megaAccount.findUnique({
      where: { id: asset.accountId },
      include: { backups: { include: { backupAccount: { include: { credentials: true } } } } },
    })
    if (!mainAccount) throw new Error(`Cuenta principal no encontrada para asset=${asset.id}`)

    const backupAccounts = (mainAccount.backups || [])
      .map((b) => b.backupAccount)
      .filter((b) => b && b.type === 'backup')

    if (!backupAccounts.length) {
      await updateItem({ backupStatus: 'N/A', status: 'COMPLETED', error: null })
      return
    }

    const archiveRel = String(asset.archiveName || '').replace(/^\/+/, '')
    const archivePath = archiveRel ? path.join(ARCHIVES_DIR, archiveRel) : ''
    if (!archivePath || !fs.existsSync(archivePath)) {
      throw new Error(`Archivo local no encontrado para backup: ${archiveRel || '(vacío)'}`)
    }

    await updateItem({ backupStatus: 'UPLOADING', error: 'Replicando a backups...' })

    const failedBackups = []
    for (const backup of backupAccounts) {
      if (hasBatchStopRequest(item.id)) throw new Error('BATCH_STOP_REQUESTED')
      try {
        const logBackupProgress = createProgressLogger(`item=${item.id} role=BACKUP acc=${backup.id}`)
        await uploadToAccountWithRetry({
          archivePath,
          slug: asset.slug,
          account: { ...backup, __batchItemId: item.id },
          role: 'backup',
          onProgress: (pct) => {
            logBackupProgress(pct)
          },
        })

        // Registrar/actualizar réplica en BD para que el sistema de restauración pueda encontrarla
        const remoteFolder = path.posix.join((backup.baseFolder || '/').replace(/\\/g, '/'), asset.slug)
        try {
          const existingReplica = await prisma.assetReplica.findFirst({
            where: { assetId: asset.id, accountId: backup.id },
          })
          if (!existingReplica) {
            await prisma.assetReplica.create({
              data: {
                assetId: asset.id,
                accountId: backup.id,
                status: 'COMPLETED',
                remotePath: remoteFolder,
                startedAt: new Date(),
                finishedAt: new Date(),
              },
            })
          } else {
            await prisma.assetReplica.update({
              where: { id: existingReplica.id },
              data: { status: 'COMPLETED', remotePath: remoteFolder, finishedAt: new Date() },
            })
          }
          console.log(`[BATCH][BACKUP][REPLICA] assetReplica registrada asset=${asset.id} backup=${backup.id}`)
        } catch (replicaErr) {
          console.warn(`[BATCH][BACKUP][REPLICA][WARN] No se pudo registrar réplica asset=${asset.id} backup=${backup.id}: ${replicaErr.message}`)
        }

        // Mantener storage de backups sincronizado tras cada transacción de subida.
        try {
          await refreshMainAccountStorageMetrics(backup, `item=${item.id} phase=backup acc=${backup.id}`)
        } catch {}
      } catch (e) {
        const msg = String(e?.message || e)
        failedBackups.push({ id: backup.id, alias: backup.alias || backup.email || `acc-${backup.id}`, error: msg })
      }
    }

    if (failedBackups.length > 0) {
      const summary = failedBackups
        .map((f) => `${f.alias}(${f.id})`) 
        .join(', ')

      // Main ya subió correctamente — NO marcar como FAILED, solo backup en error
      await updateItem({
        status: 'COMPLETED',
        backupStatus: 'ERROR',
        error: truncateText(`Main OK. Backups con fallo: ${summary}`, 500),
      })

      await notifyAutomation({
        title: `Batch BACKUP con fallos (item #${item.id})`,
        body: `asset=${asset.id} slug=${asset.slug} fallos=${failedBackups.length} cuentas=[${summary}] (Main OK, solo backup falló)`,
        typeStatus: 'WARNING',
      })

      // No borrar archivo local — se podría reintentar backup manualmente
      return
    }

    await updateItem({ backupStatus: 'OK', status: 'COMPLETED', error: null })

    // Tras completar BACKUPs, el archivo local puede eliminarse.
    deleteLocalArchiveBestEffort(archivePath, `item=${item.id} phase=backup completed`)

    console.log(`[BATCH][BACKUP][OK] item=${item.id} asset=${asset.id}`)

    // ── AUTO-CLEANUP: eliminar item completado de la BD y carpetas fuente ──
    try {
      const batchRecord = await prisma.batchImport.findUnique({
        where: { id: item.batchId },
        select: { folderName: true },
      })
      const batchFolder = String(batchRecord?.folderName || '').trim()
      const itemFolder = String(item.folderName || '').trim()

      if (batchFolder && itemFolder) {
        for (const baseDir of [BATCH_DIR, TELEGRAM_DIR]) {
          const folderPath = path.join(baseDir, batchFolder, itemFolder)
          try {
            if (fs.existsSync(folderPath)) {
              fs.rmSync(folderPath, { recursive: true, force: true })
              console.log(`[BATCH][AUTO-CLEANUP] Carpeta borrada: ${folderPath}`)
            }
          } catch (e) {
            console.warn(`[BATCH][AUTO-CLEANUP] Error borrando carpeta: ${e.message}`)
          }
        }
      }

      await prisma.batchImportItem.delete({ where: { id: item.id } })
      console.log(`[BATCH][AUTO-CLEANUP] Item #${item.id} eliminado de BD (Main+Backup OK)`)

      // Si el batch padre queda vacío, limpiar carpeta padre
      if (item.batchId && batchFolder) {
        const remaining = await prisma.batchImportItem.count({ where: { batchId: item.batchId } })
        if (remaining <= 0) {
          for (const baseDir of [BATCH_DIR, TELEGRAM_DIR]) {
            const parentPath = path.join(baseDir, batchFolder)
            try {
              if (fs.existsSync(parentPath) && fs.readdirSync(parentPath).length === 0) {
                fs.rmSync(parentPath, { recursive: true, force: true })
                console.log(`[BATCH][AUTO-CLEANUP] Carpeta batch vacía borrada: ${parentPath}`)
              }
            } catch {}
          }
        }
      }
    } catch (cleanupErr) {
      console.warn(`[BATCH][AUTO-CLEANUP] Error limpiando item #${item.id}: ${cleanupErr.message}`)
    }
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 500)
    const manualStop = /BATCH_STOP_REQUESTED/i.test(msg)

    if (manualStop) {
      await updateItem({
        status: 'DRAFT',
        mainStatus: 'OK',
        backupStatus: 'ERROR',
        error: 'Main ya subido. Backup detenido manualmente para identificar y reintentar.',
      })
      clearBatchStopRequest(item.id)
      return
    }

    console.error(`[BATCH][BACKUP][FAIL] item=${item.id}:`, msg)
    await updateItem({
      status: 'FAILED',
      backupStatus: 'ERROR',
      error: msg,
    })
    await notifyAutomation({
      title: `Batch BACKUP falló (item #${item.id})`,
      body: `asset=${item.createdAssetId || '-'} err=${msg}`,
      typeStatus: 'ERROR',
    })
  }
}

// ──────────────────── LOOP PRINCIPAL ────────────────────

export async function startBatchWorker() {
  console.log('[BatchWorker] ✅ Worker iniciado y monitoreando la cola...')
  for (const dir of [BATCH_DIR, STAGING_DIR, ARCHIVES_DIR, IMAGES_DIR]) {
    fs.mkdirSync(dir, { recursive: true })
  }
  await recoverInterruptedWork()

  while (true) {
    try {
      // Fase 1 prioritaria: terminar todos los MAIN antes de arrancar BACKUPS.
      let nextMainItem = null

      // Si hay sesión MAIN activa, drenar primero esa misma cuenta para evitar saltos de cuenta.
      if (Number(activeMegaSessionAccountId || 0) > 0) {
        nextMainItem = await prisma.batchImportItem.findFirst({
          where: {
            status: 'QUEUED',
            targetAccount: Number(activeMegaSessionAccountId),
          },
          orderBy: { createdAt: 'asc' },
        })
      }

      // Si no hay pendiente para la cuenta activa, escoger por orden de cuenta y luego antiguedad.
      if (!nextMainItem) {
        nextMainItem = await prisma.batchImportItem.findFirst({
          where: { status: 'QUEUED' },
          orderBy: [
            { targetAccount: 'asc' },
            { createdAt: 'asc' },
          ],
        })
      }

      if (nextMainItem) {
        // ── CIRCUIT BREAKER: verificar espacio en disco antes de procesar MAIN ──
        const diskTripped = await diskSpaceCircuitBreaker()
        if (diskTripped) {
          // Disco bajo: no procesar MAIN, saltar a backup para liberar espacio
          await sleep(3000)
          continue
        }
        await duringUpload('batch-main', () => processMainQueueItem(nextMainItem))
        await sleep(1500)
        continue
      }

      // Fase 2: cuando no quedan MAIN pendientes, correr BACKUPS de los que ya completaron MAIN.
      const nextBackupItem = await prisma.batchImportItem.findFirst({
        where: {
          status: 'COMPLETED',
          backupStatus: 'PENDING',
          createdAssetId: { not: null },
        },
        orderBy: { createdAt: 'asc' },
      })

      if (nextBackupItem) {
        await duringUpload('batch-backup', () => processBackupsForCompletedItem(nextBackupItem))
        await sleep(1500)
        continue
      }

      await sleep(POLL_INTERVAL_MS)
    } catch (err) {
      console.error('[BatchWorker] Error no controlado:', err.message)
      await sleep(POLL_INTERVAL_MS)
    }
  }
}
