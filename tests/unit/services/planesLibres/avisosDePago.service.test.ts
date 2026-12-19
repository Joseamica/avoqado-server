/**
 * Planes libres C5: «Avisos de pago» del founder. La lista (`listarAvisos`), el detalle (`detalleDelAviso`), elegir la oferta de un
 * aviso sin instrucción (`elegirOferta`), ligarlo a su intento (`ligarAviso`) y las búsquedas (`buscarIntento`,
 * `buscarPedidosDeTerminal`).
 *
 * La base es una falsa con memoria (intentos, comprobantes, depósitos, casos, pedidos de terminal y compras híbridas) y transacciones de
 * una en una que se deshacen si truenan, como el candado de fila de Postgres. La cotización (C3), Stripe (C1), el estreno (C2) y el
 * firmador del almacenamiento privado se simulan; el firmador rechaza lo que no es `private/`, como el de verdad.
 * Lo que sólo la base protege (el trigger de los depósitos al ligar) se prueba en `ligarAviso.integration.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ...jest.requireActual('@/services/planesLibres/pagoManual/cotizacion'),
  cotizar: jest.fn(),
  finPagado: jest.fn(),
}))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({ stripeCobraUnPlan: jest.fn() }))
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
// Ola r5 (E, coherencia r3 #5): la línea de la tarjeta guardada sale del estado común (su obligación), no del apunte suelto.
const mockEstado = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  estadoDelPlan: (...a: unknown[]) => mockEstado(...a),
}))
const apunte = (estado: 'AL_DIA' | 'COBRANDO' | 'FALLO', seCobraEl: Date | null = new Date('2027-01-05T05:59:00.000Z')) => ({
  obligacion: { tipo: 'APUNTE', id: 'capunte00000000000000001', planId: 'PRO', estado, seCobraEl },
})
jest.mock('@/services/stripe.service', () => ({ ...jest.requireActual('@/services/stripe.service'), stripe: {} }))
jest.mock('stripe')
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registroEstrenado: jest.fn(),
}))
const mockFirmar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  PRIVATE_PREFIX: 'private',
  signPrivateFileUrl: (...a: unknown[]) => mockFirmar(...a),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getDestinatariosDelAlta: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendAvisoDePagoEmail: jest.fn() } }))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn().mockResolvedValue(undefined) }))

import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ConflictError } from '@/errors/AppError'
import { ofertaVigente } from '@/services/billing/planOffer'
import { registroEstrenado } from '@/services/depositos/depositos.service'
import { cotizar, finPagado, type Cotizacion } from '@/services/planesLibres/pagoManual/cotizacion'
import {
  buscarIntento,
  buscarPedidosDeTerminal,
  detalleDelAviso,
  elegirOferta,
  intentosDelAviso,
  ligaDelComprobante,
  ligarAviso,
  listarAvisos,
} from '@/services/planesLibres/pagoManual/avisosDePago.service'
import { stripeCobraUnPlan } from '@/services/planesLibres/sinPlanQueStripeCobre'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const VENUE = 'cvenue000000000000000000a'
const OTRO = 'cvenue000000000000000000b'
const STAFF = 'cstaff000000000000000000a'
const DIA = 86_400_000
const AHORA = new Date('2027-01-10T18:00:00.000Z')
const CONFIRMAR_CON_TARJETA =
  'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.'

const cotizacion = (o: Partial<Cotizacion> = {}): Cotizacion => ({
  motivo: 'NUEVO',
  planId: 'BASICO_2',
  planName: 'Básico',
  ofertaNumero: 7,
  fuente: 'OFERTA_VIGENTE',
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  opcion: 'MES',
  cambio: null,
  importeCents: 49900,
  cotizadaEn: '2027-01-04T18:00:00.000Z',
  ...o,
})

// ── La base falsa ──────────────────────────────────────────────────────────────────────────────────────────────────────
type Fila = Record<string, any>
let intentos: Fila[] = []
let comprobantes: Fila[] = []
let depositos: Fila[] = []
let casos: Fila[] = []
let pedidos: Fila[] = []
let compras: Fila[] = []
let secuencia = 0
const VENUES: Record<string, Fila> = {
  [VENUE]: { name: 'Sucursal de prueba', timezone: 'America/Mexico_City', organization: { name: 'Organización uno' } },
  [OTRO]: { name: 'Otra sucursal', timezone: 'America/Mexico_City', organization: { name: 'Organización dos' } },
}

const valor = (v: unknown) => (v instanceof Date ? v.getTime() : v)

function casa(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Fila[]).some(w => casa(fila, w))
    if (k === 'AND') return (v as Fila[]).every(w => casa(fila, w))
    if (k === 'NOT') return !casa(fila, v as Fila)
    if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      const f = valor(fila[k]) as any
      return Object.entries(v).every(([op, x]) => {
        if (op === 'in') return (x as unknown[]).map(valor).includes(f)
        if (op === 'notIn') return !(x as unknown[]).map(valor).includes(f)
        if (op === 'not') return f !== valor(x)
        if (op === 'gte') return f >= (valor(x) as any)
        if (op === 'gt') return f > (valor(x) as any)
        if (op === 'lt') return f < (valor(x) as any)
        if (op === 'lte') return f <= (valor(x) as any)
        if (op === 'startsWith') return typeof f === 'string' && f.startsWith(x as string)
        throw new Error(`la base falsa no conoce ${op}`)
      })
    }
    return valor(fila[k]) === valor(v)
  })
}

/** `orderBy` de Prisma como Postgres: en DESC los null van primero salvo `nulls: 'last'`. */
function ordenar(filas: Fila[], orderBy: Fila | Fila[] = []): Fila[] {
  const reglas = (Array.isArray(orderBy) ? orderBy : [orderBy]).map(o => {
    const [campo, v] = Object.entries(o)[0] as [string, string | { sort: string; nulls?: string }]
    const sort = typeof v === 'string' ? v : v.sort
    return { campo, sort, nulls: (typeof v === 'object' && v.nulls) || (sort === 'desc' ? 'first' : 'last') }
  })
  return [...filas].sort((a, b) => {
    for (const { campo, sort, nulls } of reglas) {
      const x = valor(a[campo]) as any
      const y = valor(b[campo]) as any
      if (x === y) continue
      if (x == null || y == null) return (x == null ? -1 : 1) * (nulls === 'first' ? 1 : -1)
      return (x < y ? -1 : 1) * (sort === 'desc' ? -1 : 1)
    }
    return 0
  })
}

const conIntento = (f: Fila) => {
  const suyos = ordenar(
    comprobantes.filter(c => c.intentoId === f.id),
    [{ createdAt: 'desc' }, { id: 'desc' }],
  )
  return {
    ...f,
    venue: VENUES[f.venueId],
    _count: { comprobantes: suyos.length },
    comprobantes: suyos.slice(0, 1).map(c => ({ montoCents: c.montoCents, createdAt: c.createdAt })),
  }
}
const conPedido = (p: Fila) => ({
  ...p,
  venue: VENUES[p.venueId],
  depositosQueLoPagan: depositos.filter(d => d.terminalOrderId === p.id),
})

/** Un modelo de la base falsa: lecturas con `where`, `orderBy` y `take` obligatorio, y `updateMany` con `increment`. */
function modelo(tabla: () => Fila[], vestir: (f: Fila) => Fila = f => ({ ...f })) {
  return {
    findUnique: jest.fn(async ({ where }: { where: Fila }) => {
      const f = tabla().find(i => casa(i, where))
      return f ? vestir(f) : null
    }),
    findUniqueOrThrow: jest.fn(async ({ where }: { where: Fila }) => {
      const f = tabla().find(i => casa(i, where))
      if (!f) throw new Error('no existe')
      return vestir(f)
    }),
    findFirst: jest.fn(async ({ where, orderBy }: { where: Fila; orderBy?: Fila[] }) => {
      const f = ordenar(
        tabla().filter(i => casa(i, where)),
        orderBy,
      )[0]
      return f ? vestir(f) : null
    }),
    findMany: jest.fn(async ({ where, orderBy, take }: { where: Fila; orderBy?: Fila[]; take?: number }) => {
      if (take === undefined) throw new Error('findMany sin tope')
      return ordenar(
        tabla().filter(i => casa(i, where)),
        orderBy,
      )
        .slice(0, take)
        .map(vestir)
    }),
    count: jest.fn(async ({ where }: { where: Fila }) => tabla().filter(i => casa(i, where)).length),
    updateMany: jest.fn(async ({ where, data }: { where: Fila; data: Fila }) => {
      const filas = tabla().filter(i => casa(i, where))
      for (const f of filas) {
        for (const [k, v] of Object.entries(data)) f[k] = v && typeof v === 'object' && 'increment' in v ? f[k] + v.increment : v
        f.updatedAt = new Date(f.updatedAt.getTime() + 1)
      }
      return { count: filas.length }
    }),
  }
}

function instalarBase() {
  intentos = []
  comprobantes = []
  depositos = []
  casos = []
  pedidos = []
  compras = []
  const p = prismaMock as any
  p.intentoDePago = modelo(() => intentos, conIntento)
  p.comprobanteDePago = modelo(
    () => comprobantes,
    c => ({ ...c, intento: { folio: intentos.find(i => i.id === c.intentoId)?.folio } }),
  )
  p.depositoRecibido = modelo(() => depositos)
  p.moneyAnomaly = modelo(() => casos)
  p.terminalOrder = modelo(() => pedidos, conPedido)
  p.hybridPurchase = modelo(() => compras)
  let cola: Promise<unknown> = Promise.resolve()
  p.$transaction = jest.fn((cb: (tx: unknown) => Promise<unknown>) => {
    const corrida = cola.then(async () => {
      const foto = [intentos, depositos].map(t => t.map(f => ({ ...f })))
      try {
        return await cb(prismaMock)
      } catch (e) {
        ;[intentos, depositos] = foto
        throw e
      }
    })
    cola = corrida.catch(() => undefined)
    return corrida
  })
}

const id = (prefijo: string) => `c${prefijo}${String(++secuencia).padStart(24 - prefijo.length, '0')}`
const sembrar = (o: Fila = {}) => {
  const creado = o.createdAt ?? new Date(AHORA.getTime() - DIA)
  const f = {
    id: id('intento'),
    venueId: VENUE,
    folio: `AVQ-S${String(++secuencia).padStart(5, '0')}`,
    motivo: 'NUEVO',
    estado: 'INSTRUIDO',
    cotizacion: cotizacion(),
    importeCents: 49900,
    origenContratoId: null,
    keepStaffVenueIds: [],
    ligadoAId: null,
    revision: 1,
    creadoPorId: STAFF,
    contratoId: null,
    cerradoPorId: null,
    cerradoEn: null,
    createdAt: creado,
    updatedAt: o.updatedAt ?? creado,
    ...o,
  }
  intentos.push(f)
  return f
}
const sinInstruccion = (o: Fila = {}) =>
  sembrar({ motivo: 'SIN_INSTRUCCION', estado: 'AVISADO', cotizacion: null, importeCents: null, ...o })
const comprobante = (intentoId: string, o: Fila = {}) => {
  const c = {
    id: id('comp'),
    venueId: VENUE,
    intentoId,
    clientKey: `clave-${secuencia}`,
    archivoPath: `private/test/planes-libres/${VENUE}/clave-${secuencia}.pdf`,
    mimeType: 'application/pdf',
    montoCents: 49900,
    banco: 'Banco de la dueña',
    cuentaOrigen: '1234',
    fechaOperacion: new Date('2027-01-08T00:00:00.000Z'),
    creadoPorId: STAFF,
    createdAt: new Date(AHORA.getTime() - DIA + ++secuencia),
    ...o,
  }
  comprobantes.push(c)
  return c
}
const deposito = (o: Fila = {}) => {
  const d = {
    id: id('dep'),
    bancoEmisor: '40012',
    fechaOperacion: new Date('2027-01-08T00:00:00.000Z'),
    clave: `CLAVE${++secuencia}`,
    montoCents: 49900,
    revision: 1,
    aplicadoCents: 0,
    devueltoCents: 0,
    explicadoCents: 0,
    destino: 'SIN_APLICAR',
    venueId: VENUE,
    registradoEnIntentoId: null,
    registradoEnPedidoId: null,
    intentoId: null,
    terminalOrderId: null,
    aplicadoEn: null,
    createdAt: new Date('2027-01-03T18:00:00.000Z'),
    updatedAt: new Date('2027-01-03T18:00:00.000Z'),
    ...o,
  }
  depositos.push(d)
  return d
}
const pedido = (o: Fila = {}) => {
  const p = {
    id: id('pedido'),
    orderNumber: `T-${++secuencia}`,
    venueId: VENUE,
    paymentMethod: 'SPEI',
    paymentStatus: 'PAID',
    totalCents: 348000,
    speiProofUrl: 'https://storage.example.com/venues/v/tpv-orders/o/proof.pdf',
    speiApprovedAt: new Date(AHORA.getTime() - 30 * DIA),
    createdAt: new Date(AHORA.getTime() - 31 * DIA),
    ...o,
  }
  pedidos.push(p)
  return p
}

beforeEach(() => {
  mockEstado.mockReset().mockResolvedValue({ obligacion: null })
  jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
  instalarBase()
  jest.mocked(registroEstrenado).mockResolvedValue({ estrenadoEn: new Date('2027-01-01T00:00:00Z') })
  jest.mocked(ofertaVigente).mockResolvedValue({ number: 8, versionId: 'cver', definition: definicionV2DePrueba(), respaldo: false })
  jest.mocked(cotizar).mockResolvedValue(cotizacion({ importeCents: 54900, ofertaNumero: 8 }))
  jest.mocked(finPagado).mockResolvedValue(new Date('2027-01-04T18:00:00.000Z'))
  jest.mocked(stripeCobraUnPlan).mockResolvedValue(false)
  mockFirmar.mockImplementation(async (ruta: string, minutos: number) => {
    if (!ruta.startsWith('private/')) throw new Error('el firmador sólo firma rutas privadas')
    return `https://firmada.example.com/${ruta}?min=${minutos}`
  })
  prismaMock.venue.findUnique.mockImplementation((async ({ where }: any) => VENUES[where.id] ?? null) as any)
})

afterEach(() => {
  jest.useRealTimers()
})

// ── La lista ───────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('listarAvisos', () => {
  it('tope de 50 aunque pidan 500, con el total y el cursor: 60 avisos salen en 50 + 10, del más reciente al más viejo, sin repetir', async () => {
    for (let n = 0; n < 60; n++) sembrar({ estado: 'AVISADO', updatedAt: new Date(AHORA.getTime() - (n + 1) * 60_000) })
    for (let n = 0; n < 3; n++) sembrar({ estado: 'INSTRUIDO' })

    const primera = await listarAvisos({ limite: 500 })
    expect(primera.items).toHaveLength(50)
    expect(primera.total).toBe(60)
    expect(primera.siguiente).toEqual(expect.any(String))
    expect(primera.items[0].updatedAt.getTime()).toBe(AHORA.getTime() - 60_000)

    const segunda = await listarAvisos({ cursor: primera.siguiente! })
    expect(segunda.items).toHaveLength(10)
    expect(segunda.total).toBe(60)
    expect(segunda.siguiente).toBeNull()
    expect(new Set([...primera.items, ...segunda.items].map(i => i.id)).size).toBe(60)
  })

  it('con dos del mismo instante el cursor desempata por id y no pierde ninguno', async () => {
    const mismo = new Date(AHORA.getTime() - 60_000)
    for (let n = 0; n < 3; n++) sembrar({ estado: 'AVISADO', updatedAt: mismo })
    const a = await listarAvisos({ limite: 2 })
    const b = await listarAvisos({ limite: 2, cursor: a.siguiente! })
    expect([...a.items, ...b.items].map(i => i.id)).toEqual(
      intentos
        .map(i => i.id)
        .sort()
        .reverse(),
    )
  })

  it('por default los AVISADO; con estado, ese; cada uno con su negocio, su plan, su importe y su último comprobante', async () => {
    const avisado = sembrar({ estado: 'AVISADO' })
    comprobante(avisado.id, { montoCents: 40000 })
    const ultimo = comprobante(avisado.id, { montoCents: 9900 })
    sembrar({ estado: 'CONFIRMADO', venueId: OTRO })

    const { items, total } = await listarAvisos()
    expect(total).toBe(1)
    expect(items[0]).toMatchObject({
      id: avisado.id,
      folio: avisado.folio,
      venueId: VENUE,
      venueName: 'Sucursal de prueba',
      motivo: 'NUEVO',
      estado: 'AVISADO',
      planName: 'Básico',
      importeCents: 49900,
      revision: 1,
      comprobantes: 2,
      ultimoComprobante: { montoCents: 9900, createdAt: ultimo.createdAt },
    })
    expect((await listarAvisos({ estado: 'CONFIRMADO' })).items.map(i => i.venueName)).toEqual(['Otra sucursal'])
  })

  it('los comprobantes de la lista cuentan los de sus avisos ligados, como el detalle', async () => {
    const destino = sembrar({ estado: 'AVISADO' })
    const ligado = sinInstruccion({ estado: 'LIGADO', ligadoAId: destino.id })
    comprobante(ligado.id, { montoCents: 10000 })
    const propio = comprobante(destino.id, { montoCents: 20000 })
    const ultimo = comprobante(ligado.id, { montoCents: 30000 })

    const item = (await listarAvisos()).items.find(i => i.id === destino.id)!
    expect(item).toMatchObject({ comprobantes: 3, ultimoComprobante: { montoCents: 30000, createdAt: ultimo.createdAt } })
    expect(ultimo.createdAt.getTime()).toBeGreaterThan(propio.createdAt.getTime())
    expect((await detalleDelAviso(destino.id)).totalDeComprobantes).toBe(3)
  })

  it('un cursor que no es nuestro o un estado que no existe: 400', async () => {
    await expect(listarAvisos({ cursor: 'no-es-un-cursor' })).rejects.toMatchObject({ statusCode: 400, code: 'CURSOR_INVALIDO' })
    await expect(listarAvisos({ estado: 'PAGADO' })).rejects.toMatchObject({ statusCode: 400, code: 'ESTADO_INVALIDO' })
  })
})

// ── El detalle ─────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('detalleDelAviso', () => {
  it('la cotización que vio contra la de hoy, el importe, «pagado hasta» y las confirmaciones recientes del negocio', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    const vieja = sembrar({ estado: 'CONFIRMADO', cerradoEn: new Date(AHORA.getTime() - 90 * DIA) })
    const reciente = sembrar({ estado: 'CONFIRMADO', cerradoEn: new Date(AHORA.getTime() - 5 * DIA) })
    sembrar({ estado: 'CONFIRMADO', venueId: OTRO, cerradoEn: new Date(AHORA.getTime() - DIA) })

    const d = await detalleDelAviso(aviso.id)

    expect(cotizar).toHaveBeenCalledWith(expect.anything(), VENUE, { motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' }, AHORA)
    expect(d.comparacion).toEqual({
      vioCents: 49900,
      hoyCents: 54900,
      estadoDelPlan: 'EN_VENTA',
      motivo: null,
      texto: 'precio que vio: $499.00 · hoy: $549.00',
    })
    expect(d.importeARecibirCents).toBe(49900)
    expect(d.cambio).toBeNull()
    expect(d.pagadoHasta).toBe('4-ene')
    expect(d.confirmacionesRecientes.map(c => c.id)).toEqual([reciente.id, vieja.id])
    expect(d.confirmacionesRecientes[0]).toMatchObject({ folio: reciente.folio, planName: 'Básico', importeCents: 49900 })
    expect(d.intento).toMatchObject({ id: aviso.id, folio: aviso.folio, venueName: 'Sucursal de prueba', revision: 1 })
  })

  it('plan retirado: el precio de lista de hoy, la nota y el porqué de que no se cotice', async () => {
    const definicion = definicionV2DePrueba()
    const basico = definicion.planes.find(p => p.id === 'BASICO_2')!
    basico.estado = 'RETIRADO'
    basico.monthly = { ...basico.monthly!, grossCents: 54900 }
    jest.mocked(ofertaVigente).mockResolvedValue({ number: 8, versionId: 'cver', definition: definicion, respaldo: false })
    jest.mocked(cotizar).mockRejectedValue(new ConflictError('Este plan no está disponible por ahora. Escríbenos', 'PLAN_FUERA_DE_VENTA'))
    const aviso = sembrar({ estado: 'AVISADO' })

    expect((await detalleDelAviso(aviso.id)).comparacion).toEqual({
      vioCents: 49900,
      hoyCents: 54900,
      estadoDelPlan: 'RETIRADO',
      motivo: 'Este plan no está disponible por ahora. Escríbenos',
      texto: 'precio que vio: $499.00 · hoy: $549.00 · plan retirado',
    })
  })

  it('un CAMBIO enseña su desglose: días, destino prorrateado, crédito y la diferencia que sugiere', async () => {
    const aviso = sembrar({
      estado: 'AVISADO',
      motivo: 'CAMBIO',
      importeCents: 20000,
      cotizacion: cotizacion({
        motivo: 'CAMBIO',
        planId: 'PRO',
        planName: 'Pro',
        opcion: null,
        importeCents: 20000,
        cambio: {
          origenContratoId: 'ccontrato0000000000000001',
          origenRevision: 2,
          dias: 20,
          referencia: 'MES',
          destinoCents: 36600,
          origenPagadoCents: 24900,
          diasDelOrigen: 30,
          creditoCents: 16600,
        },
      }),
    })
    jest
      .mocked(cotizar)
      .mockResolvedValue(cotizacion({ motivo: 'CAMBIO', planId: 'PRO', planName: 'Pro', opcion: null, importeCents: 18000 }))

    const d = await detalleDelAviso(aviso.id)

    expect(cotizar).toHaveBeenCalledWith(expect.anything(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    expect(d.importeARecibirCents).toBe(20000)
    expect(d.cambio).toEqual({
      dias: 20,
      destinoCents: 36600,
      creditoCents: 16600,
      diferenciaCents: 20000,
      texto: 'Quedan 20 días · Pro por esos días: $366.00 · crédito: $166.00 · diferencia: $200.00',
    })
    expect(d.comparacion?.texto).toBe('precio que vio: $200.00 · hoy: $180.00')
  })

  it('un aviso sin instrucción no trae comparación ni importe, y trae los intentos de 120 días para ligarlo', async () => {
    const aviso = sinInstruccion()
    const reciente = sembrar({ estado: 'INSTRUIDO', createdAt: new Date(AHORA.getTime() - 100 * DIA) })
    sembrar({ estado: 'INSTRUIDO', createdAt: new Date(AHORA.getTime() - 130 * DIA) })
    sembrar({ estado: 'CONFIRMADO', createdAt: new Date(AHORA.getTime() - 3 * DIA) })
    sembrar({ estado: 'AVISADO', venueId: OTRO })

    const d = await detalleDelAviso(aviso.id)

    expect(d.comparacion).toBeNull()
    expect(d.importeARecibirCents).toBeNull()
    expect(cotizar).not.toHaveBeenCalled()
    expect(d.paraLigar).toEqual({ total: 1, items: [expect.objectContaining({ id: reciente.id, folio: reciente.folio })] })
    expect((await detalleDelAviso(reciente.id)).paraLigar).toBeNull()
  })

  it('E9 · con tarjeta guardada para cuando termine el plan: «Tiene tarjeta guardada: se cobrará el 4-ene» (la fecha del cobro, al mostrarla)', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    mockEstado.mockResolvedValue({ obligacion: null })
    expect((await detalleDelAviso(aviso.id)).tarjetaGuardada).toBeNull()

    // Minor #4: la fecha en que E12 cobra (`loQueVence(...).fin` del estado común), no el fin de la cobertura de hoy.
    mockEstado.mockResolvedValue(apunte('AL_DIA'))
    expect((await detalleDelAviso(aviso.id)).tarjetaGuardada).toBe('Tiene tarjeta guardada: se cobrará el 4-ene')
    // Sólo se muestra: se lee degradando.
    expect(mockEstado).toHaveBeenCalledWith(VENUE, AHORA, expect.anything(), { degradar: true })
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
    mockEstado.mockReset()
  })

  it('🔴 (ola r5, coherencia r3 #5, regresión) un apunte que el estado común ya no tiene como obligación no se anuncia', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    // La cobertura la termina otro plan pagado (el apunte queda reemplazado), o lo que se cobra es una suscripción: sin línea.
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue({ id: 'capunte00000000000000001', estado: 'PENDIENTE' } as never)
    for (const estado of [
      { obligacion: null },
      { obligacion: { tipo: 'SUSCRIPCION', estado: 'AL_DIA', seCobraEl: AHORA } },
      apunte('FALLO'),
    ]) {
      mockEstado.mockResolvedValue(estado)
      expect((await detalleDelAviso(aviso.id)).tarjetaGuardada).toBeNull()
    }
    prismaMock.cobroAlVencer.findFirst.mockReset()
    mockEstado.mockReset()
  })

  it('(Codex b1e r1 #5) con el interruptor apagado el detalle no trae `tarjetaGuardada` ni lee la tarjeta, como develop', async () => {
    mockListos = false
    try {
      const aviso = sembrar({ estado: 'AVISADO' })
      mockEstado.mockResolvedValue(apunte('AL_DIA'))
      const d = await detalleDelAviso(aviso.id)
      expect(d).not.toHaveProperty('tarjetaGuardada')
      expect(mockEstado).not.toHaveBeenCalled()
    } finally {
      mockListos = true
      mockEstado.mockReset()
    }
  })

  it('E9 (menor #9) · con la tarjeta cobrándose: «Tiene tarjeta guardada: se está cobrando»', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    mockEstado.mockResolvedValue(apunte('COBRANDO'))
    expect((await detalleDelAviso(aviso.id)).tarjetaGuardada).toBe('Tiene tarjeta guardada: se está cobrando')
    mockEstado.mockReset()
  })

  it('pagaConTarjeta: con tarjeta viva el texto de confirmar; sin tarjeta, nada; si Stripe no responde, null con «No pudimos revisar Stripe»', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })

    jest.mocked(stripeCobraUnPlan).mockResolvedValue(true)
    expect(await detalleDelAviso(aviso.id)).toMatchObject({ pagaConTarjeta: true, textoDeTarjeta: CONFIRMAR_CON_TARJETA })

    jest.mocked(stripeCobraUnPlan).mockResolvedValue(false)
    expect(await detalleDelAviso(aviso.id)).toMatchObject({ pagaConTarjeta: false, textoDeTarjeta: null })

    jest.mocked(stripeCobraUnPlan).mockRejectedValue(new Error('Stripe se cayó'))
    expect(await detalleDelAviso(aviso.id)).toMatchObject({ pagaConTarjeta: null, textoDeTarjeta: 'No pudimos revisar Stripe' })
    expect(stripeCobraUnPlan).toHaveBeenCalledWith(VENUE)
  })

  it('compraEnCurso: una compra híbrida sin desenlace del negocio lo dice; una ya resuelta o de otro negocio, no', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    compras.push({ id: 'chibrida000000000000000001', venueId: VENUE, status: 'COMPLETED', createdAt: AHORA })
    compras.push({ id: 'chibrida000000000000000002', venueId: OTRO, status: 'PAYMENT_PENDING', createdAt: AHORA })
    expect((await detalleDelAviso(aviso.id)).compraEnCurso).toBeNull()

    compras.push({ id: 'chibrida000000000000000003', venueId: VENUE, status: 'PAYMENT_PENDING', createdAt: AHORA })
    expect((await detalleDelAviso(aviso.id)).compraEnCurso).toEqual({
      purchaseId: 'chibrida000000000000000003',
      texto: 'Espera el resultado del cobro con tarjeta',
    })
  })

  it('los comprobantes del intento y de sus avisos ligados, cada uno con su id, su intento de origen y una liga firmada de 15 min', async () => {
    const destino = sembrar({ estado: 'AVISADO' })
    const ligado = sinInstruccion({ estado: 'LIGADO', ligadoAId: destino.id })
    const propio = comprobante(destino.id)
    const delLigado = comprobante(ligado.id, { montoCents: 10000 })
    comprobante(sembrar({ estado: 'AVISADO' }).id)

    const d = await detalleDelAviso(destino.id)

    expect(d.comprobantes).toEqual([
      expect.objectContaining({ id: propio.id, intentoId: destino.id, folio: destino.folio, montoCents: 49900 }),
      expect.objectContaining({ id: delLigado.id, intentoId: ligado.id, folio: ligado.folio, montoCents: 10000 }),
    ])
    expect(d.totalDeComprobantes).toBe(2)
    expect(d.comprobantes[0].url).toBe(`https://firmada.example.com/${propio.archivoPath}?min=15`)
    expect(mockFirmar).toHaveBeenCalledWith(delLigado.archivoPath, 15)
  })

  it('los abonos registrados en el aviso: llave, importe, destino, aplicado, pendiente y devuelto; el sin aplicar dice su fecha y su caso', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    const sinAplicar = deposito({ registradoEnIntentoId: aviso.id })
    const devuelto = deposito({
      registradoEnIntentoId: aviso.id,
      destino: 'DEVOLUCION',
      montoCents: 30000,
      devueltoCents: 10000,
      aplicadoEn: AHORA,
      createdAt: new Date('2027-01-05T18:00:00.000Z'),
    })
    deposito({ registradoEnIntentoId: null })
    casos.push({
      id: 'ccaso00000000000000000001',
      category: 'SPEI_SIN_APLICAR',
      stripeEventId: `spei-sin-aplicar:${sinAplicar.id}`,
      venueId: VENUE,
      resolvedAt: null,
      dueAt: new Date('2027-01-07T18:00:00.000Z'),
      detectedAt: new Date('2027-01-04T18:00:00.000Z'),
    })

    const d = await detalleDelAviso(aviso.id)

    expect(d.totalDeAbonos).toBe(2)
    expect(d.abonos).toEqual([
      {
        id: sinAplicar.id,
        llave: { bancoEmisor: '40012', fechaOperacion: '2027-01-08', clave: sinAplicar.clave },
        montoCents: 49900,
        destino: 'SIN_APLICAR',
        aplicadoCents: 0,
        pendienteCents: 49900,
        devueltoCents: 0,
        registradoEnIntentoId: aviso.id,
        texto: 'Registrado el 3-ene, sin aplicar',
        caso: { id: 'ccaso00000000000000000001', abierto: true, dueAt: new Date('2027-01-07T18:00:00.000Z') },
      },
      expect.objectContaining({
        id: devuelto.id,
        destino: 'DEVOLUCION',
        pendienteCents: 20000,
        devueltoCents: 10000,
        texto: null,
        caso: null,
      }),
    ])
  })

  it('los pedidos de terminal SPEI pagados del negocio en 12 meses, con su depósito y su comprobante público tal cual', async () => {
    const aviso = sembrar({ estado: 'AVISADO' })
    const reciente = pedido()
    const conRutaPrivada = pedido({ speiProofUrl: 'private/test/pedidos/proof.pdf', createdAt: new Date(AHORA.getTime() - 60 * DIA) })
    pedido({ createdAt: new Date(AHORA.getTime() - 400 * DIA) })
    pedido({ paymentMethod: 'CARD_STRIPE' })
    pedido({ paymentStatus: 'AWAITING_PROOF' })
    pedido({ venueId: OTRO })
    const pago = deposito({ destino: 'PEDIDO_TERMINAL', terminalOrderId: reciente.id, aplicadoCents: 348000, montoCents: 348000 })

    const d = await detalleDelAviso(aviso.id)

    expect(d.pedidosDeTerminal.total).toBe(2)
    expect(d.pedidosDeTerminal.items.map(p => p.id)).toEqual([reciente.id, conRutaPrivada.id])
    expect(d.pedidosDeTerminal.items[0]).toMatchObject({
      orderNumber: reciente.orderNumber,
      totalCents: 348000,
      paymentStatus: 'PAID',
      createdAt: reciente.createdAt,
      pagadoEn: reciente.speiApprovedAt,
      comprobante: 'https://storage.example.com/venues/v/tpv-orders/o/proof.pdf',
      depositos: [{ id: pago.id, bancoEmisor: '40012', fechaOperacion: '2027-01-08', clave: pago.clave, montoCents: 348000 }],
    })
    expect(d.pedidosDeTerminal.items[1].comprobante).toBe('https://firmada.example.com/private/test/pedidos/proof.pdf?min=15')
    expect(mockFirmar).not.toHaveBeenCalledWith(expect.stringMatching(/^https:/), expect.anything())
  })

  it('un intento que no existe: 404; sin estreno: 409 REGISTRO_SIN_ESTRENO', async () => {
    await expect(detalleDelAviso('cintento00000000000000zzz')).rejects.toMatchObject({ statusCode: 404 })
    jest.mocked(registroEstrenado).mockResolvedValue(null)
    const aviso = sembrar({ estado: 'AVISADO' })
    for (const llamada of [
      () => detalleDelAviso(aviso.id),
      () => listarAvisos(),
      () => elegirOferta(aviso.id, STAFF, { revision: 1, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }),
      () => ligarAviso(aviso.id, aviso.id, STAFF, { aviso: 1, intento: 1 }),
      () => buscarIntento(VENUE, aviso.folio),
      () => buscarPedidosDeTerminal({ montoCents: 100, fecha: '2027-01-01' }),
    ])
      await expect(llamada()).rejects.toMatchObject({
        statusCode: 409,
        code: 'REGISTRO_SIN_ESTRENO',
        message: 'Esto se abre al publicar la primera oferta v2',
      })
  })
})

describe('ligaDelComprobante', () => {
  it('una URL pública sale tal cual (el firmador nunca la recibe); una ruta private/ se firma por 15 min; sin comprobante, null', async () => {
    expect(await ligaDelComprobante('https://storage.example.com/venues/a/proof.png')).toBe(
      'https://storage.example.com/venues/a/proof.png',
    )
    expect(mockFirmar).not.toHaveBeenCalled()
    expect(await ligaDelComprobante('private/test/x.pdf')).toBe('https://firmada.example.com/private/test/x.pdf?min=15')
    expect(await ligaDelComprobante(null)).toBeNull()
  })
})

// ── Elegir la oferta de un aviso sin instrucción ───────────────────────────────────────────────────────────────────────
describe('elegirOferta', () => {
  it('congela la cotización de C3 con su importe y sube la revisión; se puede volver a elegir mientras siga AVISADO', async () => {
    const aviso = sinInstruccion()
    const primera = cotizacion({ planId: 'PRO', planName: 'Pro', importeCents: 115884 })
    jest.mocked(cotizar).mockResolvedValueOnce(primera)

    const r = await elegirOferta(aviso.id, STAFF, { revision: 1, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' })

    expect(cotizar).toHaveBeenCalledWith(expect.anything(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }, AHORA)
    expect(r).toMatchObject({
      id: aviso.id,
      motivo: 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      cotizacion: primera,
      importeCents: 115884,
      revision: 2,
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_AVISO_OFERTA_ELEGIDA',
        entity: 'IntentoDePago',
        entityId: aviso.id,
        venueId: VENUE,
        staffId: STAFF,
        data: expect.objectContaining({ planId: 'PRO', motivo: 'NUEVO', opcion: 'MES', importeCents: 115884 }),
      }),
    )

    const segunda = cotizacion({ motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'ANIO', importeCents: 499000 })
    jest.mocked(cotizar).mockResolvedValueOnce(segunda)
    const otra = await elegirOferta(aviso.id, STAFF, { revision: 2, motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'ANIO' })
    expect(otra).toMatchObject({ cotizacion: segunda, importeCents: 499000, revision: 3 })
  })

  it('un intento con instrucción, un sin instrucción ya resuelto o ligado, o una revisión vieja: 409 sin escribir', async () => {
    const conInstruccion = sembrar({ estado: 'AVISADO' })
    const confirmado = sinInstruccion({ estado: 'CONFIRMADO' })
    const aviso = sinInstruccion({ revision: 3 })
    const pedir = (i: string, revision = 1) => elegirOferta(i, STAFF, { revision, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' })

    await expect(pedir(conInstruccion.id)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_NO_ELEGIBLE' })
    await expect(pedir(confirmado.id)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_NO_ELEGIBLE' })
    await expect(pedir(aviso.id, 2)).rejects.toMatchObject({
      statusCode: 409,
      code: 'AVISO_CAMBIO',
      message: 'Llegó un comprobante nuevo: revísalo',
    })
    expect(intentos.find(i => i.id === aviso.id)).toMatchObject({ cotizacion: null, importeCents: null, revision: 3 })
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })

  it('🔴 ola r12 (E): con el interruptor apagado, un plan NUEVO se niega con un texto para el operador (sin «Escríbenos»)', async () => {
    mockListos = false
    try {
      const aviso = sinInstruccion()
      await expect(elegirOferta(aviso.id, STAFF, { revision: 1, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLANES_LIBRES_APAGADO',
        message: 'Los planes nuevos todavía no están prendidos: este aviso sólo puede renovar un plan nuevo que el negocio ya tenga.',
      })
      expect(cotizar).not.toHaveBeenCalled()
      expect(intentos[0]).toMatchObject({ revision: 1, cotizacion: null })
    } finally {
      mockListos = true
    }
  })

  it('si C3 no puede cotizar (plan fuera de venta), su error pasa tal cual y nada cambia', async () => {
    const aviso = sinInstruccion()
    jest.mocked(cotizar).mockRejectedValue(new ConflictError('Este plan no está disponible por ahora. Escríbenos', 'PLAN_FUERA_DE_VENTA'))
    await expect(elegirOferta(aviso.id, STAFF, { revision: 1, motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' })).rejects.toMatchObject({
      code: 'PLAN_FUERA_DE_VENTA',
    })
    expect(intentos[0]).toMatchObject({ revision: 1, cotizacion: null })
  })
})

// ── Ligar un aviso a su intento ────────────────────────────────────────────────────────────────────────────────────────
describe('ligarAviso', () => {
  it('por folio, aunque el intento sea de hace más de 120 días: el aviso queda LIGADO, el destino AVISADO y los dos suben su revisión', async () => {
    const viejo = sembrar({ estado: 'INSTRUIDO', createdAt: new Date(AHORA.getTime() - 200 * DIA) })
    const aviso = sinInstruccion()
    const delAviso = comprobante(aviso.id)

    const encontrado = await buscarIntento(VENUE, `  ${viejo.folio.toLowerCase()} `)
    expect(encontrado).toMatchObject({ id: viejo.id, folio: viejo.folio, estado: 'INSTRUIDO', revision: 1, planName: 'Básico' })

    const r = await ligarAviso(aviso.id, encontrado.id, STAFF, { aviso: 1, intento: 1 })

    expect(r).toMatchObject({ id: viejo.id, estado: 'AVISADO', revision: 2 })
    expect(intentos.find(i => i.id === aviso.id)).toMatchObject({
      estado: 'LIGADO',
      ligadoAId: viejo.id,
      revision: 2,
      cerradoPorId: STAFF,
      cerradoEn: AHORA,
    })
    // Los comprobantes no se mueven: el destino los lee por `ligadoAId`.
    expect(comprobantes.find(c => c.id === delAviso.id)?.intentoId).toBe(aviso.id)
    expect((await detalleDelAviso(viejo.id)).comprobantes.map(c => c.id)).toEqual([delAviso.id])
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_AVISO_LIGADO',
        entity: 'IntentoDePago',
        entityId: aviso.id,
        venueId: VENUE,
        staffId: STAFF,
        data: expect.objectContaining({ ligadoAId: viejo.id, folio: aviso.folio, folioDestino: viejo.folio }),
      }),
    )
  })

  it('una revisión vieja del aviso o del destino: 409 y nada cambia', async () => {
    const destino = sembrar({ estado: 'AVISADO', revision: 4 })
    const aviso = sinInstruccion({ revision: 2 })

    await expect(ligarAviso(aviso.id, destino.id, STAFF, { aviso: 1, intento: 4 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'AVISO_CAMBIO',
    })
    await expect(ligarAviso(aviso.id, destino.id, STAFF, { aviso: 2, intento: 3 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'AVISO_CAMBIO',
    })
    expect(intentos.find(i => i.id === aviso.id)).toMatchObject({ estado: 'AVISADO', ligadoAId: null, revision: 2 })
    expect(intentos.find(i => i.id === destino.id)).toMatchObject({ estado: 'AVISADO', revision: 4 })
  })

  it('(r13 #4) A→B y luego B→C deja A y B ligados a C; el detalle de C enseña los comprobantes de los tres', async () => {
    const c = sembrar({ estado: 'INSTRUIDO' })
    const b = sinInstruccion()
    const a = sinInstruccion()
    const [deA, deB, deC] = [comprobante(a.id), comprobante(b.id), comprobante(c.id)]
    const [abonoA, abonoB] = [deposito({ registradoEnIntentoId: a.id }), deposito({ registradoEnIntentoId: b.id })]

    await ligarAviso(a.id, b.id, STAFF, { aviso: 1, intento: 1 })
    await ligarAviso(b.id, c.id, STAFF, { aviso: 2, intento: 1 })

    // Los abonos no se mueven: C los lee por su conjunto (él y lo LIGADO a él).
    expect(depositos.map(d => [d.registradoEnIntentoId, d.revision])).toEqual([
      [a.id, 1],
      [b.id, 1],
    ])
    expect(await intentosDelAviso(prismaMock as never, c.id)).toEqual([c.id, b.id, a.id])
    expect((await detalleDelAviso(c.id)).abonos.map(x => [x.id, x.registradoEnIntentoId])).toEqual([
      [abonoA.id, a.id],
      [abonoB.id, b.id],
    ])

    expect(intentos.find(i => i.id === a.id)).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id, revision: 3 })
    expect(intentos.find(i => i.id === b.id)).toMatchObject({ estado: 'LIGADO', ligadoAId: c.id, revision: 3 })
    expect(intentos.find(i => i.id === c.id)).toMatchObject({ estado: 'AVISADO', revision: 2 })
    expect(intentos.filter(i => i.estado === 'LIGADO').every(i => intentos.find(d => d.id === i.ligadoAId)?.estado !== 'LIGADO')).toBe(true)
    expect((await detalleDelAviso(c.id)).comprobantes.map(x => x.id).sort()).toEqual([deA.id, deB.id, deC.id].sort())
  })

  it('A→B y B→C a la vez: chocan en la revisión de B y uno da 409', async () => {
    const c = sembrar({ estado: 'INSTRUIDO' })
    const b = sinInstruccion()
    const a = sinInstruccion()

    const r = await Promise.allSettled([
      ligarAviso(a.id, b.id, STAFF, { aviso: 1, intento: 1 }),
      ligarAviso(b.id, c.id, STAFF, { aviso: 1, intento: 1 }),
    ])

    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409 })
    expect(intentos.filter(i => i.estado === 'LIGADO').every(i => intentos.find(d => d.id === i.ligadoAId)?.estado !== 'LIGADO')).toBe(true)
  })

  it('un aviso con un abono sin aplicar: el abono se queda en el aviso (su fila no cambia), su caso sigue igual y el destino lo enseña', async () => {
    const destino = sembrar({ estado: 'INSTRUIDO' })
    const aviso = sinInstruccion()
    const abono = { ...deposito({ registradoEnIntentoId: aviso.id }) }
    const caso = {
      id: 'ccaso00000000000000000002',
      category: 'SPEI_SIN_APLICAR',
      stripeEventId: `spei-sin-aplicar:${abono.id}`,
      venueId: VENUE,
      resolvedAt: null,
      dueAt: new Date('2027-01-07T18:00:00.000Z'),
      detectedAt: new Date('2027-01-04T18:00:00.000Z'),
    }
    casos.push({ ...caso })

    await ligarAviso(aviso.id, destino.id, STAFF, { aviso: 1, intento: 1 })

    expect(depositos).toEqual([abono])
    expect(abono).toMatchObject({ registradoEnIntentoId: aviso.id, revision: 1, destino: 'SIN_APLICAR' })
    expect(casos).toEqual([caso])
    expect((await detalleDelAviso(destino.id)).abonos).toEqual([
      expect.objectContaining({
        id: abono.id,
        registradoEnIntentoId: aviso.id,
        texto: 'Registrado el 3-ene, sin aplicar',
        caso: { id: caso.id, abierto: true, dueAt: caso.dueAt },
      }),
    ])
    const bitacora = jest.mocked(writeLegacyActivityAuditTx).mock.calls.find(([, e]) => e.action === 'PLAN_AVISO_LIGADO')![1]
    expect(bitacora.data).toEqual(expect.objectContaining({ ligadosDeAntes: 0 }))
    expect(bitacora.data).not.toHaveProperty('abonosMovidos')
  })

  it('sólo un sin instrucción pendiente, a un intento abierto del mismo negocio y distinto de sí mismo', async () => {
    const otroNegocio = sembrar({ estado: 'INSTRUIDO', venueId: OTRO })
    const resuelto = sembrar({ estado: 'CONFIRMADO' })
    const abierto = sembrar({ estado: 'INSTRUIDO' })
    const conInstruccion = sembrar({ estado: 'AVISADO' })
    const aviso = sinInstruccion()
    const ligar = (de: string, a: string) => ligarAviso(de, a, STAFF, { aviso: 1, intento: 1 })

    await expect(ligar(aviso.id, otroNegocio.id)).rejects.toMatchObject({ statusCode: 409, code: 'INTENTO_DE_OTRO_NEGOCIO' })
    await expect(ligar(aviso.id, resuelto.id)).rejects.toMatchObject({ statusCode: 409, code: 'DESTINO_NO_LIGABLE' })
    await expect(ligar(conInstruccion.id, abierto.id)).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_NO_LIGABLE' })
    await expect(ligar(aviso.id, aviso.id)).rejects.toMatchObject({ statusCode: 400, code: 'LIGAR_A_SI_MISMO' })
    await expect(ligar(aviso.id, 'cintento00000000000000zzz')).rejects.toMatchObject({ statusCode: 404 })
    expect(intentos.filter(i => i.estado === 'LIGADO')).toHaveLength(0)
  })
})

describe('buscarIntento', () => {
  it('el folio de otro negocio o uno que no existe: 404', async () => {
    const ajeno = sembrar({ venueId: OTRO })
    await expect(buscarIntento(VENUE, ajeno.folio)).rejects.toMatchObject({ statusCode: 404, code: 'FOLIO_NO_ENCONTRADO' })
    await expect(buscarIntento(VENUE, 'AVQ-ZZZZZZ')).rejects.toMatchObject({ statusCode: 404 })
  })
})

// ── Buscar un pedido de terminal viejo (R33) ───────────────────────────────────────────────────────────────────────────
describe('buscarPedidosDeTerminal', () => {
  it('de toda la plataforma, del mismo monto, del más cercano a la fecha al más lejano, sin límite de fecha, con tope de 50 y su total', async () => {
    const ancla = new Date('2026-03-15T18:00:00.000Z')
    for (let n = 1; n <= 30; n++) pedido({ totalCents: 500000, createdAt: new Date(ancla.getTime() - n * 7 * DIA) })
    for (let n = 1; n <= 30; n++) pedido({ totalCents: 500000, createdAt: new Date(ancla.getTime() + n * 5 * DIA) })
    const deOtraOrganizacion = pedido({ totalCents: 500000, venueId: OTRO, createdAt: new Date(ancla.getTime() + DIA) })
    pedido({ totalCents: 500001, createdAt: ancla })
    pedido({ totalCents: 500000, paymentMethod: 'CARD_STRIPE', createdAt: ancla })

    const r = await buscarPedidosDeTerminal({ montoCents: 500000, fecha: '2026-03-15' })

    expect(r.total).toBe(61)
    expect(r.items).toHaveLength(50)
    expect(r.items[0]).toMatchObject({ id: deOtraOrganizacion.id, venueName: 'Otra sucursal', organizationName: 'Organización dos' })
    const distancias = r.items.map(p => Math.abs(p.createdAt.getTime() - ancla.getTime()))
    expect(distancias).toEqual([...distancias].sort((x, y) => x - y))
    // Los 50 más cercanos de los 61: ninguno de los que quedaron fuera está más cerca que el último que entró.
    const fuera = pedidos.filter(p => p.totalCents === 500000 && p.paymentMethod === 'SPEI' && !r.items.some(i => i.id === p.id))
    expect(Math.min(...fuera.map(p => Math.abs(p.createdAt.getTime() - ancla.getTime())))).toBeGreaterThanOrEqual(distancias[49])
  })

  it('una fecha que no es un día: 400', async () => {
    await expect(buscarPedidosDeTerminal({ montoCents: 100, fecha: '2026-02-31' })).rejects.toMatchObject({ statusCode: 400 })
  })
})
