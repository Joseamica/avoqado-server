/**
 * Bandeja de casos de dinero (hz:38974bf4:D2) contra Postgres de verdad:
 *  - lo que el vigilante encontró se escribe como caso (o pone al día el caso abierto), sin duplicar ni reabrir;
 *  - un caso vencido se marca y avisa UNA vez, aunque corran dos a la vez, y un caso cerrado nunca se marca.
 * La consulta que decide QUÉ se escribe se prueba aparte, con tablas temporales (`money-watchdog-cases.integration.test.ts`).
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { Client } from 'pg'
import {
  abrirCasosDelVigilante,
  abrirCasosPorDetectores,
  escalarCasosVencidos,
  CANDADO_DE_LOS_CASOS,
  type CandidatoDelVigilante,
} from '@/services/moneyCases/casosDelVigilante'
import { buildWatchdogSql, MoneyIntegrityWatchdogJob } from '@/jobs/money-integrity-watchdog.job'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { exigirBaseDesechable } from '../payments/webhookCheckpoint.fixture'

const fixture = `detectores-${randomUUID()}`
const venueId = fixture
const TRES_DIAS = 3 * 24 * 3_600_000
const error = logger.error as jest.Mock
const info = logger.info as jest.Mock

beforeAll(() => {
  exigirBaseDesechable()
})

afterAll(async () => {
  if (!venueId) return
  await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
  await prisma.$disconnect()
})

beforeEach(() => error.mockClear())

// Órdenes inventadas, sin fila de orden: van con una regla que no vuelve a sacar la cuenta. SOBREPAGO sí la saca (hz:80ad6cb1:D2) y se
// prueba abajo con cuentas de verdad.
const candidato = (n: string, extra: Partial<CandidatoDelVigilante> = {}): CandidatoDelVigilante => ({
  check: 'TOTAL NEGATIVO',
  category: 'WATCHDOG_NEGATIVE_TOTAL',
  venue: 'Sucursal de prueba',
  venue_id: venueId,
  order_id: `${fixture}-orden-${n}`,
  order_number: 'ORD-9',
  detalle: 'total=-50.00',
  monto: new Prisma.Decimal('50.00'),
  // Sin cobros: su evidencia vigente es «sin-cobro» (bajo el candado se relee; Codex r4 R4-1).
  ultimo_cobro: 'sin-cobro',
  llave: `vigilante:${fixture}-orden-${n}:sin-cobro`,
  caso_abierto: null,
  llave_abierta: null,
  monto_abierto: null,
  ya_atendido: null,
  ...extra,
})

const porLlave = (llave: string) => prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llave } })

async function casoGuardado(n: string, data: Partial<Prisma.MoneyAnomalyUncheckedCreateInput> = {}) {
  return prisma.moneyAnomaly.create({
    data: {
      category: 'WATCHDOG_NEGATIVE_TOTAL',
      stripeEventId: `vigilante:${fixture}-orden-${n}:p1`,
      venueId,
      amount: '50.00',
      expectedState: { orderId: `${fixture}-orden-${n}` },
      observedState: { detalle: 'viejo', ultimoCobro: 'p1' },
      ...data,
    },
  })
}

describe('El vigilante escribe sus casos', () => {
  it('opens a case with business, amount, owner, due date and the evidence', async () => {
    const c = candidato('nuevo')
    await expect(abrirCasosDelVigilante([c])).resolves.toEqual({ abiertos: 1, actualizados: 0 })

    const fila = await porLlave(c.llave)
    expect(fila).toMatchObject({
      venueId,
      owner: 'Avoqado',
      resolvedAt: null,
      expectedState: { orderId: c.order_id, orderNumber: 'ORD-9', venueName: 'Sucursal de prueba' },
      observedState: { detalle: c.detalle, ultimoCobro: 'sin-cobro' },
    })
    expect(fila?.amount?.toFixed(2)).toBe('50.00')
    expect(Math.abs(fila!.dueAt!.getTime() - (Date.now() + TRES_DIAS))).toBeLessThan(5 * 60_000)
  })

  it('an order without number keeps orderNumber out of the expected state', async () => {
    const c = candidato('sin-numero', { order_number: null })
    await abrirCasosDelVigilante([c])
    expect((await porLlave(c.llave))?.expectedState).toEqual({ orderId: c.order_id, venueName: 'Sucursal de prueba' })
  })

  it('the same finding twice never duplicates', async () => {
    const c = candidato('dos-veces')
    await abrirCasosDelVigilante([c])
    await expect(abrirCasosDelVigilante([c])).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: c.llave } })).toBe(1)
  })

  it('puts an open case up to date (amount, evidence and key) and never touches one closed meanwhile', async () => {
    const abierto = await casoGuardado('al-dia')
    const cerrado = await casoGuardado('cerrado', { resolvedAt: new Date(), resolution: 'Explicado', resolutionKind: 'EXPLICADO' })

    const r = await abrirCasosDelVigilante([
      candidato('al-dia', {
        caso_abierto: abierto.id,
        llave_abierta: abierto.stripeEventId,
        monto_abierto: '50.00',
        monto: new Prisma.Decimal('80.00'),
        detalle: 'nuevo',
        ultimo_cobro: 'p2',
        llave: `vigilante:${fixture}-orden-al-dia:p2`,
      }),
      candidato('cerrado', {
        caso_abierto: cerrado.id,
        llave_abierta: cerrado.stripeEventId,
        monto_abierto: '50.00',
        monto: new Prisma.Decimal('99.00'),
        ultimo_cobro: 'p9',
      }),
    ])

    expect(r).toEqual({ abiertos: 0, actualizados: 1 })
    const ya = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: abierto.id } })
    expect(ya.amount?.toFixed(2)).toBe('80.00')
    expect(ya.observedState).toEqual({ detalle: 'nuevo', ultimoCobro: 'p2' })
    expect(ya.stripeEventId).toBe(`vigilante:${fixture}-orden-al-dia:p2`)
    expect(ya.dueAt?.getTime()).toBe(abierto.dueAt?.getTime())
    const igual = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: cerrado.id } })
    expect(igual).toEqual(cerrado)
  })

  it('keeps its key when the new evidence already belongs to another case (no unique violation)', async () => {
    await casoGuardado('choque', { stripeEventId: `vigilante:${fixture}-orden-choque:p2`, resolvedAt: new Date() })
    const abierto = await casoGuardado('choque')

    await abrirCasosDelVigilante([
      candidato('choque', {
        caso_abierto: abierto.id,
        llave_abierta: abierto.stripeEventId,
        monto_abierto: '50.00',
        monto: new Prisma.Decimal('70.00'),
        ultimo_cobro: 'p2',
        llave: `vigilante:${fixture}-orden-choque:p2`,
      }),
    ])

    const ya = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: abierto.id } })
    expect(ya.stripeEventId).toBe(abierto.stripeEventId)
    expect(ya.amount?.toFixed(2)).toBe('70.00')
  })

  // Codex r3 #5: A leyó el caso con $50 y la llave de p1; B ya lo movió a $80 con p2. A no puede volver a dejar lo viejo.
  it('an overlapping run cannot overwrite newer evidence (the update requires the key and amount it read)', async () => {
    const movido = await casoGuardado('traslape', {
      stripeEventId: `vigilante:${fixture}-orden-traslape:p2`,
      amount: '80.00',
      observedState: { detalle: 'de B', ultimoCobro: 'p2' },
    })

    const r = await abrirCasosDelVigilante([
      candidato('traslape', {
        caso_abierto: movido.id,
        llave_abierta: `vigilante:${fixture}-orden-traslape:p1`,
        monto_abierto: '50.00',
        monto: new Prisma.Decimal('50.00'),
        detalle: 'de A (vieja)',
        ultimo_cobro: 'p1',
      }),
    ])

    expect(r).toEqual({ abiertos: 0, actualizados: 0 })
    expect(await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: movido.id } })).toEqual(movido)
  })

  it('a new finding whose order already has an open case (opened by another run meanwhile) is not inserted', async () => {
    await casoGuardado('otra-corrida')
    await expect(abrirCasosDelVigilante([candidato('otra-corrida')])).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    expect(
      await prisma.moneyAnomaly.count({
        where: { venueId, expectedState: { path: ['orderId'], equals: `${fixture}-orden-otra-corrida` } },
      }),
    ).toBe(1)
  })
})

/**
 * El recorrido de la promesa sobre tablas reales: la consulta del vigilante (producción) → el escritor → la consulta otra vez.
 * Sólo se escriben las filas de esta sucursal (la consulta lee toda la base desechable).
 */
describe('De punta a punta: un sobrepago real', () => {
  const sucursal = `${fixture}-e2e`

  /** Los casos que la consulta de producción propone para UNA orden (cada prueba siembra la suya). */
  const leer = async (orderId: string) =>
    (await prisma.$queryRawUnsafe<CandidatoDelVigilante[]>(buildWatchdogSql().casos)).filter(c => c.order_id === orderId)

  const abiertosDe = (orderId: string) =>
    prisma.moneyAnomaly.count({ where: { venueId: sucursal, resolvedAt: null, expectedState: { path: ['orderId'], equals: orderId } } })

  const cobrar = (orderId: string, monto: number, haceMin: number) =>
    prisma.payment.create({
      data: {
        venueId: sucursal,
        orderId,
        amount: monto,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: monto,
        createdAt: new Date(Date.now() - haceMin * 60_000),
      },
    })

  /** Una cuenta de $100 cobrada con $150: sobrepago de $50, creada ahora (entra también a la alarma de 24 h). */
  async function sobrepago(): Promise<string> {
    const order = await prisma.order.create({
      data: {
        venueId: sucursal,
        orderNumber: `E2E-${randomUUID()}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        paidAmount: 150,
      },
    })
    await cobrar(order.id, 150, 120)
    return order.id
  }

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: sucursal, name: sucursal, email: `${sucursal}@example.test`, phone: '5500000000' } })
    await prisma.venue.create({
      data: {
        id: sucursal,
        organizationId: sucursal,
        name: 'Sucursal e2e',
        slug: sucursal,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
      },
    })
  })

  afterAll(async () => {
    if (!sucursal) return
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: sucursal } })
    await prisma.payment.deleteMany({ where: { venueId: sucursal } })
    await prisma.order.deleteMany({ where: { venueId: sucursal } })
    await prisma.venue.deleteMany({ where: { id: sucursal } })
    await prisma.organization.deleteMany({ where: { id: sucursal } })
  })

  it('opens 1, a second run keeps 1, the explained evidence stays closed and a NEW payment opens another', async () => {
    const orderId = await sobrepago()
    const primera = await leer(orderId)
    expect(primera).toEqual([expect.objectContaining({ category: 'WATCHDOG_OVERPAYMENT', order_id: orderId, caso_abierto: null })])
    await expect(abrirCasosDelVigilante(primera)).resolves.toEqual({ abiertos: 1, actualizados: 0 })
    // Lo que se escribió es justo lo que la consulta compara: la segunda corrida no tiene nada que hacer.
    expect(await leer(orderId)).toEqual([])

    const [caso] = await prisma.moneyAnomaly.findMany({
      where: { venueId: sucursal, expectedState: { path: ['orderId'], equals: orderId } },
      take: 2,
    })
    expect(caso.amount?.toFixed(2)).toBe('50.00')
    await prisma.moneyAnomaly.update({
      where: { id: caso.id },
      data: { resolvedAt: new Date(), resolution: 'Explicado', resolutionKind: 'EXPLICADO' },
    })
    expect(await leer(orderId)).toEqual([])

    await cobrar(orderId, 30, 60)
    const segunda = await leer(orderId)
    // El excedente es de $80, pero $50 ya los atendió una persona: el caso nuevo es por los $30 que faltan (Codex r3 #3).
    expect(segunda).toEqual([expect.objectContaining({ caso_abierto: null, monto: new Prisma.Decimal('30'), ya_atendido: '50.00' })])
    await abrirCasosDelVigilante(segunda)
    const abiertos = await prisma.moneyAnomaly.findMany({
      where: { venueId: sucursal, resolvedAt: null, expectedState: { path: ['orderId'], equals: orderId } },
      take: 2,
    })
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0].amount?.toFixed(2)).toBe('30.00')
    expect(abiertos[0].observedState).toMatchObject({ yaAtendido: '50.00' })
    // Y la corrida siguiente lo deja igual: lo escrito es justo lo que la consulta compara.
    expect(await leer(orderId)).toEqual([])
  })

  // Codex r4 R4-1: la foto de la corrida vio p1 ($50); antes de escribir entra p2 (y otra corrida ya pudo abrir y cerrar su caso).
  // Bajo el candado se relee el último cobro: la foto vieja no se inserta; la siguiente corrida decide con lo vigente.
  it('🔴 a stale snapshot (its last payment is no longer the latest) is not inserted', async () => {
    const orderId = await sobrepago()
    const foto = await leer(orderId)
    expect(foto).toEqual([expect.objectContaining({ caso_abierto: null })])
    const llaveVieja = foto[0].llave
    await cobrar(orderId, 30, 1)

    await expect(abrirCasosDelVigilante(foto)).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    expect(await porLlave(llaveVieja)).toBeNull()
    expect(await abiertosDe(orderId)).toBe(0)
    // Con la foto nueva sí abre (lo vigente).
    await expect(abrirCasosDelVigilante(await leer(orderId))).resolves.toEqual({ abiertos: 1, actualizados: 0 })
  })

  const devolver = (orderId: string, monto: number, reabierto: number | null) =>
    prisma.payment.create({
      data: {
        venueId: sucursal,
        orderId,
        amount: -monto,
        reopenedAmount: reabierto,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -monto,
      },
    })

  // Codex r5 #3, con «A» (hz:80ad6cb1:D2, founder 14-dic): una devolución que entra después de la foto la vuelve vieja SÓLO si cambió
  // lo reabierto (bajó el exceso). Aquí la devolución reabre los $50: no se inserta nada y la corrida siguiente ya no lo ve.
  it('🔴 a REFUND that reopens money after the snapshot makes it stale: no case is inserted', async () => {
    const orderId = await sobrepago()
    const foto = await leer(orderId)
    expect(foto).toEqual([expect.objectContaining({ caso_abierto: null })])
    await devolver(orderId, 50, 50)

    await expect(abrirCasosDelVigilante(foto)).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    expect(await abiertosDe(orderId)).toBe(0)
    expect(await leer(orderId)).toEqual([])
  })

  // Codex c-r12 #3: SOPORTE mueve a su cuenta correcta un cobro que NO es el último, justo entre la foto y la escritura. El último cobro
  // es el mismo, pero su cuenta ya es otra: la foto vieja no se inserta y la corrida siguiente ve sólo lo que queda.
  it('🔴 a payment moved to another account after the snapshot makes it stale (same last payment, other account)', async () => {
    const orderId = await sobrepago()
    const mal = await cobrar(orderId, 40, 200)
    const foto = await leer(orderId)
    expect(foto).toEqual([expect.objectContaining({ monto: new Prisma.Decimal('90') })])
    const correcta = await prisma.order.create({
      data: {
        venueId: sucursal,
        orderNumber: `E2E-${randomUUID()}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        subtotal: 40,
        taxAmount: 0,
        total: 40,
      },
    })
    await prisma.payment.update({ where: { id: mal.id }, data: { orderId: correcta.id } })

    await expect(abrirCasosDelVigilante(foto)).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    expect(await abiertosDe(orderId)).toBe(0)
    expect(await leer(orderId)).toEqual([expect.objectContaining({ monto: new Prisma.Decimal('50') })])
  })

  // Codex c-r14 #2: lo mismo con un caso YA abierto. La foto lo sube de $50 a $90; antes de guardar, SOPORTE mueve a otra cuenta el
  // cobro de $40. Sin releer, el caso se quedaría en $90 y, si la cuenta ya cuadrara, ninguna corrida lo corregiría.
  it('🔴 an open case is not raised with a snapshot whose account already changed', async () => {
    const orderId = await sobrepago()
    await abrirCasosDelVigilante(await leer(orderId))
    const mal = await cobrar(orderId, 40, 200)
    const foto = await leer(orderId)
    expect(foto).toEqual([expect.objectContaining({ caso_abierto: expect.any(String), monto: new Prisma.Decimal('90') })])
    const correcta = await prisma.order.create({
      data: {
        venueId: sucursal,
        orderNumber: `E2E-${randomUUID()}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        subtotal: 40,
        taxAmount: 0,
        total: 40,
      },
    })
    await prisma.payment.update({ where: { id: mal.id }, data: { orderId: correcta.id } })

    await expect(abrirCasosDelVigilante(foto)).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    const caso = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: foto[0].caso_abierto! } })
    expect(caso.amount?.toFixed(2)).toBe('50.00')
    expect(await leer(orderId)).toEqual([])
  })

  // Una devolución normal (no reabre) no baja el exceso, pero el caso la tiene que decir: la foto de antes no se inserta y la corrida
  // siguiente lo abre por los mismos $50, con lo devuelto en el detalle. Si era el exceso, quien lo revisa lo cierra «Devuelto».
  it('🔴 a REFUND that reopens nothing: the next run opens the case with the same amount and says what was refunded', async () => {
    const orderId = await sobrepago()
    const foto = await leer(orderId)
    await devolver(orderId, 50, null)

    await expect(abrirCasosDelVigilante(foto)).resolves.toEqual({ abiertos: 0, actualizados: 0 })
    const conDevolucion = await leer(orderId)
    expect(conDevolucion).toEqual([expect.objectContaining({ detalle: expect.stringContaining('otras_devoluciones=50.00') })])
    await expect(abrirCasosDelVigilante(conDevolucion)).resolves.toEqual({ abiertos: 1, actualizados: 0 })
    const [caso] = await prisma.moneyAnomaly.findMany({
      where: { venueId: sucursal, resolvedAt: null, expectedState: { path: ['orderId'], equals: orderId } },
      take: 2,
    })
    expect(caso.amount?.toFixed(2)).toBe('50.00')
    expect(await leer(orderId)).toEqual([])
  })

  // Codex r6: una venta sin vale de inventario con una devolución PARCIAL sigue siendo un caso (esa regla no excluye devoluciones).
  it('🔴 a rule that does not exclude refunds (no inventory posting) still opens with a partial REFUND', async () => {
    const orderId = await sobrepago()
    const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId, type: 'REGULAR' }, select: { id: true } })
    await prisma.payment.create({
      data: {
        venueId: sucursal,
        orderId,
        amount: -20,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -20,
      },
    })

    const sinVale: CandidatoDelVigilante = {
      check: 'ORDEN SIN VALE DE INVENTARIO',
      category: 'WATCHDOG_MISSING_INVENTORY_POSTING',
      venue: 'Sucursal e2e',
      venue_id: sucursal,
      order_id: orderId,
      order_number: null,
      detalle: 'via=TPV total=100',
      monto: '100.00',
      ultimo_cobro: cobro.id,
      llave: `vigilante:${orderId}:${cobro.id}`,
      caso_abierto: null,
      llave_abierta: null,
      monto_abierto: null,
      ya_atendido: null,
    }
    await expect(abrirCasosDelVigilante([sinVale])).resolves.toEqual({ abiertos: 1, actualizados: 0 })
    expect(await abiertosDe(orderId)).toBe(1)
  })

  it('🔴 another run holds the lock → no case inserted, alerts still emitted; once free, the same finding opens', async () => {
    const orderId = await sobrepago()
    expect(await leer(orderId)).toHaveLength(1)

    const otraCorrida = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 })
    await otraCorrida.connect()
    try {
      await otraCorrida.query('BEGIN')
      await otraCorrida.query(`SELECT pg_advisory_xact_lock(${CANDADO_DE_LOS_CASOS})`)
      error.mockClear()
      info.mockClear()

      await new MoneyIntegrityWatchdogJob().runNow()

      expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] SOBREPAGO', expect.objectContaining({ orderId }))
      expect(info).toHaveBeenCalledWith(expect.stringContaining('otra corrida'))
      expect(await abiertosDe(orderId)).toBe(0)
    } finally {
      await otraCorrida.query('ROLLBACK')
      await otraCorrida.end()
    }

    // Sólo el vigilante: los detectores de fuentes pueden encontrar filas que otras suites dejaron en esta misma base.
    await expect(abrirCasosPorDetectores(await leer(orderId))).resolves.toEqual(expect.objectContaining({ vigilante: 1 }))
    expect(await abiertosDe(orderId)).toBe(1)
  })

  it('🔴 a case query slower than the statement limit is cancelled: the 🚨 alerts come from the fallback without waiting', async () => {
    const orderId = await sobrepago()
    // Otra conexión toma la tabla de casos: la consulta de casos se queda esperando (la «consulta lenta»); las de las alertas
    // no la tocan. Se suelta 1.5 s después.
    const lenta = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000 })
    await lenta.connect()
    let soltadaEn = 0
    let alertaEn = 0
    error.mockClear()
    error.mockImplementation((mensaje: string, meta?: { orderId?: string }) => {
      if (mensaje === '🚨 [Money watchdog] SOBREPAGO' && meta?.orderId === orderId && !alertaEn) alertaEn = Date.now()
    })
    try {
      await lenta.query('BEGIN')
      await lenta.query('LOCK TABLE "MoneyAnomaly" IN ACCESS EXCLUSIVE MODE')
      const soltar = new Promise<void>(resolve =>
        setTimeout(() => {
          soltadaEn = Date.now()
          void lenta.query('ROLLBACK').then(() => resolve())
        }, 1_500),
      )

      await new MoneyIntegrityWatchdogJob({ limiteDeLaLecturaCompartidaMs: 300 }).runNow()
      await soltar

      expect(alertaEn).toBeGreaterThan(0)
      expect(alertaEn).toBeLessThan(soltadaEn)
      expect(error).toHaveBeenCalledWith(
        '❌ [Casos de dinero] vigilante',
        expect.objectContaining({ error: expect.stringMatching(/statement timeout/) }),
      )
      expect(await abiertosDe(orderId)).toBe(0)
    } finally {
      error.mockReset()
      await lenta.end()
    }
  })
})

describe('abrirCasos', () => {
  it('returns how many it inserted and skips existing keys', async () => {
    const fila = {
      category: 'PRUEBA_ABRIR_CASOS',
      key: `${fixture}:abrir`,
      venueId,
      amount: '12.50',
      expectedState: {},
      observedState: {},
    }
    await expect(abrirCasos(prisma, [fila, { ...fila, key: `${fixture}:abrir-2` }])).resolves.toBe(2)
    await expect(abrirCasos(prisma, [fila])).resolves.toBe(0)
    await expect(abrirCasos(prisma, [])).resolves.toBe(0)
  })

  it('throws on a DB error (callers decide)', async () => {
    await expect(
      abrirCasos(prisma, [
        {
          category: 'PRUEBA_ABRIR_CASOS',
          key: `${fixture}:overflow`,
          venueId,
          amount: '1000000000000',
          expectedState: {},
          observedState: {},
        },
      ]),
    ).rejects.toThrow()
  })
})

describe('Un caso vencido se marca y avisa una vez', () => {
  const ANTIGUO = new Date('2000-01-01T00:00:00Z')

  async function vencido(n: string, data: Partial<Prisma.MoneyAnomalyUncheckedCreateInput> = {}) {
    return prisma.moneyAnomaly.create({
      data: {
        category: 'PRUEBA_VENCIDO',
        stripeEventId: `${fixture}:vencido:${n}`,
        venueId,
        amount: '10.00',
        expectedState: {},
        observedState: {},
        dueAt: ANTIGUO,
        ...data,
      },
    })
  }

  /** Ids que salieron en las líneas 🚨 de vencidos (todas las de esta prueba), con repetición. */
  const avisados = () =>
    error.mock.calls
      .filter(([m]) => m === '🚨 [Money watchdog] Casos de dinero vencidos')
      .flatMap(([, meta]) => (meta.casos as Array<{ id: string }>).map(c => c.id))

  it('no overdue → nothing: not yet due, already escalated or closed are never marked', async () => {
    const aTiempo = await vencido('a-tiempo', { dueAt: new Date(Date.now() + TRES_DIAS) })
    const yaAvisado = await vencido('ya-avisado', { escalatedAt: ANTIGUO })
    const cerrado = await vencido('cerrado', { resolvedAt: new Date(), resolution: 'Explicado' })

    await escalarCasosVencidos()

    const ids = [aTiempo.id, yaAvisado.id, cerrado.id]
    expect(avisados().filter(id => ids.includes(id))).toEqual([])
    const filas = await prisma.moneyAnomaly.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, take: 3 })
    expect(filas.find(f => f.id === aTiempo.id)?.escalatedAt).toBeNull()
    expect(filas.find(f => f.id === yaAvisado.id)?.escalatedAt?.getTime()).toBe(ANTIGUO.getTime())
    expect(filas.find(f => f.id === cerrado.id)?.escalatedAt).toBeNull()
  })

  it('two overdue → both marked, one line (and the next run does not repeat them)', async () => {
    const a = await vencido('uno')
    const b = await vencido('dos')

    await expect(escalarCasosVencidos()).resolves.toBeGreaterThanOrEqual(2)

    const lineas = error.mock.calls.filter(([m]) => m === '🚨 [Money watchdog] Casos de dinero vencidos')
    expect(lineas).toHaveLength(1)
    const casos = lineas[0][1].casos as Array<Record<string, unknown>>
    expect(casos.find(c => c.id === a.id)).toMatchObject({ category: 'PRUEBA_VENCIDO', venueId, amount: '10.00' })
    expect(avisados()).toEqual(expect.arrayContaining([a.id, b.id]))
    const marcados = await prisma.moneyAnomaly.findMany({ where: { id: { in: [a.id, b.id] } }, take: 2 })
    for (const m of marcados) expect(m.escalatedAt).not.toBeNull()

    error.mockClear()
    await escalarCasosVencidos()
    expect(avisados().filter(id => id === a.id || id === b.id)).toEqual([])
  })

  it('two concurrent runs never return the same id (union = all, intersection = ∅)', async () => {
    const mios = await Promise.all(['c1', 'c2', 'c3', 'c4', 'c5', 'c6'].map(n => vencido(n)))
    const ids = mios.map(m => m.id)

    await Promise.all([escalarCasosVencidos(), escalarCasosVencidos()])

    const vistos = avisados().filter(id => ids.includes(id))
    expect([...vistos].sort()).toEqual([...ids].sort())
    expect(new Set(vistos).size).toBe(vistos.length)
  })
})
