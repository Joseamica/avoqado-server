/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1), tarea 2: la casilla del dueño `cardAlLlegar`. Sólo se PRENDE con «Nadie», «pedir con la
 * caja apagada», la tarjeta de «Nadie» y una caja capaz de pagados vigente (`hayCajaCapazDePagados`, que lee la señal por aparato y persona).
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { settingsPatchBody } from '@/schemas/online-ordering.schema'
import { hayCajaCapazDePagados } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { DEFAULT_CONFIG, getSettings, updateSettings } from '@/services/online-ordering/settings.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))
// La señal de caja se prueba contra Postgres (`alLlegar.cajas.integration.test.ts`); aquí sólo su respuesta (y que se lea con la `tx` del guardado).
jest.mock('@/services/online-ordering/alLlegar/cajaSignal.service', () => ({
  ...jest.requireActual('@/services/online-ordering/alLlegar/cajaSignal.service'),
  __esModule: true,
  estadoDeCajas: jest.fn(async () => ({ hayCapaz: true, viejas: [], hayMasViejas: false })),
  hayCajaCapazDePagados: jest.fn(),
}))
const hayPagados = hayCajaCapazDePagados as jest.Mock
beforeEach(() => hayPagados.mockReset().mockResolvedValue(true))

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
const LISTA = () => row({ prepareOnArrival: true, cardOnlineNadie: true, cardAlLlegar: false, lastCardAlertPollAt: hace(1) })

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
    await expect(getSettings('v1')).resolves.toMatchObject({ cardAlLlegar: false })
  })

  it('una fila prendida se lee prendida', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue(row({ cardAlLlegar: true }) as any)
    await expect(getSettings('v1')).resolves.toMatchObject({ cardAlLlegar: true })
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

  it('sin caja capaz de pagados → falta CAJA, y se lee con la MISMA tx del guardado y la hora del servidor', async () => {
    hayPagados.mockResolvedValue(false)
    const tx = conTx(LISTA())
    await expect(updateSettings('v1', { cardAlLlegar: true }, 's1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'CARD_AL_LLEGAR_REQUIRES',
      details: { falta: 'CAJA' },
      message:
        'Ninguna caja puede recibir pedidos pagados todavía: actualiza la terminal o el POS y ábrelo una vez con alguien que pueda cobrar.',
    })
    expect(tx.onlineOrderingSettings.upsert).not.toHaveBeenCalled()
    expect(hayPagados).toHaveBeenCalledTimes(1)
    expect(hayPagados).toHaveBeenCalledWith('v1', expect.any(Date), tx)
    const [, ahoraDelServidor] = hayPagados.mock.calls[0]
    expect(Math.abs(ahoraDelServidor.getTime() - Date.now())).toBeLessThan(5_000)
  })

  it('el orden de lo que falta es NADIE, AL_LLEGAR, TARJETA_NADIE, CAJA (dice una sola cosa a la vez)', async () => {
    hayPagados.mockResolvedValue(false)
    const nada = { ...LISTA(), requiresAcceptance: true, prepareOnArrival: false, cardOnlineNadie: false }
    await rechazaCon(nada, { cardAlLlegar: true }, 'NADIE')
    await rechazaCon({ ...nada, requiresAcceptance: false }, { cardAlLlegar: true }, 'AL_LLEGAR')
    await rechazaCon({ ...nada, requiresAcceptance: false, prepareOnArrival: true }, { cardAlLlegar: true }, 'TARJETA_NADIE')
    // La señal de la caja (una consulta SQL) sólo se lee cuando lo anterior ya está cumplido.
    expect(hayPagados).not.toHaveBeenCalled()
    await rechazaCon({ ...nada, requiresAcceptance: false, prepareOnArrival: true, cardOnlineNadie: true }, { cardAlLlegar: true }, 'CAJA')
    expect(hayPagados).toHaveBeenCalledTimes(1)
  })

  it('con todo cumplido y una caja capaz de pagados se prende; sólo escribe su columna', async () => {
    const tx = conTx(LISTA())
    const out = await updateSettings('v1', { cardAlLlegar: true }, 's1')
    expect((tx.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardAlLlegar: true })
    expect(out.cardAlLlegar).toBe(true)
  })

  it('las condiciones se miden sobre lo que QUEDARÍA: quitar «al llegar» en el mismo parche no deja prenderla', async () => {
    await rechazaCon(LISTA(), { cardAlLlegar: true, prepareOnArrival: false }, 'AL_LLEGAR')
    await rechazaCon(LISTA(), { cardAlLlegar: true, cardOnlineNadie: false }, 'TARJETA_NADIE')
  })

  it('prender «al llegar» y la casilla en el mismo parche vale en una tienda «Nadie» con la tarjeta y una caja capaz', async () => {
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
    hayPagados.mockResolvedValue(false)
    const sinNada = { ...LISTA(), requiresAcceptance: true, prepareOnArrival: false, cardOnlineNadie: false }
    const apagar = conTx({ ...sinNada, cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: false }, 's1')
    expect((apagar.onlineOrderingSettings.upsert.mock.calls[0][0] as any).update).toEqual({ cardAlLlegar: false })
    const repetir = conTx({ ...sinNada, cardAlLlegar: true })
    await updateSettings('v1', { cardAlLlegar: true, minOrderAmount: 5 }, 's1')
    expect(repetir.onlineOrderingSettings.upsert).toHaveBeenCalledTimes(1)
    expect(hayPagados).not.toHaveBeenCalled()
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
