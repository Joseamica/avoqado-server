/**
 * Planes libres C4: la dueña paga su plan por transferencia. «Pagar por transferencia» (`instruirTransferencia`), «Ya te pagué»
 * (`avisarPago`) y su lista (`misIntentos`).
 *
 * La base es una falsa con memoria (intentos y comprobantes), sus llaves únicas (folio; negocio + `clientKey`) y transacciones de una en
 * una que se deshacen si truenan, como el candado de fila de Postgres sobre el mismo intento. La lectura de Stripe es la de verdad
 * (`stripeCobraUnPlan`, C1) con el inventario de lo vivo simulado, igual que en `sinPlanQueStripeCobre.test.ts`. La cotización (C3), el
 * almacenamiento privado y el correo se simulan.
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { prismaMock } from '@tests/__helpers__/setup'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ...jest.requireActual('@/services/planesLibres/pagoManual/cotizacion'),
  cotizar: jest.fn(),
  finPagado: jest.fn(),
  motivoDeLaTransferencia: jest.fn(),
}))
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({ inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }))
jest.mock('@/services/stripe.service', () => ({ ...jest.requireActual('@/services/stripe.service'), stripe: {} }))
jest.mock('stripe')
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registroEstrenado: jest.fn(),
}))
const mockGuardar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  buildPrivateFilePath: (scope: string, name: string) => `private/test/${scope}/${name}`,
  savePrivateFileAtPath: (...a: unknown[]) => mockGuardar(...a),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getDestinatariosDelAlta: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendAvisoDePagoEmail: jest.fn() } }))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn().mockResolvedValue(undefined) }))

import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import { registroEstrenado } from '@/services/depositos/depositos.service'
import emailService from '@/services/email.service'
import { cotizar, finPagado, motivoDeLaTransferencia, type Cotizacion } from '@/services/planesLibres/pagoManual/cotizacion'
import {
  avisarPago,
  instruirTransferencia,
  MENSAJE_AVISO_CON_TARJETA,
  MENSAJE_AVISO_SIN_TARJETA,
  misIntentos,
  NOTA_DE_TRANSFERENCIA,
} from '@/services/planesLibres/pagoManual/intentos.service'
import { getDestinatariosDelAlta } from '@/services/superadmin/platformSettings.service'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const VENUE = 'cvenue000000000000000000a'
const OTRO = 'cvenue000000000000000000b'
const STAFF = 'cstaff000000000000000000a'
const DUENA_SV = 'csv0000000000000000duena0'
const MESERO_SV = 'csv0000000000000000mesero'
const DIA = 86_400_000
const FOLIO = /^AVQ-[2-9A-HJ-NP-Z]{6}$/

const COTIZACION: Cotizacion = {
  motivo: 'NUEVO',
  planId: 'PRO',
  planName: 'Pro',
  ofertaNumero: 7,
  fuente: 'OFERTA_VIGENTE',
  featureCodes: ['INVENTORY_TRACKING', 'RESERVATIONS'],
  seatCap: 3,
  opcion: 'MES',
  cambio: null,
  importeCents: 115884,
  cotizadaEn: '2027-01-04T18:00:00.000Z',
}
const CUENTA = { beneficiario: 'Servicios de prueba SA', clabe: '012180000000000000', rfc: 'XAXX010101000', banco: 'Banco de prueba' }
const NOTA = 'Haz una transferencia para el plan y otra para la terminal'
const SIN_TARJETA = 'Recibimos tu aviso. Te escribimos en cuanto lo confirmemos'
const CON_TARJETA =
  'Recibimos tu aviso. Como pagas tu plan con tarjeta, no podemos aplicar tu transferencia mientras tu tarjeta siga activa; te escribimos para resolverlo'
const CONFIRMAR_CON_TARJETA =
  'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.'
const TEXTO_CON_TARJETA =
  'Pagas tu plan con tarjeta. Para pagar por transferencia, quita la tarjeta en «Tu plan»: cuando termine el mes que ya pagaste, podrás pagar por transferencia'
const TEXTO_CON_TARJETA_EN_LA_GRACIA =
  'Pagas tu plan con tarjeta. Para pagar por transferencia, quita la tarjeta en «Tu plan»: no volveremos a intentar el cobro'

// ── Lo vivo en Stripe (el inventario de C1) ────────────────────────────────────────────────────────────────────────────────
const sinNada = { vivas: [], detalle: {}, conCambiosProgramados: [], clientes: ['cus_1'] }
const vivo = (proyeccion: Record<string, unknown>) => ({ ...sinNada, vivas: [{ subscriptionId: 'sub_1', proyecciones: [proyeccion] }] })
const CLASICO = vivo({ tipo: 'PLAN', tier: 'PRO', planId: null, featureCodes: [] })
const V2 = vivo({ tipo: 'PLAN', tier: null, planId: 'CRECE', featureCodes: ['CFDI'] })
const BASICO = vivo({ tipo: 'PAQUETE', featureCodes: ['RESERVATIONS'] })
const INVENTARIO_SUELTO = vivo({ tipo: 'FUNCION', featureCode: 'INVENTORY_TRACKING' })
const PROMOCIONES_SUELTA = vivo({ tipo: 'FUNCION', featureCode: 'PROMOTIONS' })

// ── La base falsa ──────────────────────────────────────────────────────────────────────────────────────────────────────
type Fila = Record<string, any>
let intentos: Fila[] = []
let comprobantes: Fila[] = []
let secuencia = 0

const P2002 = (target: string[]) =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test', meta: { target } })

function casa(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'OR') return (v as Fila[]).some(w => casa(fila, w))
    if (k === 'AND') return (v as Fila[]).every(w => casa(fila, w))
    if (k === 'NOT') return !casa(fila, v as Fila)
    if (v !== null && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
      const f = fila[k]
      return Object.entries(v).every(([op, x]) => {
        if (op === 'in') return (x as unknown[]).includes(f)
        if (op === 'notIn') return !(x as unknown[]).includes(f)
        if (op === 'not') return f !== x
        if (op === 'gte') return f >= (x as Date)
        if (op === 'gt') return f > (x as Date)
        if (op === 'lt') return f < (x as Date)
        if (op === 'lte') return f <= (x as Date)
        throw new Error(`la base falsa no conoce ${op}`)
      })
    }
    return fila[k] === v
  })
}

/** `orderBy` de Prisma como Postgres: en DESC los null van primero salvo `nulls: 'last'`. */
function ordenar(filas: Fila[], orderBy: Fila[] = []): Fila[] {
  const reglas = orderBy.map(o => {
    const [campo, v] = Object.entries(o)[0]
    const sort = typeof v === 'string' ? v : v.sort
    return { campo, sort, nulls: (typeof v === 'object' && v.nulls) || (sort === 'desc' ? 'first' : 'last') }
  })
  return [...filas].sort((a, b) => {
    for (const { campo, sort, nulls } of reglas) {
      const x = a[campo]
      const y = b[campo]
      if (x === y) continue
      if (x == null || y == null) return (x == null ? -1 : 1) * (nulls === 'first' ? 1 : -1)
      return (x < y ? -1 : 1) * (sort === 'desc' ? -1 : 1)
    }
    return 0
  })
}

function nuevoIntento(o: Fila): Fila {
  const ahora = o.createdAt ?? new Date()
  return {
    id: `cintento${String(++secuencia).padStart(17, '0')}`,
    estado: 'INSTRUIDO',
    cotizacion: null,
    importeCents: null,
    origenContratoId: null,
    keepStaffVenueIds: [],
    ligadoAId: null,
    revision: 1,
    creadoPorId: null,
    contratoId: null,
    cerradoPorId: null,
    cerradoEn: null,
    createdAt: ahora,
    updatedAt: ahora,
    ...o,
  }
}

function instalarBase() {
  intentos = []
  comprobantes = []
  const p = prismaMock as any
  p.intentoDePago = {
    create: jest.fn(async ({ data }: { data: Fila }) => {
      if (intentos.some(i => i.folio === data.folio)) throw P2002(['folio'])
      const fila = nuevoIntento(data)
      intentos.push(fila)
      return { ...fila }
    }),
    findFirst: jest.fn(async ({ where, orderBy }: { where: Fila; orderBy?: Fila[] }) => {
      const f = ordenar(
        intentos.filter(i => casa(i, where)),
        orderBy,
      )[0]
      return f ? { ...f } : null
    }),
    findUnique: jest.fn(async ({ where }: { where: Fila }) => {
      const f = intentos.find(i => i.id === where.id)
      return f ? { ...f } : null
    }),
    findUniqueOrThrow: jest.fn(async ({ where }: { where: Fila }) => {
      const f = intentos.find(i => i.id === where.id)
      if (!f) throw new Error('no existe')
      return { ...f }
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Fila; data: Fila }) => {
      const filas = intentos.filter(i => casa(i, where))
      for (const f of filas) {
        for (const [k, v] of Object.entries(data)) f[k] = v && typeof v === 'object' && 'increment' in v ? f[k] + v.increment : v
        f.updatedAt = new Date()
      }
      return { count: filas.length }
    }),
    findMany: jest.fn(async ({ where, take }: { where: Fila; take?: number }) => {
      if (take === undefined) throw new Error('findMany sin tope')
      return intentos
        .filter(i => casa(i, where))
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
        .slice(0, take)
        .map(f => ({ ...f }))
    }),
    count: jest.fn(async ({ where }: { where: Fila }) => intentos.filter(i => casa(i, where)).length),
  }
  p.comprobanteDePago = {
    findUnique: jest.fn(async ({ where }: { where: Fila }) => {
      const { venueId, clientKey } = where.venueId_clientKey
      const f = comprobantes.find(c => c.venueId === venueId && c.clientKey === clientKey)
      return f ? { ...f } : null
    }),
    create: jest.fn(async ({ data }: { data: Fila }) => {
      if (comprobantes.some(c => c.venueId === data.venueId && c.clientKey === data.clientKey)) throw P2002(['venueId', 'clientKey'])
      const fila = { id: `ccomprobante${String(++secuencia).padStart(13, '0')}`, createdAt: new Date(), ...data }
      comprobantes.push(fila)
      return { ...fila }
    }),
  }
  // De una en una (el candado de fila del intento) y todo o nada.
  let cola: Promise<unknown> = Promise.resolve()
  p.$transaction = jest.fn((cb: (tx: unknown) => Promise<unknown>) => {
    const corrida = cola.then(async () => {
      const foto = { intentos: intentos.map(f => ({ ...f })), comprobantes: comprobantes.map(f => ({ ...f })) }
      try {
        return await cb(prismaMock)
      } catch (e) {
        intentos = foto.intentos
        comprobantes = foto.comprobantes
        throw e
      }
    })
    cola = corrida.catch(() => undefined)
    return corrida
  })
}

const equipo = (ids: string[]) => {
  prismaMock.staffVenue.findMany.mockImplementation((async ({ where }: any) =>
    ids.filter(id => (where.id?.in ?? ids).includes(id)).map(id => ({ id }))) as any)
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: DUENA_SV, staffId: STAFF } as any)
}

const archivo = (mimeType = 'application/pdf', bytes = 1024) => ({ buffer: Buffer.alloc(bytes, 1), mimeType })
const aviso = (o: Partial<Parameters<typeof avisarPago>[2]> = {}): Parameters<typeof avisarPago>[2] => ({
  clientKey: 'clave-del-aviso-0001',
  intentoId: null,
  montoCents: 115884,
  banco: 'Banco de la dueña',
  cuentaOrigen: '1234',
  fechaOperacion: '2026-11-30',
  archivo: archivo(),
  ...o,
})
const instruir = (o: Partial<Parameters<typeof instruirTransferencia>[2]> = {}) =>
  instruirTransferencia(VENUE, STAFF, { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES', ...o })
const sembrar = (o: Fila) => {
  const f = nuevoIntento({ venueId: VENUE, folio: `AVQ-S${String(++secuencia).padStart(5, '0')}`, motivo: 'NUEVO', ...o })
  intentos.push(f)
  return f
}

beforeEach(() => {
  mockListos = true
  instalarBase()
  process.env.SPEI_RECIPIENT_BENEFICIARY = CUENTA.beneficiario
  process.env.SPEI_RECIPIENT_CLABE = CUENTA.clabe
  process.env.SPEI_RECIPIENT_RFC = CUENTA.rfc
  process.env.SPEI_RECIPIENT_BANK = CUENTA.banco
  jest.mocked(ofertaVigente).mockResolvedValue({ number: 7, versionId: 'cver', definition: definicionV2DePrueba(), respaldo: false })
  jest.mocked(cotizar).mockResolvedValue(COTIZACION)
  jest.mocked(motivoDeLaTransferencia).mockResolvedValue('NUEVO')
  jest.mocked(finPagado).mockResolvedValue(null)
  jest.mocked(registroEstrenado).mockResolvedValue({ estrenadoEn: new Date('2027-01-01T00:00:00Z') })
  jest.mocked(getDestinatariosDelAlta).mockResolvedValue(['equipo@example.com'])
  jest.mocked(emailService.sendAvisoDePagoEmail).mockResolvedValue(true)
  mockInventario.mockResolvedValue(sinNada)
  mockGuardar.mockResolvedValue(undefined)
  prismaMock.hybridContract.findFirst.mockResolvedValue(null)
  prismaMock.feature.findMany.mockResolvedValue([])
  prismaMock.venue.findUnique.mockResolvedValue({ name: 'Negocio de prueba', timezone: 'America/Mexico_City' } as any)
  equipo([DUENA_SV, MESERO_SV])
})

afterAll(() => {
  for (const k of ['BENEFICIARY', 'CLABE', 'RFC', 'BANK']) delete process.env[`SPEI_RECIPIENT_${k}`]
})

describe('instruirTransferencia', () => {
  // Planes libres B (founder, 20-dic, «b»: al prender, sólo tarjeta): sin el registro estrenado no hay instrucciones.
  it('B: sin el estreno del registro, 409 PLANES_LIBRES_APAGADO «El pago por transferencia todavía no está disponible», sin folio', async () => {
    jest.mocked(registroEstrenado).mockResolvedValue(null)
    const e = await instruir().catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    expect(e.message).toBe('El pago por transferencia todavía no está disponible. Escríbenos.')
    expect(intentos).toHaveLength(0)
  })

  it('B2-S2 (Codex d3 plan r3 H9): cotiza con el motivo que decide el SERVIDOR, no con el que manda la pantalla (ni sin él)', async () => {
    jest.mocked(motivoDeLaTransferencia).mockResolvedValue('RENOVAR')
    await instruir({ motivo: 'NUEVO' })
    expect(motivoDeLaTransferencia).toHaveBeenCalledWith(expect.anything(), VENUE, 'PRO', expect.any(Date))
    expect(jest.mocked(cotizar).mock.calls.at(-1)![2]).toMatchObject({ motivo: 'RENOVAR', planId: 'PRO', opcion: 'MES' })
    await instruirTransferencia(VENUE, STAFF, { planId: 'PRO', opcion: 'MES' })
    expect(jest.mocked(cotizar).mock.calls.at(-1)![2]).toMatchObject({ motivo: 'RENOVAR' })
  })

  it('guarda la cotización de C3 con su importe, la selección y un folio; da la cuenta y la nota exacta', async () => {
    const r = await instruir({ keepStaffVenueIds: [DUENA_SV, MESERO_SV] })

    expect(cotizar).toHaveBeenCalledWith(expect.anything(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }, expect.any(Date))
    expect(r.nota).toBe(NOTA)
    expect(NOTA_DE_TRANSFERENCIA).toBe(NOTA)
    expect(r.cuenta).toEqual(CUENTA)
    expect(r.intento).toMatchObject({
      venueId: VENUE,
      motivo: 'NUEVO',
      estado: 'INSTRUIDO',
      cotizacion: COTIZACION,
      importeCents: COTIZACION.importeCents,
      origenContratoId: null,
      keepStaffVenueIds: [DUENA_SV, MESERO_SV],
      creadoPorId: STAFF,
    })
    expect(r.intento.folio).toMatch(FOLIO)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_TRANSFERENCIA_INSTRUIDA', entity: 'IntentoDePago', entityId: r.intento.id, venueId: VENUE }),
    )
  })

  it('un CAMBIO guarda su contrato de origen', async () => {
    const cambio = { ...COTIZACION, motivo: 'CAMBIO' as const, opcion: null, cambio: { ...CAMBIO_DE_PRUEBA } }
    jest.mocked(cotizar).mockResolvedValue(cambio)
    // B2-S2: el CAMBIO lo decide el SERVIDOR (manda un prepago de otro plan).
    jest.mocked(motivoDeLaTransferencia).mockResolvedValue('CAMBIO')
    const r = await instruir({ motivo: undefined, opcion: undefined })
    expect(r.intento).toMatchObject({ motivo: 'CAMBIO', origenContratoId: 'ccontrato0000000000000001', cotizacion: cambio })
  })

  it('(R9) dos INSTRUIDO conviven: abrir otro no cierra el anterior', async () => {
    const a = await instruir()
    const b = await instruir({ planId: 'PREMIUM' })
    expect(a.intento.folio).not.toBe(b.intento.folio)
    expect(intentos.map(i => i.estado)).toEqual(['INSTRUIDO', 'INSTRUIDO'])
  })

  it('sin SPEI_RECIPIENT_CLABE: 409 TRANSFERENCIA_NO_DISPONIBLE sin cotizar ni crear nada', async () => {
    process.env.SPEI_RECIPIENT_CLABE = ''
    await expect(instruir()).rejects.toMatchObject({ statusCode: 409, code: 'TRANSFERENCIA_NO_DISPONIBLE' })
    expect(cotizar).not.toHaveBeenCalled()
    expect(intentos).toHaveLength(0)
  })

  it('con el interruptor apagado: 409 PLANES_LIBRES_APAGADO con su propio texto, también a quien renueva un PREPAGO', async () => {
    mockListos = false
    for (const motivo of ['NUEVO', 'RENOVAR', 'CAMBIO'] as const) {
      const e = await instruir({ motivo }).catch(x => x)
      expect(e).toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
      expect(e.message).not.toMatch(/empezar/i)
    }
    expect(cotizar).not.toHaveBeenCalled()
    expect(intentos).toHaveLength(0)
  })

  it('con la oferta de respaldo (sin v2 vigente): PLANES_LIBRES_APAGADO', async () => {
    jest.mocked(ofertaVigente).mockResolvedValue({ number: 1, versionId: null, definition: definicionV2DePrueba(), respaldo: true })
    await expect(instruir()).rejects.toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
  })

  it('los 409 de la cotización pasan tal cual', async () => {
    jest
      .mocked(cotizar)
      .mockRejectedValue(
        Object.assign(new Error('Este plan no está disponible por ahora. Escríbenos'), { statusCode: 409, code: 'PLAN_FUERA_DE_VENTA' }),
      )
    await expect(instruir()).rejects.toMatchObject({ code: 'PLAN_FUERA_DE_VENTA' })
    expect(intentos).toHaveLength(0)
  })

  it.each([
    ['clásico (activo o suspendido)', CLASICO],
    ['v2', V2],
  ])('Stripe cobra un plan %s: 409 PLAN_CLASICO_CON_TARJETA con su texto y no instruye', async (_n, inventario) => {
    mockInventario.mockResolvedValue(inventario)
    await expect(instruir()).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_CLASICO_CON_TARJETA', message: TEXTO_CON_TARJETA })
    expect(intentos).toHaveLength(0)
  })

  it('E9: en los 3 días tras un rechazo (lo pagado ya terminó) el texto no promete un mes pagado; con lo pagado vigente, el de siempre', async () => {
    mockInventario.mockResolvedValue(V2)
    jest.mocked(finPagado).mockResolvedValue(new Date(Date.now() - 86_400_000))
    await expect(instruir()).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_CLASICO_CON_TARJETA',
      message: TEXTO_CON_TARJETA_EN_LA_GRACIA,
    })
    jest.mocked(finPagado).mockResolvedValue(new Date(Date.now() + 86_400_000))
    await expect(instruir()).rejects.toMatchObject({ code: 'PLAN_CLASICO_CON_TARJETA', message: TEXTO_CON_TARJETA })
    expect(intentos).toHaveLength(0)
  })

  it('Stripe cobra el Básico (paquete de su publicación): 409 PLAN_CLASICO_CON_TARJETA', async () => {
    mockInventario.mockResolvedValue(BASICO)
    prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'contrato_basico' } as any)
    await expect(instruir()).rejects.toMatchObject({ code: 'PLAN_CLASICO_CON_TARJETA', message: TEXTO_CON_TARJETA })
  })

  it('(r8 #10) un contrato híbrido abierto en la base con la suscripción ya cancelada en Stripe no frena: decide Stripe', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'contrato_abierto' } as any)
    await expect(instruir()).resolves.toMatchObject({ intento: { estado: 'INSTRUIDO' } })
  })

  it('Stripe sin respuesta: 503 OBLIGATIONS_UNVERIFIED y no da instrucciones', async () => {
    mockInventario.mockRejectedValue(new Error('ETIMEDOUT'))
    await expect(instruir()).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
    expect(intentos).toHaveLength(0)
  })

  it('(r13 #1) Inventario suelto con tarjeta y un plan que lo trae: 409 PLAN_ABSORBE_SUELTA con su texto; Promociones suelta sí instruye', async () => {
    mockInventario.mockResolvedValue(INVENTARIO_SUELTO)
    prismaMock.feature.findMany.mockResolvedValue([{ code: 'INVENTORY_TRACKING', name: 'Inventario' }] as any)
    await expect(instruir()).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_ABSORBE_SUELTA',
      message:
        'Ya pagas Inventario aparte con tarjeta: quítala en «Tu plan» y, cuando termine lo que ya pagaste de ella, paga este plan por transferencia',
    })
    expect(intentos).toHaveLength(0)

    mockInventario.mockResolvedValue(PROMOCIONES_SUELTA)
    await expect(instruir()).resolves.toMatchObject({ intento: { estado: 'INSTRUIDO' } })
  })

  it('«quién se queda» contra el tope de la cotización: de más, de otro negocio o sin la dueña → 400 con su texto', async () => {
    await expect(
      instruir({ keepStaffVenueIds: [DUENA_SV, MESERO_SV, 'csv000000000000000000otro', 'csv00000000000000000otro2'] }),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: 'Solo puedes conservar 3 usuarios en tu nuevo plan.',
    })
    // Ola r7 (ronda 1, M2): un plan de pago con tope de 2 no es «el plan Gratis».
    jest.mocked(cotizar).mockResolvedValue({ ...COTIZACION, seatCap: 2 })
    await expect(instruir({ keepStaffVenueIds: [DUENA_SV, MESERO_SV, 'csv000000000000000000otro'] })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Solo puedes conservar 2 usuarios en tu nuevo plan.',
    })
    jest.mocked(cotizar).mockResolvedValue({ ...COTIZACION, seatCap: 5 })
    await expect(instruir({ keepStaffVenueIds: [DUENA_SV, 'csv000000000000000000otro'] })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Uno de los usuarios seleccionados no pertenece a esta sucursal o no está activo.',
    })
    await expect(instruir({ keepStaffVenueIds: [MESERO_SV] })).rejects.toMatchObject({
      statusCode: 400,
      message: 'El propietario debe conservar su acceso. Inclúyelo en la selección.',
    })
    expect(intentos).toHaveLength(0)
    // Sin tope (null), cualquiera del equipo con la dueña pasa.
    jest.mocked(cotizar).mockResolvedValue({ ...COTIZACION, seatCap: null })
    await expect(instruir({ keepStaffVenueIds: [DUENA_SV, MESERO_SV] })).resolves.toBeDefined()
  })
})

const CAMBIO_DE_PRUEBA = {
  origenContratoId: 'ccontrato0000000000000001',
  origenRevision: 2,
  dias: 42,
  referencia: 'MES' as const,
  destinoCents: 1000,
  origenPagadoCents: 500,
  diasDelOrigen: 30,
  creditoCents: 100,
}

describe('avisarPago', () => {
  it('sobre su intento INSTRUIDO: lo deja AVISADO, sube la revisión, guarda el comprobante en privado y avisa al equipo', async () => {
    const intento = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    const r = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id }))

    expect(r).toMatchObject({ conTarjetaViva: false, mensaje: SIN_TARJETA })
    expect(MENSAJE_AVISO_SIN_TARJETA).toBe(SIN_TARJETA)
    expect(r.intento).toMatchObject({ id: intento.id, estado: 'AVISADO', revision: 2 })
    expect(comprobantes).toEqual([
      expect.objectContaining({
        venueId: VENUE,
        intentoId: intento.id,
        clientKey: 'clave-del-aviso-0001',
        archivoPath: `private/test/planes-libres/${VENUE}/clave-del-aviso-0001.pdf`,
        mimeType: 'application/pdf',
        montoCents: 115884,
        banco: 'Banco de la dueña',
        cuentaOrigen: '1234',
        fechaOperacion: new Date('2026-11-30T00:00:00.000Z'),
        creadoPorId: STAFF,
      }),
    ])
    expect(mockGuardar).toHaveBeenCalledWith(
      `private/test/planes-libres/${VENUE}/clave-del-aviso-0001.pdf`,
      expect.any(Buffer),
      'application/pdf',
    )
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_PAGO_AVISADO', entity: 'IntentoDePago', entityId: intento.id, venueId: VENUE }),
    )
    expect(emailService.sendAvisoDePagoEmail).toHaveBeenCalledTimes(1)
    expect(emailService.sendAvisoDePagoEmail).toHaveBeenCalledWith(
      'equipo@example.com',
      expect.objectContaining({
        venueName: 'Negocio de prueba',
        folio: intento.folio,
        montoCents: 115884,
        importeEsperadoCents: COTIZACION.importeCents,
        avisoDeTarjeta: null,
        sinInstruccion: false,
        idempotencyKey: `aviso-de-pago-${comprobantes[0].id}:equipo@example.com`,
      }),
    )
    expect(jest.mocked(emailService.sendAvisoDePagoEmail).mock.calls[0][1].url).toContain('avisos-de-pago')
  })

  it('un segundo «Ya te pagué» sobre el mismo intento sube la revisión otra vez y agrega su comprobante', async () => {
    const intento = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id }))
    const r = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id, clientKey: 'clave-del-aviso-0002' }))
    expect(r.intento).toMatchObject({ id: intento.id, estado: 'AVISADO', revision: 3 })
    expect(comprobantes.map(c => c.intentoId)).toEqual([intento.id, intento.id])
    expect(intentos).toHaveLength(1)
  })

  it.each(['CONFIRMADO', 'NO_LLEGO', 'EN_DEVOLUCION', 'DEVUELTO', 'LIGADO'])(
    'sobre un intento %s: nace un SIN_INSTRUCCION AVISADO con el comprobante y el resuelto no cambia',
    async estado => {
      const destino = sembrar({ estado: 'AVISADO', cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
      const resuelto = sembrar({
        estado,
        cotizacion: COTIZACION,
        importeCents: COTIZACION.importeCents,
        revision: 4,
        ligadoAId: estado === 'LIGADO' ? destino.id : null,
      })
      const antes = { ...resuelto }
      const r = await avisarPago(VENUE, STAFF, aviso({ intentoId: resuelto.id }))

      expect(r.intento).toMatchObject({ motivo: 'SIN_INSTRUCCION', estado: 'AVISADO', cotizacion: null, importeCents: null, revision: 1 })
      expect(r.intento.folio).toMatch(FOLIO)
      expect(intentos.find(i => i.id === resuelto.id)).toEqual(antes)
      expect(comprobantes[0].intentoId).toBe(r.intento.id)
      expect(jest.mocked(emailService.sendAvisoDePagoEmail).mock.calls[0][1]).toMatchObject({ sinInstruccion: true })
    },
  )

  it('sin intento («Pagué sin instrucción»): nace un SIN_INSTRUCCION AVISADO', async () => {
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r.intento).toMatchObject({ venueId: VENUE, motivo: 'SIN_INSTRUCCION', estado: 'AVISADO', creadoPorId: STAFF })
    expect(comprobantes[0].intentoId).toBe(r.intento.id)
  })

  it('con el intento de otro negocio: 404 y no guarda archivo ni fila', async () => {
    const ajeno = sembrar({ venueId: OTRO, cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    await expect(avisarPago(VENUE, STAFF, aviso({ intentoId: ajeno.id }))).rejects.toMatchObject({ statusCode: 404 })
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(comprobantes).toHaveLength(0)
    expect(intentos.find(i => i.id === ajeno.id)).toMatchObject({ estado: 'INSTRUIDO', revision: 1 })
  })

  it('B2-S2 (Codex d3 plan r2 H2): al recargar, la misma llave SIN archivo devuelve el aviso guardado; sin aviso, 400 COMPROBANTE_REQUERIDO', async () => {
    const intento = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    await expect(avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id, archivo: undefined }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'COMPROBANTE_REQUERIDO',
    })
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(comprobantes).toHaveLength(0)
    const a = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id }))
    const b = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id, archivo: undefined }))
    expect(b).toEqual(a)
    expect(comprobantes).toHaveLength(1)
    expect(mockGuardar).toHaveBeenCalledTimes(1)
  })

  it('la misma clientKey una después de otra: un comprobante, un archivo y un correo; responde lo ya guardado', async () => {
    const intento = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    const a = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id }))
    const b = await avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id }))

    expect(b).toEqual(a)
    expect((prismaMock as any).comprobanteDePago.create).toHaveBeenCalledTimes(1)
    expect(comprobantes).toHaveLength(1)
    expect(mockGuardar).toHaveBeenCalledTimes(1)
    expect(emailService.sendAvisoDePagoEmail).toHaveBeenCalledTimes(1)
    expect(intentos[0].revision).toBe(2)
  })

  it('(r12 #5) la misma clientKey dos a la vez: el segundo toma «ya existe» como guardado y su P2002 devuelve lo del primero', async () => {
    const intento = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    // El primer archivo termina de subir cuando el segundo ya llegó: los dos pasaron la búsqueda del reenvío.
    let soltar: () => void = () => undefined
    mockGuardar
      .mockImplementationOnce(() => new Promise<void>(res => (soltar = res)))
      .mockImplementationOnce(async () => {
        soltar()
        throw Object.assign(new Error('precondition failed'), { code: 412 })
      })

    const [a, b] = await Promise.all([
      avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id })),
      avisarPago(VENUE, STAFF, aviso({ intentoId: intento.id })),
    ])

    expect(mockGuardar).toHaveBeenCalledTimes(2)
    // Los dos llegaron a la transacción: el segundo chocó con la llave del negocio y se deshizo entero (también su revisión).
    expect((prismaMock as any).comprobanteDePago.create).toHaveBeenCalledTimes(2)
    expect(comprobantes).toHaveLength(1)
    expect(a.intento.id).toBe(intento.id)
    expect(b.intento.id).toBe(intento.id)
    expect(intentos).toHaveLength(1)
    expect(intentos[0].revision).toBe(2)
    expect(emailService.sendAvisoDePagoEmail).toHaveBeenCalledTimes(1)
  })

  it('un WEBP pasa y va a private/…; otro tipo, más de 10 MB o una clientKey mala dan 400 sin guardar nada', async () => {
    const r = await avisarPago(VENUE, STAFF, aviso({ archivo: archivo('image/webp') }))
    expect(comprobantes[0]).toMatchObject({
      intentoId: r.intento.id,
      archivoPath: `private/test/planes-libres/${VENUE}/clave-del-aviso-0001.webp`,
      mimeType: 'image/webp',
    })
    mockGuardar.mockClear()
    await expect(avisarPago(VENUE, STAFF, aviso({ clientKey: 'clave-gif-0001', archivo: archivo('image/gif') }))).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(
      avisarPago(VENUE, STAFF, aviso({ clientKey: 'clave-grande-01', archivo: archivo('application/pdf', 10 * 1024 * 1024 + 1) })),
    ).rejects.toMatchObject({ statusCode: 400 })
    for (const clientKey of ['corta', '../../salir', 'con espacio 0001', 'x'.repeat(65)])
      await expect(avisarPago(VENUE, STAFF, aviso({ clientKey }))).rejects.toMatchObject({ statusCode: 400 })
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(comprobantes).toHaveLength(1)
  })

  it('sin el estreno del registro: 409 PLANES_LIBRES_APAGADO con su propio texto, sin archivo ni fila', async () => {
    jest.mocked(registroEstrenado).mockResolvedValue(null)
    const e = await avisarPago(VENUE, STAFF, aviso()).catch(x => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    expect(e.message).not.toMatch(/empezar/i)
    expect(mockGuardar).not.toHaveBeenCalled()
    expect(intentos).toHaveLength(0)
  })

  it('(R3) con el interruptor apagado, sin la cuenta y con una titular v2 que paga con tarjeta: el aviso pasa, con el texto de tarjeta', async () => {
    mockListos = false
    process.env.SPEI_RECIPIENT_CLABE = ''
    mockInventario.mockResolvedValue(V2)
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r).toMatchObject({ conTarjetaViva: true, mensaje: CON_TARJETA })
    expect(MENSAJE_AVISO_CON_TARJETA).toBe(CON_TARJETA)
    expect(comprobantes).toHaveLength(1)
    expect(jest.mocked(emailService.sendAvisoDePagoEmail).mock.calls[0][1]).toMatchObject({ avisoDeTarjeta: CONFIRMAR_CON_TARJETA })
  })

  it.each([
    ['clásico (activo o suspendido)', CLASICO, null],
    ['Básico', BASICO, { id: 'contrato_basico' }],
    ['v2', V2, null],
  ])('Stripe cobra un plan %s: el aviso pasa con conTarjetaViva y su mensaje', async (_n, inventario, contrato) => {
    mockInventario.mockResolvedValue(inventario)
    prismaMock.hybridContract.findFirst.mockResolvedValue(contrato as any)
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r).toMatchObject({ conTarjetaViva: true, mensaje: CON_TARJETA })
  })

  it.each([
    [
      'un contrato híbrido abierto con la suscripción ya cancelada',
      () => prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'c' } as any),
    ],
    ['Stripe sin respuesta', () => mockInventario.mockRejectedValue(new Error('ETIMEDOUT'))],
    ['otro 409 de Stripe (cambio programado)', () => mockInventario.mockResolvedValue({ ...sinNada, conCambiosProgramados: ['sub_x'] })],
  ])('%s: el aviso pasa con el mensaje sin tarjeta', async (_n, preparar) => {
    preparar()
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r).toMatchObject({ conTarjetaViva: false, mensaje: SIN_TARJETA })
    expect(comprobantes).toHaveLength(1)
  })

  it('si el correo falla (devuelve false), la dueña no ve error y queda un warn con el folio y el intento', async () => {
    jest.mocked(emailService.sendAvisoDePagoEmail).mockResolvedValue(false)
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r).toMatchObject({ mensaje: SIN_TARJETA })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('correo del aviso de pago'),
      expect.objectContaining({ venueId: VENUE, intentoId: r.intento.id, folio: r.intento.folio, to: 'equipo@example.com' }),
    )
    jest.mocked(getDestinatariosDelAlta).mockRejectedValue(new Error('sin base'))
    await expect(avisarPago(VENUE, STAFF, aviso({ clientKey: 'clave-del-aviso-0009' }))).resolves.toMatchObject({ mensaje: SIN_TARJETA })
    expect(comprobantes).toHaveLength(2)
  })
})

describe('avisarPago · arreglos de la revisión de C4', () => {
  it('(#4) Stripe sin respuesta: sigue sin tarjeta (fallo #2) y deja un warn con el negocio y el intento', async () => {
    mockInventario.mockRejectedValue(new Error('ETIMEDOUT'))
    const r = await avisarPago(VENUE, STAFF, aviso())
    expect(r).toMatchObject({ conTarjetaViva: false, mensaje: SIN_TARJETA })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('tarjeta'),
      expect.objectContaining({ venueId: VENUE, intentoId: r.intento.id }),
    )
  })

  it('(#6) el reenvío lee su intento dentro del negocio: uno ajeno da 404 y no se filtra', async () => {
    const ajeno = sembrar({ venueId: OTRO, estado: 'AVISADO', cotizacion: COTIZACION, importeCents: COTIZACION.importeCents })
    comprobantes.push({ id: 'ccomprobanteajeno00000001', venueId: VENUE, intentoId: ajeno.id, clientKey: 'clave-del-aviso-0001' })
    await expect(avisarPago(VENUE, STAFF, aviso())).rejects.toMatchObject({ statusCode: 404 })
  })

  it('(#10) la fecha de la transferencia no puede ser posterior a hoy en la zona del negocio', async () => {
    // 5-ene 03:00 UTC = 4-ene 21:00 en Ciudad de México: el 5 todavía es mañana para el negocio.
    jest.useFakeTimers({
      now: new Date('2027-01-05T03:00:00.000Z'),
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setInterval', 'setTimeout', 'hrtime', 'performance'],
    })
    try {
      await expect(avisarPago(VENUE, STAFF, aviso({ fechaOperacion: '2027-01-05' }))).rejects.toMatchObject({
        statusCode: 400,
        message: 'La fecha de la transferencia no puede ser posterior a hoy.',
      })
      expect(mockGuardar).not.toHaveBeenCalled()
      await expect(avisarPago(VENUE, STAFF, aviso({ fechaOperacion: '2027-01-04' }))).resolves.toMatchObject({ mensaje: SIN_TARJETA })
    } finally {
      jest.useRealTimers()
    }
  })
})

describe('misIntentos', () => {
  const hace = (dias: number) => new Date(Date.now() - dias * DIA)

  it('el texto exacto de cada estado; esconde los LIGADO, los INSTRUIDO de más de 30 días y lo de más de 90; sin llamar a Stripe', async () => {
    mockInventario.mockResolvedValue(V2) // aunque pague con tarjeta, AVISADO lleva el texto sin tarjeta (fallo #6)
    jest.mocked(finPagado).mockResolvedValue(new Date('2027-04-04T18:00:00.000Z'))
    const base = { cotizacion: COTIZACION, importeCents: COTIZACION.importeCents }
    const instruido = sembrar({ ...base, createdAt: hace(1) })
    const avisado = sembrar({ ...base, estado: 'AVISADO', createdAt: hace(2) })
    const confirmado = sembrar({ ...base, estado: 'CONFIRMADO', createdAt: hace(3) })
    const noLlego = sembrar({ ...base, estado: 'NO_LLEGO', createdAt: hace(4) })
    const enDevolucion = sembrar({ ...base, estado: 'EN_DEVOLUCION', createdAt: hace(5) })
    const devuelto = sembrar({ ...base, estado: 'DEVUELTO', createdAt: hace(6) })
    sembrar({ estado: 'LIGADO', motivo: 'SIN_INSTRUCCION', ligadoAId: avisado.id, createdAt: hace(7) })
    sembrar({ ...base, createdAt: hace(31) }) // INSTRUIDO viejo
    const avisadoViejo = sembrar({ ...base, estado: 'AVISADO', createdAt: hace(45) })
    sembrar({ ...base, estado: 'CONFIRMADO', createdAt: hace(91) })
    sembrar({ ...base, venueId: OTRO, estado: 'AVISADO', createdAt: hace(1) })

    const r = await misIntentos(VENUE)

    expect(r.total).toBe(7)
    expect(r.intentos.map(i => [i.id, i.estado, i.mensaje])).toEqual([
      [instruido.id, 'INSTRUIDO', null],
      [avisado.id, 'AVISADO', SIN_TARJETA],
      [confirmado.id, 'CONFIRMADO', 'Confirmamos tu pago. Tu plan Pro está pagado hasta el 4-abr'],
      [noLlego.id, 'NO_LLEGO', 'No encontramos tu depósito. Si ya transferiste, escríbenos'],
      [enDevolucion.id, 'EN_DEVOLUCION', 'Importe en revisión'],
      [devuelto.id, 'DEVUELTO', 'Te devolvimos tu transferencia. Si tienes dudas, escríbenos'],
      [avisadoViejo.id, 'AVISADO', SIN_TARJETA],
    ])
    expect(r.intentos[0]).toMatchObject({
      folio: instruido.folio,
      motivo: 'NUEVO',
      planName: 'Pro',
      importeCents: COTIZACION.importeCents,
      createdAt: instruido.createdAt,
    })
    expect(mockInventario).not.toHaveBeenCalled()
    expect(jest.mocked((prismaMock as any).intentoDePago.findMany).mock.calls[0][0].take).toBeLessThanOrEqual(100)
  })

  it('B2-S2 (Codex d3 plan r3 H10): cada instrucción dice su opción (o los días de un cambio) y, si está INSTRUIDA, hasta cuándo se ve', async () => {
    const mes = sembrar({ cotizacion: COTIZACION, importeCents: COTIZACION.importeCents, createdAt: hace(1) })
    const cambio = { ...COTIZACION, motivo: 'CAMBIO' as const, opcion: null, cambio: { ...CAMBIO_DE_PRUEBA } }
    const deCambio = sembrar({ motivo: 'CAMBIO', cotizacion: cambio, importeCents: cambio.importeCents, createdAt: hace(2) })
    const avisado = sembrar({ estado: 'AVISADO', cotizacion: COTIZACION, importeCents: COTIZACION.importeCents, createdAt: hace(3) })
    const r = await misIntentos(VENUE)
    const de = (id: string) => r.intentos.find(i => i.id === id)!
    expect(de(mes.id)).toMatchObject({ opcion: 'MES', dias: null })
    expect(de(mes.id).seMuestraHasta?.getTime()).toBe(mes.createdAt.getTime() + 30 * DIA)
    expect(de(deCambio.id)).toMatchObject({ motivo: 'CAMBIO', opcion: null, dias: 42 })
    // Un aviso ya no es una instrucción que caduca: no lleva fecha.
    expect(de(avisado.id)).toMatchObject({ opcion: 'MES', seMuestraHasta: null })
  })

  it('(#3) un AVISADO nunca se cae de la lista, aunque su instrucción tenga más de 90 días', async () => {
    const avisadoMuyViejo = sembrar({
      estado: 'AVISADO',
      cotizacion: COTIZACION,
      importeCents: COTIZACION.importeCents,
      createdAt: hace(120),
    })
    sembrar({ estado: 'CONFIRMADO', cotizacion: COTIZACION, importeCents: COTIZACION.importeCents, createdAt: hace(120) })
    const r = await misIntentos(VENUE)
    expect(r.total).toBe(1)
    expect(r.intentos.map(i => [i.id, i.mensaje])).toEqual([[avisadoMuyViejo.id, SIN_TARJETA]])
  })

  it('(#13) sólo el CONFIRMADO más reciente (por confirmación) lleva el «pagado hasta»; los demás, «Confirmamos tu pago»', async () => {
    jest.mocked(finPagado).mockResolvedValue(new Date('2027-04-04T18:00:00.000Z'))
    const pro = { cotizacion: COTIZACION, importeCents: COTIZACION.importeCents }
    const premium = { cotizacion: { ...COTIZACION, planName: 'Premium' }, importeCents: COTIZACION.importeCents }
    // Instruido antes pero confirmado al último: es el que manda.
    const ultimo = sembrar({ ...premium, estado: 'CONFIRMADO', createdAt: hace(20), cerradoEn: hace(1) })
    const anterior = sembrar({ ...pro, estado: 'CONFIRMADO', createdAt: hace(3), cerradoEn: hace(2) })
    const viejo = sembrar({ ...pro, estado: 'CONFIRMADO', createdAt: hace(40), cerradoEn: hace(39) })
    const r = await misIntentos(VENUE)
    expect(r.intentos.map(i => [i.id, i.mensaje])).toEqual([
      [anterior.id, 'Confirmamos tu pago'],
      [ultimo.id, 'Confirmamos tu pago. Tu plan Premium está pagado hasta el 4-abr'],
      [viejo.id, 'Confirmamos tu pago'],
    ])
  })

  it('sin intentos: lista vacía y no lee el «pagado hasta»', async () => {
    await expect(misIntentos(VENUE)).resolves.toEqual({ intentos: [], total: 0 })
    expect(finPagado).not.toHaveBeenCalled()
  })
})
