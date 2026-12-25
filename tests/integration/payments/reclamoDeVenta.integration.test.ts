/**
 * Integration (REAL DB) — un cliente reclama a su banco un paquete, una liga o un pedido en línea (hz:0e9fdf20:D7): de qué venta es, a quién
 * se le avisa y cómo queda su caso de dinero. Los reclamos llegan ya leídos de Stripe.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const emitir = jest.fn()
jest.mock('@/communication/sockets', () => {
  const manager = { getBroadcastingService: () => ({ broadcastNewNotification: emitir }) }
  return { __esModule: true, default: manager, socketManager: manager }
})

import '../../__helpers__/integration-setup'
import { Prisma, ProductType, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import { aplicarReclamosDeVentas, CATEGORIA_RECLAMO_DE_VENTA, llaveDelReclamo } from '@/services/payments/reclamoDeVenta'

const RUN = Date.now()
const DIA = 86_400_000
const AHORA = new Date()
const en = (dias: number) => new Date(AHORA.getTime() + dias * DIA)
const alAzar = () => Math.random().toString(36).slice(2, 10)

describe('aplicarReclamosDeVentas (integration, real DB)', () => {
  let orgId: string | undefined
  let providerId: string
  const staffIds: string[] = []

  async function persona(venueId: string, role: StaffRole) {
    const { id } = await prisma.staff.create({
      data: { email: `itest-rv-${RUN}-${alAzar()}@example.test`, firstName: 'IT', lastName: role },
    })
    staffIds.push(id)
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role } })
    return id
  }

  /** Un negocio con dueño, gerente y mesero, y su cuenta en línea. */
  async function negocio(o: { sinGente?: boolean } = {}) {
    const marca = `${RUN}-${alAzar()}`
    const { id: venueId } = await prisma.venue.create({
      data: {
        name: 'ITEST RECLAMO VENTA',
        slug: `itest-rv-${marca}`,
        organizationId: orgId!,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    const cuenta = await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        businessName: 'Pagos en línea de prueba',
        contactEmail: `itest-${marca}@example.test`,
        publicKey: `pk_test_${marca}`,
        secretKeyHash: `hash-${marca}`,
        providerId,
        providerMerchantId: `acct_${marca}`,
        providerCredentials: {},
        channelName: 'Web',
      },
    })
    const gente = o.sinGente ? [] : [await persona(venueId, StaffRole.OWNER), await persona(venueId, StaffRole.MANAGER)]
    if (!o.sinGente) await persona(venueId, StaffRole.WAITER)
    return { id: cuenta.id, venueId, gente: gente.sort() }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  async function paquete(
    n: Negocio,
    o: {
      saldos?: Array<{ queda: number; tipo?: ProductType; ilimitado?: boolean }>
      cliente?: Partial<Prisma.CustomerUncheckedCreateInput>
      compra?: Partial<Prisma.CreditPackPurchaseUncheckedCreateInput>
    } = {},
  ) {
    const pi = `pi_${alAzar()}${alAzar()}`
    const customer = await prisma.customer.create({ data: { venueId: n.venueId, firstName: 'Ana', ...o.cliente } })
    const creditPack = await prisma.creditPack.create({ data: { venueId: n.venueId, name: '8 clases', price: 1200 } })
    const { id } = await prisma.creditPackPurchase.create({
      data: {
        venueId: n.venueId,
        customerId: customer.id,
        creditPackId: creditPack.id,
        amountPaid: 1200,
        stripePaymentIntentId: pi,
        expiresAt: en(30),
        ...o.compra,
      },
    })
    const category = await prisma.menuCategory.create({ data: { venueId: n.venueId, name: 'Clases', slug: `clases-${alAzar()}` } })
    for (const s of o.saldos ?? [{ queda: 5 }]) {
      const product = await prisma.product.create({
        data: { venueId: n.venueId, categoryId: category.id, sku: `IT-${alAzar()}`, name: 'Pilates', price: 0, type: s.tipo ?? 'CLASS' },
      })
      await prisma.creditItemBalance.create({
        data: {
          creditPackPurchaseId: id,
          productId: product.id,
          originalQuantity: 8,
          remainingQuantity: s.queda,
          unlimited: s.ilimitado ?? false,
        },
      })
    }
    return { pi, id }
  }

  async function venta(
    n: Negocio,
    o: {
      order?: Partial<Prisma.OrderUncheckedCreateInput>
      titulo?: string
      enLinea?: boolean
      pago?: Partial<Prisma.PaymentUncheckedCreateInput>
    } = {},
  ) {
    const pi = `pi_${alAzar()}${alAzar()}`
    const order = await prisma.order.create({
      data: { venueId: n.venueId, orderNumber: `IT-${alAzar()}`, subtotal: 500, taxAmount: 0, total: 500, ...o.order },
    })
    if (o.enLinea)
      await prisma.onlineOrder.create({
        data: {
          orderId: order.id,
          venueId: n.venueId,
          paymentMode: 'CARD_ONLINE',
          trackingToken: `it-${alAzar()}`,
          acceptDeadlineAt: AHORA,
        },
      })
    const cobro = (extra: Partial<Prisma.PaymentUncheckedCreateInput> = {}) =>
      prisma.payment.create({
        data: {
          venueId: n.venueId,
          orderId: order.id,
          ecommerceMerchantId: n.id,
          amount: 500,
          method: 'CREDIT_CARD',
          status: 'COMPLETED',
          processor: 'stripe',
          processorId: pi,
          source: 'WEB',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 500,
          ...extra,
        },
      })
    const { id: paymentId } = await cobro(o.pago)
    if (o.titulo)
      await prisma.checkoutSession.create({
        data: {
          sessionId: `cs_test_${alAzar()}`,
          ecommerceMerchantId: n.id,
          amount: 500,
          description: o.titulo,
          expiresAt: en(1),
          paymentId,
        },
      })
    return { pi, orderId: order.id, orderNumber: order.orderNumber, cobro }
  }

  const reclamo = (pi: string | null, extra: Partial<DisputeState> = {}): DisputeState => ({
    id: `du_${alAzar()}${alAzar()}`,
    status: 'warning_needs_response',
    reason: 'fraudulent',
    amountCents: 120_000,
    currency: 'MXN',
    chargeAmountCents: 120_000,
    amountRefundedCents: 0,
    dueBy: en(10),
    paymentIntentId: pi,
    metadata: {},
    ...extra,
  })
  const pasa = (n: Negocio, ...r: DisputeState[]) => aplicarReclamosDeVentas(n, r, AHORA)
  const avisos = (n: Negocio) => prisma.notification.findMany({ where: { venueId: n.venueId }, orderBy: { createdAt: 'asc' } })
  const titulos = async (n: Negocio) => [...new Set((await avisos(n)).map(a => a.title))]
  const casoDe = (r: DisputeState) =>
    prisma.moneyAnomaly.findUnique({
      where: { stripeEventId_category: { stripeEventId: llaveDelReclamo(r.id), category: CATEGORIA_RECLAMO_DE_VENTA } },
    })

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({
        data: { name: 'ITEST RECLAMO VENTA Org', email: `itest-rv-${RUN}@test.com`, phone: '5550000000' },
      })
    ).id
    providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'STRIPE_CONNECT', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
  })
  beforeEach(() => emitir.mockReset())
  afterAll(async () => {
    if (!orgId) return
    const venues = { venue: { organizationId: orgId } }
    const ids = (await prisma.venue.findMany({ where: { organizationId: orgId }, select: { id: true }, take: 500 })).map(v => v.id)
    await prisma.notification.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.creditPackPurchase.deleteMany({ where: venues })
    await prisma.creditPack.deleteMany({ where: venues })
    await prisma.product.deleteMany({ where: venues })
    await prisma.menuCategory.deleteMany({ where: venues })
    await prisma.customer.deleteMany({ where: venues })
    await prisma.checkoutSession.deleteMany({ where: { ecommerceMerchant: venues } })
    await prisma.payment.deleteMany({ where: venues })
    await prisma.order.deleteMany({ where: venues })
    await prisma.ecommerceMerchant.deleteMany({ where: venues })
    await prisma.staffVenue.deleteMany({ where: venues })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })

  it('consulta por un paquete: avisa al dueño y al gerente (no al mesero), en vivo, y el caso queda guardado sin pendiente', async () => {
    const n = await negocio()
    const { pi, id } = await paquete(n)
    const r = reclamo(pi)
    await pasa(n, r)
    const filas = await avisos(n)
    expect(filas.map(f => f.recipientId).sort()).toEqual(n.gente)
    expect(filas[0]).toMatchObject({
      type: 'PAYMENT_RECEIVED',
      priority: 'HIGH',
      title: 'Reclamaron al banco los $1,200 del paquete «8 clases» de Ana',
      message: expect.stringContaining('Le quedan 5 clases: puede seguir usándolas'),
      entityType: 'CreditPackPurchase',
      entityId: id,
      actionUrl: 'menumaker/credit-packs#purchases',
      actionLabel: 'Ver compras',
    })
    expect(emitir.mock.calls.map(([a]) => a.recipientId).sort()).toEqual(n.gente)
    expect(await casoDe(r)).toMatchObject({
      venueId: n.venueId,
      amount: new Prisma.Decimal(1200),
      resolvedBy: 'SYSTEM',
      resolutionKind: 'EXPLICADO',
      dueAt: null,
      expectedState: expect.objectContaining({ disputeId: r.id, merchantId: n.id, CreditPackPurchase: id }),
      observedState: expect.objectContaining({
        estado: 'warning_needs_response',
        etapa: 'CONSULTA',
        avisada: 'CONSULTA',
        razon: 'fraudulent',
      }),
    })
  })

  it('cada hora sin novedad no repite nada; un cambio dentro de la misma etapa tampoco avisa', async () => {
    const n = await negocio()
    const r = reclamo((await paquete(n)).pi)
    await pasa(n, r)
    await pasa(n, r)
    await pasa(n, { ...r, status: 'warning_under_review' })
    expect(await avisos(n)).toHaveLength(2)
    expect((await casoDe(r))!.observedState).toMatchObject({ estado: 'warning_under_review', etapa: 'CONSULTA' })
  })

  it('🔴 se pierde: avisa y abre el caso con 3 días, aunque alguien ya lo hubiera cerrado; si lo cierra después, no se reabre', async () => {
    const n = await negocio()
    const r = reclamo((await paquete(n)).pi, { status: 'needs_response' })
    await pasa(n, r)
    const cerrado = { resolvedAt: new Date(), resolvedBy: 'persona', resolution: 'ya vi', resolutionKind: 'EXPLICADO' }
    await prisma.moneyAnomaly.updateMany({ where: { stripeEventId: llaveDelReclamo(r.id) }, data: { ...cerrado, escalatedAt: new Date() } })
    await pasa(n, { ...r, status: 'lost' })
    expect(await casoDe(r)).toMatchObject({
      resolvedAt: null,
      resolvedBy: null,
      resolution: null,
      resolutionKind: null,
      escalatedAt: null,
      dueAt: en(3),
    })
    expect(await titulos(n)).toEqual([
      'El banco te retiró los $1,200 del paquete «8 clases» de Ana',
      'El banco le regresó al cliente los $1,200 del paquete «8 clases» de Ana',
    ])
    await prisma.moneyAnomaly.updateMany({ where: { stripeEventId: llaveDelReclamo(r.id) }, data: cerrado })
    await pasa(n, { ...r, status: 'lost' })
    expect(await casoDe(r)).toMatchObject({ resolvedBy: 'persona', resolution: 'ya vi' })
    expect(await avisos(n)).toHaveLength(4)
  })

  it.each([
    ['won', 'Recuperaste los $1,200 del paquete «8 clases» de Ana', 'El banco le dio la razón al negocio'],
    ['warning_closed', 'El banco cerró el reclamo del paquete «8 clases» de Ana', 'El banco cerró la consulta sin quitar el dinero'],
  ])('termina bien (%s): avisa sólo si antes se avisó; visto ya terminado, no escribe nada', async (status, titulo, resolution) => {
    const n = await negocio()
    const r = reclamo((await paquete(n)).pi)
    const yaTerminado = reclamo((await paquete(n)).pi, { status })
    await pasa(n, r, yaTerminado)
    await pasa(n, { ...r, status }, yaTerminado)
    expect((await titulos(n)).slice(1)).toEqual([titulo])
    expect(await casoDe(r)).toMatchObject({ resolvedBy: 'SYSTEM', resolution, dueAt: null })
    expect(await casoDe(yaTerminado)).toBeNull()
  })

  it('un estado que no conocemos abre el caso para una persona, sin avisarle al negocio', async () => {
    const n = await negocio()
    const r = reclamo((await paquete(n)).pi, { status: 'prevented' })
    await pasa(n, r)
    expect(await casoDe(r)).toMatchObject({ resolvedAt: null, dueAt: en(3) })
    expect(await avisos(n)).toEqual([])
    // A la hora siguiente no lo reescribe; si luego dice algo que sí conocemos, sigue su camino.
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: llaveDelReclamo(r.id) },
      data: { observedState: { ...((await casoDe(r))!.observedState as object), razon: 'intacta' } },
    })
    await pasa(n, r)
    expect((await casoDe(r))!.observedState).toMatchObject({ razon: 'intacta' })
    await pasa(n, { ...r, status: 'lost' })
    expect(await avisos(n)).toHaveLength(2)
  })

  it('sin nadie a quién avisar se vuelve a intentar: el dueño que llega después sí se entera, una vez', async () => {
    const n = await negocio({ sinGente: true })
    const r = reclamo((await paquete(n)).pi, { status: 'lost' })
    await pasa(n, r)
    expect((await casoDe(r))!.observedState).toMatchObject({ etapa: 'PERDIDO', avisada: null })
    const dueno = await persona(n.venueId, StaffRole.OWNER)
    await pasa(n, r)
    await pasa(n, r)
    expect((await avisos(n)).map(a => a.recipientId)).toEqual([dueno])
  })

  it('dos servidores a la vez dejan un caso y un aviso por persona', async () => {
    const n = await negocio()
    const r = reclamo((await paquete(n)).pi)
    await Promise.all([pasa(n, r), pasa(n, r), pasa(n, r)])
    expect(await avisos(n)).toHaveLength(2)
    expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: llaveDelReclamo(r.id) } })).toBe(1)
    // Con el caso ya creado, lo único que los forma es el candado de su fila.
    const perdido = { ...r, status: 'lost' }
    await Promise.all([pasa(n, perdido), pasa(n, perdido), pasa(n, perdido)])
    expect(await avisos(n)).toHaveLength(4)
  })

  it('el banco cambia de opinión (perdido y luego ganado): avisa y no pisa la nota de quien ya cerró el caso', async () => {
    const n = await negocio()
    const [cerrado, abierto] = [reclamo((await paquete(n)).pi, { status: 'lost' }), reclamo((await paquete(n)).pi, { status: 'lost' })]
    await pasa(n, cerrado, abierto)
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: llaveDelReclamo(cerrado.id) },
      data: { resolvedAt: new Date(), resolvedBy: 'persona', resolution: 'ya vi', resolutionKind: 'EXPLICADO' },
    })
    await pasa(n, { ...cerrado, status: 'won' }, { ...abierto, status: 'won' })
    expect(await casoDe(cerrado)).toMatchObject({ resolvedBy: 'persona', resolution: 'ya vi' })
    expect(await casoDe(abierto)).toMatchObject({ resolvedBy: 'SYSTEM', dueAt: null })
    expect((await titulos(n)).at(-1)).toContain('Recuperaste los $1,200')
  })

  it('el que ya contestó no lee «contéstale»', async () => {
    const n = await negocio()
    await pasa(
      n,
      reclamo((await paquete(n)).pi, { status: 'under_review' }),
      reclamo((await paquete(n)).pi, { status: 'warning_under_review' }),
    )
    const textos = (await avisos(n)).map(a => a.message)
    expect(textos).toHaveLength(4)
    for (const t of textos) expect(t).toMatch(/^(?!.*Contéstale).*Ya contestaste: el banco lo está revisando\./)
  })

  it.each([
    ['vencido', { compra: { expiresAt: en(-1) } }],
    ['ya reembolsado', { compra: { status: 'REFUNDED' as const } }],
    ['sin clases', { saldos: [{ queda: 0 }] }],
  ])('perdido con el paquete %s: no manda a quitar nada', async (_, o) => {
    const n = await negocio()
    await pasa(n, reclamo((await paquete(n, o)).pi, { status: 'lost' }))
    expect((await avisos(n))[0].message).toBe(
      'Ese dinero ya no regresa. Si ya recibió lo que compró, acuerda con el cliente cómo te lo paga.',
    )
  })

  it('las palabras del paquete: suma sus saldos, «créditos» si trae otra cosa, ilimitado sin número, y busca por teléfono si no hay nombre', async () => {
    const n = await negocio()
    const mezcla = await paquete(n, { saldos: [{ queda: 3 }, { queda: 2, tipo: 'FOOD_AND_BEV' }] })
    const ilimitado = await paquete(n, { saldos: [{ queda: 99_999, ilimitado: true }] })
    const soloTelefono = await paquete(n, { cliente: { firstName: null, phone: '+525512345678' } })
    for (const { pi } of [mezcla, ilimitado, soloTelefono]) await pasa(n, reclamo(pi, { status: 'lost' }))
    const textos = (await avisos(n)).map(a => a.message)
    expect(textos[0]).toContain('Le quedan 5 créditos: para quitárselos')
    expect(textos[2]).toContain('Todavía puede usar su paquete: para quitárselo')
    expect(textos[4]).toContain('busca «+525512345678» en Paquetes de Créditos › Compras')
  })

  it('una liga dice su título, un pedido su folio y lo demás «un pago en línea»; los tres abren su venta', async () => {
    const n = await negocio()
    const liga = await venta(n, { titulo: 'Anticipo pastel de boda', order: { customerName: 'Luz' } })
    const pedido = await venta(n, { enLinea: true, order: { customerPhone: '5512345678' } })
    const suelto = await venta(n, { pago: { type: 'FAST' } })
    for (const { pi } of [liga, pedido, suelto]) await pasa(n, reclamo(pi, { amountCents: 50_000 }))
    expect(await titulos(n)).toEqual([
      'Reclamaron al banco los $500 de «Anticipo pastel de boda» de Luz',
      `Reclamaron al banco los $500 del pedido en línea #${pedido.orderNumber} de 5512345678`,
      'Reclamaron al banco los $500 de un pago en línea',
    ])
    expect((await avisos(n)).filter((_, i) => i % 2 === 0).map(a => [a.actionUrl, a.actionLabel])).toEqual(
      [liga, pedido, suelto].map(v => [`orders/${v.orderId}`, 'Ver venta']),
    )
  })

  it('no es nuestra: cobro propio del negocio, de otra sucursal, de otro procesador, sólo la devolución o sin pago; si la venta se registra tarde, a la hora avisa', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    const [ajena, paqueteAjeno] = [await venta(otro), await paquete(otro)]
    const otroProcesador = await venta(n, { pago: { processor: 'mercadopago' } })
    const devolucion = await venta(n, { pago: { type: 'REFUND', amount: -500 } })
    const tarde = await venta(n, { pago: { processorId: null } })
    const rTarde = reclamo(tarde.pi)
    const deNadie = ['pi_del_negocio', ajena.pi, paqueteAjeno.pi, otroProcesador.pi, devolucion.pi, null]
    await pasa(n, ...deNadie.map(pi => reclamo(pi)), rTarde)
    expect(await avisos(n)).toEqual([])
    expect(await casoDe(rTarde)).toBeNull()
    await tarde.cobro()
    await pasa(n, rTarde)
    expect(await avisos(n)).toHaveLength(2)
  })

  it('en otra moneda lo dice, y el caso no guarda el importe como si fueran pesos', async () => {
    const n = await negocio()
    const r = reclamo((await venta(n)).pi, { currency: 'USD', amountCents: 5_000 })
    await pasa(n, r)
    expect(await titulos(n)).toEqual(['Reclamaron al banco los $50 USD de un pago en línea'])
    expect((await casoDe(r))!.amount).toBeNull()
  })

  it('uno que truena no frena a los demás, y la cuenta sale como fallida; a la hora se completa', async () => {
    const n = await negocio()
    const [malo, bueno] = [reclamo((await paquete(n)).pi, { amountCents: Number.NaN }), reclamo((await paquete(n)).pi)]
    await expect(pasa(n, malo, bueno)).rejects.toThrow()
    expect(await casoDe(malo)).toBeNull()
    expect(await casoDe(bueno)).not.toBeNull()
    await pasa(n, { ...malo, amountCents: 120_000 }, bueno)
    expect(await avisos(n)).toHaveLength(4)
  })
})
