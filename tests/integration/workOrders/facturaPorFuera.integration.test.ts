import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import request from 'supertest'
import app from '@/app'
import { autofacturaController } from '@/controllers/public/cfdi.public.controller'
import { generateAccessToken } from '@/jwt.service'
import { fetchOrdersExportPage, fetchOrdersForExport } from '@/services/dashboard/order.dashboard.service'
import { ORDENES_COLUMNAS } from '@/services/exports/exportadores/ordenes.exportador'
import { paginaDelContador } from '@/services/fiscal/archivoDelContador.service'
import { issueCfdiForOrder } from '@/services/fiscal/cfdi.service'
import { issueGlobalForEmisor } from '@/services/fiscal/cfdiGlobal.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { abonar } from '@/services/workOrders/abonar.service'
import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import type { Actor } from '@/services/workOrders/candado'
import { cancelar } from '@/services/workOrders/cotizacion.service'
import { regresarDinero } from '@/services/workOrders/devolver.service'
import { marcarFacturadaPorFuera } from '@/services/workOrders/facturaPorFuera'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, cerrar, cuentaDeEncargo, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

// El PAC es siempre un doble.
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/receipt.dashboard.service'),
  generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
jest.setTimeout(120_000)

const AYER = new Date(Date.now() - 24 * 60 * 60_000)
const RECEPTOR = {
  ...{ rfc: 'XIA190128J61', razonSocial: 'XENON INDUSTRIAL ARTICLES', regimenFiscal: '601' },
  ...{ codigoPostal: '76343', usoCfdi: 'G03', email: 'cliente@example.test' },
}
const [YA_TIENE, SE_ESTA_HACIENDO, SE_ESTA_CANCELANDO, EN_LA_GLOBAL, EN_UNA_GLOBAL] = [
  'Esta cuenta ya tiene factura de Avoqado. Cancélala primero.',
  'Su factura se está haciendo: espera a que termine.',
  'Su factura se está cancelando: espera a que termine.',
  'Está en la factura global de mayo de 2026.',
  'Está en una factura global de Avoqado.',
].map(message => ({ statusCode: 409, code: 'WORK_ORDER_ALREADY_INVOICED', message }))
const EN_CEROS = { statusCode: 400, message: 'Esta cuenta del encargo quedó en $0: no hay nada que facturar.' }

/** Encargos, bloque 1a-3a, tarea 13: «Ya la facturó tu contador». */
describe('Encargos: la cuenta que facturó el contador', () => {
  const { sucursal, persona, cliente, aprobar, limpiar } = escenarioDeEncargos()
  const provider = {
    name: 'facturapi',
    ...{ createInvoice: jest.fn(), createGlobalInvoice: jest.fn(), findByExternalId: jest.fn(async () => null) },
    ...{ downloadXml: jest.fn((id: string) => xmlDeLaFila(prisma, id)), downloadPdf: jest.fn(async () => Buffer.from('%PDF')) },
  }
  const antes = process.env.WORK_ORDERS_AVAILABLE
  const sucursales: string[] = []
  let [v, staffId, emisorId] = ['', '', '']
  beforeAll(() => {
    process.env.WORK_ORDERS_AVAILABLE = 'true'
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as never)
  })
  beforeEach(async () => {
    const timbrada = async () => ({
      ...{ providerInvoiceId: randomUUID(), uuid: randomUUID(), serie: 'A', folio: String(Math.floor(Math.random() * 1e6)) },
      ...{ totalCents: 0, stampedAt: new Date(), status: 'valid' as const },
    })
    provider.createInvoice.mockReset().mockImplementation(timbrada)
    provider.createGlobalInvoice.mockReset().mockImplementation(timbrada)
    v = await sucursal()
    sucursales.push(v)
    staffId = await persona(v)
    await encenderIvaPorProducto(v)
    await conFacturacion(true)
    const { id } = await prisma.fiscalEmisor.create({
      data: {
        ...{ venueId: v, rfc: 'AAA010101AAA', legalName: 'ITEST', regimenFiscal: '601', lugarExpedicion: '01000', csdStatus: 'ACTIVE' },
        ...{ globalPeriodicity: 'DIARIO', invoiceCashSales: true, includeOffTerminalSalesInGlobal: true },
      },
    })
    emisorId = id
  })
  afterAll(async () => {
    if (antes === undefined) delete process.env.WORK_ORDERS_AVAILABLE
    else process.env.WORK_ORDERS_AVAILABLE = antes
    for (const venueId of sucursales) {
      await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
      await prisma.cfdi.deleteMany({ where: { venueId } })
      await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
      await prisma.activityLog.deleteMany({ where: { venueId } })
      await prisma.payment.deleteMany({ where: { venueId } })
    }
    await limpiar()
  })

  /** Con todas las funciones, o con las del plan gratis. */
  const conFacturacion = (seatCapExempt: boolean) => prisma.venue.update({ where: { id: v }, data: { seatCapExempt } })
  const quien = (mas: Partial<Actor> = {}): Actor => ({ staffId, verCostos: false, verLiga: false, facturar: true, ...mas })
  const encargo = async (venueId = v) =>
    prisma.workOrder.findUniqueOrThrow({
      where: { id: (await crearEncargo(venueId, alta(await cliente(venueId)), quien())).id },
    })
  /** De $1,000. Sin `pagada`, con un abono. */
  const cuenta = async ({ pagada = true, el = AYER } = {}) => {
    const e = await encargo()
    const { quotes } = await prisma.workOrder.findUniqueOrThrow({ where: { id: e.id }, select: { quotes: true } })
    await prisma.workOrder.update({
      where: { id: e.id },
      data: { status: 'ACCEPTED', acceptedQuoteId: quotes[0].id, currentQuoteId: quotes[0].id },
    })
    const como = pagada ? { abonos: [{ importe: 1000, cuando: el }], pagadaEn: el } : { abonos: [{ importe: 300, cuando: el }] }
    return cuentaDeEncargo(e, { total: 1000, ...como })
  }
  type Cuenta = { id: string; workOrderId: string | null }
  const marca = (c: Cuenta, outside = true, actor = quien()) => marcarFacturadaPorFuera(v, c.workOrderId!, c.id, { outside }, actor)
  const cuando = async (c: Cuenta) => (await prisma.order.findUniqueOrThrow({ where: { id: c.id } })).invoicedOutsideAt
  const suya = async (c: Cuenta, actor = quien()) =>
    (await fichaDe(v, c.workOrderId!, actor)).money!.accounts.find(a => a.orderId === c.id)!
  const pasos = async (c: Cuenta) =>
    (
      await prisma.activityLog.findMany({
        where: { venueId: v, entityId: c.workOrderId!, action: { contains: 'INVOICED_OUTSIDE' } },
        orderBy: { createdAt: 'asc' },
      })
    ).map(({ action, staffId, data }) => [action, staffId, data])
  const factura = (data: Partial<Prisma.CfdiUncheckedCreateInput>) =>
    prisma.cfdi.create({
      data: {
        ...{ venueId: v, fiscalEmisorId: emisorId, flow: 'STAFF_B', receptorRfc: 'XAXX010101000', receptorNombre: 'PÚBLICO EN GENERAL' },
        ...{ receptorRegimen: '616', receptorCp: '01000', usoCfdi: 'S01', formaPago: '01', metodoPago: 'PUE', protocoloIva: 1 },
        ...{ subtotalCents: 86207, taxCents: 13793, totalCents: 100000 },
        ...data,
      },
    })
  const falla = (p: Promise<unknown>) =>
    p.then(
      () => 'hecho',
      (e: { code?: string }) => e.code,
    )

  it('marcarla guarda la fecha una vez y su renglón, con el folio de la cuenta; otra vez no cambia nada; quitarla la deja vacía', async () => {
    const c = await cuenta()
    const { version } = await prisma.workOrder.findUniqueOrThrow({ where: { id: c.workOrderId! } })
    expect(await suya(c)).toMatchObject({ invoicedOutsideAt: null, canMarkInvoiced: true })

    const marcada = await marca(c)
    const fecha = await cuando(c)
    expect(Date.now() - +fecha!).toBeLessThan(60_000)
    expect(marcada).toMatchObject({ id: c.workOrderId, version })
    expect(marcada.money!.accounts).toMatchObject([{ invoicedOutsideAt: fecha!.toISOString(), canMarkInvoiced: true }])
    await marca(c)
    expect(await cuando(c)).toEqual(fecha)

    expect((await marca(c, false)).money!.accounts).toMatchObject([{ invoicedOutsideAt: null, canMarkInvoiced: true }])
    await marca(c, false)
    const datos = { folio: c.orderNumber, quoteNumber: 1 }
    expect(await pasos(c)).toEqual([
      ['WORK_ORDER_INVOICED_OUTSIDE', staffId, datos],
      ['WORK_ORDER_INVOICED_OUTSIDE_UNDONE', staffId, datos],
    ])
    expect((await historialDe(v, c.workOrderId!, 1, 20)).events.filter(i => i.action.includes('INVOICED_OUTSIDE'))).toHaveLength(2)
  })

  it('sólo cambia la marca: la venta, sus cobros y el encargo quedan idénticos', async () => {
    const c = await cuenta()
    const foto = async () => ({
      ...(await prisma.order.findUniqueOrThrow({ where: { id: c.id }, include: { items: true, payments: true, workOrder: true } })),
      ...{ invoicedOutsideAt: null, updatedAt: null },
    })
    const era = await foto()
    await marca(c)
    expect(await foto()).toEqual(era)
  })

  it('cada cuenta la suya: el renglón de un Adicional lleva el folio del Adicional', async () => {
    const principal = await cuenta()
    const { id } = await prisma.order.create({
      data: {
        ...{ venueId: v, workOrderId: principal.workOrderId, orderNumber: `${principal.orderNumber}-2`, contratoDePrecio: 'IVA_INCLUIDO' },
        ...{ status: 'CONFIRMED', paymentStatus: 'PENDING', subtotal: 200, taxAmount: 0, total: 200, remainingBalance: 200 },
      },
    })
    const adicional = { id, workOrderId: principal.workOrderId }
    await marca(adicional)
    expect(await cuando(principal)).toBeNull()
    expect(await cuando(adicional)).not.toBeNull()
    expect((await pasos(adicional)).map(p => p[2])).toEqual([{ folio: `${principal.orderNumber}-2`, quoteNumber: 1 }])
  })

  it('con abonos y sin ser venta todavía, se puede: su contador factura el anticipo', async () => {
    const c = await cuenta({ pagada: false })
    expect(await suya(c)).toMatchObject({ state: 'OPEN', canMarkInvoiced: true })
    await marca(c)
    expect(await cuando(c)).not.toBeNull()
  })

  it.each(['CANCELLED', 'DELIVERED'] as const)('con el encargo ya cerrado (%s), también', async status => {
    const c = await cuenta()
    await prisma.workOrder.update({ where: { id: c.workOrderId! }, data: { status } })
    await marca(c)
    expect(await cuando(c)).not.toBeNull()
  })

  describe('con una factura de Avoqado', () => {
    it.each<[string, object | null, Partial<Prisma.CfdiUncheckedCreateInput>]>([
      ['timbrada', YA_TIENE, { status: 'STAMPED' }],
      ['timbrada, con la cancelación rechazada', YA_TIENE, { status: 'STAMPED', cancelStatus: 'REJECTED' }],
      ['a medio timbrar', SE_ESTA_HACIENDO, { status: 'STAMPING' }],
      ['que no se sabe si se timbró', SE_ESTA_HACIENDO, { status: 'STAMP_FAILED', enviadoAt: AYER }],
      ['con la cancelación en trámite', SE_ESTA_CANCELANDO, { status: 'CANCEL_REQUESTED', cancelStatus: 'REQUESTED' }],
      ['timbrada, con la cancelación pedida', SE_ESTA_CANCELANDO, { status: 'STAMPED', cancelStatus: 'REQUESTED' }],
      ['cancelada', null, { status: 'CANCELLED', cancelStatus: 'ACCEPTED' }],
      ['que el SAT rechazó', null, { status: 'STAMP_FAILED', falloDefinitivo: true }],
      ['que no pasó la validación', null, { status: 'VALIDATION_FAILED' }],
    ])('%s: o se puede, o dice qué hacer', async (_como, loQueDice, estado) => {
      const sePuede = !loQueDice
      for (const enGlobal of [false, true]) {
        const c = await cuenta()
        const mayo = { isGlobal: true, flow: 'GLOBAL_C', globalPeriod: { periodicidad: '04', meses: '05', anio: 2026 } } as const
        const { id: cfdiId } = await factura({ ...estado, ...(enGlobal ? mayo : { orderId: c.id }) })
        if (enGlobal) await prisma.cfdiGlobalOrden.create({ data: { cfdiId, orderId: c.id, huella: 'x' } })
        expect([enGlobal, (await suya(c)).canMarkInvoiced]).toEqual([enGlobal, sePuede])
        if (sePuede) await marca(c)
        else await expect(marca(c)).rejects.toMatchObject(enGlobal ? EN_LA_GLOBAL : loQueDice)
        expect([enGlobal, !!(await cuando(c)), (await pasos(c)).length]).toEqual([enGlobal, sePuede, sePuede ? 1 : 0])
      }
    })

    it('en la global de dos meses, o de antes de que dijera su mes, no lo inventa', async () => {
      for (const globalPeriod of [{ periodicidad: '05', meses: '15', anio: 2026 }, Prisma.JsonNull]) {
        const c = await cuenta()
        const { id: cfdiId } = await factura({ isGlobal: true, flow: 'GLOBAL_C', status: 'STAMPED', globalPeriod })
        await prisma.cfdiGlobalOrden.create({ data: { cfdiId, orderId: c.id, huella: 'x' } })
        await expect(marca(c)).rejects.toMatchObject(EN_UNA_GLOBAL)
      }
    })

    it('si la marca ya estaba, se quita aunque la cuenta traiga factura', async () => {
      const c = await cuenta()
      await marca(c)
      await factura({ orderId: c.id, status: 'STAMPED' })
      await marca(c, false)
      expect(await cuando(c)).toBeNull()
    })
  })

  describe('a la vez que una factura: o queda la marca o sale la factura, nunca las dos', () => {
    const facturar = (c: Cuenta) =>
      issueCfdiForOrder({ orderId: c.id, receptor: RECEPTOR, sandbox: true, flow: 'STAFF_B', expectedVenueId: v, staffId } as never)
    const quedo = async (c: Cuenta) => [!!(await cuando(c)), await prisma.cfdi.count({ where: { venueId: v, status: 'STAMPED' } })]

    it('la marca llega primero a la cuenta: «Facturar» la espera y contesta que ya la facturó el contador', async () => {
      const c = await cuenta()
      expect(
        await cruzar(
          prisma,
          () => falla(marca(c)),
          () => falla(facturar(c)),
          /FOR UPDATE OF o/,
        ),
      ).toEqual(['hecho', 'FACTURADA_POR_FUERA'])
      expect(await quedo(c)).toEqual([true, 0])
      expect(provider.createInvoice).not.toHaveBeenCalled()
    })

    it('«Facturar» llega primero: la marca la espera y contesta que ya tiene factura', async () => {
      const c = await cuenta()
      expect(
        await cruzar(
          prisma,
          () => falla(facturar(c)),
          () => falla(marca(c)),
          /WITH RECURSIVE/,
        ),
      ).toEqual(['hecho', 'WORK_ORDER_ALREADY_INVOICED'])
      expect(await quedo(c)).toEqual([false, 1])
    })

    describe('la que pide el cliente desde su recibo', () => {
      /** Pagada hoy: en línea sólo se factura la del mes en curso. */
      const conRecibo = async () => {
        await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { autofacturaSinComercio: true } })
        const c = await cuenta({ el: new Date() })
        const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: c.id } })
        const { accessKey } = await prisma.digitalReceipt.create({ data: { paymentId, dataSnapshot: {} } })
        const pide = async () => {
          const r = { http: 200, error: undefined as string | undefined }
          const res = {
            status: (http: number) => (Object.assign(r, { http }), res),
            json: (b: { error?: string }) => void (r.error = b.error),
          }
          await autofacturaController({ params: { accessKey }, body: RECEPTOR } as never, res as never)
          return r
        }
        return { c, pide }
      }

      it('la marca llega primero: la suya la espera y no sale, sin contarle por qué', async () => {
        const { c, pide } = await conRecibo()
        const NEUTRO = 'Esta cuenta no se puede facturar en línea. Pide tu factura directamente al negocio.'
        expect(await cruzar(prisma, () => falla(marca(c)), pide, /FOR UPDATE OF o/)).toEqual(['hecho', { http: 400, error: NEUTRO }])
        expect(await quedo(c)).toEqual([true, 0])
        expect(provider.createInvoice).not.toHaveBeenCalled()
      })

      it('la suya llega primero: la marca la espera y no se pone', async () => {
        const { c, pide } = await conRecibo()
        expect(await cruzar(prisma, pide, () => falla(marca(c)), /WITH RECURSIVE/)).toEqual([
          { http: 200, error: undefined },
          'WORK_ORDER_ALREADY_INVOICED',
        ])
        expect(await quedo(c)).toEqual([false, 1])
      })
    })

    it('la marca llega primero que la factura global: ya no la toma', async () => {
      const [c, otra] = [await cuenta(), await cuenta()]
      await cruzar(
        prisma,
        () => falla(marca(c)),
        () => falla(issueGlobalForEmisor({ emisorId, now: new Date(), sandbox: true })),
        /FOR UPDATE/,
      )
      const enLaGlobal = await prisma.cfdiGlobalOrden.findMany({ where: { cfdi: { venueId: v } }, select: { orderId: true } })
      expect(enLaGlobal).toEqual([{ orderId: otra.id }])
      expect(await cuando(c)).not.toBeNull()
    })

    it('la factura global llega primero: la marca la espera y contesta que ya tiene factura', async () => {
      const c = await cuenta()
      const [, marcada] = await cruzar(
        prisma,
        () => falla(issueGlobalForEmisor({ emisorId, now: new Date(), sandbox: true })),
        () => falla(marca(c)),
        /WITH RECURSIVE/,
      )
      expect(marcada).toBe('WORK_ORDER_ALREADY_INVOICED')
      expect(await quedo(c)).toEqual([false, 1])
    })
  })

  describe('marcada antes de pagarse completa: el archivo del contador pide revisarla', () => {
    const D = (n: number) => new Prisma.Decimal(n)
    const cotiza = (total: number) => borrador({ pieces: [pieza({ lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: total }] })] })
    const version = async (id: string) => (await prisma.workOrder.findUniqueOrThrow({ where: { id } })).version
    /** Sin importe, lo que falta. */
    const abona = async (id: string, importe?: number) => {
      const { remaining } = (await fichaDe(v, id, quien())).money!
      const pesos = { amount: D(importe ?? remaining), expectedRemaining: D(remaining) }
      await abonar(v, id, { moneyKey: randomUUID(), method: 'BANK_TRANSFER', ...pesos }, quien())
    }
    const sube = async (id: string) => {
      await guardarBorrador(v, id, { expectedVersion: await version(id), draft: cotiza(1200) }, quien())
      await aprobar(id)
      await abona(id)
    }
    const cancela = async (id: string, keep = 300) =>
      cancelar(v, id, { expectedVersion: await version(id), reason: 'Ya no lo quiere', keep: D(keep) }, quien({ devolver: true }))
    const regresa = async (id: string, importe: number) => {
      const { id: cobro } = await prisma.payment.findFirstOrThrow({ where: { order: { workOrderId: id } }, orderBy: { createdAt: 'asc' } })
      const regreso = { moneyKey: randomUUID(), seenRefundable: D(300), amount: D(importe), how: 'SAME' as const }
      await regresarDinero(v, id, cobro, regreso, quien({ devolver: true }))
    }
    const enElExcel = async ({ id }: Cuenta) => {
      const columna = ORDENES_COLUMNAS.find(c => c.id === 'factura')!
      const filas = [...(await fetchOrdersForExport(v, {}, 10)), ...(await fetchOrdersExportPage(v, {}, new Date(), {}, 10))]
      return [...new Set(filas.filter(f => f.id === id).map(f => columna.value(f)))]
    }
    const enElArchivo = async ({ id }: Cuenta) => {
      const { createdAt } = await prisma.order.findUniqueOrThrow({ where: { id } })
      const mes = formatInTimeZone(createdAt, 'America/Mexico_City', 'yyyy-MM')
      const { ventas } = await paginaDelContador({ venueId: v, emisorId, mes, now: new Date(Date.now() + 60_000) })
      return ventas.map(({ estado, motivo, factura: suFactura }) => ({ estado, dice: motivo ?? suFactura }))
    }

    it.each<[string, string, (id: string) => Promise<unknown>]>([
      ['se abona lo que faltaba', ': revisa que su factura sea por $1000.00.', id => abona(id)],
      ['se le sube el precio y se paga', ': revisa que su factura sea por $1200.00.', sube],
      ['se cancela con cargo', ': revisa que su factura sea por $300.00.', id => cancela(id)],
      [
        'se regresan $200 y se cancela con el resto',
        ': revisa que su factura sea por $100.00.',
        async id => {
          await regresa(id, 200)
          await cancela(id, 100)
        },
      ],
      [
        'se cancela con cargo y después se regresan $200',
        ': revisa que su factura sea por $100.00.',
        async id => {
          await cancela(id)
          await regresa(id, 200)
        },
      ],
      [
        'se cancela con cargo y después se regresa todo',
        ' y después se devolvió todo: revisa si hay que cancelar su factura.',
        async id => {
          await cancela(id)
          await regresa(id, 300)
        },
      ],
    ])('%s%s El archivo y el Excel dicen lo mismo; quitada y puesta otra vez, sale facturada', async (_que, pide, sigue) => {
      const { id } = await crearEncargo(v, alta(await cliente(v), { draft: cotiza(1000) }), quien())
      await aprobar(id)
      await abona(id, 300)
      const c = await prisma.order.findFirstOrThrow({ where: { workOrderId: id } })
      await marca(c)
      await sigue(id)
      const dice = `Ya la facturó tu contador, pero se marcó antes de pagarse completa${pide}`
      expect(await enElArchivo(c)).toEqual([{ estado: 'REVISAR', dice }])
      expect(await enElExcel(c)).toEqual([dice])

      await marca(c, false)
      await marca(c)
      expect(await enElArchivo(c)).toEqual([{ estado: 'FACTURADA', dice: 'Ya la facturó tu contador.' }])
      expect(await enElExcel(c)).toEqual(['Ya la facturó tu contador.'])
    })
  })

  it('la cuenta de otro encargo, de otro negocio o que no es de un encargo: 404, y no toca nada', async () => {
    const [c, otra] = [await cuenta(), await cuenta()]
    const venta = await prisma.order.create({
      data: { venueId: v, orderNumber: randomUUID(), subtotal: 100, taxAmount: 0, total: 100, paymentStatus: 'PAID', status: 'COMPLETED' },
    })
    const ajeno = await sucursal()
    sucursales.push(ajeno)
    const casos: [string, string, string][] = [
      [v, c.workOrderId!, otra.id],
      [ajeno, c.workOrderId!, c.id],
      [v, c.workOrderId!, venta.id],
      [v, 'no-existe', c.id],
      [v, c.workOrderId!, 'no-existe'],
    ]
    for (const [venueId, id, orderId] of casos)
      await expect(marcarFacturadaPorFuera(venueId, id, orderId, { outside: true }, quien())).rejects.toMatchObject({ statusCode: 404 })
    expect(await prisma.order.count({ where: { venueId: { in: [v, ajeno] }, invoicedOutsideAt: { not: null } } })).toBe(0)
  })

  it('en $0 no hay nada que facturar: 400; la que se marcó antes de quedar en $0 sí se puede desmarcar', async () => {
    const enCeros = { subtotal: 0, total: 0, remainingBalance: 0, items: { updateMany: { where: {}, data: { unitPrice: 0, total: 0 } } } }
    const [c, marcada] = [await cuenta({ pagada: false }), await cuenta({ pagada: false })]
    await marca(marcada)
    for (const { id } of [c, marcada]) {
      await prisma.payment.deleteMany({ where: { orderId: id } })
      await cerrar(id, AYER, enCeros)
    }
    expect(await suya(c)).toMatchObject({ total: 0, canMarkInvoiced: false })
    await expect(marca(c)).rejects.toMatchObject(EN_CEROS)
    expect(await cuando(c)).toBeNull()
    await marca(marcada, false)
    expect(await cuando(marcada)).toBeNull()
  })

  it('perdonada entera, con su descuento, también está en $0', async () => {
    const c = await cuenta({ pagada: false })
    await prisma.payment.deleteMany({ where: { orderId: c.id } })
    await cerrar(c.id, AYER, { discountAmount: 1000, total: 0, remainingBalance: 0 })
    expect(await suya(c)).toMatchObject({ total: 0, canMarkInvoiced: false })
    await expect(marca(c)).rejects.toMatchObject(EN_CEROS)
  })

  describe('por la app', () => {
    const entrar = async (permisos?: string[]) => {
      const { organizationId } = await prisma.venue.update({ where: { id: v }, data: { status: 'ACTIVE' } })
      await prisma.staffOrganization.create({ data: { staffId, organizationId, role: 'MEMBER', isPrimary: true, isActive: true } })
      const role = permisos ? 'CASHIER' : 'MANAGER'
      await prisma.staffVenue.updateMany({ where: { staffId, venueId: v }, data: { role } })
      const Authorization = `Bearer ${generateAccessToken(staffId, organizationId, v, role)}`
      const B = `/api/v1/dashboard/venues/${v}`
      return {
        marca: (c: Cuenta, body: object = { outside: true }) =>
          request(app).put(`${B}/work-orders/${c.workOrderId}/accounts/${c.id}/invoiced-outside`).set({ Authorization }).send(body),
        ficha: async (c: Cuenta) =>
          (await request(app).get(`${B}/work-orders/${c.workOrderId}`).set({ Authorization })).body.money.accounts[0],
        facturar: (c: Cuenta) => request(app).post(`${B}/orders/${c.id}/cfdi`).set({ Authorization }).send(RECEPTOR),
      }
    }

    it('se marca, y «Facturar» en la ficha de la venta dice por qué no; quitada la marca, se factura', async () => {
      const [c, caja] = [await cuenta(), await entrar()]
      const r = await caja.marca(c)
      expect([r.status, r.body.id, !!r.body.money.accounts[0].invoicedOutsideAt]).toEqual([200, c.workOrderId, true])
      const no = await caja.facturar(c)
      expect([no.status, no.body]).toEqual([400, { code: 'FACTURADA_POR_FUERA', error: 'Ya la facturó tu contador.' }])
      expect(provider.createInvoice).not.toHaveBeenCalled()

      expect((await caja.marca(c, { outside: false })).body.money.accounts[0]).toMatchObject({
        invoicedOutsideAt: null,
        canMarkInvoiced: true,
      })
      expect((await caja.facturar(c)).status).toBe(201)
      expect(await caja.ficha(c)).toMatchObject({ invoicedOutsideAt: null, canMarkInvoiced: false })
      expect((await caja.marca(c)).body).toMatchObject({ code: YA_TIENE.code, message: YA_TIENE.message })
    })

    it('sin la función de facturación: 403, y la ficha no la ofrece', async () => {
      const [c, caja] = [await cuenta(), await entrar()]
      await conFacturacion(false)
      expect((await caja.marca(c)).status).toBe(403)
      expect(await caja.ficha(c)).toMatchObject({ canMarkInvoiced: false })
      expect(await cuando(c)).toBeNull()
    })

    it('sin el permiso de facturar: 403, y la ficha no la ofrece', async () => {
      const [c, caja] = [await cuenta(), await entrar(['caja'])]
      expect((await caja.marca(c)).status).toBe(403)
      expect(await caja.ficha(c)).toMatchObject({ canMarkInvoiced: false })
      expect(await cuando(c)).toBeNull()
    })

    it('mal formada: 400', async () => {
      const [c, caja] = [await cuenta(), await entrar()]
      for (const mal of [{}, { outside: 'true' }, { outside: true, orderId: c.id }]) expect((await caja.marca(c, mal)).status).toBe(400)
      expect(await cuando(c)).toBeNull()
    })
  })
})
