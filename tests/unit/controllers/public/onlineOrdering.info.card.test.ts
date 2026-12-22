import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'

jest.mock('@/services/online-ordering/presence.service', () => ({ __esModule: true, getAcceptingStatus: jest.fn() }))

import { getInfo } from '@/controllers/public/onlineOrdering.public.controller'
import { getAcceptingStatus } from '@/services/online-ordering/presence.service'

/** T8: el comercio de verdad (no un mock de `findCardMerchant`): la regla única `cardOnlineAvailable` lo consulta por `ecommerceMerchant`. */
const STRIPE = {
  id: 'em1',
  chargesEnabled: true,
  providerCredentials: { connectAccountId: 'acct_1' },
  provider: { code: 'STRIPE_CONNECT' },
}
const comercio = (cobra: boolean) => prismaMock.ecommerceMerchant.findMany.mockResolvedValue((cobra ? [STRIPE] : []) as any)

const res = () => {
  const r: any = {}
  r.status = jest.fn(() => r)
  r.json = jest.fn(() => r)
  return r
}
const state = (config: Record<string, unknown>, status = 'OPEN', reason: string | null = null) => ({
  status,
  reason,
  config: {
    acceptsPayAtPickup: true,
    acceptsCardOnline: false,
    requiresAcceptance: true,
    minOrderAmount: 0,
    defaultPrepMinutes: 15,
    hours: null,
    ...config,
  },
})
/** El texto de una consulta cruda, venga como plantilla o como `Prisma.sql`. */
const textoDe = (q: any): string => (Array.isArray(q) ? q : (q?.strings ?? [])).join('?')
const call = async () => {
  const r = res()
  await getInfo({ publicVenue: { id: 'v1', slug: 'flautas' } } as any, r)
  return r.json.mock.calls[0][0].data
}

beforeEach(() => prismaMock.venue.findUnique.mockResolvedValue({ name: 'Flautas', timezone: 'America/Mexico_City' } as any))

describe('GET /info paymentModes', () => {
  it('switch apagado: cardOnline false y ni siquiera consulta el comercio', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsCardOnline: false }))
    expect((await call()).paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
  })

  it('switch prendido y comercio cobrable: cardOnline true', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsCardOnline: true }))
    comercio(true)
    expect((await call()).paymentModes).toEqual({ payAtPickup: true, cardOnline: true })
  })

  it('switch prendido pero el comercio dejó de poder cobrar: cardOnline false', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsCardOnline: true }))
    comercio(false)
    expect((await call()).paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
  })
})

describe('GET /info sin ningún medio de pago vivo', () => {
  it('pickup apagado, tarjeta prendida y el comercio ya no cobra: la tienda NO está OPEN (PAUSED / NO_PAYMENT_MODE)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsPayAtPickup: false, acceptsCardOnline: true }))
    comercio(false)
    const d = await call()
    expect(d.paymentModes).toEqual({ payAtPickup: false, cardOnline: false })
    expect(d.status).toBe('PAUSED')
    expect(d.reason).toBe('NO_PAYMENT_MODE')
    expect(d.pausedUntil).toBeNull()
  })

  it('pickup apagado y tarjeta cobrando: sigue OPEN', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsPayAtPickup: false, acceptsCardOnline: true }))
    comercio(true)
    const d = await call()
    expect(d.status).toBe('OPEN')
    expect(d.reason).toBeNull()
  })

  it('con pagar al recoger prendido, aunque la tarjeta no cobre, sigue OPEN', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsPayAtPickup: true, acceptsCardOnline: true }))
    comercio(false)
    expect((await call()).status).toBe('OPEN')
  })

  it('un estado que ya no era OPEN conserva su motivo (no lo pisa)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(
      state({ acceptsPayAtPickup: false, acceptsCardOnline: false }, 'CLOSED', 'OUTSIDE_HOURS'),
    )
    const d = await call()
    expect(d.status).toBe('CLOSED')
    expect(d.reason).toBe('OUTSIDE_HOURS')
  })
})

describe('GET /info en «Nadie» (T8)', () => {
  it('anuncia cardOnline false (aunque el switch y Stripe estén listos), requiresAcceptance false y closesAt', async () => {
    comercio(true)
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ acceptsCardOnline: true, requiresAcceptance: false, hours: null }))
    const d = await call()
    expect(d.paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
    expect(d.requiresAcceptance).toBe(false)
    expect(d.closesAt).toBeNull()
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
  })

  it('con horario vigente, closesAt es el cierre de la franja en ISO (zona del negocio)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-04T18:00:00Z')) // miércoles 12:00 en CDMX (UTC-6)
    try {
      const day = { enabled: true, ranges: [{ open: '09:00', close: '20:00' }] }
      const hours = { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: day, sunday: day }
      ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ requiresAcceptance: false, hours }))
      expect((await call()).closesAt).toBe('2026-11-05T02:00:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('R56: a las 20:55 en «Nadie» con cierre a las 21:00 dice cerrado (último pedido para pagar en caja) y anuncia el cierre REAL', async () => {
    const real = jest.requireActual(
      '@/services/online-ordering/presence.service',
    ) as typeof import('@/services/online-ordering/presence.service')
    ;(getAcceptingStatus as jest.Mock).mockImplementation(real.getAcceptingStatus)
    const ahora = new Date('2026-11-05T02:55:00Z') // miércoles 20:55 en CDMX (UTC-6)
    jest.useFakeTimers({ now: ahora, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
    try {
      const day = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
      const hours = { monday: day, tuesday: day, wednesday: day, thursday: day, friday: day, saturday: day, sunday: day }
      prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
        venueId: 'v1',
        enabled: true,
        requiresAcceptance: false,
        acceptsPayAtPickup: true,
        acceptsCardOnline: false,
        manualPause: false,
        pausedUntil: null,
        minOrderAmount: 0,
        defaultPrepMinutes: 15,
        hours,
        lastToPayPollAt: new Date(ahora.getTime() - 30_000),
        lastInboxPollAt: null,
      } as any)
      prismaMock.onlineOrder.count.mockResolvedValue(0)
      prismaMock.onlineOrderCharge.count.mockResolvedValue(0)
      const d = await call()
      expect(d).toMatchObject({ status: 'CLOSED', reason: 'OUTSIDE_HOURS', requiresAcceptance: false })
      // La tienda puede decir «Ya no recibimos pedidos para pagar en caja hoy · cerramos a las 21:00».
      expect(d.closesAt).toBe('2026-11-05T03:00:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('«Mi equipo» anuncia requiresAcceptance true', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({}))
    expect((await call()).requiresAcceptance).toBe(true)
  })
})

describe('GET /info en «Nadie» con su propio interruptor (D661)', () => {
  const nadie = { requiresAcceptance: false, acceptsCardOnline: false, cardOnlineNadie: true }

  it('con el interruptor, una caja capaz que recibió una respuesta rápida hace 30 s y Stripe listo: anuncia cardOnline true', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(nadie))
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ cardAlertFastPollAt: new Date(Date.now() - 30_000) } as any)
    comercio(true)
    expect((await call()).paymentModes).toEqual({ payAtPickup: true, cardOnline: true })
  })

  it('Ruling 7: si ninguna caja capaz recibió una respuesta rápida en 90 s (aunque una lenta haya sondeado hace 1 min): cardOnline false (la tienda sigue con pagar en caja)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(nadie))
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
      cardAlertFastPollAt: new Date(Date.now() - 91_000),
      lastCardAlertPollAt: new Date(Date.now() - 60_000),
    } as any)
    comercio(true)
    const d = await call()
    expect(d.paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
    expect(d.status).toBe('OPEN')
  })
})

describe('GET /info: ¿el negocio puede dar saldo a favor? (D661)', () => {
  const LLAVE = 'ab'.repeat(32)
  const antes = { code: process.env.GIFT_CARD_CODE_KEY, hmac: process.env.GIFT_CARD_HMAC_KEY }
  const restaurar = (k: 'GIFT_CARD_CODE_KEY' | 'GIFT_CARD_HMAC_KEY', v: string | undefined) =>
    v === undefined ? delete process.env[k] : (process.env[k] = v)
  afterEach(() => {
    restaurar('GIFT_CARD_CODE_KEY', antes.code)
    restaurar('GIFT_CARD_HMAC_KEY', antes.hmac)
  })

  it('info trae storeCredit', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({}))
    process.env.GIFT_CARD_CODE_KEY = LLAVE
    process.env.GIFT_CARD_HMAC_KEY = LLAVE
    expect((await call()).storeCredit).toBe(true)
    // Sin las llaves del servidor no se puede crear ningún sobre: la tienda no promete saldo a favor.
    delete process.env.GIFT_CARD_HMAC_KEY
    expect((await call()).storeCredit).toBe(false)
  })
})

describe('GET /info alLlegar (pedir sin caja prendida, aditivo)', () => {
  const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
  const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
  const NADIE = { requiresAcceptance: false, enabled: true, prepareOnArrival: true, hours: HORARIO }
  // Codex C6: «¿hay caja capaz?» es un EXISTS en SQL; aquí sólo su respuesta.
  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([{ hay: true }] as any)
  })

  it('apagada: null y ni siquiera mira las cajas', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ ...NADIE, prepareOnArrival: false }, 'OFFLINE', 'NO_DEVICE'))
    expect((await call()).alLlegar).toBeNull()
    const sqls = prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => textoDe(c[0]))
    expect(sqls.some((q: string) => q.includes('OnlineOrderingCajaSignal'))).toBe(false)
  })

  it('«Nadie» sin caja viva y con caja capaz: permitido con su ventana en ISO', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    const a = (await call()).alLlegar
    expect(a).toMatchObject({ permitido: true })
    expect(new Date(a.valeHasta).toISOString()).toBe(a.valeHasta)
  })

  it('sólo tarjeta: null (no aplica); con una pausa a mano: permitido false', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ ...NADIE, acceptsPayAtPickup: false }, 'OFFLINE', 'NO_DEVICE'))
    expect((await call()).alLlegar).toBeNull()
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ ...NADIE, manualPause: true }, 'PAUSED', 'MANUAL_PAUSE'))
    expect((await call()).alLlegar).toEqual({ permitido: false, abrimos: null, valeHasta: null })
  })
})

/**
 * hz:be9ff982:D1 (Task 4): `/info` agrega `tarjetaAlLlegar` (aditivo y opcional) cuando la tienda ofrece pagar con tarjeta al pedir con la
 * caja apagada. `paymentModes.cardOnline` (la tarjeta de AHORA) no cambia: la tienda decide con las dos qué enseña.
 */
describe('GET /info tarjetaAlLlegar (tarjeta con la caja apagada, aditivo)', () => {
  const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
  const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
  const NADIE = {
    requiresAcceptance: false,
    enabled: true,
    prepareOnArrival: true,
    cardOnlineNadie: true,
    cardAlLlegar: true,
    hours: HORARIO,
  }
  /** La caja avisa en «sondeo rápido»: el SQL de pagados dice `hayPagados`; el de la fase 1 (`alLlegar`) siempre dice que sí. */
  const cajas = (hayPagados: boolean) =>
    prismaMock.$queryRaw.mockImplementation(((q: any) =>
      Promise.resolve([{ hay: textoDe(q).includes('ultimaCapazPagadosAt') ? hayPagados : true }])) as any)

  /** `/info` lee el reloj de verdad: se fija el miércoles 2-dic-2026 a las 12:00 en CDMX (en horario, cierra a las 21:00). */
  const MEDIODIA = new Date('2026-12-02T18:00:00.000Z')
  const fijarReloj = (ahora: Date) =>
    jest.useFakeTimers({ now: ahora, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
  afterEach(() => jest.useRealTimers())

  beforeEach(() => {
    fijarReloj(MEDIODIA)
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Un negocio', timezone: 'America/Mexico_City', phone: '5512345678' } as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ cardAlertFastPollAt: null } as any)
    comercio(true)
    cajas(true)
  })

  it('tienda sin caja viva, todo prendido y caja capaz de pagados: trae la ventana en ISO; cardOnline y alLlegar quedan como antes', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    const d = await call()
    expect(d.tarjetaAlLlegar).toEqual({ valeHasta: '2026-12-03T03:00:00.000Z', abrimos: null })
    // La ventana es la misma de «al llegar» (decisión 10: la de la fase 1).
    expect(d.tarjetaAlLlegar.valeHasta).toBe(d.alLlegar.valeHasta)
    expect(d.paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
  })

  it('cerrada de noche: trae `abrimos` (la siguiente apertura) y el cierre de ese día, en ISO', async () => {
    fijarReloj(new Date('2026-12-03T04:00:00.000Z')) // miércoles 22:00 en CDMX
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'CLOSED', 'OUTSIDE_HOURS'))
    expect((await call()).tarjetaAlLlegar).toEqual({ valeHasta: '2026-12-04T03:00:00.000Z', abrimos: '2026-12-03T15:00:00.000Z' })
  })

  it('sin caja capaz de pagados: `tarjetaAlLlegar` null y todo lo demás igual que sin la función', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    cajas(false)
    const d = await call()
    expect(d.tarjetaAlLlegar).toBeNull()
    expect(d.paymentModes).toEqual({ payAtPickup: true, cardOnline: false })
    expect(d.alLlegar).toMatchObject({ permitido: true })
  })

  it('con la casilla apagada: null, y ni mira el teléfono ni las cajas de pagados ni el comercio', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state({ ...NADIE, cardAlLlegar: false }, 'OFFLINE', 'NO_DEVICE'))
    const d = await call()
    expect(d.tarjetaAlLlegar).toBeNull()
    const sqls = prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => textoDe(c[0]))
    expect(sqls.some((q: string) => q.includes('ultimaCapazPagadosAt'))).toBe(false)
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
  })

  it('un negocio sin teléfono de contacto no la ofrece (la clienta lo necesita para pedir su devolución)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Un negocio', timezone: 'America/Mexico_City', phone: '  ' } as any)
    expect((await call()).tarjetaAlLlegar).toBeNull()
  })

  it('OPEN con la tarjeta de ahora disponible: tarjetaAlLlegar null y cardOnline true (la clienta paga como siempre)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OPEN', null))
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ cardAlertFastPollAt: new Date(Date.now() - 30_000) } as any)
    const d = await call()
    expect(d.paymentModes.cardOnline).toBe(true)
    expect(d.tarjetaAlLlegar).toBeNull()
  })

  it('OPEN sin sondeo rápido: la tarjeta de ahora no se ofrece y la de «al llegar» sí', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OPEN', null))
    const d = await call()
    expect(d.paymentModes.cardOnline).toBe(false)
    expect(d.tarjetaAlLlegar).toEqual({ valeHasta: '2026-12-03T03:00:00.000Z', abrimos: null })
  })

  it('OPEN en «Nadie»: `/info` pasa a la regla la tarjeta de ahora que ya midió, y ésta no la vuelve a medir (una sola lectura del sondeo, así no pueden discrepar)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OPEN', null))
    const d = await call()
    expect(d.paymentModes.cardOnline).toBe(false)
    expect(d.tarjetaAlLlegar).toEqual({ valeHasta: '2026-12-03T03:00:00.000Z', abrimos: null })
    expect(prismaMock.onlineOrderingSettings.findUnique).toHaveBeenCalledTimes(1)
  })

  it('el teléfono de la ficha lo lee `/info` una sola vez: la regla no vuelve a pedirlo', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    await call()
    expect(prismaMock.venue.findUnique).toHaveBeenCalledTimes(1)
  })

  it('si la regla falla (la base no contesta), `/info` responde igual, sin el campo ofrecido y con un aviso en el log: la tienda no se cae', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state(NADIE, 'OFFLINE', 'NO_DEVICE'))
    prismaMock.$queryRaw.mockImplementation(((q: any) =>
      textoDe(q).includes('ultimaCapazPagadosAt')
        ? Promise.reject(new Error('conexión perdida'))
        : Promise.resolve([{ hay: true }])) as any)
    const d = await call()
    expect(d.status).toBe('OFFLINE')
    expect(d.tarjetaAlLlegar).toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('tarjetaAlLlegar'), expect.objectContaining({ venueId: 'v1' }))
  })
})
