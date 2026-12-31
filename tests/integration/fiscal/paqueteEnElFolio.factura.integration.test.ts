/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 24: la factura de un folio con paquete.
 *
 * El folio nace por el escritor de verdad (`quoteCart` + `crearCuentaDelPedidoEnTx`), así que la foto y el IVA del renglón son los que
 * guarda la tienda. En la factura del cliente el paquete sale con su clave y unidad SAT de la foto, su nombre y el IVA de su renglón; en la
 * global, el XML sigue con `01010101`/`ACT` y la clave de la foto queda en el detalle del ticket. El PAC es SIEMPRE un doble.
 */
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { registrarDevolucionPorFuera } from '@/services/creditPacks/devolucionPorFuera'
import { recalcularCasoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { devolverPaquete } from '@/services/creditPacks/puertaDelPaquete'
import { cancelCfdi, issueCfdiForOrder } from '@/services/fiscal/cfdi.service'
import { issueGlobalForEmisor } from '@/services/fiscal/cfdiGlobal.service'
import { emitRefundCreditNote, olvidarGlobalesEvaluadas } from '@/services/fiscal/cfdiCreditNote.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { ProviderHttpError } from '@/services/fiscal/providers/facturapi.provider'
import { crearCuentaDelPedidoEnTx, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import { quoteCart, type CartItemInput } from '@/services/online-ordering/quote.service'
import { applyManualDiscount } from '@/services/tpv/discount.tpv.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

const NOW = new Date('2026-06-03T17:00:00Z')
const MAYO = new Date('2026-05-15T12:00:00Z')
const receptor = { rfc: 'EKU9003173C9', razonSocial: 'ESCUELA KEMPER URGATE', regimenFiscal: '601', codigoPostal: '64000', usoCfdi: 'G03' }
const CLAVES_DEL_PAQUETE = { satProductKey: '91101504', satUnitKey: 'E48' }
const CLAVES_DEL_SHAKE = { satProductKey: '50202306', satUnitKey: 'H87' }
/** Las que toma un renglón sin producto: las de un restaurante (`sectorSatDefaults`), el giro de este negocio. */
const CLAVES_DEL_GIRO = { satProductKey: '90101500', satUnitKey: 'E48' }
const GENERICAS = { satProductKey: '01010101', satUnitKey: 'ACT' }
const IVA_16 = [{ type: 'IVA', factor: 'Tasa', rate: 0.16, withholding: false }]
const EXENTO = [{ type: 'IVA', factor: 'Exento', rate: 0, withholding: false }]
const timbrada = () => ({
  providerInvoiceId: randomUUID(),
  uuid: randomUUID(),
  serie: 'F',
  folio: String(Math.floor(Math.random() * 1e6)),
  totalCents: 0,
  stampedAt: new Date(),
  status: 'valid' as const,
})

describe('Paquete en el folio: la factura (integración, base real)', () => {
  const fixture = `paquete-factura-${randomUUID()}`
  let venueId: string | undefined
  let fiscalEmisorId: string
  let customerId: string
  let staffId: string
  let shake: CartItemInput
  /** Un paquete de clases al 16 % y otro de clases exentas. */
  let paquete: CartItemInput
  let paqueteExento: CartItemInput
  const provider = {
    name: 'facturapi',
    createInvoice: jest.fn(),
    createGlobalInvoice: jest.fn(),
    createCreditNote: jest.fn(),
    cancelInvoice: jest.fn(),
    getCancellationStatus: jest.fn(),
    findByExternalId: jest.fn(),
    getInvoice: jest.fn(),
    downloadXml: jest.fn(),
    downloadPdf: jest.fn(),
  }

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
    const v = (venueId = (await prisma.venue.create({ data: { id: fixture, organizationId: fixture, name: fixture, slug: fixture } })).id)
    await encenderIvaPorProducto(v)
    const categoryId = (await prisma.menuCategory.create({ data: { venueId: v, name: fixture, slug: fixture } })).id
    shake = {
      productId: (
        await prisma.product.create({
          data: { venueId: v, categoryId, name: 'Shake', sku: `${fixture}-sh`, price: 100, availableOnline: true, ...CLAVES_DEL_SHAKE },
        })
      ).id,
      quantity: 1,
    }
    const crearPaquete = async (name: string, ivaTratamiento: 'IVA_16' | 'EXENTO'): Promise<CartItemInput> => {
      const clase = await prisma.product.create({
        data: {
          venueId: v,
          categoryId,
          name: `Clase ${name}`,
          sku: `${fixture}-${ivaTratamiento}`,
          type: 'CLASS',
          price: 200,
          ivaTratamiento,
          ...CLAVES_DEL_PAQUETE,
        },
      })
      const pack = await prisma.creditPack.create({
        data: { venueId: v, name, price: 1000, validityDays: 30, items: { create: [{ productId: clase.id, quantity: 10 }] } },
      })
      return { creditPackId: pack.id, quantity: 1 }
    }
    paquete = await crearPaquete('10 clases', 'IVA_16')
    paqueteExento = await crearPaquete('10 clases exentas', 'EXENTO')
    customerId = (await prisma.customer.create({ data: { venueId: v, firstName: 'Ana' } })).id
    staffId = (
      await prisma.staff.create({
        data: {
          email: `${fixture}@staff.test`,
          firstName: 'Gerente',
          lastName: 'Prueba',
          venues: { create: { venueId: v, role: 'MANAGER' } },
        },
      })
    ).id
    await prisma.onlineOrderingSettings.create({ data: { venueId: v, enabled: true, requiresAcceptance: false, acceptsPayAtPickup: true } })
    fiscalEmisorId = (
      await prisma.fiscalEmisor.create({
        data: {
          venueId: v,
          rfc: 'AAA010101AAA',
          legalName: fixture,
          regimenFiscal: '601',
          lugarExpedicion: '01000',
          csdStatus: 'ACTIVE',
          globalPeriodicity: 'MENSUAL',
          invoiceCashSales: true,
        },
      })
    ).id
    await prisma.paymentProvider.create({
      data: { id: fixture, code: fixture, name: fixture, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    await prisma.merchantAccount.create({
      data: { id: fixture, providerId: fixture, externalMerchantId: fixture, credentialsEncrypted: {} },
    })
    await prisma.merchantFiscalConfig.create({
      data: {
        venueId,
        merchantAccountId: fixture,
        fiscalEmisorId,
        facturacionEnabled: true,
        autofacturaEnabled: true,
        includeInGlobal: true,
      },
    })
  })

  async function limpiarVentas() {
    if (!venueId) return
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdi.deleteMany({ where: { venueId } })
    await prisma.moneyAnomaly.deleteMany({ where: { venueId } })
    await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
  }
  beforeEach(async () => {
    await limpiarVentas()
    olvidarGlobalesEvaluadas()
    for (const f of Object.values(provider)) if (typeof f === 'function') (f as jest.Mock).mockReset()
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as any)
    for (const f of [provider.createInvoice, provider.createGlobalInvoice, provider.createCreditNote])
      f.mockImplementation(async () => timbrada())
    provider.findByExternalId.mockResolvedValue(null)
    provider.cancelInvoice.mockResolvedValue({ status: 'canceled', cancelledAt: new Date() })
    provider.getCancellationStatus.mockResolvedValue({ status: 'canceled', cancelledAt: new Date() })
    provider.getInvoice.mockImplementation(async (id: string) => ({ ...timbrada(), providerInvoiceId: id }))
    provider.downloadXml.mockImplementation(async (id: string) => xmlDeLaFila(prisma, id))
    provider.downloadPdf.mockResolvedValue(Buffer.from('%PDF'))
  })
  afterAll(async () => {
    if (!venueId) return
    await limpiarVentas()
    await prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } })
    await prisma.creditPack.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.onlineOrderingSettings.deleteMany({ where: { venueId } })
    if (fiscalEmisorId) await prisma.merchantFiscalConfig.deleteMany({ where: { fiscalEmisorId } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    await prisma.merchantAccount.deleteMany({ where: { id: fixture } })
    await prisma.paymentProvider.deleteMany({ where: { id: fixture } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: fixture } })
  })

  /** Un folio de la tienda, por su escritor real, cobrado completo en mayo con la terminal del negocio. `antesDeCobrar`: lo que hace la caja. */
  async function folio(carrito: CartItemInput[], antesDeCobrar?: (orderId: string) => Promise<unknown>) {
    const q = await quoteCart(venueId!, carrito, { customerId })
    expect(q.issues).toEqual([])
    const { orderId } = await prisma.$transaction(tx =>
      crearCuentaDelPedidoEnTx(tx as unknown as TxConReintento, {
        venueId: venueId!,
        externalId: `web:${randomUUID()}`,
        orderNumber: `W-${randomUUID().slice(0, 8)}`,
        quote: toQuoteSnapshot(q),
        customer: { name: 'Ana', phone: null, email: null },
        customerId,
        note: null,
        paymentMode: 'PAY_AT_PICKUP',
      }),
    )
    await antesDeCobrar?.(orderId)
    const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
    return prisma.order.update({
      where: { id: orderId },
      data: {
        paymentStatus: 'PAID',
        payments: {
          create: {
            venueId: venueId!,
            merchantAccountId: fixture,
            amount: total,
            feePercentage: 0,
            feeAmount: 0,
            netAmount: total,
            method: 'CREDIT_CARD',
            status: 'COMPLETED',
            createdAt: MAYO,
          },
        },
      },
      include: { items: { orderBy: { sequence: 'asc' } } },
    })
  }
  type Folio = Awaited<ReturnType<typeof folio>>
  const renglonDelPaquete = (o: Folio) => o.items.find(i => i.creditPackId)!
  const facturar = (orderId: string) => issueCfdiForOrder({ orderId, receptor, sandbox: true, expectedVenueId: venueId })
  const conceptos = (llamada = 0): any[] => provider.createInvoice.mock.calls[llamada][0].items
  const conceptoDe = (nombre: string, llamada = 0) => conceptos(llamada).find(i => i.description === nombre)
  const laGlobal = async () => {
    const g = await issueGlobalForEmisor({ emisorId: fiscalEmisorId, now: NOW, sandbox: true })
    expect(g.status).toBe('STAMPED')
    return prisma.cfdi.findUniqueOrThrow({ where: { id: g.cfdi.id } })
  }

  it('el CFDI nominativo de shake $100 + paquete $1,000 cuadra al centavo con lo cobrado y trae 91101504/E48', async () => {
    const o = await folio([shake, paquete])
    // La dueña cambia la clave de la clase después de vender: manda la foto de lo vendido.
    await prisma.product.updateMany({ where: { venueId, type: 'CLASS' }, data: { satProductKey: '86132000' } })
    try {
      expect((await facturar(o.id)).status).toBe('STAMPED')
    } finally {
      await prisma.product.updateMany({ where: { venueId, type: 'CLASS' }, data: CLAVES_DEL_PAQUETE })
    }
    expect(conceptos()).toHaveLength(2)
    expect(conceptoDe('10 clases')).toMatchObject({
      ...CLAVES_DEL_PAQUETE,
      quantity: 1,
      unitPriceCents: 100000,
      discountCents: 0,
      objetoImp: '02',
      taxes: IVA_16,
      taxIncluded: true,
    })
    expect(conceptoDe('Shake')).toMatchObject({ ...CLAVES_DEL_SHAKE, unitPriceCents: 10000, taxes: IVA_16 })
    const cfdi = await prisma.cfdi.findFirstOrThrow({ where: { orderId: o.id } })
    expect(cfdi.totalCents).toBe(110000)
    expect(cfdi.subtotalCents + cfdi.taxCents).toBe(110000)
    expect((cfdi.entrada as any).renglones).toContainEqual({ orderItemId: renglonDelPaquete(o).id, tratamiento: 'IVA_16' })
  })

  it.each([
    ['del giro', null, CLAVES_DEL_GIRO],
    ['de su categoría', '86101700', { satProductKey: '86101700', satUnitKey: 'E48' }],
  ])(
    'una clase sin clave propia: el paquete se vende con la %s, y la factura sale con la de su foto',
    async (_caso, deLaCategoria, claves) => {
      const sufijo = `${fixture}-${deLaCategoria}`
      const categoria = await prisma.menuCategory.create({
        data: { venueId: venueId!, name: sufijo, slug: sufijo, defaultSatProductKey: deLaCategoria },
      })
      const clase = await prisma.product.create({
        data: { venueId: venueId!, categoryId: categoria.id, name: 'Barre', sku: sufijo, type: 'CLASS', price: 200 },
      })
      const pack = await prisma.creditPack.create({
        data: {
          venueId: venueId!,
          name: 'Barre x10',
          price: 1000,
          validityDays: 30,
          items: { create: [{ productId: clase.id, quantity: 10 }] },
        },
      })
      const o = await folio([{ creditPackId: pack.id, quantity: 1 }])
      expect((renglonDelPaquete(o).creditPackSnapshot as any).items).toEqual([expect.objectContaining(claves)])
      // Lo que la dueña ponga después no cambia lo vendido.
      await prisma.menuCategory.update({
        where: { id: categoria.id },
        data: { defaultSatProductKey: '86132000', defaultSatUnitKey: 'H87' },
      })
      expect((await facturar(o.id)).status).toBe('STAMPED')
      expect(conceptoDe('Barre x10')).toMatchObject(claves)
    },
  )

  it('con 10 % de descuento en la cuenta, el shake sale con sus $10 y el paquete con 0; el total es lo cobrado', async () => {
    const o = await folio([shake, paquete], orderId => applyManualDiscount(venueId!, orderId, 'PERCENTAGE', 10, 'Diez', undefined))
    expect((await facturar(o.id)).status).toBe('STAMPED')
    expect(conceptos()).toHaveLength(2)
    expect(conceptoDe('10 clases')).toMatchObject({ unitPriceCents: 100000, discountCents: 0, taxes: IVA_16 })
    expect(conceptoDe('Shake')).toMatchObject({ unitPriceCents: 10000, discountCents: 1000, taxes: IVA_16 })
    expect((await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } })).amount.toFixed(2)).toBe('1090.00')
    expect((await prisma.cfdi.findFirstOrThrow({ where: { orderId: o.id } })).totalCents).toBe(109000)
  })

  it('un renglón sin producto que no es paquete sale como siempre: sin claves de ninguna foto, en la del cliente y en la global', async () => {
    const conImporteLibre = () =>
      folio([shake], async orderId => {
        await prisma.orderItem.create({
          data: { orderId, productName: 'Importe libre', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50, sequence: 1 },
        })
        await prisma.order.update({ where: { id: orderId }, data: { subtotal: 150, total: 150, remainingBalance: 150 } })
      })
    const enLaGlobal = await conImporteLibre()
    const g = await laGlobal()
    expect(g.totalCents).toBe(15000)
    const real = (g.entrada as any).ordenes
      .find((x: any) => x.orderId === enLaGlobal.id)
      .conceptosReales.find((r: any) => r.descripcion === 'Importe libre')
    expect(real).toMatchObject({ productId: null, precio: '50.000000', tratamiento: 'IVA_16' })
    expect(real).not.toHaveProperty('satProductKey')
    expect(real).not.toHaveProperty('satUnitKey')

    const delCliente = await conImporteLibre()
    expect((await facturar(delCliente.id)).status).toBe('STAMPED')
    expect(conceptoDe('Importe libre')).toMatchObject({ ...CLAVES_DEL_GIRO, unitPriceCents: 5000, taxes: IVA_16 })
    expect((await prisma.cfdi.findFirstOrThrow({ where: { orderId: delCliente.id } })).totalCents).toBe(15000)
  })

  it('un paquete exento se factura exento, y lo sigue siendo al reintentar tras un rechazo del PAC y tras cancelar la factura', async () => {
    const o = await folio([shake, paqueteExento])
    provider.createInvoice.mockRejectedValueOnce(new ProviderHttpError(400, 'invalid_request', 'bad'))
    expect((await facturar(o.id)).status).toBe('STAMP_FAILED')
    const ivaDelRenglon = async () =>
      (await prisma.orderItem.findUniqueOrThrow({ where: { id: renglonDelPaquete(o).id }, select: { ivaTratamiento: true } }))
        .ivaTratamiento
    // El rechazo soltó el sello: el renglón del paquete no tiene producto al cual volver, así que conserva el IVA con que nació.
    expect(await prisma.orderItemSelloIva.count({ where: { orderItem: { orderId: o.id } } })).toBe(0)
    expect(await ivaDelRenglon()).toBe('EXENTO')
    const r = await facturar(o.id)
    expect(r.status).toBe('STAMPED')
    for (const llamada of [0, 1]) {
      expect(conceptoDe('10 clases exentas', llamada)).toMatchObject({ ...CLAVES_DEL_PAQUETE, unitPriceCents: 100000, taxes: EXENTO })
      expect(conceptoDe('Shake', llamada)).toMatchObject({ taxes: IVA_16 })
    }
    expect(await prisma.cfdi.findFirstOrThrow({ where: { orderId: o.id } })).toMatchObject({ totalCents: 110000, taxCents: 1379 })

    await cancelCfdi({ cfdiId: r.cfdi.id, motivo: '02', sandbox: true, expectedVenueId: venueId })
    expect((await prisma.cfdi.findUniqueOrThrow({ where: { id: r.cfdi.id } })).status).toBe('CANCELLED')
    expect(await ivaDelRenglon()).toBe('EXENTO')
    // El shake sí vuelve a seguir a su producto, como hoy.
    expect(await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id, creditPackId: null } })).toMatchObject({
      ivaTratamiento: null,
    })
  })

  it('el XML de la global trae 01010101/ACT y el paquete suma en el grupo de su IVA; el detalle interno del ticket guarda 91101504/E48', async () => {
    const todo16 = await folio([shake, paquete])
    const mezclado = await folio([shake, paqueteExento])
    const sinPaquete = await folio([shake])
    const g = await laGlobal()
    const enviados = provider.createGlobalInvoice.mock.calls[0][0].items as any[]
    for (const it of enviados) expect(it).toMatchObject(GENERICAS)
    expect(enviados).toHaveLength(3)
    expect(g.totalCents).toBe(110000 + 110000 + 10000)

    const ticket = (o: Folio) => (g.entrada as any).ordenes.find((x: any) => x.orderId === o.id)
    const real = (o: Folio, nombre: string) => ticket(o).conceptosReales.find((r: any) => r.descripcion === nombre)
    expect(ticket(todo16).porTratamiento).toEqual({ IVA_16: 110000 })
    expect(ticket(mezclado).porTratamiento).toEqual({ IVA_16: 10000, EXENTO: 100000 })
    expect(enviados.find(i => i.sku === mezclado.orderNumber).taxes).toEqual([
      expect.objectContaining({ factor: 'Tasa', rate: 0.16, base: '86.206897' }),
      expect.objectContaining({ factor: 'Exento', base: '1000.000000' }),
    ])
    expect(real(todo16, '10 clases')).toMatchObject({
      ...CLAVES_DEL_PAQUETE,
      orderItemId: renglonDelPaquete(todo16).id,
      productId: null,
      precio: '1000.000000',
      tratamiento: 'IVA_16',
    })
    expect(real(mezclado, '10 clases exentas')).toMatchObject({ ...CLAVES_DEL_PAQUETE, tratamiento: 'EXENTO' })
    // Un renglón de producto queda exactamente como hoy: sus claves se resuelven al facturar, no se guardan.
    for (const o of [todo16, mezclado, sinPaquete])
      expect(Object.keys(real(o, 'Shake')).sort()).toEqual(
        ['cantidad', 'descripcion', 'descuentoCents', 'ivaIncluido', 'orderItemId', 'precio', 'productId', 'tratamiento'].sort(),
      )
  })

  it('el cliente pide su factura de un folio que ya entró en la global: el paquete sale con 91101504/E48 y su IVA', async () => {
    const o = await folio([shake, paqueteExento])
    await laGlobal()
    expect((await facturar(o.id)).status).toBe('STAMPED')
    expect(provider.createCreditNote).toHaveBeenCalledTimes(1) // la nota que lo saca de la global
    expect(conceptoDe('10 clases exentas')).toMatchObject({ ...CLAVES_DEL_PAQUETE, unitPriceCents: 100000, taxes: EXENTO })
    expect(conceptoDe('Shake')).toMatchObject({ ...CLAVES_DEL_SHAKE, unitPriceCents: 10000, taxes: IVA_16 })
    expect((await prisma.cfdi.findFirstOrThrow({ where: { orderId: o.id, type: 'INGRESO' } })).totalCents).toBe(110000)
  })

  it('una devolución que nombra el renglón del paquete acredita el IVA de ese renglón, no el de la cuenta', async () => {
    const o = await folio([shake, paqueteExento])
    expect((await facturar(o.id)).status).toBe('STAMPED')
    // La forma que guarda toda devolución «por artículos». Escrita directo; con la puerta de verdad, abajo.
    const refund = await prisma.payment.create({
      data: {
        venueId: venueId!,
        orderId: o.id,
        type: 'REFUND',
        amount: -1000,
        tipAmount: 0,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: -1000,
        method: 'CREDIT_CARD',
        status: 'COMPLETED',
        processorData: { refundedItems: [{ orderItemId: renglonDelPaquete(o).id, amountCents: 100000 }] },
      },
    })
    expect((await emitRefundCreditNote({ venueId: venueId!, refundPaymentId: refund.id, sandbox: true })).status).toBe('STAMPED')
    // Un solo concepto, exento: nada del 16 % del shake. La clave es la de toda nota de crédito (Anexo 20: 84111506/ACT), no la de la foto.
    expect(provider.createCreditNote.mock.calls[0][0].items).toEqual([
      expect.objectContaining({ satProductKey: '84111506', satUnitKey: 'ACT', unitPriceCents: 100000, taxes: EXENTO }),
    ])
  })

  /** «Devolver paquete» por su servicio real, con lo que vería la hoja (un renglón retenido no tiene clases que enseñar). */
  const devolver = async (o: Folio, orderItemId: string, amountCents: number) => {
    const pago = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id, type: 'REGULAR' } })
    const { refundPaymentId } = await devolverPaquete({
      venueId: venueId!,
      orderId: o.id,
      orderItemId,
      staffId,
      puede: () => true,
      idempotencyKey: randomUUID(),
      paymentId: pago.id,
      amountCents,
      destino: 'MISMO_MEDIO',
      clasesVistas: [],
      movimientosVistos: 0,
      devolucionesDelFolioVistas: (await prisma.payment.findMany({ where: { orderId: o.id, type: 'REFUND' }, take: 20 })).map(r => r.id),
    })
    return refundPaymentId
  }
  const nota = (refundPaymentId: string) => emitRefundCreditNote({ venueId: venueId!, refundPaymentId, sandbox: true })
  const conceptosDeLaNota = (llamada: number) => provider.createCreditNote.mock.calls[llamada][0].items

  it('la nota de crédito de «Devolver paquete» acredita el IVA del paquete por su renglón', async () => {
    const o = await folio([shake, paqueteExento])
    expect((await facturar(o.id)).status).toBe('STAMPED')
    const refundPaymentId = await devolver(o, renglonDelPaquete(o).id, 70000)
    expect((await nota(refundPaymentId)).status).toBe('STAMPED')
    // Sólo lo devuelto, exento: nada del 16 % del shake.
    expect(conceptosDeLaNota(0)).toEqual([
      expect.objectContaining({ satProductKey: '84111506', satUnitKey: 'ACT', unitPriceCents: 70000, taxes: EXENTO }),
    ])
    // «Devolver más» (cantidad 0 en su renglón) acredita lo suyo por el mismo renglón.
    expect((await nota(await devolver(o, renglonDelPaquete(o).id, 30000))).status).toBe('STAMPED')
    expect(conceptosDeLaNota(1)).toEqual([expect.objectContaining({ unitPriceCents: 30000, taxes: EXENTO })])
  })

  it('«Ya se devolvió por fuera» de paquete $1,000 + lo demás $50 + propina $20 → dos asientos, uno por renglones y otro por importe, y la nota y la factura los leen', async () => {
    const folioConPropina = async () => {
      const o = await folio([shake, paqueteExento])
      const pago = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id, type: 'REGULAR' } })
      await prisma.payment.update({ where: { id: pago.id }, data: { tipAmount: 20 } })
      const porFuera = () =>
        registrarDevolucionPorFuera({
          venueId: venueId!,
          orderId: o.id,
          staffId,
          idempotencyKey: randomUUID(),
          paymentId: pago.id,
          devolucionesDelFolioVistas: [],
          receiptNumber: 'BANCO-17',
          description: null,
          paquetes: [{ orderItemId: renglonDelPaquete(o).id, amountCents: 100000, clasesVistas: [], movimientosVistos: 0 }],
          loDemasCents: 5000,
          propinaCents: 2000,
        })
      return { o, porFuera }
    }
    /** El paquete, exento y por su renglón; lo demás, al 16 % que le queda a la venta; la propina nunca estuvo en la factura. */
    const exigirSusNotas = () => {
      expect(provider.createCreditNote).toHaveBeenCalledTimes(2)
      expect(conceptosDeLaNota(0)).toEqual([expect.objectContaining({ unitPriceCents: 100000, taxes: EXENTO })])
      expect(conceptosDeLaNota(1)).toEqual([expect.objectContaining({ unitPriceCents: 5000, taxes: IVA_16 })])
    }

    // Ya facturada: la nota de cada asiento.
    const facturada = await folioConPropina()
    expect((await facturar(facturada.o.id)).status).toBe('STAMPED')
    const { refundPaymentIds } = await facturada.porFuera()
    expect(refundPaymentIds).toHaveLength(2)
    for (const id of refundPaymentIds) expect((await nota(id)).status).toBe('STAMPED')
    exigirSusNotas()

    // Se factura después: los dos asientos se leen y cada uno sale con su nota, sola.
    provider.createCreditNote.mockClear()
    provider.createInvoice.mockClear()
    const sinFactura = await folioConPropina()
    await sinFactura.porFuera()
    expect((await facturar(sinFactura.o.id)).status).toBe('STAMPED')
    expect((await prisma.cfdi.findFirstOrThrow({ where: { orderId: sinFactura.o.id, type: 'INGRESO' } })).totalCents).toBe(110000)
    exigirSusNotas()
  })

  it('en cadena: la TPV devuelve $700 por importe (shake $100 + dos paquetes de $1,000 con IVA distinto) y se timbra su nota → «El negocio absorbe» → «Devolver paquete» de $1,000 → la topan sólo el cobro, el renglón y lo que conserva la cuenta; su nota sale por el renglón del paquete, o detenida con su motivo si no cabe, como hoy', async () => {
    const o = await folio([shake, paquete, paqueteExento])
    const linea = (nombre: string) => o.items.find(i => i.productName === nombre)!.id
    expect((await facturar(o.id)).status).toBe('STAMPED')
    const pago = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id, type: 'REGULAR' } })
    const tpv = await recordRefund(
      venueId!,
      {
        venueId: venueId!,
        originalPaymentId: pago.id,
        originalOrderId: o.id,
        amount: 70000,
        reason: 'CUSTOMER_REQUEST',
        merchantAccountId: fixture,
        authorizationNumber: 'ANGELPAY_SDK',
        referenceNumber: `REF-${randomUUID().slice(0, 8)}`,
        isPartialRefund: true,
        currency: 'MXN',
        processor: 'angelpay',
        idempotencyKey: `cadena-${randomUUID()}`,
      } as Parameters<typeof recordRefund>[1],
      staffId,
    )
    expect((await nota(tpv.id)).status).toBe('STAMPED')

    // La cuenta conserva $1,400 y sus dos paquetes piden $2,000: regla rota, la puerta no sigue hasta que el negocio decida.
    await expect(devolver(o, linea('10 clases'), 10000)).rejects.toMatchObject({ code: 'PACK_RULE_BROKEN' })
    await prisma.folioPackAbsorption.create({
      data: { venueId: venueId!, orderId: o.id, absorbedCents: 60000, faltanteVistoCents: 60000, staffId },
    })
    await prisma.$transaction(tx => recalcularCasoDelPaqueteEnTx(tx, { venueId: venueId!, orderId: o.id, motivo: 'El negocio absorbe' }))

    // Del exento salen a lo más $400: con más, lo que queda no respalda al otro paquete (lo absorbido deja de contar al retirar).
    await expect(devolver(o, linea('10 clases exentas'), 100000)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PACK_OTHER_PACK_SHORT',
      details: { n: '400.00' },
    })
    expect((await nota(await devolver(o, linea('10 clases exentas'), 40000))).status).toBe('STAMPED')
    expect(conceptosDeLaNota(1)).toEqual([expect.objectContaining({ unitPriceCents: 40000, taxes: EXENTO })])

    // Los $1,000 del otro: caben en el cobro, en el renglón y en la cuenta, así que salen. Su nota ya no cabe en el 16 % que le queda a la
    // factura (la de la TPV se llevó una parte) y se queda detenida con su motivo, como en cualquier devolución de hoy.
    const ultima = await devolver(o, linea('10 clases'), 100000)
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: ultima } })).amount.toFixed(2)).toBe('-1000.00')
    const detenida = await nota(ultima).then(
      r => ({ timbrada: r.status === 'STAMPED', motivo: (r.reasons ?? []).join(' ') }),
      (error: Error) => ({ timbrada: false, motivo: error.message }),
    )
    expect(detenida).toEqual({ timbrada: false, motivo: expect.stringMatching(/excede|por acreditar/i) })
    expect(provider.createCreditNote).toHaveBeenCalledTimes(2)
  })
})
