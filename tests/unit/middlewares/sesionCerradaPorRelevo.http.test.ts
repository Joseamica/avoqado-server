/**
 * hz:5e806e4b:D7 (B′) · el SERVIDOR dice «fue un relevo» al rechazar una sesión cerrada.
 *
 * El caso: la CAJERA B teclea su PIN en «Cambiar usuario»; el SERVIDOR cierra la sesión de la CAJERA A con motivo
 * `switch_user`. Las consultas de A que todavía iban en camino reciben 401. Hoy ese 401 no dice por qué y la tablet
 * cae a «Iniciar sesión». Con esto el cuerpo trae `code: "SESSION_SWITCHED_USER"` para que la app nueva no saque a
 * nadie; el estado y el `message` son los de hoy, así que una app vieja ve exactamente lo mismo más un campo que no
 * lee. Cualquier otro motivo (sacar el aparato, salir, contraseña) responde como hoy, sin `code`.
 *
 * Por HTTP real (token firmado de verdad, manejador global de errores), no sólo el error que llega a `next`: lo que
 * importa es el cuerpo que reciben las apps ya publicadas.
 */
jest.mock('@/services/auth/sessionCache', () => ({ estadoDeSesionCached: jest.fn() }))

import express from 'express'
import { StaffRole } from '@prisma/client'
import { generateAccessToken } from '@/jwt.service'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { estadoDeSesionCached } from '@/services/auth/sessionCache'
import { globalErrorHandler } from '@/app'
import { api, startApiServer } from '../../__helpers__/apiServer'

const estado = estadoDeSesionCached as jest.Mock
const MENSAJE_DE_HOY = 'Sesión cerrada. Inicia sesión de nuevo.'

const app = express()
app.get('/prueba', authenticateTokenMiddleware, (_req, res) => {
  res.json({ ok: true })
})
app.use(globalErrorHandler)
startApiServer(() => app)

/** El token de la CAJERA A en la tablet: del POS y con su sesión. */
const tokenDeA = () => generateAccessToken('staff_a', 'org_1', 'venue_1', StaffRole.CASHIER, undefined, { sid: 'ses_a', pos: true })
const pedir = () => api().get('/prueba').set('Authorization', `Bearer ${tokenDeA()}`)

beforeEach(() => estado.mockReset())

it('🔴 sesión cerrada por un relevo: 401 con el mensaje de hoy y `code: SESSION_SWITCHED_USER`', async () => {
  estado.mockResolvedValue({ viva: false, motivo: 'switch_user' })

  const res = await pedir()

  expect(estado).toHaveBeenCalledWith('ses_a')
  expect(res.status).toBe(401)
  expect(res.body).toEqual({ message: MENSAJE_DE_HOY, code: 'SESSION_SWITCHED_USER' })
})

it.each(['device_removed_from_dashboard', 'logout', 'refresh_reuse_detected', 'password_changed', 'STAFF_DEACTIVATED', null])(
  'hz:4e87da3e:D5 · sesión cerrada por «%s»: el 401 de hoy con `code: SESSION_CLOSED` (nunca la marca de relevo)',
  async motivo => {
    // El caso: el DUEÑO sacó la tablet desde el panel mientras la CAJERA tecleaba su PIN en «Cambiar usuario» → antes la hoja decía
    // «PIN incorrecto». Con la marca, la app sabe que la sesión ya se cerró. Las apps viejas ignoran el campo.
    estado.mockResolvedValue({ viva: false, motivo })

    const res = await pedir()

    expect(res.status).toBe(401)
    expect(res.body).toEqual({ message: MENSAJE_DE_HOY, code: 'SESSION_CLOSED' })
  },
)

it('sesión viva: pasa como siempre', async () => {
  estado.mockResolvedValue({ viva: true, motivo: null })

  const res = await pedir()

  expect(res.status).toBe(200)
  expect(res.body).toEqual({ ok: true })
})

it('hz:4e87da3e:D10 · si la base truena al leer la sesión: 503 «reintenta» (nunca 401 ni se acepta ni se marca como relevo)', async () => {
  // Antes salía 401 «Invalid or expired token»: la app lo leía como sesión muerta y podía llevar a «Iniciar sesión» por un
  // tropiezo de la base (un deploy, una caída breve). El 503 ya lo trata la app como «reintenta, no cierres».
  estado.mockRejectedValue(new Error('db down'))

  const res = await pedir()

  expect(res.status).toBe(503)
  expect(res.body).toMatchObject({ code: 'SESSION_CHECK_RETRY' })
  expect(res.body.code).not.toBe('SESSION_SWITCHED_USER')
})
