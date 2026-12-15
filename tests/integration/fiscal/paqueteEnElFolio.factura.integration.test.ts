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
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { cancelCfdi, issueCfdiForOrder } from '@/services/fiscal/cfdi.service'
import { issueGlobalForEmisor } from '@/services/fiscal/cfdiGlobal.service'
import { emitRefundCreditNote, olvidarGlobalesEvaluadas } from '@/services/fiscal/cfdiCreditNote.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { ProviderHttpError } from '@/services/fiscal/providers/facturapi.provider'
import { crearCuentaDelPedidoEnTx, toQuoteSnapshot } from '@/services/online-ordering/order.service'
import { quoteCart, type CartItemInput } from '@/services/online-ordering/quote.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

const NOW = new Date('2026-06-03T17:00:00Z')
const MAYO = new Date('2026-05-15T12:00:00Z')
const receptor = { rfc: 'EKU9003173C9', razonSocial: 'ESCUELA KEMPER URGATE', regimenFiscal: '601', codigoPostal: '64000', usoCfdi: 'G03' }
const CLAVES_DEL_PAQUETE = { satProductKey: '91101504', satUnitKey: 'E48' }
const CLAVES_DEL_SHAKE = { satProductKey: '50202306', satUnitKey: 'H87' }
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
      data: { merchantAccountId: fixture, fiscalEmisorId, facturacionEnabled: true, autofacturaEnabled: true, includeInGlobal: true },
    })
  })

  async function limpiarVentas() {
    if (!venueId) return
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdi.deleteMany({ where: { venueId } })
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
    await prisma.onlineOrderingSettings.deleteMany({ where: { venueId } })
    if (fiscalEmisorId) await prisma.merchantFiscalConfig.deleteMany({ where: { fiscalEmisorId } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    await prisma.merchantAccount.deleteMany({ where: { id: fixture } })
    await prisma.paymentProvider.deleteMany({ where: { id: fixture } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: fixture } })
  })

  /** Un folio de la tienda, por su escritor real, cobrado completo en mayo con la terminal del negocio. */
  async function folio(carrito: CartItemInput[]) {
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
    // La forma que guarda toda devolución «por artículos». Escrita directo: la puerta «Devolver paquete» es de la Task 19.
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

  // La puerta «Devolver paquete» no existe todavía: la Task 19 convierte este todo en la prueba, con su devolución real en lugar del
  // reembolso escrito a mano de arriba.
  it.todo('la nota de crédito de «Devolver paquete» acredita el IVA del paquete por su renglón (lo prende la Task 19)')
})
