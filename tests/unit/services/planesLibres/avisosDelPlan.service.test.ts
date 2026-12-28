// D4: los correos del plan — cuándo sale cada uno (en la zona del negocio), qué dice y que salga UNA vez aunque el proceso muera o se
// pierda la respuesta de Resend. Qué plan manda lo deciden `planQueManda` y `loQueVence` (su prueba); aquí se simula lo que contestan.
// El registro de avisos es una base falsa en memoria que evalúa los `where` (el CAS del reclamo se prueba de verdad, no por la forma).
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

/** Ola E r4: lo que ella autorizó pagar (su suscripción o su tarjeta guardada) en el estado común; null = nada. */
let mockObligacion: Record<string, any> | null = null
/** La suscripción que ya pasó sus 3 días y el barrido todavía no corta: Stripe la puede cobrar. */
let mockPorCortar: string | null = null
jest.mock('@/services/planesLibres/planQueManda', () => {
  const loQueVence = jest.fn()
  return {
    ...jest.requireActual('@/services/planesLibres/planQueManda'),
    planQueManda: jest.fn(),
    loQueVence,
    // El estado común = la lectura de `loQueVence` (simulada) + la obligación de la prueba (su cálculo se prueba en `planQueManda`).
    estadoDelPlan: jest.fn(async (...a: unknown[]) => ({
      ...(await loQueVence(...a)),
      obligacion: mockObligacion,
      porCortar: mockPorCortar,
    })),
  }
})
jest.mock('@/services/planesLibres/toques.service', () => ({ sugerenciaDeSubida: jest.fn() }))
jest.mock('@/services/planesLibres/pagoManual/intentos.service', () => ({ cuentaParaTransferir: jest.fn() }))
// Planes libres B (founder, 20-dic, «b»): la transferencia sólo existe con el registro de depósitos estrenado.
let mockEstrenado: { estrenadoEn: Date } | null = { estrenadoEn: new Date('2026-12-01T00:00:00Z') }
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registroEstrenado: async () => mockEstrenado,
}))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendAvisoDelPlanEmail: jest.fn() } }))
// Ola r7 (E): el interruptor, apagado por omisión (el texto de develop); prendido, Gratis con el nombre que publicó la vigente.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
// Antes de decidir un correo se concilia con Stripe la compra a medias (y la de una renovación rechazada); por omisión, sigue sin pagarse.
const mockConciliar = jest.fn()
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({
  reconcileHybridPurchase: (...a: unknown[]) => mockConciliar(...a),
}))

// Lo que Stripe cobraría en la siguiente factura (su cálculo tiene su prueba); por omisión, no se sabe.
const mockSiguienteCobro = jest.fn()
jest.mock('@/services/billing/siguienteCobro', () => ({ montoDelSiguienteCobro: (...a: unknown[]) => mockSiguienteCobro(...a) }))
// ¿Le queda una tarjeta con qué cobrarla? (su lectura tiene su prueba); por omisión, sí.
const mockSinConQueCobrarla = jest.fn()
jest.mock('@/services/billing/tarjetaQueCobraria', () => ({
  ...jest.requireActual('@/services/billing/tarjetaQueCobraria'),
  sinConQueCobrarla: (...a: unknown[]) => mockSinConQueCobrarla(...a),
}))

import logger from '@/config/logger'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { cuentaParaTransferir } from '@/services/planesLibres/pagoManual/intentos.service'
import { LecturaIncompletaError, loQueVence, planQueManda } from '@/services/planesLibres/planQueManda'
import { sugerenciaDeSubida } from '@/services/planesLibres/toques.service'
import {
  avisarRenovacionFallida,
  diasHastaElFin,
  fechaCorta,
  mandarAviso,
  mandarAvisosDelDia,
  registrarAviso,
  registrarAvisoDelDia,
  reintentarAvisosPendientes,
} from '@/services/planesLibres/avisosDelPlan.service'

type Fila = Record<string, any>
const CDMX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const V = 'cvenue0000000000000000001'
const V_TJ = 'cvenue0000000000000000002'
const VENUES: Record<string, Fila> = {
  [V]: { id: V, slug: 'negocio-cdmx', timezone: CDMX },
  [V_TJ]: { id: V_TJ, slug: 'negocio-tj', timezone: TIJUANA },
}
const MIN = 60_000
const HORA = 60 * MIN
const DIA = 24 * HORA
/** El plan termina el 4-ene a las 23:59 de Ciudad de México. */
const FIN = new Date('2027-01-05T05:59:00.000Z')
const PARA_EL_4_ENE = new Date('2027-01-04T00:00:00.000Z')
/** 9:20 de Ciudad de México de ese día. */
const alas920 = (dia: string) => new Date(`${dia}T15:20:00.000Z`)

const envio = emailService.sendAvisoDelPlanEmail as jest.Mock
const enviado = (n = 0) =>
  envio.mock.calls[n][1] as { subject: string; lineas: string[]; botones: { label: string; url: string }[]; idempotencyKey: string }
const etiquetas = (n = 0) => enviado(n).botones.map(b => b.label)
const erroresDeAvisos = () => (logger.error as jest.Mock).mock.calls.filter(c => String(c[0]).startsWith('Avisos del plan'))

/** Lo que contesta `planQueManda` (y `manda` de `loQueVence`): un plan local (Básico) que termina en FIN, por default. */
const respuesta = (o: Fila = {}) => ({
  fuente: 'LOCAL',
  tipo: 'PRUEBA',
  contratoId: 'ccontrato000000000000001',
  planId: 'BASICO_2',
  planName: 'Básico',
  rango: 1,
  baseTier: 'FREE',
  featureCodes: ['LOYALTY_PROGRAM'],
  seatCap: 3,
  finDeCobertura: FIN,
  finDeGracia: new Date(FIN.getTime() + 3 * DIA),
  ...o,
})
/**
 * Lo que contesta `loQueVence` (UNA lectura): por default, el que manda es el que termina la cobertura, su acceso dura 3 días más y no
 * queda nada después. El lector (`planQueManda`) contesta lo mismo hasta el fin del acceso y, desde ahí, que no manda nada (ola 14).
 */
const vence = (o: Fila = {}, mas: Fila = {}) => {
  const r = respuesta(o)
  const lv = {
    manda: r,
    fin: r.finDeCobertura ?? null,
    alFin: r.fuente === 'NINGUNO' ? null : r,
    accesoHasta: r.finDeCobertura ? new Date(r.finDeCobertura.getTime() + 3 * DIA) : null,
    quedaClasico: false,
    ...mas,
  }
  ;(loQueVence as jest.Mock).mockResolvedValue(lv)
  ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
    lv.accesoHasta && t.getTime() >= lv.accesoHasta.getTime() ? NINGUNO : r,
  )
  return lv
}
const manda = (o: Fila = {}) => vence(o)
/** La suscripción v2 que cobra (renovación de Stripe el 4-ene; sus 3 días hasta el 7-ene), al corriente por default. */
const suscripcion = (o: Fila = {}) => ({
  tipo: 'SUSCRIPCION',
  id: 'chibrido0000000000000001',
  planId: 'PRO',
  ofertaNumero: 2,
  intervalo: 'MONTHLY',
  importeCents: null,
  seCobraEl: FIN,
  hasta: new Date(FIN.getTime() + 3 * DIA),
  estado: 'AL_DIA',
  stripeSubscriptionId: 'sub_v2',
  ...o,
})
/** La tarjeta guardada para el fin (apunte) pendiente. */
const apuntePendiente = (o: Fila = {}) => ({
  tipo: 'APUNTE',
  id: 'capunte00000000000000001',
  planId: 'BASICO_2',
  ofertaNumero: 2,
  intervalo: 'MONTHLY',
  importeCents: 58000,
  seCobraEl: FIN,
  hasta: null,
  estado: 'AL_DIA',
  ...o,
})
/** La tarjeta guardada cuyo cobro del 4-ene no se hizo: el banco la rechazó (FALLO) o ya no era lo que autorizó (REVISAR). */
const apunteSinCobrar = (estado: 'FALLO' | 'REVISAR') => apuntePendiente({ estado, hasta: new Date(FIN.getTime() + 3 * DIA) })
const NINGUNO = { fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', rango: 0, finDeCobertura: null }
const PRO_CLASICO = { ...NINGUNO, fuente: 'CLASICO', planId: 'PRO', planName: 'Pro', rango: 2 }
const sinPlan = () => manda(NINGUNO)

// ---------------------------------------------------------------------------------------------------------------------
// La base falsa del registro de avisos
// ---------------------------------------------------------------------------------------------------------------------

let avisos: Fila[] = []
let secuencia = 0
const valor = (x: unknown): any => (x instanceof Date ? x.getTime() : x)
function casa(f: Fila, where: Fila): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Fila[]).some(w => casa(f, w))
    if (v && typeof v === 'object' && !(v instanceof Date))
      return Object.entries(v).every(([op, x]) => {
        const a = valor(f[k]) as any
        const b = valor(x) as any
        if (a === null || a === undefined) return false
        if (op === 'lt') return a < b
        if (op === 'lte') return a <= b
        if (op === 'gt') return a > b
        if (op === 'gte') return a >= b
        if (op === 'not') return a !== b
        if (op === 'in') return b.includes(a)
        throw new Error(`la base falsa no conoce ${op}`)
      })
    return valor(f[k]) === valor(v) || (v === null && f[k] == null)
  })
}
const aplica = (f: Fila, data: Fila) => {
  for (const [k, v] of Object.entries(data)) f[k] = v && typeof v === 'object' && 'increment' in v ? f[k] + v.increment : v
}
function instalarAvisos() {
  avisos = []
  const m = prismaMock.avisoDelPlan
  const buscar = (k: Fila) => avisos.find(a => a.venueId === k.venueId && a.tipo === k.tipo && valor(a.paraFecha) === valor(k.paraFecha))
  // `createMany` con `skipDuplicates` = INSERT … ON CONFLICT DO NOTHING.
  m.createMany.mockImplementation(async ({ data, skipDuplicates }: Fila) => {
    let count = 0
    for (const d of data as Fila[]) {
      if (buscar(d)) {
        if (!skipDuplicates) throw new Error('P2002')
        continue
      }
      avisos.push({
        id: `caviso${String(++secuencia).padStart(19, '0')}`,
        ...d,
        estado: 'PENDIENTE',
        intentos: 0,
        reclamadoEn: null,
        enviadoEn: null,
        createdAt: new Date(), // `now()` de la base
      })
      count += 1
    }
    return { count }
  })
  m.findUniqueOrThrow.mockImplementation(async ({ where }: Fila) => {
    const f = buscar(where.venueId_tipo_paraFecha)
    if (!f) throw new Error('no existe')
    return { ...f }
  })
  m.updateMany.mockImplementation(async ({ where, data }: Fila) => {
    const filas = avisos.filter(a => casa(a, where))
    filas.forEach(f => aplica(f, data))
    return { count: filas.length }
  })
  m.update.mockImplementation(async ({ where, data }: Fila) => {
    const f = avisos.find(a => a.id === where.id)
    if (!f) throw new Error('no existe')
    aplica(f, data)
    return { ...f }
  })
  const consultar = ({ where, orderBy }: Fila) => {
    const orden = (Array.isArray(orderBy) ? orderBy : [orderBy]).filter(Boolean)
    return avisos
      .filter(a => casa(a, where))
      .sort((a, b) => {
        for (const o of orden) {
          const [campo, dir] = Object.entries(o)[0] as [string, string]
          if (valor(a[campo]) !== valor(b[campo])) return (valor(a[campo]) < valor(b[campo]) ? -1 : 1) * (dir === 'desc' ? -1 : 1)
        }
        return 0
      })
      .map(a => ({ ...a }))
  }
  m.findFirst.mockImplementation(async (q: Fila) => consultar(q)[0] ?? null)
  m.findMany.mockImplementation(async (q: Fila) => {
    if (q.take === undefined) throw new Error('findMany sin tope')
    return consultar(q).slice(0, q.take)
  })
}
/** Contratos locales terminados: el correo ya NO los lee (lo hacía antes del r2 #2); están para probar que no los lee. */
let contratos: Fila[] = []
function instalarContratos() {
  contratos = []
  const consultar = ({ where, orderBy }: Fila) => {
    const orden = (Array.isArray(orderBy) ? orderBy : [orderBy]).filter(Boolean)
    return contratos
      .filter(c => casa(c, where))
      .sort((a, b) => {
        for (const o of orden) {
          const [campo, dir] = Object.entries(o)[0] as [string, string]
          if (valor(a[campo]) !== valor(b[campo])) return (valor(a[campo]) < valor(b[campo]) ? -1 : 1) * (dir === 'desc' ? -1 : 1)
        }
        return 0
      })
  }
  prismaMock.contratoLocal.findMany.mockImplementation((async (q: Fila) => {
    if (q.take === undefined) throw new Error('findMany sin tope')
    return consultar(q).slice(0, q.take)
  }) as never)
  prismaMock.contratoLocal.findFirst.mockImplementation((async (q: Fila) => consultar(q)[0] ?? null) as never)
}

const sembrarAviso = (o: Fila) => {
  const f = {
    id: `caviso${String(++secuencia).padStart(19, '0')}`,
    venueId: V,
    tipo: 'VENCE_7D',
    paraFecha: PARA_EL_4_ENE,
    estado: 'PENDIENTE',
    intentos: 0,
    reclamadoEn: null,
    enviadoEn: null,
    createdAt: new Date(),
    ...o,
  }
  avisos.push(f)
  return f
}

// El reloj real (apartado de 5 min, plazo de 20 h, `now()` de la base) es falso: cada pasada lo pone a su `ahora`. Sólo se falsea
// `Date`; las promesas y los temporizadores siguen siendo los de verdad.
beforeAll(() =>
  jest.useFakeTimers({
    doNotFake: [
      'nextTick',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
    ],
  }),
)
afterAll(() => jest.useRealTimers())

const pasada = (ahora: Date) => {
  jest.setSystemTime(ahora)
  return mandarAvisosDelDia(ahora)
}
const avisar = (tipo: Parameters<typeof mandarAviso>[1], paraFecha: Date, ahora: Date) => {
  jest.setSystemTime(ahora)
  return mandarAviso(V, tipo, paraFecha, undefined, ahora)
}
const reintentar = (ahora: Date) => {
  jest.setSystemTime(ahora)
  return reintentarAvisosPendientes(ahora)
}

beforeEach(() => {
  jest.clearAllMocks()
  mockObligacion = null
  mockPorCortar = null
  instalarAvisos()
  manda()
  jest.setSystemTime(alas920('2026-12-28'))
  envio.mockResolvedValue(true)
  mockConciliar.mockReset().mockResolvedValue({ status: 'RENEWAL_PENDING' })
  mockSiguienteCobro.mockReset().mockResolvedValue(null)
  mockSinConQueCobrarla.mockReset().mockResolvedValue(false)
  ;(cuentaParaTransferir as jest.Mock).mockReturnValue({ beneficiario: 'b', clabe: 'c', rfc: 'r', banco: 'x' })
  mockEstrenado = { estrenadoEn: new Date('2026-12-01T00:00:00Z') }
  ;(sugerenciaDeSubida as jest.Mock).mockResolvedValue(null)
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'duena@example.com',
    locale: 'es',
    venueName: 'Negocio de prueba',
    ownerName: null,
  })
  prismaMock.venue.findUnique.mockImplementation(async ({ where }: Fila) => VENUES[where.id] ?? null)
  prismaMock.venue.findMany.mockResolvedValue([VENUES[V]])
  prismaMock.intentoDePago.findFirst.mockResolvedValue(null)
  prismaMock.hybridContract.findUnique.mockResolvedValue({ cancelAt: null })
  prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
  instalarContratos()
  prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, definicionV2DePrueba()) as never)
})

// ---------------------------------------------------------------------------------------------------------------------

describe('fechas en la zona del negocio', () => {
  it('fechaCorta: «4-ene», día sin cero y mes en tres letras', () => {
    expect(fechaCorta(FIN, CDMX)).toBe('4-ene')
    expect(fechaCorta(new Date('2027-03-09T18:00:00.000Z'), CDMX)).toBe('9-mar')
  })

  it('diasHastaElFin cuenta días de calendario, no horas', () => {
    // A las 23:00 del 3-ene faltan casi 25 horas para el fin, pero en el calendario es «mañana».
    expect(diasHastaElFin(new Date('2027-01-04T05:00:00.000Z'), FIN, CDMX)).toBe(1)
    expect(diasHastaElFin(alas920('2026-12-28'), FIN, CDMX)).toBe(7)
    expect(diasHastaElFin(alas920('2027-01-04'), FIN, CDMX)).toBe(0)
  })

  it('el mismo instante cae en otro día en Tijuana', () => {
    const ahora = new Date('2026-12-28T07:30:00.000Z') // 28-dic 1:30 en CDMX, 27-dic 23:30 en Tijuana
    expect(diasHastaElFin(ahora, FIN, CDMX)).toBe(7)
    expect(diasHastaElFin(ahora, FIN, TIJUANA)).toBe(8)
  })
})

describe('mandarAvisosDelDia: cuándo sale cada VENCE', () => {
  it('plan que termina el 4-ene 23:59 en CDMX: VENCE_7D el 28-dic, para el 4-ene, con su asunto', async () => {
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(avisos).toEqual([expect.objectContaining({ venueId: V, tipo: 'VENCE_7D', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
    expect(enviado().subject).toBe('Tu plan vence el 4-ene')
    expect(enviado().lineas).toEqual([
      'Tu plan vence el 4-ene.',
      'Para seguir con él, págalo antes de esa fecha. Si no, tendrás 3 días más y después tu negocio pasará a Gratis.',
    ])
    expect(envio.mock.calls[0][0]).toBe('duena@example.com')
  })

  it('ola r7 (E): los recordatorios de vencimiento dicen el nombre publicado de Gratis con el interruptor y una v2', async () => {
    const def = definicionV2DePrueba()
    def.planes.find(p => p.id === 'FREE')!.displayName = 'Inicial'
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    mockListos = true
    try {
      await pasada(alas920('2026-12-28'))
      expect(enviado().lineas[1]).toBe(
        'Para seguir con él, págalo antes de esa fecha. Si no, tendrás 3 días más y después tu negocio pasará a Inicial.',
      )
      // hz:e5b93316:D6: y le dice, con día y hora, cuándo puede quedarse sólo con algunas funciones.
      const conservar =
        'También puedes pasar a Inicial y conservar sólo algunas funciones: elígelas en «Tu plan» desde el 4 de enero a las 11:59 p.m. y hasta el 7 de enero a las 11:59 p.m.'
      expect(enviado().lineas[2]).toBe(conservar)
      await pasada(alas920('2027-01-04'))
      expect(enviado(1).lineas).toEqual(['Tu plan vence hoy.', 'Tienes 3 días para pagarlo; después tu negocio pasa a Inicial.', conservar])
    } finally {
      mockListos = false
    }
  })

  it('VENCE_1D el 3-ene, VENCE_HOY el 4-ene y nada los demás días', async () => {
    await pasada(alas920('2026-12-29'))
    await pasada(alas920('2027-01-02'))
    expect(envio).not.toHaveBeenCalled()

    await pasada(alas920('2027-01-03'))
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_1D'])
    expect(enviado().subject).toBe('Tu plan vence el 4-ene')

    await pasada(alas920('2027-01-04'))
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_1D', 'VENCE_HOY'])
    expect(enviado(1).subject).toBe('Tu plan vence hoy')
    expect(enviado(1).lineas).toEqual(['Tu plan vence hoy.', 'Tienes 3 días para pagarlo; después tu negocio pasa a Gratis.'])
  })

  it('Tijuana con el mismo instante cuenta los días en su zona', async () => {
    prismaMock.venue.findMany.mockResolvedValue([VENUES[V], VENUES[V_TJ]])
    // 28-dic 1:30 en CDMX (faltan 7) y 27-dic 23:30 en Tijuana (faltan 8): sólo sale el de CDMX.
    expect(await pasada(new Date('2026-12-28T07:30:00.000Z'))).toEqual({ enviados: 1 })
    expect(avisos).toEqual([expect.objectContaining({ venueId: V, tipo: 'VENCE_7D' })])
    // Una hora después ya es 28-dic en Tijuana.
    expect(await pasada(new Date('2026-12-28T08:30:00.000Z'))).toEqual({ enviados: 1 })
    expect(avisos[1]).toEqual(expect.objectContaining({ venueId: V_TJ, tipo: 'VENCE_7D', paraFecha: PARA_EL_4_ENE }))
  })

  it('UNA lectura por correo: fecha y plan, de `loQueVence` una vez en la pasada y una en el correo; el lector, sólo en el fin del acceso (Codex b1d r2 #1, ola 14)', async () => {
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    // Una en la pasada (¿le toca hoy?) y una al armar el correo (¿todavía aplica?, fecha y «Paga 12 meses»): la misma lectura cada vez.
    expect(loQueVence).toHaveBeenCalledTimes(2)
    // «¿Sigue otro plan?» se pregunta en el primer instante sin el acceso (fin + 3 días de gracia), nunca hoy.
    const finDelAcceso = new Date(FIN.getTime() + 3 * DIA)
    expect((planQueManda as jest.Mock).mock.calls.map(c => c[1])).toEqual([finDelAcceso, finDelAcceso])
    ;(loQueVence as jest.Mock).mockClear()
    ;(planQueManda as jest.Mock).mockClear()
    sembrarAviso({ paraFecha: new Date('2027-01-11T00:00:00.000Z'), createdAt: alas920('2027-01-04') })
    vence({ finDeCobertura: new Date('2027-01-12T05:59:00.000Z') })
    expect(await reintentar(alas920('2027-01-04'))).toBe(1)
    expect(loQueVence).toHaveBeenCalledTimes(1)
    expect((planQueManda as jest.Mock).mock.calls.map(c => c[1])).toEqual([new Date('2027-01-15T05:59:00.000Z')])
  })

  it('una cortesía Pro hasta el 14-ene sobre un prepago Básico hasta el 20-ene: la fecha es la del fin y «Paga 12 meses» el del plan que termina (Codex b1d r1 #3)', async () => {
    const FIN_20 = new Date('2027-01-21T05:59:00.000Z') // 20-ene 23:59 en CDMX
    // Hoy manda el Pro (con anual); la cobertura la termina un plan que la oferta ya no trae (sin anual): no hay «Paga 12 meses».
    vence(
      { tipo: 'CORTESIA', planId: 'PRO', planName: 'Pro', rango: 2, finDeCobertura: FIN_20 },
      { alFin: respuesta({ tipo: 'PREPAGO', planId: 'VIEJO_X', planName: 'Viejo', finDeCobertura: FIN_20 }) },
    )
    expect(await pasada(alas920('2027-01-13'))).toEqual({ enviados: 1 })
    expect(enviado().subject).toBe('Tu plan vence el 20-ene')
    expect(etiquetas()).not.toContain('Paga 12 meses')
    // Ola 6: con el cliente de quien registra (aquí el global; dentro de un escritor, su transacción).
    // Ola 12: estricto por omisión (sin opciones; nunca `degradar`).
    expect(loQueVence).toHaveBeenCalledWith(V, alas920('2027-01-13'), expect.anything())
    // Y al revés: hoy manda uno sin anual y lo termina el Básico (con anual).
    envio.mockClear()
    vence(
      { tipo: 'CORTESIA', planId: 'VIEJO_X', planName: 'Viejo', rango: 2, finDeCobertura: FIN_20 },
      { alFin: respuesta({ tipo: 'PREPAGO', finDeCobertura: FIN_20 }) },
    )
    avisos.length = 0
    await avisar('VENCE_7D', new Date('2027-01-20T00:00:00.000Z'), alas920('2027-01-13'))
    expect(etiquetas()).toContain('Paga 12 meses')
  })

  it('una cortesía Premium local sobre un Pro clásico que sigue después: ningún VENCE, no pierde su plan (Codex b1d r2 #5)', async () => {
    vence({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', rango: 3 }, { quedaClasico: true })
    // Al perder la cortesía su acceso, el lector ve el Pro clásico.
    ;(planQueManda as jest.Mock).mockResolvedValue(PRO_CLASICO)
    for (const dia of ['2026-12-28', '2027-01-03', '2027-01-04']) await pasada(alas920(dia))
    expect(avisos).toHaveLength(0)
    expect(envio).not.toHaveBeenCalled()
    // Un VENCE que ya estaba registrado (de antes de la cortesía clásica) queda DESCARTADO al ir a mandarlo.
    sembrarAviso({ createdAt: alas920('2026-12-28') })
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(avisos[0].estado).toBe('DESCARTADO')
  })

  it('correr dos veces el mismo día manda uno', async () => {
    await pasada(alas920('2026-12-28'))
    expect(await pasada(new Date(alas920('2026-12-28').getTime() + HORA))).toEqual({ enviados: 0 })
    expect(envio).toHaveBeenCalledTimes(1)
    expect(avisos).toHaveLength(1)
  })

  it('un negocio que ya avisó que pagó (intento AVISADO) no recibe ningún VENCE', async () => {
    prismaMock.intentoDePago.findFirst.mockResolvedValue({ id: 'cintento' })
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 0 })
    expect(prismaMock.intentoDePago.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: V, estado: 'AVISADO' } }))
    expect(avisos).toHaveLength(0)
  })

  it('un VENCE descartado («Ya te pagué») vuelve si ese mismo día vuelve a aplicar («No llegó»): sale UNA vez (Codex b1d r3 #3)', async () => {
    // 4-ene 9:20: la pasada registra «Tu plan vence hoy» y Resend falla: queda PENDIENTE.
    envio.mockRejectedValueOnce(new Error('Resend caído'))
    expect(await pasada(alas920('2027-01-04'))).toEqual({ enviados: 0 })
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_HOY', paraFecha: PARA_EL_4_ENE, estado: 'PENDIENTE', intentos: 1 })])
    // 9:25: la dueña tocó «Ya te pagué»; el reintento ya no lo manda.
    prismaMock.intentoDePago.findFirst.mockResolvedValue({ id: 'cintento' } as never)
    expect(await reintentar(new Date(alas920('2027-01-04').getTime() + 5 * MIN))).toBe(0)
    expect(avisos[0].estado).toBe('DESCARTADO')
    // 10:20: el founder marcó «No llegó» (el intento ya no está AVISADO); la pasada lo vuelve a apartar y sale, con la misma fila.
    prismaMock.intentoDePago.findFirst.mockResolvedValue(null)
    expect(await pasada(new Date(alas920('2027-01-04').getTime() + HORA))).toEqual({ enviados: 1 })
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_HOY', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
    expect(enviado(1).subject).toBe('Tu plan vence hoy')
    expect(enviado(1).idempotencyKey).toBe(`aviso-${avisos[0].id}`)
    // 11:20: un ENVIADO no vuelve a PENDIENTE: no sale otra vez.
    expect(await pasada(new Date(alas920('2027-01-04').getTime() + 2 * HORA))).toEqual({ enviados: 0 })
    expect(envio).toHaveBeenCalledTimes(2)
    expect(avisos[0].estado).toBe('ENVIADO')
  })

  it('un VENCE FALLIDO no vuelve a PENDIENTE aunque siga aplicando (Codex b1d r3 #3)', async () => {
    sembrarAviso({ tipo: 'VENCE_HOY', paraFecha: PARA_EL_4_ENE, estado: 'FALLIDO', intentos: 5, createdAt: alas920('2027-01-04') })
    expect(await pasada(new Date(alas920('2027-01-04').getTime() + HORA))).toEqual({ enviados: 0 })
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_HOY', estado: 'FALLIDO', intentos: 5 })])
  })

  it('un Pro clásico o Gratis no recibe VENCE', async () => {
    manda({ fuente: 'CLASICO', tipo: null, planId: 'PRO', planName: 'Pro', finDeCobertura: FIN })
    await pasada(alas920('2026-12-28'))
    sinPlan()
    await pasada(alas920('2026-12-28'))
    expect(envio).not.toHaveBeenCalled()
  })

  it('busca candidatos en la ventana [ahora − 1 d, ahora + 9 d] y pagina de 100 en 100 por negocio', async () => {
    const ahora = alas920('2026-12-28')
    const cien = Array.from({ length: 100 }, (_, i) => ({ id: `cvenue${String(i + 10).padStart(19, '0')}`, timezone: CDMX }))
    prismaMock.venue.findMany.mockResolvedValueOnce(cien).mockResolvedValueOnce([])
    sinPlan()
    await pasada(ahora)
    const [primera, segunda] = prismaMock.venue.findMany.mock.calls.map((c: Fila[]) => c[0])
    expect(primera.take).toBe(100)
    expect(primera.orderBy).toEqual({ id: 'asc' })
    expect(primera.where.id).toBeUndefined()
    const ventana = { gte: new Date(ahora.getTime() - DIA), lte: new Date(ahora.getTime() + 9 * DIA) }
    expect(primera.where.OR).toEqual([
      { contratosLocales: { some: { endedAt: null, endsAt: ventana } } },
      { hybridContracts: { some: { planId: { not: null }, endedAt: null, paidThrough: ventana } } },
    ])
    expect(segunda.where.id).toEqual({ gt: cien[99].id })
    expect(loQueVence).toHaveBeenCalledTimes(100)
  })

  it('un negocio que lanza no detiene a los demás', async () => {
    prismaMock.venue.findMany.mockResolvedValue([VENUES[V_TJ], VENUES[V]])
    ;(loQueVence as jest.Mock).mockRejectedValueOnce(new Error('se cayó'))
    expect(await pasada(new Date('2026-12-28T08:30:00.000Z'))).toEqual({ enviados: 1 })
    expect(avisos).toEqual([expect.objectContaining({ venueId: V })])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Avisos del plan'), expect.objectContaining({ venueId: V_TJ }))
  })
})

describe('los botones de VENCE sin tarjeta', () => {
  const liga = (slug: string, accion: string) =>
    expect.stringMatching(new RegExp(`/venues/${slug}/settings/billing/subscriptions\\?accion=${accion}$`))

  it('los cuatro botones, «Paga 12 meses» con plan anual y las ligas a «Tu plan»', async () => {
    await pasada(alas920('2026-12-28'))
    expect(etiquetas()).toEqual(['Pagar con tarjeta', 'Pagar por transferencia', 'Ya te pagué', 'Hablar con alguien', 'Paga 12 meses'])
    expect(enviado().botones.map(b => b.url)).toEqual([
      liga('negocio-cdmx', 'tarjeta'),
      liga('negocio-cdmx', 'transferencia'),
      liga('negocio-cdmx', 'ya-pague'),
      liga('negocio-cdmx', 'ayuda'),
      liga('negocio-cdmx', 'anual'),
    ])
  })

  it('sin la cuenta para transferir (CLABE vacía) no hay botón de transferencia', async () => {
    ;(cuentaParaTransferir as jest.Mock).mockReturnValue(null)
    await pasada(alas920('2026-12-28'))
    expect(etiquetas()).toEqual(['Pagar con tarjeta', 'Ya te pagué', 'Hablar con alguien', 'Paga 12 meses'])
  })

  it('B (founder, 20-dic): sin el registro de depósitos estrenado, ni «Pagar por transferencia» ni «Ya te pagué»', async () => {
    mockEstrenado = null
    await pasada(alas920('2026-12-28'))
    expect(etiquetas()).toEqual(['Pagar con tarjeta', 'Hablar con alguien', 'Paga 12 meses'])
  })

  it('un plan que la oferta no trae (sin precio anual) no ofrece «Paga 12 meses»', async () => {
    manda({ planId: 'VIEJO_X', planName: 'Viejo' })
    await pasada(alas920('2026-12-28'))
    expect(etiquetas()).not.toContain('Paga 12 meses')
  })

  it('con sugerencia de subida: «Sube a Premium» al final, con accion=subir', async () => {
    ;(sugerenciaDeSubida as jest.Mock).mockResolvedValue({ planId: 'PREMIUM', planName: 'Premium' })
    await pasada(alas920('2026-12-28'))
    expect(etiquetas().slice(-1)[0]).toBe('Sube a Premium')
    expect(enviado().botones.slice(-1)[0]?.url).toEqual(liga('negocio-cdmx', 'subir'))
    expect(sugerenciaDeSubida).toHaveBeenCalledWith(V, alas920('2026-12-28'))
  })

  it('VENCE_7D con transferencia, anual y sugerencia: el correo real pinta los botones en orden, debajo de las líneas', async () => {
    ;(sugerenciaDeSubida as jest.Mock).mockResolvedValue({ planId: 'PREMIUM', planName: 'Premium' })
    await pasada(alas920('2026-12-28'))
    const orden = ['Pagar con tarjeta', 'Pagar por transferencia', 'Ya te pagué', 'Hablar con alguien', 'Paga 12 meses', 'Sube a Premium']
    expect(etiquetas()).toEqual(orden)
    // La plantilla de verdad, con lo que armó el servicio.
    const real = jest.requireActual('@/services/email.service').default
    const salida = jest.spyOn(real, 'sendEmail').mockResolvedValue(true)
    try {
      await real.sendAvisoDelPlanEmail('duena@example.com', enviado())
      const { html, text } = salida.mock.calls[0][0] as { html: string; text: string }
      const ligas = [...html.matchAll(/<a\b[^>]*>\s*([^<]*?)\s*<\/a>/g)].map(m => m[1]).filter(t => orden.includes(t))
      expect(ligas).toEqual(orden)
      const ultimaLinea = html.indexOf(enviado().lineas.slice(-1)[0])
      expect(ultimaLinea).toBeGreaterThan(0)
      expect(html.indexOf('Pagar con tarjeta')).toBeGreaterThan(ultimaLinea)
      const enTexto = orden.map(l => text.indexOf(`${l}: `))
      expect(enTexto.every(i => i >= 0)).toBe(true)
      expect([...enTexto].sort((a, b) => a - b)).toEqual(enTexto)
    } finally {
      salida.mockRestore()
    }
  })

  it('si la sugerencia lanza (oferta rota), el correo sale igual sin «Sube a…»', async () => {
    ;(sugerenciaDeSubida as jest.Mock).mockRejectedValue(new Error('503'))
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(etiquetas().some(e => e.startsWith('Sube a'))).toBe(false)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Avisos del plan'), expect.objectContaining({ venueId: V }))
  })
})

describe('con tarjeta viva (híbrido v2)', () => {
  beforeEach(() => {
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chibrido0000000000000001', planName: 'Pro', planId: 'PRO' })
    // Ola E r4: la obligación del estado común (la que lee «Tu plan»): su suscripción, sin baja programada.
    mockObligacion = suscripcion()
  })

  it('sólo VENCE_7D: «Tu tarjeta se cobrará el 4-ene», con «Ver mi plan»', async () => {
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu tarjeta se cobrará el 4-ene')
    expect(enviado().lineas).toEqual(['Tu tarjeta se cobrará el 4-ene para renovar tu plan.'])
    expect(etiquetas()).toEqual(['Ver mi plan'])
    expect(enviado().botones[0].url).toMatch(/\/venues\/negocio-cdmx\/settings\/billing\/subscriptions$/)
  })

  it('🔴 borró la única tarjeta con que se cobra: no dice «Tu tarjeta se cobrará», dice que falta una', async () => {
    mockSinConQueCobrarla.mockResolvedValue(true)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(mockSinConQueCobrarla.mock.calls).toEqual([['sub_v2']])
    expect(enviado().subject).toBe('Falta una tarjeta para renovar tu plan')
    expect(enviado().lineas).toEqual([
      'Tu plan se renueva el 4-ene y no tienes una tarjeta guardada para cobrarlo. Guarda una antes de ese día para no perderlo.',
    ])
    expect(etiquetas()).toEqual(['Ver mi plan'])
  })

  it('sin tarjeta, pero su saldo a favor paga toda la renovación: no sale ninguno', async () => {
    mockSiguienteCobro.mockResolvedValue(0)
    mockSinConQueCobrarla.mockResolvedValue(true)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 0 })
  })

  it('no hay VENCE_1D ni VENCE_HOY', async () => {
    await pasada(alas920('2027-01-03'))
    await pasada(alas920('2027-01-04'))
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toHaveLength(0)
  })

  it('quitó su tarjeta con el plan ya pagado: ya nadie le va a cobrar, y recibe los tres «vence»', async () => {
    mockObligacion = null
    for (const dia of ['2026-12-28', '2027-01-03', '2027-01-04']) await pasada(alas920(dia))
    expect([0, 1, 2].map(n => enviado(n).subject)).toEqual(['Tu plan vence el 4-ene', 'Tu plan vence el 4-ene', 'Tu plan vence hoy'])
    expect([0, 1, 2].map(n => etiquetas(n)[0])).toEqual(Array(3).fill('Pagar con tarjeta'))
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_7D', 'VENCE_1D', 'VENCE_HOY'])
  })

  it('quitó su tarjeta y le sigue otro plan: ninguno', async () => {
    mockObligacion = null
    ;(planQueManda as jest.Mock).mockResolvedValue(PRO_CLASICO)
    for (const dia of ['2026-12-28', '2027-01-03', '2027-01-04']) await pasada(alas920(dia))
    expect(avisos).toHaveLength(0)
  })

  it('su saldo a favor paga toda la renovación (Stripe dice $0): «Tu tarjeta se cobrará» no sale', async () => {
    mockSiguienteCobro.mockResolvedValue(0)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 0 })
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_7D', estado: 'DESCARTADO' })])
    // La de su suscripción, con la espera corta de las lecturas que sólo informan.
    expect(mockSiguienteCobro.mock.calls).toEqual([[expect.anything(), 'sub_v2', { timeout: 5_000, maxNetworkRetries: 0 }]])
  })

  it.each([
    ['cobrará una parte', 79_464],
    ['no contesta', null],
  ])('Stripe %s: sale', async (_, importe) => {
    mockSiguienteCobro.mockResolvedValue(importe)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(enviado().subject).toBe('Tu tarjeta se cobrará el 4-ene')
  })
})

// Coherencia B1 r1 #9: una cortesía (local) manda hoy y debajo hay un plan v2 con su tarjeta automática viva (E2 lo deja comprar). Los
// correos leen la misma obligación que «Tu plan» (`estadoDelPlan`): sólo «Tu tarjeta se cobrará», nunca un pago a mano.
describe('coherencia #9: una cortesía sobre un plan con tarjeta automática', () => {
  const HIBRIDO = respuesta({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chibrido0000000000000001', planId: 'BASICO_2' })
  beforeEach(() => {
    vence({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', rango: 3 }, { alFin: HIBRIDO })
    mockObligacion = suscripcion({ planId: 'BASICO_2' })
  })

  it('sólo VENCE_7D: «Tu tarjeta se cobrará el 4-ene», sin pagar con tarjeta, transferencia ni «Ya te pagué»', async () => {
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu tarjeta se cobrará el 4-ene')
    expect(enviado().lineas).toEqual(['Tu tarjeta se cobrará el 4-ene para renovar tu plan.'])
    expect(etiquetas()).toEqual(['Ver mi plan'])
    await pasada(alas920('2027-01-03'))
    await pasada(alas920('2027-01-04'))
    expect(envio).toHaveBeenCalledTimes(1)
  })

  it('ola E r4 (b1e r2 #5): con la cortesía MÁS LARGA que el periodo, el aviso es el de la renovación de Stripe, no el fin de la cortesía', async () => {
    // La cortesía Premium dura hasta el 4-feb; la suscripción Básico se renueva el 4-ene (su periodo).
    vence({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', rango: 3, finDeCobertura: new Date(FIN.getTime() + 31 * DIA) })
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu tarjeta se cobrará el 4-ene')
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_7D', paraFecha: PARA_EL_4_ENE })])
    // Y el 28-ene (7 días antes del fin de la cortesía) no sale «Tu plan vence»: la tarjeta sigue cobrando.
    await pasada(alas920('2027-01-28'))
    expect(envio).toHaveBeenCalledTimes(1)
  })

  it('sin tarjeta automática viva (la quitó, o no hay plan v2): el VENCE de siempre, byte por byte', async () => {
    mockObligacion = null
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu plan vence el 4-ene')
    expect(enviado().lineas).toEqual([
      'Tu plan vence el 4-ene.',
      'Para seguir con él, págalo antes de esa fecha. Si no, tendrás 3 días más y después tu negocio pasará a Gratis.',
    ])
    expect(etiquetas()[0]).toBe('Pagar con tarjeta')
  })
})

// E9: con la tarjeta guardada para cuando termine el plan (un apunte de cobro al vencer), los VENCE sólo avisan la fecha del cobro.
describe('con tarjeta guardada para el día que vence (apunte)', () => {
  beforeEach(() => {
    mockObligacion = apuntePendiente()
  })

  it('VENCE_7D y VENCE_1D dicen sólo «Tu tarjeta se cobrará al terminar tu plan, el 4-ene», con «Ver mi plan»', async () => {
    await pasada(alas920('2026-12-28'))
    await pasada(alas920('2027-01-03'))
    expect(envio).toHaveBeenCalledTimes(2)
    for (const n of [0, 1]) {
      expect(enviado(n).subject).toBe('Tu tarjeta se cobrará el 4-ene')
      expect(enviado(n).lineas).toEqual(['Tu tarjeta se cobrará al terminar tu plan, el 4-ene'])
      expect(etiquetas(n)).toEqual(['Ver mi plan'])
      expect(enviado(n).botones[0].url).toMatch(/\/venues\/negocio-cdmx\/settings\/billing\/subscriptions$/)
    }
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_7D', 'VENCE_1D'])
  })

  it('cobrándose (COBRANDO) también avisa sólo la fecha', async () => {
    mockObligacion = apuntePendiente({ estado: 'COBRANDO' })
    await pasada(alas920('2026-12-28'))
    expect(enviado().lineas).toEqual(['Tu tarjeta se cobrará al terminar tu plan, el 4-ene'])
  })

  it('el día que vence no sale «Tu plan vence hoy… págalo»: la tarjeta se cobra sola (y si falla, sale COBRO_FALLIDO)', async () => {
    await pasada(alas920('2027-01-04'))
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toHaveLength(0)
  })

  // Con el plan terminado a las 8:00 y su cobro ya intentado, quien lo dejó así registró su propio correo («No pudimos cobrar tu tarjeta» o
  // «No se hizo el cobro de tu plan»): los botones para pagar de «vence hoy» contestan 409 ese día.
  it.each(['FALLO', 'REVISAR'] as const)('el día que vence, con ese cobro en %s, tampoco sale «Tu plan vence hoy»', async estado => {
    manda({ finDeCobertura: new Date('2027-01-04T14:00:00.000Z') })
    mockObligacion = apunteSinCobrar(estado)
    await pasada(alas920('2027-01-04'))
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toHaveLength(0)
  })

  it('sin apunte, el VENCE de siempre (con «Pagar con tarjeta»)', async () => {
    mockObligacion = null
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu plan vence el 4-ene')
    expect(etiquetas()[0]).toBe('Pagar con tarjeta')
  })
})

// Ola 14 (Codex b1d r14 #1): una prueba Pro clásica y una cortesía Premium local. Los avisos de aquí preguntan al lector en el primer instante
// sin el acceso de la cortesía (su fin + 3 días); el de la prueba, al terminar ella. Avisa sólo el que termina al último. La tabla con los
// dos trabajos de verdad está en la integración (`aviso-prueba-regalada`); aquí, qué hace esta mitad con cada respuesta del lector.
describe('ola 14 · avisa sólo el plan que termina al último', () => {
  const PREMIUM = { tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', rango: 3 }
  const FIN_DEL_ACCESO = new Date(FIN.getTime() + 3 * DIA)
  /** La prueba clásica tiene acceso hoy; en `FIN_DEL_ACCESO` − 1 ms sólo si `alUltimoMs`. */
  const conPruebaHoy = (alUltimoMs: boolean, o: Fila = PREMIUM, mas: Fila = {}) => {
    const lv = vence(o, { quedaClasico: true, ...mas })
    ;(loQueVence as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
      t.getTime() === FIN_DEL_ACCESO.getTime() - 1 ? { ...lv, quedaClasico: alUltimoMs } : lv,
    )
  }

  it('la prueba termina dentro de la gracia de la cortesía (el caso de r14): al perder la cortesía no manda nada → VENCE_7D', async () => {
    conPruebaHoy(false)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'VENCE_7D', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
    // Al registrar y al volver a comprobar: el lector en el fin del acceso y la prueba en su último milisegundo.
    expect((planQueManda as jest.Mock).mock.calls.map(c => c[1])).toEqual([FIN_DEL_ACCESO, FIN_DEL_ACCESO])
    expect((loQueVence as jest.Mock).mock.calls.map(c => c[1].getTime())).toEqual([
      alas920('2026-12-28').getTime(),
      FIN_DEL_ACCESO.getTime() - 1,
      alas920('2026-12-28').getTime(),
      FIN_DEL_ACCESO.getTime() - 1,
    ])
  })

  it('empate: la prueba pierde el acceso en el mismo instante que la cortesía → aquí no se avisa (avisa la prueba)', async () => {
    conPruebaHoy(true)
    for (const dia of ['2026-12-28', '2027-01-03', '2027-01-04']) await pasada(alas920(dia))
    expect(avisos).toHaveLength(0)
    expect(envio).not.toHaveBeenCalled()
  })

  it('sin clásico hoy no hay segunda lectura: el lector en el fin del acceso basta', async () => {
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect((loQueVence as jest.Mock).mock.calls.map(c => c[1])).toEqual([alas920('2026-12-28'), alas920('2026-12-28')])
  })

  it('hoy manda la prueba Pro (empata el rango con una cortesía Pro, que dura más): avisa el contrato que termina la cobertura', async () => {
    const cortesiaPro = respuesta({ tipo: 'CORTESIA', planId: 'PRO', planName: 'Pro', rango: 2, contratoId: 'ccortesiapro00000000000001' })
    conPruebaHoy(false, PRO_CLASICO, { fin: FIN, alFin: cortesiaPro, accesoHasta: FIN_DEL_ACCESO })
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 1 })
    expect(enviado().subject).toBe('Tu plan vence el 4-ene')
    // «Paga 12 meses» es el del Pro que termina (la oferta de prueba lo trae anual).
    expect(etiquetas()).toContain('Paga 12 meses')
  })

  it('lectura incompleta en el fin del acceso: no se registra nada (lanza) y un PENDIENTE no sale; el siguiente intento lo repite', async () => {
    vence(PREMIUM)
    ;(planQueManda as jest.Mock).mockRejectedValue(new LecturaIncompletaError([V]))
    await expect(registrarAvisoDelDia(V, alas920('2026-12-28'))).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
    expect(avisos).toHaveLength(0)

    sembrarAviso({ createdAt: alas920('2026-12-28') })
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0]).toMatchObject({ estado: 'PENDIENTE', intentos: 1, reclamadoEn: null })
  })
})

describe('una vez, aunque se pierda una respuesta', () => {
  it('el proceso muere entre el registro y el envío: la siguiente pasada lo manda con la llave de esa fila', async () => {
    // El registro quedó PENDIENTE y reclamado hace 10 min, sin intento contado: el proceso murió antes de llamar a Resend.
    const f = sembrarAviso({ reclamadoEn: new Date(alas920('2026-12-28').getTime() - 10 * MIN) })
    expect(await reintentar(alas920('2026-12-28'))).toBe(1)
    expect(enviado().idempotencyKey).toBe(`aviso-${f.id}`)
    expect(avisos[0]).toMatchObject({ estado: 'ENVIADO', enviadoEn: alas920('2026-12-28') })
  })

  it('reclamado hace 2 min (otro lo está mandando): no lo toca', async () => {
    sembrarAviso({ reclamadoEn: new Date(alas920('2026-12-28').getTime() - 2 * MIN) })
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0].estado).toBe('PENDIENTE')
  })

  it('una pasada que empezó hace 10 min aparta con el reloj de este momento, no con su `ahora` (revisión D4)', async () => {
    // La pasada arrancó a las 9:20 y llega a este negocio a las 9:30. Si apartara con su `ahora` (9:20), a las 9:31 otra pasada vería
    // el apartado «de hace 11 min», lo tomaría también y Resend recibiría el correo dos veces.
    const inicio = alas920('2026-12-28')
    jest.setSystemTime(inicio.getTime() + 10 * MIN)
    envio.mockImplementationOnce(async () => {
      jest.setSystemTime(inicio.getTime() + 11 * MIN)
      // Otra pasada a las 9:31 encuentra la fila apartada hace 1 min: no la toca.
      expect(await mandarAviso(V, 'VENCE_7D', PARA_EL_4_ENE, undefined, new Date(inicio.getTime() + 11 * MIN))).toBe(false)
      return true
    })
    expect(await mandarAviso(V, 'VENCE_7D', PARA_EL_4_ENE, undefined, inicio)).toBe(true)
    expect(envio).toHaveBeenCalledTimes(1)
    expect(avisos[0]).toMatchObject({ estado: 'ENVIADO', reclamadoEn: new Date(inicio.getTime() + 10 * MIN) })
  })

  it('Resend lo aceptó y la respuesta se perdió: PENDIENTE con un intento, y el reintento usa la MISMA llave', async () => {
    envio.mockResolvedValueOnce(false)
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 0 })
    expect(avisos[0]).toMatchObject({ estado: 'PENDIENTE', intentos: 1, reclamadoEn: null })
    expect(await reintentar(new Date(alas920('2026-12-28').getTime() + 5 * MIN))).toBe(1)
    expect(envio).toHaveBeenCalledTimes(2)
    expect(enviado(1).idempotencyKey).toBe(enviado(0).idempotencyKey)
    expect(enviado(0).idempotencyKey).toBe(`aviso-${avisos[0].id}`)
    expect(avisos[0].estado).toBe('ENVIADO')
  })

  it('un envío que lanza cuenta como intento fallido y suelta el reclamo', async () => {
    envio.mockRejectedValueOnce(new Error('timeout'))
    await pasada(alas920('2026-12-28'))
    expect(avisos[0]).toMatchObject({ estado: 'PENDIENTE', intentos: 1, reclamadoEn: null })
  })

  it('al quinto intento fallido queda FALLIDO con logger.error, y ya no se reintenta', async () => {
    sembrarAviso({ intentos: 4 })
    envio.mockResolvedValue(false)
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(avisos[0]).toMatchObject({ estado: 'FALLIDO', intentos: 5 })
    expect(erroresDeAvisos()).toEqual([[expect.any(String), expect.objectContaining({ venueId: V, tipo: 'VENCE_7D' })]])
    envio.mockClear()
    await reintentar(alas920('2026-12-28'))
    expect(envio).not.toHaveBeenCalled()
  })

  it('con más de 20 h desde que se registró: FALLIDO sin mandar (Resend sólo recuerda la llave 24 h)', async () => {
    sembrarAviso({ createdAt: new Date(alas920('2026-12-28').getTime() - 21 * HORA), intentos: 1 })
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0].estado).toBe('FALLIDO')
    expect(erroresDeAvisos()).toHaveLength(1)
  })

  it('un aviso que ya no aplica al reintentarse (pagó entre medio) queda DESCARTADO, sin mandar ni logger.error', async () => {
    sembrarAviso({ intentos: 1 })
    manda({ finDeCobertura: new Date(FIN.getTime() + 30 * DIA) })
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0].estado).toBe('DESCARTADO')
    expect(erroresDeAvisos()).toHaveLength(0)
  })

  it('sin destinatario: FALLIDO con logger.warn y sin reintentos', async () => {
    ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({ email: null, locale: 'es', venueName: 'x', ownerName: null })
    await pasada(alas920('2026-12-28'))
    expect(avisos[0].estado).toBe('FALLIDO')
    expect(envio).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Avisos del plan'), expect.objectContaining({ venueId: V }))
    expect(await reintentar(alas920('2026-12-28'))).toBe(0)
    expect(resolvePlanNotificationTarget).toHaveBeenCalledTimes(1)
  })

  it('el reintento lee hasta 50 pendientes, los más viejos primero', async () => {
    await reintentar(alas920('2026-12-28'))
    expect(prismaMock.avisoDelPlan.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { estado: 'PENDIENTE' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 50 }),
    )
  })

  it('paraFecha se guarda como medianoche UTC aunque llegue con hora', async () => {
    sinPlan()
    await avisar('PASO_A_GRATIS', new Date('2027-01-07T13:45:00.000Z'), alas920('2027-01-07'))
    expect(avisos[0].paraFecha).toEqual(new Date('2027-01-07T00:00:00.000Z'))
  })
})

describe('pasó a Gratis y 7 días después', () => {
  const CORTE = new Date('2027-01-07T00:00:00.000Z')
  /** La fila que deja el barrido al cortar, con el plan que terminó en ESE corte (Codex b1d r2 #2). */
  const corte = (o: Fila = {}) =>
    sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, planId: 'BASICO_2', createdAt: alas920('2027-01-07'), ...o })
  beforeEach(() => sinPlan())

  it('PASO_A_GRATIS con su plan EN_VENTA: «Regresa a Básico» a pagar con tarjeta', async () => {
    corte()
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(true)
    expect(enviado().subject).toBe('Tu negocio pasó a Gratis')
    expect(enviado().lineas).toEqual(['Tu plan Básico terminó y tu negocio pasó a Gratis.', 'Puedes regresar cuando quieras.'])
    expect(etiquetas()).toEqual(['Regresa a Básico'])
    expect(enviado().botones[0].url).toMatch(/subscriptions\?accion=tarjeta$/)
  })

  it('el plan del correo es el que guardó el corte en su fila, no el último contrato terminado ese día: una corrección del SUPERADMIN ese mismo día no lo cambia (Codex b1d r2 #2)', async () => {
    // Se cortó el Básico a las 14:00 de CDMX; a las 22:00 del mismo día el SUPERADMIN terminó un Premium que había dado por error.
    contratos.push(
      { id: 'cbasico00000000000000001', venueId: V, planId: 'BASICO_2', endedAt: new Date('2027-01-07T20:00:00.000Z') },
      { id: 'cpremium0000000000000001', venueId: V, planId: 'PREMIUM', endedAt: new Date('2027-01-08T04:00:00.000Z') },
    )
    corte({ createdAt: alas920('2027-01-08') })
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-08'))).toBe(true)
    expect(enviado().lineas[0]).toBe('Tu plan Básico terminó y tu negocio pasó a Gratis.')
    expect(etiquetas()).toEqual(['Regresa a Básico'])
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  it('una fila sin plan (un aviso que no registró el barrido): «Elige tu plan», sin nombre', async () => {
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(true)
    expect(enviado().lineas[0]).toBe('Tu plan terminó y tu negocio pasó a Gratis.')
    expect(etiquetas()).toEqual(['Elige tu plan'])
  })

  it('decide si aplica con el reloj de este momento, no con el `ahora` de la pasada: un plan que empezó mientras tanto lo DESCARTA (Codex b1d r1 #1)', async () => {
    const inicio = alas920('2027-01-07')
    const reloj = new Date(inicio.getTime() + 2 * MIN)
    // Gratis hasta las 9:21; a esa hora empezó un plan nuevo.
    ;(loQueVence as jest.Mock).mockImplementation(async (_v: string, t: Date) => ({
      manda: t.getTime() >= inicio.getTime() + MIN ? respuesta({ finDeCobertura: new Date('2027-03-01T05:59:00.000Z') }) : NINGUNO,
    }))
    jest.setSystemTime(reloj)
    expect(await mandarAviso(V, 'PASO_A_GRATIS', CORTE, undefined, inicio)).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0]).toMatchObject({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, estado: 'DESCARTADO' })
  })

  it('un plan RETIRADO dice «Elige tu plan», sin acción', async () => {
    const def = definicionV2DePrueba()
    def.planes = def.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'RETIRADO' as const } : p))
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    corte()
    await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))
    expect(enviado().lineas[0]).toBe('Tu plan Básico terminó y tu negocio pasó a Gratis.')
    expect(etiquetas()).toEqual(['Elige tu plan'])
    expect(enviado().botones[0].url).toMatch(/subscriptions$/)
  })

  it('ola r7 (E, coherencia r5 #8): Gratis renombrado en la vigente v2: con el interruptor, su nombre; apagado, «Gratis» (develop)', async () => {
    const def = definicionV2DePrueba()
    def.planes.find(p => p.id === 'FREE')!.displayName = 'Inicial'
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    corte()
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(true)
    expect(enviado().subject).toBe('Tu negocio pasó a Gratis')

    instalarAvisos()
    corte({ estado: 'ENVIADO' })
    mockListos = true
    try {
      expect(await avisar('GRATIS_7D', CORTE, alas920('2027-01-14'))).toBe(true)
      expect(enviado(1).lineas).toEqual(['Hace una semana tu negocio pasó a Inicial. Tus datos siguen aquí.'])
      instalarAvisos()
      corte()
      expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(true)
      expect(enviado(2).subject).toBe('Tu negocio pasó a Inicial')
      expect(enviado(2).lineas[0]).toBe('Tu plan Básico terminó y tu negocio pasó a Inicial.')
    } finally {
      mockListos = false
    }
  })

  it('si el negocio ya tiene un plan otra vez, PASO_A_GRATIS queda DESCARTADO', async () => {
    manda()
    corte()
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0].estado).toBe('DESCARTADO')
  })

  it('GRATIS_7D sale 7 días después de un PASO_A_GRATIS enviado, con la misma paraFecha y el plan de esa fila', async () => {
    corte({ estado: 'ENVIADO' })
    prismaMock.venue.findMany.mockResolvedValue([])
    await pasada(alas920('2027-01-13')) // 6 días: todavía no
    expect(envio).not.toHaveBeenCalled()
    expect(await pasada(alas920('2027-01-14'))).toEqual({ enviados: 1 })
    expect(avisos[1]).toMatchObject({ venueId: V, tipo: 'GRATIS_7D', paraFecha: CORTE, estado: 'ENVIADO' })
    expect(enviado().subject).toBe('Regresa a Básico')
    expect(enviado().lineas).toEqual(['Hace una semana tu negocio pasó a Gratis. Tus datos siguen aquí.'])
    expect(etiquetas()).toEqual(['Regresa a Básico'])
    // Al día siguiente no se repite.
    await pasada(alas920('2027-01-15'))
    expect(envio).toHaveBeenCalledTimes(1)
  })

  it('dos cortes: el GRATIS_7D del primero ya no sale; el del segundo sí, con el plan de ESE corte (Codex b1d r1 #4)', async () => {
    const CORTE_1 = new Date('2027-01-01T00:00:00.000Z')
    const CORTE_2 = new Date('2027-01-06T00:00:00.000Z')
    corte({ paraFecha: CORTE_1, planId: 'PRO', estado: 'ENVIADO' })
    corte({ paraFecha: CORTE_2, planId: 'BASICO_2', estado: 'ENVIADO' })
    prismaMock.venue.findMany.mockResolvedValue([])

    // 8-ene: 7 días del primer corte, pero hubo otro después: nada (ni fila).
    expect(await pasada(alas920('2027-01-08'))).toEqual({ enviados: 0 })
    expect(avisos.filter(a => a.tipo === 'GRATIS_7D')).toHaveLength(0)

    // 13-ene: 7 días del segundo corte: uno, con el Básico que se cortó ese día.
    expect(await pasada(alas920('2027-01-13'))).toEqual({ enviados: 1 })
    expect(avisos.filter(a => a.tipo === 'GRATIS_7D')).toEqual([expect.objectContaining({ paraFecha: CORTE_2, estado: 'ENVIADO' })])
    expect(enviado().subject).toBe('Regresa a Básico')
  })

  it('un GRATIS_7D ya registrado cuyo corte dejó de ser el más reciente (otro corte después) queda DESCARTADO al mandarlo (Codex b1d r2 #2)', async () => {
    const CORTE_2 = new Date('2027-01-10T00:00:00.000Z')
    corte({ planId: 'PRO', estado: 'ENVIADO' })
    sembrarAviso({ tipo: 'GRATIS_7D', paraFecha: CORTE, createdAt: alas920('2027-01-14') })
    // Mientras esperaba su reintento, el negocio volvió a tener plan y se cortó otra vez el 10-ene.
    corte({ paraFecha: CORTE_2, planId: 'BASICO_2', estado: 'ENVIADO' })
    expect(await reintentar(alas920('2027-01-14'))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos.find(a => a.tipo === 'GRATIS_7D')).toMatchObject({ paraFecha: CORTE, estado: 'DESCARTADO' })
  })

  it('🔴 GRATIS_7D también sale de un PASO_A_GRATIS descartado: ese día estaba comprando y no terminó de pagar (Codex P5 r2 #1)', async () => {
    corte({ estado: 'DESCARTADO' })
    prismaMock.venue.findMany.mockResolvedValue([])
    expect(await pasada(alas920('2027-01-14'))).toEqual({ enviados: 1 })
    expect(avisos[1]).toMatchObject({ venueId: V, tipo: 'GRATIS_7D', paraFecha: CORTE, estado: 'ENVIADO' })
    expect(enviado().subject).toBe('Regresa a Básico')
  })

  it('GRATIS_7D con un plan que ya no está en venta: «Elige tu plan» en asunto y botón', async () => {
    const def = definicionV2DePrueba()
    def.planes = def.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'OCULTO' as const, ligaToken: 't' } : p))
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    corte({ estado: 'ENVIADO' })
    await avisar('GRATIS_7D', CORTE, alas920('2027-01-14'))
    expect(enviado().subject).toBe('Elige tu plan')
    expect(etiquetas()).toEqual(['Elige tu plan'])
  })

  it.each(['ENVIADO', 'DESCARTADO'])('GRATIS_7D de un negocio que ya volvió a tener plan queda DESCARTADO (su corte, %s)', async estado => {
    corte({ estado })
    prismaMock.venue.findMany.mockResolvedValue([])
    manda({ finDeCobertura: new Date('2027-03-01T00:00:00.000Z') })
    expect(await pasada(alas920('2027-01-14'))).toEqual({ enviados: 0 })
    expect(avisos[1]).toMatchObject({ tipo: 'GRATIS_7D', estado: 'DESCARTADO' })
  })

  it.each([
    ['PASO_A_GRATIS', '2027-01-07', 'su suscripción se sigue cobrando (le devolvieron el periodo; Codex P5 r3 #2)'],
    ['GRATIS_7D', '2027-01-14', 'su suscripción se sigue cobrando (le devolvieron el periodo; Codex P5 r3 #2)'],
    ['PASO_A_GRATIS', '2027-01-07', 'su suscripción está por cortar (Codex P5 r5 #3)'],
    ['GRATIS_7D', '2027-01-14', 'su suscripción está por cortar (Codex P5 r5 #3)'],
  ] as const)('🔴 %s (%s): sin plan, pero %s: DESCARTADO', async (tipo, hoy, porque) => {
    if (tipo === 'GRATIS_7D') corte({ estado: 'DESCARTADO' })
    const fila = sembrarAviso({ tipo, paraFecha: CORTE, planId: 'BASICO_2', createdAt: alas920(hoy) })
    if (porque.includes('por cortar')) mockPorCortar = 'sub_v2'
    else mockObligacion = suscripcion({ seCobraEl: null, hasta: null })
    expect(await reintentar(alas920(hoy))).toBe(0)
    expect(envio).not.toHaveBeenCalled()
    expect(fila.estado).toBe('DESCARTADO')
  })
})

describe('la pasada del día registra primero y manda después (Codex b1d r2 #6)', () => {
  beforeEach(() => prismaMock.venue.findMany.mockResolvedValue([VENUES[V], VENUES[V_TJ]]))

  it('registra los avisos de TODOS los negocios antes del primer envío, y los manda por el reintento', async () => {
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 2 })
    // Los dos registros de la primera fase van antes del primer envío (antes, cada negocio se registraba y se mandaba en fila).
    const primerEnvio = envio.mock.invocationCallOrder[0]
    const antesDelPrimerEnvio = (prismaMock.avisoDelPlan.createMany.mock.invocationCallOrder as number[]).filter(o => o < primerEnvio)
    expect(antesDelPrimerEnvio.length).toBeGreaterThanOrEqual(2)
    expect(avisos.map(a => [a.venueId, a.tipo, a.estado])).toEqual([
      [V, 'VENCE_7D', 'ENVIADO'],
      [V_TJ, 'VENCE_7D', 'ENVIADO'],
    ])
  })

  it('los que tocan hoy quedan registrados aunque el envío falle', async () => {
    envio.mockRejectedValue(new Error('Resend caído'))
    expect(await pasada(alas920('2026-12-28'))).toEqual({ enviados: 0 })
    expect(avisos).toEqual([
      expect.objectContaining({ venueId: V, tipo: 'VENCE_7D', estado: 'PENDIENTE', intentos: 1, reclamadoEn: null }),
      expect.objectContaining({ venueId: V_TJ, tipo: 'VENCE_7D', estado: 'PENDIENTE', intentos: 1, reclamadoEn: null }),
    ])
  })

  it('un envío que nunca contesta no frena el registro de los demás; a los 30 s cuenta como fallo y la pasada termina (la guarda se suelta)', async () => {
    // Aquí sí se falsea el temporizador: el tope de 30 s es un setTimeout.
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'], now: alas920('2026-12-28') })
    try {
      envio.mockImplementationOnce(() => new Promise(() => {}))
      let termino = false
      const p = mandarAvisosDelDia(alas920('2026-12-28')).then(r => {
        termino = true
        return r
      })
      await jest.advanceTimersByTimeAsync(29_000)
      // El primero sigue esperando a Resend, y el otro negocio ya quedó registrado.
      expect(termino).toBe(false)
      expect(avisos.map(a => [a.venueId, a.estado])).toEqual([
        [V, 'PENDIENTE'],
        [V_TJ, 'PENDIENTE'],
      ])
      await jest.advanceTimersByTimeAsync(1_000)
      expect(await p).toEqual({ enviados: 1 })
      expect(avisos[0]).toMatchObject({ venueId: V, estado: 'PENDIENTE', intentos: 1, reclamadoEn: null })
      expect(avisos[1]).toMatchObject({ venueId: V_TJ, estado: 'ENVIADO' })
      // El reintento usa la misma llave: si Resend sí lo mandó tarde, no sale dos veces.
      expect(await reintentar(new Date(alas920('2026-12-28').getTime() + 5 * MIN))).toBe(1)
      expect(enviado(2).idempotencyKey).toBe(enviado(0).idempotencyKey)
    } finally {
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'queueMicrotask',
          'setImmediate',
          'clearImmediate',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
        ],
      })
    }
  })
})

/** El botón de un cobro que no se hizo: «Tu plan», sin abrir ninguna ventana (B4 P5 T5). Allí está el botón que toca. */
const VER_MI_PLAN = { label: 'Ver mi plan', url: expect.stringMatching(/negocio-cdmx[^?]*$/) }

// B4 P6 T4: dos avisos, UNA revisión, y sale de la obligación (lo mismo que dicen «Tu plan» y el bot).
describe.each([
  {
    tipo: 'COBRO_FALLIDO' as const,
    estado: 'FALLO' as const,
    asunto: 'No pudimos cobrar tu tarjeta',
    linea: 'No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene',
  },
  {
    tipo: 'IMPORTE_CAMBIO' as const,
    estado: 'REVISAR' as const,
    asunto: 'No se hizo el cobro de tu plan',
    linea: 'No se hizo el cobro de tu plan del 4-ene. Tienes hasta el 7-ene para pagarlo',
  },
])('$tipo: el cobro de la tarjeta guardada no se hizo ($estado)', ({ tipo, estado, asunto, linea }) => {
  /** 23:03 de CDMX del 4-ene: el cobro no se hizo y el negocio está en sus 3 días. */
  const TRAS_EL_FIN = new Date(FIN.getTime() + 4 * MIN)
  beforeEach(() => {
    mockObligacion = apunteSinCobrar(estado)
  })

  it('un plazo que acaba a las 0:00 del 8 se escribe «hasta el 7»', async () => {
    mockObligacion = apuntePendiente({ estado, hasta: new Date('2027-01-08T06:00:00.000Z') })
    expect(await avisar(tipo, PARA_EL_4_ENE, TRAS_EL_FIN)).toBe(true)
    expect(enviado().lineas).toEqual([linea])
  })

  it('dice qué día fue y hasta cuándo tiene, con «Ver mi plan» a «Tu plan»; no pide el importe ni busca el último apunte', async () => {
    expect(await avisar(tipo, PARA_EL_4_ENE, TRAS_EL_FIN)).toBe(true)
    expect(enviado().subject).toBe(asunto)
    expect(enviado().lineas).toEqual([linea])
    expect(enviado().botones).toEqual([VER_MI_PLAN])
    expect(mockConciliar).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    expect(avisos).toEqual([expect.objectContaining({ tipo, paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
  })

  it('el reintento de 5 min lo manda con la misma llave si el registro se hizo en otra transacción; el importe sólo queda en la fila', async () => {
    jest.setSystemTime(TRAS_EL_FIN)
    await registrarAviso(V, tipo, PARA_EL_4_ENE, prismaMock, 61_000)
    expect(await reintentar(TRAS_EL_FIN)).toBe(1)
    expect(enviado().lineas).toEqual([linea])
    expect(enviado().idempotencyKey).toBe(`aviso-${avisos[0].id}`)
    expect(avisos[0].importeCents).toBe(61_000)
    expect(await reintentar(new Date(TRAS_EL_FIN.getTime() + 5 * MIN))).toBe(0)
  })

  it.each<[string, () => void, number]>([
    ['la obligación ya no está (pagó, o le extendieron la prueba)', () => (mockObligacion = null), 0],
    ['guardó otra tarjeta', () => (mockObligacion = apuntePendiente()), 0],
    [
      'el cobro que no se hizo es de otro día',
      () => (mockObligacion = { ...apunteSinCobrar(estado), seCobraEl: new Date(FIN.getTime() - DIA) }),
      0,
    ],
    ['no se hizo por la otra razón', () => (mockObligacion = apunteSinCobrar(estado === 'FALLO' ? 'REVISAR' : 'FALLO')), 0],
    ['ya pasaron sus 3 días', () => undefined, 3 * DIA],
  ])('entre el registro y el reintento, %s: DESCARTADO', async (_, cambio, despues) => {
    const cuando = new Date(TRAS_EL_FIN.getTime() + despues)
    jest.setSystemTime(cuando)
    await registrarAviso(V, tipo, PARA_EL_4_ENE)
    cambio()
    expect(await reintentar(cuando)).toBe(0)
    expect(avisos[0].estado).toBe('DESCARTADO')
    expect(envio).not.toHaveBeenCalled()
  })
})

describe('COBRO_FALLIDO de la renovación de un plan v2 (E9: invoice.payment_failed de su suscripción)', () => {
  const TRAS_EL_FIN = new Date(FIN.getTime() + 64 * MIN)
  const CONTRATO = 'chibrido0000000000000001'
  const COMPRA = 'ccompra00000000000000001'
  const hibrido = (o: Fila = {}) =>
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: CONTRATO, planName: 'Pro', planId: 'PRO', ...o })
  const renovacion = (ahora: Date) => {
    jest.setSystemTime(ahora)
    // El ciclo de la factura rechazada: empieza donde terminó su periodo (la renovación que la obligación espera).
    return avisarRenovacionFallida('sub_v2', ahora, FIN)
  }
  /** Ola E r4: la renovación que no pasó, por la obligación del estado común (su periodo y sus 3 días). */
  const fallo = (o: Fila = {}) => {
    mockObligacion = suscripcion({ id: CONTRATO, estado: 'FALLO', ...o })
  }
  beforeEach(() => {
    hibrido()
    fallo()
    prismaMock.hybridContract.findFirst.mockResolvedValue({
      id: CONTRATO,
      venueId: V,
      purchaseId: COMPRA,
      planId: 'PRO',
      venue: { timezone: CDMX },
    } as never)
  })
  afterEach(() => {
    prismaMock.hybridContract.findFirst.mockReset()
  })

  it('concilia una vez su compra y sale un solo correo aunque el aviso de Stripe llegue dos veces, con «Ver mi plan»', async () => {
    expect(await renovacion(TRAS_EL_FIN)).toBe(true)
    expect(await renovacion(new Date(TRAS_EL_FIN.getTime() + 5 * MIN))).toBe(false)
    expect(envio).toHaveBeenCalledTimes(1)
    expect(enviado().subject).toBe('No pudimos cobrar tu tarjeta')
    expect(enviado().lineas).toEqual(['No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene'])
    expect(enviado().botones).toEqual([VER_MI_PLAN])
    expect(mockConciliar.mock.calls).toEqual([[V, COMPRA]])
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeSubscriptionId: 'sub_v2', endedAt: null } }),
    )
    // La compra que se concilia es la de ESE contrato: el doble contesta lo mismo a cualquier `where`, así que se mira entero.
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith({
      where: { id: CONTRATO, venueId: V, endedAt: null, planId: { not: null }, purchase: { status: 'COMPLETED' } },
      select: { purchaseId: true },
    })
  })

  it('no sale si esa suscripción no es de un plan v2 vivo, otro contrato manda, la renovación ya se pagó o pasaron sus 3 días', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue(null as never)
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)

    prismaMock.hybridContract.findFirst.mockResolvedValue({ id: CONTRATO, venueId: V, planId: 'PRO', venue: { timezone: CDMX } } as never)
    fallo({ id: 'cotrocontrato00000000001' }) // la que cobra es otra suscripción
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)

    mockObligacion = null // no cobra ninguna (p. ej. un plan local sin tarjeta)
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)

    fallo({ estado: 'AL_DIA', seCobraEl: new Date(FIN.getTime() + 31 * DIA) }) // la renovación se pagó: su periodo se movió
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)

    mockObligacion = null // pasaron sus 3 días: ya no es obligación (la corta el barrido)
    expect(await renovacion(new Date(FIN.getTime() + 3 * DIA + MIN))).toBe(false)

    expect(avisos).toHaveLength(0)
    expect(envio).not.toHaveBeenCalled()
  })

  it('ola r7 (B, Astra): con la factura en la mano (el conciliador), sólo la renovación del ciclo que la obligación espera', async () => {
    jest.setSystemTime(TRAS_EL_FIN)
    // Otro ciclo (una factura de un mes después): no es esta renovación.
    expect(await avisarRenovacionFallida('sub_v2', TRAS_EL_FIN, new Date(FIN.getTime() + 31 * DIA))).toBe(false)
    expect(avisos).toHaveLength(0)
    // El ciclo que empieza donde terminó su periodo: el mismo aviso del día que el de Stripe.
    expect(await avisarRenovacionFallida('sub_v2', TRAS_EL_FIN, FIN)).toBe(true)
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
  })

  it('ola 14: hoy manda una prueba Pro clásica (empata el rango y gana); avisa la renovación de la suscripción que cobra', async () => {
    // Sin esto, la prueba que termina dentro de los 3 días callaba el «No pudimos cobrar tu tarjeta» y el negocio llegaba directo a
    // «pasó a Gratis».
    const contratoV2 = respuesta({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: CONTRATO, planName: 'Pro', planId: 'PRO' })
    vence(PRO_CLASICO, { fin: FIN, alFin: contratoV2, accesoHasta: new Date(FIN.getTime() + 3 * DIA), quedaClasico: true })
    expect(await renovacion(TRAS_EL_FIN)).toBe(true)
    expect(enviado().subject).toBe('No pudimos cobrar tu tarjeta')
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])

    // Si la suscripción que cobra es otra, no es esta renovación.
    instalarAvisos()
    fallo({ id: 'cotrocontrato00000000001' })
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)
    expect(avisos).toHaveLength(0)
  })

  it('ola E r4 (b1e r2 #5): con una cortesía MÁS LARGA encima, la renovación que no pasó avisa SU fecha, no la de la cortesía', async () => {
    // Hoy manda una cortesía Premium hasta el 4-feb; la suscripción Básico se renovaba el 4-ene y no se cobró.
    const FIN_CORTESIA = new Date(FIN.getTime() + 31 * DIA)
    vence({ tipo: 'CORTESIA', planId: 'PREMIUM', planName: 'Premium', rango: 3, finDeCobertura: FIN_CORTESIA })
    fallo({ planId: 'BASICO_2' })
    expect(await renovacion(TRAS_EL_FIN)).toBe(true)
    expect(enviado().lineas).toEqual(['No pudimos cobrar tu tarjeta el 4-ene. Tienes hasta el 7-ene'])
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', paraFecha: PARA_EL_4_ENE, estado: 'ENVIADO' })])
  })

  it('🔴 con una lectura incompleta del plan no registra nada y lanza (el aviso de Stripe se reintenta)', async () => {
    ;(loQueVence as jest.Mock).mockRejectedValue(
      Object.assign(new Error('No pudimos leer completo el plan'), { code: 'LECTURA_INCOMPLETA' }),
    )
    await expect(renovacion(TRAS_EL_FIN)).rejects.toThrow('No pudimos leer completo el plan')
    expect(avisos).toHaveLength(0)
  })

  it('el reintento de 5 min vuelve a comprobar: si mientras tanto se pagó, se descarta', async () => {
    envio.mockResolvedValueOnce(false)
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)
    fallo({ estado: 'AL_DIA', seCobraEl: new Date(FIN.getTime() + 31 * DIA) })
    expect(await reintentar(new Date(TRAS_EL_FIN.getTime() + 5 * MIN))).toBe(0)
    expect(avisos[0].estado).toBe('DESCARTADO')
  })

  it('🔴 si al conciliar resulta que Stripe ya la cobró en otro intento, no sale «No pudimos cobrar»: DESCARTADO', async () => {
    mockConciliar.mockImplementation(async () => {
      fallo({ estado: 'AL_DIA', seCobraEl: new Date(FIN.getTime() + 31 * DIA) }) // se entregó el periodo pagado
      return { status: 'ACTIVE' }
    })
    expect(await renovacion(TRAS_EL_FIN)).toBe(false)
    expect(mockConciliar).toHaveBeenCalledTimes(1)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toEqual([expect.objectContaining({ tipo: 'COBRO_FALLIDO', paraFecha: PARA_EL_4_ENE, estado: 'DESCARTADO' })])
  })

  it.each([
    ['la renovación de una suscripción', () => renovacion(TRAS_EL_FIN)],
    [
      'un apunte con su compra abierta',
      () => {
        mockObligacion = apunteSinCobrar('FALLO')
        manda()
        prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: COMPRA, initialInvoiceId: 'in_compra' } as never)
        return avisar('COBRO_FALLIDO', PARA_EL_4_ENE, TRAS_EL_FIN)
      },
    ],
  ])(
    '🔴 %s que no se puede conciliar: PENDIENTE sin correo los intentos 1 a 4; en el 5.º sale igual, con logger.warn',
    async (_, primero) => {
      mockConciliar.mockRejectedValue(new Error('Stripe no contesta'))
      expect(await primero()).toBe(false)
      for (let intento = 1; intento <= 4; intento++) {
        expect(avisos).toEqual([
          expect.objectContaining({ tipo: 'COBRO_FALLIDO', estado: 'PENDIENTE', intentos: intento, reclamadoEn: null }),
        ])
        expect(mockConciliar).toHaveBeenCalledTimes(intento)
        expect(envio).not.toHaveBeenCalled()
        expect(logger.warn).not.toHaveBeenCalled()
        expect(await reintentar(new Date(TRAS_EL_FIN.getTime() + intento * 5 * MIN))).toBe(intento === 4 ? 1 : 0)
      }
      expect(avisos[0].estado).toBe('ENVIADO')
      expect(envio).toHaveBeenCalledTimes(1)
      expect(enviado().subject).toBe('No pudimos cobrar tu tarjeta')
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Avisos del plan'), expect.objectContaining({ venueId: V }))
    },
  )
})

describe('🔴 antes de decidir cualquier aviso se pregunta por la compra a medias del negocio (Codex P5 r2 #1 y #2)', () => {
  const COMPRA = 'ccompra00000000000000002'
  const TRAS_EL_FIN = new Date(FIN.getTime() + 4 * MIN)
  const CORTE = new Date('2027-01-07T00:00:00.000Z')
  const UN_MES_MAS = new Date(FIN.getTime() + 31 * DIA)
  /** Su única compra. La base falsa evalúa el `where`: qué estados cuentan como «sin terminar». */
  let compra: Fila
  const comprando = (status: string, initialInvoiceId: string | null) => {
    compra = { id: COMPRA, venueId: V, status, initialInvoiceId }
    prismaMock.hybridPurchase.findFirst.mockImplementation((async ({ where }: Fila) =>
      casa(compra, where) ? { ...compra } : null) as never)
  }
  /** Stripe ya la había cobrado: conciliarla entrega su plan. */
  const yaPagada = async () => {
    compra.status = 'COMPLETED'
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', finDeCobertura: UN_MES_MAS })
    mockObligacion = suscripcion({ seCobraEl: UN_MES_MAS })
    return { status: 'ACTIVE' }
  }
  /** En Gratis desde el 7-ene, con su fila de ese corte. */
  const enGratis = () => {
    sinPlan()
    return sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, planId: 'BASICO_2', createdAt: alas920('2027-01-07') })
  }
  const aLosSieteDias = () => {
    enGratis().estado = 'ENVIADO'
    return sembrarAviso({ tipo: 'GRATIS_7D', paraFecha: CORTE, createdAt: alas920('2027-01-14') })
  }

  it.each<[string, Date, () => Fila]>([
    [
      'COBRO_FALLIDO de un apunte',
      TRAS_EL_FIN,
      () => {
        mockObligacion = apunteSinCobrar('FALLO')
        return sembrarAviso({ tipo: 'COBRO_FALLIDO', createdAt: TRAS_EL_FIN })
      },
    ],
    ['VENCE_HOY', alas920('2027-01-04'), () => sembrarAviso({ tipo: 'VENCE_HOY', createdAt: alas920('2027-01-04') })],
    [
      'IMPORTE_CAMBIO',
      TRAS_EL_FIN,
      () => {
        mockObligacion = apunteSinCobrar('REVISAR')
        return sembrarAviso({ tipo: 'IMPORTE_CAMBIO', importeCents: 129_900, createdAt: TRAS_EL_FIN })
      },
    ],
    ['PASO_A_GRATIS', alas920('2027-01-07'), enGratis],
    ['GRATIS_7D', alas920('2027-01-14'), aLosSieteDias],
  ])('%s: Stripe ya la había cobrado; se concilia UNA vez, se entrega y el correo no sale', async (_, cuando, pendiente) => {
    const fila = pendiente()
    comprando('PAYMENT_PENDING', 'in_compra')
    mockConciliar.mockImplementation(yaPagada)
    expect(await reintentar(cuando)).toBe(0)
    expect(mockConciliar.mock.calls).toEqual([[V, COMPRA]])
    expect(envio).not.toHaveBeenCalled()
    expect(fila.estado).toBe('DESCARTADO')
  })

  it('«No pudimos cobrar» con su compra todavía sin pagar: se concilia y sale una sola vez', async () => {
    mockObligacion = apunteSinCobrar('FALLO')
    comprando('PAYMENT_PENDING', 'in_compra')
    expect(await avisar('COBRO_FALLIDO', PARA_EL_4_ENE, TRAS_EL_FIN)).toBe(true)
    expect(await reintentar(new Date(TRAS_EL_FIN.getTime() + 5 * MIN))).toBe(0)
    expect(mockConciliar.mock.calls).toEqual([[V, COMPRA]])
    expect(envio).toHaveBeenCalledTimes(1)
    expect(enviado().subject).toBe('No pudimos cobrar tu tarjeta')
  })

  it('el primer «No pudimos cobrar» sale desde dentro del cobro, con la compra sin factura: conciliarla la aprovisionaría otra vez', async () => {
    mockObligacion = apunteSinCobrar('FALLO')
    comprando('PROVISIONING', null)
    expect(await avisar('COBRO_FALLIDO', PARA_EL_4_ENE, TRAS_EL_FIN)).toBe(true)
    expect(mockConciliar).not.toHaveBeenCalled()
    expect(enviado().subject).toBe('No pudimos cobrar tu tarjeta')
  })

  it.each([
    ['PASO_A_GRATIS', 'con la página de Stripe abierta', 'PAYMENT_PENDING', 'in_compra', 1],
    ['PASO_A_GRATIS', 'sin factura todavía', 'ACCEPTED', null, 0],
    ['GRATIS_7D', 'con la página de Stripe abierta', 'PAYMENT_PENDING', 'in_compra', 1],
    ['GRATIS_7D', 'sin factura todavía', 'ACCEPTED', null, 0],
  ])('%s a quien sigue comprando (%s): DESCARTADO', async (tipo, _, status, factura, veces) => {
    const fila = tipo === 'GRATIS_7D' ? aLosSieteDias() : enGratis()
    comprando(status, factura)
    expect(await reintentar(tipo === 'GRATIS_7D' ? alas920('2027-01-14') : alas920('2027-01-07'))).toBe(0)
    expect(mockConciliar).toHaveBeenCalledTimes(veces)
    expect(envio).not.toHaveBeenCalled()
    expect(fila.estado).toBe('DESCARTADO')
  })

  it('PASO_A_GRATIS: si al conciliarla se cierra porque venció sin pagarse, ya no está comprando: sale', async () => {
    enGratis()
    comprando('PAYMENT_PENDING', 'in_compra')
    mockConciliar.mockImplementation(async () => {
      compra.status = 'EXPIRED'
      return { status: 'EXPIRED' }
    })
    expect(await reintentar(alas920('2027-01-07'))).toBe(1)
    expect(enviado().subject).toBe('Tu negocio pasó a Gratis')
  })
})
