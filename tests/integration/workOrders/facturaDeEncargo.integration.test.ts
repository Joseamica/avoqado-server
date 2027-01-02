/**
 * Encargos, bloque 1a-2, tarea 11a: un encargo se factura cuando ya es venta. A medias no se factura por ninguna puerta; en la factura
 * global entra una vez, en el periodo de su venta, y la que facturó el contador, en ninguna. Una venta normal sigue como siempre.
 * Con los motores reales; el PAC es siempre un doble (Facturapi nunca real).
 */
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venuesWithFeatureAccess: jest.fn(async (ids: string[]) => new Set(ids)),
}))
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  hasPermission: jest.fn(() => true),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: jest.fn(),
    requirePermission: jest.fn(),
    customerAttributionActor: () => ({ staffId: 'dueña', canAssignHistorical: true, canAttachAtReceipt: true }),
  }),
}))
import { randomUUID } from 'crypto'
import { Prisma, type CsdStatus, type Order, type PaymentMethod } from '@prisma/client'
import {
  issueCfdiForOrderController,
  quienFacturaLaVentaController,
  replaceCfdiController,
} from '@/controllers/dashboard/cfdi.dashboard.controller'
import { autofacturaController, getAutofacturaStatusController } from '@/controllers/public/cfdi.public.controller'
import { PaidOrderReconcilerJob } from '@/jobs/paid-order-reconciler.job'
import type { McpScope } from '@/mcp/scope'
import { registerCfdiTools } from '@/mcp/tools/cfdi'
import { registerLateStampTools } from '@/mcp/tools/lateStamp'
import { fetchOrdersForExport } from '@/services/dashboard/order.dashboard.service'
import { ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'
import { MOTIVOS_DEL_CONTADOR, paginaDelContador } from '@/services/fiscal/archivoDelContador.service'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { issueGlobalForEmisor, listarExcluidasDeLaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { ProviderHttpError } from '@/services/fiscal/providers/facturapi.provider'
import { criterioPagadaPeroAbiertaSql, findPaidButOpenOrders } from '@/services/shared/pagadaPeroAbierta'
import { ensureDigitalReceiptResponse, reconcileOrderFromPayments, resolveAutofacturaAvailable } from '@/services/tpv/payment.tpv.service'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import { conEncargo } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { abrirCuentaEnTx } from '@/services/workOrders/cuenta'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import type { RenglonInput, TasaDeEncargo } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { alta, borrador, cerrar, cuentaDeEncargo, escenarioDeEncargos, mover, pieza, reloj } from '../../__helpers__/encargos'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

jest.setTimeout(120_000)

const a = (dia: string, hora = '12:00') => new Date(`2026-${dia}T${hora}:00-06:00`)
/** Las globales mensuales: la de abril se emite en mayo y la de mayo, en junio. */
const [ABRIL, MAYO] = [a('05-03'), a('06-03')]
const [SIN_PAGAR, EN_CEROS, POR_FUERA] = [
  'Este encargo todavía no se paga completo.',
  'Esta cuenta del encargo quedó en $0: no hay nada que facturar.',
  'Ya la facturó tu contador.',
]
const NEUTRO = 'Esta cuenta no se puede facturar en línea. Pide tu factura directamente al negocio.'
const receptor = {
  rfc: 'XIA190128J61',
  razonSocial: 'XENON INDUSTRIAL ARTICLES',
  regimenFiscal: '601',
  codigoPostal: '76343',
  usoCfdi: 'G03',
  email: 'cliente@example.test',
}
type Negocio = { venueId: string; emisorId: string; terminal: string; ajeno: string }

describe('Encargos: cuándo se factura y qué cierra el barrido', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  const provider = {
    name: 'facturapi',
    createInvoice: jest.fn(),
    createGlobalInvoice: jest.fn(),
    createCreditNote: jest.fn(),
    cancelInvoice: jest.fn(),
    findByExternalId: jest.fn(),
    getInvoice: jest.fn(),
    downloadXml: jest.fn(),
    downloadPdf: jest.fn(),
  }
  const negocios: Negocio[] = []
  const tools = new Map<string, (args: object, extra: unknown) => Promise<{ content: { text: string }[] }>>()
  const tool = async (nombre: string, args: object) => JSON.parse((await tools.get(nombre)!(args, {})).content[0].text)
  /** Las sucursales que ve el asistente: todas las de la prueba. */
  const allowedVenueIds: string[] = []
  let staffId: string

  beforeAll(async () => {
    staffId = await persona()
    const reg = { tool: (...x: unknown[]) => tools.set(x[0] as string, x[x.length - 1] as never) } as never
    const scope = { staffId, activeOrg: 'x', allowedVenueIds, perVenueAccess: new Map() } as unknown as McpScope
    registerCfdiTools(reg, scope)
    registerLateStampTools(reg, scope)
  })
  beforeEach(() => {
    for (const f of Object.values(provider)) if (typeof f === 'function') f.mockReset()
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as never)
    const timbrada = () => ({
      providerInvoiceId: randomUUID(),
      uuid: randomUUID(),
      serie: 'G',
      folio: String(Math.floor(Math.random() * 1e6)),
      totalCents: 0,
      stampedAt: new Date(),
      status: 'valid' as const,
    })
    provider.createInvoice.mockImplementation(async () => timbrada())
    provider.createGlobalInvoice.mockImplementation(async () => timbrada())
    provider.findByExternalId.mockResolvedValue(null)
    provider.downloadXml.mockImplementation((id: string) => xmlDeLaFila(prisma, id))
    provider.downloadPdf.mockResolvedValue(Buffer.from('%PDF'))
  })
  afterEach(() => void jest.useRealTimers())
  afterAll(async () => {
    for (const { venueId, terminal, ajeno } of negocios) {
      await prisma.activityLog.deleteMany({ where: { venueId } })
      await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdi.deleteMany({ where: { venueId } })
      await prisma.digitalReceipt.deleteMany({ where: { payment: { venueId } } })
      await prisma.payment.deleteMany({ where: { venueId } })
      await prisma.merchantFiscalConfig.deleteMany({ where: { venueId } })
      await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
      await prisma.merchantAccount.deleteMany({ where: { id: { in: [terminal, ajeno] } } })
      await prisma.paymentProvider.deleteMany({ where: { id: terminal } })
    }
    await limpiar()
  })

  /** Una sucursal que factura: su terminal entra a la global; `ajeno` es otra terminal, con la facturación apagada. */
  const negocio = async (): Promise<Negocio> => {
    const venueId = await sucursal()
    await encenderIvaPorProducto(venueId)
    const { id: emisorId } = await prisma.fiscalEmisor.create({
      data: {
        venueId,
        rfc: 'AAA010101AAA',
        legalName: 'ITEST',
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        csdStatus: 'ACTIVE',
        globalPeriodicity: 'MENSUAL',
        invoiceCashSales: true,
      },
    })
    const [terminal, ajeno] = [randomUUID(), randomUUID()]
    await prisma.paymentProvider.create({
      data: { id: terminal, code: terminal, name: 'ITEST', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
    for (const [id, prendida] of [
      [terminal, true],
      [ajeno, false],
    ] as const) {
      await prisma.merchantAccount.create({ data: { id, providerId: terminal, externalMerchantId: id, credentialsEncrypted: {} } })
      await prisma.merchantFiscalConfig.create({
        data: {
          venueId,
          merchantAccountId: id,
          fiscalEmisorId: emisorId,
          facturacionEnabled: prendida,
          autofacturaEnabled: prendida,
          includeInGlobal: prendida,
        },
      })
    }
    const n = { venueId, emisorId, terminal, ajeno }
    negocios.push(n)
    allowedVenueIds.push(venueId)
    return n
  }

  /** Con tarjeta en la terminal del negocio, o con otra forma (`metodo`), que no trae terminal. */
  type Abono = { importe: number; cuando: Date; terminal?: string; metodo?: PaymentMethod }
  const encargo = async (
    n: Negocio,
    { tasa = 'IVA_16', abonos, ...cuenta }: { tasa?: TasaDeEncargo; total: number; abonos: Abono[]; pagadaEn?: Date; fiada?: boolean },
  ) => {
    const { id } = await crearEncargo(n.venueId, alta(await cliente(n.venueId), { draft: borrador({ ivaTratamiento: tasa }) }), {
      staffId,
      verCostos: false,
      verLiga: false,
    })
    return cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), {
      ...cuenta,
      abonos: abonos.map(({ importe, cuando, terminal = n.terminal, metodo }) => ({
        importe,
        cuando,
        metodo: metodo ?? 'CREDIT_CARD',
        mas: metodo ? {} : { merchantAccountId: terminal, fundsFlow: 'AVOQADO_PROCESSED' },
      })),
    })
  }
  /** Lo que deja el que perdona o cancela quedándose con una parte: la cuenta vale lo que sí se pagó. */
  const cerrarEn = (id: string, cuando: Date, total: number) =>
    cerrar(id, cuando, {
      subtotal: total,
      total,
      remainingBalance: 0,
      items: { updateMany: { where: {}, data: { unitPrice: total, total } } },
    })
  /** Cancelada con todo de regreso. */
  const enCeros = async (n: Negocio, cuando: Date) => {
    const cuenta = await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando }] })
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      await tx.orderItem.updateMany({ where: { orderId: cuenta.id }, data: { unitPrice: 0, total: 0 } })
      await tx.order.update({ where: { id: cuenta.id }, data: { subtotal: 0, total: 0, remainingBalance: 0, paymentStatus: 'REFUNDED' } })
    })
    await mover(cuenta, -300, cuando, { method: 'CREDIT_CARD', merchantAccountId: n.terminal })
    return cuenta
  }
  const venta = async (n: Negocio, creada: Date, cobros: Array<[number, Date]>) => {
    const total = cobros.reduce((s, [importe]) => s + importe, 0)
    const o = await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: randomUUID().slice(0, 8),
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: total,
        taxAmount: 0,
        total,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        createdAt: creada,
        items: { create: { productName: 'Collar', quantity: 1, unitPrice: total, taxAmount: 0, total } },
      },
    })
    for (const [importe, cuando] of cobros) await mover(o, importe, cuando, { method: 'CREDIT_CARD', merchantAccountId: n.terminal })
    return o
  }
  const porFuera = (id: string) => prisma.order.update({ where: { id }, data: { invoicedOutsideAt: new Date() } })

  // ── Las puertas ──────────────────────────────────────────────────────────
  const responder = async (hacer: (res: never) => Promise<void>) => {
    const r = { code: 200, body: undefined as any, status: (c: number) => ((r.code = c), r), json: (b: unknown) => ((r.body = b), r) }
    await hacer(r as never)
    return { ...r.body, code: r.body?.code, http: r.code }
  }
  const recibo = async (o: Order) => {
    const { id } = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id, amount: { gt: 0 } }, select: { id: true } })
    return (await prisma.digitalReceipt.create({ data: { paymentId: id, dataSnapshot: {} } })).accessKey
  }
  const delPanel = (o: Order, body?: object) =>
    ({ params: { venueId: o.venueId, orderId: o.id }, headers: {}, body, authContext: { userId: staffId, venueId: o.venueId } }) as never
  const facturar = (o: Order) => responder(res => issueCfdiForOrderController(delPanel(o, receptor), res))
  const quienFactura = (o: Order) => responder(res => quienFacturaLaVentaController(delPanel(o), res))
  const porQr = async (o: Order) => {
    const params = { accessKey: await recibo(o) }
    return responder(res => autofacturaController({ params, body: receptor } as never, res))
  }
  const estadoDelQr = async (o: Order) => {
    const params = { accessKey: await recibo(o) }
    return responder(res => getAutofacturaStatusController({ params } as never, res))
  }
  const loOfreceElQr = async (o: Order) => (await estadoDelQr(o)).autofacturaAvailable
  const asistente = async (o: Order) =>
    (await tool('order_invoice_status', { venueId: o.venueId, orderId: o.id })) as { explicacion: string }
  const facturas = (o: Order) => prisma.cfdi.count({ where: { venueId: o.venueId } })

  // ── La global ────────────────────────────────────────────────────────────
  const emitir = async ({ emisorId }: Negocio, now: Date): Promise<Record<string, number>> => {
    const { cfdi } = await issueGlobalForEmisor({ emisorId, now, sandbox: true })
    const { ordenes = [] } = (cfdi?.entrada ?? {}) as { ordenes?: { orderId: string; paidCents: number }[] }
    return Object.fromEntries(ordenes.map(o => [o.orderId, o.paidCents / 100]))
  }
  const fuera = async ({ venueId, emisorId }: Negocio, now: Date) => {
    const { excluidas, totales } = await listarExcluidasDeLaGlobal({ venueId, emisorId, now })
    return { ventas: Object.fromEntries(excluidas.map(e => [e.orderId, e.motivo])), porMotivo: totales!.porMotivo, excluidas }
  }
  const NADIE = { ventas: {}, porMotivo: {}, excluidas: [] }

  describe('una por una', () => {
    beforeEach(() => void reloj('2026-05-20T18:00:00Z'))

    it.each([
      ['abonado', false],
      ['entregado debiendo', true],
    ])('%s: ninguna puerta lo factura, ni guarda nada', async (_como, fiada) => {
      const o = await encargo(await negocio(), { total: 1000, abonos: [{ importe: 300, cuando: a('05-10') }], fiada })
      expect(await facturar(o)).toMatchObject({ http: 400, code: 'ENCARGO_SIN_PAGAR', error: SIN_PAGAR })
      expect(await quienFactura(o)).toMatchObject({ http: 200, listo: false, motivo: 'ENCARGO_SIN_PAGAR', error: SIN_PAGAR })
      expect(await porQr(o)).toMatchObject({ http: 400, code: 'ENCARGO_SIN_PAGAR', error: SIN_PAGAR })
      expect(await loOfreceElQr(o)).toBe(false)
      expect(await resolveAutofacturaAvailable(o.id)).toBe(false)
      expect((await asistente(o)).explicacion).toBe(SIN_PAGAR)
      expect(provider.createInvoice).not.toHaveBeenCalled()
      expect(await facturas(o)).toBe(0)
    })

    it('el recibo de un abono dice cuándo se podrá facturar, sólo si el negocio deja que el cliente se facture', async () => {
      const n = await negocio()
      const abono = [{ importe: 300, cuando: a('05-10') }]
      const [aMedias, fiado] = [
        await encargo(n, { total: 1000, abonos: abono }),
        await encargo(n, { total: 1000, abonos: abono, fiada: true }),
      ]
      const pagadoPorFuera = await encargo(n, { total: 300, abonos: abono, pagadaEn: a('05-10') })
      await porFuera(pagadoPorFuera.id)
      // Ya la facturó el contador: prometerle su factura «cuando quede pagado» no se cumpliría.
      const aMediasPorFuera = await encargo(n, { total: 1000, abonos: abono })
      await porFuera(aMediasPorFuera.id)
      const cancelado = await enCeros(n, a('05-10'))
      const porQue = async (o: Order) => (await estadoDelQr(o)).autofacturaUnavailable
      const [FALTA_PAGAR, NO_LA_OFRECE] = [{ kind: 'ENCARGO_SIN_PAGAR' }, { kind: 'DISABLED' }]
      expect(await porQue(aMedias)).toEqual(FALTA_PAGAR)
      expect(await porQue(fiado)).toEqual(FALTA_PAGAR)
      // Los otros dos motivos son del negocio: el recibo sigue sin enseñar nada.
      expect(await porQue(cancelado)).toEqual(NO_LA_OFRECE)
      expect(await porQue(pagadoPorFuera)).toEqual(NO_LA_OFRECE)
      expect(await porQue(aMediasPorFuera)).toEqual(NO_LA_OFRECE)

      await prisma.merchantFiscalConfig.updateMany({ where: { venueId: n.venueId }, data: { autofacturaEnabled: false } })
      expect(await porQue(aMedias)).toEqual(NO_LA_OFRECE)
      await prisma.fiscalEmisor.update({ where: { id: n.emisorId }, data: { autofacturaSinComercio: true } })
      expect(await porQue(aMedias)).toEqual(FALTA_PAGAR)
    })

    it('el recibo no la promete si en línea no saldría; el de una venta normal contesta como siempre', async () => {
      const n = await negocio()
      const aMedias = await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando: a('05-10') }] })
      const normal = await venta(n, a('05-10'), [[300, a('05-10')]])
      const contestan = async () => [
        (await estadoDelQr(aMedias)).autofacturaUnavailable.kind,
        (await estadoDelQr(normal)).autofacturaUnavailable?.kind,
      ]
      const sello = (csdStatus: CsdStatus, csdExpiresAt: Date | null = null) =>
        prisma.fiscalEmisor.update({ where: { id: n.emisorId }, data: { csdStatus, csdExpiresAt } })
      const [ayer, manana] = [new Date(Date.now() - 86_400_000), new Date(Date.now() + 86_400_000)]

      // Lo ofrece su terminal: lo que falta es que el sello sirva.
      await sello('ACTIVE', manana)
      expect(await contestan()).toEqual(['ENCARGO_SIN_PAGAR', undefined])
      await sello('NONE')
      expect(await contestan()).toEqual(['DISABLED', undefined])
      await sello('ACTIVE', ayer)
      expect(await contestan()).toEqual(['DISABLED', undefined])

      // Lo ofrece sólo el negocio: además, tiene que haber un solo RFC.
      await prisma.merchantFiscalConfig.updateMany({ where: { venueId: n.venueId }, data: { autofacturaEnabled: false } })
      await prisma.fiscalEmisor.update({ where: { id: n.emisorId }, data: { autofacturaSinComercio: true } })
      expect(await contestan()).toEqual(['DISABLED', 'DISABLED'])
      await sello('ACTIVE')
      expect(await contestan()).toEqual(['ENCARGO_SIN_PAGAR', 'DISABLED'])
      const otro = { venueId: n.venueId, rfc: 'BBB010101BBB', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '01000' }
      await prisma.fiscalEmisor.create({ data: { ...otro, csdStatus: 'ACTIVE', autofacturaSinComercio: true } })
      expect(await contestan()).toEqual(['DISABLED', 'DISABLED'])
      // Con dos RFC, la terminal sí dice con cuál.
      await prisma.merchantFiscalConfig.updateMany({
        where: { merchantAccountId: n.terminal },
        data: { autofacturaEnabled: true },
      })
      expect(await contestan()).toEqual(['ENCARGO_SIN_PAGAR', undefined])
    })

    it('de otro negocio no dice nada: la venta no existe', async () => {
      const o = await encargo(await negocio(), { total: 1000, abonos: [{ importe: 300, cuando: a('05-10') }] })
      const otro = await negocio()
      expect(await facturar({ ...o, venueId: otro.venueId })).toMatchObject({ http: 404 })
      expect(await quienFactura({ ...o, venueId: otro.venueId })).toMatchObject({ http: 404 })
    })

    it('si la terminal repite un abono, su respuesta no promete factura; al quedar pagado, sí', async () => {
      const n = await negocio()
      const abonos = [{ importe: 300, cuando: a('05-10') }]
      const repetido = async (o: Order) => {
        const abono = await prisma.payment.findFirstOrThrow({ where: { orderId: o.id }, orderBy: { createdAt: 'asc' } })
        return (await ensureDigitalReceiptResponse(abono, { accessKey: await recibo(o) }))!.autofacturaAvailable
      }
      expect(await repetido(await encargo(n, { total: 1000, abonos }))).toBe(false)
      const ultimo = { importe: 700, cuando: a('05-15') }
      expect(await repetido(await encargo(n, { total: 1000, abonos: [...abonos, ultimo], pagadaEn: a('05-15') }))).toBe(true)
    })

    it('el Excel de ventas dice cuál ya facturó el contador: vacía, la volvería a facturar', async () => {
      const n = await negocio()
      const pagada = async () => {
        const o = await encargo(n, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
        return o.id
      }
      const [porFueraId, sinFactura] = [await pagada(), await pagada()]
      const normal = await venta(n, a('05-12'), [[116, a('05-12')]])
      await porFuera(porFueraId)
      const columna = ORDENES_COLUMNAS.find(c => c.id === 'factura')!
      const filas = await fetchOrdersForExport(n.venueId, {}, 10)
      expect(Object.fromEntries(filas.map(f => [f.id, columna.value({ ...f, zona: 'America/Mexico_City' } as never)]))).toEqual({
        [porFueraId]: POR_FUERA,
        [sinFactura]: '',
        [normal.id]: '',
      })
    })

    it('pagado completo se factura: el panel y el recibo, por todo lo que costó', async () => {
      const abonos = [
        { importe: 300, cuando: a('04-10') },
        { importe: 700, cuando: a('05-15') },
      ]
      const [enElPanel, enElRecibo] = [
        await encargo(await negocio(), { total: 1000, abonos, pagadaEn: a('05-15') }),
        await encargo(await negocio(), { total: 1000, abonos, pagadaEn: a('05-15') }),
      ]
      expect(await quienFactura(enElPanel)).toMatchObject({ http: 200, listo: true })
      expect(await loOfreceElQr(enElRecibo)).toBe(true)
      expect(await resolveAutofacturaAvailable(enElRecibo.id)).toBe(true)
      expect((await asistente(enElPanel)).explicacion).toContain('se puede facturar')
      expect((await facturar(enElPanel)).http).toBe(201)
      expect((await porQr(enElRecibo)).http).toBe(200)
      const filas = await prisma.cfdi.findMany({
        where: { orderId: { in: [enElPanel.id, enElRecibo.id] } },
        select: { totalCents: true, status: true },
      })
      expect(filas).toEqual([
        { totalCents: 100000, status: 'STAMPED' },
        { totalCents: 100000, status: 'STAMPED' },
      ])
    })

    it.each([
      [
        'anticipo grande en efectivo y el resto con tarjeta',
        'CASH',
        [
          ['CASH', 15000],
          [undefined, 3000],
        ],
      ],
      [
        'anticipo grande por transferencia y el resto en efectivo',
        'BANK_TRANSFER',
        [
          ['BANK_TRANSFER', 10000],
          ['CASH', 8000],
        ],
      ],
      [
        'anticipo chico en efectivo y el resto con tarjeta',
        'CREDIT_CARD',
        [
          ['CASH', 3000],
          [undefined, 15000],
        ],
      ],
      [
        'dos en efectivo que juntos pasan a la tarjeta',
        'CASH',
        [
          ['CASH', 5000],
          [undefined, 8000],
          ['CASH', 5000],
        ],
      ],
    ] as [string, PaymentMethod, [PaymentMethod | undefined, number][]][])(
      'dice la forma con que se pagó la mayor parte: %s',
      async (_caso, forma, cobros) => {
        const n = await negocio()
        const abonos = cobros.map(([metodo, importe], i) => ({ metodo, importe, cuando: a(`05-1${i}`) }))
        const cuenta = await encargo(n, { total: 18000, abonos, pagadaEn: a('05-15') })
        expect((await loadOrderForCfdiFromDb(cuenta.id))?.paymentMethod).toBe(forma)
      },
    )

    it('la que quedó en $0 no se factura, y no dice que falta pagarla', async () => {
      const o = await enCeros(await negocio(), a('05-10'))
      expect(await facturar(o)).toMatchObject({ http: 400, code: 'ENCARGO_EN_CEROS', error: EN_CEROS })
      expect(await porQr(o)).toMatchObject({ http: 400, code: 'ENCARGO_EN_CEROS', error: EN_CEROS })
      expect(await loOfreceElQr(o)).toBe(false)
      expect((await asistente(o)).explicacion).toBe(EN_CEROS)
      expect(provider.createInvoice).not.toHaveBeenCalled()
      expect(await facturas(o)).toBe(0)
    })

    it('la que ya facturó el contador: se lo dice al negocio, y al cliente sólo que se la pida', async () => {
      const o = await encargo(await negocio(), { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      await porFuera(o.id)
      expect(await facturar(o)).toMatchObject({ http: 400, code: 'FACTURADA_POR_FUERA', error: POR_FUERA })
      expect(await quienFactura(o)).toMatchObject({ http: 200, listo: false, motivo: 'FACTURADA_POR_FUERA', error: POR_FUERA })
      expect(await porQr(o)).toMatchObject({ http: 400, error: NEUTRO })
      expect(await loOfreceElQr(o)).toBe(false)
      expect((await asistente(o)).explicacion).toBe(POR_FUERA)
      expect(provider.createInvoice).not.toHaveBeenCalled()
      expect(await facturas(o)).toBe(0)
    })

    it('la que facturó el contador después de timbrarla aquí tampoco se sustituye', async () => {
      const o = await encargo(await negocio(), { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      const { cfdi } = await facturar(o)
      await porFuera(o.id)
      const params = { venueId: o.venueId, cfdiId: cfdi.id }
      const sustituir = { params, headers: {}, authContext: { userId: staffId, venueId: o.venueId } } as never
      expect(await responder(res => replaceCfdiController(sustituir, res))).toMatchObject({ http: 400, error: POR_FUERA })
      expect(await facturas(o)).toBe(1)
    })

    it('una venta normal a medias contesta lo de siempre', async () => {
      const o = await venta(await negocio(), a('05-10'), [[116, a('05-10')]])
      await prisma.order.update({ where: { id: o.id }, data: { paymentStatus: 'PARTIAL' } })
      expect(await porQr(o)).toMatchObject({ http: 409, error: 'La cuenta aún no está pagada.' })
      expect((await asistente(o)).explicacion).toContain('se puede facturar')
      expect((await facturar(o)).http).toBe(201)
    })

    it('al sello tardío no se le ofrece un encargo a medias, ni por su folio ni por un abono', async () => {
      const n = await negocio()
      const [aMedias, pagado] = [
        await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando: a('05-10') }] }),
        await encargo(n, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') }),
      ]
      const customerId = await cliente(n.venueId)
      const pago = async (o: Order) => (await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } })).id
      const ligar = async (con: object) => (await tool('assign_customer_to_paid_sale', { venueId: n.venueId, customerId, ...con })).error
      for (const con of [{ orderNumber: aMedias.orderNumber }, { paymentId: await pago(aMedias) }])
        expect(await ligar(con)).toContain('No encontré')
      for (const con of [{ orderNumber: pagado.orderNumber }, { paymentId: await pago(pagado) }])
        expect(await ligar(con)).toContain('ya tiene un cliente asignado')
    })
  })

  describe('con qué claves del SAT', () => {
    beforeEach(() => void reloj('2026-05-20T18:00:00Z'))

    const JOYA = { satProductKey: '54101600', satUnitKey: 'H87' }
    const HECHURA = { satProductKey: '73181000', satUnitKey: 'E48' }
    const GENERICA = { satProductKey: '01010101', satUnitKey: 'H87' }
    const trabajo = (concept: string, claves: object = {}): RenglonInput => ({ concept, quantity: 1, unitPrice: 500, ...claves })

    const enAjustes = ({ venueId }: Negocio, data: object) => prisma.workOrderSettings.update({ where: { venueId }, data })

    /** De punta a punta: Ajustes, lo que se cotizó y se aprobó, su cuenta, y pagada completa. */
    const pagado = async (n: Negocio, tasa: TasaDeEncargo, lines: RenglonInput[], ajustes: object = {}) => {
      await prisma.venue.update({ where: { id: n.venueId }, data: { type: 'RETAIL_STORE' } })
      await enAjustes(n, ajustes)
      const draft = borrador({ ivaTratamiento: tasa, pieces: [pieza({ title: 'Anillo', lines })] })
      const quien = { staffId, verCostos: false, verLiga: false }
      const { id } = await crearEncargo(n.venueId, alta(await cliente(n.venueId), { draft }), quien)
      await aprobar(id)
      const cuenta = await conEncargo(n.venueId, id, { conCuenta: true }, abrirCuentaEnTx)
      return pagar(n, cuenta)
    }
    const pagar = async (n: Negocio, cuenta: Order) => {
      await mover(cuenta, +cuenta.total, a('05-20'), { method: 'CREDIT_CARD', merchantAccountId: n.terminal })
      await cerrar(cuenta.id, a('05-20'), { paidAmount: cuenta.total, remainingBalance: 0 })
      return cuenta
    }
    const alPac = () => provider.createInvoice.mock.calls.at(-1)![0] as { items: Array<Record<string, unknown>> }
    const conceptos = () => alPac().items.map(({ description, satProductKey, satUnitKey }) => ({ description, satProductKey, satUnitKey }))

    it.each(['IVA_16', 'IVA_8'] as const)('%s: cada renglón con las suyas, y las de Ajustes para el que no las trae', async tasa => {
      const o = await pagado(await negocio(), tasa, [trabajo('Oro', JOYA), trabajo('Hechura')], HECHURA)
      expect((await facturar(o)).http).toBe(201)
      expect(conceptos()).toEqual(
        expect.arrayContaining([
          { description: 'Anillo · Oro', ...JOYA },
          { description: 'Anillo · Hechura', ...HECHURA },
        ]),
      )
      expect(alPac().items).toHaveLength(2)
    })

    it('dos renglones con claves distintas, sin nada en Ajustes', async () => {
      const o = await pagado(await negocio(), 'IVA_16', [trabajo('Oro', JOYA), trabajo('Hechura', HECHURA)])
      expect((await facturar(o)).http).toBe(201)
      expect(conceptos()).toEqual(
        expect.arrayContaining([
          { description: 'Anillo · Oro', ...JOYA },
          { description: 'Anillo · Hechura', ...HECHURA },
        ]),
      )
    })

    it('sin ninguna en ningún lado, al 16 % sale con la genérica, como hoy', async () => {
      expect((await facturar(await pagado(await negocio(), 'IVA_16', [trabajo('Hechura')]))).http).toBe(201)
      expect(conceptos()).toEqual([{ description: 'Anillo · Hechura', ...GENERICA }])
    })

    it('al 8 % sin claves dice dónde ponerlas, y al ponerlas en Ajustes esa misma cuenta se factura', async () => {
      const n = await negocio()
      const o = await pagado(n, 'IVA_8', [trabajo('Hechura')])
      const falta = {
        http: 422,
        reasons: [
          'Concepto 1 ("Anillo · Hechura") lleva IVA 8 % (frontera) con la clave genérica del SAT (01010101), que el SAT sólo acepta en la factura global. Ponle su clave de producto SAT en Configuración › Encargos y vuelve a facturar.',
        ],
      }
      expect(await facturar(o)).toMatchObject(falta)
      // Media clave es como ninguna, también la de Ajustes.
      await enAjustes(n, { satProductKey: HECHURA.satProductKey })
      expect(await facturar(o)).toMatchObject(falta)
      expect(provider.createInvoice).not.toHaveBeenCalled()
      await enAjustes(n, HECHURA)
      expect((await facturar(o)).http).toBe(201)
      expect(conceptos()).toEqual([{ description: 'Anillo · Hechura', ...HECHURA }])
    })

    it('si el PAC rechaza la clave de Ajustes, se corrige ahí y esa misma cuenta sale con la nueva; la que alguien escribió en el renglón no cambia', async () => {
      const n = await negocio()
      const o = await pagado(n, 'IVA_8', [trabajo('Oro', JOYA), trabajo('Hechura')], { satProductKey: '73151500', satUnitKey: 'HUR' })
      const rechazo = new ProviderHttpError(400, 'invoice_stamping_validation_error', 'La clave no lleva el estímulo de la frontera')
      provider.createInvoice.mockRejectedValueOnce(rechazo)
      expect((await facturar(o)).http).toBe(502)
      await enAjustes(n, HECHURA)
      expect((await facturar(o)).http).toBe(201)
      expect(conceptos()).toHaveLength(2)
      expect(conceptos()).toEqual(
        expect.arrayContaining([
          { description: 'Anillo · Oro', ...JOYA },
          { description: 'Anillo · Hechura', ...HECHURA },
        ]),
      )
    })

    it('sólo el renglón de un encargo sin sus claves lee Ajustes: ni el que las trae ni una venta normal hacen una consulta de más', async () => {
      const n = await negocio()
      const consultas = async (o: Order) => {
        const hechas: string[] = []
        const db = prisma.$extends({
          query: { $allOperations: ({ model, operation, args, query }) => (hechas.push(`${model}.${operation}`), query(args)) },
        })
        expect(await loadOrderForCfdiFromDb(o.id, {}, db as never)).not.toBeNull()
        return hechas
      }
      const deSiempre = ['Order.findUnique', 'MerchantFiscalConfig.findUnique']
      const conSuyas = await pagado(n, 'IVA_16', [trabajo('Oro', JOYA)])
      const sinSuyas = await pagado(n, 'IVA_16', [trabajo('Oro', JOYA), trabajo('Hechura')])
      expect(await consultas(await venta(n, a('05-10'), [[116, a('05-10')]]))).toEqual(deSiempre)
      expect(await consultas(conSuyas)).toEqual(deSiempre)
      expect(await consultas(sinSuyas)).toEqual([...deSiempre, 'WorkOrderSettings.findUnique'])
    })

    it('el Adicional, que es otra cuenta del mismo encargo, sale con las de su renglón', async () => {
      const n = await negocio()
      const { workOrderId } = await pagado(n, 'IVA_8', [trabajo('Hechura', HECHURA)])
      const encargo = await prisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId! } })
      const adicional = await cuentaDeEncargo(encargo, { total: 200 })
      const texto = `Adicional de ${adicional.orderNumber}: grabado`
      await prisma.orderItem.updateMany({ where: { orderId: adicional.id }, data: { productName: texto, ...JOYA } })
      expect((await facturar(await pagar(n, adicional))).http).toBe(201)
      expect(conceptos()).toEqual([{ description: texto, ...JOYA }])
    })

    it.each([
      ['antes de cancelar', 'IVA_16', 200],
      ['antes de cancelar', 'IVA_8', 200],
      ['ya cancelado', 'IVA_16', 300],
    ] as const)('abonó $300, le devuelven $100 %s y se factura el cargo al %s', async (_cuando, tasa, cargo) => {
      jest.useRealTimers()
      const n = await negocio()
      await enAjustes(n, HECHURA)
      const quien = { staffId, verCostos: false, verLiga: false, devolver: true }
      const draft = borrador({ ivaTratamiento: tasa, pieces: [pieza({ lines: [trabajo('Oro', JOYA)] })] })
      const { id } = await crearEncargo(n.venueId, alta(await cliente(n.venueId), { draft }), quien)
      await aprobar(id)
      const $ = (pesos: number) => new Prisma.Decimal(pesos)
      const pedido = { moneyKey: randomUUID(), method: 'BANK_TRANSFER' as const, amount: $(300), expectedRemaining: $(500) }
      const abono = (await abonar(n.venueId, id, pedido, quien)).money!.movements[0].id
      const devuelve = () => {
        const regreso = { moneyKey: randomUUID(), seenRefundable: $(300), amount: $(100), how: 'SAME' as const }
        return regresarDinero(n.venueId, id, abono, regreso, quien)
      }
      if (cargo === 200) await devuelve()
      const { version: expectedVersion } = await prisma.workOrder.findUniqueOrThrow({ where: { id } })
      await cancelar(n.venueId, id, { expectedVersion, reason: 'x', keep: $(cargo) }, quien)
      if (cargo === 300) await devuelve()

      const o = await prisma.order.findFirstOrThrow({ where: { workOrderId: id } })
      expect((await facturar(o)).http).toBe(201)
      const iva = { type: 'IVA', factor: 'Tasa', rate: tasa === 'IVA_16' ? 0.16 : 0.08, withholding: false }
      const comun = { quantity: 1, discountCents: 0, objetoImp: '02', taxes: [iva], taxIncluded: true }
      expect(alPac().items).toEqual([{ ...comun, description: 'Cargo por cancelación', unitPriceCents: cargo * 100, ...HECHURA }])
      // Lo que ya era venta lleva además su nota, como en cualquier otra.
      const notas = provider.createCreditNote.mock.calls.map(([nota]) => nota.items)
      expect(notas).toMatchObject(cargo === 300 ? [[{ ...comun, unitPriceCents: 10000 }]] : [])
      const taxCents = Math.round(cargo * 100 - (cargo * 100) / (1 + iva.rate))
      expect(await prisma.cfdi.findFirst({ where: { orderId: o.id, type: 'INGRESO' } })).toMatchObject({
        totalCents: cargo * 100,
        taxCents,
      })
    })

    it('en la global sigue la genérica, y al sacarla de ahí para su cliente lleva las suyas y las de Ajustes de hoy', async () => {
      const n = await negocio()
      const o = await pagado(n, 'IVA_16', [trabajo('Oro', JOYA), trabajo('Hechura')])
      await enAjustes(n, HECHURA)
      jest.useRealTimers()
      expect(await emitir(n, MAYO)).toEqual({ [o.id]: 1000 })
      const global = provider.createGlobalInvoice.mock.calls[0][0] as { items: object[] }
      expect(global.items).toEqual([expect.objectContaining({ satProductKey: '01010101', satUnitKey: 'ACT' })])
      provider.createCreditNote.mockResolvedValue({
        providerInvoiceId: randomUUID(),
        uuid: randomUUID(),
        totalCents: 100000,
        stampedAt: new Date(),
        status: 'valid',
      })
      expect((await facturar(o)).http).toBe(201)
      expect(conceptos()).toHaveLength(2)
      expect(conceptos()).toEqual(
        expect.arrayContaining([
          { description: 'Anillo · Oro', ...JOYA },
          { description: 'Anillo · Hechura', ...HECHURA },
        ]),
      )
    })

    it('una venta que no es de encargo manda al PAC el mismo cuerpo de siempre', async () => {
      const n = await negocio()
      const { venueId } = n
      await prisma.venue.update({ where: { id: venueId }, data: { type: 'RETAIL_STORE' } })
      const categoria = await prisma.menuCategory.create({
        data: { venueId, name: 'Joyas', slug: randomUUID(), defaultSatProductKey: '54101500', defaultSatUnitKey: 'KT' },
      })
      const producto = async (name: string, claves: object) => {
        const datos = { venueId, categoryId: categoria.id, name, sku: randomUUID(), price: 116, ...claves }
        return (await prisma.product.create({ data: datos })).id
      }
      const paquete = (claves: object) => ({ v: 1, name: 'Paquete', items: [{ quantity: 10, ...claves }] })
      const renglones = [
        { productName: 'A con sus claves', productId: await producto('A', { satProductKey: '54101600', satUnitKey: 'GRM' }) },
        { productName: 'B con una y la otra de su categoría', productId: await producto('B', { satProductKey: '54101600' }) },
        { productName: 'C con las de su categoría', productId: await producto('C', {}) },
        { productName: 'D paquete', creditPackSnapshot: paquete({ satProductKey: '91101504', satUnitKey: 'E48' }) },
        { productName: 'E paquete de la caja', creditPackSnapshot: paquete({}) },
        { productName: 'F importe libre' },
      ]
      const o = await venta(n, a('05-10'), [[696, a('05-10')]])
      await prisma.orderItem.deleteMany({ where: { orderId: o.id } })
      await prisma.orderItem.createMany({
        data: renglones.map(r => ({ ...r, orderId: o.id, quantity: 1, unitPrice: 116, taxAmount: 0, total: 116 })),
      })
      expect((await facturar(o)).http).toBe(201)
      const { items, idempotencyKey, externalId, ...cuerpo } = provider.createInvoice.mock.calls[0][0]
      expect(cuerpo).toEqual({
        receptor,
        formaPago: '04',
        metodoPago: 'PUE',
        serie: undefined,
        ticket: o.orderNumber.slice(-6),
      })
      expect([typeof idempotencyKey, externalId]).toEqual(['string', idempotencyKey])
      const comun = {
        quantity: 1,
        unitPriceCents: 11600,
        discountCents: 0,
        objetoImp: '02',
        taxes: [{ type: 'IVA', factor: 'Tasa', rate: 0.16, withholding: false }],
        taxIncluded: true,
      }
      const porNombre = [...items].sort((x, y) => x.description.localeCompare(y.description))
      expect(porNombre).toEqual([
        { ...comun, description: 'A con sus claves', satProductKey: '54101600', satUnitKey: 'GRM' },
        { ...comun, description: 'B con una y la otra de su categoría', satProductKey: '54101600', satUnitKey: 'KT' },
        { ...comun, description: 'C con las de su categoría', satProductKey: '54101500', satUnitKey: 'KT' },
        { ...comun, description: 'D paquete', satProductKey: '91101504', satUnitKey: 'E48' },
        { ...comun, description: 'E paquete de la caja', ...GENERICA },
        { ...comun, description: 'F importe libre', ...GENERICA },
      ])
    })
  })

  describe('en la factura global', () => {
    it('entra una vez, en el mes de su venta, por todo lo que costó', async () => {
      const n = await negocio()
      const deAbril = await venta(n, a('04-12'), [[116, a('04-12')]])
      const abonos = [
        { importe: 300, cuando: a('04-10') },
        { importe: 700, cuando: a('05-15') },
      ]
      const o = await encargo(n, { total: 1000, abonos, pagadaEn: a('05-15') })
      const aMedias = await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando: a('04-10') }] })
      expect(await emitir(n, ABRIL)).toEqual({ [deAbril.id]: 116 })
      expect(await fuera(n, ABRIL)).toEqual(NADIE)
      expect(await emitir(n, MAYO)).toEqual({ [o.id]: 1000 })
      expect(await fuera(n, MAYO)).toEqual(NADIE)
      expect(aMedias.paymentStatus).toBe('PARTIAL')
    })

    it.each([
      ['prendido, entra una vez, en el mes de su venta', true],
      ['apagado, se lista fuera, en el mes de su venta', false],
    ])('abonado en una terminal que nadie agregó, con el interruptor del negocio %s', async (_como, globalDelNegocio) => {
      const n = await negocio()
      await prisma.fiscalEmisor.update({ where: { id: n.emisorId }, data: { globalDelNegocio } })
      await prisma.merchantFiscalConfig.deleteMany({ where: { venueId: n.venueId, merchantAccountId: n.ajeno } })
      const abonos = [
        { importe: 300, cuando: a('04-10'), terminal: n.ajeno },
        { importe: 700, cuando: a('05-15') },
      ]
      const { id } = await encargo(n, { total: 1000, abonos, pagadaEn: a('05-15') })
      await encargo(n, { total: 1000, abonos: abonos.slice(0, 1) })
      expect(await emitir(n, ABRIL)).toEqual({})
      expect(await fuera(n, ABRIL)).toEqual(NADIE)
      expect(await emitir(n, MAYO)).toEqual(globalDelNegocio ? { [id]: 1000 } : {})
      expect((await fuera(n, MAYO)).ventas).toEqual(globalDelNegocio ? {} : { [id]: 'COMERCIO_FUERA' })
    })

    it.each([
      ['perdonada', [{ importe: 300, cuando: a('04-10') }], 300],
      [
        'cancelada quedándose con $200',
        [
          { importe: 300, cuando: a('04-10') },
          { importe: -100, cuando: a('04-20') },
        ],
        200,
      ],
    ])('%s en otro mes: en el de su venta, no en el de su último abono', async (_como, abonos, queda) => {
      const n = await negocio()
      const deAbril = await venta(n, a('04-12'), [[116, a('04-12')]])
      const { id } = await encargo(n, { total: 1000, abonos })
      await cerrarEn(id, a('05-15'), queda)
      // Ni en la de abril, ni como «corregida después» de timbrarla.
      expect(await emitir(n, ABRIL)).toEqual({ [deAbril.id]: 116 })
      expect(await fuera(n, ABRIL)).toEqual(NADIE)
      expect(await emitir(n, MAYO)).toEqual({ [id]: queda })
      expect(await fuera(n, MAYO)).toEqual(NADIE)
    })

    it('un abono que se regresó completo en otro mes no decide de quién es la venta', async () => {
      const n = await negocio()
      const { id } = await encargo(n, {
        total: 1000,
        abonos: [
          { importe: 500, cuando: a('04-10'), terminal: n.ajeno },
          { importe: -500, cuando: a('04-11'), terminal: n.ajeno },
          { importe: 200, cuando: a('04-12') },
        ],
      })
      const { id: originalPaymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: id, amount: 500 } })
      await prisma.payment.updateMany({ where: { orderId: id, amount: -500 }, data: { processorData: { originalPaymentId } } })
      await cerrarEn(id, a('05-15'), 200)
      expect(await fuera(n, MAYO)).toEqual(NADIE)
      expect(await emitir(n, MAYO)).toEqual({ [id]: 200 })
    })

    it.each([
      ['sin un solo abono', []],
      [
        'con su abono ya de regreso',
        [
          { importe: 300, cuando: a('05-10') },
          { importe: -300, cuando: a('05-11') },
        ],
      ],
    ])('perdonada entera, %s: ni entra ni sale en la lista', async (_como, abonos) => {
      const n = await negocio()
      const { id } = await encargo(n, { total: 1000, abonos, fiada: true })
      await cerrar(id, a('05-15'), { discountAmount: 1000, total: 0, remainingBalance: 0 })
      expect(await fuera(n, MAYO)).toEqual(NADIE)
      expect(await emitir(n, MAYO)).toEqual({})
    })

    it('los límites son los del mes del negocio, no el corte de las 4:00', async () => {
      const n = await negocio()
      const cobrada = async (cuando: Date) => (await encargo(n, { total: 100, abonos: [{ importe: 100, cuando }], pagadaEn: cuando })).id
      const [ultimo, primero] = [await cobrada(a('04-30', '23:59')), await cobrada(a('05-01', '00:00'))]
      expect(await emitir(n, ABRIL)).toEqual({ [ultimo]: 100 })
      expect(await emitir(n, MAYO)).toEqual({ [primero]: 100 })
    })

    it('al 0 % entra junto a una de 16 %, y al 8 % queda fuera con su motivo de siempre', async () => {
      const n = await negocio()
      const normal = await venta(n, a('05-12'), [[116, a('05-12')]])
      const con = async (tasa: TasaDeEncargo) => {
        const { id } = await encargo(n, { tasa, total: 1000, abonos: [{ importe: 300, cuando: a('04-10') }] })
        await cerrarEn(id, a('05-15'), 300)
        return id
      }
      const [cero, ocho] = [await con('IVA_0'), await con('IVA_8')]
      expect(await emitir(n, MAYO)).toEqual({ [normal.id]: 116, [cero]: 300 })
      const { ventas, porMotivo } = await fuera(n, MAYO)
      expect([ventas, porMotivo]).toEqual([{ [ocho]: 'OCHO_SIN_REGLA' }, { OCHO_SIN_REGLA: 1 }])
    })

    it('la que ya facturó el contador no entra, y la lista dice por qué; la que quedó en $0 no sale en ninguna', async () => {
      const n = await negocio()
      const normal = await venta(n, a('05-12'), [[116, a('05-12')]])
      const o = await encargo(n, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      await porFuera(o.id)
      await enCeros(n, a('05-10'))
      const loQueDice = {
        ventas: { [o.id]: 'FACTURADA_POR_FUERA' },
        porMotivo: { FACTURADA_POR_FUERA: 1 },
        excluidas: [
          {
            orderId: o.id,
            folio: o.orderNumber,
            cobradoCents: 100000,
            motivo: 'FACTURADA_POR_FUERA',
            texto: POR_FUERA,
            detalle: POR_FUERA,
          },
        ],
      }
      expect(await fuera(n, MAYO)).toEqual(loQueDice)
      expect(await emitir(n, MAYO)).toEqual({ [normal.id]: 116 })
      expect(await fuera(n, MAYO)).toEqual(loQueDice)
    })

    it('una venta normal sigue en el mes de su último cobro, haya encargos en la sucursal o no', async () => {
      const [con, sin] = [await negocio(), await negocio()]
      await encargo(con, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      for (const n of [con, sin]) {
        const enAbril = await venta(n, a('04-12'), [[116, a('04-12')]])
        const enDosMeses = await venta(n, a('04-12'), [
          [100, a('04-12')],
          [16, a('05-02')],
        ])
        // La orden dice mayo y su cobro abril: manda el cobro.
        const conOtraFecha = await venta(n, a('05-20'), [[116, a('04-28')]])
        expect(await emitir(n, ABRIL)).toEqual({ [enAbril.id]: 116, [conOtraFecha.id]: 116 })
        expect(await emitir(n, MAYO)).toMatchObject({ [enDosMeses.id]: 116 })
        expect(Object.keys(await emitir(n, MAYO))).not.toContain(conOtraFecha.id)
      }
    })

    /** Con 100,000 ventas, preguntar por encargos aquí hace leer todas las de la sucursal: sin ninguno, la consulta es la de siempre. */
    it('sin encargos en la sucursal, la consulta es la de siempre', async () => {
      const n = await negocio()
      await venta(n, a('05-12'), [[116, a('05-12')]])
      const leer = jest.spyOn(prisma.order, 'findMany')
      const contar = jest.spyOn(prisma.order, 'count')
      await emitir(n, MAYO)
      await fuera(n, MAYO)
      const consultas = JSON.stringify([leer, contar].flatMap(f => f.mock.calls.map(([x]) => (x as Prisma.OrderFindManyArgs).where)))
      for (const f of [leer, contar]) f.mockRestore()
      expect(consultas).toContain('"enGlobales"')
      expect(consultas).not.toMatch(/workOrder|invoicedOutsideAt/)
    })
  })

  /** «Para la factura del mes»: lo que se le baja al contador que hace la global por fuera. */
  describe('en el archivo del contador', () => {
    const conContador = async () => {
      const n = await negocio()
      await prisma.merchantFiscalConfig.updateMany({ where: { venueId: n.venueId }, data: { includeInGlobal: false } })
      return n
    }
    const archivo = ({ venueId, emisorId }: Negocio, mes: string, mas: { now?: Date; corte?: string } = {}) =>
      paginaDelContador({ venueId, emisorId, mes, now: MAYO, ...mas })
    /** De cada venta: en qué quedó, cuánto se cobró y de qué fecha es. */
    const ventasDe = async (n: Negocio, mes: string) =>
      Object.fromEntries((await archivo(n, mes)).ventas.map(x => [x.orderId, [x.estado, x.cobradoCents / 100, x.fecha]]))

    it('cada encargo sale una vez, en el mes de su venta y por lo que se pagó; a medias, en ninguno', async () => {
      const n = await conContador()
      const abono = { importe: 300, cuando: a('04-10') }
      const normal = await venta(n, a('04-12'), [[116, a('04-12')]])
      const dosMeses = await encargo(n, { total: 1000, abonos: [abono, { importe: 700, cuando: a('05-15') }], pagadaEn: a('05-15') })
      const perdonada = await encargo(n, { total: 1000, abonos: [abono] })
      await cerrarEn(perdonada.id, a('05-16'), 300)
      const cancelada = await encargo(n, { total: 1000, abonos: [abono, { importe: -100, cuando: a('04-20') }] })
      await cerrarEn(cancelada.id, a('05-17'), 200)
      await encargo(n, { total: 1000, abonos: [abono] })
      await encargo(n, { total: 1000, abonos: [abono], fiada: true })
      await enCeros(n, a('04-10'))

      expect(await ventasDe(n, '2026-04')).toEqual({ [normal.id]: ['FALTA', 116, a('04-12').toISOString()] })
      expect(await ventasDe(n, '2026-05')).toEqual({
        [dosMeses.id]: ['FALTA', 1000, a('05-15').toISOString()],
        [perdonada.id]: ['FALTA', 300, a('05-16').toISOString()],
        [cancelada.id]: ['FALTA', 200, a('05-17').toISOString()],
      })
    })

    it('la que él ya facturó no le falta, y lo cobrado sigue cuadrando', async () => {
      const n = await conContador()
      const pagada = () => encargo(n, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      const [yaFacturada, falta] = [await pagada(), await pagada()]
      await porFuera(yaFacturada.id)
      const { ventas, resumen, productos } = await archivo(n, '2026-05')
      expect(ventas.find(x => x.orderId === yaFacturada.id)).toMatchObject({ estado: 'FACTURADA', factura: POR_FUERA, iva: [] })
      expect(ventas.find(x => x.orderId === falta.id)).toMatchObject({ estado: 'FALTA' })
      expect(resumen).toMatchObject([{ cobradoCents: 200000, facturadoCents: 100000, faltaCents: 100000, revisarCents: 0 }])
      expect(productos).toMatchObject([{ totalCents: 100000 }])
    })

    it('con dos RFC, la que él ya facturó no cuenta como facturada en el archivo de cada uno: se revisa', async () => {
      const n = await conContador()
      // La terminal no tiene RFC elegido.
      await prisma.merchantFiscalConfig.deleteMany({ where: { venueId: n.venueId } })
      const { id: otroRfc } = await prisma.fiscalEmisor.create({
        data: { venueId: n.venueId, rfc: 'BBB010101BBB', legalName: 'ITEST 2', regimenFiscal: '601', lugarExpedicion: '01000' },
      })
      const { id } = await encargo(n, { total: 1000, abonos: [{ importe: 1000, cuando: a('05-10') }], pagadaEn: a('05-10') })
      await porFuera(id)
      for (const emisorId of [n.emisorId, otroRfc]) {
        const { ventas, resumen } = await archivo({ ...n, emisorId }, '2026-05')
        expect(ventas).toMatchObject([{ orderId: id, estado: 'REVISAR', motivo: `${POR_FUERA} ${MOTIVOS_DEL_CONTADOR.SIN_RFC}` }])
        expect(resumen).toMatchObject([{ cobradoCents: 100000, facturadoCents: 0, faltaCents: 0, revisarCents: 100000 }])
      }
    })

    it('el que se termina de pagar durante la descarga no se cuela', async () => {
      const n = await conContador()
      const abono = { importe: 300, cuando: a('04-10') }
      const ya = await encargo(n, { total: 300, abonos: [abono], pagadaEn: a('05-10') })
      const despues = await encargo(n, { total: 1000, abonos: [abono, { importe: 700, cuando: a('05-20') }], pagadaEn: a('05-20') })
      const corte = a('05-15').toISOString()
      const { ventas, total } = await archivo(n, '2026-05', { corte })
      expect([ventas.map(x => x.orderId), total]).toEqual([[ya.id], 1])
      expect((await archivo(n, '2026-05')).ventas.map(x => x.orderId).sort()).toEqual([ya.id, despues.id].sort())
    })

    it('abonado antes de prender la global de Avoqado y vendido después: lo timbra ella, y a él se le dice', async () => {
      const n = await negocio()
      await prisma.fiscalEmisor.update({ where: { id: n.emisorId }, data: { globalDesde: a('05-02') } })
      const { id } = await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando: a('04-10') }] })
      await cerrarEn(id, a('05-15'), 300)
      expect(await ventasDe(n, '2026-04')).toEqual({})
      const { ventas } = await archivo(n, '2026-05')
      expect(ventas).toMatchObject([{ orderId: id, estado: 'REVISAR', motivo: MOTIVOS_DEL_CONTADOR.VA_A_LA_GLOBAL }])
      expect(await emitir(n, MAYO)).toEqual({ [id]: 300 })
    })
  })

  describe('el barrido de pagadas que siguen abiertas', () => {
    const haceDias = (n: number) => new Date(Date.now() - n * 86_400_000)
    const reposar = (id: string) => prisma.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '1 day' WHERE id = ${id}`
    /** Sólo las de esta sucursal: la base de pruebas trae cuentas de otras. */
    const barrer = (venueId: string) =>
      new PaidOrderReconcilerJob({
        cron: { start: jest.fn(), stop: jest.fn() } as never,
        findCandidates: async o => (await findPaidButOpenOrders(prisma, { ...o, limit: 10_000 })).filter(c => c.venueId === venueId),
        findSesionesAtoradas: async () => [],
        findSesionesDeVentasCerradas: async () => [],
        findPedidosDePlataforma: async () => [],
      }).runNow()
    const comoEsta = (id: string) =>
      prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, paymentStatus: true, total: true, createdAt: true } })
    const senaladas = (venueId: string) =>
      prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM "Order" o WHERE o."venueId" = $1 AND ${criterioPagadaPeroAbiertaSql('o')}`,
        venueId,
      )

    it('la que quedó en $0 no se cierra como venta: ni al elegirla, ni si se canceló después de elegida', async () => {
      const n = await negocio()
      const { id } = await enCeros(n, haceDias(3))
      await reposar(id)
      const antes = await comoEsta(id)
      expect(await senaladas(n.venueId)).toEqual([])
      expect(await barrer(n.venueId)).toMatchObject({ scanned: 0, reconciled: 0 })
      expect(await reconcileOrderFromPayments(id)).toMatchObject({ written: false })
      expect(await comoEsta(id)).toEqual(antes)
      expect(antes).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'REFUNDED' })
    })

    it('la que se pagó completa y nadie cerró sí, aunque su primer abono sea de hace más de 30 días', async () => {
      const n = await negocio()
      const o = await encargo(n, { total: 1000, abonos: [{ importe: 300, cuando: haceDias(45) }] })
      await mover(o, 700, haceDias(1))
      await reposar(o.id)
      expect(await senaladas(n.venueId)).toEqual([{ id: o.id }])
      expect(await barrer(n.venueId)).toMatchObject({ scanned: 1, reconciled: 1 })
      const { createdAt, ...queda } = await comoEsta(o.id)
      expect(queda).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
      expect(Date.now() - +createdAt).toBeLessThan(60_000)
    })

    it('una venta normal de hace más de 30 días se queda como hoy: la alcanza el barrido a mano', async () => {
      const n = await negocio()
      const o = await venta(n, haceDias(45), [[116, haceDias(45)]])
      await prisma.order.update({ where: { id: o.id }, data: { status: 'CONFIRMED', paymentStatus: 'PENDING' } })
      await reposar(o.id)
      expect(await senaladas(n.venueId)).toEqual([{ id: o.id }])
      expect(await barrer(n.venueId)).toMatchObject({ scanned: 0 })
    })
  })
})
