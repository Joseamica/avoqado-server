import logger from '@/config/logger'
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/online-ordering/presence.service', () => ({
  __esModule: true,
  getAcceptingStatus: jest.fn(async () => ({ status: 'OPEN', reason: null, config: {} })),
  storeView: jest.fn(() => ({ status: 'OPEN' })),
  proximaHoraLimite: jest.fn(async () => null),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({
  __esModule: true,
  getSettings: jest.fn(),
  getSettingsWithSaved: jest.fn(),
  storeRequirements: jest.fn(async () => ({ address: true, phone: true, privacyNotice: true })),
}))
// La señal de caja se prueba contra Postgres; aquí sólo las respuestas de «¿hay caja capaz de pagados?» y «¿… de salidas?» (la otra lectura,
// `estadoDeCajas`, sigue real).
jest.mock('@/services/online-ordering/alLlegar/cajaSignal.service', () => ({
  ...jest.requireActual('@/services/online-ordering/alLlegar/cajaSignal.service'),
  __esModule: true,
  hayCajaCapazDePagados: jest.fn(async () => false),
  hayCajaCapazDeSalidas: jest.fn(async () => false),
}))

// La regla de ofrecer la tarjeta con la caja apagada se prueba aparte (`alLlegar/tarjetaAlLlegar.test.ts`); aquí sólo su respuesta.
jest.mock('@/services/online-ordering/alLlegar/tarjetaAlLlegar', () => ({
  __esModule: true,
  tarjetaAlLlegar: jest.fn(async () => ({ permitido: false, motivo: 'APAGADO' })),
}))

import { getSettings, getSettingsWithSaved } from '@/services/online-ordering/settings.service'
import { hayCajaCapazDePagados, hayCajaCapazDeSalidas } from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { tarjetaAlLlegar } from '@/services/online-ordering/alLlegar/tarjetaAlLlegar'
import { settingsView } from '@/services/online-ordering/settingsView.service'
import { settingsPatchBody } from '@/schemas/online-ordering.schema'

const SETTINGS = { enabled: true, acceptsCardOnline: true, lastInboxPollAt: null }
const M = (o: Record<string, unknown> = {}) => ({
  id: 'em1',
  chargesEnabled: true,
  providerCredentials: { connectAccountId: 'acct_1' },
  provider: { code: 'STRIPE_CONNECT' },
  ...o,
})

// El mock de getSettingsWithSaved sigue a getSettings (cada prueba cambia getSettings); `saved` por omisión true.
let SAVED = true
beforeEach(() => {
  SAVED = true
  ;(getSettings as jest.Mock).mockResolvedValue(SETTINGS)
  ;(getSettingsWithSaved as jest.Mock).mockImplementation(async () => ({ settings: await (getSettings as jest.Mock)(), saved: SAVED }))
})

describe('settingsView.card', () => {
  it('sin ningún comercio Stripe Connect: NOT_CONNECTED', async () => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    expect((await settingsView('v1')).card).toEqual({ enabled: true, merchantStatus: 'NOT_CONNECTED' })
  })

  it('hay comercio pero ninguno cobra (chargesEnabled false): NOT_CHARGEABLE', async () => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([M({ chargesEnabled: false })] as any)
    expect((await settingsView('v1')).card.merchantStatus).toBe('NOT_CHARGEABLE')
  })

  it('al menos uno cobrable: READY, con UNA sola consulta acotada', async () => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([M({ chargesEnabled: false }), M({ id: 'em2' })] as any)
    expect((await settingsView('v1')).card.merchantStatus).toBe('READY')
    expect(prismaMock.ecommerceMerchant.findMany).toHaveBeenCalledTimes(1)
    expect((prismaMock.ecommerceMerchant.findMany.mock.calls[0][0] as any).take).toBeGreaterThan(0)
  })

  it('card.enabled refleja el switch aunque el comercio ya no cobre', async () => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    expect((await settingsView('v1')).card).toEqual({ enabled: true, merchantStatus: 'NOT_CONNECTED' })
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, acceptsCardOnline: false })
    expect((await settingsView('v1')).card.enabled).toBe(false)
  })
})

describe('settingsView: ¿Quién confirma? (T5)', () => {
  beforeEach(() => prismaMock.ecommerceMerchant.findMany.mockResolvedValue([]))

  it('trae requiresAcceptance y lastToPayPollAt en ISO', async () => {
    const at = new Date('2026-11-05T10:00:00.000Z')
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, requiresAcceptance: false, lastToPayPollAt: at })
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING' } as any)
    const v = await settingsView('v1')
    expect(v.requiresAcceptance).toBe(false)
    expect(v.lastToPayPollAt).toBe(at.toISOString())
  })

  it('lastToPayPollAt null sigue siendo null', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, requiresAcceptance: true, lastToPayPollAt: null })
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'RESTAURANT' } as any)
    expect((await settingsView('v1')).lastToPayPollAt).toBeNull()
  })

  it('una tienda de ropa sugiere «Nadie» (suggestedRequiresAcceptance false) aunque hoy esté en «Mi equipo»; un restaurante sugiere «Mi equipo»', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, requiresAcceptance: true, lastToPayPollAt: null })
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING' } as any)
    const ropa = await settingsView('v1')
    expect(ropa.requiresAcceptance).toBe(true)
    expect(ropa.suggestedRequiresAcceptance).toBe(false)
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'RESTAURANT' } as any)
    expect((await settingsView('v1')).suggestedRequiresAcceptance).toBe(true)
  })

  it('un FITNESS_STUDIO sugiere «Nadie» (suggestedRequiresAcceptance false)', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, requiresAcceptance: true, lastToPayPollAt: null })
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'FITNESS_STUDIO' } as any)
    expect((await settingsView('v1')).suggestedRequiresAcceptance).toBe(false)
  })
})

describe('settingsView.hasSavedSettings (T18)', () => {
  beforeEach(() => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING' } as any)
  })

  it('sin fila de ajustes: false', async () => {
    SAVED = false
    expect((await settingsView('v1')).hasSavedSettings).toBe(false)
  })

  it('con fila de ajustes: true', async () => {
    expect((await settingsView('v1')).hasSavedSettings).toBe(true)
  })

  it('con preloaded (lo que acaba de escribir el PUT): true, sin leer la fila otra vez', async () => {
    SAVED = false
    expect((await settingsView('v1', SETTINGS as any)).hasSavedSettings).toBe(true)
    expect(getSettingsWithSaved).not.toHaveBeenCalled()
  })
})

describe('D661 · D2: cardNadie dice si la tarjeta de «No, entran solos» se ofrece AHORA (bloque nuevo y opcional)', () => {
  const RAPIDO = new Date(Date.now() - 20_000)
  const VIEJO = new Date(Date.now() - 10 * 60_000)
  const NADIE = { ...SETTINGS, acceptsCardOnline: false, requiresAcceptance: false, cardOnlineNadie: true, lastToPayPollAt: null }
  /** La fila de ajustes con sus latidos de la caja que avisa (los lee la misma lectura de los ajustes). */
  const conAvisos = (settings: Record<string, unknown>, avisos: { lastCardAlertPollAt: Date | null; cardAlertFastPollAt: Date | null }) => {
    ;(getSettingsWithSaved as jest.Mock).mockResolvedValue({ settings, saved: true, cardAlerts: avisos })
    // `cardOnlineAvailable` (la regla de /info y del borrador) relee la marca rápida.
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ cardAlertFastPollAt: avisos.cardAlertFastPollAt } as any)
  }
  beforeEach(() => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([M()] as any)
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING' } as any)
  })

  it('prendida y con una caja que recibió una respuesta rápida hace menos de 90 s: offeredNow true y las horas en ISO', async () => {
    conAvisos(NADIE, { lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: RAPIDO })
    expect((await settingsView('v1')).cardNadie).toEqual({
      enabled: true,
      lastAlertAt: RAPIDO.toISOString(),
      fastAlertAt: RAPIDO.toISOString(),
      offeredNow: true,
    })
  })

  it('prendida pero ninguna caja avisando ahora (sin respuesta rápida reciente): offeredNow false', async () => {
    conAvisos(NADIE, { lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: VIEJO })
    expect((await settingsView('v1')).cardNadie).toEqual({
      enabled: true,
      lastAlertAt: RAPIDO.toISOString(),
      fastAlertAt: VIEJO.toISOString(),
      offeredNow: false,
    })
    conAvisos(NADIE, { lastCardAlertPollAt: null, cardAlertFastPollAt: null })
    expect((await settingsView('v1')).cardNadie).toEqual({ enabled: true, lastAlertAt: null, fastAlertAt: null, offeredNow: false })
  })

  it('apagada, o la tienda en «Mi equipo»: offeredNow false aunque una caja esté avisando', async () => {
    conAvisos({ ...NADIE, cardOnlineNadie: false }, { lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: RAPIDO })
    expect((await settingsView('v1')).cardNadie).toMatchObject({ enabled: false, offeredNow: false })
    conAvisos({ ...NADIE, requiresAcceptance: true, acceptsCardOnline: true }, { lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: RAPIDO })
    expect((await settingsView('v1')).cardNadie).toMatchObject({ enabled: true, offeredNow: false })
  })

  it('lo de antes no cambia: card y los demás campos siguen igual; las horas de la caja no se cuelan como campos sueltos', async () => {
    conAvisos(NADIE, { lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: RAPIDO })
    const v = await settingsView('v1')
    expect(v.card).toEqual({ enabled: false, merchantStatus: 'READY' })
    expect(v).toMatchObject({ requiresAcceptance: false, cardOnlineNadie: true, hasSavedSettings: true })
    expect(v).not.toHaveProperty('lastCardAlertPollAt')
    expect(v).not.toHaveProperty('cardAlertFastPollAt')
  })

  it('con preloaded (el PUT) lee los latidos de la caja en una lectura chica, sin releer los ajustes', async () => {
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ lastCardAlertPollAt: RAPIDO, cardAlertFastPollAt: RAPIDO } as any)
    expect((await settingsView('v1', NADIE as any)).cardNadie).toEqual({
      enabled: true,
      lastAlertAt: RAPIDO.toISOString(),
      fastAlertAt: RAPIDO.toISOString(),
      offeredNow: true,
    })
    expect(getSettingsWithSaved).not.toHaveBeenCalled()
  })
})

describe('D662 v5 (Codex p2v4-r5 #2): una sola foto por respuesta', () => {
  beforeEach(() => prismaMock.ecommerceMerchant.findMany.mockResolvedValue([]))

  it('si el estado se armó con ajustes releídos (alguien apagó o quitó la pausa mientras esperaba), TODA la respuesta sale de ésos', async () => {
    const { getAcceptingStatus, storeView } = jest.requireMock('@/services/online-ordering/presence.service')
    const viejos = {
      ...SETTINGS,
      enabled: true,
      pausedUntil: '2026-11-20T18:15:00.000Z',
      manualPause: false,
      updatedAt: new Date('2026-11-20T18:00:00.000Z'),
      version: 4,
    }
    // Codex p2v5-r4 #5: la versión es el entero que sube la base; la hora de Prisma puede venir MENOR en un guardado posterior.
    const nuevos = { ...viejos, enabled: false, pausedUntil: null, updatedAt: new Date('2026-11-20T17:59:59.000Z'), version: 5 }
    ;(getSettings as jest.Mock).mockResolvedValue(viejos)
    ;(getAcceptingStatus as jest.Mock).mockResolvedValueOnce({
      status: 'DISABLED',
      reason: 'NOT_ENABLED',
      config: { enabled: false, pausedUntil: null, manualPause: false },
      versionDeAjustes: nuevos.version,
      ajustesUsados: nuevos,
    })
    ;(storeView as jest.Mock).mockReturnValueOnce({ status: 'DISABLED' })
    const v = await settingsView('v1')
    expect(v.store).toEqual({ status: 'DISABLED' })
    expect(v.enabled).toBe(false)
    expect(v.pausedUntil).toBeNull()
    expect(v.storeVersion).toBe(5)
    expect(v).not.toHaveProperty('version')
  })

  it('sin relectura usa los ajustes leídos (como hoy)', async () => {
    const v = await settingsView('v1')
    expect(v.enabled).toBe(true)
    expect(v.card.enabled).toBe(true)
  })

  it('D661 + D662: si la relectura ya está en «Nadie» con su tarjeta prendida, cardNadie sale de ésos (offeredNow se vuelve a medir)', async () => {
    const { getAcceptingStatus } = jest.requireMock('@/services/online-ordering/presence.service')
    const RAPIDO = new Date(Date.now() - 20_000)
    const nuevos = { ...SETTINGS, requiresAcceptance: false, cardOnlineNadie: true, version: 6 }
    ;(getAcceptingStatus as jest.Mock).mockResolvedValueOnce({
      status: 'OPEN',
      reason: null,
      config: {},
      versionDeAjustes: 6,
      ajustesUsados: nuevos,
    })
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([M()] as any)
    prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({ cardAlertFastPollAt: RAPIDO } as any)
    const v = await settingsView('v1')
    // Lo leído era «Mi equipo» (offeredNow false); la respuesta sale toda de la relectura.
    expect(v.cardNadie).toMatchObject({ enabled: true, offeredNow: true })
    expect(v.requiresAcceptance).toBe(false)
  })
})

/** Pedir sin caja prendida (§3.9, Task 6a): el interruptor dice si se puede prender y qué cajas siguen con la app vieja. */
describe('settingsView: «al llegar» (6a)', () => {
  beforeEach(() => prismaMock.ecommerceMerchant.findMany.mockResolvedValue([]))

  /** Codex C6: el filtro de las cajas va en SQL; `$queryRaw` contesta el EXISTS de la capaz o la lista de viejas ya agrupada. */
  const cajas = (hay: boolean, viejas: object[] = []) =>
    prismaMock.$queryRaw.mockImplementation(((q: any) =>
      Promise.resolve((Array.isArray(q) ? q.join('') : '').includes('SELECT EXISTS') ? [{ hay }] : viejas)) as any)

  it('sin caja capaz: alLlegarBloqueo NO_AL_LLEGAR_DEVICE y sin cajas viejas; trae prepareOnArrival', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, prepareOnArrival: false })
    cajas(false)
    const v = await settingsView('v1')
    expect(v.prepareOnArrival).toBe(false)
    expect(v.alLlegarBloqueo).toBe('NO_AL_LLEGAR_DEVICE')
    expect(v.alLlegarCajasViejas).toEqual([])
    expect(v.alLlegarCajasViejasHayMas).toBe(false)
  })

  it('Codex M5: si leer las cajas falla, la vista no se cae: sin bloqueo, sin aviso y un logger.warn', async () => {
    prismaMock.$queryRaw.mockRejectedValue(new Error('conexión perdida'))
    const v = await settingsView('v1')
    expect(v.alLlegarBloqueo).toBeNull()
    expect(v.alLlegarCajasViejas).toEqual([])
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('estado de las cajas'), expect.objectContaining({ venueId: 'v1' }))
  })

  it('con una capaz y una vieja en otro aparato: sin bloqueo, y la vieja sale en el aviso con su app y su camino', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, prepareOnArrival: true })
    cajas(true, [{ deviceKey: 'AVQD-1', terminalId: 't1', appVersion: '2.21.3' }])
    prismaMock.terminal.findMany.mockResolvedValue([{ id: 't1', name: 'Caja 1', type: 'TPV_ANDROID', brand: 'PAX' }] as any)
    const v = await settingsView('v1')
    expect(v.prepareOnArrival).toBe(true)
    expect(v.alLlegarBloqueo).toBeNull()
    expect(v.alLlegarCajasViejas).toEqual([
      { deviceKey: 'AVQD-1', terminalId: 't1', nombre: 'Caja 1', app: 'TPV_PAX', version: '2.21.3', camino: 'AVISO_TPV' },
    ])
  })
})

/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1, tarea 2): la casilla del dueño sigue como booleano `cardAlLlegar` (igual que `cardOnlineNadie`:
 * GET y PUT nunca traen la misma llave con dos tipos) y el bloque `cardLlegada` (como `cardNadie`) dice si hay una caja capaz de pagados.
 */
describe('settingsView: cardAlLlegar y cardLlegada (hz:be9ff982:D1)', () => {
  beforeEach(() => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockResolvedValue([{ hay: true }] as any)
    ;(hayCajaCapazDePagados as jest.Mock).mockReset().mockResolvedValue(false)
    ;(tarjetaAlLlegar as jest.Mock).mockReset().mockResolvedValue({ permitido: false, motivo: 'APAGADO' })
  })

  it('apagada y sin caja capaz: el booleano en false y cardLlegada { enabled: false, cajaCapaz: false }', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: false })
    const v = await settingsView('v1')
    expect(v.cardAlLlegar).toBe(false)
    expect(v.cardLlegada).toEqual({ enabled: false, cajaCapaz: false, offeredNow: false })
  })

  it('prendida y con caja capaz: el booleano en true y cardLlegada { enabled: true, cajaCapaz: true, offeredNow: false } (la regla de ofrecer dice que no)', async () => {
    ;(hayCajaCapazDePagados as jest.Mock).mockResolvedValue(true)
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, prepareOnArrival: false, cardAlLlegar: true })
    const v = await settingsView('v1')
    // Apagar «al llegar» deja la casilla guardada en true: la vista la sigue diciendo.
    expect(v.cardAlLlegar).toBe(true)
    expect(v.cardLlegada).toEqual({ enabled: true, cajaCapaz: true, offeredNow: false })
    expect(hayCajaCapazDePagados).toHaveBeenCalledWith('v1', expect.any(Date), expect.anything())
  })

  it('una fila anterior a la columna (sin el campo) sale apagada en cardLlegada', async () => {
    expect((await settingsView('v1')).cardLlegada).toEqual({ enabled: false, cajaCapaz: false, offeredNow: false })
  })

  it('si leer la señal de la caja falla, la vista no se cae: cajaCapaz false y un logger.warn', async () => {
    ;(hayCajaCapazDePagados as jest.Mock).mockRejectedValue(new Error('conexión perdida'))
    const v = await settingsView('v1')
    expect(v.cardLlegada.cajaCapaz).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('caja capaz de pagados'), expect.objectContaining({ venueId: 'v1' }))
  })

  it('un formulario que devuelve la vista tal cual al PUT no choca: cardAlLlegar es un booleano, nunca un objeto', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    const v = await settingsView('v1')
    expect(settingsPatchBody.safeParse({ cardAlLlegar: v.cardAlLlegar }).success).toBe(true)
  })

  it('lo de la caja vive sólo dentro de cardLlegada: ninguna marca de hora ni cajaCapaz sueltos en el nivel de arriba', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    const v = await settingsView('v1')
    expect(v).not.toHaveProperty('cajaCapaz')
    expect(Object.keys(v).filter(k => /^lastPaid/.test(k))).toEqual([])
  })

  // hz:be9ff982:D1 (Task 4, Ruling 1): `offeredNow` = `tarjetaAlLlegar(...).permitido` AHORA, para que el panel diga si la tienda la ofrece en este momento.
  it('offeredNow: lo que dice la regla de ofrecer (true si permite), evaluada con el estado de la tienda, su zona y la hora de la lectura', async () => {
    const { getAcceptingStatus } = jest.requireMock('@/services/online-ordering/presence.service')
    const estado = { status: 'OFFLINE', reason: 'NO_DEVICE', config: { cardAlLlegar: true } }
    ;(getAcceptingStatus as jest.Mock).mockResolvedValueOnce(estado)
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING', timezone: 'America/Monterrey' } as any)
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    ;(tarjetaAlLlegar as jest.Mock).mockResolvedValue({ permitido: true, valeHasta: new Date(), abrimos: null })
    const v = await settingsView('v1')
    expect(v.cardLlegada.offeredNow).toBe(true)
    expect(tarjetaAlLlegar).toHaveBeenCalledWith(estado, 'v1', 'America/Monterrey', expect.any(Date), expect.anything(), expect.anything())
  })

  it('le pasa a la regla la tarjeta de ahora que la vista ya midió (`offeredNow` de «Nadie»): no se lee dos veces', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    await settingsView('v1')
    expect(tarjetaAlLlegar).toHaveBeenCalledWith(expect.anything(), 'v1', expect.any(String), expect.any(Date), expect.anything(), {
      cardOnlineAhora: expect.any(Boolean),
    })
  })

  it('offeredNow false cuando la regla no permite (cualquier motivo)', async () => {
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    ;(tarjetaAlLlegar as jest.Mock).mockResolvedValue({ permitido: false, motivo: 'SIN_CAJA_CAPAZ' })
    expect((await settingsView('v1')).cardLlegada.offeredNow).toBe(false)
  })

  it('sin zona del negocio usa la de México, como /info', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ type: 'CLOTHING' } as any)
    await settingsView('v1')
    expect(tarjetaAlLlegar).toHaveBeenCalledWith(
      expect.anything(),
      'v1',
      'America/Mexico_City',
      expect.any(Date),
      expect.anything(),
      expect.anything(),
    )
  })

  it('si la regla falla, la vista no se cae: offeredNow false, el resto de cardLlegada intacto y un logger.warn', async () => {
    ;(hayCajaCapazDePagados as jest.Mock).mockResolvedValue(true)
    ;(getSettings as jest.Mock).mockResolvedValue({ ...SETTINGS, cardAlLlegar: true })
    ;(tarjetaAlLlegar as jest.Mock).mockRejectedValue(new Error('conexión perdida'))
    const v = await settingsView('v1')
    expect(v.cardLlegada).toEqual({ enabled: true, cajaCapaz: true, offeredNow: false })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('tarjeta con la caja apagada'),
      expect.objectContaining({ venueId: 'v1' }),
    )
  })
})

/**
 * Shake al salir (hz:a5bfc2b4:D1): sin una caja que muestre lo ya pagado que espera su hora, la tienda no ofrece pedir para la salida aunque
 * el dueño haya puesto el número. El panel lee esto para decirle por qué, y sólo si su negocio tiene clases.
 */
describe('settingsView: salidas', () => {
  beforeEach(() => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'clase' } as any)
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([])
    prismaMock.$queryRaw.mockResolvedValue([{ hay: true }] as any)
    ;(hayCajaCapazDePagados as jest.Mock).mockReset().mockResolvedValue(false)
  })

  it.each([true, false])('dice si hay una caja que los muestre (%s), aparte de la de los pagados con tarjeta', async hay => {
    ;(hayCajaCapazDeSalidas as jest.Mock).mockReset().mockResolvedValue(hay)
    const v = await settingsView('v1')
    expect(v.salidas).toEqual({ cajaCapaz: hay, hayClases: true })
    expect(v.cardLlegada.cajaCapaz).toBe(false)
    expect(hayCajaCapazDeSalidas).toHaveBeenCalledWith('v1', expect.any(Date), expect.anything())
  })

  it('🔴 si la lectura falla, `true`: un aviso falso confunde más que ninguno; la vista no se cae y queda en el log', async () => {
    ;(hayCajaCapazDeSalidas as jest.Mock).mockReset().mockRejectedValue(new Error('conexión perdida'))
    expect((await settingsView('v1')).salidas).toEqual({ cajaCapaz: true, hayClases: true })
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('salida de una clase'), expect.objectContaining({ venueId: 'v1' }))
  })

  it('dice si el negocio tiene clases: basta una activa y sin borrar', async () => {
    expect((await settingsView('v1')).salidas.hayClases).toBe(true)
    prismaMock.product.findFirst.mockResolvedValue(null)
    expect((await settingsView('v1')).salidas.hayClases).toBe(false)
    expect(prismaMock.product.findFirst).toHaveBeenCalledWith({
      where: { venueId: 'v1', type: 'CLASS', active: true, deletedAt: null },
      select: { id: true },
    })
  })

  it('🔴 si no se pudo leer si tiene clases, `true`: la vista no se cae, el aviso se queda como estaba y queda en el log', async () => {
    prismaMock.product.findFirst.mockRejectedValue(new Error('conexión perdida'))
    expect((await settingsView('v1')).salidas.hayClases).toBe(true)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('tiene clases'), expect.objectContaining({ venueId: 'v1' }))
  })
})
