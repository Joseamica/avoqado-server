/** hz:3d4be3d8:D2 · Antes del «sí», el asistente dice de quién es, a qué correo sale o qué más cambia; y eso es lo que pasa en la base. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { registerCampaignTools } from '@/mcp/tools/campaigns'
import { registerCfdiTools } from '@/mcp/tools/cfdi'
import { registerCustomerTools } from '@/mcp/tools/customers'
import { registerDeliveryChannelProductTools } from '@/mcp/tools/deliveryChannelProducts'
import { registerDeviceMenuTools } from '@/mcp/tools/deviceMenus'
import { registerExchangeTools } from '@/mcp/tools/exchanges'
import { registerLoyaltyPromotionTools } from '@/mcp/tools/loyaltyPromotions'
import { registerReferralTools } from '@/mcp/tools/referrals'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { registerSerializedTools } from '@/mcp/tools/serialized'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  crearMundoComisiones,
  orden,
  type MundoComisiones,
} from '../commission/_mundoComisiones'

let m: MundoComisiones
let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
const deAqui = () => ({ venueId: m.venueId })
const confirmar = (herramienta: string, vista: any) =>
  c.call(herramienta, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
const clienta = (data: Record<string, unknown> = {}) =>
  prisma.customer.create({
    data: { ...deAqui(), firstName: 'Sofía', lastName: 'Ramos', email: `${m.key}-sofia@example.test`, ...data } as never,
  })
const producto = async (name: string) => {
  const categoria = await prisma.menuCategory.create({ data: { ...deAqui(), name: `Cat ${name}`, slug: `${m.key}-${name}` } })
  return prisma.product.create({ data: { ...deAqui(), name, sku: `${m.key}-${name}`, price: 50, categoryId: categoria.id } })
}

beforeAll(async () => {
  asegurarBaseDePrueba()
  m = await crearMundoComisiones('dice-a-quien')
  await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } }) // sin candados de plan: aquí se prueba lo que se dice
  await prisma.staffOrganization.create({ data: { staffId: m.owner, organizationId: m.orgId, role: 'OWNER', isPrimary: true } })
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  const registrar: Array<(s: McpServer, scope: McpScope) => void> = [
    registerCampaignTools,
    registerCfdiTools,
    registerCustomerTools,
    registerDeliveryChannelProductTools,
    registerDeviceMenuTools,
    registerExchangeTools,
    registerLoyaltyPromotionTools,
    registerReferralTools,
    registerReservationTools,
    registerSerializedTools,
  ]
  c = await conectarPorElCatalogo(s => registrar.forEach(r => r(s, scope)), scope)
})
// `integration-setup` simula la bitácora sin promesa, y encender la felicitación le pone un `.catch`.
beforeEach(() => void jest.mocked(logAction).mockResolvedValue(undefined))
afterAll(async () => {
  await c?.close()
  if (!m) return
  await prisma.customerApprovalOutbox.deleteMany({ where: deAqui() })
  await prisma.exchange.deleteMany({ where: deAqui() })
  await prisma.terminal.deleteMany({ where: deAqui() })
  await prisma.cfdi.deleteMany({ where: deAqui() })
  await prisma.fiscalEmisor.deleteMany({ where: deAqui() })
  await prisma.serializedItemCustodyEvent.deleteMany({ where: { serializedItem: deAqui() } })
  await prisma.serializedItem.deleteMany({ where: deAqui() })
  await prisma.itemCategory.deleteMany({ where: { organizationId: m.orgId } })
  await prisma.venueModule.deleteMany({ where: deAqui() })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: m.orgId } })
  await borrarMundoComisiones(m)
})

describe('decide_customer_approval', () => {
  it('al aprobar dice el correo, y es el de la ficha a la que se le deja el aviso', async () => {
    const { id, email } = await clienta({ approvalStatus: 'PENDING' })
    const vista = await c.call('decide_customer_approval', { ...deAqui(), customerId: id, decision: 'APPROVED' })
    expect(vista.message).toContain(`le llega un correo a ${email}.`)
    expect(await confirmar('decide_customer_approval', vista)).toMatchObject({ ok: true })
    expect(await prisma.customerApprovalOutbox.findMany({ where: { customerId: id }, select: { event: true } })).toEqual([
      { event: 'APPROVED_CUSTOMER' },
    ])

    // Pedir lo mismo otra vez: dice que no sale correo, y no deja otro aviso.
    const otra = await c.call('decide_customer_approval', { ...deAqui(), customerId: id, decision: 'APPROVED' })
    expect(otra.message).toContain('no cambia nada ni sale correo')
    await confirmar('decide_customer_approval', otra)
    expect(await prisma.customerApprovalOutbox.count({ where: { customerId: id } })).toBe(1)
  })

  it('si el correo de la ficha cambió mientras se leía, no decide', async () => {
    const { id } = await clienta({ approvalStatus: 'PENDING', email: `${m.key}-antes@example.test` })
    const vista = await c.call('decide_customer_approval', { ...deAqui(), customerId: id, decision: 'APPROVED' })
    await prisma.customer.update({ where: { id }, data: { email: `${m.key}-despues@example.test` } })
    expect(await confirmar('decide_customer_approval', vista)).toMatchObject({ ok: false, stale: true })
    expect((await prisma.customer.findUniqueOrThrow({ where: { id } })).approvalStatus).toBe('PENDING')
  })
})

it('set_birthday_automation: al encender enseña el correo guardado; si alguien lo cambió, no enciende', async () => {
  const guardado = (text: string) => ({ contentBlocks: [{ type: 'paragraph', text }], htmlBody: text, textBody: text })
  await prisma.birthdayAutomation.create({
    data: { ...deAqui(), subject: '¡Felicidades!', status: 'PAUSED', ...guardado('Te invitamos un café') },
  })
  const pedir = { ...deAqui(), activa: true }
  const vieja = await c.call('set_birthday_automation', pedir)
  expect(vieja.preview).toMatchObject({ asunto: '¡Felicidades!', texto: 'Te invitamos un café' })
  await prisma.birthdayAutomation.update({ where: deAqui(), data: guardado('Hoy no hay café') })
  expect(await confirmar('set_birthday_automation', vieja)).toMatchObject({ ok: false, stale: true })
  expect((await prisma.birthdayAutomation.findUniqueOrThrow({ where: deAqui() })).status).toBe('PAUSED')

  const vista = await c.call('set_birthday_automation', pedir)
  expect(vista.preview.texto).toBe('Hoy no hay café')
  expect(await confirmar('set_birthday_automation', vista)).toMatchObject({ ok: true })
  expect((await prisma.birthdayAutomation.findUniqueOrThrow({ where: deAqui() })).status).toBe('ACTIVE')
})

it('set_delivery_channel_product: dice qué producto; si le cambiaron el nombre, no lo guarda', async () => {
  const [{ id }, otro] = [await producto('Croissant'), await producto('Baguette')]
  const canal = await prisma.deliveryChannelLink.create({
    data: {
      ...deAqui(),
      provider: 'RAPPI',
      externalLocationId: m.key,
      webhookSecret: 'x',
      status: 'ACTIVE',
      config: { productoIds: [otro.id] },
    },
  })
  const pedir = { ...deAqui(), productId: id, linkId: canal.id, vender: true }
  const vieja = await c.call('set_delivery_channel_product', pedir)
  expect(vieja.mensaje).toContain('Vas a vender «Croissant» en RAPPI.')
  await prisma.product.update({ where: { id }, data: { name: 'Cuernito' } })
  expect(await confirmar('set_delivery_channel_product', vieja)).toMatchObject({ ok: false, stale: true })

  const vista = await c.call('set_delivery_channel_product', pedir)
  expect(vista.producto).toBe('Cuernito')
  expect(await confirmar('set_delivery_channel_product', vista)).toMatchObject({ ok: true })
  expect((await prisma.deliveryChannelLink.findUniqueOrThrow({ where: { id: canal.id } })).config).toMatchObject({
    productoIds: [otro.id, id],
  })
})

it('create_loyalty_promotion: dice los productos por su nombre', async () => {
  await prisma.loyaltyConfig.create({ data: { ...deAqui(), active: true, pointsPerDollar: 1 } })
  const [a, b] = [await producto('Latte'), await producto('Americano')]
  const manana = new Date(Date.now() + 26 * 3_600_000).toISOString().slice(0, 10)
  const promo = { ...deAqui(), name: 'Dobles', kind: 'MULTIPLY', multiplier: 2, startDate: manana, endDate: manana }
  expect((await c.call('create_loyalty_promotion', { ...promo, productIds: [a.id] })).preview).toContain('que lleve «Latte» da')
  expect((await c.call('create_loyalty_promotion', { ...promo, categoryIds: [b.categoryId] })).preview).toContain(
    'la categoría «Cat Americano» da',
  )
  const vista = await c.call('create_loyalty_promotion', { ...promo, productIds: [a.id, b.id] })
  expect(vista.preview).toContain('alguno de estos 2 productos: «Americano» y «Latte», da')
  expect(await confirmar('create_loyalty_promotion', vista)).toMatchObject({ ok: true })
  expect((await prisma.loyaltyPromotion.findFirstOrThrow({ where: deAqui() })).productIds.sort()).toEqual([a.id, b.id].sort())
})

it('set_device_menus: dice antes qué aparatos seguirán mostrando todo, y son los mismos que contesta al guardar', async () => {
  const menu = await prisma.menu.create({ data: { ...deAqui(), name: 'Cremería', appliesToDevices: true } })
  const caja = (name: string, version: string) => prisma.terminal.create({ data: { ...deAqui(), name, type: 'POS_ANDROID', version } })
  const [vieja, nueva] = [await caja('Caja vieja', '2.20.0'), await caja('Caja nueva', '99.0.0')]
  const vista = await c.call('set_device_menus', { ...deAqui(), terminalIds: [vieja.id, nueva.id], menuIds: [menu.id] })
  expect(vista.message).toContain('Hasta que se actualice su app, seguirán mostrando todo: «Caja vieja».')
  const faltan = (xs: any[]) => xs.filter(x => x.needsAppUpdate).map(x => x.id)
  expect(faltan(vista.preview)).toEqual([vieja.id])
  expect(faltan((await confirmar('set_device_menus', vista)).updated)).toEqual([vieja.id])
})

it('set_staff_schedule: dice de quién es, y a esa persona se le guarda', async () => {
  const { id } = await prisma.staffVenue.findUniqueOrThrow({ where: { staffId_venueId: { staffId: m.ana, ...deAqui() } } })
  const vista = await c.call('set_staff_schedule', {
    ...deAqui(),
    staffVenueId: id,
    weekly: null,
    exceptions: [{ startDate: '2027-03-01', endDate: '2027-03-01', kind: 'OFF' }],
  })
  expect(vista.message).toContain('Vas a reemplazar el horario completo de ana QA, con sus días libres')
  expect(await confirmar('set_staff_schedule', vista)).toMatchObject({ ok: true })
  expect(await prisma.staffScheduleException.count({ where: { staffVenueId: id } })).toBe(1)
})

it('review_exchange: dice las dos ventas y quién hizo el cambio', async () => {
  const [vieja, nueva] = [await orden(m, { subtotal: 100 }), await orden(m, { subtotal: 120 })]
  const folio = async (id: string) => (await prisma.order.findUniqueOrThrow({ where: { id } })).orderNumber
  const pago = await prisma.payment.create({
    data: { ...deAqui(), orderId: vieja, amount: 100, method: 'CASH', status: 'COMPLETED', netAmount: 100, feePercentage: 0, feeAmount: 0 },
  })
  const cambio = await prisma.exchange.create({
    data: {
      ...deAqui(),
      idempotencyKey: m.key.slice(-60),
      requestHash: 'x',
      status: 'NEEDS_REVIEW',
      originalOrderId: vieja,
      originalPaymentId: pago.id,
      newOrderId: nueva,
      returnedAmount: 100,
      takenAmount: 120,
      differenceAmount: 20,
      settlementKind: 'COLLECT',
      lines: {},
      staffId: m.bea,
    },
  })
  const vista = await c.call('review_exchange', { ...deAqui(), exchangeId: cambio.id, note: 'Revisado con la gerente' })
  expect(vista.message).toContain(`el cambio de la venta ${await folio(vieja)} por la ${await folio(nueva)}, que hizo bea QA`)
  expect(await confirmar('review_exchange', vista)).toMatchObject({ ok: true })
  expect((await prisma.exchange.findUniqueOrThrow({ where: { id: cambio.id } })).reviewedAt).not.toBeNull()
})

it('send_cfdi_email: sin correo pedido dice el que dio el cliente al facturar; si no dio, lo dice', async () => {
  const rfc = { rfc: 'XAXX010101000', legalName: 'QA', regimenFiscal: '601', lugarExpedicion: '06000' }
  const fiscalEmisorId = (await prisma.fiscalEmisor.create({ data: { ...deAqui(), ...rfc } })).id
  const factura = (entrada: object) =>
    prisma.cfdi.create({
      data: {
        ...deAqui(),
        fiscalEmisorId,
        flow: 'STAFF_B',
        status: 'STAMPED',
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'Cliente QA',
        receptorRegimen: '616',
        receptorCp: '06000',
        usoCfdi: 'S01',
        formaPago: '01',
        metodoPago: 'PUE',
        subtotalCents: 10000,
        taxCents: 1600,
        totalCents: 11600,
        entrada: entrada as never,
      },
    })
  const destino = async (entrada: object) =>
    (await c.call('send_cfdi_email', { ...deAqui(), cfdiId: (await factura(entrada)).id })).preview.destino
  expect(await destino({ params: { receptor: { email: 'facturas@cliente.example' } } })).toBe('facturas@cliente.example')
  expect(await destino({})).toContain('aquí no lo puedo ver')
})

it('reassign_sim_promoter: lo ya aceptado queda aceptado a nombre de la nueva persona, como se dijo', async () => {
  const modulo = await prisma.module.upsert({
    where: { code: 'SERIALIZED_INVENTORY' },
    update: {},
    create: { code: 'SERIALIZED_INVENTORY', name: 'Artículos con serie', defaultConfig: {} },
  })
  await prisma.venueModule.create({ data: { ...deAqui(), moduleId: modulo.id, enabled: true, enabledBy: m.owner } })
  const categoryId = (await prisma.itemCategory.create({ data: { organizationId: m.orgId, name: 'Chip' } })).id
  const serie = `D2${Date.now()}`
  const { id } = await prisma.serializedItem.create({
    data: {
      ...deAqui(),
      organizationId: m.orgId,
      categoryId,
      serialNumber: serie,
      createdBy: m.owner,
      custodyState: 'PROMOTER_HELD',
      assignedPromoterId: m.ana,
    },
  })
  const vista = await c.call('reassign_sim_promoter', { ...deAqui(), serialNumbers: [serie], toPromoterName: 'bea QA' })
  expect(vista.message).toContain('Los ya aceptados quedan aceptados a nombre de "bea QA", sin que los acepte en la TPV.')
  expect(await confirmar('reassign_sim_promoter', vista)).toMatchObject({ ok: true })
  const queda = await prisma.serializedItem.findUniqueOrThrow({ where: { id } })
  expect(queda).toMatchObject({ custodyState: 'PROMOTER_HELD', assignedPromoterId: m.bea, promoterAcceptedAt: expect.any(Date) })
})

it('configure_referral: prenderlo le crea su código a quien ya era cliente, como se dijo', async () => {
  const { id } = await clienta({ email: `${m.key}-antigua@example.test` })
  const vista = await c.call('configure_referral', {
    ...deAqui(),
    active: true,
    newCustomerDiscountPercent: 10,
    tier1ReferralsRequired: 3,
    tier2ReferralsRequired: 6,
    tier3ReferralsRequired: 9,
    rewardCouponExpiryDays: 90,
  })
  expect(vista.message).toContain('le creará su código a cada cliente que todavía no tenga uno')
  expect(await confirmar('configure_referral', vista)).toMatchObject({ ok: true })
  const codigo = async () => (await prisma.customer.findUniqueOrThrow({ where: { id } })).referralCode
  for (let i = 0; i < 50 && !(await codigo()); i++) await new Promise(r => setTimeout(r, 100)) // corre aparte, sin que nadie lo espere
  expect(await codigo()).toEqual(expect.any(String))
})
