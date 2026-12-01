import { PrismaClient } from '@prisma/client'
const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY;

async function validateCaptcha(token, remoteIp) {
  // Use global fetch if available (Node 18+). Otherwise try dynamic import of node-fetch.
  let fetchFn = (typeof fetch !== 'undefined') ? fetch : null;
  if (!fetchFn) {
    try {
      const mod = await import('node-fetch');
      fetchFn = mod.default || mod;
    } catch (err) {
      console.warn('[CAPTCHA] fetch not available and node-fetch could not be imported:', err?.message);
      return false;
    }
  }

  if (!RECAPTCHA_SECRET_KEY) {
    console.warn('[CAPTCHA] RECAPTCHA_SECRET_KEY not set in environment; skipping captcha check in non-production');
    // In production we should fail; in development allow reports to proceed so "reportes" are not blocked when env isn't set
    return process.env.NODE_ENV === 'production' ? false : true;
  }

  const params = new URLSearchParams();
  params.append('secret', RECAPTCHA_SECRET_KEY);
  params.append('response', token);
  if (remoteIp) params.append('remoteip', remoteIp);

  const res = await fetchFn('https://www.google.com/recaptcha/api/siteverify', {
    method: 'POST',
    body: params
  });
  const data = await res.json();
  console.log('[CAPTCHA]', data); // LOG para debug
  return Boolean(data?.success);
}

const prisma = new PrismaClient()

export const createBrokenReport = async (req, res) => {

  try {
    const assetId = Number.parseInt(req.params.id, 10)
    const note = String(req.body?.note || '').slice(0, 1000)
    if (!Number.isInteger(assetId) || assetId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_ASSET' })

    const captchaToken = req.body?.captchaToken;
    const ip = req.headers['x-forwarded-for']?.toString().split(',')[0]?.trim() || req.socket?.remoteAddress || ''
    // If RECAPTCHA_SECRET_KEY is configured, require a token and validate it.
    // If not configured (dev), allow reporting without a token.
    let captchaOk = true;
    if (RECAPTCHA_SECRET_KEY) {
      if (!captchaToken || !(await validateCaptcha(captchaToken, ip))) {
        captchaOk = false;
      }
    }
    if (!captchaOk) {
      return res.status(400).json({ ok: false, error: 'INVALID_CAPTCHA' });
    }
    const ua = req.headers['user-agent'] || ''

    const userId = req.user?.id || null;

    const created = await prisma.brokenReport.create({
      data: { assetId, note, status: 'NEW', ip, ua, userId },
      select: { id: true, assetId: true, status: true, createdAt: true },
    })

    // Notificación de reporte de link caído
    try {
      // Buscar el asset y la cuenta asociada
      const asset = await prisma.asset.findUnique({ where: { id: assetId }, select: { title: true, accountId: true } })
      let account = null
      let accountEmail = '--'
      if (asset?.accountId) {
        account = await prisma.megaAccount.findUnique({ where: { id: asset.accountId }, select: { email: true } })
        accountEmail = account?.email || '--'
      }
      await prisma.notification.create({
        data: {
          title: 'Reporte de link caído',
          body: `Se reportó el asset "${asset?.title || 'Desconocido'}" (assetId=${assetId}) como caído. Cuenta asociada: id=${asset?.accountId || '--'}, email=${accountEmail}. Nota: ${note || '(sin nota)'}`,
          status: 'UNREAD',
          type: 'REPORT',
          typeStatus: 'PENDING'
        }
      })
    } catch(e){ console.warn('[NOTIF][BROKEN] No se pudo crear notificación: '+e.message) }

    return res.status(201).json({ ok: true, data: created })
  } catch (e) {
    console.error('createBrokenReport error', e)
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' })
  }
}

export const listBrokenReports = async (_req, res) => {
  try {
    const data = await prisma.brokenReport.findMany({
      where: { OR: [{ supportCase: { is: null } }, { status: { in: ['NEW', 'IN_PROGRESS'] } }] },
      orderBy: { createdAt: 'desc' },
      select: { id: true, assetId: true, note: true, status: true, createdAt: true, ip: true, ua: true },
    })

    // Obtener títulos de assets relacionados en una sola consulta para evitar N+1
    const assetIds = Array.from(new Set(data.map((d) => d.assetId).filter(Boolean)))
    let assetMap = {}
    if (assetIds.length > 0) {
      const assets = await prisma.asset.findMany({ where: { id: { in: assetIds } }, select: { id: true, title: true } })
      assetMap = Object.fromEntries(assets.map((a) => [a.id, a.title]))
    }

    const mapped = data.map((d) => ({ ...d, assetTitle: assetMap[d.assetId] || null }))
    return res.json({ ok: true, data: mapped })
  } catch (e) {
    console.error('listBrokenReports error', e)
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' })
  }
}

export const deleteBrokenReportsByAsset = async (req, res) => {
  try {
    const assetId = Number.parseInt(req.params.assetId, 10)
    if (!assetId || assetId <= 0) return res.status(400).json({ ok: false, error: 'INVALID_INPUT' })

    const result = await prisma.$transaction(async (tx) => {
      const linked = await tx.brokenReport.findMany({
        where: { assetId, supportCase: { isNot: null }, status: { in: ['NEW', 'IN_PROGRESS'] } },
        select: { id: true, supportCase: { select: { id: true } } },
      })
      const deleted = await tx.brokenReport.deleteMany({ where: { assetId, supportCase: { is: null } } })
      if (linked.length) {
        await tx.brokenReport.updateMany({
          where: { id: { in: linked.map((report) => report.id) } },
          data: { status: 'RESOLVED' },
        })
        await tx.supportCase.updateMany({
          where: { id: { in: linked.map((report) => report.supportCase.id) }, status: { not: 'RESOLVED' } },
          data: { status: 'RESOLVED' },
        })
      }
      return { deleted: deleted.count, resolved: linked.length }
    })
    return res.json({ ok: true, ...result })
  } catch (e) {
    console.error('deleteBrokenReportsByAsset error', e)
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' })
  }
}

export const updateBrokenReportStatus = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10)
    const status = String(req.body?.status || '').trim().toUpperCase()
    const allowed = ['NEW','IN_PROGRESS','RESOLVED','REJECTED']
    if (!id || !allowed.includes(status)) return res.status(400).json({ ok: false, error: 'INVALID_INPUT' })

    const updated = await prisma.$transaction(async (tx) => {
      const report = await tx.brokenReport.update({
        where: { id },
        data: { status },
        select: { id: true, status: true, supportCase: { select: { id: true } } },
      })
      if (report.supportCase) {
        const caseStatus = { NEW: 'OPEN', IN_PROGRESS: 'IN_PROGRESS', RESOLVED: 'RESOLVED', REJECTED: 'RESOLVED' }[status]
        await tx.supportCase.update({ where: { id: report.supportCase.id }, data: { status: caseStatus } })
      }
      return { id: report.id, status: report.status }
    })
    return res.json({ ok: true, data: updated })
  } catch (e) {
    if (e?.code === 'P2025') return res.status(404).json({ ok: false, error: 'NOT_FOUND' })
    console.error('updateBrokenReportStatus error', e)
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' })
  }
}

export const deleteBrokenReport = async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10)
    await prisma.$transaction(async (tx) => {
      const report = await tx.brokenReport.findUniqueOrThrow({
        where: { id }, select: { supportCase: { select: { id: true } } },
      })
      if (!report.supportCase) {
        await tx.brokenReport.delete({ where: { id } })
        return
      }
      await tx.brokenReport.update({ where: { id }, data: { status: 'RESOLVED' } })
      await tx.supportCase.update({ where: { id: report.supportCase.id }, data: { status: 'RESOLVED' } })
    })
    return res.json({ ok: true })
  } catch (e) {
    if (e?.code === 'P2025') return res.status(404).json({ ok: false, error: 'NOT_FOUND' })
    console.error('deleteBrokenReport error', e)
    return res.status(500).json({ ok: false, error: 'INTERNAL_ERROR' })
  }
}
