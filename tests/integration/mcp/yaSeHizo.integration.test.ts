/**
 * hz:39ee10e9:D6, contra Postgres REAL y con el catálogo, la firma y los permisos de verdad: se pierde la respuesta de algo que movió dinero
 * y el asistente repite la MISMA confirmación. Nunca lo hace otra vez, y además DICE que ya se hizo: si contesta «pide otra vista previa» o
 * «devuelve el cobro», alguien entrega el dinero dos veces.
 *
 * Los pedidos en línea (`online_order_card_refund`) se prueban igual en `online-ordering/card-refund.integration.test.ts`.
 */
import type { McpScope } from '@/mcp/scope'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { registerGiftCardTools } from '@/mcp/tools/giftCards'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { logAction } from '@/services/dashboard/activity-log.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import prisma from '@/utils/prismaClient'
import { conectarPorElCatalogo, masTarde } from '@tests/__helpers__/mcp-por-el-catalogo'
import { crearNegocioDePrueba, limpiarNegocioDePrueba, sembrarVentaDeTarjetas } from '../giftCards/sembrarTarjetasDeRegalo'

jest.setTimeout(60000)

let n: Awaited<ReturnType<typeof crearNegocioDePrueba>>
let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  n = await crearNegocioDePrueba('d6-ya-se-hizo')
  await prisma.venue.update({ where: { id: n.venueId }, data: { seatCapExempt: true } })
  const corePermissions = ['payments:refund', 'giftCards:manage', 'creditPacks:redeem']
  const scope = {
    staffId: n.staffId,
    activeOrg: n.organizationId,
    scopes: ['mcp:read', 'mcp:write'],
    allowedVenueIds: [n.venueId],
    perVenueAccess: new Map([[n.venueId, { corePermissions }]]),
  } as unknown as McpScope
  c = await conectarPorElCatalogo(s => {
    registerPaymentTools(s, scope)
    registerGiftCardTools(s, scope)
    registerCreditPackTools(s, scope)
  }, scope)
})
afterAll(async () => {
  await c?.close()
  if (!n) return
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId: n.venueId } })
  await prisma.creditTransaction.deleteMany({ where: { venueId: n.venueId } })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: n.venueId } } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId: n.venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId: n.venueId } })
  await prisma.mcpConfirmationReceipt.deleteMany({ where: { orgId: n.organizationId } })
  await limpiarNegocioDePrueba(n.venueId)
})

/** Vista previa y su confirmación, para mandarla las veces que haga falta. */
async function vistaPrevia(herramienta: string, args: Record<string, unknown>) {
  const vista = await c.call(herramienta, { venueId: n.venueId, ...args })
  expect(vista).toMatchObject({ requiresConfirmation: true })
  return () => c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
}
const devueltos = (orderId: string) => prisma.payment.count({ where: { orderId, type: 'REFUND' } })

/** Una venta de $500 en efectivo, de un solo producto. */
async function ventaEnEfectivo() {
  const order = await prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `D6-${Math.random().toString(36).slice(2, 10)}`,
      type: 'TAKEOUT',
      source: 'POS',
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      subtotal: 500,
      taxAmount: 0,
      total: 500,
      paidAmount: 500,
      items: { create: { productName: 'Playera', quantity: 1, unitPrice: 500, taxAmount: 0, total: 500 } },
      payments: {
        create: {
          venueId: n.venueId,
          amount: 500,
          tipAmount: 0,
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REGULAR',
          splitType: 'FULLPAYMENT',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 500,
          processedById: n.staffId,
        },
      },
    },
    include: { items: true, payments: true },
  })
  return { orderId: order.id, orderItemId: order.items[0].id, paymentId: order.payments[0].id }
}
type Venta = Awaited<ReturnType<typeof ventaEnEfectivo>>

describe.each<[string, (v: Venta, llave: string) => Record<string, unknown>]>([
  ['issue_refund', (v, llave) => ({ paymentId: v.paymentId, idempotencyKey: llave, amount: 500, reason: 'accidental_charge' })],
  [
    'refund_order_items',
    (v, llave) => ({
      paymentId: v.paymentId,
      idempotencyKey: llave,
      items: [{ orderItemId: v.orderItemId, quantity: 1 }],
      reason: 'returned_goods',
    }),
  ],
])('%s: repetir la confirmación', (herramienta, pedir) => {
  it.each([0, 11])('a los %i min (vencen a los 10), dice que ya estaba y no devuelve otra vez', async minutos => {
    const venta = await ventaEnEfectivo()
    const confirmar = await vistaPrevia(herramienta, pedir(venta, `llave-${herramienta}-${minutos}`))
    const hecha = await confirmar()
    expect(hecha).toMatchObject({ ok: true })
    expect(await masTarde(minutos, confirmar)).toEqual({
      ...hecha,
      alreadyRecorded: true,
      message: expect.stringMatching(
        /ya estaba registrada: no la registres otra vez.*Si todavía no se le da el dinero al cliente, falta entregárselo/,
      ),
    })
    // El dueño lee la bitácora: la repetición va marcada, para que no parezcan dos devoluciones.
    const anotadas = jest
      .mocked(logAction)
      .mock.calls.map(([a]) => a.data as { originalPaymentId?: string; source?: string; replay?: boolean })
      .filter(d => d?.source === 'customer-mcp' && d.originalPaymentId === venta.paymentId)
    expect(anotadas.map(d => d.replay ?? false)).toEqual([false, true])
    expect(await devueltos(venta.orderId)).toBe(1)
  })

  it('ya vencida, si no llegó a devolver, dice que venció y no devuelve nada', async () => {
    const venta = await ventaEnEfectivo()
    const confirmar = await vistaPrevia(herramienta, pedir(venta, `llave-${herramienta}-sin-hacer`))
    expect(await masTarde(11, confirmar)).toMatchObject({
      ok: false,
      needsInput: true,
      code: 'CONFIRMATION_EXPIRED',
      error: expect.stringContaining('venció'),
    })
    expect(await devueltos(venta.orderId)).toBe(0)
  })
})

describe('cancel_gift_card_sale: repetir la confirmación', () => {
  const vender = () => sembrarVentaDeTarjetas({ ...n, montos: [500], metodo: 'CASH' })
  const iniciar = async (orderId: string, llave: string) => {
    const { orderNumber } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    return vistaPrevia('cancel_gift_card_sale', { saleFolio: orderNumber, action: 'start', idempotencyKey: llave })
  }

  it('con la devolución ya registrada, lo dice y no manda registrar otra; que se haya entregado no le consta (Codex r2 #5)', async () => {
    const venta = await vender()
    const confirmar = await iniciar(venta.orderId, 'llave-regalo-devuelta')
    expect((await confirmar()).nextStep).toContain('Devuelve el cobro')
    await issueRefund({
      venueId: n.venueId,
      paymentId: venta.pagos[0].id,
      amount: 50000,
      reason: 'CANCELLED_ORDER',
      staffId: n.staffId,
    })
    const repetida = await confirmar()
    expect(repetida).toMatchObject({
      ok: true,
      blockedCards: 0,
      alreadyCancelled: true,
      note: expect.stringMatching(/ya está registrada: no registres otra.*comprueba/),
    })
    expect(repetida.nextStep).toBeUndefined()
  })

  it('pagada en dos cobros: con uno devuelto las tarjetas ya no sirven, pero falta el otro y lo sigue pidiendo (Codex r1 #2)', async () => {
    const venta = await sembrarVentaDeTarjetas({ ...n, montos: [500], cobros: [300, 200], metodo: 'CASH' })
    const confirmar = await iniciar(venta.orderId, 'llave-regalo-dos-cobros')
    await confirmar()
    const devolver = (i: number, amount: number) =>
      issueRefund({ venueId: n.venueId, paymentId: venta.pagos[i].id, amount, reason: 'CANCELLED_ORDER', staffId: n.staffId })
    await devolver(0, 30000)
    const falta = await confirmar()
    expect(falta).toMatchObject({ ok: true, nextStep: expect.stringContaining('Devuelve el cobro') })
    expect(falta.alreadyCancelled).toBeUndefined()
    await devolver(1, 20000)
    expect(await confirmar()).toMatchObject({ ok: true, alreadyCancelled: true })
  })

  it('con un cobro de la terminal sin registrar no da nada por devuelto: manda revisarlo (Codex r2 #2)', async () => {
    const venta = await vender()
    const confirmar = await iniciar(venta.orderId, 'llave-regalo-terminal')
    await confirmar()
    // La terminal lo aprobó y su cobro no llegó; mientras, se cobró en efectivo y eso es lo que se devuelve.
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId: `d6-sin-registrar-${venta.orderId}`,
        venueId: n.venueId,
        orderId: venta.orderId,
        terminalId: 'd6-terminal',
        amountCents: 50000,
        status: 'COMPLETED',
        expiresAt: new Date(),
      },
    })
    await issueRefund({ venueId: n.venueId, paymentId: venta.pagos[0].id, amount: 50000, reason: 'CANCELLED_ORDER', staffId: n.staffId })
    const repetida = await confirmar()
    expect(repetida).toMatchObject({ ok: true, nextStep: expect.stringContaining('la terminal') })
    expect(repetida.nextStep).toContain('sin registrar')
    expect(repetida.alreadyCancelled).toBeUndefined()
  })

  it('mientras falta devolverlo, lo sigue pidiendo', async () => {
    const venta = await vender()
    const confirmar = await iniciar(venta.orderId, 'llave-regalo-en-curso')
    await confirmar()
    const repetida = await confirmar()
    expect(repetida).toMatchObject({ ok: true, blockedCards: 0, nextStep: expect.stringContaining('Devuelve el cobro') })
    expect(repetida.alreadyCancelled).toBeUndefined()
  })
})

it('redeem_credit: aunque ya haya otra clienta que se llame igual, dice que el canje ya estaba hecho', async () => {
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Clases', slug: 'clases' } })
  const yoga = await prisma.product.create({
    data: { venueId: n.venueId, sku: 'YOGA', name: 'Yoga', type: 'CLASS', categoryId, price: 200 },
  })
  const pack = await prisma.creditPack.create({
    data: {
      venueId: n.venueId,
      name: '10 clases',
      price: 2000,
      validityDays: 30,
      items: { create: [{ productId: yoga.id, quantity: 10 }] },
    },
  })
  const ana = await prisma.customer.create({ data: { venueId: n.venueId, firstName: 'Ana' } })
  const { id: vendedora } = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: n.venueId, staffId: n.staffId } })
  await sellPackInPerson(n.venueId, pack.id, ana.id, vendedora)

  const confirmar = await vistaPrevia('redeem_credit', { search: 'Ana' })
  const { redeemed } = await confirmar()
  expect(redeemed).toMatchObject({ customer: 'Ana', remaining: 9 })
  await prisma.customer.create({ data: { venueId: n.venueId, firstName: 'Ana', lastName: 'Pérez' } })
  expect(await confirmar()).toMatchObject({ ok: true, alreadyRedeemed: true, redeemed })
})
