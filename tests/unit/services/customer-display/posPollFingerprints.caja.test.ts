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
type Ficha = { cashRegisterId: string | null; sinCaja: boolean }
const PRINC: Ficha = { cashRegisterId: null, sinCaja: false }
const BARRA: Ficha = { cashRegisterId: 'barra', sinCaja: false }
const NINGUNA: Ficha = { cashRegisterId: null, sinCaja: true }
/** Una foto de la sucursal (S2): por default, t1 en la principal y tb en Barra. */
const foto = (o: { version?: number; barraAbierta?: boolean; terminales?: Record<string, Ficha> } = {}): CajasDeLaSucursal => ({
  abiertas: o.barraAbierta
    ? new Map([['barra', { sesionId: 's-barra', abiertaPor: 'Cajera', abiertaA: new Date('2026-12-05T15:00:00Z') }]])
    : new Map(),
  nombres: new Map([['barra', 'Barra']]),
  version: BigInt(o.version ?? 1),
  terminales: new Map(Object.entries(o.terminales ?? { t1: PRINC, tb: BARRA })),
})
const sinAbiertas = (terminales?: Record<string, Ficha>) => foto({ terminales })
const conBarraAbierta = (terminales?: Record<string, Ficha>) => foto({ version: 2, barraAbierta: true, terminales })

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
    olvidarCajas: jest.fn(),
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

  it('app nueva: cambiar la ficha del aparato cambia la huella de ajustes (la de ajustes sigue leyendo la fila)', async () => {
    const principal = await sondeo(terminal(), deps())
    const barra = await sondeo(terminal({ cashRegisterId: 'barra' }), deps())
    const ninguna = await sondeo(terminal({ sinCaja: true }), deps())
    expect(new Set([principal.huellas.settings, barra.huellas.settings, ninguna.huellas.settings]).size).toBe(3)
  })

  it('app nueva: trae cajaDelAparato con su gaveta abierta y el número en texto', async () => {
    const r = await sondeo(terminal({ id: 'tb', cashRegisterId: 'barra' }), deps({ leerCajas: jest.fn(async () => conBarraAbierta()) }))
    expect(r.caja).toEqual({
      id: 'barra',
      nombre: 'Barra',
      ninguna: false,
      abierta: { sesionId: 's-barra', abiertaPor: 'Cajera', abiertaA: '2026-12-05T15:00:00.000Z' },
      version: '2',
    })
    expect(r.huellas.cajaDelAparato).toEqual(expect.any(String))
    expect(() => JSON.stringify(r.caja)).not.toThrow() // sin bigint crudo (r2 #8)
  })

  it('S2: la caja sale de la FOTO, no de la fila leída antes (la fila dice principal; la foto, Barra)', async () => {
    const r = await sondeo(
      terminal({ id: 't1', cashRegisterId: null }),
      deps({ leerCajas: jest.fn(async () => conBarraAbierta({ t1: BARRA })) }),
    )
    expect(r.caja).toMatchObject({ id: 'barra', abierta: { sesionId: 's-barra' }, version: '2' })
  })

  it('abrir Barra: el aparato de Barra ve su gaveta; el de la principal sigue cerrado con el número nuevo (la huella cambia por el número)', async () => {
    const enBarra = terminal({ id: 'tb', cashRegisterId: 'barra' })
    const enPrincipal = terminal({ id: 't1' })
    const antes = { leerCajas: jest.fn(async () => sinAbiertas()) }
    const despues = { leerCajas: jest.fn(async () => conBarraAbierta()) }
    const barraAntes = await sondeo(enBarra, deps(antes))
    const barraDespues = await sondeo(enBarra, deps(despues))
    const princAntes = await sondeo(enPrincipal, deps(antes))
    const princDespues = await sondeo(enPrincipal, deps(despues))
    expect(barraDespues.huellas.cajaDelAparato).not.toBe(barraAntes.huellas.cajaDelAparato)
    expect(princDespues.huellas.cajaDelAparato).not.toBe(princAntes.huellas.cajaDelAparato)
    expect(princDespues.caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false, abierta: null, version: '2' })
    // Con el MISMO número, la huella no cambia.
    expect((await sondeo(enPrincipal, deps(antes))).huellas.cajaDelAparato).toBe(princAntes.huellas.cajaDelAparato)
  })

  it('«Ninguna» también lee la foto, por el número', async () => {
    const d = deps({ leerCajas: jest.fn(async () => foto({ version: 5, terminales: { t1: NINGUNA } })) })
    const r = await sondeo(terminal({ sinCaja: true }), d)
    expect(d.leerCajas).toHaveBeenCalled()
    expect(r.caja).toEqual({ id: null, nombre: 'Ninguna', ninguna: true, abierta: null, version: '5' })
  })

  it('foto guardada con el aparato: sale de ella sin leer', async () => {
    const d = deps({ peekCajas: jest.fn(() => conBarraAbierta()) })
    const r = await sondeo(terminal({ id: 'tb' }), d)
    expect(d.leerCajas).not.toHaveBeenCalled()
    expect(d.olvidarCajas).not.toHaveBeenCalled()
    expect(r.caja).toMatchObject({ id: 'barra', version: '2' })
  })

  it('foto guardada SIN el aparato (alta reciente): la olvida y lee', async () => {
    const d = deps({
      peekCajas: jest.fn(() => sinAbiertas({ t1: PRINC })),
      leerCajas: jest.fn(async () => foto({ version: 3, terminales: { t1: PRINC, nueva: BARRA } })),
    })
    const r = await sondeo(terminal({ id: 'nueva' }), d)
    expect(d.olvidarCajas).toHaveBeenCalledWith(VENUE)
    expect(r.caja).toMatchObject({ id: 'barra', version: '3' })
  })

  it('una lectura en vuelo sin el aparato: olvida y relee UNA vez; si sigue sin él, la huella se omite', async () => {
    const leerCajas = jest
      .fn()
      .mockResolvedValueOnce(sinAbiertas({ t1: PRINC }))
      .mockResolvedValueOnce(foto({ version: 4, terminales: { t1: PRINC, nueva: BARRA } }))
    const d = deps({ leerCajas })
    expect((await sondeo(terminal({ id: 'nueva' }), d)).caja).toMatchObject({ id: 'barra', version: '4' })
    expect(leerCajas).toHaveBeenCalledTimes(2)

    const siempreSin = jest.fn(async () => sinAbiertas({ t1: PRINC }))
    const d2 = deps({ leerCajas: siempreSin })
    const r = await sondeo(terminal({ id: 'nueva' }), d2)
    expect(siempreSin).toHaveBeenCalledTimes(2)
    expect(r.huellas).not.toHaveProperty('cajaDelAparato')
    expect(r.caja).toBeUndefined()
  })

  it('una caja de la foto que no es de la sucursal: la huella se omite, el sondeo no truena', async () => {
    const r = await sondeo(
      terminal(),
      deps({ leerCajas: jest.fn(async () => sinAbiertas({ t1: { cashRegisterId: 'ajena', sinCaja: false } })) }),
    )
    expect(r.huellas).not.toHaveProperty('cajaDelAparato')
    expect(r.caja).toBeUndefined()
    expect(r.huellas.settings).toEqual(expect.any(String))
  })

  it('con las cajas reales: dos sondeos seguidos de la misma sucursal → una consulta; tras olvidarCajasAbiertas → otra', async () => {
    prismaMock.cashDrawerSession.findMany.mockReset().mockResolvedValue([])
    prismaMock.cashRegister.findMany.mockReset().mockResolvedValue([])
    prismaMock.terminal.findMany.mockReset().mockResolvedValue([
      { id: 't1', cashRegisterId: null, sinCaja: false },
      { id: 't2', cashRegisterId: null, sinCaja: false },
    ])
    const reales = {
      peekCajas: POLL_DEPS_REALES.peekCajas,
      leerCajas: POLL_DEPS_REALES.leerCajas,
      olvidarCajas: POLL_DEPS_REALES.olvidarCajas,
    }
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
