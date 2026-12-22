/**
 * Codex c2 #4 (hz:fa9494ad:D14): el POS marca la llegada con la llave del toque (`Idempotency-Key`, la `conClave` de D6). Si la
 * llegada entró pero su cuenta NO se abrió (`orderError`), esa respuesta no es el recibo final: el reintento con la MISMA llave
 * vuelve a correr y abre la cuenta, en vez de repetir para siempre «no se abrió su cuenta».
 */
import express from 'express'
import request from 'supertest'
import { prismaMock } from '../../__helpers__/setup'

jest.mock('@/services/reservation/checkIn.service', () => ({
  checkInReservationAndOpenOrder: jest.fn(),
  deriveCheckInSource: () => 'COUNTER',
  deshacerLlegada: jest.fn(),
}))

import { conClave } from '@/middlewares/simCustodyIdempotency.middleware'
import { checkInReservation, confirmReservation } from '@/controllers/dashboard/reservation.dashboard.controller'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'

const llegada = checkInReservationAndOpenOrder as jest.Mock

function app() {
  const server = express()
  server.use(express.json())
  server.use((req, _res, next) => {
    ;(req as any).authContext = { userId: 'staff-1', orgId: 'org-1', venueId: 'v1' }
    next()
  })
  server.post('/venues/:venueId/reservations/:id/check-in', conClave, checkInReservation)
  server.post('/venues/:venueId/reservations/:id/confirm', conClave, confirmReservation)
  return server
}

const recibo = { findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), delete: jest.fn() }
const antes = prismaMock.idempotencyRequest

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.idempotencyRequest = recibo
  recibo.findUnique.mockResolvedValue(null)
  recibo.create.mockResolvedValue({ id: 'idem-1' })
  recibo.update.mockResolvedValue({})
  recibo.delete.mockResolvedValue({})
})
afterAll(() => {
  prismaMock.idempotencyRequest = antes
})

const marcar = () => request(app()).post('/venues/v1/reservations/r1/check-in').set('Idempotency-Key', 'k-1').send({})

it('🔴 llegada sin cuenta (`orderError`): contesta igual, pero no se guarda como recibo final y el reintento vuelve a correr', async () => {
  llegada.mockResolvedValueOnce({ outcome: 'checked_in', orderId: null, orderCreated: false, orderError: 'ORDER_CREATION_FAILED' })

  const r = await marcar()

  expect(r.status).toBe(200)
  expect(r.body).toMatchObject({ orderError: 'ORDER_CREATION_FAILED' })
  expect(recibo.update).not.toHaveBeenCalled()
  expect(recibo.delete).toHaveBeenCalledWith({ where: { id: 'idem-1', responseStatus: 0 } })

  // El reintento con la misma llave no encuentra recibo: corre otra vez y ahora sí abre la cuenta (y ESE sí se guarda).
  llegada.mockResolvedValueOnce({ outcome: 'already', orderId: 'ord-1', orderCreated: true })
  const otra = await marcar()

  expect(llegada).toHaveBeenCalledTimes(2)
  expect(otra.body).toMatchObject({ orderId: 'ord-1' })
  expect(recibo.update).toHaveBeenCalledWith({
    where: { id: 'idem-1', responseStatus: 0 },
    data: { responseStatus: 200, responseBody: { outcome: 'already', orderId: 'ord-1', orderCreated: true } },
  })
})

it('regresión: la llegada con su cuenta se guarda como recibo final', async () => {
  llegada.mockResolvedValueOnce({ outcome: 'checked_in', orderId: 'ord-1', orderCreated: true })

  await marcar()

  expect(recibo.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ responseStatus: 200 }) }))
  expect(recibo.delete).not.toHaveBeenCalled()
})

it('regresión: otra ruta con la llave (confirmar) guarda su recibo como siempre', async () => {
  jest.spyOn(reservationService, 'confirmReservation').mockResolvedValueOnce({ id: 'r1', status: 'CONFIRMED' } as never)

  const r = await request(app()).post('/venues/v1/reservations/r1/confirm').set('Idempotency-Key', 'k-2').send({})

  expect(r.status).toBe(200)
  expect(recibo.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ responseStatus: 200 }) }))
  expect(recibo.delete).not.toHaveBeenCalled()
})
