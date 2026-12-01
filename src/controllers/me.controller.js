import { PrismaClient } from '@prisma/client';
import { rollNeedsReview } from '../services/siteReviews.service.js';

const prisma = new PrismaClient();

const normalizeProfilesPayload = (profiles) => {
  const arr = Array.isArray(profiles) ? profiles : []
  const cleaned = []
  const seen = new Set()
  for (const p of arr) {
    const name = String(p?.name || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)

    const categories = Array.isArray(p?.categories) ? p.categories.map(x => String(x).trim()).filter(Boolean) : []
    const tags = Array.isArray(p?.tags) ? p.tags.map(x => String(x).trim()).filter(Boolean) : []
    cleaned.push({
      name,
      categories: Array.from(new Set(categories.map(x => x.toLowerCase()))),
      tags: Array.from(new Set(tags.map(x => x.toLowerCase()))),
    })
  }
  return cleaned
}

export const getMyUploaderProfiles = async (req, res) => {
  try {
    const userId = Number(req.user?.id)
    if (!userId) return res.status(401).json({ message: 'Unauthorized' })

    const row = await prisma.uploaderProfiles.findUnique({
      where: { userId },
      select: { profilesJson: true, updatedAt: true }
    })

    if (!row?.profilesJson) return res.json({ profiles: [], updatedAt: null })

    let parsed = []
    try {
      parsed = JSON.parse(row.profilesJson)
    } catch {
      parsed = []
    }
    const profiles = normalizeProfilesPayload(parsed)

    return res.json({ profiles, updatedAt: row.updatedAt })
  } catch (e) {
    console.error('[ME] getMyUploaderProfiles error:', e)
    return res.status(500).json({ message: 'Error getting uploader profiles' })
  }
}

export const upsertMyUploaderProfiles = async (req, res) => {
  try {
    const userId = Number(req.user?.id)
    if (!userId) return res.status(401).json({ message: 'Unauthorized' })

    let profiles = []
    if (typeof req.body?.profilesJson === 'string') {
      try {
        profiles = JSON.parse(req.body.profilesJson)
      } catch {
        return res.status(400).json({ message: 'profilesJson inválido' })
      }
    } else {
      profiles = req.body?.profiles
    }

    const normalized = normalizeProfilesPayload(profiles)
    const profilesJson = JSON.stringify(normalized)

    // Evitar payloads absurdamente grandes (protección básica)
    if (profilesJson.length > 500_000) {
      return res.status(413).json({ message: 'Perfiles demasiado grandes' })
    }

    const saved = await prisma.uploaderProfiles.upsert({
      where: { userId },
      create: { userId, profilesJson },
      update: { profilesJson },
      select: { updatedAt: true }
    })

    return res.json({ ok: true, count: normalized.length, updatedAt: saved.updatedAt })
  } catch (e) {
    console.error('[ME] upsertMyUploaderProfiles error:', e)
    return res.status(500).json({ message: 'Error saving uploader profiles' })
  }
}

export const getMyProfile = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(403).json({ message: 'Forbidden' });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, createdAt: true, language: true }
    });
    if (!user) return res.status(404).json({ message: 'User not found' });

    const lastSub = await prisma.subscription.findFirst({
      where: { userId },
      orderBy: { currentPeriodEnd: 'desc' },
      select: { id: true, status: true, currentPeriodEnd: true, startedAt: true }
    });

    const now = new Date();
    let status = 'EXPIRED';
    let currentPeriodEnd = null;
    let daysRemaining = 0;

    if (lastSub) {
      currentPeriodEnd = lastSub.currentPeriodEnd;
      const active = lastSub.status === 'ACTIVE' && currentPeriodEnd > now;
      status = active ? 'ACTIVE' : (lastSub.status === 'CANCELED' ? 'CANCELED' : 'EXPIRED');
      if (active) {
        const ms = currentPeriodEnd.getTime() - now.getTime();
        daysRemaining = Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));
      }
    }

    return res.json({
      email: user.email,
      language: user.language || 'es',
      createdAt: user.createdAt,
      subscription: { status, currentPeriodEnd, daysRemaining }
    });
  } catch (e) {
    console.error('[ME] getMyProfile error:', e);
    return res.status(500).json({ message: 'Error getting profile' });
  }
};

export const getMyDownloads = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize) || 20, 1), 100);

    const [total, history] = await prisma.$transaction([
      prisma.downloadHistory.count({ where: { userId } }),
      prisma.downloadHistory.findMany({
        where: { userId },
        orderBy: { downloadedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: { assetId: true, downloadedAt: true }
      }),
    ]);

    const ids = Array.from(new Set(history.map(h => h.assetId)));
    if (!ids.length) return res.json({ data: [], total, page, pageSize });

    const assets = await prisma.asset.findMany({
      where: { id: { in: ids }, status: 'PUBLISHED' },
      select: { id: true, title: true, slug: true, images: true }
    });
    const assetMap = new Map(assets.map(a => [a.id, a]));

    const items = [];
    for (const h of history) {
      const a = assetMap.get(h.assetId);
      if (!a) continue;
      let thumb = null;
      try {
        const imgs = Array.isArray(a.images) ? a.images : (a.images ? JSON.parse(a.images) : []);
        thumb = imgs && imgs.length ? imgs[0] : null;
      } catch {}
      items.push({ id: a.id, title: a.title, slug: a.slug, image: thumb, downloadedAt: h.downloadedAt });
    }

    return res.json({ data: items, total, page, pageSize });
  } catch (e) {
    console.error('[ME] getMyDownloads error:', e);
    return res.status(500).json({ message: 'Error getting downloads' });
  }
};

export const getMyStats = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const totalDownloads = await prisma.downloadHistory.count({ where: { userId } });

    // Tomar hasta 1000 entradas para estadísticas razonables
    const rows = await prisma.downloadHistory.findMany({
      where: { userId },
      select: { assetId: true },
      orderBy: { downloadedAt: 'desc' },
      take: 1000,
    });
    const assetIds = Array.from(new Set(rows.map(r => r.assetId)));
    let topCategories = [];
    if (assetIds.length) {
      const assets = await prisma.asset.findMany({
        where: { id: { in: assetIds } },
        select: { id: true, categories: { select: { id: true, name: true, nameEn: true, slug: true, slugEn: true } } }
      });
      const catByAsset = new Map(assets.map(a => [a.id, a.categories]));
      const counter = new Map();
      for (const r of rows) {
        const cats = catByAsset.get(r.assetId) || [];
        for (const c of cats) {
          const key = c.id;
          const prev = counter.get(key) || { count: 0, category: c };
          prev.count += 1;
          counter.set(key, prev);
        }
      }
      topCategories = Array.from(counter.values())
        .sort((a, b) => b.count - a.count)
        .slice(0, 5)
        .map(x => ({ id: x.category.id, name: x.category.name, nameEn: x.category.nameEn, slug: x.category.slug, slugEn: x.category.slugEn, count: x.count }));
    }

    return res.json({ totalDownloads, topCategories });
  } catch (e) {
    console.error('[ME] getMyStats error:', e);
    return res.status(500).json({ message: 'Error getting stats' });
  }
};

export const updateMyLanguage = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { language } = req.body;
    console.log('Requested language update to:', language);
    if (!language || (language !== 'es' && language !== 'en')) {
      return res.status(400).json({ message: "Invalid language. Allowed values: 'es','en'" });
    }

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { language },
      select: { id: true, email: true, language: true, createdAt: true }
    });

    return res.json({ message: 'Language updated', user: updated });
  } catch (e) {
    console.error('[ME] updateMyLanguage error:', e);
    return res.status(500).json({ message: 'Error updating language' });
  }
};

export const getMyFreebieRolls = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Obtener configuración del límite de tiradas
    const config = await prisma.systemSetting.findUnique({
      where: { key: 'FREEBIES_ROLLS_COUNT' }
    });
    const maxRolls = config && config.value ? (parseInt(config.value, 10) || 3) : 3;

    const today = new Date().toISOString().split('T')[0];
    const [row, review] = await Promise.all([
      prisma.userDailyRolls.findUnique({
        where: {
          userId_date: {
            userId,
            date: today,
          },
        },
        select: { rollsUsed: true },
      }),
      prisma.siteReview.findUnique({ where: { userId }, select: { id: true } }),
    ]);

    const rollsUsed = row?.rollsUsed ?? 0;
    const hasReview = Boolean(review);
    return res.json({
      rollsUsed,
      maxRolls,
      hasReview,
      reviewRequired: rollNeedsReview({ rollsUsed, maxRolls, hasReview }),
    });
  } catch (e) {
    console.error('[ME] getMyFreebieRolls error:', e);
    return res.status(500).json({ message: 'Error getting freebie rolls' });
  }
};

export const registerFreebieRoll = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    // Obtener configuración del límite de tiradas
    const config = await prisma.systemSetting.findUnique({
      where: { key: 'FREEBIES_ROLLS_COUNT' }
    });
    const maxRolls = config && config.value ? (parseInt(config.value, 10) || 3) : 3;

    const today = new Date().toISOString().split('T')[0];

    const record = await prisma.userDailyRolls.findUnique({
      where: {
        userId_date: {
          userId,
          date: today,
        },
      },
    });

    const currentRolls = record?.rollsUsed ?? 0;
    if (currentRolls >= maxRolls) {
      return res.status(400).json({ message: 'Ya has agotado tus tiradas de hoy.' });
    }

    // La última tirada del día exige haber dejado una opinión sobre la web
    const review = await prisma.siteReview.findUnique({ where: { userId }, select: { id: true } });
    if (rollNeedsReview({ rollsUsed: currentRolls, maxRolls, hasReview: Boolean(review) })) {
      return res.status(403).json({ code: 'REVIEW_REQUIRED', message: 'Deja tu opinión para desbloquear la última tirada de hoy.', rollsUsed: currentRolls, maxRolls });
    }

    const updated = await prisma.userDailyRolls.upsert({
      where: {
        userId_date: {
          userId,
          date: today,
        },
      },
      update: {
        rollsUsed: { increment: 1 },
      },
      create: {
        userId,
        date: today,
        rollsUsed: 1,
      },
    });

    return res.json({
      rollsUsed: updated.rollsUsed,
      maxRolls
    });
  } catch (e) {
    console.error('[ME] registerFreebieRoll error:', e);
    return res.status(500).json({ message: 'Error registering freebie roll' });
  }
};

export const getMyNotifications = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize) || 10, 1), 50);

    const [total, notifications] = await prisma.$transaction([
      prisma.userNotification.count({ where: { userId } }),
      prisma.userNotification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          title: true,
          body: true,
          isRead: true,
          assetId: true,
          supportCaseId: true,
          createdAt: true
        }
      })
    ]);

    return res.json({ data: notifications, total, page, pageSize });
  } catch (e) {
    console.error('[ME] getMyNotifications error:', e);
    return res.status(500).json({ message: 'Error getting notifications' });
  }
};

export const getMyNotificationsUnreadCount = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const count = await prisma.userNotification.count({
      where: { userId, isRead: false }
    });

    return res.json({ count });
  } catch (e) {
    console.error('[ME] getMyNotificationsUnreadCount error:', e);
    return res.status(500).json({ message: 'Error getting notifications unread count' });
  }
};

export const markMyNotificationAsRead = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ message: 'Invalid notification id' });

    const updated = await prisma.userNotification.update({
      where: { id, userId },
      data: { isRead: true }
    });

    return res.json({ ok: true, data: updated });
  } catch (e) {
    if (e?.code === 'P2025') return res.status(404).json({ message: 'Notification not found' });
    console.error('[ME] markMyNotificationAsRead error:', e);
    return res.status(500).json({ message: 'Error marking notification as read' });
  }
};

export const markAllMyNotificationsAsRead = async (req, res) => {
  try {
    const userId = Number(req.user?.id);
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    await prisma.userNotification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true }
    });

    return res.json({ ok: true });
  } catch (e) {
    console.error('[ME] markAllMyNotificationsAsRead error:', e);
    return res.status(500).json({ message: 'Error marking all notifications as read' });
  }
};
