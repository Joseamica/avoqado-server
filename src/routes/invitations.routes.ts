import express from 'express'
import rateLimit from 'express-rate-limit'
import { validateRequest } from '../middlewares/validation'
import { autenticacionOpcional } from '../middlewares/autenticacionOpcional.middleware'
import * as invitationController from '../controllers/invitation.controller'
import { InvitationTokenParamsSchema, AcceptInvitationSchema } from '../schemas/invitation.schema'
import { ipDelCliente } from '../utils/clientIp'

const router = express.Router()

/**
 * Aceptar es público y cada intento cuesta un hash: 20 rechazos por red cada 15 minutos (hz:99e19f75:D13). Las aceptaciones buenas
 * no cuentan: un equipo entero acepta la suya desde el WiFi del negocio. Lo que cuida cada cuenta es su bloqueo a los 5 fallos.
 */
// ponytail: límite en memoria; vale mientras el SERVIDOR sea una sola instancia
const limiteDeRechazos = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 20 : 200,
  skipSuccessfulRequests: true,
  keyGenerator: req => ipDelCliente(req) || 'desconocida', // detrás de Cloudflare req.ip es el borde compartido
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      code: 'DEMASIADOS_INTENTOS',
      message: 'Demasiados intentos desde esta red. Espera 15 minutos y vuelve a intentarlo.',
    })
  },
})

/**
 * @openapi
 * /api/v1/invitations/{token}:
 *   get:
 *     tags: [Invitations]
 *     summary: Get invitation details by token
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: Invitation details
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id: { type: string }
 *                 email: { type: string }
 *                 role: { type: string }
 *                 roleDisplayName: { type: string, nullable: true, description: 'Custom role name from venue settings (if configured)' }
 *                 organizationName: { type: string }
 *                 venueName: { type: string, nullable: true }
 *                 inviterName: { type: string }
 *                 expiresAt: { type: string, format: date-time }
 *                 status: { type: string }
 *       404:
 *         description: Invitation not found or already used
 *       410:
 *         description: Invitation has expired
 */
router.get('/:token', validateRequest(InvitationTokenParamsSchema), invitationController.getInvitationByToken)

/**
 * @openapi
 * /api/v1/invitations/{token}/accept:
 *   post:
 *     tags: [Invitations]
 *     summary: Accept invitation and create user account
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - firstName
 *               - lastName
 *               - password
 *             properties:
 *               firstName: { type: string, minLength: 1, maxLength: 50 }
 *               lastName: { type: string, minLength: 1, maxLength: 50 }
 *               password: { type: string, minLength: 8 }
 *               pin: { type: string, pattern: '^\\d{4}$', nullable: true }
 *     responses:
 *       200:
 *         description: Invitación aceptada. Repetirla con la contraseña o la sesión de quien la aceptó contesta lo mismo, sin `tokens`
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 user: { type: object }
 *                 tokens: { type: object }
 *       400:
 *         description: Validation error
 *       401:
 *         description: Contraseña incorrecta, o la cuenta sólo se acepta con su sesión
 *       403:
 *         description: Cuenta bloqueada 60 minutos por 5 contraseñas malas (la misma cuenta que el inicio de sesión)
 *       404:
 *         description: No existe, se canceló o la aceptó otra persona
 *       409:
 *         description: User already exists
 *       410:
 *         description: Invitation has expired
 *       429:
 *         description: "DEMASIADOS_INTENTOS: 20 rechazos en 15 minutos desde la misma red"
 */
// `autenticacionOpcional`: la ruta sigue pública, pero si trae sesión se sabe de QUIÉN es. Una
// cuenta existente sin contraseña sólo se acepta desde su propia sesión (robo de cuentas por invitación).
router.post(
  '/:token/accept',
  limiteDeRechazos,
  autenticacionOpcional,
  validateRequest(AcceptInvitationSchema),
  invitationController.acceptInvitation,
)

export default router
