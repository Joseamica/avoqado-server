import type { Request, Response } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'
import { getVenueTpvSettings } from '@/controllers/mobile/tpvSettings.mobile.controller'

jest.mock('@/services/access/basePlan.service', () => ({ getVenuePlanInfo: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/receiptLayout/devicePayload.service', () => ({
  ...jest.requireActual('@/services/dashboard/receiptLayout/devicePayload.service'),
  getDeviceReceiptPayloadWithStatus: jest.fn(async () => ({ payload: {}, status: 'ok' })),
}))

const venueId = 'c123456789012345678901234'
beforeEach(() => {
  prismaMock.terminal.findMany.mockResolvedValue([])
  prismaMock.venueSettings.findUnique.mockResolvedValue(null)
  prismaMock.reservation.findFirst.mockResolvedValue(null)
  prismaMock.classSession.findFirst.mockResolvedValue(null)
})

async function ajustes() {
  const res = { json: jest.fn() } as unknown as Response
  const next = jest.fn()
  await getVenueTpvSettings({ params: { venueId }, headers: {} } as unknown as Request, res, next)
  expect(next).not.toHaveBeenCalled()
  return (res.json as jest.Mock).mock.calls[0][0].data
}
const negocio = (type: string, calendarInPos: boolean | null = null) =>
  prismaMock.venue.findUnique.mockResolvedValue({ type, reservationSettings: { calendarInPos } })

describe('Calendario en la caja (hz:d3f49dab:D1)', () => {
  it.each([
    ['SPA', false],
    ['RESTAURANT', true],
  ])('manda lo que alguien decidió, sea el giro que sea: %s → %s', async (type, decidido) => {
    negocio(type, decidido)
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'r' })
    expect((await ajustes()).calendarInPos).toBe(decidido)
  })

  it.each(['SALON', 'SPA', 'FITNESS', 'CLINIC', 'VETERINARY'])('sin decidir, un negocio de citas (%s) lo trae prendido', async type => {
    negocio(type)
    expect((await ajustes()).calendarInPos).toBe(true)
  })

  it('sin decidir, quien ya tiene una reserva o una clase también, y sólo se miran las de SU sucursal', async () => {
    negocio('RESTAURANT')
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'r' })
    expect((await ajustes()).calendarInPos).toBe(true)
    expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId } }))

    prismaMock.reservation.findFirst.mockResolvedValue(null)
    prismaMock.classSession.findFirst.mockResolvedValue({ id: 'c' })
    expect((await ajustes()).calendarInPos).toBe(true)
    expect(prismaMock.classSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId } }))
  })

  it('si nadie decidió y no se puede deducir, el campo no viaja: la caja conserva lo suyo', async () => {
    negocio('RESTAURANT')
    const data = await ajustes()
    expect(data).not.toHaveProperty('calendarInPos')
    expect(data.componentsStatus.calendar).toBe('ok') // no saberlo no es fallar: no se vuelve a pedir
  })

  it('si la lectura falla, el campo no viaja, los demás ajustes salen igual y la caja sabe que tiene que volver a pedirlo', async () => {
    negocio('RESTAURANT')
    prismaMock.reservation.findFirst.mockRejectedValue(new Error('sin base'))
    const data = await ajustes()
    expect(data).not.toHaveProperty('calendarInPos')
    expect(data).toMatchObject({ terminals: [], managerPinOverrideEnabled: false, componentsStatus: { calendar: 'failed' } })
  })
})
