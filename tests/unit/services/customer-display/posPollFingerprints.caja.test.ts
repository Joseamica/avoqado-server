import { TerminalType } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { PollWorkLimiter } from '@/services/customer-display/pollWork'
import {
  POLL_DEPS_REALES,
  collectPollFingerprints,
  settingsFingerprint,
  type CajaDelSondeo,
  type FuenteDeAjustes,
  type PollDeps,
  type PollTerminal,
} from '@/services/customer-display/posPollFingerprints'
import { VERSION_MINIMA_VARIAS_CAJAS, cajaParaAjustes } from '@/services/shared/cajaDelAparato'
import { olvidarCajasAbiertas, resetCajasAbiertasForTests, type CajasDeLaSucursal } from '@/services/shared/cajasAbiertasEnMemoria'
import { runWithContext } from '@/observability/executionContext'

const VENUE = 'venue-a'
const MINIMA = 60
const conMinima = (tipo: TerminalType, n: number | null) => {
  const antes = VERSION_MINIMA_VARIAS_CAJAS[tipo]
  VERSION_MINIMA_VARIAS_CAJAS[tipo] = n
  return () => {
    VERSION_MINIMA_VARIAS_CAJAS[tipo] = antes
  }
}

const terminal = (over: Partial<PollTerminal> = {}): PollTerminal =>
  ({
    id: 't1',
    status: 'ACTIVE',
    customerDisplayRequest: null,
    customerDisplayRequestExpiresAt: null,
    customerDisplayDesignVersion: null,
    customerDisplayInstallationId: null,
    config: null,
    configOverrides: null,
    type: 'POS_DESKTOP',
    defaultWorkspace: 'STANDARD_POS',
    fulfillmentAreaId: null,
    canIssueAreaTickets: false,
    canCheckoutAreaTickets: false,
    canDeliverAreaTickets: false,
    customerDisplayInverted: false,
    screenLockEnabled: false,
    screenLockMinutes: 2,
    cashRegisterId: null,
    sinCaja: false,
    systemInfo: { versionCode: 70 },
    ...over,
  }) as PollTerminal

const firmas = { venueAt: '2026-09-01T00:00:00.000Z', settingsAt: null, receiptLayout: null, emisores: 'e', asociaciones: 'a' }
const plan = {
  planInfo: { tier: 'PRO' as const, grandfathered: false, exempt: false },
  grants: { CUSTOMER_DISPLAY_PROMOS: true, PROMOTIONS: true },
  entitlements: { slides: true, promotionCards: true },
  calculadoEn: 0,
}
const sinAbiertas = (): CajasDeLaSucursal => ({ abiertas: new Map(), nombres: new Map([['barra', 'Barra']]) })
const conBarraAbierta = (): CajasDeLaSucursal => ({
  abiertas: new Map([['barra', { sesionId: 's-barra', abiertaPor: 'Cajera', abiertaA: new Date('2026-12-05T15:00:00Z') }]]),
  nombres: new Map([['barra', 'Barra']]),
})

function deps(over: Partial<PollDeps> = {}): PollDeps {
  return {
    limiter: new PollWorkLimiter(8),
    plazoMs: 150,
    esperar: () => new Promise(() => {}),
    peekFicha: jest.fn(() => undefined),
    calcularFicha: jest.fn(async () => 'ficha-fp'),
    peekPlan: jest.fn(() => undefined),
    leerPlan: jest.fn(async () => plan),
    leerFuente: jest.fn(async (_v: string, t: PollTerminal): Promise<FuenteDeAjustes> => ({ propia: true, id: t.id, aparato: t })),
    leerFirmas: jest.fn(async () => firmas),
    peekCarrusel: jest.fn(() => undefined),
    leerCarrusel: jest.fn(async () => 'promo-fp'),
    leerPinDeSesion: jest.fn(async () => ({ sessionPinVersion: null, sessionHasPin: false })),
    peekCajas: jest.fn(() => undefined),
    leerCajas: jest.fn(async () => sinAbiertas()),
    ...over,
  }
}

async function sondeo(t: PollTerminal, d: PollDeps) {
  const salidaDeLaCaja: { valor?: CajaDelSondeo } = {}
  const huellas = await collectPollFingerprints({ venueId: VENUE, terminal: t, hasRequest: false, salidaDeLaCaja }, d)
  return { huellas, caja: salidaDeLaCaja.valor }
}

describe('la caja del aparato en el sondeo (Task 9)', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_DESKTOP', MINIMA)
    resetCajasAbiertasForTests()
  })
  afterEach(() => restaurar())

  it('app con versión < mínima → sin cajaDelAparato, sin leer cajas, y su huella de ajustes es la de siempre aunque la ficha diga Barra', async () => {
    const d = deps()
    const vieja = await sondeo(terminal({ systemInfo: { versionCode: 55 }, cashRegisterId: 'barra' }), d)
    expect(vieja.huellas).not.toHaveProperty('cajaDelAparato')
    expect(vieja.caja).toBeUndefined()
    expect(d.leerCajas).not.toHaveBeenCalled()
    const sinFicha = await sondeo(terminal({ systemInfo: { versionCode: 55 } }), deps())
    expect(vieja.huellas.settings).toBe(sinFicha.huellas.settings)
    // = la huella de antes de las varias cajas (sin la parte `caja`)
    const t = terminal({ systemInfo: { versionCode: 55 } })
    expect(vieja.huellas.settings).toBe(settingsFingerprint({ fuente: { propia: true, id: t.id, aparato: t }, venue: firmas, plan }))
  })

  it('app sin versión conocida (sin cabecera ni systemInfo) = vieja', async () => {
    const r = await sondeo(terminal({ systemInfo: null }), deps())
    expect(r.huellas).not.toHaveProperty('cajaDelAparato')
  })

  it('app nueva: cambiar la ficha del aparato cambia la huella de ajustes', async () => {
    const principal = await sondeo(terminal(), deps())
    const barra = await sondeo(terminal({ cashRegisterId: 'barra' }), deps())
    const ninguna = await sondeo(terminal({ sinCaja: true }), deps())
    expect(new Set([principal.huellas.settings, barra.huellas.settings, ninguna.huellas.settings]).size).toBe(3)
  })

  it('app nueva: trae cajaDelAparato con su gaveta abierta', async () => {
    const r = await sondeo(terminal({ cashRegisterId: 'barra' }), deps({ leerCajas: jest.fn(async () => conBarraAbierta()) }))
    expect(r.caja).toEqual({
      id: 'barra',
      nombre: 'Barra',
      ninguna: false,
      abierta: { sesionId: 's-barra', abiertaPor: 'Cajera', abiertaA: '2026-12-05T15:00:00.000Z' },
    })
    expect(r.huellas.cajaDelAparato).toEqual(expect.any(String))
  })

  it('abrir Barra cambia la huella de los aparatos de Barra y no la de los de la principal', async () => {
    const enBarra = terminal({ id: 'tb', cashRegisterId: 'barra' })
    const enPrincipal = terminal({ id: 'tp' })
    const antes = { leerCajas: jest.fn(async () => sinAbiertas()) }
    const despues = { leerCajas: jest.fn(async () => conBarraAbierta()) }
    const barraAntes = await sondeo(enBarra, deps(antes))
    const barraDespues = await sondeo(enBarra, deps(despues))
    const princAntes = await sondeo(enPrincipal, deps(antes))
    const princDespues = await sondeo(enPrincipal, deps(despues))
    expect(barraDespues.huellas.cajaDelAparato).not.toBe(barraAntes.huellas.cajaDelAparato)
    expect(princDespues.huellas.cajaDelAparato).toBe(princAntes.huellas.cajaDelAparato)
    expect(princDespues.caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false, abierta: null })
  })

  it('«Ninguna» no lee cajas y sale al instante', async () => {
    const d = deps()
    const r = await sondeo(terminal({ sinCaja: true }), d)
    expect(d.leerCajas).not.toHaveBeenCalled()
    expect(r.caja).toEqual({ id: null, nombre: 'Ninguna', ninguna: true, abierta: null })
  })

  it('una caja de la ficha que no es de la sucursal: la huella se omite, el sondeo no truena', async () => {
    const r = await sondeo(terminal({ cashRegisterId: 'ajena' }), deps())
    expect(r.huellas).not.toHaveProperty('cajaDelAparato')
    expect(r.caja).toBeUndefined()
    expect(r.huellas.settings).toEqual(expect.any(String))
  })

  it('con las cajas reales: dos sondeos seguidos de la misma sucursal → una consulta; tras olvidarCajasAbiertas → otra', async () => {
    prismaMock.cashDrawerSession.findMany.mockReset().mockResolvedValue([])
    prismaMock.cashRegister.findMany.mockReset().mockResolvedValue([])
    const reales = { peekCajas: POLL_DEPS_REALES.peekCajas, leerCajas: POLL_DEPS_REALES.leerCajas }
    await sondeo(terminal({ id: 't1' }), deps(reales))
    await sondeo(terminal({ id: 't2' }), deps(reales))
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledTimes(1)
    olvidarCajasAbiertas(VENUE)
    await sondeo(terminal({ id: 't1' }), deps(reales))
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledTimes(2)
  })

  it('la versión de la cabecera X-App-Version-Code manda sobre la guardada', async () => {
    const r = await runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'GET x', cliente: { versionCode: 55 } } as any, () =>
      sondeo(terminal({ systemInfo: { versionCode: 70 } }), deps()),
    )
    expect(r.huellas).not.toHaveProperty('cajaDelAparato')
  })
})

describe('deviceTerminal.caja de /settings (vc-r2 #11)', () => {
  let restaurar: () => void
  beforeEach(() => {
    restaurar = conMinima('POS_DESKTOP', MINIMA)
    prismaMock.cashRegister.findFirst.mockReset().mockResolvedValue({ name: 'Barra' })
  })
  afterEach(() => restaurar())

  it('una WINDOWS con versionCode 55 y ficha «Barra» → la principal, efectiva:false y fichaNombre «Barra»', async () => {
    const caja = await cajaParaAjustes(prismaMock, VENUE, { type: 'POS_DESKTOP', cashRegisterId: 'barra', sinCaja: false }, 55)
    expect(caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false, efectiva: false, fichaNombre: 'Barra' })
    expect(prismaMock.cashRegister.findFirst).toHaveBeenCalledWith({ where: { id: 'barra', venueId: VENUE }, select: { name: true } })
  })

  it('la misma WINDOWS ya nueva → Barra, efectiva:true, sin fichaNombre', async () => {
    const caja = await cajaParaAjustes(prismaMock, VENUE, { type: 'POS_DESKTOP', cashRegisterId: 'barra', sinCaja: false }, 70)
    expect(caja).toEqual({ id: 'barra', nombre: 'Barra', ninguna: false, efectiva: true })
  })

  it('una vieja con ficha «Ninguna» → la principal, efectiva:false, fichaNombre «Ninguna», sin consultar', async () => {
    const caja = await cajaParaAjustes(prismaMock, VENUE, { type: 'POS_DESKTOP', cashRegisterId: null, sinCaja: true }, 55)
    expect(caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false, efectiva: false, fichaNombre: 'Ninguna' })
    expect(prismaMock.cashRegister.findFirst).not.toHaveBeenCalled()
  })

  it('la principal de siempre → efectiva:true, sin consultar', async () => {
    const caja = await cajaParaAjustes(prismaMock, VENUE, { type: 'POS_ANDROID', cashRegisterId: null, sinCaja: false }, null)
    expect(caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false, efectiva: true })
    expect(prismaMock.cashRegister.findFirst).not.toHaveBeenCalled()
  })
})
