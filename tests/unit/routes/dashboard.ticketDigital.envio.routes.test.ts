/**
 * hz:828283a6:D6 · El panel decía «Ticket enviado» aunque el correo no saliera: la ruta contestaba antes de mandarlo. Aquí corre el
 * camino real (permiso → forma del correo → controlador); sólo se simulan la sesión, la base y el servicio que arma y manda el ticket.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { prismaMock } from '@tests/__helpers__/setup'
import { InternalServerError } from '@/errors/AppError'

const generar = jest.fn()
const mandar = jest.fn()
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: (...a: unknown[]) => generar(...a),
  sendReceiptByEmail: (...a: unknown[]) => mandar(...a),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { userId: 's1', venueId: 'v1', orgId: 'org1', role: 'WAITER' }
    next()
  },
}))

import dashboardRoutes from '@/routes/dashboard.routes'

const app = express()
app.use(express.json())
app.use(dashboardRoutes)
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => res.status(err.statusCode ?? 500).json({ message: err.message }))
const enviar = (body: object = { recipientEmail: 'cliente@correo.mx' }) =>
  request(app).post('/venues/v1/payments/p1/send-receipt').send(body)

/** Lo que el dueño le dejó marcado al puesto. */
let casillas: string[]

beforeEach(() => {
  casillas = ['orders:read', 'payments:read']
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: 'WAITER', active: true, permissionSetId: null, permissionSet: null } as any)
  prismaMock.venueRolePermission.findUnique.mockImplementation((async () => ({
    permissions: [],
    deniedPermissions: [],
    exactPermissions: casillas,
    exactSince: new Date(),
  })) as any)
  generar.mockReset().mockResolvedValue({ id: 'r1', accessKey: 'k1', status: 'PENDING' })
  mandar.mockReset().mockResolvedValue({ id: 'r1', accessKey: 'k1', status: 'SENT' })
})

describe('POST /venues/:venueId/payments/:paymentId/send-receipt', () => {
  it('🔴 contesta 201 hasta que el correo salió, con los campos de siempre', async () => {
    let salio = () => {}
    mandar.mockReturnValue(new Promise(r => (salio = () => r({ id: 'r1', accessKey: 'k1', status: 'SENT' }))))
    let contesto = false
    const respuesta = enviar().then(r => ((contesto = true), r))
    await new Promise(r => setTimeout(r, 200))
    expect(mandar).toHaveBeenCalledWith('r1')
    expect(contesto).toBe(false)

    salio()
    const r = await respuesta
    expect(r.status).toBe(201)
    expect(r.body).toEqual({ message: 'Receipt created successfully', receiptId: 'r1', accessKey: 'k1', status: 'SENT' })
    expect(generar).toHaveBeenCalledWith('v1', 'p1', 'cliente@correo.mx')
  })

  it('🔴 si el correo no sale, contesta error y no 201', async () => {
    mandar.mockRejectedValue(new InternalServerError('Failed to send receipt email'))
    expect((await enviar()).status).toBe(500)
  })

  it.each(['cliente', 'cliente@', 'cliente@gmail', ''])(
    '🔴 con el correo «%s»: 400 en español, sin crear ticket ni mandar nada',
    async correo => {
      const r = await enviar({ recipientEmail: correo })
      expect(r.status).toBe(400)
      expect(r.body.message).toContain('El email debe ser válido.')
      expect(generar).not.toHaveBeenCalled()
      expect(mandar).not.toHaveBeenCalled()
    },
  )

  it('🔴 sin correo: 400, no un ticket que nadie recibe', async () => {
    expect((await enviar({})).status).toBe(400)
    expect(generar).not.toHaveBeenCalled()
  })

  it('sin «Ver pagos y transacciones»: 403 antes de revisar el correo', async () => {
    casillas = ['orders:read']
    expect((await enviar({ recipientEmail: 'cliente@gmail' })).status).toBe(403)
    expect(generar).not.toHaveBeenCalled()
  })
})
