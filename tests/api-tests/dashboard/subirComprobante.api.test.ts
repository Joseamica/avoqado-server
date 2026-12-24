/**
 * Planes libres C2: la subida del comprobante SPEI por el controlador real
 * (`POST /api/v1/dashboard/venues/:venueId/tpv-orders/:id/upload-proof`), con la autorización real (`checkPermission`).
 *
 *  - CON_DEPOSITO: un pedido que venció mientras se subía (la escritura condicionada no casa) responde 400 «Este pedido ya no acepta
 *    comprobantes» y no se escribe otra cosa (r8 NO-BLOQUEA).
 *  - LIGA (familia A): la misma carrera escribe como develop (`where { id }`); desde hz:7ec64f51:D13, también con un archivo por subida.
 *
 * Sólo se simulan la autenticación (header de prueba), la capa de datos y los efectos externos (almacenamiento y correo).
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'

import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers['x-test-auth-context']
    const value = Array.isArray(raw) ? raw[0] : raw
    if (!value) {
      res.status(401).json({ message: 'No autorizado' })
      return
    }
    ;(req as any).authContext = JSON.parse(value)
    next()
  },
}))

const uploadFileMock = jest.fn()
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: (...args: any[]) => uploadFileMock(...args),
  buildStoragePath: (path: string) => `test/${path}`,
}))

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTerminalOrderSpeiProofForSales: jest.fn().mockResolvedValue(undefined) },
}))

import dashboardRoutes from '@/routes/dashboard.routes'

const VENUE = 'venue-a'
const pedido = (aprobacionSpei: 'LIGA' | 'CON_DEPOSITO') => ({
  id: 'ord-a',
  venueId: VENUE,
  orderNumber: 'AVO-0001',
  paymentMethod: 'SPEI',
  paymentStatus: 'AWAITING_PROOF',
  aprobacionSpei,
})

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/dashboard', dashboardRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message })
  })
  return app
}

const subir = () =>
  request(makeApp())
    .post(`/api/v1/dashboard/venues/${VENUE}/tpv-orders/ord-a/upload-proof`)
    .set({ 'x-test-auth-context': JSON.stringify({ userId: 'owner-a', venueId: VENUE, orgId: 'org-a', role: 'OWNER' }) })
    .attach('proof', Buffer.from('%PDF-1.4 comprobante'), { filename: 'comprobante.pdf', contentType: 'application/pdf' })

/** El pedido venció entre la lectura y la escritura: la escritura condicionada no encuentra la fila (P2025). */
const vencioMientrasTanto = () =>
  new Prisma.PrismaClientKnownRequestError('No record was found for an update.', { code: 'P2025', clientVersion: 'test' })

beforeAll(() => {
  process.env.TERMINAL_ORDER_TOKEN_SECRET = 'test-secret-32chars-min-required-x'
})

beforeEach(() => {
  jest.clearAllMocks()
  uploadFileMock.mockResolvedValue('https://storage.test/proof.pdf')
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ role: 'OWNER', active: true, permissionSetId: null, permissionSet: null } as any)
  prismaMock.venue.findUnique.mockImplementation((({ where }: any) => Promise.resolve({ id: where?.id, organizationId: 'org-a' })) as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
})

describe('subir el comprobante SPEI (Planes libres C2)', () => {
  it('(CON_DEPOSITO) un pedido que venció mientras tanto responde 400 «Este pedido ya no acepta comprobantes» y no escribe otra cosa', async () => {
    prismaMock.terminalOrder.findUnique.mockResolvedValue(pedido('CON_DEPOSITO') as any)
    prismaMock.terminalOrder.update.mockRejectedValue(vencioMientrasTanto())

    const res = await subir()

    expect(res.status).toBe(400)
    expect(res.body).toEqual({ success: false, error: 'Este pedido ya no acepta comprobantes' })
    expect(prismaMock.terminalOrder.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.terminalOrder.update.mock.calls[0][0].where).toEqual({
      id: 'ord-a',
      paymentStatus: { in: ['AWAITING_PROOF', 'REJECTED'] },
    })
    expect(uploadFileMock.mock.calls[0][1]).toMatch(/^test\/venues\/venue-a\/tpv-orders\/ord-a\/proof-c[a-z0-9]{24}\.pdf$/)
  })

  it('(familia A) LIGA escribe con where { id } y también en su propio archivo; la respuesta no trae aprobacionSpei', async () => {
    prismaMock.terminalOrder.findUnique.mockResolvedValue(pedido('LIGA') as any)
    prismaMock.terminalOrder.update.mockResolvedValue({
      ...pedido('LIGA'),
      aprobacionSpei: undefined,
      paymentStatus: 'PROOF_UPLOADED',
      items: [],
    } as any)

    const res = await subir()

    expect(res.status).toBe(200)
    expect(prismaMock.terminalOrder.update.mock.calls[0][0].where).toEqual({ id: 'ord-a' })
    expect(uploadFileMock.mock.calls[0][1]).toMatch(/^test\/venues\/venue-a\/tpv-orders\/ord-a\/proof-c[a-z0-9]{24}\.pdf$/)
    expect(res.body.data).not.toHaveProperty('aprobacionSpei')
  })
})
