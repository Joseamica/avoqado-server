// D4: los correos del plan — cuándo sale cada uno (en la zona del negocio), qué dice y que salga UNA vez aunque el proceso muera o se
// pierda la respuesta de Resend. Qué plan manda lo decide `planQueManda` (su prueba); aquí se simula lo que contesta. El registro de
// avisos es una base falsa en memoria que evalúa los `where` (el CAS del reclamo se prueba de verdad, no por la forma de la llamada).
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'

jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: jest.fn(),
  planQueTerminaLaCobertura: jest.fn(),
}))
jest.mock('@/services/planesLibres/toques.service', () => ({ sugerenciaDeSubida: jest.fn() }))
jest.mock('@/services/planesLibres/pagoManual/intentos.service', () => ({ cuentaParaTransferir: jest.fn() }))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendAvisoDelPlanEmail: jest.fn() } }))

import logger from '@/config/logger'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { cuentaParaTransferir } from '@/services/planesLibres/pagoManual/intentos.service'
import { planQueManda, planQueTerminaLaCobertura } from '@/services/planesLibres/planQueManda'
import { sugerenciaDeSubida } from '@/services/planesLibres/toques.service'
import {
  diasHastaElFin,
  fechaCorta,
  mandarAviso,
  mandarAvisosDelDia,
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

/** Lo que contesta `planQueManda`: un plan local (Básico) que termina en FIN, por default. */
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
const manda = (o: Fila = {}) => (planQueManda as jest.Mock).mockResolvedValue(respuesta(o))
const NINGUNO = { fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', rango: 0, finDeCobertura: null }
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
  m.findFirst.mockImplementation(async ({ where }: Fila) => avisos.find(a => casa(a, where)) ?? null)
  m.findMany.mockImplementation(async ({ where, orderBy, take }: Fila) => {
    if (take === undefined) throw new Error('findMany sin tope')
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
      .slice(0, take)
      .map(a => ({ ...a }))
  })
}
/** Los contratos locales del negocio (los que lee el nombre del plan que terminó en un corte). */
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
  instalarAvisos()
  manda()
  jest.setSystemTime(alas920('2026-12-28'))
  envio.mockResolvedValue(true)
  ;(cuentaParaTransferir as jest.Mock).mockReturnValue({ beneficiario: 'b', clabe: 'c', rfc: 'r', banco: 'x' })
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
  instalarContratos()
  ;(planQueTerminaLaCobertura as jest.Mock).mockResolvedValue(null)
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
    expect(enviado().subject).toBe('Tu plan Básico vence el 4-ene')
    expect(enviado().lineas).toEqual([
      'Tu plan Básico vence el 4-ene.',
      'Para seguir con él, págalo antes de esa fecha. Si no, tendrás 3 días más y después tu negocio pasará a Gratis.',
    ])
    expect(envio.mock.calls[0][0]).toBe('duena@example.com')
  })

  it('VENCE_1D el 3-ene, VENCE_HOY el 4-ene y nada los demás días', async () => {
    await pasada(alas920('2026-12-29'))
    await pasada(alas920('2027-01-02'))
    expect(envio).not.toHaveBeenCalled()

    await pasada(alas920('2027-01-03'))
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_1D'])
    expect(enviado().subject).toBe('Tu plan Básico vence el 4-ene')

    await pasada(alas920('2027-01-04'))
    expect(avisos.map(a => a.tipo)).toEqual(['VENCE_1D', 'VENCE_HOY'])
    expect(enviado(1).subject).toBe('Tu plan Básico vence hoy')
    expect(enviado(1).lineas).toEqual(['Tu plan Básico vence hoy.', 'Tienes 3 días para pagarlo; después tu negocio pasa a Gratis.'])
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

  it('una cortesía Pro hasta el 14-ene sobre un prepago Básico hasta el 20-ene: el VENCE_7D del 13-ene nombra el Básico (Codex b1d r1 #3)', async () => {
    // Hoy manda el Pro (rango más alto), pero la cobertura la termina el Básico: el correo habla del plan que se acaba el 20-ene.
    const FIN_20 = new Date('2027-01-21T05:59:00.000Z') // 20-ene 23:59 en CDMX
    manda({ tipo: 'CORTESIA', planId: 'PRO', planName: 'Pro', rango: 2, finDeCobertura: FIN_20 })
    ;(planQueTerminaLaCobertura as jest.Mock).mockResolvedValue(
      respuesta({ tipo: 'PREPAGO', planId: 'BASICO_2', planName: 'Básico', finDeCobertura: FIN_20 }),
    )
    expect(await pasada(alas920('2027-01-13'))).toEqual({ enviados: 1 })
    expect(enviado().subject).toBe('Tu plan Básico vence el 20-ene')
    expect(enviado().lineas[0]).toBe('Tu plan Básico vence el 20-ene.')
    expect(planQueTerminaLaCobertura).toHaveBeenCalledWith(V, alas920('2027-01-13'))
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
      { hybridContracts: { some: { planId: { not: null }, endedAt: null, cancelAt: null, paidThrough: ventana } } },
    ])
    expect(segunda.where.id).toEqual({ gt: cien[99].id })
    expect(planQueManda).toHaveBeenCalledTimes(100)
  })

  it('un negocio que lanza no detiene a los demás', async () => {
    prismaMock.venue.findMany.mockResolvedValue([VENUES[V_TJ], VENUES[V]])
    ;(planQueManda as jest.Mock).mockRejectedValueOnce(new Error('se cayó'))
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
  beforeEach(() =>
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chibrido0000000000000001', planName: 'Pro', planId: 'PRO' }),
  )

  it('sólo VENCE_7D: «Tu tarjeta se cobrará el 4-ene», con «Ver mi plan»', async () => {
    await pasada(alas920('2026-12-28'))
    expect(enviado().subject).toBe('Tu tarjeta se cobrará el 4-ene')
    expect(enviado().lineas).toEqual(['Tu tarjeta se cobrará el 4-ene para renovar tu plan Pro.'])
    expect(etiquetas()).toEqual(['Ver mi plan'])
    expect(enviado().botones[0].url).toMatch(/\/venues\/negocio-cdmx\/settings\/billing\/subscriptions$/)
    expect(prismaMock.hybridContract.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'chibrido0000000000000001' } }),
    )
  })

  it('no hay VENCE_1D ni VENCE_HOY', async () => {
    await pasada(alas920('2027-01-03'))
    await pasada(alas920('2027-01-04'))
    expect(envio).not.toHaveBeenCalled()
    expect(avisos).toHaveLength(0)
  })

  it('un híbrido que ya se cancela (cancelAt) no recibe VENCE_7D', async () => {
    prismaMock.hybridContract.findUnique.mockResolvedValue({ cancelAt: FIN })
    await pasada(alas920('2026-12-28'))
    expect(envio).not.toHaveBeenCalled()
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
  beforeEach(() => {
    sinPlan()
    // El Básico que se cortó el 7-ene (su fin + 3 días, a las 14:00 de CDMX).
    contratos.push({ id: 'cbasico00000000000000001', venueId: V, planId: 'BASICO_2', endedAt: new Date('2027-01-07T20:00:00.000Z') })
  })

  it('PASO_A_GRATIS con su plan EN_VENTA: «Regresa a Básico» a pagar con tarjeta', async () => {
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(true)
    expect(enviado().subject).toBe('Tu negocio pasó a Gratis')
    expect(enviado().lineas).toEqual(['Tu plan Básico terminó y tu negocio pasó a Gratis.', 'Puedes regresar cuando quieras.'])
    expect(etiquetas()).toEqual(['Regresa a Básico'])
    expect(enviado().botones[0].url).toMatch(/subscriptions\?accion=tarjeta$/)
  })

  it('el plan del correo es el que terminó en ESE corte, no el último que se terminó (Codex b1d r1 #4)', async () => {
    // Dos días después del corte se canceló un Premium futuro: es el último terminado, pero no es el que se cortó.
    contratos.push({ id: 'cpremium0000000000000001', venueId: V, planId: 'PREMIUM', endedAt: new Date('2027-01-09T18:00:00.000Z') })
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-09'))).toBe(true)
    expect(enviado().lineas[0]).toBe('Tu plan Básico terminó y tu negocio pasó a Gratis.')
    expect(etiquetas()).toEqual(['Regresa a Básico'])
  })

  it('decide si aplica con el reloj de este momento, no con el `ahora` de la pasada: un plan que empezó mientras tanto lo DESCARTA (Codex b1d r1 #1)', async () => {
    const inicio = alas920('2027-01-07')
    const reloj = new Date(inicio.getTime() + 2 * MIN)
    // Gratis hasta las 9:21; a esa hora empezó un plan nuevo.
    ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
      t.getTime() >= inicio.getTime() + MIN ? respuesta({ finDeCobertura: new Date('2027-03-01T05:59:00.000Z') }) : NINGUNO,
    )
    jest.setSystemTime(reloj)
    expect(await mandarAviso(V, 'PASO_A_GRATIS', CORTE, undefined, inicio)).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0]).toMatchObject({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, estado: 'DESCARTADO' })
  })

  it('un plan RETIRADO dice «Elige tu plan», sin acción', async () => {
    const def = definicionV2DePrueba()
    def.planes = def.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'RETIRADO' as const } : p))
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))
    expect(enviado().lineas[0]).toBe('Tu plan Básico terminó y tu negocio pasó a Gratis.')
    expect(etiquetas()).toEqual(['Elige tu plan'])
    expect(enviado().botones[0].url).toMatch(/subscriptions$/)
  })

  it('si el negocio ya tiene un plan otra vez, PASO_A_GRATIS queda DESCARTADO', async () => {
    manda()
    expect(await avisar('PASO_A_GRATIS', CORTE, alas920('2027-01-07'))).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(avisos[0].estado).toBe('DESCARTADO')
  })

  it('GRATIS_7D sale 7 días después de un PASO_A_GRATIS enviado, con la misma paraFecha', async () => {
    sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, estado: 'ENVIADO' })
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
    // Corte del 1-ene (un Pro), un Básico del 2 al 3-ene que se corta el 6-ene (+3 días) y un Premium futuro cancelado el 10-ene.
    const CORTE_1 = new Date('2027-01-01T00:00:00.000Z')
    const CORTE_2 = new Date('2027-01-06T00:00:00.000Z')
    contratos.length = 0
    contratos.push(
      { id: 'cpro0000000000000000001', venueId: V, planId: 'PRO', endedAt: new Date('2027-01-01T18:00:00.000Z') },
      { id: 'cbasico00000000000000002', venueId: V, planId: 'BASICO_2', endedAt: new Date('2027-01-06T18:00:00.000Z') },
      { id: 'cpremium0000000000000002', venueId: V, planId: 'PREMIUM', endedAt: new Date('2027-01-10T18:00:00.000Z') },
    )
    sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE_1, estado: 'ENVIADO' })
    sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE_2, estado: 'ENVIADO' })
    prismaMock.venue.findMany.mockResolvedValue([])

    // 8-ene: 7 días del primer corte, pero hubo otro después: nada (ni fila).
    expect(await pasada(alas920('2027-01-08'))).toEqual({ enviados: 0 })
    expect(avisos.filter(a => a.tipo === 'GRATIS_7D')).toHaveLength(0)

    // 13-ene: 7 días del segundo corte: uno, con el Básico que se cortó ese día.
    expect(await pasada(alas920('2027-01-13'))).toEqual({ enviados: 1 })
    expect(avisos.filter(a => a.tipo === 'GRATIS_7D')).toEqual([expect.objectContaining({ paraFecha: CORTE_2, estado: 'ENVIADO' })])
    expect(enviado().subject).toBe('Regresa a Básico')
  })

  it('GRATIS_7D con un plan que ya no está en venta: «Elige tu plan» en asunto y botón', async () => {
    const def = definicionV2DePrueba()
    def.planes = def.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'OCULTO' as const, ligaToken: 't' } : p))
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv3', 3, def) as never)
    await avisar('GRATIS_7D', CORTE, alas920('2027-01-14'))
    expect(enviado().subject).toBe('Elige tu plan')
    expect(etiquetas()).toEqual(['Elige tu plan'])
  })

  it('GRATIS_7D de un negocio que ya volvió a tener plan queda DESCARTADO', async () => {
    sembrarAviso({ tipo: 'PASO_A_GRATIS', paraFecha: CORTE, estado: 'ENVIADO' })
    prismaMock.venue.findMany.mockResolvedValue([])
    manda({ finDeCobertura: new Date('2027-03-01T00:00:00.000Z') })
    expect(await pasada(alas920('2027-01-14'))).toEqual({ enviados: 0 })
    expect(avisos[1]).toMatchObject({ tipo: 'GRATIS_7D', estado: 'DESCARTADO' })
  })
})

describe('los tipos del bloque E', () => {
  it('COBRO_FALLIDO e IMPORTE_CAMBIO lanzan y no registran nada', async () => {
    await expect(mandarAviso(V, 'COBRO_FALLIDO', PARA_EL_4_ENE)).rejects.toThrow('Aviso del bloque E')
    await expect(mandarAviso(V, 'IMPORTE_CAMBIO', PARA_EL_4_ENE, { importeCents: 100 })).rejects.toThrow('Aviso del bloque E')
    expect(prismaMock.avisoDelPlan.createMany).not.toHaveBeenCalled()
  })
})
