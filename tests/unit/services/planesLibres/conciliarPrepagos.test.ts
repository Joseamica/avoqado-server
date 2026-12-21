/**
 * Planes libres C6b: `conciliarPrepago`, cada PREPAGO contra lo que Stripe ya cobró. Un mundo en memoria detrás de `prismaMock` (los
 * contratos con sus concesiones, sus avisos con depósito, los casos de dinero con su llave única) y Stripe en su frontera
 * (`getCustomerInvoices`, `listLineItems`, el inventario de B). Contra Postgres, con los escritores de verdad (`crearContratoLocal`,
 * `customer.deleted` y el retiro del alta): `tests/integration/planesLibres/conciliarPrepagos.integration.test.ts`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

const mockFacturas = jest.fn()
const mockRenglones = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  getCustomerInvoices: (...a: unknown[]) => mockFacturas(...a),
  stripe: { invoices: { listLineItems: (...a: unknown[]) => mockRenglones(...a) } },
}))
const mockInventario = jest.fn()
const mockCatalogo = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({
  inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a),
  catalogoDeCobro: (...a: unknown[]) => mockCatalogo(...a),
}))

import {
  anotarIntento,
  CATEGORIA_PREPAGO_ENCIME,
  conciliarPrepago,
  contratosPorConciliar,
  LOTE_DE_CONCILIACION,
  PAGINAS_POR_CORRIDA,
} from '@/services/planesLibres/conciliarPrepagos.service'
import { ConciliarPrepagosJob } from '@/jobs/conciliar-prepagos.job'

// ── El mundo ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
const V = 'cvenue0000000000000000001'
const DIA = 86_400_000
const H = 3_600_000
const D = (s: string) => new Date(s.length === 10 ? `${s}T00:00:00.000Z` : s)
const seg = (d: Date) => Math.floor(d.getTime() / 1000)
const AHORA = D('2027-05-20')

interface Contrato {
  id: string
  venueId: string
  tipo: string
  planId: string
  featureCodes: string[]
  startsAt: Date
  endsAt: Date
  endedAt: Date | null
  createdAt: Date
  /** El CAS de «Corregir fin» (sólo sube). */
  revision: number
  conciliacionCursor: string | null
  conciliacionIntentadaEn?: Date | null
  conciliadoEn?: Date | null
  grants: Array<{ featureCode: string; startsAt: Date; endsAt: Date }>
}
interface Caso {
  category: string
  stripeEventId: string
  venueId: string | null
  amount: unknown
  expectedState: any
  observedState: any
  resolvedAt: Date | null
}
let contratos: Contrato[]
let avisos: Array<{ contratoId: string; deposito: { destino: string; aplicadoCents: number } | null }>
let casos: Caso[]
type Negocio = { stripeCustomerId: string | null; stripeCustomerIdsAnteriores: string[] }
let negocio: Negocio
/** Otros negocios, para las corridas del trabajo (cada contrato es de su negocio). */
let otros: Record<string, Negocio>
let facturas: Record<string, any[]>
let compras: any[]
let periodos: Array<{ stripeInvoiceId: string; composition: unknown }>
let selecciones: Array<{ contractId: string; effectiveAt: Date; featureCodes: string[] }>
let rastroVenueFeature: boolean

/** Un PREPAGO con sus concesiones como las da `crearContratoLocal` (hasta el fin + 3 días de gracia). */
function prepago(id: string, desde: string, hasta: string, featureCodes = ['INVENTORY_TRACKING'], o: Partial<Contrato> = {}): Contrato {
  const startsAt = D(desde)
  const endsAt = D(hasta)
  return {
    id,
    venueId: V,
    tipo: 'PREPAGO',
    planId: 'BASICO_2',
    featureCodes,
    startsAt,
    endsAt,
    endedAt: null,
    createdAt: startsAt,
    revision: 1,
    conciliacionCursor: null,
    grants: featureCodes.map(featureCode => ({ featureCode, startsAt, endsAt: new Date(endsAt.getTime() + 3 * DIA) })),
    ...o,
  }
}
/** «Terminar» como B: `endedAt` y concesiones recortadas a ese instante (el `endsAt` queda igual). */
function terminado(c: Contrato, cuando: string): Contrato {
  const t = D(cuando)
  return { ...c, endedAt: t, grants: c.grants.map(g => ({ ...g, endsAt: g.endsAt > t ? t : g.endsAt })) }
}
/** «Corregir fin» como B: `endsAt` y concesiones a fin + 3 días. */
function conFin(c: Contrato, hasta: string): Contrato {
  const endsAt = D(hasta)
  return { ...c, endsAt, grants: c.grants.map(g => ({ ...g, endsAt: new Date(endsAt.getTime() + 3 * DIA) })) }
}

const PRODUCTOS: Record<string, string> = {
  INVENTORY_TRACKING: 'prod_inv',
  RESERVATIONS: 'prod_res',
  PLAN_PRO: 'prod_pro',
  FUERA: 'prod_fuera',
}
let lineas = 0
function renglon(desde: string, hasta: string, o: { codigo?: string; amount?: number; item?: string; sinPrecio?: boolean } = {}) {
  const codigo = o.codigo ?? 'INVENTORY_TRACKING'
  return {
    id: `il_${++lineas}`,
    amount: o.amount ?? 34900,
    period: { start: seg(D(desde)), end: seg(D(hasta)) },
    pricing: o.sinPrecio ? null : { type: 'price_details', price_details: { price: `price_${codigo}`, product: PRODUCTOS[codigo] } },
    parent: o.item ? { type: 'subscription_item_details', subscription_item_details: { subscription_item: o.item } } : null,
  }
}
function factura(id: string, renglones: any[], o: { suscripcion?: string; hasMore?: boolean } = {}) {
  return {
    id,
    status: 'paid',
    parent: { subscription_details: { subscription: o.suscripcion ?? 'sub_clasica' } },
    lines: { data: renglones, has_more: o.hasMore ?? false },
  }
}

beforeEach(() => {
  lineas = 0
  contratos = []
  avisos = []
  casos = []
  negocio = { stripeCustomerId: 'cus_1', stripeCustomerIdsAnteriores: [] }
  otros = {}
  facturas = {}
  compras = []
  periodos = []
  selecciones = []
  rastroVenueFeature = false
  const p = prismaMock as any
  p.intentoDePago = { findMany: jest.fn() }
  p.hybridContractSelection = { findFirst: jest.fn() }

  // Una copia, como Postgres: lo que se lee no cambia si después alguien corrige el contrato (Codex C r6).
  prismaMock.contratoLocal.findUnique.mockImplementation((async ({ where }: any) => {
    const c = contratos.find(x => x.id === where.id)
    return c ? { ...c } : null
  }) as never)
  prismaMock.contratoLocal.findMany.mockImplementation((async ({ where }: any) =>
    // `diasPagados`: los PREPAGO de un negocio.
    contratos.filter(c => c.venueId === where.venueId && c.tipo === where.tipo).sort((a, b) => +a.startsAt - +b.startsAt)) as never)
  // `contratosPorConciliar` (SQL, Codex C r1 #4 y r3 #5): sin revisión completa después de su corte (120 días tras el fin), sin tope
  // de días; el turno, nulos primero y luego id, como Postgres. Lo demás sigue con el default del setup.
  const otrasConsultas = prismaMock.$queryRaw.getMockImplementation()
  prismaMock.$queryRaw.mockImplementation((async (partes: any, ...valores: any[]) => {
    const sql = Prisma.sql(partes, ...valores)
    if (!sql.sql.includes('FROM "ContratoLocal"')) return otrasConsultas?.(partes, ...valores)
    const vez = (c: Contrato) => c.conciliacionIntentadaEn?.getTime() ?? -Infinity
    return contratos
      .filter(c => c.tipo === 'PREPAGO')
      .filter(c => !c.conciliadoEn || c.conciliadoEn.getTime() < c.endsAt.getTime() + 120 * DIA)
      .sort((a, b) => vez(a) - vez(b) || (a.id < b.id ? -1 : 1))
      .slice(0, LOTE_DE_CONCILIACION)
      .map(c => ({ id: c.id, venueId: c.venueId, createdAt: c.createdAt, conciliadoEn: c.conciliadoEn ?? null, revision: c.revision }))
  }) as never)
  prismaMock.contratoLocal.updateMany.mockImplementation((async ({ where, data }: any) => {
    // El CAS por `revision` (Codex C r6), como Postgres: con otra revisión no escribe.
    const c = contratos.find(x => x.id === where.id && (where.revision === undefined || x.revision === where.revision))
    if (c) Object.assign(c, data)
    return { count: c ? 1 : 0 }
  }) as never)
  p.intentoDePago.findMany.mockImplementation(async ({ where }: any) => avisos.filter(a => where.contratoId.in.includes(a.contratoId)))
  prismaMock.venue.findUnique.mockImplementation((async ({ where }: any) =>
    where.id === V ? negocio : (otros[where.id] ?? null)) as never)
  prismaMock.moneyAnomaly.findMany.mockImplementation((async ({ where }: any) =>
    casos.filter(c => c.category === where.category && c.stripeEventId.startsWith(where.stripeEventId.startsWith))) as never)
  prismaMock.moneyAnomaly.createMany.mockImplementation((async ({ data }: any) => {
    let count = 0
    for (const d of data)
      if (!casos.some(c => c.stripeEventId === d.stripeEventId && c.category === d.category)) {
        casos.push({ ...d, resolvedAt: null })
        count++
      }
    return { count }
  }) as never)
  prismaMock.hybridPurchase.findFirst.mockImplementation((async ({ where }: any) =>
    where.stripeSubscriptionId?.not === null
      ? (compras[0] ?? null)
      : (compras.find(c => c.stripeSubscriptionId === where.stripeSubscriptionId) ?? null)) as never)
  prismaMock.hybridPaymentPeriod.findUnique.mockImplementation(
    (async ({ where }: any) => periodos.find(x => x.stripeInvoiceId === where.stripeInvoiceId) ?? null) as never,
  )
  p.hybridContractSelection.findFirst.mockImplementation(
    async ({ where }: any) =>
      selecciones
        .filter(s => s.contractId === where.contractId && s.effectiveAt < where.effectiveAt.lt)
        .sort((a, b) => +b.effectiveAt - +a.effectiveAt)[0] ?? null,
  )
  prismaMock.venueFeature.findFirst.mockImplementation((async () => (rastroVenueFeature ? { id: 'vf' } : null)) as never)

  mockInventario.mockReset().mockImplementation(async () => ({ vivas: [], detalle: {}, conCambiosProgramados: [], clientes: [] }))
  mockCatalogo.mockReset().mockResolvedValue({
    productoAFuncion: Object.fromEntries(
      Object.entries(PRODUCTOS)
        .filter(([c]) => c !== 'FUERA')
        .map(([c, p]) => [p, c]),
    ),
    productosAjenos: new Set(),
  })
  // Stripe en su frontera: las pagadas de cada cliente, de la más nueva a la más vieja, de `limit + 1` en `limit + 1`.
  mockFacturas.mockReset().mockImplementation(async (cliente: string, o: { limit: number; starting_after?: string }) => {
    const todas = facturas[cliente] ?? []
    const desde = o.starting_after ? todas.findIndex(f => f.id === o.starting_after) + 1 : 0
    const pagina = todas.slice(desde, desde + o.limit + 1)
    const hasMore = pagina.length > o.limit
    const devueltas = hasMore ? pagina.slice(0, o.limit) : pagina
    return { invoices: devueltas, hasMore, lastInvoiceId: devueltas[devueltas.length - 1]?.id }
  })
  mockRenglones.mockReset()
})

const pasada = (id = 'cp1') => conciliarPrepago(id, AHORA)
const abiertos = () => casos.map(c => c.stripeEventId)
const caso = (llave: string) => casos.find(c => c.stripeEventId === llave)!
const encimado = (llave: string, renglonId?: string) => {
  const r = caso(llave).observedState.tramosPorRenglon
  return renglonId ? r[renglonId] : Object.values(r)[0]
}

// ── Pruebas ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('conciliarPrepago', () => {
  it('(Astra 3 · 1, conciliarPrepagos) prepago confirmado con Inventario; Stripe cobra un paquete con Inventario cuyo periodo toca sus días pagados y soporte cancela la suscripción antes de la pasada: un PREPAGO_Y_STRIPE_COBRAN_LO_MISMO con llave prepago-encime:<factura>:1, Avoqado y 3 días; detectarPagadaAparte no abre casos de dinero', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    // La suscripción ya está cancelada en Stripe: lo que manda es la factura PAGADA, no la suscripción viva.
    facturas.cus_1 = [factura('in_1', [renglon('2027-04-01', '2027-05-01')], { suscripcion: 'sub_cancelada' })]

    expect(await pasada()).toEqual({ casos: ['prepago-encime:in_1:1'], completo: true, inicio: AHORA })

    const c = caso('prepago-encime:in_1:1')
    expect(c).toMatchObject({ category: CATEGORIA_PREPAGO_ENCIME, venueId: V, amount: null })
    expect(c.observedState).toMatchObject({
      factura: 'in_1',
      suscripcion: 'sub_cancelada',
      texto: '1 renglón encimado. Revisa en Stripe cuánto se cobró de cada renglón antes de devolver',
      renglones: [
        {
          tipo: 'FUNCION',
          funciones: ['INVENTORY_TRACKING'],
          importeDelRenglonAntesDeDescuentos: '349.00',
          accion: 'Quita este cobro en Stripe',
          encimado: [['2027-04-10T00:00:00.000Z', '2027-05-01T00:00:00.000Z']],
        },
      ],
    })
    expect(c.expectedState.contratos).toEqual([
      expect.objectContaining({ id: 'cp1', tipo: 'PREPAGO', tramo: ['2027-04-10T00:00:00.000Z', '2027-05-10T00:00:00.000Z'] }),
    ])
    // Responsable Avoqado y plazo de 3 días los pone la base (defaults): la integración lo comprueba; aquí no se escriben.
    expect(prismaMock.moneyAnomaly.createMany.mock.calls[0][0].data[0]).not.toHaveProperty('dueAt')
    // Pedidas como `historialDePago`: sólo pagadas, desde 400 días antes del prepago, de 99 + 1.
    expect(mockFacturas).toHaveBeenCalledWith('cus_1', {
      limit: 99,
      status: 'paid',
      createdGte: seg(D('2027-04-10')) - 400 * 86_400,
      starting_after: undefined,
    })
    // La red diaria de B (`detectarPagadaAparte`) sigue sin abrir casos de dinero.
    const red = readFileSync(join(__dirname, '../../../../src/services/billing/pagadaAparteQueElPlanDa.ts'), 'utf8')
    expect(red).not.toMatch(/moneyAnomaly|abrirCasos/)
  })

  it.each([
    ['(Astra 3 · 2) la misma factura sin que haya llegado ningún aviso de Stripe (sin WebhookEvent): el mismo caso'],
    ['(Astra 3 · 3) su aviso quedó PENDING y después se canceló la suscripción: el mismo caso'],
  ])('%s', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    facturas.cus_1 = [factura('in_1', [renglon('2027-04-01', '2027-05-01')])]
    // Los avisos de Stripe (llegados, pendientes o no) no son evidencia aquí: la revisión nunca los lee.
    prismaMock.webhookEvent.findFirst.mockResolvedValue({ status: 'PENDING' } as never)
    expect((await pasada()).casos).toEqual(['prepago-encime:in_1:1'])
    for (const m of Object.values(prismaMock.webhookEvent) as jest.Mock[]) if (jest.isMockFunction(m)) expect(m).not.toHaveBeenCalled()
  })

  describe('(Astra 3 · 4) un paquete híbrido: lo que cobró en SU periodo, no la selección de hoy', () => {
    beforeEach(() => {
      contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
      compras = [
        {
          stripeSubscriptionId: 'sub_h',
          initialInvoiceId: 'in_inicial',
          quote: { lines: [{ publicationId: 'pub_1', featureCodes: ['RESERVATIONS'] }] },
          // La selección de hoy (programada para después) ya no trae Inventario.
          contracts: [
            {
              id: 'hc1',
              stripeItemId: 'si_1',
              publicationId: 'pub_1',
              planTier: null,
              planId: null,
              pendingFeatureCodes: ['RESERVATIONS'],
              pendingEffectiveAt: D('2027-06-01'),
              publication: { definition: { kind: 'CHOICE_BUNDLE' } },
            },
          ],
        },
      ]
      facturas.cus_1 = [
        factura('in_h', [renglon('2027-04-01', '2027-05-01', { item: 'si_1', codigo: 'RESERVATIONS' })], { suscripcion: 'sub_h' }),
      ]
    })

    it('por su composición: caso', async () => {
      periodos = [{ stripeInvoiceId: 'in_h', composition: [{ contractId: 'hc1', itemId: 'si_1', featureCodes: ['INVENTORY_TRACKING'] }] }]
      expect((await pasada()).casos).toEqual(['prepago-encime:in_h:1'])
      expect(caso('prepago-encime:in_h:1').observedState.renglones[0]).toMatchObject({ funciones: ['INVENTORY_TRACKING'] })
    })

    it('sin composición, por el historial vigente al inicio del periodo: caso', async () => {
      selecciones = [
        { contractId: 'hc1', effectiveAt: D('2027-03-01'), featureCodes: ['INVENTORY_TRACKING'] },
        // Una selección posterior al inicio del periodo no cuenta.
        { contractId: 'hc1', effectiveAt: D('2027-04-15'), featureCodes: ['RESERVATIONS'] },
      ]
      expect((await pasada()).casos).toEqual(['prepago-encime:in_h:1'])
    })

    it('en la factura inicial, sin composición ni historial, la de la cotización: caso', async () => {
      compras[0].quote = { lines: [{ publicationId: 'pub_1', featureCodes: ['INVENTORY_TRACKING'] }] }
      facturas.cus_1 = [factura('in_inicial', [renglon('2027-04-01', '2027-05-01', { item: 'si_1' })], { suscripcion: 'sub_h' })]
      expect((await pasada()).casos).toEqual(['prepago-encime:in_inicial:1'])
      expect(caso('prepago-encime:in_inicial:1').observedState.renglones[0]).toMatchObject({
        tipo: 'FUNCION',
        funciones: ['INVENTORY_TRACKING'],
      })
      // La misma cotización en una factura que no es la inicial no cuenta: falta evidencia.
      facturas.cus_1 = [factura('in_otra', [renglon('2027-04-01', '2027-05-01', { item: 'si_1' })], { suscripcion: 'sub_h' })]
      await pasada()
      expect(caso('prepago-encime:in_otra:1').observedState.renglones[0].tipo).toBe('SIN_EVIDENCIA')
    })

    it('al revés (el periodo cobró Reservas y el prepago trae Inventario): sin caso', async () => {
      periodos = [{ stripeInvoiceId: 'in_h', composition: [{ contractId: 'hc1', itemId: 'si_1', featureCodes: ['RESERVATIONS'] }] }]
      expect((await pasada()).casos).toEqual([])
      expect(casos).toEqual([])
    })
  })

  it('(Astra 4, «Programar selección» como B) prepago confirmado con Inventario desde el 8-abr; «Programar selección» con Inventario desde el 3-abr programa como B; cobrada la renovación, la conciliación abre PREPAGO_Y_STRIPE_COBRAN_LO_MISMO con la suscripción y «Quita este cobro en Stripe»', async () => {
    // Que «Programar selección» programe como B (sin mirar los prepagos) lo prueba hybridManagement.test.ts; aquí, lo que cobra.
    contratos = [prepago('cp1', '2027-04-08', '2027-05-08')]
    compras = [
      {
        stripeSubscriptionId: 'sub_paquete',
        initialInvoiceId: 'in_inicial',
        quote: { lines: [{ publicationId: 'pub_1', featureCodes: ['RESERVATIONS'] }] },
        contracts: [
          {
            id: 'hc1',
            stripeItemId: 'si_1',
            publicationId: 'pub_1',
            planTier: null,
            planId: null,
            // La selección programada como B, que ya tocaba al empezar el periodo cobrado (la entrega todavía no la aplicó).
            pendingFeatureCodes: ['INVENTORY_TRACKING'],
            pendingEffectiveAt: D('2027-04-03'),
            publication: { definition: { kind: 'CHOICE_BUNDLE' } },
          },
        ],
      },
    ]
    selecciones = [{ contractId: 'hc1', effectiveAt: D('2027-03-03'), featureCodes: ['RESERVATIONS'] }]
    facturas.cus_1 = [
      factura('in_renovacion', [renglon('2027-04-03', '2027-05-03', { item: 'si_1', codigo: 'INVENTORY_TRACKING' })], {
        suscripcion: 'sub_paquete',
      }),
    ]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_renovacion:1'])
    expect(caso('prepago-encime:in_renovacion:1').observedState).toMatchObject({
      suscripcion: 'sub_paquete',
      renglones: [
        {
          tipo: 'FUNCION',
          funciones: ['INVENTORY_TRACKING'],
          accion: 'Quita este cobro en Stripe',
          encimado: [['2027-04-08T00:00:00.000Z', '2027-05-03T00:00:00.000Z']],
        },
      ],
    })
  })

  it('(Astra 3 · 5) dos ciclos cobrados encimados y la revisión corrida tres veces: dos casos, uno por factura; cerrados en la bandeja no se reabren', async () => {
    contratos = [prepago('cp1', '2027-03-10', '2027-05-10')]
    facturas.cus_1 = [factura('in_abr', [renglon('2027-04-01', '2027-05-01')]), factura('in_mar', [renglon('2027-03-01', '2027-04-01')])]
    await pasada()
    await pasada()
    await pasada()
    expect(abiertos().sort()).toEqual(['prepago-encime:in_abr:1', 'prepago-encime:in_mar:1'])
    for (const c of casos) c.resolvedAt = AHORA // «Devuelto» en la bandeja
    expect((await pasada()).casos).toEqual([])
    expect(casos).toHaveLength(2)
  })

  it('(r21 #1) Pro clásico con tarjeta pagado del 1 al 31; soporte lo cancela de inmediato el 10 sin devolver; prepago confirmado desde el 10: un caso con el renglón PLAN, su importe del renglón y «Devuelve los días pagados con tarjeta que se enciman con el prepago»', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO', amount: 99900 })])]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
    expect(caso('prepago-encime:in_pro:1').observedState.renglones).toEqual([
      expect.objectContaining({
        tipo: 'PLAN',
        importeDelRenglonAntesDeDescuentos: '999.00',
        accion: 'Devuelve los días pagados con tarjeta que se enciman con el prepago',
        encimado: [['2027-04-10T00:00:00.000Z', '2027-05-01T00:00:00.000Z']],
      }),
    ])
  })

  it('(r22 #1) el mismo Pro cancelado y un prepago de un plan que sólo agrega lugares (sin concesiones): un caso con el renglón PLAN, comparado contra el tramo pagado del contrato', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10', [])]
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO' })])]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
    expect(encimado('prepago-encime:in_pro:1')).toEqual([['2027-04-10T00:00:00.000Z', '2027-05-01T00:00:00.000Z']])
  })

  it('(r24 #2) Básico anterior (publicación FEATURES con basicPlan: true) cancelado de inmediato sin devolver y un prepago que sólo agrega lugares: un caso con el renglón PLAN del Básico', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10', [])]
    compras = [
      {
        stripeSubscriptionId: 'sub_basico',
        initialInvoiceId: 'in_b',
        quote: null,
        contracts: [
          {
            id: 'hcb',
            stripeItemId: 'si_b',
            publicationId: 'pub_b',
            planTier: null,
            planId: null,
            pendingFeatureCodes: null,
            pendingEffectiveAt: null,
            publication: { definition: { kind: 'FEATURES', basicPlan: true } },
          },
        ],
      },
    ]
    periodos = [{ stripeInvoiceId: 'in_b', composition: [{ contractId: 'hcb', itemId: 'si_b', featureCodes: ['LOYALTY_PROGRAM'] }] }]
    facturas.cus_1 = [factura('in_b', [renglon('2027-04-01', '2027-05-01', { item: 'si_b' })], { suscripcion: 'sub_basico' })]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_b:1'])
    expect(caso('prepago-encime:in_b:1').observedState.renglones[0]).toMatchObject({ tipo: 'PLAN' })
  })

  it('(r21 #1) el paso normal: la tarjeta cubre hasta el 31 (period.end = día 1, 00:00) y el prepago empieza el 1: cero casos', async () => {
    contratos = [prepago('cp1', '2027-05-01', '2027-06-01')]
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO' }), renglon('2027-04-01', '2027-05-01')])]
    expect(await pasada()).toEqual({ casos: [], completo: true, inicio: AHORA })
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('(r21 #2, prueba decisiva) una factura con dos renglones encimados (Inventario y Reservas, de dos selecciones): un solo caso con los dos renglones, cada uno con su periodo e «importe del renglón, antes de descuentos», «2 renglones encimados. Revisa en Stripe cuánto se cobró de cada renglón antes de devolver» y amount null (r22 #2); revisarla otra vez no abre otro', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10', ['INVENTORY_TRACKING', 'RESERVATIONS'])]
    facturas.cus_1 = [
      factura('in_2', [
        renglon('2027-04-01', '2027-05-01', { amount: 20000 }),
        renglon('2027-04-05', '2027-05-05', { codigo: 'RESERVATIONS', amount: 15000 }),
      ]),
    ]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_2:1'])
    const c = caso('prepago-encime:in_2:1')
    expect(c.amount).toBeNull()
    expect(c.observedState.texto).toBe('2 renglones encimados. Revisa en Stripe cuánto se cobró de cada renglón antes de devolver')
    expect(c.observedState.renglones).toEqual([
      expect.objectContaining({
        periodo: ['2027-04-01T00:00:00.000Z', '2027-05-01T00:00:00.000Z'],
        importeDelRenglonAntesDeDescuentos: '200.00',
      }),
      expect.objectContaining({
        periodo: ['2027-04-05T00:00:00.000Z', '2027-05-05T00:00:00.000Z'],
        importeDelRenglonAntesDeDescuentos: '150.00',
      }),
    ])
    expect((await pasada()).casos).toEqual([])
    expect(casos).toHaveLength(1)
  })

  it('(r22 #3) caso cerrado como «Devuelto»; «Corregir fin» amplía el prepago 5 días dentro del periodo de la misma factura: la pasada abre un caso nuevo (…:2) sólo por esos 5 días y «Tramo nuevo; lo anterior está en el caso 1»; repetir la pasada no abre otro; acortarlo no abre nada', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-04-20')]
    facturas.cus_1 = [factura('in_1', [renglon('2027-04-01', '2027-05-01')])]
    await pasada()
    caso('prepago-encime:in_1:1').resolvedAt = AHORA
    contratos = [conFin(contratos[0], '2027-04-25')]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_1:2'])
    expect(encimado('prepago-encime:in_1:2')).toEqual([['2027-04-20T00:00:00.000Z', '2027-04-25T00:00:00.000Z']])
    expect(caso('prepago-encime:in_1:2').observedState.texto).toMatch(/\. Tramo nuevo; lo anterior está en el caso 1$/)
    expect((await pasada()).casos).toEqual([])
    contratos = [conFin(contratos[0], '2027-04-15')]
    expect((await pasada()).casos).toEqual([])
    expect(casos).toHaveLength(2)
  })

  it('(r23 #2) ampliar el prepago de las 02:00 a las 06:00 UTC del mismo día, dentro de la misma factura: un caso nuevo (…:2) sólo por esas 4 horas; repetir la pasada no abre otro', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-04-20T02:00:00.000Z')]
    facturas.cus_1 = [factura('in_1', [renglon('2027-04-01', '2027-05-01')])]
    await pasada()
    contratos = [conFin(contratos[0], '2027-04-20T06:00:00.000Z')]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_1:2'])
    expect(encimado('prepago-encime:in_1:2')).toEqual([['2027-04-20T02:00:00.000Z', '2027-04-20T06:00:00.000Z']])
    expect((await pasada()).casos).toEqual([])
  })

  it('(r23 #1, r24 #1, la unión no cambia) Pro cancelado de inmediato y prepago confirmado: un caso del 10-abr al 1-may; el 25-abr, CAMBIO a otro plan con crédito que termina el 1-may; con el primer caso ABIERTO y, aparte, con el primero ya DEVUELTO, la pasada no abre otro: un solo caso, que lista los dos contratos si la primera pasada llega después del cambio', async () => {
    const origen = prepago('cp1', '2027-04-10', '2027-05-01', [])
    const cambio = () => [terminado(origen, '2027-04-25'), prepago('cp2', '2027-04-25', '2027-05-01', [])]
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO' })])]
    for (const devuelto of [false, true]) {
      casos = []
      contratos = [origen]
      expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
      expect(encimado('prepago-encime:in_pro:1')).toEqual([['2027-04-10T00:00:00.000Z', '2027-05-01T00:00:00.000Z']])
      if (devuelto) caso('prepago-encime:in_pro:1').resolvedAt = AHORA
      contratos = cambio()
      expect((await pasada()).casos).toEqual([])
      expect(casos).toHaveLength(1)
    }
    // La primera pasada llega después del cambio: un solo caso, con los dos contratos.
    casos = []
    contratos = cambio()
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
    expect(caso('prepago-encime:in_pro:1').expectedState.contratos.map((c: { id: string }) => c.id)).toEqual(['cp1', 'cp2'])
    expect(encimado('prepago-encime:in_pro:1')).toEqual([['2027-04-10T00:00:00.000Z', '2027-05-01T00:00:00.000Z']])
  })

  it('(r25 #1) factura de tarjeta hasta el 15-may, cancelada sin devolver; prepago hasta el 10-may con su caso; la dueña cotiza el CAMBIO el 4 y se confirma el 5, con fin el 11: un caso k+1 sólo del 10 al 11', async () => {
    const origen = prepago('cp1', '2027-04-15', '2027-05-10', [])
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-15', '2027-05-15', { codigo: 'PLAN_PRO' })])]
    contratos = [origen]
    await pasada()
    // R15: los días del CAMBIO cuentan desde la confirmación (el 5), no desde la cotización: termina el 11.
    contratos = [terminado(origen, '2027-05-05'), prepago('cp2', '2027-05-05', '2027-05-11', [])]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:2'])
    expect(encimado('prepago-encime:in_pro:2')).toEqual([['2027-05-10T00:00:00.000Z', '2027-05-11T00:00:00.000Z']])
  })

  it('(r25 #2) prepago del 10-abr al 10-may; el 15-abr «Corregir fin» al 9-abr y «Devolver» todo (aplicadoCents 0); factura de tarjeta del 1 al 30-abr: no abre caso por del 10 al 15; con una devolución parcial, sí, por el tramo que dejó «Corregir fin»', async () => {
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-04-30', { codigo: 'PLAN_PRO' })])]
    // «Corregir fin» en o antes del inicio termina el contrato ahora (el 15) y baja todo lo aplicado.
    contratos = [terminado(prepago('cp1', '2027-04-10', '2027-05-10'), '2027-04-15')]
    avisos = [{ contratoId: 'cp1', deposito: { destino: 'PLAN', aplicadoCents: 0 } }]
    expect((await pasada()).casos).toEqual([])
    // Devolución parcial: «Corregir fin» al 20 deja aplicado lo de esos días.
    contratos = [conFin(prepago('cp1', '2027-04-10', '2027-05-10'), '2027-04-20')]
    avisos = [{ contratoId: 'cp1', deposito: { destino: 'PLAN', aplicadoCents: 16633 } }]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
    expect(encimado('prepago-encime:in_pro:1')).toEqual([['2027-04-10T00:00:00.000Z', '2027-04-20T00:00:00.000Z']])
    // Un contrato sin depósito sigue contando (cortesía de otro camino no: sólo PREPAGO).
    casos = []
    avisos = []
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:1'])
  })

  it('(r24 #1) dos prepagos con un hueco entre ellos; «Corregir fin» amplía el primero dentro del hueco: un caso (…:2) sólo por lo nuevo, aunque la unión termina igual', async () => {
    const primero = prepago('cp1', '2027-04-01', '2027-04-10', [])
    const segundo = prepago('cp2', '2027-04-20', '2027-05-01', [])
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO' })])]
    contratos = [primero, segundo]
    await pasada()
    expect(encimado('prepago-encime:in_pro:1')).toEqual([
      ['2027-04-01T00:00:00.000Z', '2027-04-10T00:00:00.000Z'],
      ['2027-04-20T00:00:00.000Z', '2027-05-01T00:00:00.000Z'],
    ])
    contratos = [conFin(primero, '2027-04-14'), segundo]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_pro:2'])
    expect(encimado('prepago-encime:in_pro:2')).toEqual([['2027-04-10T00:00:00.000Z', '2027-04-14T00:00:00.000Z']])
  })

  it('(r24 #1) factura que cobra Inventario y Reservas; caso 1 por Inventario; CAMBIO el 25 a un plan que trae Reservas: un caso 2 sólo por el renglón de Reservas desde el 25, aunque termina en el mismo instante que el caso 1', async () => {
    const origen = prepago('cp1', '2027-04-10', '2027-05-01', ['INVENTORY_TRACKING'])
    const inv = renglon('2027-04-01', '2027-05-01')
    const res = renglon('2027-04-01', '2027-05-01', { codigo: 'RESERVATIONS' })
    facturas.cus_1 = [factura('in_2', [inv, res])]
    contratos = [origen]
    await pasada()
    expect(Object.keys(caso('prepago-encime:in_2:1').observedState.tramosPorRenglon)).toEqual([inv.id])
    contratos = [terminado(origen, '2027-04-25'), prepago('cp2', '2027-04-25', '2027-05-01', ['INVENTORY_TRACKING', 'RESERVATIONS'])]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_2:2'])
    expect(caso('prepago-encime:in_2:2').observedState.tramosPorRenglon).toEqual({
      [res.id]: [['2027-04-25T00:00:00.000Z', '2027-05-01T00:00:00.000Z']],
    })
  })

  it('(Astra 3 · 6) una factura del periodo sin composición ni selección, o con un producto fuera del catálogo: el caso con «Falta evidencia»', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    compras = [
      {
        stripeSubscriptionId: 'sub_h',
        initialInvoiceId: 'in_otra',
        quote: { lines: [{ publicationId: 'pub_1', featureCodes: ['INVENTORY_TRACKING'] }] },
        contracts: [
          {
            id: 'hc1',
            stripeItemId: 'si_1',
            publicationId: 'pub_1',
            planTier: null,
            planId: null,
            pendingFeatureCodes: null,
            pendingEffectiveAt: null,
            publication: { definition: {} },
          },
        ],
      },
    ]
    facturas.cus_1 = [
      factura('in_h', [renglon('2027-04-01', '2027-05-01', { item: 'si_1', amount: 12000 })], { suscripcion: 'sub_h' }),
      factura('in_f', [renglon('2027-04-01', '2027-05-01', { codigo: 'FUERA', amount: 5000 })]),
    ]
    expect((await pasada()).casos.sort()).toEqual(['prepago-encime:in_f:1', 'prepago-encime:in_h:1'])
    expect(caso('prepago-encime:in_h:1').observedState.renglones[0]).toMatchObject({
      tipo: 'SIN_EVIDENCIA',
      falta: 'Falta evidencia: sin composición ni selección del periodo',
      importeDelRenglonAntesDeDescuentos: '120.00',
    })
    expect(caso('prepago-encime:in_f:1').observedState.renglones[0].falta).toBe(
      'Falta evidencia: un producto fuera del catálogo (prod_fuera)',
    )
  })

  it('(Astra 3) sin caso: un periodo antes de que empiece el prepago, sólo los 3 días de gracia, un prepago terminado antes del periodo, un renglón de plan cuyo periodo no toca la unión de los tramos pagados, una cortesía', async () => {
    contratos = [
      prepago('cp1', '2027-04-10', '2027-05-10'),
      terminado(prepago('cp0', '2027-01-01', '2027-02-01'), '2027-01-20'),
      { ...prepago('cc1', '2027-06-01', '2027-07-01'), tipo: 'CORTESIA' },
    ]
    facturas.cus_1 = [
      factura('in_antes', [renglon('2027-03-10', '2027-04-10')]),
      factura('in_gracia', [renglon('2027-05-10', '2027-05-13')]),
      factura('in_terminado', [renglon('2027-01-20', '2027-02-01')]),
      // r23 #1: terminado manda sobre su `endsAt` también para el renglón del plan.
      factura('in_terminado_plan', [renglon('2027-01-20', '2027-02-01', { codigo: 'PLAN_PRO' })]),
      factura('in_plan_fuera', [renglon('2027-05-10', '2027-06-01', { codigo: 'PLAN_PRO' })]),
      factura('in_cortesia', [renglon('2027-06-01', '2027-07-01')]),
      // Sin importe (un crédito o un renglón en 0) tampoco.
      factura('in_cero', [renglon('2027-04-10', '2027-05-10', { amount: 0 })]),
    ]
    expect(await pasada()).toEqual({ casos: [], completo: true, inicio: AHORA })
    expect(casos).toEqual([])
  })

  it('un producto AJENO del catálogo de cobro (no da acceso a nada) se ignora: sin caso ni «Falta evidencia»', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    mockCatalogo.mockResolvedValue({ productoAFuncion: { prod_inv: 'INVENTORY_TRACKING' }, productosAjenos: new Set(['prod_fuera']) })
    facturas.cus_1 = [factura('in_ajena', [renglon('2027-04-01', '2027-05-01', { codigo: 'FUERA' })])]
    expect(await pasada()).toEqual({ casos: [], completo: true, inicio: AHORA })
    expect(casos).toEqual([])
  })

  it('(r19 #4) un negocio con PREPAGO sin ningún perfil que leer y con una compra híbrida en la base: prepago-encime:sin-perfil:<contrato>:r<revisión> y no gana conciliadoEn; sin perfil ni rastro de Stripe: se sella sin caso', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    negocio = { stripeCustomerId: null, stripeCustomerIdsAnteriores: [] }
    expect(await pasada()).toEqual({ casos: [], completo: true, inicio: AHORA })
    expect(mockFacturas).not.toHaveBeenCalled()
    compras = [{ stripeSubscriptionId: 'sub_vieja', contracts: [] }]
    expect(await pasada()).toEqual({ casos: ['prepago-encime:sin-perfil:cp1:r1'], completo: false, inicio: AHORA })
    expect(caso('prepago-encime:sin-perfil:cp1:r1').observedState.texto).toMatch(/^Falta evidencia/)
    compras = []
    rastroVenueFeature = true
    casos = []
    expect((await pasada()).completo).toBe(false)
  })

  it('(r19 #4) lee también los perfiles anteriores y los ligados, sin repetir y en orden alfabético', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    negocio = { stripeCustomerId: 'cus_c', stripeCustomerIdsAnteriores: ['cus_a', 'cus_c'] }
    mockInventario.mockResolvedValue({ vivas: [], detalle: {}, conCambiosProgramados: [], clientes: ['cus_b', 'cus_c'] })
    facturas.cus_a = [factura('in_vieja', [renglon('2027-04-01', '2027-05-01')])]
    expect((await pasada()).casos).toEqual(['prepago-encime:in_vieja:1'])
    expect(mockFacturas.mock.calls.map(c => c[0])).toEqual(['cus_a', 'cus_b', 'cus_c'])
  })

  it('(r19 #3; Codex C r2 #3) un perfil de 12 páginas: 10 en la primera corrida (cursor `<inicio>|<cliente>/<última factura>`, completo false) y el resto en la siguiente, sin repetir ni saltar', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    negocio = { stripeCustomerId: 'cus_1', stripeCustomerIdsAnteriores: ['cus_0'] }
    facturas.cus_0 = Array.from({ length: 12 * 99 }, (_, i) => factura(`in_${i}`, [renglon('2026-01-01', '2026-02-01')]))
    facturas.cus_1 = [factura('in_ultima', [renglon('2027-04-01', '2027-05-01')])]
    expect(await pasada()).toEqual({ casos: [], completo: false, inicio: AHORA })
    expect(mockFacturas).toHaveBeenCalledTimes(PAGINAS_POR_CORRIDA)
    expect(contratos[0].conciliacionCursor).toBe(`${AHORA.toISOString()}|cus_0/in_${10 * 99 - 1}`)
    mockFacturas.mockClear()
    expect(await pasada()).toEqual({ casos: ['prepago-encime:in_ultima:1'], completo: true, inicio: AHORA })
    expect(mockFacturas.mock.calls.map(c => [c[0], c[1].starting_after])).toEqual([
      ['cus_0', `in_${10 * 99 - 1}`],
      ['cus_0', `in_${11 * 99 - 1}`],
      ['cus_1', undefined],
    ])
  })

  it('(Codex C r2 #3) la vuelta que sigue desde su cursor devuelve el INICIO del cursor; un cursor viejo sin «|» cuenta como una vuelta que empieza ahora y sigue desde su lugar', async () => {
    const INICIO = new Date(AHORA.getTime() - 2 * H)
    contratos = [{ ...prepago('cp1', '2027-04-10', '2027-05-10'), conciliacionCursor: `${INICIO.toISOString()}|cus_1/in_a` }]
    facturas.cus_1 = [factura('in_a', [renglon('2026-01-01', '2026-02-01')]), factura('in_b', [renglon('2027-04-01', '2027-05-01')])]
    expect(await pasada()).toEqual({ casos: ['prepago-encime:in_b:1'], completo: true, inicio: INICIO })
    expect(mockFacturas.mock.calls.map(c => [c[0], c[1].starting_after])).toEqual([['cus_1', 'in_a']])

    mockFacturas.mockClear()
    contratos[0].conciliacionCursor = 'cus_1/in_a'
    expect(await pasada()).toEqual({ casos: [], completo: true, inicio: AHORA })
    expect(mockFacturas.mock.calls.map(c => [c[0], c[1].starting_after])).toEqual([['cus_1', 'in_a']])
  })

  it('los renglones de una factura larga se leen todos (listLineItems si lines.has_more)', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    const primero = renglon('2026-01-01', '2026-02-01')
    facturas.cus_1 = [factura('in_larga', [primero], { hasMore: true })]
    mockRenglones.mockResolvedValueOnce({ data: [renglon('2027-04-01', '2027-05-01')], has_more: false })
    expect((await pasada()).casos).toEqual(['prepago-encime:in_larga:1'])
    expect(mockRenglones).toHaveBeenCalledWith('in_larga', { limit: 100, starting_after: primero.id })
  })

  it('lo que no pudo leer LANZA (Stripe falla, inventario incompleto): quien llama no avanza nada', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    mockFacturas.mockRejectedValueOnce(new Error('Stripe caído'))
    await expect(pasada()).rejects.toThrow('Stripe caído')
    mockInventario.mockRejectedValueOnce(Object.assign(new Error('incompleto'), { statusCode: 503 }))
    await expect(pasada()).rejects.toThrow('incompleto')
    expect(contratos[0].conciliacionCursor).toBeNull()
  })
})

describe('el turno de cada contrato', () => {
  it('(Codex C r1 #4, r3 #5) contratosPorConciliar: hasta 20 PREPAGO sin una revisión completa después de su corte (120 días tras el fin), sin tope de días, los que llevan más sin intentarse primero (nulos primero, luego id)', async () => {
    await contratosPorConciliar()
    const [partes, ...valores] = prismaMock.$queryRaw.mock.calls.find(([p]: any) => (p as string[]).join('?').includes('"ContratoLocal"'))!
    const sql = Prisma.sql(partes, ...valores)
    const texto = sql.sql.replace(/\s+/g, ' ')
    // Codex C r6: también la revisión que leyó, con la que la vuelta sella.
    expect(texto).toContain('SELECT "id", "venueId", "createdAt", "conciliadoEn", "revision"')
    expect(texto).toContain(`"tipo" = 'PREPAGO'`)
    expect(texto).toContain(`("conciliadoEn" IS NULL OR "conciliadoEn" < "endsAt" + '120 days'::interval)`)
    expect(texto).toContain('ORDER BY "conciliacionIntentadaEn" ASC NULLS FIRST, "id" ASC')
    // r3 #5: sin el tope de 150 días; lo acota el LIMIT.
    expect(texto).not.toContain('"endsAt" >')
    expect(sql.values).toEqual([LOTE_DE_CONCILIACION])
    expect(LOTE_DE_CONCILIACION).toBe(20)
  })

  it('(Codex C r1 #4, r3 #5) un PREPAGO sigue en turno, sin tope de días, mientras su última revisión completa sea anterior a su corte; con una después del corte, sale', async () => {
    const hace = (dias: number) => new Date(AHORA.getTime() - dias * DIA)
    const termino = (id: string, dias: number, conciliadoEn: Date | null) => ({
      ...prepago(id, '2026-01-01', '2026-02-01'),
      endsAt: hace(dias),
      conciliadoEn,
    })
    contratos = [
      termino('c1', 130, new Date(hace(130).getTime() + 119 * DIA)), // revisada antes del corte: sigue
      termino('c2', 130, new Date(hace(130).getTime() + 121 * DIA)), // revisada después del corte: sale
      termino('c3', 125, null), // nunca revisada completa: sigue
      termino('c4', 200, null), // r3 #5: terminó hace 200 días sin revisión después del corte: sigue (no hay tope de días)
      termino('c5', 10, hace(1)), // terminó hace poco: sigue
      termino('c6', 200, new Date(hace(200).getTime() + 121 * DIA)), // hace 200 días, revisada después del corte: sale
    ]
    expect((await contratosPorConciliar()).map(c => c.id)).toEqual(['c1', 'c3', 'c4', 'c5'])
  })

  const corrida = (cuando: Date) =>
    new ConciliarPrepagosJob({ cron: { start: jest.fn(), stop: jest.fn() }, reloj: () => cuando.getTime() }).runNow(cuando)

  it('(Astra 3 · 7, en parte) sin estreno (sólo una cortesía, ningún PREPAGO) y una factura pagada del plan clásico en Stripe: la corrida del trabajo no llama a Stripe ni escribe; el código de los avisos de Stripe no menciona la conciliación', async () => {
    // Sin estreno no hay ningún PREPAGO (una cortesía no cuenta): la corrida no lee Stripe ni escribe nada.
    contratos = [{ ...prepago('cc1', '2027-04-10', '2027-05-10'), tipo: 'CORTESIA' }]
    facturas.cus_1 = [factura('in_pro', [renglon('2027-04-01', '2027-05-01', { codigo: 'PLAN_PRO' })])]
    expect(await corrida(AHORA)).toEqual({ revisados: 0, completos: 0, fallidos: 0, casos: 0 })
    for (const m of [mockFacturas, mockRenglones, mockInventario, mockCatalogo]) expect(m).not.toHaveBeenCalled()
    expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
    expect(casos).toEqual([])
    // El procesamiento de los avisos de Stripe queda como en B: no conoce la conciliación (sólo `customer.deleted` archiva el perfil).
    const avisos = readFileSync(join(__dirname, '../../../../src/services/stripe.webhook.service.ts'), 'utf8')
    expect(avisos).not.toMatch(/conciliarPrepago|conciliarPrepagos|getCustomerInvoices/)
  })

  it('(r19 #3, job) 21 contratos y 20 fallan siempre: el 21 se revisa en la segunda corrida; un contrato de 12 páginas termina en dos corridas, sin repetir ni saltar facturas, y sólo entonces gana conciliadoEn', async () => {
    const leer = mockFacturas.getMockImplementation()!
    const leidas: string[] = []
    mockFacturas.mockImplementation(async (cliente: string, o: { limit: number; starting_after?: string }) => {
      if (cliente === 'cus_falla') throw new Error('Stripe caído')
      const r = await leer(cliente, o)
      leidas.push(...r.invoices.map((f: { id: string }) => f.id))
      return r
    })
    const id = (i: number) => `c${String(i).padStart(2, '0')}`
    for (let i = 1; i <= 21; i++)
      otros[`v${id(i)}`] = { stripeCustomerId: i <= 20 ? 'cus_falla' : 'cus_ok', stripeCustomerIdsAnteriores: [] }
    contratos = Array.from({ length: 21 }, (_, i) => ({ ...prepago(id(i + 1), '2027-04-10', '2027-05-10'), venueId: `v${id(i + 1)}` }))
    const T1 = AHORA
    const T2 = new Date(AHORA.getTime() + H)

    expect(await corrida(T1)).toMatchObject({ revisados: 20, fallidos: 20 })
    expect(contratos[20].conciliacionIntentadaEn).toBeUndefined()
    expect(contratos.slice(0, 20).every(c => c.conciliacionIntentadaEn === T1 && !c.conciliadoEn)).toBe(true)

    expect(await corrida(T2)).toMatchObject({ revisados: 20, completos: 1, fallidos: 19 })
    expect(contratos[20]).toMatchObject({ conciliacionIntentadaEn: T2, conciliadoEn: T2 })
    // El que fallaba al último (c20) queda para la siguiente: el turno es justo.
    expect(contratos[19].conciliacionIntentadaEn).toBe(T1)

    // Un contrato de 12 páginas: 10 en una corrida, el resto en la siguiente; sólo entonces gana conciliadoEn.
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    facturas.cus_1 = Array.from({ length: 12 * 99 }, (_, i) => factura(`in_${i}`, [renglon('2026-01-01', '2026-02-01')]))
    leidas.length = 0
    expect(await corrida(T1)).toMatchObject({ revisados: 1, completos: 0 })
    expect(contratos[0]).toMatchObject({ conciliacionCursor: `${T1.toISOString()}|cus_1/in_${10 * 99 - 1}` })
    expect(contratos[0].conciliadoEn).toBeUndefined()
    expect(await corrida(T2)).toMatchObject({ revisados: 1, completos: 1 })
    // Codex C r2 #3: se sella con la hora en que EMPEZÓ la vuelta, no con la del final.
    expect(contratos[0]).toMatchObject({ conciliadoEn: T1, conciliacionCursor: null })
    expect(leidas).toHaveLength(12 * 99)
    expect(new Set(leidas).size).toBe(12 * 99)
  })

  it('(r26 #2, job) prepago terminado hace casi 120 días; la última pasada antes del corte ve la factura sin pagar; se paga media hora antes del corte: la pasada siguiente, ya pasado el corte, la ve y abre el caso', async () => {
    contratos = [prepago('cp1', '2027-01-01', '2027-01-20', [])]
    const corte = new Date(D('2027-01-20').getTime() + 120 * DIA)
    // Antes del corte la factura sigue sin pagar: `status: 'paid'` no la trae.
    expect(await corrida(new Date(corte.getTime() - H))).toMatchObject({ revisados: 1, completos: 1, casos: 0 })
    // Se paga media hora antes del corte; la pasada siguiente llega media hora DESPUÉS: el día de margen todavía la incluye.
    facturas.cus_1 = [factura('in_tarde', [renglon('2027-01-01', '2027-02-01', { codigo: 'PLAN_PRO' })])]
    expect(await corrida(new Date(corte.getTime() + H / 2))).toMatchObject({ revisados: 1, casos: 1 })
    expect(abiertos()).toEqual(['prepago-encime:in_tarde:1'])
  })

  it('(Codex C r2 #3, job) una vuelta de 12 páginas que EMPIEZA antes del corte y termina después deja el PREPAGO en turno; la que empieza después del corte lo saca', async () => {
    contratos = [prepago('cp1', '2027-01-01', '2027-01-20', [])]
    facturas.cus_1 = Array.from({ length: 12 * 99 }, (_, i) => factura(`in_${i}`, [renglon('2026-01-01', '2026-02-01')]))
    const corte = new Date(D('2027-01-20').getTime() + 120 * DIA)
    const antes = new Date(corte.getTime() - H)
    expect(await corrida(antes)).toMatchObject({ revisados: 1, completos: 0 })
    expect(await corrida(new Date(corte.getTime() + H))).toMatchObject({ revisados: 1, completos: 1 })
    expect(contratos[0]).toMatchObject({ conciliadoEn: antes, conciliacionCursor: null })
    expect((await contratosPorConciliar()).map(c => c.id)).toEqual(['cp1'])

    const despues = new Date(corte.getTime() + 2 * H)
    expect(await corrida(despues)).toMatchObject({ revisados: 1, completos: 0 })
    expect(await corrida(new Date(corte.getTime() + 3 * H))).toMatchObject({ revisados: 1, completos: 1 })
    expect(contratos[0]).toMatchObject({ conciliadoEn: despues, conciliacionCursor: null })
    expect(await contratosPorConciliar()).toEqual([])
  })

  const fila = (o: Partial<{ conciliadoEn: Date | null; createdAt: Date; revision: number }> = {}) => ({
    id: 'cp1',
    venueId: V,
    createdAt: D('2027-04-01'),
    conciliadoEn: null as Date | null,
    revision: 1,
    ...o,
  })

  it('anotarIntento: completo gana conciliadoEn = el inicio de la vuelta (nunca después de ahora) y limpia el cursor; incompleto sólo el turno', async () => {
    const INICIO = new Date(AHORA.getTime() - 2 * H)
    contratos = [{ ...prepago('cp1', '2027-04-10', '2027-05-10'), conciliacionCursor: `${INICIO.toISOString()}|cus_1/in_9` }]
    await anotarIntento(fila(), AHORA, { completo: false, inicio: INICIO })
    expect(contratos[0]).toMatchObject({ conciliacionIntentadaEn: AHORA, conciliacionCursor: `${INICIO.toISOString()}|cus_1/in_9` })
    expect(contratos[0]).not.toHaveProperty('conciliadoEn')
    await anotarIntento(fila(), AHORA, { completo: true, inicio: INICIO })
    expect(contratos[0]).toMatchObject({ conciliacionIntentadaEn: AHORA, conciliadoEn: INICIO, conciliacionCursor: null })
    await anotarIntento(fila(), AHORA, { completo: true, inicio: new Date(AHORA.getTime() + H) })
    expect(contratos[0]).toMatchObject({ conciliadoEn: AHORA })
  })

  it('(Astra 3 · 6, Codex C r6) Stripe falla 3 días seguidos: prepago-encime:sin-revisar:<contrato>:r<revisión>:<desde>, y conciliadoEn no avanza mientras falla', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    const error = new Error('Stripe caído')
    // Revisado completo hace 2 días: todavía no.
    expect(await anotarIntento(fila({ conciliadoEn: new Date(AHORA.getTime() - 2 * DIA) }), AHORA, { error })).toBeNull()
    // Hace 3 días y un minuto: la revisión pendiente, con su motivo.
    const desde = new Date(AHORA.getTime() - 3 * DIA - 60_000)
    const llave = await anotarIntento(fila({ conciliadoEn: desde }), AHORA, { error })
    expect(llave).toBe(`prepago-encime:sin-revisar:cp1:r1:${desde.toISOString()}`)
    expect(caso(llave!)).toMatchObject({ category: CATEGORIA_PREPAGO_ENCIME, venueId: V, amount: null })
    expect(caso(llave!).observedState).toMatchObject({ motivo: 'Stripe caído' })
    expect(contratos[0]).not.toHaveProperty('conciliadoEn')
    // La misma racha otra vez (el día siguiente): no abre otro.
    expect(await anotarIntento(fila({ conciliadoEn: desde }), new Date(AHORA.getTime() + DIA), { error })).toBeNull()
    expect(casos).toHaveLength(1)
    // Nunca revisado: cuenta desde su alta.
    expect(await anotarIntento(fila({ createdAt: D('2027-04-01') }), AHORA, { error })).toBe(
      'prepago-encime:sin-revisar:cp1:r1:2027-04-01T00:00:00.000Z',
    )
  })

  it('(revisión C6b, Menor 2) una racha cerrada «Explicado» y, días después, otra racha de fallas: abre un caso NUEVO; cada racha, uno solo', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    const error = new Error('Stripe caído')
    const desde1 = new Date(AHORA.getTime() - 4 * DIA)
    const llave1 = await anotarIntento(fila({ conciliadoEn: desde1 }), AHORA, { error })
    expect(llave1).not.toBeNull()
    caso(llave1!).resolvedAt = AHORA // la cierran «Explicado»
    // Una revisión completa 2 días después y, desde ahí, otra racha de más de 3 días.
    const desde2 = new Date(AHORA.getTime() + 2 * DIA)
    const despues = new Date(desde2.getTime() + 4 * DIA)
    const llave2 = await anotarIntento(fila({ conciliadoEn: desde2 }), despues, { error })
    expect(llave2).not.toBeNull()
    expect(llave2).not.toBe(llave1)
    expect(caso(llave2!)).toMatchObject({ resolvedAt: null })
    // La segunda racha, repetida: sigue habiendo uno por racha.
    expect(await anotarIntento(fila({ conciliadoEn: desde2 }), new Date(despues.getTime() + DIA), { error })).toBeNull()
    expect(casos).toHaveLength(2)
  })

  it('(Codex C r6, cierra r5 #3) una racha nueva tras «Corregir fin» (conciliadoEn en blanco, desde = el alta otra vez) lleva otra revisión y abre su caso aunque el de la primera racha esté cerrado; repetida, la misma llave y un solo caso', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    const error = new Error('Stripe caído')
    // Primera racha, nunca revisado completo: desde el alta.
    const llave1 = await anotarIntento(fila(), AHORA, { error })
    expect(llave1).toBe('prepago-encime:sin-revisar:cp1:r1:2027-04-01T00:00:00.000Z')
    caso(llave1!).resolvedAt = AHORA // la cierran «Explicado»
    // Se acorta: revisión 2, conciliadoEn en blanco; la racha nueva cuenta otra vez desde el alta.
    const llave2 = await anotarIntento(fila({ revision: 2 }), new Date(AHORA.getTime() + DIA), { error })
    expect(llave2).toBe('prepago-encime:sin-revisar:cp1:r2:2027-04-01T00:00:00.000Z')
    expect(caso(llave2!)).toMatchObject({ resolvedAt: null })
    // La misma racha repetida: la misma llave, ningún caso nuevo.
    expect(await anotarIntento(fila({ revision: 2 }), new Date(AHORA.getTime() + 2 * DIA), { error })).toBeNull()
    expect(abiertos()).toEqual([llave1, llave2])
  })

  /** «Corregir fin» como B, en el mundo: acorta, sube la revisión y regresa el contrato a la conciliación. */
  const corregir = (c: Contrato, hasta: string) =>
    Object.assign(c, conFin(c, hasta), { revision: c.revision + 1, conciliadoEn: null, conciliacionCursor: null })

  it('(Codex C r7 #1) sin perfil: el caso cerrado como «Explicado» y luego una corrección: la siguiente vuelta abre OTRO caso con la revisión nueva; la misma revisión repetida no abre otro', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    negocio = { stripeCustomerId: null, stripeCustomerIdsAnteriores: [] }
    compras = [{ stripeSubscriptionId: 'sub_vieja', contracts: [] }]
    expect(await pasada()).toMatchObject({ casos: ['prepago-encime:sin-perfil:cp1:r1'], completo: false })
    expect(await pasada()).toMatchObject({ casos: [], completo: false })
    expect(casos.map(c => c.stripeEventId)).toEqual(['prepago-encime:sin-perfil:cp1:r1'])

    caso('prepago-encime:sin-perfil:cp1:r1').resolvedAt = AHORA
    corregir(contratos[0], '2027-05-01')
    expect(await pasada()).toMatchObject({ casos: ['prepago-encime:sin-perfil:cp1:r2'], completo: false })
    expect(caso('prepago-encime:sin-perfil:cp1:r2')).toMatchObject({ resolvedAt: null })
    expect(await pasada()).toMatchObject({ casos: [], completo: false })
    expect(casos.map(c => c.stripeEventId)).toEqual(['prepago-encime:sin-perfil:cp1:r1', 'prepago-encime:sin-perfil:cp1:r2'])
  })

  it('(Codex C r6, cierra r5 #2) una corrección mientras la vuelta lee Stripe: la vuelta no sella ni deja cursor; la hora del intento sí avanza y el contrato sigue en turno', async () => {
    const ayer = new Date(AHORA.getTime() - DIA)
    contratos = [{ ...prepago('cp1', '2026-06-01', '2027-06-01'), conciliadoEn: ayer }]
    const [leida] = await contratosPorConciliar()
    expect(leida).toMatchObject({ id: 'cp1', revision: 1 })
    const leer = mockFacturas.getMockImplementation()!
    mockFacturas.mockImplementationOnce(async (...a: [string, { limit: number }]) => {
      corregir(contratos[0], '2026-12-01') // el corte nuevo (1-dic + 120 días) queda antes de AHORA
      return leer(...a)
    })
    const r = await conciliarPrepago('cp1', AHORA)
    expect(r).toMatchObject({ completo: true })
    await anotarIntento(leida, AHORA, r)
    expect(contratos[0]).toMatchObject({ revision: 2, conciliadoEn: null, conciliacionCursor: null, conciliacionIntentadaEn: AHORA })
    expect((await contratosPorConciliar()).map(c => c.id)).toEqual(['cp1'])

    // La corrección antes de que la vuelta lea el contrato: tampoco sella con la revisión del turno.
    const [otra] = await contratosPorConciliar()
    corregir(contratos[0], '2026-11-01')
    const despues = new Date(AHORA.getTime() + H)
    await anotarIntento(otra, despues, await conciliarPrepago('cp1', despues))
    expect(contratos[0]).toMatchObject({ revision: 3, conciliadoEn: null, conciliacionIntentadaEn: despues })

    // Sin corrección (regresión), la vuelta completa sella como antes.
    const [quieta] = await contratosPorConciliar()
    const luego = new Date(AHORA.getTime() + 2 * H)
    await anotarIntento(quieta, luego, await conciliarPrepago('cp1', luego))
    expect(contratos[0]).toMatchObject({ revision: 3, conciliadoEn: luego, conciliacionIntentadaEn: luego })
  })

  it('(Codex C r6) una corrección a media vuelta de 12 páginas: el cursor de esa corrida no se guarda y la vuelta siguiente empieza de cero, con la revisión nueva', async () => {
    contratos = [prepago('cp1', '2027-04-10', '2027-05-10')]
    facturas.cus_1 = Array.from({ length: 12 * 99 }, (_, i) => factura(`in_${i}`, [renglon('2026-01-01', '2026-02-01')]))
    const leer = mockFacturas.getMockImplementation()!
    let paginas = 0
    mockFacturas.mockImplementation(async (...a: [string, { limit: number }]) => {
      if (++paginas === 5) corregir(contratos[0], '2027-05-01')
      return leer(...a)
    })
    const [leida] = await contratosPorConciliar()
    const r = await conciliarPrepago('cp1', AHORA)
    expect(r).toMatchObject({ completo: false })
    await anotarIntento(leida, AHORA, r)
    expect(contratos[0]).toMatchObject({ revision: 2, conciliacionCursor: null, conciliadoEn: null, conciliacionIntentadaEn: AHORA })

    // Regresión: sin otra corrección, el cursor sigue funcionando entre corridas y la vuelta se sella al completarse.
    const T2 = new Date(AHORA.getTime() + H)
    const [segunda] = await contratosPorConciliar()
    await anotarIntento(segunda, T2, await conciliarPrepago('cp1', T2))
    expect(contratos[0].conciliacionCursor).toBe(`${T2.toISOString()}|cus_1/in_${10 * 99 - 1}`)
    const T3 = new Date(AHORA.getTime() + 2 * H)
    const [tercera] = await contratosPorConciliar()
    await anotarIntento(tercera, T3, await conciliarPrepago('cp1', T3))
    expect(contratos[0]).toMatchObject({ conciliadoEn: T2, conciliacionCursor: null })
  })
})
