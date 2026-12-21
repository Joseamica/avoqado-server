/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1), tarea 2: la casilla del dueño `cardAlLlegar`. Sólo se PRENDE con «Nadie», «pedir con la
 * caja apagada», la tarjeta de «Nadie» y una caja que sabe recibir pagados vista en 7 días (`lastPaidArrivalPollAt`).
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { settingsPatchBody } from '@/schemas/online-ordering.schema'
import { AL_LLEGAR_SENAL_VENTANA_MS } from '@/services/online-ordering/constants'
import { DEFAULT_CONFIG, getSettings, updateSettings } from '@/services/online-ordering/settings.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))

const DIA = 86_400_000
const ahora = Date.now()
const hace = (dias: number) => new Date(ahora - dias * DIA)

const dia = (enabled: boolean) => ({ enabled, ranges: enabled ? [{ open: '09:00', close: '18:00' }] : [] })
const semana = () => ({
  monday: dia(true),
  tuesday: dia(true),
  wednesday: dia(true),
  thursday: dia(true),
  friday: dia(true),
  saturday: dia(true),
  sunday: dia(false),
})

const row = (o: Record<string, unknown> = {}) => ({
  id: 'set1',
  venueId: 'v1',
  enabled: true,
  minOrderAmount: new Prisma.Decimal('50.00'),
  defaultPrepMinutes: 20,
  acceptsPayAtPickup: true,
  acceptsCardOnline: true,
  manualPause: false,
  pausedUntil: null,
  hours: semana(),
  lastInboxPollAt: null,
  lastToPayPollAt: hace(1),
  requiresAcceptance: false,
  ...o,
})

/** Todo lo que pide la casilla, cumplido, con la casilla apagada: cada prueba le quita UNA cosa. */
const LISTA = () =>
  row({ prepareOnArrival: true, cardOnlineNadie: true, cardAlLlegar: false, lastPaidArrivalPollAt: hace(6), lastCardAlertPollAt: hace(1) })

const VENUE_COMPLETO = { name: 'Negocio', address: 'Av. Calle 123', city: 'CDMX', state: 'CDMX', zipCode: '04000', phone: '5512345678' }

const conTx = (existing: unknown) => {
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([{ hay: true }]),
    onlineOrderingSettings: {
      findUnique: jest.fn().mockResolvedValue(existing),
      upsert: jest.fn().mockImplementation(async (a: any) => row({ ...(existing as any), ...a.update })),
    },
    reservationSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    venue: { findUnique: jest.fn().mockResolvedValue(VENUE_COMPLETO) },
    privacyNoticeVersion: { findFirst: jest.fn().mockResolvedValue({ id: 'pnv1' }) },
    activityLog: { create: jest.fn() },
  }
  ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce(async (fn: any) => fn(tx))
  return tx
}

const rechazaCon = async (existing: unknown, patch: Record<string, unknown>, falta: string) => {
  const tx = conTx(existing)
  await expect(updateSettings('v1', patch, 's1')).rejects.toMatchObject({
    statusCode: 409,
    code: 'CARD_AL_LLEGAR_REQUIRES',
    details: { falta },
  })
  expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
}

describe('cardAlLlegar: lectura y esquema', () => {
  it('viene apagada de fábrica: sin fila y en una fila anterior a la columna', async () => {
    expect(DEFAULT_CONFIG.cardAlLlegar).toBe(false)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(null)
    await expect(getSettings('v1')).resolves.toMatchObject({ cardAlLlegar: false })
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row() as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ cardAlLlegar: false, lastPaidArrivalPollAt: null })
  })

  it('una fila prendida se lee prendida y trae la marca de la caja', async () => {
    const marca = hace(2)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ cardAlLlegar: true, lastPaidArrivalPollAt: marca }) as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ cardAlLlegar: true, lastPaidArrivalPollAt: marca })
  })

  it('el esquema del parche acepta un booleano y rechaza lo demás', () => {
    expect(settingsPatchBody.safeParse({ cardAlLlegar: true }).success).toBe(true)
    expect(settingsPatchBody.safeParse({ cardAlLlegar: false }).success).toBe(true)
    expect(settingsPatchBody.safeParse({ cardAlLlegar: 'si' }).success).toBe(false)
  })
})

describe('cardAlLlegar: las cuatro condiciones para PRENDERLA (409 CARD_AL_LLEGAR_REQUIRES)', () => {
  it('sin «Nadie» (Mi equipo) → falta NADIE', async () => {
    await rechazaCon({ ...LISTA(), requiresAcceptance: true }, { cardAlLlegar: true }, 'NADIE')
  })

  it('sin fila (la tienda nace en Mi equipo) → falta NADIE', async () => {
    await rechazaCon(null, { cardAlLlegar: true }, 'NADIE')
  })

  it('sin prepareOnArrival → falta AL_LLEGAR', async () => {
    await rechazaCon({ ...LISTA(), prepareOnArrival: false }, { cardAlLlegar: true }, 'AL_LLEGAR')
  })

  it('sin cardOnlineNadie → falta TARJETA_NADIE', async () => {
    await rechazaCon({ ...LISTA(), cardOnlineNadie: false }, { cardAlLlegar: true }, 'TARJETA_NADIE')
  })

  it('sin lastPaidArrivalPollAt en 7 días (nunca, o de hace 8) → falta CAJA', async () => {
    expect(AL_LLEGAR_SENAL_VENTANA_MS).toBe(7 * DIA)
    await rechazaCon({ ...LISTA(), lastPaidArrivalPollAt: null }, { cardAlLlegar: true }, 'CAJA')
    await rechazaCon({ ...LISTA(), lastPaidArrivalPollAt: hace(8) }, { cardAlLlegar: true }, 'CAJA')
  })

  it('el orden de lo que falta es NADIE, AL_LLEGAR, TARJETA_NADIE, CAJA (dice una sola cosa a la vez)', async () => {
    const nada = { ...LISTA(), requiresAcceptance: true, prepareOnArrival: false, cardOnlineNadie: false, lastPaidArrivalPollAt: null }
    await rechazaCon(nada, { cardAlLlegar: true }, 'NADIE')
    await rechazaCon({ ...nada, requiresAcceptance: false }, { cardAlLlegar: true }, 'AL_LLEGAR')
    await rechazaCon({ ...nada, requiresAcceptance: false, prepareOnArrival: true }, { cardAlLlegar: true }, 'TARJETA_NADIE')
    await rechazaCon({ ...nada, requiresAcceptance: false, prepareOnArrival: true, cardOnlineNadie: true }, { cardAlLlegar: true }, 'CAJA')
  })

  it('con todo cumplido y la marca de hace 6 días se prende; sólo escribe su columna', async () => {
    const tx = conTx(LISTA())
    const out = await updateSettings('v1', { cardAlLlegar: true }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardAlLlegar: true })
    expect(out.cardAlLlegar).toBe(true)
  })

  it('las condiciones se miden sobre lo que QUEDARÍA: quitar «al llegar» en el mismo parche no deja prenderla', async () => {
    await rechazaCon(LISTA(), { cardAlLlegar: true, prepareOnArrival: false }, 'AL_LLEGAR')
    await rechazaCon(LISTA(), { cardAlLlegar: true, cardOnlineNadie: false }, 'TARJETA_NADIE')
  })

  it('prender «al llegar» y la casilla en el mismo parche vale en una tienda «Nadie» con la tarjeta y la marca fresca', async () => {
    const tx = conTx({ ...LISTA(), prepareOnArrival: false })
    const out = await updateSettings('v1', { prepareOnArrival: true, cardAlLlegar: true }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ prepareOnArrival: true, cardAlLlegar: true })
    expect(out).toMatchObject({ prepareOnArrival: true, cardAlLlegar: true })
  })

  it('pasar a «Nadie» y prenderla en el mismo parche vale si lo demás ya está', async () => {
    const tx = conTx({ ...LISTA(), requiresAcceptance: true })
    const out = await updateSettings('v1', { requiresAcceptance: false, cardAlLlegar: true }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toMatchObject({
      requiresAcceptance: false,
      cardAlLlegar: true,
    })
    expect(out.cardAlLlegar).toBe(true)
  })
})

describe('cardAlLlegar: apagarla, repetirla y lo que apagar lo demás le hace', () => {
  it('apagarla nunca pide nada; repetirla ya prendida tampoco (sólo PRENDER lo exige)', async () => {
    const sinNada = { ...LISTA(), requiresAcceptance: true, prepareOnArrival: false, cardOnlineNadie: false, lastPaidArrivalPollAt: null }
    const apagar = conTx({ ...sinNada, cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: false }, 's1')
    expect((apagar.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardAlLlegar: false })
    const repetir = conTx({ ...sinNada, cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: true, minOrderAmount: 5 }, 's1')
    expect(repetir.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
  })

  it('apagar prepareOnArrival deja cardAlLlegar guardada en true (sólo deja de ofrecerse)', async () => {
    const tx = conTx({ ...LISTA(), cardAlLlegar: true })
    const out = await updateSettings('v1', { prepareOnArrival: false }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ prepareOnArrival: false })
    expect(out.prepareOnArrival).toBe(false)
    expect(out.cardAlLlegar).toBe(true)
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data).not.toHaveProperty('cardAlLlegar')
  })
})

describe('cardAlLlegar: la bitácora', () => {
  beforeEach(() => (logAction as jest.Mock).mockClear())

  it('el parche que la cambia trae cardAlLlegar: { de, a }', async () => {
    conTx(LISTA())
    await updateSettings('v1', { cardAlLlegar: true }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.cardAlLlegar).toEqual({ de: false, a: true })
    conTx({ ...LISTA(), cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: false }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data.cardAlLlegar).toEqual({ de: true, a: false })
  })

  it('repetir el mismo valor no deja { de, a }', async () => {
    conTx({ ...LISTA(), cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: true }, 's1')
    expect((logAction as jest.Mock).mock.calls.at(-1)[0].data).not.toHaveProperty('cardAlLlegar')
  })
})
