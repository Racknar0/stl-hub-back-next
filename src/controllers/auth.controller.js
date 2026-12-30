import { PrismaClient } from '@prisma/client';
import { transporter } from './nodeMailerController.js';
import { comparePassword, hashPassword } from '../utils/bcryptUtils.js';
import { generateRandomToken } from '../utils/cryptoUtils.js';
import { generateJWT } from '../utils/jwtUtils.js';
import { pickTrackingForDb, resolveMarketingCampaignId, resolveTrackingForRequest } from '../utils/attribution.js';
import { getConversionContext } from '../utils/commerce.js';
import { sendTikTokEvent } from '../utils/tiktokCapi.js';
import { sendMetaEvent } from '../utils/metaCapi.js';
import { getClientIp, getCountryFromIp } from '../utils/geoip.js';
import { OAuth2Client } from 'google-auth-library';
import crypto from 'crypto';

import { syncContactToBrevo } from '../utils/brevo.js';

const prisma = new PrismaClient();
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// Tipos de suscripciones
const subscriptionTypes = {
    THREE_MONTHS: 'three_months',
    SIX_MONTHS: 'six_months',
    ONE_YEAR: 'one_year',
};

// login a user
// login a user
export const login = async (req, res) => {
  const { email, password, language = 'en' } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      message: language === 'en' ? 'Please provide email and password' : 'Por favor ingresa email y contraseña',
    });
  }

  try {
    const user = await prisma.user.findUnique({ where: { email } });

    if (!user) {
      return res.status(400).json({
        message: language === 'en' ? 'Invalid credentials' : 'Credenciales inválidas',
      });
    }

    const passwordMatch = await comparePassword(password, user.password);
    if (!passwordMatch) {
      return res.status(400).json({
        message: language === 'en' ? 'Invalid credentials' : 'Credenciales inválidas',
      });
    }

    // Período de gracia de 24 horas para usuarios no verificados
    if (user.activationToken) {
      const gracePeriodHours = 24;
      const now = new Date();
      const diffHours = (now.getTime() - user.createdAt.getTime()) / (1000 * 60 * 60);
      if (diffHours > gracePeriodHours) {
        if (user.isActive) {
          await prisma.user.update({
            where: { id: user.id },
            data: { isActive: false }
          });
        }
        return res.status(400).json({
          message: language === 'en'
            ? 'Your 24-hour grace period has expired. Please verify your email to log in.'
            : 'Tu período de gracia de 24 horas ha expirado. Por favor, verifica tu correo para iniciar sesión.',
        });
      }
    }

    if (!user.isActive) {
      return res.status(400).json({
        message: language === 'en' ? 'Account is inactive' : 'La cuenta está inactiva',
      });
    }

    // 👉 AUDITORÍA DE SUSCRIPCIÓN EN LOGIN
    const now = new Date();

    // Tomamos la suscripción más reciente por currentPeriodEnd
    const lastSub = await prisma.subscription.findFirst({
      where: { userId: user.id },
      orderBy: { currentPeriodEnd: 'desc' },
    });

    let subscriptionPayload = null;

    if (lastSub) {
      let newStatus = lastSub.status;

      // Si estaba ACTIVE y ya venció, marcar EXPIRED
      if (lastSub.status === 'ACTIVE' && lastSub.currentPeriodEnd < now) {
        newStatus = 'EXPIRED';
        await prisma.subscription.update({
          where: { id: lastSub.id },
          data: { status: 'EXPIRED' },
        });
      }

      // Opcional: calcula días restantes (0 si vencida o sin días)
      const ms = lastSub.currentPeriodEnd.getTime() - now.getTime();
      const daysRemaining = Math.max(0, Math.ceil(ms / (1000 * 60 * 60 * 24)));

      subscriptionPayload = {
        status: newStatus,
        currentPeriodEnd: lastSub.currentPeriodEnd,
        daysRemaining,
      };

      // (Opcional, limpieza): marca TODAS las subs con end < now como EXPIRED
      await prisma.subscription.updateMany({
        where: { userId: user.id, currentPeriodEnd: { lt: now }, NOT: { status: 'EXPIRED' } },
        data: { status: 'EXPIRED' },
      });
    }

        // Crear token JWT (incluye roleId)
        // roleId === 2 => Admin: token sin vencimiento para evitar cortes durante subidas largas
        const isAdmin = Number(user.roleId) === 2;
        const token = isAdmin
            ? generateJWT({ id: user.id, roleId: user.roleId }, null)
            : generateJWT({ id: user.id, roleId: user.roleId });

        // Actualizar lastLogin + IP/País en la base de datos
        try {
            const clientIp = getClientIp(req);
            const clientCountry = getCountryFromIp(clientIp);
            await prisma.user.update({
                where: { id: user.id },
                data: {
                    lastLogin: new Date(),
                    lastLoginIp: clientIp,
                    lastLoginCountry: clientCountry,
                },
            });
        } catch (e) {
            // No interrumpir el login si por alguna razón no se puede guardar la fecha
            console.warn('Could not update lastLogin for user', user.id, e.message);
        }

        // Respuesta:
        // - Mantengo message/token como antes para no romper frontend.
        // - Agrego "subscription" si quieres usarlo en /login directo (opcional).
        return res.status(200).json({
            message: language === 'en' ? 'Login successful' : 'Inicio de sesión exitoso',
            token,
            // 🔽 opcional, elimina si no lo vas a usar desde el front en /login
            subscription: subscriptionPayload,
        });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      message: language === 'en' ? 'Internal server error' : 'Error interno del servidor',
    });
  }
};

// Google Login / Register
export const googleLogin = async (req, res) => {
    const { token, language = 'es', eventId } = req.body;
    
    if (!token) {
        return res.status(400).json({ message: language === 'en' ? 'Google token is required' : 'Token de Google requerido' });
    }

    try {
        // Obtenemos la información del usuario desde Google usando el access_token
        const googleResponse = await fetch(`https://www.googleapis.com/oauth2/v3/userinfo?access_token=${token}`);
        if (!googleResponse.ok) {
            return res.status(401).json({ message: language === 'en' ? 'Invalid Google token' : 'Token de Google inválido' });
        }
        
        const payload = await googleResponse.json();
        const { email } = payload;
        
        if (!email) {
            return res.status(400).json({ message: language === 'en' ? 'Could not retrieve email from Google' : 'No se pudo obtener el correo de Google' });
        }

        let user = await prisma.user.findUnique({ where: { email } });
        
        if (user) {
            // Usuario ya existe: hacemos LOGIN
            if (!user.isActive) {
                // Como Google ya validó el correo, lo activamos automáticamente si estaba inactivo
                user = await prisma.user.update({
                    where: { id: user.id },
                    data: { isActive: true, activationToken: null }
                });

                // Sync to Brevo in real-time
                syncContactToBrevo(user.email, user.language || 'es', user.createdAt).catch(async (err) => {
                    console.error('[BREVO-SYNC] Error syncing user to Brevo on Google login activation:', err.message);
                    try {
                        await prisma.notification.create({
                            data: {
                                title: 'Error de Brevo - Sincronización',
                                body: `Fallo al sincronizar al usuario ${user.email} con Brevo en el login de Google.\nDetalle: ${err.message}`,
                                type: 'MAIL',
                                typeStatus: 'ERROR',
                                status: 'UNREAD',
                            }
                        });
                    } catch (notifErr) {
                        console.error('Failed to create Brevo error notification:', notifErr.message);
                    }
                });
            }
            
            const isAdmin = Number(user.roleId) === 2;
            const jwtToken = isAdmin
                ? generateJWT({ id: user.id, roleId: user.roleId }, null)
                : generateJWT({ id: user.id, roleId: user.roleId });
                
            try {
                const clientIp = getClientIp(req);
                const clientCountry = getCountryFromIp(clientIp);
                await prisma.user.update({
                    where: { id: user.id },
                    data: {
                        lastLogin: new Date(),
                        lastLoginIp: clientIp,
                        lastLoginCountry: clientCountry,
                    },
                });
            } catch (e) {
                console.warn('Could not update lastLogin for user', user.id, e.message);
            }

            return res.status(200).json({
                message: language === 'en' ? 'Login successful' : 'Inicio de sesión exitoso',
                token: jwtToken,
                email: user.email,
                isNewUser: false
            });
        } else {
            // Usuario no existe: Hacemos REGISTRO y luego LOGIN
            // Generamos una contraseña aleatoria super fuerte porque este usuario entrará siempre con Google
            const randomPassword = crypto.randomBytes(32).toString('hex');
            const hashedPassword = await hashPassword(randomPassword);
            
            const trackingResolved = await resolveTrackingForRequest(prisma, req, 'first');
            const tracking = trackingResolved?.tracking || null;
            const marketingCampaignIdFromTracking = tracking
                ? await resolveMarketingCampaignId(prisma, tracking)
                : null;
            const marketingCampaignId = marketingCampaignIdFromTracking || trackingResolved?.marketingCampaignId || null;
            const trackingDb = pickTrackingForDb(tracking);
            const trackingNow = tracking ? new Date() : null;
            const clientIpReg = getClientIp(req);
            const clientCountryReg = getCountryFromIp(clientIpReg);

            user = await prisma.user.create({
                data: {
                    email,
                    password: hashedPassword,
                    language,
                    isActive: true, // Activado automáticamente porque Google verifica el email
                    roleId: 1, 
                    marketingCampaignId,
                    ...trackingDb,
                    ...await getConversionContext(prisma, req),
                    utmFirstAt: trackingNow,
                    utmLastAt: trackingNow,
                    registerIp: clientIpReg,
                    registerCountry: clientCountryReg,
                },
            });

            // Sync to Brevo in real-time (don't await so it doesn't block response)
            syncContactToBrevo(email, language, new Date()).catch(async (err) => {
                console.error('[BREVO-SYNC] Error syncing user to Brevo in googleLogin:', err.message);
                try {
                    await prisma.notification.create({
                        data: {
                            title: 'Error de Brevo - Sincronización',
                            body: `Fallo al registrar usuario ${email} en Brevo durante el registro de Google.\nDetalle: ${err.message}`,
                            type: 'MAIL',
                            typeStatus: 'ERROR',
                            status: 'UNREAD',
                        }
                    });
                } catch (notifErr) {
                    console.error('Failed to create Brevo error notification:', notifErr.message);
                }
            });

            // Evento de Servidor: TikTok CAPI (CompleteRegistration)
            sendTikTokEvent({
                eventName: 'CompleteRegistration',
                eventId: eventId || `reg-g-${user.id}`,
                userEmail: email,
                userIp: req.ip,
                userAgent: req.headers['user-agent']
            });

            // Evento de Servidor: Meta CAPI (CompleteRegistration)
            sendMetaEvent({
                eventName: 'CompleteRegistration',
                eventId: eventId || `reg-g-${user.id}`,
                userEmail: email,
                userIp: req.ip,
                userAgent: req.headers['user-agent']
            });
            
            const jwtToken = generateJWT({ id: user.id, roleId: user.roleId });
            try {
                const clientIpLogin = getClientIp(req);
                const clientCountryLogin = getCountryFromIp(clientIpLogin);
                await prisma.user.update({
                    where: { id: user.id },
                    data: {
                        lastLogin: new Date(),
                        lastLoginIp: clientIpLogin,
                        lastLoginCountry: clientCountryLogin,
                    },
                });
            } catch (e) {
                console.warn('Could not update lastLogin for user', user.id, e.message);
            }
            
            return res.status(200).json({
                message: language === 'en' ? 'Login successful' : 'Inicio de sesión exitoso',
                token: jwtToken,
                email: user.email,
                isNewUser: true
            });
        }
    } catch (error) {
        console.error('Error in googleLogin:', error);
        return res.status(500).json({
            message: language === 'en' ? 'Internal server error' : 'Error interno del servidor',
        });
    }
};

// forgot password
export const forgotPassword = async (req, res) => {
    const { email, language = 'en' } = req.body;

    // Validar que se proporcione un email
    if (!email) {
        return res
            .status(400)
            .json({
                message: `${
                    language === 'en'
                        ? 'Email is required'
                        : 'El correo electrónico es obligatorio'
                }`,
            });
    }

    try {
        // Buscar el usuario por email
        const user = await prisma.user.findUnique({
            where: { email },
        });

        if (!user) {
            // Por seguridad, mensaje genérico
            return res
                .status(200)
                .json({
                    message: `${
                        language === 'en'
                            ? 'If an account is associated with this email, you will receive instructions to reset your password.'
                            : 'Si existe una cuenta asociada a este correo, recibirás instrucciones para restablecer tu contraseña.'
                    }`,
                });
        }

        // Generar un token para resetear la contraseña
        const resetToken = generateRandomToken();
        // Establecer la expiración del token, por ejemplo, 1 hora
        const resetTokenExpiration = new Date(Date.now() + 60 * 60 * 1000);

        // Actualizar el usuario con el token y su expiración
        await prisma.user.update({
            where: { id: user.id },
            data: {
                resetToken,
                resetTokenExpiration,
            },
        });

        // Construir el enlace de reseteo
        const resetLink = `${process.env.FRONT_URL}/login?reset=${resetToken}`;

        // Enviar el email de reseteo de contraseña
        await transporter.sendMail({
        to: email,
        from: process.env.SMTP_EMAIL,
        subject:
            language === 'en'
            ? 'Password Reset Request'
            : 'Solicitud de restablecimiento de contraseña',

        // Texto plano (mejora la entregabilidad)
        text:
            (language === 'en'
            ? [
                'Reset your password',
                '',
                'You requested a password reset.',
                'Open this link to set a new password:',
                resetLink,
                '',
                'This link will expire in 1 hour.',
                'If you did not request this, you can ignore this message.'
                ]
            : [
                'Restablece tu contraseña',
                '',
                'Has solicitado un restablecimiento de contraseña.',
                'Abre este enlace para establecer una nueva contraseña:',
                resetLink,
                '',
                'Este enlace expirará en 1 hora.',
                'Si no solicitaste esto, puedes ignorar este mensaje.'
                ]).join('\n'),

        // HTML simple, sin imágenes, mismo estilo del anterior
        html: `
            <!doctype html>
            <html>
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width">
                <style>
                .preheader{display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all}
                .btn{display:inline-block;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:600}
                @media (prefers-color-scheme: dark){
                    body{background:#0b0b0c!important}
                    .card{background:#111214!important;border-color:#2a2b2e!important}
                    .text{color:#e6e7e9!important}
                    .muted{color:#b5b7ba!important}
                    .btn{background:#4f46e5!important;color:#fff!important}
                }
                </style>
            </head>
            <body style="margin:0;padding:0;background:#f6f7f9;">
                <span class="preheader">${
                language === 'en'
                    ? 'Reset your password. This link expires in 1 hour.'
                    : 'Restablece tu contraseña. Este enlace vence en 1 hora.'
                }</span>

                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;">
                <tr><td align="center">
                    <table role="presentation" width="100%" style="max-width:600px;">
                    <tr><td class="card" style="background:#ffffff;border:1px solid #e6e8eb;border-radius:12px;padding:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,'Helvetica Neue',sans-serif;line-height:1.55;">
                        <h1 class="text" style="margin:0 0 6px;font-size:20px;font-weight:700;color:#0f172a;">
                        ${language === 'en' ? 'Reset your password' : 'Restablece tu contraseña'}
                        </h1>

                        <p class="muted" style="margin:0 0 18px;font-size:14px;color:#64748b;">
                        ${language === 'en'
                            ? 'You requested a password reset.'
                            : 'Has solicitado un restablecimiento de contraseña.'}
                        </p>

                        <p class="text" style="margin:0 0 20px;font-size:16px;color:#0f172a;">
                        ${language === 'en'
                            ? 'Click the button to create a new password:'
                            : 'Haz clic en el botón para crear una nueva contraseña:'}
                        </p>

                        <p style="margin:0 0 20px;">
                        <a href="${resetLink}" class="btn" style="background:#4f46e5;color:#ffffff;">
                            ${language === 'en' ? 'Reset password' : 'Restablecer contraseña'}
                        </a>
                        </p>

                        <p class="muted" style="margin:0 0 6px;font-size:12px;color:#64748b;">
                        ${language === 'en'
                            ? 'This link will expire in 1 hour.'
                            : 'Este enlace expirará en 1 hora.'}
                        </p>

                        <hr style="border:none;border-top:1px solid #e6e8eb;margin:22px 0;">

                        <p class="text" style="margin:0 0 8px;font-size:14px;color:#0f172a;">
                        ${language === 'en'
                            ? 'If the button does not work, copy and paste this link:'
                            : 'Si el botón no funciona, copia y pega este enlace:'}
                        </p>
                        <p style="word-break:break-all;margin:0;">
                        <a href="${resetLink}" style="color:#4f46e5;text-decoration:underline;">${resetLink}</a>
                        </p>

                        <p class="muted" style="margin:16px 0 0;font-size:12px;color:#64748b;">
                        ${language === 'en'
                            ? 'If you did not request this, you can ignore this message.'
                            : 'Si no solicitaste esto, puedes ignorar este mensaje.'}
                        </p>
                    </td></tr>
                    </table>
                </td></tr>
                </table>
            </body>
            </html>
            `.trim(),
        });


        return res
            .status(200)
            .json({ message: `${ language === 'en' ? 'Password reset email sent' : 'Correo de restablecimiento de contraseña enviado' }`, });
    } catch (error) {
        console.error('Error in forgotPassword:', error);
        try {
            await prisma.notification.create({
                data: {
                    title: 'Error de sistema - Olvidó Contraseña',
                    body: `Fallo al procesar o enviar el correo de recuperación para: ${email || 'Desconocido'}.\nDetalle del error: ${error.message || error}`,
                    type: 'MAIL',
                    typeStatus: 'ERROR',
                    status: 'UNREAD',
                },
            });
        } catch (notifErr) {
            console.error('Failed to create forgotPassword notification:', notifErr.message);
        }
        return res
            .status(500)
            .json({
                message: `${
                    language === 'en'
                        ? 'Internal server error'
                        : 'Error interno del servidor'
                }`,
            });
    }
};

// reset password
export const resetPassword = async (req, res) => {
    try {
        const { token, language = 'en', password } = req.body;

        // Validar que se proporcione una nueva contraseña
        if (!password) {
            return res.status(400).json({ message: 'Password is required' });
        }

        // Buscar el usuario que tenga el token de reseteo y cuyo token aún no haya expirado
        const user = await prisma.user.findFirst({
            where: {
                resetToken: token,
                resetTokenExpiration: {
                    gte: new Date(),
                },
            },
        });

        if (!user) {
            return res
                .status(401)
                .json({ message: 'Invalid or expired token' });
        }

        // Encriptar la nueva contraseña
        const hashedPassword = await hashPassword(password);

        // Actualizar la contraseña del usuario y limpiar el token y su expiración.
        const updatedUser = await prisma.user.update({
            where: { id: user.id },
            data: {
                password: hashedPassword,
                resetToken: null,
                resetTokenExpiration: null,
                lastPasswordChange: new Date(),
            },
        });

        return res
            .status(200)
            .json({
                message: 'Password reset successfully',
                user: { id: updatedUser.id, email: updatedUser.email },
            });
    } catch (error) {
        console.error('Error in resetPassword:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
};

// Revisión y corrección: registro por venta con suscripción
export const registerUserSale = async (req, res) => {
    try {
        const { email, password, type_subscription, daysToAdd, roleId } = req.body;
        const trackingResolved = await resolveTrackingForRequest(prisma, req, 'first');
        const tracking = trackingResolved?.tracking || null;

        if (!email || !password) {
            return res
                .status(400)
                .json({ message: 'Please provide email and password' });
        }

        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) {
            return res.status(400).json({ message: 'User already exists' });
        }

        const hashedPassword = await hashPassword(password);

        // Helpers para fechas sin mutar el objeto original
        const now = new Date();
        const addMonths = (date, months) => {
            const d = new Date(date);
            d.setMonth(d.getMonth() + months);
            return d;
        };
        const addYears = (date, years) => {
            const d = new Date(date);
            d.setFullYear(d.getFullYear() + years);
            return d;
        };
        const addDays = (date, days) => {
            const d = new Date(date);
            d.setDate(d.getDate() + days);
            return d;
        };

        let expirationDate;
        // Preferir daysToAdd si viene válido; si no, usar type_subscription (compatibilidad)
        const days = Number(daysToAdd);
        if (Number.isFinite(days) && days > 0) {
            // Limitar razonable (máx ~10 años)
            const safeDays = Math.min(days, 3650);
            expirationDate = addDays(now, safeDays);
        } else {
            if (!type_subscription) {
                return res
                    .status(400)
                    .json({
                        message:
                            'Please provide daysToAdd or a valid subscription type',
                    });
            }
            if (!Object.values(subscriptionTypes).includes(type_subscription)) {
                return res
                    .status(400)
                    .json({ message: 'Invalid subscription type' });
            }
            switch (type_subscription) {
                case subscriptionTypes.THREE_MONTHS:
                    expirationDate = addMonths(now, 3);
                    break;
                case subscriptionTypes.SIX_MONTHS:
                    expirationDate = addMonths(now, 6);
                    break;
                case subscriptionTypes.ONE_YEAR:
                    expirationDate = addYears(now, 1);
                    break;
                default:
                    return res
                        .status(400)
                        .json({ message: 'Invalid subscription type' });
            }
        }

        const marketingCampaignIdFromTracking = tracking
            ? await resolveMarketingCampaignId(prisma, tracking)
            : null;
        const marketingCampaignId = marketingCampaignIdFromTracking || trackingResolved?.marketingCampaignId || null;
        const trackingDb = pickTrackingForDb(tracking);
        const trackingNow = tracking ? new Date() : null;
        const clientIp = getClientIp(req);
        const clientCountry = getCountryFromIp(clientIp);

        // Transacción: crear usuario (activo) y su suscripción
        const result = await prisma.$transaction(async (tx) => {
            const user = await tx.user.create({
                data: {
                    email,
                    password: hashedPassword,
                    roleId: roleId ? Number(roleId) : 1, // usar rol especificado o por defecto: user
                    isActive: true, // activar cuenta al comprar
                    marketingCampaignId,
                    ...trackingDb,
                    utmFirstAt: trackingNow,
                    utmLastAt: trackingNow,
                    registerIp: clientIp,
                    registerCountry: clientCountry,
                },
            });

            const subscription = await tx.subscription.create({
                data: {
                    userId: user.id,
                    status: 'ACTIVE',
                    startedAt: now,
                    currentPeriodEnd: expirationDate,
                },
            });

            return { user, subscription };
        });

        // Sync to Brevo in real-time (don't await so it doesn't block response)
        syncContactToBrevo(result.user.email, result.user.language || 'es', now).catch(async (err) => {
            console.error('[BREVO-SYNC] Error syncing user to Brevo in registerUserSale:', err.message);
            try {
                await prisma.notification.create({
                    data: {
                        title: 'Error de Brevo - Sincronización',
                        body: `Fallo al registrar usuario ${result.user.email} en Brevo durante el registro por venta.\nDetalle: ${err.message}`,
                        type: 'MAIL',
                        typeStatus: 'ERROR',
                        status: 'UNREAD',
                    }
                });
            } catch (notifErr) {
                console.error('Failed to create Brevo error notification:', notifErr.message);
            }
        });

        return res.status(201).json({
            message: 'User registered successfully',
            user: { id: result.user.id, email: result.user.email },
            subscription: result.subscription,
        });
    } catch (error) {
        console.error('Error in registerUserSale:', error);
        return res.status(500).json({ message: 'Internal server error' });
    }
};

export const register = async (req, res) => {
    const { email, password, language = 'es', eventId, giftCode } = req.body;
    const trackingResolved = await resolveTrackingForRequest(prisma, req, 'first');
    const tracking = trackingResolved?.tracking || null;

    if (!email || !password) {
        return res
            .status(400)
            .json({ message: 'Email and password are required' });
    }

    try {
        // Verifica si el usuario ya existe
        const existingUser = await prisma.user.findUnique({ where: { email } });
        if (existingUser) {
            return res.status(409).json({ message: 'User already exists' });
        }

        // Hashea la contraseña
        const hashedPassword = await hashPassword(password);

        // Genera un token de activación seguro
        const activationToken = generateRandomToken();

        const marketingCampaignIdFromTracking = tracking
            ? await resolveMarketingCampaignId(prisma, tracking)
            : null;
        const marketingCampaignId = marketingCampaignIdFromTracking || trackingResolved?.marketingCampaignId || null;
        const trackingDb = pickTrackingForDb(tracking);
        const trackingNow = tracking ? new Date() : null;
        const clientIp = getClientIp(req);
        const clientCountry = getCountryFromIp(clientIp);

        // Crea el usuario
        const user = await prisma.user.create({
            data: {
                email,
                password: hashedPassword,
                language,
                isActive: true, // Activo inicialmente para inicio inmediato con período de gracia
                activationToken,
                roleId: 1, // rol por defecto: user
                marketingCampaignId,
                ...trackingDb,
                ...await getConversionContext(prisma, req),
                utmFirstAt: trackingNow,
                utmLastAt: trackingNow,
                registerIp: clientIp,
                registerCountry: clientCountry,
            },
        });

        // Evento de Servidor: TikTok CAPI (CompleteRegistration)
        sendTikTokEvent({
            eventName: 'CompleteRegistration',
            eventId: eventId || `reg-${user.id}`,
            userEmail: email,
            userIp: req.ip,
            userAgent: req.headers['user-agent']
        });

        // Evento de Servidor: Meta CAPI (CompleteRegistration)
        sendMetaEvent({
            eventName: 'CompleteRegistration',
            eventId: eventId || `reg-${user.id}`,
            userEmail: email,
            userIp: req.ip,
            userAgent: req.headers['user-agent']
        });

        // Canjear código de regalo de inmediato si se proporciona uno válido
        let giftRedeemed = false;
        let giftDays = 0;
        if (giftCode && typeof giftCode === 'string' && giftCode.trim()) {
            try {
                const gc = await prisma.giftCode.findUnique({
                    where: { code: giftCode.trim().toUpperCase() },
                });
                if (gc && gc.isActive && gc.usedCount < gc.maxUses
                    && (!gc.expiresAt || new Date() <= gc.expiresAt)) {
                    // Check not already redeemed
                    const existing = await prisma.giftRedemption.findUnique({
                        where: { codeId_userId: { codeId: gc.id, userId: user.id } },
                    });
                    if (!existing) {
                        const now = new Date();
                        const endDate = new Date(now);
                        endDate.setDate(endDate.getDate() + gc.days);
                        await prisma.$transaction([
                            prisma.subscription.create({
                                data: {
                                    userId: user.id,
                                    status: 'ACTIVE',
                                    startedAt: now,
                                    currentPeriodEnd: endDate,
                                },
                            }),
                            prisma.giftRedemption.create({
                                data: { codeId: gc.id, userId: user.id, daysGiven: gc.days },
                            }),
                            prisma.giftCode.update({
                                where: { id: gc.id },
                                data: { usedCount: { increment: 1 } },
                            }),
                        ]);
                        giftRedeemed = true;
                        giftDays = gc.days;
                        console.log(`[GIFT-CODE] Auto-redeemed "${gc.code}" for user ${user.id} during registration — ${gc.days} days`);
                    }
                }
            } catch (gcErr) {
                console.error('[GIFT-CODE] Auto-redeem error during registration:', gcErr);
            }
        }

        // crear logica de envio de email
        const activationLink = `${process.env.FRONT_URL}/register?activate=${activationToken}`;
        try {
            await transporter.sendMail({
            to: email,
            from: process.env.SMTP_EMAIL,
            subject:
                language === 'en'
                ? 'Activate your account'
                : 'Activa tu cuenta',

            // Texto plano (mejora la entregabilidad)
            text:
                (language === 'en'
                ? [
                    'Confirm your email',
                    '',
                    'Thanks for signing up!',
                    'Open this link to activate your account:',
                    activationLink,
                    '',
                    'If you did not request this, you can ignore this message.'
                    ]
                : [
                    'Confirma tu correo',
                    '',
                    '¡Gracias por registrarte!',
                    'Abre este enlace para activar tu cuenta:',
                    activationLink,
                    '',
                    'Si no solicitaste esto, puedes ignorar este mensaje.'
                    ]).join('\n'),

                // HTML simple, sin imágenes, con botón de texto
                html: `
                <!doctype html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width">
                    <style>
                    .preheader{display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all}
                    .btn{display:inline-block;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:600}
                    @media (prefers-color-scheme: dark){
                        body{background:#0b0b0c!important}
                        .card{background:#111214!important;border-color:#2a2b2e!important}
                        .text{color:#e6e7e9!important}
                        .muted{color:#b5b7ba!important}
                        .btn{background:#4f46e5!important;color:#fff!important}
                    }
                    </style>
                </head>
                <body style="margin:0;padding:0;background:#f6f7f9;">
                    <span class="preheader">${
                    language === 'en'
                        ? 'Confirm your email to finish setting up your account.'
                        : 'Confirma tu correo para terminar de crear tu cuenta.'
                    }</span>

                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;">
                    <tr><td align="center">
                        <table role="presentation" width="100%" style="max-width:600px;">
                        <tr><td class="card" style="background:#ffffff;border:1px solid #e6e8eb;border-radius:12px;padding:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,'Helvetica Neue',sans-serif;line-height:1.55;">
                            <h1 class="text" style="margin:0 0 6px;font-size:20px;font-weight:700;color:#0f172a;">
                            ${language === 'en' ? 'Confirm your email' : 'Confirma tu correo'}
                            </h1>
                            <p class="muted" style="margin:0 0 18px;font-size:14px;color:#64748b;">
                            ${language === 'en' ? 'Thanks for signing up!' : '¡Gracias por registrarte!'}
                            </p>

                            <p class="text" style="margin:0 0 20px;font-size:16px;color:#0f172a;">
                            ${language === 'en'
                                ? 'Click the button to activate your account:'
                                : 'Haz clic en el botón para activar tu cuenta:'}
                            </p>

                            <p style="margin:0 0 20px;">
                            <a href="${activationLink}" class="btn" style="background:#4f46e5;color:#ffffff;">
                                ${language === 'en' ? 'Activate my account' : 'Activar mi cuenta'}
                            </a>
                            </p>

                            <hr style="border:none;border-top:1px solid #e6e8eb;margin:22px 0;">

                            <p class="text" style="margin:0 0 8px;font-size:14px;color:#0f172a;">
                            ${language === 'en'
                                ? 'If the button does not work, copy and paste this link:'
                                : 'Si el botón no funciona, copia y pega este enlace:'}
                            </p>
                            <p style="word-break:break-all;margin:0;">
                            <a href="${activationLink}" style="color:#4f46e5;text-decoration:underline;">${activationLink}</a>
                            </p>

                            <p class="muted" style="margin:16px 0 0;font-size:12px;color:#64748b;">
                            ${language === 'en'
                                ? 'If you did not request this, you can ignore this message.'
                                : 'Si no solicitaste esto, puedes ignorar este mensaje.'}
                            </p>
                        </td></tr>
                        </table>
                    </td></tr>
                    </table>
                </body>
                </html>
            `.trim(),
            });
        } catch (mailError) {
            console.error('Error sending registration email:', mailError.message);
            try {
                await prisma.notification.create({
                    data: {
                        title: 'Error de correo - Registro',
                        body: `No se pudo enviar el correo de activación de cuenta a: ${email}.\nDetalle del error: ${mailError.message}`,
                        type: 'MAIL',
                        typeStatus: 'ERROR',
                        status: 'UNREAD',
                    },
                });
            } catch (notifErr) {
                console.error('Failed to create registration mail notification:', notifErr.message);
            }
        }

        // Generar token de inicio inmediato
        const jwtToken = generateJWT({ id: user.id, roleId: user.roleId });

        return res.status(201).json({
            message: `${
                language === 'en'
                    ? 'User registered. Please check your email to activate your account.'
                    : 'Usuario registrado. Por favor, revisa tu correo electrónico para activar tu cuenta.'
            }`,
            user: { id: user.id, email: user.email, language: user.language },
            token: jwtToken,
            giftRedeemed,
            giftDays
        });
    } catch (error) {
        console.error('Error in register:', error);
        try {
            await prisma.notification.create({
                data: {
                    title: 'Error de sistema - Registro',
                    body: `Fallo crítico al registrar al usuario: ${email || 'Desconocido'}.\nDetalle del error: ${error.message || error}`,
                    type: 'MAIL',
                    typeStatus: 'ERROR',
                    status: 'UNREAD',
                },
            });
        } catch (notifErr) {
            console.error('Failed to create registration error notification:', notifErr.message);
        }
        return res
            .status(500)
            .json({
                message: `${
                    language === 'en'
                        ? 'Internal server error'
                        : 'Error interno del servidor'
                }`,
            });
    }
};

// Activar cuenta con activationToken
export const activateAccount = async (req, res) => {
    const { token, language, giftCode } = req.body;
    console.log('Activation request - language:', language, 'giftCode:', giftCode || 'none');
    if (!token) {
        return res
            .status(401)
            .json({
                message: `${
                    language === 'en'
                        ? 'Activation token is required'
                        : 'Se requiere el token de activación'
                }`,
            });
    }
    try {
        // Buscar usuario con ese activationToken
        const user = await prisma.user.findFirst({
            where: { activationToken: token },
        });
        if (!user) {
            return res
                .status(401)
                .json({
                    message: `${
                        language === 'en'
                            ? 'Invalid or expired activation token'
                            : 'Token de activación inválido o expirado'
                    }`,
                });
        }
        // Activar cuenta y limpiar el token
        await prisma.user.update({
            where: { id: user.id },
            data: { isActive: true, activationToken: null },
        });

        // Sync to Brevo in real-time on successful activation
        syncContactToBrevo(user.email, user.language || 'es', new Date()).catch(async (err) => {
            console.error('[BREVO-SYNC] Error syncing user to Brevo on activateAccount:', err.message);
            try {
                await prisma.notification.create({
                    data: {
                        title: 'Error de Brevo - Sincronización',
                        body: `Fallo al sincronizar al usuario ${user.email} con Brevo tras activar su cuenta.\nDetalle: ${err.message}`,
                        type: 'MAIL',
                        typeStatus: 'ERROR',
                        status: 'UNREAD',
                    }
                });
            } catch (notifErr) {
                console.error('Failed to create Brevo error notification:', notifErr.message);
            }
        });

        // Auto-redeem gift code if provided
        let giftRedeemed = false;
        let giftDays = 0;
        if (giftCode && typeof giftCode === 'string' && giftCode.trim()) {
            try {
                const gc = await prisma.giftCode.findUnique({
                    where: { code: giftCode.trim().toUpperCase() },
                });
                if (gc && gc.isActive && gc.usedCount < gc.maxUses
                    && (!gc.expiresAt || new Date() <= gc.expiresAt)) {
                    // Check not already redeemed
                    const existing = await prisma.giftRedemption.findUnique({
                        where: { codeId_userId: { codeId: gc.id, userId: user.id } },
                    });
                    if (!existing) {
                        const now = new Date();
                        const endDate = new Date(now);
                        endDate.setDate(endDate.getDate() + gc.days);
                        await prisma.$transaction([
                            prisma.subscription.create({
                                data: {
                                    userId: user.id,
                                    status: 'ACTIVE',
                                    startedAt: now,
                                    currentPeriodEnd: endDate,
                                },
                            }),
                            prisma.giftRedemption.create({
                                data: { codeId: gc.id, userId: user.id, daysGiven: gc.days },
                            }),
                            prisma.giftCode.update({
                                where: { id: gc.id },
                                data: { usedCount: { increment: 1 } },
                            }),
                        ]);
                        giftRedeemed = true;
                        giftDays = gc.days;
                        console.log(`[GIFT-CODE] Auto-redeemed "${gc.code}" for user ${user.id} — ${gc.days} days`);
                    }
                }
            } catch (gcErr) {
                console.error('[GIFT-CODE] Auto-redeem error during activation:', gcErr);
                // Don't fail the activation for gift code errors
            }
        }

        return res
            .status(200)
            .json({
                message: `${
                    language === 'en'
                        ? 'Account activated successfully'
                        : 'Cuenta activada con éxito'
                }`,
                giftRedeemed,
                giftDays,
            });
    } catch (error) {
        console.error('Error in activateAccount:', error);
        return res
            .status(500)
            .json({
                message: `${
                    language === 'en'
                        ? 'Internal server error'
                        : 'Error interno del servidor'
                }`,
            });
    }
};

// Reenviar correo de activación
export const resendActivationEmail = async (req, res) => {
    const { email, language = 'es' } = req.body;

    if (!email) {
        return res.status(400).json({
            message: language === 'en' ? 'Email is required' : 'El correo electrónico es obligatorio',
        });
    }

    try {
        const user = await prisma.user.findUnique({ where: { email } });

        if (!user) {
            // Mensaje genérico por seguridad (evita enumeración de correos)
            return res.status(200).json({
                message: language === 'en'
                    ? 'If the account exists and is unverified, a new activation email has been sent.'
                    : 'Si la cuenta existe y no está verificada, se ha enviado un nuevo correo de activación.',
            });
        }

        if (!user.activationToken) {
            return res.status(400).json({
                message: language === 'en'
                    ? 'This account is already verified. You can log in.'
                    : 'Esta cuenta ya está verificada. Puedes iniciar sesión.',
            });
        }

        // Generar un nuevo token de activación
        const newActivationToken = generateRandomToken();

        // Actualizar usuario con el nuevo token
        await prisma.user.update({
            where: { id: user.id },
            data: { activationToken: newActivationToken }
        });

        // Enviar el email
        const activationLink = `${process.env.FRONT_URL}/register?activate=${newActivationToken}`;
        try {
            await transporter.sendMail({
                to: email,
                from: process.env.SMTP_EMAIL,
                subject: language === 'en' ? 'Activate your account' : 'Activa tu cuenta',
                text: (language === 'en'
                    ? [
                        'Confirm your email',
                        '',
                        'Here is your new activation link:',
                        activationLink,
                        '',
                        'If you did not request this, you can ignore this message.'
                      ]
                    : [
                        'Confirma tu correo',
                        '',
                        'Aquí tienes tu nuevo enlace de activación:',
                        activationLink,
                        '',
                        'Si no solicitaste esto, puedes ignorar este mensaje.'
                      ]).join('\n'),
                html: `
                <!doctype html>
                <html>
                <head>
                    <meta charset="utf-8">
                    <meta name="viewport" content="width=device-width">
                    <style>
                    .preheader{display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all}
                    .btn{display:inline-block;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:600}
                    @media (prefers-color-scheme: dark){
                        body{background:#0b0b0c!important}
                        .card{background:#111214!important;border-color:#2a2b2e!important}
                        .text{color:#e6e7e9!important}
                        .muted{color:#b5b7ba!important}
                        .btn{background:#4f46e5!important;color:#fff!important}
                    }
                    </style>
                </head>
                <body style="margin:0;padding:0;background:#f6f7f9;">
                    <span class="preheader">${
                    language === 'en'
                        ? 'Confirm your email to finish setting up your account.'
                        : 'Confirma tu correo para terminar de crear tu cuenta.'
                    }</span>

                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px;">
                    <tr><td align="center">
                        <table role="presentation" width="100%" style="max-width:600px;">
                        <tr><td class="card" style="background:#ffffff;border:1px solid #e6e8eb;border-radius:12px;padding:28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,'Helvetica Neue',sans-serif;line-height:1.55;">
                            <h1 class="text" style="margin:0 0 6px;font-size:20px;font-weight:700;color:#0f172a;">
                            ${language === 'en' ? 'Confirm your email' : 'Confirma tu correo'}
                            </h1>
                            <p class="text" style="margin:0 0 20px;font-size:16px;color:#0f172a;">
                            ${language === 'en'
                                ? 'Click the button to activate your account:'
                                : 'Haz clic en el botón para activar tu cuenta:'}
                            </p>

                            <p style="margin:0 0 20px;">
                            <a href="${activationLink}" class="btn" style="background:#4f46e5;color:#ffffff;">
                                ${language === 'en' ? 'Activate my account' : 'Activar mi cuenta'}
                            </a>
                            </p>

                            <hr style="border:none;border-top:1px solid #e6e8eb;margin:22px 0;">

                            <p class="text" style="margin:0 0 8px;font-size:14px;color:#0f172a;">
                            ${language === 'en'
                                ? 'If the button does not work, copy and paste this link:'
                                : 'Si el botón no funciona, copia y pega este enlace:'}
                            </p>
                            <p style="word-break:break-all;margin:0;">
                            <a href="${activationLink}" style="color:#4f46e5;text-decoration:underline;">${activationLink}</a>
                            </p>
                        </td></tr>
                        </table>
                    </td></tr>
                    </table>
                </body>
                </html>
                `.trim(),
            });
        } catch (mailError) {
            console.error('Error sending resendActivationEmail:', mailError.message);
            try {
                await prisma.notification.create({
                    data: {
                        title: 'Error de correo - Reenvío Activación',
                        body: `No se pudo enviar el correo de reenvío de activación a: ${email}.\nDetalle del error: ${mailError.message}`,
                        type: 'MAIL',
                        typeStatus: 'ERROR',
                        status: 'UNREAD',
                    },
                });
            } catch (notifErr) {
                console.error('Failed to create resendActivationEmail notification:', notifErr.message);
            }
            return res.status(500).json({
                message: language === 'en' ? 'Error sending email' : 'Error al enviar el correo',
            });
        }

        return res.status(200).json({
            message: language === 'en'
                ? 'Activation email sent successfully.'
                : 'Correo de activación enviado con éxito.',
        });
    } catch (error) {
        console.error('Error in resendActivationEmail:', error);
        try {
            await prisma.notification.create({
                data: {
                    title: 'Error de sistema - Reenvío Activación',
                    body: `Fallo al procesar el reenvío de activación para: ${email || 'Desconocido'}.\nDetalle del error: ${error.message || error}`,
                    type: 'MAIL',
                    typeStatus: 'ERROR',
                    status: 'UNREAD',
                },
            });
        } catch (notifErr) {
            console.error('Failed to create resendActivationEmail main notification:', notifErr.message);
        }
        return res.status(500).json({
            message: language === 'en' ? 'Internal server error' : 'Error interno del servidor',
        });
    }
};
