/**
 * Ajuste manual de sellos: el controlador NO usa getStaffVenueId (que lanza para un dueño de la organización sin fila
 * en StaffVenue). Y el GET de la cartilla dice `version` y `stampsEnabled`.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staffVenue: { findUnique: jest.fn() },
    loyaltyConfig: { findUnique: jest.fn() },
    stampReward: { findMany: jest.fn() },
  },
}))
jest.mock('@/services/wallet/stampLedger.service', () => ({
  adjustStamps: jest.fn(),
  contarVersionDeCartilla: jest.fn(),
  getStampCardStatus: jest.fn(),
}))

jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { adjustStamps, contarVersionDeCartilla, getStampCardStatus } from '@/services/wallet/stampLedger.service'
import { adjustStampsHandler, getStampCardHandler } from '@/controllers/dashboard/loyalty.dashboard.controller'

const m = (f: unknown) => f as jest.Mock
const p = prisma as any

const res = () => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}
const body = {
  stampsEarned: 7,
  expectedStampCardId: 'c1',
  expectedStampsEarned: 3,
  expectedVersion: 2,
  expectedStampsRequired: 10,
  reason: 'Migración de cartón',
}
const req = (userId?: string): any => ({
  params: { venueId: 'v1', customerId: 'cu1' },
  body,
  authContext: userId ? { userId } : undefined,
})

beforeEach(() => jest.clearAllMocks())

describe('adjustStampsHandler', () => {
  it('dueño sin StaffVenue: llama a adjustStamps con staffVenueId undefined y actorStaffId = userId', async () => {
    p.staffVenue.findUnique.mockResolvedValue(null)
    m(adjustStamps).mockResolvedValue({ ok: true })
    const r = res()
    await adjustStampsHandler(req('st1'), r)
    expect(adjustStamps).toHaveBeenCalledWith('v1', 'cu1', { ...body, staffVenueId: undefined, actorStaffId: 'st1' })
    expect(r.status).toHaveBeenCalledWith(200)
    expect(r.json).toHaveBeenCalledWith({ ok: true })
  })
  it('con StaffVenue: pasa su id', async () => {
    p.staffVenue.findUnique.mockResolvedValue({ id: 'sv1' })
    m(adjustStamps).mockResolvedValue({ ok: true })
    await adjustStampsHandler(req('st1'), res())
    expect(p.staffVenue.findUnique).toHaveBeenCalledWith({
      where: { staffId_venueId: { staffId: 'st1', venueId: 'v1' } },
      select: { id: true },
    })
    expect(adjustStamps).toHaveBeenCalledWith('v1', 'cu1', expect.objectContaining({ staffVenueId: 'sv1', actorStaffId: 'st1' }))
  })
  it('sin authContext.userId responde 403', async () => {
    const r = res()
    await adjustStampsHandler(req(), r)
    expect(r.status).toHaveBeenCalledWith(403)
    expect(adjustStamps).not.toHaveBeenCalled()
  })
})

describe('getStampCardHandler', () => {
  beforeEach(() => {
    m(getStampCardStatus).mockResolvedValue({ stampCardId: 'c1', stampsEarned: 3 })
    m(contarVersionDeCartilla).mockResolvedValue(4)
    p.stampReward.findMany.mockResolvedValue([])
    m(venueHasFeatureAccess).mockResolvedValue(true)
  })
  // hz:39ee10e9:D2 (founder, 25-dic): apagar los sellos nunca esconde lo ganado; sin el plan, sólo lo esconde el dueño.
  it.each([
    ['con plan y la marca vieja de cuando no lo tenía', true, true, 1],
    ['sin plan', false, false, 1],
    ['sin plan y el dueño ya no los acepta', false, true, 0],
  ])('sellos apagados, %s: nadie gana y dice los premios que se pueden usar', async (_n, conPlan, earnedRewardsOff, premios) => {
    m(venueHasFeatureAccess).mockResolvedValue(conPlan)
    m(getStampCardStatus).mockResolvedValue({ stampCardId: null, stampsEarned: 0, pendingRewards: 1 })
    p.loyaltyConfig.findUnique.mockResolvedValue({ active: true, stampsEnabled: false, earnedRewardsOff })
    p.stampReward.findMany.mockResolvedValue([{ id: 'r1', rewardLabel: 'Café gratis', parts: null }])
    const r = res()
    await getStampCardHandler(req('st1'), r)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ stampsEnabled: false, pendingRewards: premios }))
    expect(r.json.mock.calls[0][0].rewardsToClaim).toHaveLength(premios)
  })
  it('incluye version', async () => {
    p.loyaltyConfig.findUnique.mockResolvedValue({ active: true, stampsEnabled: true })
    const r = res()
    await getStampCardHandler(req('st1'), r)
    expect(contarVersionDeCartilla).toHaveBeenCalledWith('c1')
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ version: 4, stampsEnabled: true, stampsEarned: 3 }))
  })
  // hz:be99f328:D42: el interruptor de PUNTOS (`active`) ya no apaga los sellos; antes este caso decía `false`.
  it('D42: con los puntos apagados y los sellos prendidos dice stampsEnabled:true', async () => {
    p.loyaltyConfig.findUnique.mockResolvedValue({ active: false, stampsEnabled: true })
    const r = res()
    await getStampCardHandler(req('st1'), r)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ stampsEnabled: true }))
  })
  it.each([
    ['sellos apagados', { active: true, stampsEnabled: false }],
    ['sellos y puntos apagados', { active: false, stampsEnabled: false }],
    ['sin config', null],
  ])('dice stampsEnabled:false con %s', async (_n, cfg) => {
    p.loyaltyConfig.findUnique.mockResolvedValue(cfg)
    const r = res()
    await getStampCardHandler(req('st1'), r)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ stampsEnabled: false }))
  })
  // hz:ca384958:D3: el panel no ofrece «Aplicar» en un combo (el canje lo rechazaría): lo sabe por `onlyAtCheckout`.
  it('marca onlyAtCheckout sólo en el premio combo y no manda sus partes', async () => {
    p.loyaltyConfig.findUnique.mockResolvedValue({ active: true, stampsEnabled: true })
    p.stampReward.findMany.mockResolvedValue([
      { id: 'r1', rewardLabel: 'Café gratis', parts: [{ tipo: 'PRODUCTO', productId: 'p1' }] },
      {
        id: 'r2',
        rewardLabel: 'Bebida + Flan',
        parts: [
          { tipo: 'CATEGORIA', categoryId: 'c1' },
          { tipo: 'PRODUCTO', productId: 'p2' },
        ],
      },
      { id: 'r3', rewardLabel: 'Premio de antes', parts: null },
    ])
    const r = res()
    await getStampCardHandler(req('st1'), r)
    expect(r.json.mock.calls[0][0].rewardsToClaim).toEqual([
      { id: 'r1', rewardLabel: 'Café gratis', onlyAtCheckout: false },
      { id: 'r2', rewardLabel: 'Bebida + Flan', onlyAtCheckout: true },
      { id: 'r3', rewardLabel: 'Premio de antes', onlyAtCheckout: false },
    ])
  })
})
