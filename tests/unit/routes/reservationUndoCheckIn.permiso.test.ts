/**
 * hz:nube0000:na59c6c6 · «Deshacer llegada»: qué permiso pide la ruta y qué le pasa al servicio.
 *
 * Basta el permiso de la llegada (`reservations:update`), salvo que deshacerla cancele la cuenta por cobrar de una llegada que marcó otra
 * persona (o la clienta en el kiosco): entonces pide además `orders:cancel-unpaid`, que en el POS se resuelve con el PIN de un gerente.
 */
import express from 'express'
import request from 'supertest'

// La fábrica REAL del puesto; `otroPermiso` se resuelve como en el middleware real.
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission:
    (permiso: string, { otroPermiso }: any = {}) =>
    async (req: any, res: any, next: any) => {
      const { fabricaConcede } = jest.requireActual('@/lib/permissions')
      const puede = (p: string) => fabricaConcede(req.headers['x-puesto'], p)
      req.authContext = { userId: 'yo', venueId: 'v1' }
      if (puede(permiso) || (otroPermiso && puede(otroPermiso.permiso) && (await otroPermiso.basta(req, req.params.venueId)))) return next()
      res.status(403).json({ error: 'Forbidden', required: permiso })
    },
  checkAnyPermission: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/services/reservation/checkIn.service', () => ({
  deriveCheckInSource: () => 'COUNTER',
  checkInReservationAndOpenOrder: jest.fn(),
  deshacerLlegada: jest.fn(),
  deshacerCancelaCuentaAjena: jest.fn(),
}))

import reservationRoutes from '@/routes/dashboard/reservation.routes'
import { deshacerCancelaCuentaAjena, deshacerLlegada } from '@/services/reservation/checkIn.service'

const deshacer = deshacerLlegada as jest.Mock
const cancelaAjena = deshacerCancelaCuentaAjena as jest.Mock

const server = express()
server.use(express.json())
server.use('/venues/:venueId/reservations', reservationRoutes)
server.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }))

const pedir = (puesto: string, cuerpo: object = {}) =>
  request(server).post('/venues/v1/reservations/r1/check-in/undo').set('x-puesto', puesto).send(cuerpo)

beforeEach(() => {
  jest.clearAllMocks()
  deshacer.mockResolvedValue({ outcome: 'UNDONE', reservation: { id: 'r1' }, cancelledOrder: null })
  cancelaAjena.mockResolvedValue(false)
})

describe('quién puede deshacer una llegada', () => {
  it('recepción (HOST) deshace la suya, o la que no deja nada por cobrar, sin más permiso', async () => {
    expect((await pedir('HOST')).status).toBe(200)
    expect(cancelaAjena).toHaveBeenCalledWith({ venueId: 'v1', reservationId: 'r1', staffId: 'yo' })
    // 🔴 Y el servicio sabe que pasó sin el permiso: la cuenta pudo abrirse después de esta pregunta (Codex código r1 #2).
    expect(deshacer).toHaveBeenCalledWith(expect.objectContaining({ sinPermisoDeCancelar: true }))
  })

  it('🔴 recepción NO deshace la de otra persona con su cuenta por cobrar: 403 del permiso de cancelar cuentas (el del PIN)', async () => {
    cancelaAjena.mockResolvedValue(true)
    const r = await pedir('HOST')
    expect(r.status).toBe(403)
    expect(r.body.required).toBe('orders:cancel-unpaid')
    expect(deshacer).not.toHaveBeenCalled()
  })

  it.each(['MANAGER', 'ADMIN', 'OWNER'])('%s sí, sin que se pregunte de quién era', async puesto => {
    cancelaAjena.mockResolvedValue(true)
    expect((await pedir(puesto)).status).toBe(200)
    expect(cancelaAjena).not.toHaveBeenCalled()
    expect(deshacer).toHaveBeenCalledWith(expect.objectContaining({ sinPermisoDeCancelar: false }))
  })

  it('sin el permiso de la llegada, 403 de siempre', async () => {
    const r = await pedir('WAITER')
    expect(r.status).toBe(403)
    expect(r.body.required).toBe('reservations:update')
  })
})

describe('qué llegada se deshace', () => {
  it('la hora de llegada que enseñaba la pantalla llega al servicio', async () => {
    await pedir('MANAGER', { expectedCheckedInAt: '2026-12-22T16:05:09.123Z', reason: ' Me equivoqué ' })
    expect(deshacer).toHaveBeenCalledWith(
      expect.objectContaining({ llegadaVista: new Date('2026-12-22T16:05:09.123Z'), reason: 'Me equivoqué' }),
    )
  })

  it.each([
    ['sin cuerpo', {}],
    ['con nulos (así los manda el POS)', { expectedCheckedInAt: null, reason: null }],
  ])('%s se deshace como antes', async (_nombre, cuerpo) => {
    expect((await pedir('MANAGER', cuerpo)).status).toBe(200)
    expect(deshacer).toHaveBeenCalledWith(expect.objectContaining({ llegadaVista: undefined, reason: undefined }))
  })

  it('🔴 una hora que no es fecha: 400 en español y no se deshace', async () => {
    const r = await pedir('MANAGER', { expectedCheckedInAt: 'ayer' })
    expect(r.status).toBe(400)
    expect(r.body.message).toContain('La hora de llegada no es válida')
    expect(deshacer).not.toHaveBeenCalled()
  })
})
