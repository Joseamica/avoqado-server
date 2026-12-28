/**
 * Integration (REAL DB) — la revisión de cada hora de los reclamos al banco, cuenta por cuenta de Stripe (hz:0e9fdf20:D7, y las citas en
 * hz:0e9fdf20:D5), y la de lo que el negocio reembolsó desde su Stripe (hz:866db0a4:D1). Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const listDisputes = jest.fn()
const listAccountRefunds = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => ({ listDisputes, listAccountRefunds }) }))
// A quién se le avisa lo prueba `reclamoDeVenta.integration`; el de verdad arrastra los sockets y la terminal.
const mockDuenos = jest.fn(async (_venueId: string): Promise<Array<{ staffId: string }>> => [])
jest.mock('@/services/tpv/avisoDeCobroTardio', () => ({ __esModule: true, duenosYGerentes: (v: string) => mockDuenos(v) }))

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { revisarDevolucionesDeVentas } from '@/services/payments/devolucionDeVenta'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import { CATEGORIA_RECLAMO_DE_CITA } from '@/services/payments/reclamoDeCita'
import { CATEGORIA_SIN_REVISAR, revisarReclamos } from '@/services/payments/reclamosAlBanco'

const RUN = Date.now()
const DIA = 86_400_000
const hace = (dias: number) => new Date(Date.now() - dias * DIA)
const alAzar = () => Math.random().toString(36).slice(2, 10)

describe('revisarReclamos: qué cuentas se leen y qué pasa si una falla (integration, real DB)', () => {
  let orgId: string | undefined
  let proveedores: Record<'STRIPE_CONNECT' | 'BLUMON', string>

  /** Un negocio con su cuenta en línea y, si se pide, algo cobrado hace `dias`. */
  async function negocio(
    o: { cobro?: 'pago' | 'paquete' | 'cita'; dias?: number; cuenta?: Partial<Prisma.EcommerceMerchantUncheckedCreateInput> } = {},
  ) {
    const marca = `${RUN}-${alAzar()}`
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST RECLAMO',
        slug: `itest-reclamo-${marca}`,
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
        venueId: venue.id,
        businessName: 'Pagos en línea de prueba',
        contactEmail: `itest-${marca}@example.test`,
        publicKey: `pk_test_${marca}`,
        secretKeyHash: `hash-${marca}`,
        providerId: proveedores.STRIPE_CONNECT,
        providerMerchantId: `acct_${marca}`,
        providerCredentials: { connectAccountId: `acct_${marca}` },
        channelName: 'Web',
        ...o.cuenta,
      },
    })
    const cuando = hace(o.dias ?? 1)
    if (o.cobro === 'pago') {
      const order = await prisma.order.create({
        data: { venueId: venue.id, orderNumber: `IT-${marca}`, subtotal: 500, taxAmount: 0, total: 500 },
      })
      await prisma.payment.create({
        data: {
          venueId: venue.id,
          orderId: order.id,
          ecommerceMerchantId: cuenta.id,
          amount: 500,
          method: 'CREDIT_CARD',
          status: 'COMPLETED',
          processor: 'stripe',
          processorId: `pi_${marca}`,
          source: 'WEB',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 500,
          createdAt: cuando,
        },
      })
    }
    if (o.cobro === 'cita')
      await prisma.reservation.create({
        data: {
          venueId: venue.id,
          confirmationCode: `IT-${marca}`,
          startsAt: cuando,
          endsAt: cuando,
          blockedEndsAt: cuando,
          duration: 60,
          depositStatus: 'PAID',
          depositPaidAt: cuando,
          depositProcessorRef: `pi_${marca}`,
        },
      })
    if (o.cobro === 'paquete') {
      const customer = await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' } })
      const creditPack = await prisma.creditPack.create({ data: { venueId: venue.id, name: '8 clases', price: 1200 } })
      await prisma.creditPackPurchase.create({
        data: {
          venueId: venue.id,
          customerId: customer.id,
          creditPackId: creditPack.id,
          amountPaid: 1200,
          purchasedAt: cuando,
          stripePaymentIntentId: `pi_${marca}`,
        },
      })
    }
    return { venueId: venue.id, cuentaId: cuenta.id }
  }
  const leidas = () => listDisputes.mock.calls.map(([c]) => c.id as string)
  const casos = (cuentaId: string) =>
    prisma.moneyAnomaly.findMany({ where: { category: CATEGORIA_SIN_REVISAR, stripeEventId: `reclamos-sin-revisar:${cuentaId}` } })
  const fallan = (...ids: string[]) =>
    listDisputes.mockImplementation(async c => {
      if (ids.includes(c.id)) throw new Error('account_invalid')
      return []
    })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST RECLAMO Org', email: `itest-reclamo-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    // Códigos únicos que comparten otras pruebas: se reúsan y no se borran.
    const proveedor = (code: string) =>
      prisma.paymentProvider.upsert({
        where: { code },
        create: { code, name: code, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    proveedores = { STRIPE_CONNECT: (await proveedor('STRIPE_CONNECT')).id, BLUMON: (await proveedor('BLUMON')).id }
  })
  beforeEach(() => listDisputes.mockReset().mockResolvedValue([]))
  afterAll(async () => {
    if (!orgId) return
    const venues = { venue: { organizationId: orgId } }
    const ids = (await prisma.venue.findMany({ where: { organizationId: orgId }, select: { id: true }, take: 500 })).map(v => v.id)
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids } } })
    await prisma.creditPackPurchase.deleteMany({ where: venues })
    await prisma.creditPack.deleteMany({ where: venues })
    await prisma.customer.deleteMany({ where: venues })
    await prisma.reservation.deleteMany({ where: venues })
    await prisma.payment.deleteMany({ where: venues })
    await prisma.order.deleteMany({ where: venues })
    await prisma.ecommerceMerchant.deleteMany({ where: venues })
    await prisma.venue.deleteMany({ where: { organizationId: orgId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })

  it.each(['pago', 'paquete', 'cita'] as const)(
    'un negocio que cobró en línea (%s) se revisa, desde hace 540 días, con 10 s y sin reintentos',
    async cobro => {
      const { cuentaId } = await negocio({ cobro })
      const ahora = new Date()
      await revisarReclamos(ahora)
      const llamada = listDisputes.mock.calls.find(([c]) => c.id === cuentaId)!
      expect(llamada[1]).toEqual({ createdSince: new Date(ahora.getTime() - 540 * DIA) })
      expect(llamada[2]).toEqual({ timeoutMs: 10_000, maxNetworkRetries: 0 })
    },
  )

  it('sin nada cobrado en línea en 540 días no se le pregunta a Stripe', async () => {
    const nada = await negocio()
    const viejo = await negocio({ cobro: 'pago', dias: 541 })
    await revisarReclamos()
    expect(leidas()).not.toContain(nada.cuentaId)
    expect(leidas()).not.toContain(viejo.cuentaId)
  })

  it('una cuenta apagada también; una que no es de Stripe o sin conectar, no', async () => {
    const apagada = await negocio({ cobro: 'pago', cuenta: { active: false } })
    const blumon = await negocio({ cobro: 'pago', cuenta: { providerId: proveedores.BLUMON } })
    const sinConectar = await negocio({ cobro: 'pago', cuenta: { providerMerchantId: null } })
    await revisarReclamos()
    expect(leidas()).toContain(apagada.cuentaId)
    expect(leidas()).not.toContain(blumon.cuentaId)
    expect(leidas()).not.toContain(sinConectar.cuentaId)
  })

  it('la que no se pudo leer abre UN caso, también tras varias horas fallando, y las demás se leen', async () => {
    const [a, b, c] = [await negocio({ cobro: 'pago' }), await negocio({ cobro: 'pago' }), await negocio({ cobro: 'pago' })]
    fallan(b.cuentaId)
    await revisarReclamos()
    await revisarReclamos()
    expect(await casos(b.cuentaId)).toEqual([
      expect.objectContaining({ venueId: b.venueId, amount: null, resolvedAt: null, observedState: { motivo: 'account_invalid' } }),
    ])
    expect(await casos(a.cuentaId)).toEqual([])
    expect(await casos(c.cuentaId)).toEqual([])
    expect(leidas()).toEqual(expect.arrayContaining([a.cuentaId, c.cuentaId]))
  })

  it('al volver a leerla se borra su caso, también si una persona lo cerró; si falla otra vez, nace otro', async () => {
    const { cuentaId } = await negocio({ cobro: 'pago' })
    fallan(cuentaId)
    await revisarReclamos()
    const [primero] = await casos(cuentaId)
    await prisma.moneyAnomaly.update({ where: { id: primero.id }, data: { resolvedAt: new Date(), resolutionKind: 'EXPLICADO' } })
    fallan()
    await revisarReclamos()
    expect(await casos(cuentaId)).toEqual([])
    fallan(cuentaId)
    await revisarReclamos()
    const [otro] = await casos(cuentaId)
    expect(otro.id).not.toBe(primero.id)
    expect(otro.resolvedAt).toBeNull()
  })

  const reclamo = (paymentIntentId: string | null, extra: Partial<DisputeState> = {}): DisputeState => ({
    id: `du_${alAzar()}${alAzar()}`,
    status: 'needs_response',
    reason: 'fraudulent',
    amountCents: 50_000,
    currency: 'MXN',
    chargeAmountCents: 50_000,
    amountRefundedCents: 0,
    dueBy: null,
    paymentIntentId,
    metadata: {},
    ...extra,
  })
  /** Lo que Stripe contesta de cada cuenta. */
  const contesta = (porCuenta: Record<string, DisputeState[]>) => listDisputes.mockImplementation(async c => porCuenta[c.id] ?? [])
  const susReclamos = async (venueId: string) =>
    (await prisma.moneyAnomaly.findMany({ where: { venueId, category: { not: CATEGORIA_SIN_REVISAR } }, select: { stripeEventId: true } }))
      .map(c => c.stripeEventId)
      .sort()
  const suCita = (venueId: string) => prisma.reservation.findFirstOrThrow({ where: { venueId } })
  const suPago = async (venueId: string) => (await prisma.payment.findFirstOrThrow({ where: { venueId } })).processorId

  it('un reclamo de una venta deja su caso, y el de una cita (hz:0e9fdf20:D5) el suyo', async () => {
    const { cuentaId, venueId } = await negocio({ cobro: 'pago' })
    const pago = await suPago(venueId)
    const [venta, cita] = [reclamo(pago), reclamo(pago, { metadata: { reservationId: 'x' } })]
    contesta({ [cuentaId]: [venta, cita] })
    await revisarReclamos()
    expect(await susReclamos(venueId)).toEqual([`reclamo-venta:${venta.id}`, `reclamo:${cita.id}`])
  })

  describe('las citas y las clases (hz:0e9fdf20:D5)', () => {
    /** El de la cita de ese negocio. */
    const deSuCita = async (venueId: string, extra: Partial<DisputeState> = {}) => {
      const { id, depositProcessorRef } = await suCita(venueId)
      return reclamo(depositProcessorRef, { metadata: { reservationId: id }, ...extra })
    }

    it('una cita en DISPUTED pagada hace 600 días sigue mirándose', async () => {
      const [enDisputa, pagada] = [await negocio({ cobro: 'cita', dias: 600 }), await negocio({ cobro: 'cita', dias: 600 })]
      await prisma.reservation.updateMany({ where: { venueId: enDisputa.venueId }, data: { depositStatus: 'DISPUTED' } })
      await revisarReclamos()
      expect(leidas()).toContain(enDisputa.cuentaId)
      expect(leidas()).not.toContain(pagada.cuentaId)
    })

    it('sólo entran los que traen reservationId: una liga, un paquete, un pedido y un cobro propio del negocio se ignoran; una cita entra', async () => {
      const [ventas, cita] = [await negocio({ cobro: 'paquete' }), await negocio({ cobro: 'cita' })]
      const { stripePaymentIntentId } = await prisma.creditPackPurchase.findFirstOrThrow({ where: { venueId: ventas.venueId } })
      const deLaCita = await deSuCita(cita.venueId)
      contesta({
        [ventas.cuentaId]: [
          reclamo('pi_liga', { metadata: { type: 'payment_link' } }),
          reclamo(stripePaymentIntentId),
          reclamo('pi_pedido', { metadata: { orderId: 'o' } }),
          reclamo('pi_propio'),
        ],
        [cita.cuentaId]: [deLaCita],
      })
      await revisarReclamos()
      const deCitas = (venueId: string) => prisma.moneyAnomaly.findMany({ where: { venueId, category: CATEGORIA_RECLAMO_DE_CITA } })
      expect(await deCitas(ventas.venueId)).toEqual([])
      expect(await deCitas(cita.venueId)).toEqual([expect.objectContaining({ stripeEventId: `reclamo:${deLaCita.id}` })])
      expect(await suCita(cita.venueId)).toMatchObject({ depositStatus: 'DISPUTED' })
    })

    it('segunda corrida sin novedades: ninguna transacción', async () => {
      const { cuentaId, venueId } = await negocio({ cobro: 'cita' })
      // Con dueño: sin nadie a quién avisar, el reclamo no queda «avisado» y se vuelve a intentar (`reclamo-al-banco.integration`).
      const { id: staffId } = await prisma.staff.create({
        data: { email: `itest-reclamo-${RUN}-${alAzar()}@example.test`, firstName: 'IT', lastName: 'OWNER' },
      })
      mockDuenos.mockResolvedValueOnce([{ staffId }])
      contesta({ [cuentaId]: [await deSuCita(venueId), await deSuCita(venueId, { status: 'won' })] })
      await revisarReclamos()
      const transacciones = jest.spyOn(prisma, '$transaction')
      try {
        await revisarReclamos()
        expect(transacciones).not.toHaveBeenCalled()
      } finally {
        transacciones.mockRestore()
      }
      expect(await suCita(venueId)).toMatchObject({ depositStatus: 'DISPUTED' })
      // El aviso se va con su persona (`onDelete: Cascade`).
      await prisma.staff.delete({ where: { id: staffId } })
    })

    it('un caso sin cita se vuelve a intentar aunque Stripe diga lo mismo', async () => {
      const { cuentaId, venueId } = await negocio({ cobro: 'cita' })
      const { id } = await suCita(venueId)
      const tarde = `pi_tarde_${alAzar()}`
      contesta({ [cuentaId]: [reclamo(tarde, { metadata: { reservationId: id } })] })
      await revisarReclamos()
      expect(await suCita(venueId)).toMatchObject({ depositStatus: 'PAID' })
      await prisma.reservation.update({ where: { id }, data: { depositProcessorRef: tarde } })
      await revisarReclamos()
      expect(await suCita(venueId)).toMatchObject({ depositStatus: 'DISPUTED' })
    })

    it('un reclamo que truena no frena a los demás de su cuenta; una falla en ventas no frena a las citas, ni al revés', async () => {
      /** Un importe que no cabe en la base: su transacción truena. */
      const TRUENA = { amountCents: 9e15, chargeAmountCents: 9e15 }
      const [citas, falla] = [await negocio({ cobro: 'cita' }), await negocio({ cobro: 'cita' })]
      contesta({ [citas.cuentaId]: [await deSuCita(citas.venueId, TRUENA), await deSuCita(citas.venueId)] })
      await revisarReclamos()
      expect(await suCita(citas.venueId)).toMatchObject({ depositStatus: 'DISPUTED' })
      expect(await casos(citas.cuentaId)).toHaveLength(1)

      // El mismo negocio con una venta: truena la venta y la cita entra; luego truena la cita y la venta entra.
      const pago = `pi_venta_${alAzar()}`
      const order = await prisma.order.create({
        data: { venueId: falla.venueId, orderNumber: `IT-${alAzar()}`, subtotal: 500, taxAmount: 0, total: 500 },
      })
      await prisma.payment.create({
        data: {
          venueId: falla.venueId,
          orderId: order.id,
          ecommerceMerchantId: falla.cuentaId,
          amount: 500,
          method: 'CREDIT_CARD',
          status: 'COMPLETED',
          processor: 'stripe',
          processorId: pago,
          source: 'WEB',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 500,
        },
      })
      contesta({ [falla.cuentaId]: [reclamo(pago, TRUENA), await deSuCita(falla.venueId)] })
      await revisarReclamos()
      expect(await suCita(falla.venueId)).toMatchObject({ depositStatus: 'DISPUTED' })
      expect(await casos(falla.cuentaId)).toHaveLength(1)

      const venta = reclamo(pago)
      contesta({ [falla.cuentaId]: [venta, await deSuCita(falla.venueId, TRUENA)] })
      await revisarReclamos()
      expect(await susReclamos(falla.venueId)).toContain(`reclamo-venta:${venta.id}`)
      expect(await casos(falla.cuentaId)).toHaveLength(1)
    })
  })

  it('hz:866db0a4:D1: los reembolsos se leen desde hace 75 días; la cuenta que falla no frena a las demás ni abre un caso', async () => {
    // La buena cobró hace 539 días: todavía se puede reembolsar.
    const [mala, buena] = [await negocio({ cobro: 'pago' }), await negocio({ cobro: 'pago', dias: 539 })]
    const [nada, vieja] = [await negocio(), await negocio({ cobro: 'pago', dias: 541 })]
    const { processorId } = await prisma.payment.findFirstOrThrow({ where: { venueId: buena.venueId } })
    const ahora = new Date()
    listAccountRefunds.mockImplementation(async c => {
      if (c.id === mala.cuentaId) throw new Error('account_invalid')
      if (c.id !== buena.cuentaId) return []
      return [
        {
          refundId: 're_1',
          status: 'SUCCEEDED',
          amountCents: 50_000,
          failureReason: null,
          createdAt: ahora,
          metadata: {},
          paymentIntentId: processorId,
          chargeAmountCents: 50_000,
          chargeRefundedCents: 50_000,
        },
      ]
    })
    await revisarDevolucionesDeVentas(ahora)
    const leida = (id: string) => listAccountRefunds.mock.calls.find(([c]) => c.id === id)
    expect(leida(buena.cuentaId)!.slice(1)).toEqual([
      { createdSince: new Date(ahora.getTime() - 75 * DIA) },
      { timeoutMs: 10_000, maxNetworkRetries: 0 },
    ])
    expect([leida(nada.cuentaId), leida(vieja.cuentaId)]).toEqual([undefined, undefined])
    expect(await prisma.moneyAnomaly.findMany({ where: { venueId: { in: [mala.venueId, buena.venueId] } } })).toEqual([
      expect.objectContaining({ venueId: buena.venueId, stripeEventId: `devolucion-venta:${processorId}`, resolvedAt: null }),
    ])
  })
})
