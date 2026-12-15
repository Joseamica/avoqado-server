/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 13: la regla del dinero del paquete y su caso (diseño §3.3).
 *
 * Lo apartado sale de la cuenta y de la compra de cada renglón (no del caso `CREDIT_PACK_LINE_HELD`), menos lo devuelto de ese
 * renglón por renglones. El caso `CREDIT_PACK_UNBACKED` es uno por cuenta y sale de los números: se abre, se cierra y se reabre en
 * la MISMA fila por su llave.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import {
  apartadoDelPaqueteEnTx,
  CREDIT_PACK_UNBACKED,
  estadoDelPaqueteEnTx,
  llaveDelCasoDelPaquete,
  recalcularCasoDelPaqueteEnTx,
} from '@/services/creditPacks/paqueteEnElFolio'

jest.setTimeout(60_000)

const run = cuid()
let venueId: string
let orgId: string
let staffId: string
let clienta: string
let packId: string
let shakeId: string

const D = (n: number | string) => new Prisma.Decimal(n)
const DIA = 24 * 60 * 60 * 1000

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: run, slug: `${run}-regla`, status: 'LIVE_DEMO', timezone: 'America/Mexico_City' },
    })
  ).id
  staffId = (
    await prisma.staff.create({
      data: { email: `${run}-staff@example.test`, firstName: 'Caja', lastName: 'D18', venues: { create: { venueId, role: 'MANAGER' } } },
    })
  ).id
  clienta = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Tienda', slug: `tienda-${run}` } })
  shakeId = (await prisma.product.create({ data: { venueId, sku: `SH-${run}`, name: 'Shake', categoryId: categoria.id, price: D(100) } }))
    .id
  const yoga = (
    await prisma.product.create({
      data: { venueId, sku: `YO-${run}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: D(200) },
    })
  ).id
  packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: D(1000), validityDays: 30, items: { create: [{ productId: yoga, quantity: 10 }] } },
    })
  ).id
})

afterAll(async () => {
  const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
  await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
  await step(() => prisma.folioPackAbsorption.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.payment.deleteMany({ where: { venueId } }))
  await step(() => prisma.order.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

/** Una cuenta con un renglón de paquete de $1,000 (sin producto, como la tienda) y, si se pide, un shake de $100. */
async function cuentaConPaquete(o: { pagada?: boolean; compra?: 'ACTIVE' | 'REFUNDED'; shake?: boolean; paquete?: boolean } = {}) {
  const paquete = o.paquete !== false
  const total = (paquete ? 1000 : 0) + (o.shake ? 100 : 0)
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: cuid(),
      source: 'WEB',
      originSystem: 'AVOQADO',
      customerId: clienta,
      subtotal: D(total),
      taxAmount: D(0),
      total: D(total),
      remainingBalance: D(o.pagada ? 0 : total),
      createdById: staffId,
      status: o.pagada ? 'COMPLETED' : 'PENDING',
      paymentStatus: o.pagada ? 'PAID' : 'PENDING',
    },
  })
  let linea: string | null = null
  if (paquete) {
    linea = (
      await prisma.orderItem.create({
        data: {
          orderId: orden.id,
          productId: null,
          productName: '10 clases',
          quantity: 1,
          unitPrice: D(1000),
          taxAmount: D(0),
          total: D(1000),
          sequence: 0,
          creditPackId: packId,
        },
      })
    ).id
  }
  if (o.shake) {
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productId: shakeId,
        productName: 'Shake',
        quantity: 1,
        unitPrice: D(100),
        taxAmount: D(0),
        total: D(100),
        sequence: 1,
      },
    })
  }
  if (o.pagada) await movimiento(orden.id, total)
  if (o.compra && linea) {
    await prisma.creditPackPurchase.create({
      data: { venueId, customerId: clienta, creditPackId: packId, amountPaid: D(1000), orderItemId: linea, status: o.compra },
    })
  }
  return { orderId: orden.id, linea, folio: orden.orderNumber }
}

/** Un cobro (positivo) o una devolución (negativa), COMPLETED; una devolución puede nombrar renglones (`refundedItems`). */
async function movimiento(
  orderId: string,
  pesos: number,
  refundedItems?: Array<{ orderItemId: string; amountCents: number }>,
  status: 'COMPLETED' | 'PENDING' | 'FAILED' = 'COMPLETED',
) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: D(pesos),
      tipAmount: D(0),
      method: 'CASH',
      source: pesos < 0 ? 'OTHER' : 'POS',
      status,
      type: pesos < 0 ? 'REFUND' : 'REGULAR',
      feePercentage: D(0),
      feeAmount: D(0),
      netAmount: D(pesos),
      ...(refundedItems ? { processorData: { refundedItems } } : {}),
    },
  })
}

const enTx = <T>(orderId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
  prisma.$transaction(async tx => {
    await lockExistingOrderForPayment(tx, { venueId, orderId })
    return fn(tx)
  })
const apartado = (orderId: string) => enTx(orderId, tx => apartadoDelPaqueteEnTx(tx, { venueId, orderId }))
const recalcular = (orderId: string, staff?: string) =>
  enTx(orderId, tx => recalcularCasoDelPaqueteEnTx(tx, { venueId, orderId, motivo: 'prueba', staffId: staff }))
const casoDe = (orderId: string) =>
  prisma.moneyAnomaly.findMany({ where: { stripeEventId: llaveDelCasoDelPaquete(orderId), category: CREDIT_PACK_UNBACKED }, take: 5 })

describe('lo apartado de una cuenta', () => {
  it('apartado: entregado 100000; compra REFUNDED 0; folio sin pagar 0; renglón retenido cuenta', async () => {
    const entregado = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE' })
    expect(await apartado(entregado.orderId)).toEqual({
      apartadoCents: 100000,
      renglones: [
        {
          orderItemId: entregado.linea,
          name: '10 clases',
          totalCents: 100000,
          devueltoPorLaPuertaCents: 0,
          compra: { id: expect.any(String), status: 'ACTIVE' },
          retenido: false,
        },
      ],
    })

    const devuelta = await cuentaConPaquete({ pagada: true, compra: 'REFUNDED' })
    expect((await apartado(devuelta.orderId)).apartadoCents).toBe(0)

    const sinPagar = await cuentaConPaquete({ pagada: false })
    const a = await apartado(sinPagar.orderId)
    expect(a.apartadoCents).toBe(0)
    expect(a.renglones[0]).toMatchObject({ compra: null, retenido: false })

    // Pagada sin compra = retenido, deducido de la cuenta y la compra: aparta aunque no exista (o se haya cerrado) su caso HELD.
    const retenido = await cuentaConPaquete({ pagada: true })
    expect(await apartado(retenido.orderId)).toMatchObject({ apartadoCents: 100000, renglones: [{ compra: null, retenido: true }] })
  })

  it('lo devuelto de un renglón por renglones baja lo apartado; una devolución por importe, no', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE', shake: true })
    await movimiento(c.orderId, -300, [{ orderItemId: c.linea!, amountCents: 30000 }])
    await movimiento(c.orderId, -50) // por importe: no nombra renglones
    expect(await apartado(c.orderId)).toMatchObject({ apartadoCents: 70000, renglones: [{ devueltoPorLaPuertaCents: 30000 }] })
  })

  it.each(['CANCELLED', 'DELETED'] as const)(
    'un folio %s que dice PAID, con el renglón sin compra, no aparta y nunca abre «Paquete sin respaldo»',
    async status => {
      const c = await cuentaConPaquete({ pagada: true, shake: true })
      await prisma.order.update({ where: { id: c.orderId }, data: { status } })
      await movimiento(c.orderId, -1100) // ni con todo el dinero devuelto
      expect(await apartado(c.orderId)).toMatchObject({ apartadoCents: 0, renglones: [{ compra: null, retenido: false }] })
      expect(await enTx(c.orderId, tx => estadoDelPaqueteEnTx(tx, { venueId, orderId: c.orderId }))).toMatchObject({
        apartadoCents: 0,
        rota: false,
      })
      expect(await recalcular(c.orderId)).toBe('SIN_CAMBIO')
      expect(await casoDe(c.orderId)).toHaveLength(0)
    },
  )

  it('una compra viva sigue apartando su renglón aunque la cuenta ya no esté PAID', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE' })
    await prisma.order.update({ where: { id: c.orderId }, data: { paymentStatus: 'PARTIAL' } })
    expect(await apartado(c.orderId)).toMatchObject({ apartadoCents: 100000, renglones: [{ retenido: false }] })
  })

  it('una devolución PENDING o FAILED que nombra el renglón no baja lo apartado (ni lo conservado)', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE' })
    await movimiento(c.orderId, -300, [{ orderItemId: c.linea!, amountCents: 30000 }], 'PENDING')
    await movimiento(c.orderId, -200, [{ orderItemId: c.linea!, amountCents: 20000 }], 'FAILED')
    expect(await apartado(c.orderId)).toMatchObject({ apartadoCents: 100000, renglones: [{ devueltoPorLaPuertaCents: 0 }] })
    expect(await enTx(c.orderId, tx => estadoDelPaqueteEnTx(tx, { venueId, orderId: c.orderId }))).toMatchObject({
      conservadoVentaCents: 100000,
      rota: false,
    })
  })
})

describe('el caso de la cuenta (`CREDIT_PACK_UNBACKED`)', () => {
  it('un caso abierto cuyo faltante crece actualiza su monto y conserva su plazo y su escalado', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE', shake: true })
    await movimiento(c.orderId, -1000)
    expect(await recalcular(c.orderId)).toBe('ABIERTO')
    const [abierto] = await casoDe(c.orderId)
    const plazo = new Date(Date.now() - DIA)
    const escalado = new Date(Date.now() - 1000)
    await prisma.moneyAnomaly.update({ where: { id: abierto.id }, data: { dueAt: plazo, escalatedAt: escalado } })
    await movimiento(c.orderId, -50)
    expect(await recalcular(c.orderId)).toBe('SIN_CAMBIO')
    const filas = await casoDe(c.orderId)
    expect(filas).toHaveLength(1)
    expect(filas[0]).toMatchObject({ id: abierto.id, resolvedAt: null, dueAt: plazo, escalatedAt: escalado })
    expect(filas[0].amount!.toFixed(2)).toBe('950.00')
    expect(filas[0].expectedState).toMatchObject({ conservadoVentaCents: 5000, apartadoCents: 100000 })
  })

  it('el caso se abre con su llave y el faltante; se cierra al alcanzar; se reabre la MISMA fila con plazo nuevo, sin escalado y con historial', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE', shake: true })
    // En regla: no hay nada que abrir.
    expect(await recalcular(c.orderId)).toBe('SIN_CAMBIO')
    expect(await casoDe(c.orderId)).toHaveLength(0)

    // La terminal devolvió $1,000 del folio de $1,100: al paquete le faltan $900.
    await movimiento(c.orderId, -1000)
    const antes = Date.now()
    expect(await recalcular(c.orderId)).toBe('ABIERTO')
    const [abierto] = await casoDe(c.orderId)
    expect(abierto).toMatchObject({
      venueId,
      resolvedAt: null,
      expectedState: {
        venueId,
        orderId: c.orderId,
        folio: c.folio,
        conservadoVentaCents: 10000,
        apartadoCents: 100000,
        absorbidoCents: 0,
      },
    })
    expect(abierto.amount!.toFixed(2)).toBe('900.00')
    expect(abierto.dueAt!.getTime()).toBeGreaterThan(antes + 2.9 * DIA)
    expect(await recalcular(c.orderId)).toBe('SIN_CAMBIO')

    // El negocio absorbe los $900: alcanza y se cierra con quien lo decidió.
    await prisma.folioPackAbsorption.create({
      data: { venueId, orderId: c.orderId, absorbedCents: 90000, faltanteVistoCents: 90000, staffId },
    })
    expect(await recalcular(c.orderId, staffId)).toBe('CERRADO')
    const [cerrado] = await casoDe(c.orderId)
    expect(cerrado).toMatchObject({ id: abierto.id, resolvedBy: staffId, resolutionKind: 'EXPLICADO', resolution: 'prueba' })
    expect(cerrado.resolvedAt).not.toBeNull()
    expect(await recalcular(c.orderId)).toBe('SIN_CAMBIO')

    // Ya había vencido y escalado antes de cerrarse; luego la terminal devuelve $50 más: se reabre la MISMA fila.
    await prisma.moneyAnomaly.update({ where: { id: abierto.id }, data: { dueAt: new Date(antes - DIA), escalatedAt: new Date(antes) } })
    await movimiento(c.orderId, -50)
    expect(await recalcular(c.orderId)).toBe('REABIERTO')
    const filas = await casoDe(c.orderId)
    expect(filas).toHaveLength(1)
    const [reabierto] = filas
    expect(reabierto).toMatchObject({
      id: abierto.id,
      resolvedAt: null,
      resolution: null,
      resolvedBy: null,
      resolutionKind: null,
      escalatedAt: null,
      expectedState: { conservadoVentaCents: 5000, apartadoCents: 100000, absorbidoCents: 90000 },
    })
    expect(reabierto.amount!.toFixed(2)).toBe('50.00')
    expect(reabierto.dueAt!.getTime()).toBeGreaterThan(antes + 2.9 * DIA)
    expect((reabierto.observedState as { historial: unknown[] }).historial).toEqual([
      expect.objectContaining({ resolvedBy: staffId, resolutionKind: 'EXPLICADO', resolution: 'prueba', resolvedAt: expect.any(String) }),
    ])
  })

  it('una cuenta sin paquete: estadoDelPaqueteEnTx = null y recalcular = NO_APLICA', async () => {
    const c = await cuentaConPaquete({ pagada: true, shake: true, paquete: false })
    await movimiento(c.orderId, -100)
    expect(await enTx(c.orderId, tx => estadoDelPaqueteEnTx(tx, { venueId, orderId: c.orderId }))).toBeNull()
    expect(await recalcular(c.orderId)).toBe('NO_APLICA')
    expect(await casoDe(c.orderId)).toHaveLength(0)
  })

  it('el estado trae la regla con los números de la cuenta', async () => {
    const c = await cuentaConPaquete({ pagada: true, compra: 'ACTIVE', shake: true })
    expect(await enTx(c.orderId, tx => estadoDelPaqueteEnTx(tx, { venueId, orderId: c.orderId }))).toMatchObject({
      conservadoVentaCents: 110000,
      apartadoCents: 100000,
      absorbidoCents: 0,
      pideCents: 100000,
      topeCents: 10000,
      rota: false,
      faltanteCents: 0,
    })
  })
})
