/**
 * hz:39ee10e9:D7, contra Postgres REAL y con el catálogo, la firma y los permisos de verdad: confirmar tal cual lo que devolvió la vista
 * previa termina el trabajo. Antes, desconectar Rappi y devolver productos volvían a pedir la vista previa sin fin. Sólo se simula la red de
 * Rappi.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects=integration --runInBand --testPathPattern "mcp/confirmarTalCual" --ci
 */
import prisma from '@/utils/prismaClient'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { registerDeliveryChannelTools } from '@/mcp/tools/deliveryChannels'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { marcarDevolucionEnTerminal, olvidarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'
import { rappiAdapter } from '@/services/delivery-channels/providers/rappi/rappi.adapter'
import { createExchange } from '@/services/exchanges/exchange.service'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  type MundoComisiones,
  orden,
} from '../commission/_mundoComisiones'
import { seedClothingSale } from '../exchanges/seedExchange'

let m: MundoComisiones
let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>

beforeAll(async () => {
  asegurarBaseDePrueba()
  m = await crearMundoComisiones('confirmar-tal-cual')
  await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } })
  await prisma.staffOrganization.create({ data: { staffId: m.owner, organizationId: m.orgId, role: 'OWNER', isPrimary: true } })
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  c = await conectarPorElCatalogo(s => {
    registerDeliveryChannelTools(s, scope)
    registerPaymentTools(s, scope)
  }, scope)
})
afterAll(async () => {
  await c?.close()
  jest.restoreAllMocks()
  if (m) {
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId: m.venueId } })
    await prisma.staffOrganization.deleteMany({ where: { organizationId: m.orgId } })
  }
  await borrarMundoComisiones(m)
})

/** Lo que hace un asistente obediente: vista previa y, con el visto bueno, sus `confirmationArguments` con el token. */
async function confirmarTalCual(herramienta: string, args: Record<string, unknown>) {
  const vista = await c.call(herramienta, args)
  const confirmar = () => c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
  return { vista, resultado: await confirmar(), confirmar }
}

it('🔴 desconectar Rappi: queda desconectada y Rappi recibe el aviso una vez', async () => {
  const aviso = jest.spyOn(rappiAdapter, 'notifyIntegrationStatus').mockResolvedValue({ ok: true, status: 200, raw: '{}' })
  const { id: linkId } = await prisma.deliveryChannelLink.create({
    data: {
      venueId: m.venueId,
      provider: 'RAPPI',
      externalLocationId: `t-${m.key}`,
      externalAccountId: 'Tienda QA',
      webhookSecret: 'x',
      status: 'ACTIVE',
      config: {},
    },
  })
  const { resultado } = await confirmarTalCual('rappi_disconnect', { venueId: m.venueId, linkId })

  expect(resultado).toMatchObject({ ok: true, estado: 'DISABLED' })
  expect((await prisma.deliveryChannelLink.findUniqueOrThrow({ where: { id: linkId } })).status).toBe('DISABLED')
  expect(aviso).toHaveBeenCalledTimes(1)
})

it('🔴 devolver un producto pagado en dos cobros: sale cada peso de donde se vio, y repetir no devuelve otra vez', async () => {
  const orderId = await orden(m, { subtotal: 800, renglones: [{ precio: 800, categoryId: await categoria(m) }] })
  const [efectivo, transferencia] = [await cobro(m, orderId, 300, {}), await cobro(m, orderId, 500, {})]
  await prisma.payment.update({ where: { id: transferencia }, data: { method: 'BANK_TRANSFER' } })
  const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
  const devuelto = async () =>
    (await prisma.payment.findMany({ where: { orderId, type: 'REFUND' }, orderBy: { amount: 'desc' }, take: 10 })).map(p => [
      p.method,
      Number(p.amount),
    ])

  const { vista, resultado, confirmar } = await confirmarTalCual('refund_order_items', {
    venueId: m.venueId,
    paymentId: efectivo,
    idempotencyKey: 'llave-tal-cual-0001',
    items: [{ orderItemId, quantity: 1 }],
    reason: 'returned_goods',
  })

  expect(vista.preview.total).toBe(800)
  expect(resultado).toMatchObject({ ok: true })
  const esperado = [
    ['CASH', -300],
    ['BANK_TRANSFER', -500],
  ]
  expect(await devuelto()).toEqual(esperado)

  await confirmar()
  expect(await devuelto()).toEqual(esperado)
})

const porTerminal = (originalPaymentId: string) =>
  recordRefund(
    m.venueId,
    {
      venueId: m.venueId,
      originalPaymentId,
      amount: 50000,
      reason: 'CUSTOMER_REQUEST',
      isPartialRefund: false,
      currency: 'MXN',
      idempotencyKey: `${m.key}-terminal`,
    } as never,
    m.owner,
  )
const porImporte = (_tarjeta: string, paymentId: string) =>
  issueRefund({ venueId: m.venueId, paymentId, amount: 50000, reason: 'OTHER', staffId: m.owner, idempotencyKey: `${m.key}-importe` })

// Codex r1 #1. En los dos casos las `parts` salen iguales: sólo la lista de devoluciones de la cuenta lo distingue.
it.each([
  ['la terminal, a la tarjeta', porTerminal],
  ['la caja, por importe en efectivo', porImporte],
])('🔴 si %s ya devolvió ese dinero DESPUÉS de la vista previa, confirmar no lo devuelve otra vez', async (nombre, devolverEnMedio) => {
  const general = await categoria(m)
  const orderId = await orden(m, { subtotal: 1700, renglones: [500, 1200].map(precio => ({ precio, categoryId: general })) })
  const [efectivo, tarjeta] = [await cobro(m, orderId, 1200, {}), await cobro(m, orderId, 500, {})]
  await prisma.payment.update({ where: { id: tarjeta }, data: { method: 'CREDIT_CARD', source: 'TPV', maskedPan: '411111******4242' } })
  const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId, unitPrice: 500 } })
  const pedido = {
    venueId: m.venueId,
    paymentId: efectivo,
    idempotencyKey: `llave-en-medio-${nombre.length}`,
    items: [{ orderItemId, quantity: 1 }],
    reason: 'returned_goods',
  }
  const confirmar = (v: any) =>
    c.call('refund_order_items', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })

  const vista = await c.call('refund_order_items', pedido)
  expect(vista.preview.total).toBe(500)
  await devolverEnMedio(tarjeta, efectivo)

  expect(await confirmar(vista)).toMatchObject({ ok: false, code: 'PACK_NEW_REFUND' })
  expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(1)

  // Con otra vista previa, que ya la vio, sí se puede devolver (era por otra cosa).
  const otra = await c.call('refund_order_items', pedido)
  expect(otra.parts).toEqual(vista.parts)
  expect(await confirmar(otra)).toMatchObject({ ok: true })
})

// Codex r2 #1: la terminal devuelve al banco ANTES de avisar; en ese rato la lista de devoluciones todavía sale igual.
it('🔴 mientras la terminal está devolviendo un cobro de esa cuenta, confirmar no devuelve', async () => {
  const general = await categoria(m)
  const orderId = await orden(m, { subtotal: 1700, renglones: [500, 1200].map(precio => ({ precio, categoryId: general })) })
  const [efectivo, tarjeta] = [await cobro(m, orderId, 1200, {}), await cobro(m, orderId, 500, {})]
  const { id: orderItemId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId, unitPrice: 500 } })
  marcarDevolucionEnTerminal(tarjeta)
  const { resultado, confirmar } = await confirmarTalCual('refund_order_items', {
    venueId: m.venueId,
    paymentId: efectivo,
    idempotencyKey: 'llave-terminal-abierta',
    items: [{ orderItemId, quantity: 1 }],
    reason: 'returned_goods',
  })
  expect(resultado).toMatchObject({ ok: false, code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
  expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(0)

  olvidarDevolucionEnTerminal(tarjeta)
  expect(await confirmar()).toMatchObject({ ok: true })
})

/** hz:9bf53679:D4: un cobro de $1,000 en efectivo y otro de $500 por transferencia, en la misma cuenta. */
async function cuentaDeDosCobros() {
  const orderId = await orden(m, { subtotal: 1500, renglones: [{ precio: 1500, categoryId: await categoria(m) }] })
  const [efectivo, otro] = [await cobro(m, orderId, 1000, {}), await cobro(m, orderId, 500, {})]
  await prisma.payment.update({ where: { id: otro }, data: { method: 'BANK_TRANSFER' } })
  return { orderId, efectivo, otro }
}
const pedirPorImporte = (paymentId: string, llave: string) => ({
  venueId: m.venueId,
  paymentId,
  idempotencyKey: llave,
  amount: 500,
  reason: 'accidental_charge',
})
const enLaCaja = (paymentId: string, llave: string) =>
  issueRefund({ venueId: m.venueId, paymentId, amount: 50000, reason: 'OTHER', staffId: m.owner, idempotencyKey: `${m.key}-${llave}` })

type Cuenta = Awaited<ReturnType<typeof cuentaDeDosCobros>>
it.each<[string, string, (c: Cuenta) => Promise<unknown>]>([
  ['otra caja, del mismo cobro', 'mismo', ({ efectivo }) => enLaCaja(efectivo, 'mismo')],
  ['otra caja, de otro cobro de la cuenta', 'otro', ({ otro }) => enLaCaja(otro, 'otro')],
  [
    'la terminal, a una tarjeta de la cuenta',
    'terminal',
    async ({ otro }) => {
      await prisma.payment.update({ where: { id: otro }, data: { method: 'CREDIT_CARD', source: 'TPV', maskedPan: '411111******4242' } })
      await recordRefund(
        m.venueId,
        {
          venueId: m.venueId,
          originalPaymentId: otro,
          amount: 50000,
          reason: 'CUSTOMER_REQUEST',
          isPartialRefund: false,
          currency: 'MXN',
          idempotencyKey: `${m.key}-terminal-por-importe`,
        } as never,
        m.owner,
      )
    },
  ],
])(
  '🔴 reembolso por importe: si %s ya devolvió DESPUÉS de la vista previa, confirmar no lo paga otra vez',
  async (_quien, clave, enMedio) => {
    const cuenta = await cuentaDeDosCobros()
    const pedido = pedirPorImporte(cuenta.efectivo, `llave-importe-${clave}`)
    const confirmar = (v: any) =>
      c.call('issue_refund', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
    const conLaLlave = () => prisma.payment.count({ where: { venueId: m.venueId, idempotencyKey: pedido.idempotencyKey } })

    const vista = await c.call('issue_refund', pedido)
    expect(vista).toMatchObject({ requiresConfirmation: true, devolucionesVistas: [] })
    await enMedio(cuenta)

    expect(await confirmar(vista)).toMatchObject({ ok: false, code: 'PACK_NEW_REFUND' })
    expect(await conLaLlave()).toBe(0)

    // Con otra vista previa, que ya la vio, sí se puede devolver (era por otra cosa); y repetir contesta la misma.
    const otra = await c.call('issue_refund', pedido)
    expect(otra.devolucionesVistas).toHaveLength(1)
    const hecho = await confirmar(otra)
    expect(hecho).toMatchObject({ ok: true, refund: { amount: 500 } })
    expect(await confirmar(otra)).toMatchObject({ ok: true, refund: { refundId: hecho.refund.refundId } })
    expect(await conLaLlave()).toBe(1)
  },
)

it('🔴 reembolso por importe: mientras la terminal está devolviendo una tarjeta de esa cuenta, confirmar no devuelve', async () => {
  const { orderId, efectivo, otro } = await cuentaDeDosCobros()
  marcarDevolucionEnTerminal(otro)
  const { resultado, confirmar } = await confirmarTalCual('issue_refund', pedirPorImporte(efectivo, 'llave-importe-abierta'))
  olvidarDevolucionEnTerminal(otro)
  expect(resultado).toMatchObject({ ok: false, code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
  expect(await prisma.payment.count({ where: { orderId, type: 'REFUND' } })).toBe(0)

  expect(await confirmar()).toMatchObject({ ok: true })
})

/** Un Cambio de verdad: dos prendas de $500 en efectivo y una cambiada pareja. El cobro original y su crédito son el MISMO dinero. */
it.each([
  ['el cobro original', 'lo pagado con el crédito del Cambio'],
  ['lo pagado con el crédito del Cambio', 'el cobro original'],
])('🔴 reembolso por importe de %s: si en medio devolvieron %s, confirmar no lo paga otra vez', async (pedidoDe, _enMedio) => {
  const s = await seedClothingSale({ quantity: 2 })
  let conCambio: Awaited<ReturnType<typeof conectarPorElCatalogo>> | undefined
  try {
    await prisma.venue.update({ where: { id: s.venueId }, data: { seatCapExempt: true } })
    await prisma.staffOrganization.create({
      data: { staffId: s.staffId, organizationId: s.organizationId, role: 'OWNER', isPrimary: true },
    })
    await prisma.staffVenue.updateMany({ where: { venueId: s.venueId, staffId: s.staffId }, data: { role: 'OWNER' } })
    const { exchange } = await createExchange(s.input())
    const [original, credito] = [s.payments[0].id, exchange.paymentIds[0]]
    const [paymentId, enMedio] = pedidoDe === 'el cobro original' ? [original, credito] : [credito, original]
    const scope = { ...(await resolveScope(s.staffId, s.organizationId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
    conCambio = await conectarPorElCatalogo(server => registerPaymentTools(server, scope), scope)
    const pedido = { venueId: s.venueId, paymentId, idempotencyKey: 'llave-con-cambio', amount: 200, reason: 'accidental_charge' }
    const confirmar = (v: any) =>
      conCambio!.call('issue_refund', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })

    const vista = await conCambio.call('issue_refund', pedido)
    expect(vista).toMatchObject({ requiresConfirmation: true })
    const { refundId } = await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: enMedio,
      amount: 20000,
      reason: 'OTHER',
      idempotencyKey: 'en-la-caja',
    })

    expect(await confirmar(vista)).toMatchObject({ ok: false, code: 'PACK_NEW_REFUND' })
    const otra = await conCambio.call('issue_refund', pedido)
    expect([...otra.devolucionesVistas].sort()).toEqual([...vista.devolucionesVistas, refundId].sort())
    expect(await confirmar(otra)).toMatchObject({ ok: true, refund: { amount: 200 } })
  } finally {
    await conCambio?.close()
    await prisma.staffOrganization.deleteMany({ where: { organizationId: s.organizationId } })
    await s.cleanup()
  }
})
