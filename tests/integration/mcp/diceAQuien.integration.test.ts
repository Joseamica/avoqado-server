/** hz:3d4be3d8:D2 · Antes del «sí», el asistente dice de quién es, a qué correo sale o qué más cambia; y eso es lo que pasa en la base. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateTime } from 'luxon'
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
import { expandPendingEvents } from '@/services/reservation/customerApprovalOutbox.service'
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
const producto = async (name: string, active = true) => {
  const categoria = await prisma.menuCategory.create({ data: { ...deAqui(), name: `Cat ${name}`, slug: `${m.key}-${name}` } })
  return prisma.product.create({ data: { ...deAqui(), name, sku: `${m.key}-${name}`, price: 50, categoryId: categoria.id, active } })
}
const canal = (provider: 'RAPPI' | 'UBER_EATS', config: object) =>
  prisma.deliveryChannelLink.create({
    data: { ...deAqui(), provider, externalLocationId: `${m.key}-${provider}`, webhookSecret: 'x', status: 'ACTIVE', config },
  })
const configDe = async (id: string) => (await prisma.deliveryChannelLink.findUniqueOrThrow({ where: { id } })).config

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
  const pideAprobacion = (si: boolean) =>
    prisma.reservationSettings.upsert({
      where: deAqui(),
      create: { ...deAqui(), requireAccount: true, requireCustomerApproval: si },
      update: { requireAccount: true, requireCustomerApproval: si },
    })
  beforeAll(() => pideAprobacion(true))

  it('al aprobar dice el correo de hoy, y el aviso sale al que tenga la ficha en ese momento, como se dijo', async () => {
    const { id, email } = await clienta({ approvalStatus: 'PENDING' })
    const vista = await c.call('decide_customer_approval', {
      ...deAqui(),
      customerId: id,
      decision: 'APPROVED',
      reason: 'Llega 10 min antes',
    })
    expect(vista.message).toContain('Aprobar le permite reservar en línea.')
    expect(vista.message).toContain(`Le llega un correo a la dirección que tenga su ficha al salir (hoy, ${email}).`)
    expect(vista.message).toContain('Motivo (sólo queda guardado, no va en el correo): Llega 10 min antes')
    expect(await confirmar('decide_customer_approval', vista)).toMatchObject({ ok: true })
    const avisos = await prisma.customerApprovalOutbox.findMany({ where: { customerId: id } })
    expect(avisos).toMatchObject([{ event: 'APPROVED_CUSTOMER' }])
    expect(JSON.stringify(avisos[0].payload)).not.toContain('10 min')

    await prisma.customer.update({ where: { id }, data: { email: `${m.key}-corregido@example.test` } }) // recepción corrige una letra
    await expandPendingEvents({ now: new Date() })
    expect(await prisma.customerApprovalDelivery.findMany({ where: { outboxId: avisos[0].id }, select: { recipient: true } })).toEqual([
      { recipient: `${m.key}-corregido@example.test` },
    ])

    // Pedir lo mismo otra vez: dice que no sale correo, y no deja otro aviso.
    const otra = await c.call('decide_customer_approval', { ...deAqui(), customerId: id, decision: 'APPROVED' })
    expect(otra.message).toContain('no cambia nada ni sale correo')
    await confirmar('decide_customer_approval', otra)
    expect(await prisma.customerApprovalOutbox.count({ where: { customerId: id } })).toBe(1)
  })

  it('al rechazar, el motivo sí va en el correo; y si el negocio no pide aprobación, no dice que ya no podrá reservar', async () => {
    const { id } = await clienta({ approvalStatus: 'PENDING', email: `${m.key}-no@example.test` })
    const pedir = { ...deAqui(), customerId: id, decision: 'REJECTED', reason: 'Cupo lleno' }
    const vieja = await c.call('decide_customer_approval', pedir)
    expect(vieja.message).toContain('Rechazar le impide reservar en línea.')
    expect(vieja.message).toContain('Motivo (va en el correo): Cupo lleno')
    await pideAprobacion(false)
    expect(await confirmar('decide_customer_approval', vieja)).toMatchObject({ ok: false, stale: true })
    const vista = await c.call('decide_customer_approval', pedir)
    expect(vista.message).toContain('Hoy el negocio no pide aprobación: puede reservar en línea con esta decisión o sin ella.')
    expect(vista.message).not.toContain('le impide')
    await pideAprobacion(true)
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

  // Apagarla no enseña el asunto: que alguien lo cambie mientras tanto no la deja encendida.
  const apagar = await c.call('set_birthday_automation', { ...deAqui(), activa: false })
  await prisma.birthdayAutomation.update({ where: deAqui(), data: { subject: 'Otro asunto', daysBefore: 2 } })
  expect(await confirmar('set_birthday_automation', apagar)).toMatchObject({ ok: true, encendida: false })
  expect(apagar.preview.efecto).not.toContain('Al encenderla')

  // Pausada unos días: al volver a encenderla salen de una vez las que quedaron pendientes, y lo dice.
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: m.venueId } })
  const dia = (mas: number) => DateTime.now().setZone(timezone!).plus({ days: mas }).toFormat('yyyy-MM-dd')
  await prisma.birthdayAutomation.update({ where: deAqui(), data: { lastEvaluatedLocalDate: dia(-9) } })
  expect((await c.call('set_birthday_automation', pedir)).preview.efecto).toContain(
    `Al encenderla salen de una vez las de quienes cumplen del ${dia(0)} al ${dia(2)}, si no se les mandó.`,
  )
  await prisma.birthdayAutomation.update({ where: deAqui(), data: { lastEvaluatedLocalDate: dia(-1) } }) // al día: sólo la de hoy
  expect((await c.call('set_birthday_automation', pedir)).preview.efecto).not.toContain('de una vez')
})

it('set_delivery_channel_product: dice qué producto; si le cambiaron el nombre, no lo guarda', async () => {
  const [{ id }, otro] = [await producto('Croissant'), await producto('Baguette')]
  const rappi = await canal('RAPPI', { productoIds: [otro.id] })
  const pedir = { ...deAqui(), productId: id, linkId: rappi.id, vender: true }
  const vieja = await c.call('set_delivery_channel_product', pedir)
  expect(vieja.mensaje).toContain('Vas a vender «Croissant» en RAPPI.')
  await prisma.product.update({ where: { id }, data: { name: 'Cuernito' } })
  expect(await confirmar('set_delivery_channel_product', vieja)).toMatchObject({ ok: false, stale: true })

  const vista = await c.call('set_delivery_channel_product', pedir)
  expect(vista.producto).toBe('Cuernito')
  expect(await confirmar('set_delivery_channel_product', vista)).toMatchObject({ ok: true })
  expect(await configDe(rappi.id)).toMatchObject({ productoIds: [otro.id, id] })

  // Mientras leía, otra persona puso el canal en «todo el catálogo»: quitar uno ya cierra la lista, y eso no se había dicho.
  const quitar = { ...pedir, vender: false }
  const deLista = await c.call('set_delivery_channel_product', quitar)
  expect(deLista.aviso).toBeUndefined()
  await prisma.deliveryChannelLink.update({ where: { id: rappi.id }, data: { config: {} } })
  expect(await confirmar('set_delivery_channel_product', deLista)).toMatchObject({ ok: false, stale: true })
  expect(await configDe(rappi.id)).toEqual({})
  expect((await c.call('set_delivery_channel_product', quitar)).aviso).toContain('ya no entrarán solos')
})

it('set_delivery_channel_product: no deja un canal sólo con productos apagados, y dice si el que se agrega está apagado', async () => {
  const [prendido, apagado, otroApagado] = [await producto('Torta'), await producto('Sope', false), await producto('Tamal', false)]
  const uber = await canal('UBER_EATS', { productoIds: [prendido.id, apagado.id] })
  const poner = (productId: string, vender: boolean) =>
    c.call('set_delivery_channel_product', { ...deAqui(), productId, linkId: uber.id, vender })
  // Sin nada prendido el menú no se publica y el cliente seguiría viendo la torta en Uber: se niega, no se dice «listo».
  const quitar = await confirmar('set_delivery_channel_product', await poner(prendido.id, false))
  expect(quitar).toMatchObject({ ok: false, error: expect.stringContaining('están apagados') })
  expect(await configDe(uber.id)).toMatchObject({ productoIds: [prendido.id, apagado.id] })
  // Quitar uno que ya estaba apagado sí se puede.
  expect(await confirmar('set_delivery_channel_product', await poner(apagado.id, false))).toMatchObject({ ok: true })
  expect((await poner(otroApagado.id, true)).aviso).toContain('está apagado: no saldrá en el canal hasta que lo prendas')
  expect((await poner(prendido.id, true)).aviso).toBeUndefined()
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

  // Con los puntos apagados se guarda igual: dice qué producto, qué se guarda y que hoy no da nada.
  await prisma.loyaltyConfig.update({ where: deAqui(), data: { pointsPerDollar: 0, pointsPerVisit: 0 } })
  const extra = { ...promo, kind: 'ADD', multiplier: undefined, extraPoints: 10, productIds: [a.id] }
  expect((await c.call('create_loyalty_promotion', extra)).preview).toContain(
    'cada visita que lleve «Latte» no da nada hoy; queda guardado para cuando el negocio lo prenda: 10 puntos de más',
  )
})

it('set_device_menus: dice antes qué aparatos seguirán mostrando todo, y son los mismos que contesta al guardar', async () => {
  const menu = await prisma.menu.create({ data: { ...deAqui(), name: 'Cremería', appliesToDevices: true } })
  const caja = (name: string, version: string) => prisma.terminal.create({ data: { ...deAqui(), name, type: 'POS_ANDROID', version } })
  const [vieja, nueva] = [await caja('Caja vieja', '2.20.0'), await caja('Caja nueva', '99.0.0')]
  const vista = await c.call('set_device_menus', { ...deAqui(), terminalIds: [vieja.id, nueva.id], menuIds: [menu.id] })
  const faltan = (xs: any[]) => xs.filter(x => x.needsAppUpdate).map(x => x.id)
  expect(faltan(vista.preview)).toEqual([vieja.id])
  // El menú no tiene productos: la caja al día tampoco filtra, y se dice antes con la misma cuenta que contesta al guardar.
  expect(vista.message).toContain('Con esa elección no se esconde nada')
  const ven = (xs: any[]) => xs.map(x => [x.id, x.sees, x.seesAfterUpdate])
  const guardado = await confirmar('set_device_menus', vista)
  expect(faltan(guardado.updated)).toEqual([vieja.id])
  expect(ven(vista.preview)).toEqual(ven(guardado.updated))

  const { categoryId } = await producto('Queso')
  await producto('Jamón')
  await prisma.menuCategoryAssignment.create({ data: { menuId: menu.id, categoryId } })
  const filtra = await c.call('set_device_menus', { ...deAqui(), terminalIds: [vieja.id, nueva.id], menuIds: [menu.id] })
  expect(filtra.message).not.toContain('no se esconde nada')
  expect(filtra.message).toContain('Hasta que se actualice su app, seguirán mostrando todo: «Caja vieja».')
  expect(ven(filtra.preview)).toEqual([
    [nueva.id, { categories: 1, products: 1 }, null],
    [vieja.id, expect.objectContaining({ products: expect.any(Number) }), { categories: 1, products: 1 }],
  ])
  expect(ven((await confirmar('set_device_menus', filtra)).updated)).toEqual(ven(filtra.preview))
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

  // La gerente le agrega un día libre mientras se lee la vista previa: confirmarla lo borraría sin haberlo enseñado.
  const vieja = await c.call('set_staff_schedule', { ...deAqui(), staffVenueId: id, weekly: null, exceptions: [] })
  await prisma.staffScheduleException.create({
    data: { ...deAqui(), staffVenueId: id, startDate: '2027-04-01', endDate: '2027-04-01', kind: 'OFF' },
  })
  expect(await confirmar('set_staff_schedule', vieja)).toMatchObject({ ok: false, stale: true })
  expect(await prisma.staffScheduleException.count({ where: { staffVenueId: id } })).toBe(2)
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

it('configure_referral: dice qué producto se regala, cada cuándo, el prefijo y los mensajes; y al reactivar los guarda', async () => {
  const [cafe, bolsa] = [await producto('Café'), await producto('Bolsa de café')]
  const regalo = (rewardProductId: string, recurrence?: string) => ({
    ...deAqui(),
    tiers: [{ tierLevel: 1, rewardType: 'FREE_PRODUCT', rewardProductId, recurrence }],
  })
  const primero = await c.call('configure_referral', regalo(cafe.id))
  expect(primero.tierPreview).toEqual([{ tierLevel: 1, from: 'sin premio', to: '«Café» gratis' }])
  expect(await confirmar('configure_referral', primero)).toMatchObject({ ok: true })
  const cambio = await c.call('configure_referral', regalo(bolsa.id, 'MONTHLY'))
  expect(cambio.tierPreview).toEqual([{ tierLevel: 1, from: '«Café» gratis', to: '«Bolsa de café» gratis cada mes' }])

  await prisma.referralProgramConfig.update({ where: deAqui(), data: { active: false } })
  const vista = await c.call('configure_referral', { ...deAqui(), active: true, codePrefix: 'AMIGA', welcomeMessageTemplate: 'Hola' })
  expect(vista.message).toContain('Prefijo de código: (sin definir) → AMIGA')
  expect(vista.message).toContain('Mensaje de bienvenida: (sin definir) → Hola')
  expect(await confirmar('configure_referral', vista)).toMatchObject({ ok: true })
  expect(await prisma.referralProgramConfig.findUniqueOrThrow({ where: deAqui() })).toMatchObject({
    active: true,
    codePrefix: 'AMIGA',
    welcomeMessageTemplate: 'Hola',
  })
})
