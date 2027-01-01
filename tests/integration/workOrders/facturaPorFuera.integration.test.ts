import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { issueCfdiForOrder } from '@/services/fiscal/cfdi.service'
import { issueGlobalForEmisor } from '@/services/fiscal/cfdiGlobal.service'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import type { Actor } from '@/services/workOrders/candado'
import { marcarFacturadaPorFuera } from '@/services/workOrders/facturaPorFuera'
import { historialDe } from '@/services/workOrders/historial.service'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, cerrar, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { xmlDeLaFila } from '../../__helpers__/xml-del-pac'

// El PAC es siempre un doble.
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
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
const YA_TIENE = {
  ...{ statusCode: 409, code: 'WORK_ORDER_ALREADY_INVOICED' },
  message: 'Esta cuenta ya tiene factura de Avoqado. Cancélala primero.',
}
const EN_CEROS = { statusCode: 400, message: 'Esta cuenta del encargo quedó en $0: no hay nada que facturar.' }

/** Encargos, bloque 1a-3a, tarea 13: «Ya la facturó tu contador». */
describe('Encargos: la cuenta que facturó el contador', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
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
  const cuenta = async ({ pagada = true } = {}) => {
    const e = await encargo()
    const { quotes } = await prisma.workOrder.findUniqueOrThrow({ where: { id: e.id }, select: { quotes: true } })
    await prisma.workOrder.update({
      where: { id: e.id },
      data: { status: 'ACCEPTED', acceptedQuoteId: quotes[0].id, currentQuoteId: quotes[0].id },
    })
    const como = pagada ? { abonos: [{ importe: 1000, cuando: AYER }], pagadaEn: AYER } : { abonos: [{ importe: 300, cuando: AYER }] }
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
    it.each<[string, boolean, Partial<Prisma.CfdiUncheckedCreateInput>]>([
      ['timbrada', false, { status: 'STAMPED' }],
      ['a medio timbrar', false, { status: 'STAMPING' }],
      ['que no se sabe si se timbró', false, { status: 'STAMP_FAILED', enviadoAt: AYER }],
      ['con la cancelación en trámite', false, { status: 'CANCEL_REQUESTED', cancelStatus: 'REQUESTED' }],
      ['cancelada', true, { status: 'CANCELLED', cancelStatus: 'ACCEPTED' }],
      ['que el SAT rechazó', true, { status: 'STAMP_FAILED', falloDefinitivo: true }],
      ['que no pasó la validación', true, { status: 'VALIDATION_FAILED' }],
    ])('%s: ¿se puede? %s', async (_como, sePuede, estado) => {
      for (const enGlobal of [false, true]) {
        const c = await cuenta()
        const { id: cfdiId } = await factura({ ...estado, ...(enGlobal ? { isGlobal: true, flow: 'GLOBAL_C' } : { orderId: c.id }) })
        if (enGlobal) await prisma.cfdiGlobalOrden.create({ data: { cfdiId, orderId: c.id, huella: 'x' } })
        expect([enGlobal, (await suya(c)).canMarkInvoiced]).toEqual([enGlobal, sePuede])
        if (sePuede) await marca(c)
        else await expect(marca(c)).rejects.toMatchObject(YA_TIENE)
        expect([enGlobal, !!(await cuando(c)), (await pasos(c)).length]).toEqual([enGlobal, sePuede, sePuede ? 1 : 0])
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
