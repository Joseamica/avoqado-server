/**
 * Integration (REAL DB) — un cliente reclama a su banco un paquete, una liga o un pedido en línea (hz:0e9fdf20:D7): de qué venta es, a quién
 * se le avisa y cómo queda su caso de dinero. Los reclamos llegan ya leídos de Stripe. Al final, lo que el negocio reembolsó desde su propio
 * Stripe (hz:866db0a4:D1), que comparte la venta, los avisos y el caso.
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
import { aplicarDevolucionesDeVentas, CATEGORIA_DEVOLUCION_DE_VENTA, llaveDeLaDevolucion } from '@/services/payments/devolucionDeVenta'
import type { AccountRefund, DisputeState } from '@/services/payments/providers/provider.interface'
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
      moneda?: string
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
          ...(o.moneda ? { currency: o.moneda } : {}),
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
  /** Una revisión que empezó a leer a Stripe a los `s` segundos y tardó 2. */
  const pasaA = (s: number, n: Negocio, r: DisputeState) =>
    aplicarReclamosDeVentas(n, [r], AHORA, {
      empezo: new Date(AHORA.getTime() + s * 1_000),
      termino: new Date(AHORA.getTime() + (s + 2) * 1_000),
    })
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
    await prisma.reservation.deleteMany({ where: venues })
    await prisma.payment.deleteMany({ where: venues })
    await prisma.order.deleteMany({ where: venues })
    await prisma.ecommerceMerchant.deleteMany({ where: venues })
    await prisma.staffVenue.deleteMany({ where: venues })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.venue.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })

  it('dos revisiones encimadas: lo que se leyó antes y llega después no se guarda ni se avisa (hz:0e9fdf20:D5)', async () => {
    const n = await negocio()
    const { pi } = await paquete(n)
    const r = reclamo(pi)
    await pasaA(0, n, r)
    const nueva = { ...r, status: 'needs_response', dueBy: en(5) }
    await pasaA(3_601, n, nueva)
    for (const vieja of [r, { ...r, status: 'warning_closed' }, { ...nueva, dueBy: en(9) }]) await pasaA(3_600, n, vieja)
    expect(await avisos(n)).toHaveLength(4)
    expect((await casoDe(r))!.observedState).toMatchObject({
      estado: 'needs_response',
      avisada: 'RETIRADO',
      limite: nueva.dueBy.toISOString(),
    })
    // La de la siguiente hora sí cuenta.
    await pasaA(7_200, n, { ...nueva, dueBy: en(9) })
    expect(await avisos(n)).toHaveLength(6)
  })

  it('ya había contestado y el banco le vuelve a pedir: se avisa otra vez (hz:0e9fdf20:D5)', async () => {
    const n = await negocio()
    const { pi } = await paquete(n)
    const r = reclamo(pi)
    for (const status of ['warning_needs_response', 'warning_under_review', 'warning_needs_response', 'warning_needs_response'])
      await pasa(n, { ...r, status })
    expect(await avisos(n)).toHaveLength(4)
  })

  it('consulta por un paquete: avisa al dueño y al gerente (no al mesero), en vivo, y el caso queda guardado sin pendiente', async () => {
    const n = await negocio()
    const { pi, id } = await paquete(n)
    const r = reclamo(pi)
    await pasa(n, r)
    const filas = await avisos(n)
    expect(filas.map(f => f.recipientId).sort()).toEqual(n.gente)
    expect(filas[0]).toMatchObject({
      type: 'ALERT',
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

  // hz:866db0a4:D1: el DUEÑO reembolsa en su propio panel de Stripe. Las devoluciones llegan ya leídas de Stripe.
  describe('reembolsado desde el Stripe del negocio, no en Avoqado', () => {
    type Parte = [cents: number, status?: AccountRefund['status']]
    /** Las devoluciones de UN cobro como las lee Stripe: lo devuelto del cargo ya trae las pendientes y ya no las que fallaron. */
    const devuelto = (pi: string | null, partes: Parte[], cargo = 120_000): AccountRefund[] =>
      partes.map(([amountCents, status = 'SUCCEEDED'], i) => ({
        refundId: `re_${pi}_${i}`,
        status,
        amountCents,
        failureReason: null,
        createdAt: AHORA,
        metadata: {},
        paymentIntentId: pi,
        chargeAmountCents: cargo,
        chargeRefundedCents: partes.filter(([, s]) => s !== 'FAILED' && s !== 'CANCELED').reduce((suma, [c]) => suma + c, 0),
      }))
    const TODO: Parte[] = [[120_000]]
    const revisa = (n: Negocio, ...d: AccountRefund[][]) => aplicarDevolucionesDeVentas(n, d.flat(), AHORA)
    const caso = (pi: string) =>
      prisma.moneyAnomaly.findUnique({
        where: { stripeEventId_category: { stripeEventId: llaveDeLaDevolucion(pi), category: CATEGORIA_DEVOLUCION_DE_VENTA } },
      })
    const cierra = (pi: string) =>
      prisma.moneyAnomaly.updateMany({
        where: { stripeEventId: llaveDeLaDevolucion(pi) },
        data: { resolvedAt: new Date(), resolvedBy: 'persona', resolution: 'ya vi', resolutionKind: 'EXPLICADO' },
      })
    /** «Reembolsar» en Paquetes de Créditos › Compras. */
    const reembolsaEnAvoqado = async (id: string) => {
      await prisma.creditItemBalance.updateMany({ where: { creditPackPurchaseId: id }, data: { remainingQuantity: 0 } })
      await prisma.creditPackPurchase.update({ where: { id }, data: { status: 'REFUNDED' } })
    }
    const ABIERTO = { resolvedAt: null, dueAt: en(3) }
    const CERRADO = { resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO', dueAt: null }

    it('🔴 paquete completo con clases vivas: avisa al dueño y al gerente (no al mesero), en vivo, y abre su caso; no toca sus clases', async () => {
      const n = await negocio()
      const { pi, id } = await paquete(n)
      await revisa(n, devuelto(pi, TODO))
      const filas = await avisos(n)
      expect(filas.map(f => f.recipientId).sort()).toEqual(n.gente)
      expect(filas[0]).toMatchObject({
        type: 'ALERT',
        priority: 'HIGH',
        title: 'Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana',
        message: expect.stringMatching(
          /^Le quedan 5 clases: para quitárselas, busca «Ana» en Paquetes de Créditos › Compras .* «Reembolsar»/,
        ),
        entityType: 'CreditPackPurchase',
        entityId: id,
        actionUrl: 'menumaker/credit-packs#purchases',
        actionLabel: 'Ver compras',
      })
      expect(emitir.mock.calls.map(([a]) => a.recipientId).sort()).toEqual(n.gente)
      expect(await caso(pi)).toMatchObject({
        ...ABIERTO,
        venueId: n.venueId,
        amount: new Prisma.Decimal(1200),
        expectedState: { paymentIntentId: pi, merchantId: n.id, CreditPackPurchase: id },
        observedState: { cobrado: '1200.00', devuelto: '1200.00', avisado: '1200.00', rechazado: '0.00' },
      })
      expect(await prisma.creditPackPurchase.findUnique({ where: { id }, include: { itemBalances: true } })).toMatchObject({
        status: 'ACTIVE',
        itemBalances: [expect.objectContaining({ remainingQuantity: 5 })],
      })
    })

    it('🔴 la misma leída cada hora, y tres procesos a la vez: un solo aviso por persona y un solo caso', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      const parte = devuelto(pi, [[30_000]])
      await Promise.all([revisa(n, parte), revisa(n, parte), revisa(n, parte)])
      await revisa(n, parte)
      expect(await avisos(n)).toHaveLength(2)
      expect(await prisma.moneyAnomaly.count({ where: { stripeEventId: llaveDeLaDevolucion(pi) } })).toBe(1)
      // Con el caso ya creado, lo único que los forma es el candado de su fila.
      const entera = devuelto(pi, [[30_000], [90_000]])
      await Promise.all([revisa(n, entera), revisa(n, entera), revisa(n, entera)])
      expect(await avisos(n)).toHaveLength(4)
    })

    it('por partes: cada una avisa con el total que va, y sólo la que completa abre el caso', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      await revisa(n, devuelto(pi, [[30_000]]))
      expect(await caso(pi)).toMatchObject({ ...CERRADO, amount: new Prisma.Decimal(300) })
      await revisa(n, devuelto(pi, [[30_000], [20_000]]))
      await revisa(n, devuelto(pi, [[30_000], [20_000], [70_000]]))
      expect(await titulos(n)).toEqual([
        'Se reembolsaron en Stripe $300 del paquete «8 clases» de Ana',
        'Se reembolsaron en Stripe $500 del paquete «8 clases» de Ana',
        'Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana',
      ])
      expect((await avisos(n))[0].message).toContain(
        'Van $300 reembolsados de los $1,200 que pagó. Le quedan 5 clases: si quieres descontarle',
      )
      expect(await caso(pi)).toMatchObject({ ...ABIERTO, amount: new Prisma.Decimal(1200) })
    })

    it('🔴 pendiente: no dice nada hasta que el dinero sale, y con otra ya hecha sólo cuenta la hecha', async () => {
      const n = await negocio()
      const [sola, conOtra] = [await paquete(n), await paquete(n)]
      await revisa(n, devuelto(sola.pi, [[120_000, 'PENDING']]))
      expect(await avisos(n)).toEqual([])
      expect(await caso(sola.pi)).toBeNull()
      await revisa(
        n,
        devuelto(conOtra.pi, [
          [90_000, 'PENDING'],
          [30_000, 'SUCCEEDED'],
        ]),
      )
      await revisa(n, devuelto(sola.pi, TODO))
      expect(await titulos(n)).toEqual([
        'Se reembolsaron en Stripe $300 del paquete «8 clases» de Ana',
        'Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana',
      ])
    })

    it('🔴 una pendiente que Stripe todavía no suma en el cargo no borra lo que ya salió: ni otro aviso ni «No se completó»', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      await revisa(n, devuelto(pi, [[30_000]]))
      const conPendiente = devuelto(pi, [[90_000, 'PENDING'], [30_000]]).map(d => ({ ...d, chargeRefundedCents: 30_000 }))
      await revisa(n, conPendiente)
      expect(await avisos(n)).toHaveLength(2)
      expect((await caso(pi))!.observedState).toMatchObject({ devuelto: '300.00', rechazado: '0.00' })
    })

    it('🔴 una vieja que ya no sale en la lista sigue contando por el cargo', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      const dos = devuelto(pi, [[30_000], [20_000]])
      await revisa(n, dos)
      await revisa(n, dos.slice(1))
      expect(await titulos(n)).toEqual(['Se reembolsaron en Stripe $500 del paquete «8 clases» de Ana'])
    })

    it.each(['FAILED', 'CANCELED'] as const)('%s sin haberse avisado: no dice ni guarda nada', async status => {
      const n = await negocio()
      const { pi } = await paquete(n)
      await revisa(n, devuelto(pi, [[120_000, status]]))
      expect(await avisos(n)).toEqual([])
      expect(await caso(pi)).toBeNull()
    })

    it('🔴 Stripe la dio por hecha y días después el banco la rebotó: lo corrige, el caso sigue abierto, y si la repite vuelve a avisar', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      const rebotada = devuelto(pi, [[120_000, 'FAILED']])
      await revisa(n, devuelto(pi, TODO))
      await revisa(n, rebotada)
      await revisa(n, rebotada)
      const COMPLETA = 'Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana'
      const REBOTADA = 'No se completó el reembolso de $1,200 del paquete «8 clases» de Ana'
      expect((await avisos(n)).map(a => a.title)).toEqual([COMPLETA, COMPLETA, REBOTADA, REBOTADA])
      expect(await caso(pi)).toMatchObject({
        ...ABIERTO,
        amount: new Prisma.Decimal(1200),
        observedState: { devuelto: '0.00', avisado: '0.00', rechazado: '1200.00' },
      })
      await revisa(n, devuelto(pi, [[120_000], [120_000, 'FAILED']]))
      expect((await avisos(n)).slice(4).map(a => a.title)).toEqual([COMPLETA, COMPLETA])
      expect((await caso(pi))!.observedState).toMatchObject({ devuelto: '1200.00', rechazado: '0.00' })
    })

    it('🔴 el paquete ya estaba «Reembolsado» en Avoqado: no avisa ni deja pendiente; si el banco la rebota, eso sí lo dice', async () => {
      const n = await negocio()
      const { pi, id } = await paquete(n)
      await reembolsaEnAvoqado(id)
      await revisa(n, devuelto(pi, TODO))
      expect(await avisos(n)).toEqual([])
      expect(await caso(pi)).toMatchObject(CERRADO)
      await revisa(n, devuelto(pi, [[120_000, 'FAILED']]))
      expect(await titulos(n)).toEqual(['No se completó el reembolso de $1,200 del paquete «8 clases» de Ana'])
      expect(await caso(pi)).toMatchObject(ABIERTO)
      // La repite en Stripe: si se calla, lo último que se lee es «Devuélveselo de otra forma» y alguien paga dos veces.
      await revisa(n, devuelto(pi, [[120_000], [120_000, 'FAILED']]))
      expect((await titulos(n)).slice(1)).toEqual(['Se reembolsaron en Stripe los $1,200 del paquete «8 clases» de Ana'])
      expect(await caso(pi)).toMatchObject(CERRADO)
    })

    it('al quitarle las clases en Avoqado el caso se cierra solo; el que cerró una persona no se reabre sin algo nuevo', async () => {
      const n = await negocio()
      const [solo, persona] = [await paquete(n), await paquete(n)]
      const lee = () => revisa(n, devuelto(solo.pi, TODO), devuelto(persona.pi, TODO))
      await lee()
      await reembolsaEnAvoqado(solo.id)
      await cierra(persona.pi)
      await lee()
      expect(await caso(solo.pi)).toMatchObject(CERRADO)
      expect(await caso(persona.pi)).toMatchObject({ resolvedBy: 'persona', resolution: 'ya vi' })
      expect(await avisos(n)).toHaveLength(4)
    })

    it('🔴 lo que cerró una persona se vuelve a abrir si se mueve dinero: el banco lo rebotó', async () => {
      const n = await negocio()
      const { pi } = await paquete(n)
      await revisa(n, devuelto(pi, TODO))
      await cierra(pi)
      await revisa(n, devuelto(pi, [[120_000, 'FAILED']]))
      expect(await caso(pi)).toMatchObject(ABIERTO)
    })

    it.each([
      ['ya sin clases', { saldos: [{ queda: 0 }] }],
      ['vencido', { compra: { expiresAt: en(-1) } }],
    ])('paquete %s: lo dice sin mandar a quitar nada y no deja pendiente; si le regresa una clase, el caso se abre', async (_, o) => {
      const n = await negocio()
      const { pi, id } = await paquete(n, o)
      await revisa(n, devuelto(pi, TODO))
      expect((await avisos(n))[0].message).toBe('Ya no le queda nada por usar de ese paquete. Lo que ya reservó sigue en pie.')
      expect(await caso(pi)).toMatchObject(CERRADO)
      await prisma.creditPackPurchase.update({
        where: { id },
        data: { expiresAt: en(30), itemBalances: { updateMany: { where: {}, data: { remainingQuantity: 1 } } } },
      })
      await revisa(n, devuelto(pi, TODO))
      expect(await caso(pi)).toMatchObject(ABIERTO)
    })

    it('ilimitado: completo abre su caso; en parte no se puede ajustar y lo dice', async () => {
      const n = await negocio()
      const ilimitado = { saldos: [{ queda: 99_999, ilimitado: true }] }
      const [entero, parte] = [await paquete(n, ilimitado), await paquete(n, ilimitado)]
      await revisa(n, devuelto(entero.pi, TODO))
      await revisa(n, devuelto(parte.pi, [[30_000]]))
      const textos = (await avisos(n)).map(a => a.message)
      expect(textos[0]).toContain('Todavía puede usar su paquete: para quitárselo')
      expect(textos[2]).toContain('Todavía puede usar su paquete: acuerda con el cliente cómo queda.')
      expect(await caso(entero.pi)).toMatchObject(ABIERTO)
      expect(await caso(parte.pi)).toMatchObject(CERRADO)
    })

    it('🔴 liga de pago: abre su pago y dice cómo anotarlo; anotado en Avoqado, el caso se cierra solo y no cambia la venta', async () => {
      const n = await negocio()
      const { pi, orderId } = await venta(n, { titulo: 'Anticipo pastel de boda', order: { customerName: 'Luz', paymentStatus: 'PAID' } })
      const pago = await prisma.payment.findFirstOrThrow({ where: { processorId: pi } })
      const todo = devuelto(pi, [[50_000]], 50_000)
      await revisa(n, todo)
      const [aviso] = await avisos(n)
      expect(aviso).toMatchObject({
        title: 'Se reembolsaron en Stripe los $500 de «Anticipo pastel de boda» de Luz',
        message: expect.stringContaining(
          'toca ⋯ › «Emitir reembolso» › «Reembolsos por importe» y anota ahí 500; no le regreses el dinero otra vez.',
        ),
        actionUrl: `payments/${pago.id}`,
        actionLabel: 'Ver pago',
        entityType: 'Order',
        entityId: orderId,
      })
      expect(await caso(pi)).toMatchObject(ABIERTO)
      expect(await prisma.order.findUnique({ where: { id: orderId } })).toMatchObject({ paymentStatus: 'PAID' })
      await prisma.payment.update({ where: { id: pago.id }, data: { processorData: { refundedAmountCents: 50_000, refundedAmount: 500 } } })
      await revisa(n, todo)
      expect(await caso(pi)).toMatchObject(CERRADO)
      expect(await avisos(n)).toHaveLength(2)
    })

    it('🔴 la liga ya se había reembolsado en Avoqado («Emitir reembolso»): completa no avisa; en parte pide sólo lo que falta', async () => {
      const n = await negocio()
      const anotado = (cents: number) => ({ pago: { processorData: { refundedAmountCents: cents, refundedAmount: cents / 100 } } })
      const [completa, falta] = [await venta(n, anotado(50_000)), await venta(n, anotado(20_000))]
      await revisa(n, devuelto(completa.pi, [[50_000]], 50_000))
      expect(await avisos(n)).toEqual([])
      expect(await caso(completa.pi)).toMatchObject(CERRADO)
      await revisa(n, devuelto(falta.pi, [[50_000]], 50_000))
      expect((await avisos(n))[0].message).toContain('y anota ahí 300; no le regreses el dinero otra vez.')
    })

    it('🔴 no es de aquí: pedido en línea, depósito de una cita, cobro propio del negocio o de otra sucursal; la venta que se registra tarde sí avisa', async () => {
      const [n, otro] = [await negocio(), await negocio()]
      const pedido = await venta(n, { enLinea: true })
      const deposito = `pi_${alAzar()}`
      await prisma.reservation.create({
        data: {
          venueId: n.venueId,
          confirmationCode: `IT-${alAzar()}`,
          cancelSecret: alAzar(),
          startsAt: en(1),
          endsAt: en(1.1),
          blockedEndsAt: en(1.1),
          duration: 60,
          depositStatus: 'PAID',
          depositAmount: 200,
          depositProcessorRef: deposito,
          ecommerceMerchantId: n.id,
        },
      })
      const tarde = await venta(n, { pago: { processorId: null } })
      const deNadie = [pedido.pi, deposito, 'pi_del_negocio', (await paquete(otro)).pi, null]
      await revisa(n, ...deNadie.map(pi => devuelto(pi, TODO)), devuelto(tarde.pi, [[50_000]], 50_000))
      expect(await avisos(n)).toEqual([])
      expect(await prisma.moneyAnomaly.count({ where: { venueId: n.venueId } })).toBe(0)
      await tarde.cobro()
      await revisa(n, devuelto(tarde.pi, [[50_000]], 50_000))
      expect(await avisos(n)).toHaveLength(2)
    })

    describe('con un reclamo al banco de por medio (D7)', () => {
      const cerradaAlDevolver = { status: 'warning_closed', amountRefundedCents: 120_000 }

      it('🔴 Stripe cerró la consulta al devolver y nunca se avisó del reclamo: avisa esta', async () => {
        const n = await negocio()
        const { pi } = await paquete(n)
        await pasa(n, reclamo(pi, cerradaAlDevolver))
        expect(await avisos(n)).toEqual([])
        await revisa(n, devuelto(pi, TODO))
        expect(await avisos(n)).toHaveLength(2)
      })

      it('🔴 el aviso del reclamo ya contó ese reembolso: no sale otro, pero el caso queda abierto mientras tenga clases', async () => {
        const n = await negocio()
        const { pi, id } = await paquete(n)
        const r = reclamo(pi)
        await pasa(n, r)
        await pasa(n, { ...r, ...cerradaAlDevolver })
        await revisa(n, devuelto(pi, TODO))
        expect(await titulos(n)).toEqual([
          'Reclamaron al banco los $1,200 del paquete «8 clases» de Ana',
          'El banco cerró el reclamo del paquete «8 clases» de Ana',
        ])
        expect(await caso(pi)).toMatchObject(ABIERTO)
        await reembolsaEnAvoqado(id)
        await revisa(n, devuelto(pi, TODO))
        expect(await caso(pi)).toMatchObject(CERRADO)
        expect(await avisos(n)).toHaveLength(4)
      })

      it('un paquete reembolsado en parte que el aviso del reclamo ya contó: no sale otro', async () => {
        const n = await negocio()
        const { pi } = await paquete(n)
        await pasa(n, reclamo(pi, { amountRefundedCents: 30_000 }))
        await revisa(n, devuelto(pi, [[30_000]]))
        expect(await titulos(n)).toEqual(['Reclamaron al banco los $1,200 del paquete «8 clases» de Ana'])
      })

      it('🔴 reembolsó DESPUÉS del aviso del reclamo, o el aviso fue «Recuperaste los…», que no habla de reembolsos: avisa esta', async () => {
        const n = await negocio()
        const [despues, ganado] = [await paquete(n), await paquete(n)]
        await pasa(n, reclamo(despues.pi))
        await revisa(n, devuelto(despues.pi, [[30_000]]))
        const g = reclamo(ganado.pi, { status: 'needs_response' })
        await pasa(n, g)
        await pasa(n, { ...g, status: 'won', amountRefundedCents: 30_000 })
        await revisa(n, devuelto(ganado.pi, [[30_000]]))
        expect((await avisos(n)).filter(a => a.title.startsWith('Se reembolsaron en Stripe $300'))).toHaveLength(4)
      })

      it('una liga reembolsada durante la consulta: el aviso del reclamo dice cómo anotarla, no «no tienes que hacer nada»', async () => {
        const n = await negocio()
        const { pi } = await venta(n)
        const r = reclamo(pi, { amountCents: 50_000, chargeAmountCents: 50_000 })
        await pasa(n, r)
        await pasa(n, { ...r, status: 'warning_closed', amountRefundedCents: 50_000 })
        await revisa(n, devuelto(pi, [[50_000]], 50_000))
        const textos = (await avisos(n)).map(a => a.message)
        expect(textos).toHaveLength(4)
        expect(textos[2]).toContain('Ya le regresaste los $500. En Avoqado la venta sigue igual.')
      })

      it.each([
        ['perdido, con una parte ya reembolsada', { status: 'lost', amountCents: 30_000, amountRefundedCents: 20_000 }, 20_000],
        ['en consulta, ya reembolsada completa', { status: 'warning_needs_response', amountRefundedCents: 50_000 }, 50_000],
        ['consulta cerrada, reembolsada en parte', { status: 'warning_closed', amountRefundedCents: 20_000 }, 20_000],
      ])('🔴 liga con el reclamo %s: ese aviso no dice cómo anotarlo, así que sale también el del reembolso', async (_, r, cents) => {
        const n = await negocio()
        const { pi } = await venta(n)
        const abierto = reclamo(pi, { amountCents: 50_000, chargeAmountCents: 50_000 })
        if (r.status === 'warning_closed') await pasa(n, abierto)
        await pasa(n, { ...abierto, ...r })
        await revisa(n, devuelto(pi, [[cents]], 50_000))
        expect((await avisos(n)).at(-1)!.message).toContain(`y anota ahí ${cents / 100};`)
      })
    })

    it('sin nadie a quién avisar se vuelve a intentar: el dueño que llega después sí se entera, una vez', async () => {
      const n = await negocio({ sinGente: true })
      const { pi } = await paquete(n)
      await revisa(n, devuelto(pi, TODO))
      await cierra(pi)
      const dueno = await persona(n.venueId, StaffRole.OWNER)
      await revisa(n, devuelto(pi, TODO))
      await revisa(n, devuelto(pi, TODO))
      expect((await avisos(n)).map(a => a.recipientId)).toEqual([dueno])
      expect(await caso(pi)).toMatchObject({ resolvedBy: 'persona' })
    })

    it('en otra moneda lo dice, y el caso no guarda el importe como si fueran pesos', async () => {
      const n = await negocio()
      const { pi } = await paquete(n, { compra: { currency: 'USD' } })
      await revisa(n, devuelto(pi, TODO))
      expect(await titulos(n)).toEqual(['Se reembolsaron en Stripe los $1,200 USD del paquete «8 clases» de Ana'])
      expect((await caso(pi))!.amount).toBeNull()
      const liga = await venta(n, { titulo: 'Curso', moneda: 'USD' })
      await revisa(n, devuelto(liga.pi, [[50_000]], 50_000))
      expect((await titulos(n))[1]).toContain('los $500 USD de «Curso»')
      expect((await caso(liga.pi))!.amount).toBeNull()
    })

    it('una que truena no frena a las demás, y la cuenta sale como fallida; a la hora se completa', async () => {
      const n = await negocio()
      const [mala, buena] = [await venta(n, { pago: { processorData: { refundedAmountCents: 'x' } } }), await paquete(n)]
      const lee = () => revisa(n, devuelto(mala.pi, [[50_000]], 50_000), devuelto(buena.pi, TODO))
      await expect(lee()).rejects.toThrow()
      expect(await caso(mala.pi)).toBeNull()
      expect(await caso(buena.pi)).not.toBeNull()
      await prisma.payment.updateMany({ where: { processorId: mala.pi }, data: { processorData: {} } })
      await lee()
      expect(await avisos(n)).toHaveLength(4)
    })
  })
})
