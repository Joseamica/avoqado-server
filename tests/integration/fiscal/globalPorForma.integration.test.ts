/**
 * hz:eebc2dd4:D2 · una factura global por forma de pago, contra una base de pruebas propia (nunca la compartida).
 * Lo que no se negocia: cada venta en UNA factura, ninguna fuera en silencio, y con la opción apagada todo como antes.
 */
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  buildStoragePath: (s: string) => s,
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  MOTIVO_ERROR_DEL_PERIODO,
  MOTIVO_FORMA_EN_ESPERA,
  PeriodoDeLaGlobal,
  emitirGlobalComplementaria,
  emitirGlobalesPendientes,
  formasPorFacturar,
  issueGlobalForEmisor,
  issueGlobalForPeriod,
  leerGlobal,
  listarExcluidasDeLaGlobal,
  llaveDeLaGlobal,
  loadGlobalCandidates,
  periodosDeLaGlobal,
  vistaPreviaComplementaria,
  vistaPreviaPrincipal,
} from '@/services/fiscal/cfdiGlobal.service'
import { formaDeLaLlave, globalVivaDeLaOrden, llaveDeLaForma } from '@/services/fiscal/exclusionGlobal'
import { closedPeriodFor } from '@/services/fiscal/globalPeriod'
import { ProviderHttpError } from '@/services/fiscal/providers/facturapi.provider'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'
import { esperarAQueAlguienEspereA, pidDe } from '../giftCards/sembrarTarjetasDeRegalo'

const { isDisposableH1Url } = require('../../../scripts/h1-test-database.cjs')
const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(database.hostname) ||
  !(
    ['/av_db_25_iva_test', '/av_db_25_iva_test_b3c', '/avoqado_h1a_test_20260808', '/avoqado_cambio_r5_test_20261024'].includes(
      database.pathname,
    ) || isDisposableH1Url(database)
  )
)
  throw new Error('Dedicated test DB required')

jest.setTimeout(120_000)
const NOW = new Date('2026-06-03T17:00:00Z')
const MAYO = new Date('2026-05-15T12:00:00Z')
const [CREDITO, DEBITO, EFECTIVO, VALES] = ['04', '28', '01', '08']

describe('una factura global por forma de pago', () => {
  const fixture = `global-forma-${randomUUID()}`
  let venueId: string
  let emisorId: string
  let p16: string
  let p0: string
  let mayo: string
  const provider = {
    name: 'facturapi',
    createInvoice: jest.fn(),
    createGlobalInvoice: jest.fn(),
    cancelInvoice: jest.fn(),
    findByExternalId: jest.fn(),
    getInvoice: jest.fn(),
    downloadXml: jest.fn(),
    downloadPdf: jest.fn(),
  }
  const valida = () => ({
    providerInvoiceId: randomUUID(),
    uuid: randomUUID(),
    serie: 'F',
    folio: String(Math.floor(Math.random() * 1e6)),
    totalCents: 0,
    stampedAt: new Date(),
    status: 'valid' as const,
  })
  const emitir = (now = NOW, desde?: string) => issueGlobalForEmisor({ emisorId, now, sandbox: true, desde })
  const trabajo = async (now = NOW) => (await emitirGlobalesPendientes({ emisorId, now, sandbox: true })).resultados
  const complementaria = (principalId: string, now = NOW) =>
    emitirGlobalComplementaria({ venueId, emisorId, principalId, now, sandbox: true })
  const opcion = (globalPorFormaDePago: boolean) => prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalPorFormaDePago } })
  /** Las globales de la base, por forma (la llave manda). */
  const facturas = async () => {
    const filas = await prisma.cfdi.findMany({
      where: { venueId, isGlobal: true },
      include: { manifiestoGlobal: true },
      orderBy: { idempotencyKey: 'asc' },
      take: 60,
    })
    return filas.map(f => ({ ...f, forma: formaDeLaLlave(f.idempotencyKey), ventas: f.manifiestoGlobal.map(m => m.orderId).sort() }))
  }
  /** El PAC rechaza (o no contesta) sólo la de esas formas. */
  const falla = (formas: string[], error: () => Error) =>
    provider.createGlobalInvoice.mockImplementation(async (p: any) => {
      if (formas.includes(p.payment_form)) throw error()
      return valida()
    })
  const rechazo = () => new ProviderHttpError(400, 'invalid_request', 'El SAT no aceptó la clave de este concepto')

  beforeAll(async () => {
    await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
    venueId = (await prisma.venue.create({ data: { id: fixture, organizationId: fixture, name: fixture, slug: fixture } })).id
    await encenderIvaPorProducto(venueId)
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: fixture, slug: fixture } })).id
    const producto = async (sufijo: string, extra = {}) =>
      (
        await prisma.product.create({
          data: { venueId, categoryId, name: `${fixture}-${sufijo}`, sku: `${fixture}-${sufijo}`, price: 1, ...extra },
        })
      ).id
    p16 = await producto('16')
    p0 = await producto('0', { ivaTratamiento: 'IVA_0' })
    emisorId = (
      await prisma.fiscalEmisor.create({
        data: {
          venueId,
          rfc: 'AAA010101AAA',
          legalName: fixture,
          regimenFiscal: '601',
          lugarExpedicion: '01000',
          csdStatus: 'ACTIVE',
          globalPeriodicity: 'MENSUAL',
          invoiceCashSales: true,
          includeOffTerminalSalesInGlobal: true,
          globalPorFormaDePago: true,
        },
      })
    ).id
    mayo = llaveDeLaGlobal(emisorId, closedPeriodFor('MENSUAL', NOW))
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
        fiscalEmisorId: emisorId,
        facturacionEnabled: true,
        autofacturaEnabled: true,
        includeInGlobal: true,
      },
    })
  })
  async function limpiar() {
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
    await prisma.cfdi.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
  }
  beforeEach(async () => {
    await limpiar()
    await opcion(true)
    jest.resetAllMocks()
    jest.mocked(resolveFiscalProvider).mockReturnValue(provider as any)
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    provider.cancelInvoice.mockResolvedValue({ status: 'canceled', cancelledAt: new Date() })
    provider.findByExternalId.mockResolvedValue(null)
    provider.downloadXml.mockResolvedValue(Buffer.from('<Comprobante/>'))
    provider.downloadPdf.mockResolvedValue(Buffer.from('%PDF'))
  })
  afterAll(async () => {
    if (!venueId) return
    await limpiar()
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { venueId } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    await prisma.merchantAccount.deleteMany({ where: { id: fixture } })
    await prisma.paymentProvider.deleteMany({ where: { id: fixture } })
    await prisma.venue.delete({ where: { id: venueId } })
    await prisma.organization.delete({ where: { id: fixture } })
  })

  /** Una venta de mayo: cada cobro `[método, importe, clave SAT del tipo de pago propio]`. */
  async function venta(cobros: Array<[string, number, string?]>, renglones?: Array<[string, number]>) {
    const total = cobros.reduce((s, [, n]) => s + n, 0)
    return prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID().slice(0, 8),
        subtotal: total,
        taxAmount: 0,
        total,
        paymentStatus: 'PAID',
        contratoDePrecio: 'IVA_INCLUIDO',
        items: {
          create: (renglones ?? [[p16, total]]).map(([productId, precio]) => ({
            productId,
            productName: 'Producto',
            quantity: 1,
            unitPrice: precio,
            taxAmount: 0,
            total: precio,
          })),
        },
        payments: {
          create: cobros.map(([method, amount, tenderSatFormaPago]) => ({
            venueId,
            merchantAccountId: method.endsWith('_CARD') ? fixture : null,
            amount,
            feePercentage: 0,
            feeAmount: 0,
            netAmount: amount,
            method: method as any,
            status: 'COMPLETED' as const,
            createdAt: MAYO,
            ...(tenderSatFormaPago ? { tenderSatFormaPago } : {}),
          })),
        },
      },
    })
  }
  /** Crédito $100, débito $200, efectivo $300 y una de $100 pagada con $60 de débito y $40 en efectivo. */
  async function lasCuatro() {
    const credito = await venta([['CREDIT_CARD', 100]])
    const debito = await venta([['DEBIT_CARD', 200]])
    const efectivo = await venta([['CASH', 300]])
    const partida = await venta([
      ['DEBIT_CARD', 60],
      ['CASH', 40],
    ])
    return { credito, debito, efectivo, partida }
  }
  const enUnaSola = async (ids: string[]) => {
    const n = await prisma.cfdiGlobalOrden.groupBy({ by: ['orderId'], where: { orderId: { in: ids } }, _count: { _all: true } })
    expect(n.map(x => [x.orderId, x._count._all]).sort()).toEqual(ids.map(id => [id, 1]).sort())
  }

  it('🔴 sale una por forma: cada venta en UNA, la pagada con dos formas en la que cubrió más, y juntas suman lo cobrado', async () => {
    const v = await lasCuatro()
    const r = await emitir()
    expect(r).toMatchObject({ status: 'STAMPED', candidateCount: 4, period: { meses: '05', anio: 2026 } })
    expect(r.yaTimbrada).toBeUndefined()
    expect(r.porForma?.map(f => [f.forma, f.status, f.candidateCount])).toEqual([
      [EFECTIVO, 'STAMPED', 1],
      [CREDITO, 'STAMPED', 1],
      [DEBITO, 'STAMPED', 2],
    ])
    const f = await facturas()
    expect(f.map(x => [x.forma, x.formaPago, x.status, x.totalCents, x.idempotencyKey])).toEqual([
      [EFECTIVO, EFECTIVO, 'STAMPED', 30000, llaveDeLaForma(mayo, EFECTIVO)],
      [CREDITO, CREDITO, 'STAMPED', 10000, llaveDeLaForma(mayo, CREDITO)],
      [DEBITO, DEBITO, 'STAMPED', 30000, llaveDeLaForma(mayo, DEBITO)],
    ])
    expect(f[2].ventas).toEqual([v.debito.id, v.partida.id].sort())
    await enUnaSola(Object.values(v).map(o => o.id))
    expect(provider.createGlobalInvoice.mock.calls.map(([p]) => p.payment_form).sort()).toEqual([EFECTIVO, CREDITO, DEBITO])
    expect(new Set(provider.createGlobalInvoice.mock.calls.map(([p]) => p.externalId)).size).toBe(3)
    f.forEach(x => expect(leerGlobal(x).version).toBe(2))
    // Otra vez: nada nuevo.
    expect(await emitir()).toMatchObject({ status: 'STAMPED', yaTimbrada: true })
    expect(provider.createGlobalInvoice).toHaveBeenCalledTimes(3)
    expect((await trabajo()).filter(x => x.period?.meses === '05')).toEqual([])
    expect(provider.createGlobalInvoice).toHaveBeenCalledTimes(3)
  })

  it('🔴 cada factura lleva el IVA de SUS ventas: la de débito con sus dos tasas, la de crédito sólo con la suya', async () => {
    await venta(
      [['DEBIT_CARD', 216]],
      [
        [p16, 116],
        [p0, 100],
      ],
    )
    await venta([['CREDIT_CARD', 116]])
    await emitir()
    const f = await facturas()
    expect(f.map(x => [x.forma, x.totalCents, x.taxCents])).toEqual([
      [CREDITO, 11600, 1600],
      [DEBITO, 21600, 1600],
    ])
    const tasas = (x: any) => [...new Set(x.entrada.ordenes.flatMap((o: any) => Object.keys(o.porTratamiento)))].sort()
    expect(f.map(tasas)).toEqual([['IVA_16'], ['IVA_0', 'IVA_16']])
  })

  it('🔴 el SAT rechaza la de débito: las otras salen, se dice cuál falta y por qué, y al reintentar sólo se manda ésa', async () => {
    const v = await lasCuatro()
    falla([DEBITO], rechazo)
    const r = await emitir()
    expect(r.status).toBe('STAMP_FAILED')
    expect(r.porForma?.map(f => [f.forma, f.status])).toEqual([
      [EFECTIVO, 'STAMPED'],
      [CREDITO, 'STAMPED'],
      [DEBITO, 'STAMP_FAILED'],
    ])
    provider.createGlobalInvoice.mockClear()
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    const otra = await emitir()
    expect(otra).toMatchObject({ status: 'STAMPED' })
    expect(otra.yaTimbrada).toBeUndefined()
    expect(provider.createGlobalInvoice.mock.calls.map(([p]) => p.payment_form)).toEqual([DEBITO])
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  it('🔴 el PAC no contesta la de débito: queda en duda con sus ventas apartadas, y si sí la tenía se termina ésa, sin mandar otra', async () => {
    const v = await lasCuatro()
    falla([DEBITO], () => new Error('ETIMEDOUT'))
    const r = await emitir()
    expect(r.porForma?.find(f => f.forma === DEBITO)?.status).toBe('STAMP_FAILED')
    const enDuda = (await facturas()).find(f => f.forma === DEBITO)!
    expect(enDuda).toMatchObject({ status: 'STAMP_FAILED', falloDefinitivo: false, enviadoAt: expect.any(Date) })
    expect(enDuda.ventas).toEqual([v.debito.id, v.partida.id].sort())
    provider.createGlobalInvoice.mockClear()
    const suya = { ...valida(), totalCents: enDuda.totalCents }
    provider.findByExternalId.mockResolvedValue(suya)
    provider.getInvoice.mockResolvedValue({ ...suya, type: 'I', externalId: `${enDuda.idempotencyKey}#${enDuda.attempts}` })
    await emitir()
    expect(provider.createGlobalInvoice).not.toHaveBeenCalled()
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  it.each(['timbrada', 'rechazada'])(
    '🔴 un periodo que ya empezó en UNA sola factura (%s) sigue así aunque se prenda la opción',
    async como => {
      await opcion(false)
      await lasCuatro()
      if (como === 'rechazada') falla([EFECTIVO, DEBITO, CREDITO], rechazo)
      await emitir()
      await opcion(true)
      provider.createGlobalInvoice.mockImplementation(async () => valida())
      const r = await emitir()
      await trabajo()
      expect(r).toMatchObject({ status: 'STAMPED' })
      expect(r.porForma).toBeUndefined()
      expect((await facturas()).map(f => [f.idempotencyKey, f.status, f.ventas.length])).toEqual([[mayo, 'STAMPED', 4]])
    },
  )

  it('🔴 un periodo que empezó por forma se termina por forma aunque se apague la opción', async () => {
    await lasCuatro()
    falla([DEBITO], rechazo)
    await emitir()
    await opcion(false)
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    expect((await emitir()).porForma?.map(f => f.status)).toEqual(['STAMPED', 'STAMPED', 'STAMPED'])
    expect((await facturas()).map(f => [f.forma, f.status])).toEqual([
      [EFECTIVO, 'STAMPED'],
      [CREDITO, 'STAMPED'],
      [DEBITO, 'STAMPED'],
    ])
  })

  it('🔴 dos personas (y el trabajo) a la vez: una factura por forma, cada venta en una', async () => {
    const v = await lasCuatro()
    await Promise.allSettled([emitir(), emitir(), trabajo()])
    await emitir()
    const f = await facturas()
    expect(f.map(x => [x.forma, x.status])).toEqual([
      [EFECTIVO, 'STAMPED'],
      [CREDITO, 'STAMPED'],
      [DEBITO, 'STAMPED'],
    ])
    expect(provider.createGlobalInvoice).toHaveBeenCalledTimes(3)
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  it('🔴 dos a la vez con la opción DISTINTA en cada una: el periodo sale de un solo modo y ninguna venta se repite', async () => {
    for (let vuelta = 0; vuelta < 6; vuelta++) {
      await limpiar()
      const v = await lasCuatro()
      await Promise.allSettled([
        issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, { loadEmisor: leerCon(true) }),
        issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, { loadEmisor: leerCon(false) }),
      ])
      await emitir()
      const formas = (await facturas()).map(f => f.forma)
      expect([[null], [EFECTIVO, CREDITO, DEBITO]]).toContainEqual(formas)
      await enUnaSola(Object.values(v).map(o => o.id))
    }
  })

  const leerCon = (globalPorFormaDePago: boolean) => async (id: string) => {
    const e = await prisma.fiscalEmisor.findUniqueOrThrow({ where: { id }, include: { venue: { select: { timezone: true } } } })
    return { ...e, zona: e.venue.timezone, globalPorFormaDePago }
  }

  it('🔴 alguien timbró el periodo en UNA mientras otra persona contaba las formas: no nacen renglones por forma', async () => {
    await lasCuatro()
    await expect(
      issueGlobalForEmisor(
        { emisorId, now: NOW, sandbox: true },
        {
          loadEmisor: leerCon(true),
          formasPorFacturar: async (...p) => {
            const formas = await formasPorFacturar(...p)
            await issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, { loadEmisor: leerCon(false) })
            return formas
          },
        },
      ),
    ).rejects.toThrow(/procesando/)
    expect((await facturas()).map(f => [f.idempotencyKey, f.status])).toEqual([[mayo, 'STAMPED']])
  })

  it('🔴 la principal está naciendo (todavía sin guardar) y otra persona apunta las formas: espera su turno y no nacen', async () => {
    await lasCuatro()
    let naciendo!: () => void
    const yaNace = new Promise<void>(listo => (naciendo = listo))
    const enUna = issueGlobalForEmisor(
      { emisorId, now: NOW, sandbox: true },
      {
        loadEmisor: leerCon(false),
        reserveCfdi: async (data: any, tx: any) => {
          naciendo()
          await esperarAQueAlguienEspereA(await pidDe(tx)) // con un reloj, a veces la otra persona llegaba cuando ésta ya había terminado
          return tx.cfdi.create({ data })
        },
      },
    )
    await yaNace
    await expect(issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, { loadEmisor: leerCon(true) })).rejects.toThrow(/procesando/)
    expect((await enUna).status).toBe('STAMPED')
    expect((await facturas()).map(f => [f.idempotencyKey, f.status])).toEqual([[mayo, 'STAMPED']])
  })

  describe('cada factura lee y bloquea sólo SUS ventas, no todo el mes otra vez (recorrido con 3,131 ventas: 77 s)', () => {
    const espiar = (antes: () => Promise<unknown> = async () => undefined) => {
      const vistas: Record<string, string[]> = {}
      const emitirPeriodo = async (p: any, o: any = {}) => {
        const id = (await prisma.fiscalEmisor.findUniqueOrThrow({ where: { id: emisorId } })) as any
        vistas[formaDeLaLlave(p.key) as string] = [...(await (o.loadGlobalCandidates ?? loadGlobalCandidates)(id, p.period, true))].sort()
        await antes()
        return issueGlobalForPeriod(p, o)
      }
      return { vistas, emitirPeriodo }
    }
    it.each([
      ['«Emitir»', (o: any) => issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, o)],
      ['el trabajo de las 4:00', (o: any) => emitirGlobalesPendientes({ emisorId, now: NOW, sandbox: true }, o)],
    ])(
      '🔴 %s: el reparto del primer recorrido es el que usa cada una, y lo que quedó fuera se guarda igual en todas',
      async (_n, correr) => {
        const v = await lasCuatro()
        await venta([['OTHER', 90]]) // sin forma del SAT: queda fuera
        const { vistas, emitirPeriodo } = espiar()
        await correr({ emitirPeriodo })
        expect(vistas).toEqual({
          [EFECTIVO]: [v.efectivo.id],
          [CREDITO]: [v.credito.id],
          [DEBITO]: [v.debito.id, v.partida.id].sort(),
        })
        const f = await facturas()
        expect(f.map(x => [x.forma, x.status])).toEqual([
          [EFECTIVO, 'STAMPED'],
          [CREDITO, 'STAMPED'],
          [DEBITO, 'STAMPED'],
        ])
        for (const x of f) expect((x.entrada as any).excluidas).toEqual({ FORMA_DE_PAGO_SIN_DEFINIR: 1 })
        await enUnaSola(Object.values(v).map(o => o.id))
      },
    )

    it('🔴 una venta que cambia de forma de pago en ese instante no va en la equivocada ni se pierde: el panel la dice', async () => {
      const v = await lasCuatro()
      let ya = false
      const { emitirPeriodo } = espiar(async () => {
        if (ya) return
        ya = true
        await prisma.payment.updateMany({ where: { orderId: v.debito.id }, data: { method: 'CASH' } })
      })
      await issueGlobalForEmisor({ emisorId, now: NOW, sandbox: true }, { emitirPeriodo })
      expect((await facturas()).flatMap(f => f.ventas)).not.toContain(v.debito.id)
      const { periodos } = await periodosDeLaGlobal({ venueId, emisorId, now: NOW })
      const mes = periodos.find(p => p.meses === '05')!
      expect(mes.porForma!.find(f => f.forma === EFECTIVO)!.corregidasPendientes).toEqual({ n: 1, completo: true })
    })
  })

  it('🔴 el servidor se cae después de apuntar las formas y antes de timbrar: no hay ventas apartadas, se ve cuáles faltan y el trabajo las termina', async () => {
    const v = await lasCuatro()
    await issueGlobalForEmisor(
      { emisorId, now: NOW, sandbox: true },
      { emitirPeriodo: () => Promise.reject(new Error('se cayó el servidor')) },
    )
    const apuntadas = await facturas()
    expect(apuntadas.map(f => [f.forma, f.formaPago, f.status, f.totalCents, f.lastError, f.ventas.length])).toEqual(
      [EFECTIVO, CREDITO, DEBITO].map(f => [f, f, 'VALIDATION_FAILED', 0, MOTIVO_FORMA_EN_ESPERA, 0]),
    )
    expect(await globalVivaDeLaOrden(prisma, v.credito.id)).toBeNull() // la clienta todavía puede pedir su factura
    await trabajo()
    expect((await facturas()).map(f => f.status)).toEqual(['STAMPED', 'STAMPED', 'STAMPED'])
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  const avisos = async () =>
    (
      await prisma.activityLog.findMany({
        where: { venueId, action: { startsWith: 'CFDI_GLOBAL_PERIODO_' } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 20,
      })
    ).map(a => [a.action.replace('CFDI_GLOBAL_PERIODO_', ''), (a.data as any)?.forma ?? null, (a.data as any)?.motivo ?? null])

  it('🔴 4:00 a. m.: salen las tres; la que el SAT rechaza deja SU aviso, no frena a las demás y la noche siguiente sale sola', async () => {
    const v = await lasCuatro()
    falla([DEBITO], rechazo)
    const noche = await trabajo()
    expect(noche.filter(r => r.period?.meses === '05').map(r => [formaDeLaLlave(r.cfdi?.idempotencyKey), r.status])).toEqual([
      [EFECTIVO, 'STAMPED'],
      [CREDITO, 'STAMPED'],
      [DEBITO, 'STAMP_FAILED'],
    ])
    expect(await avisos()).toEqual([['DETENIDO', DEBITO, expect.stringContaining('El SAT no aceptó')]])
    provider.createGlobalInvoice.mockClear()
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    await trabajo(new Date('2026-06-04T10:00:00Z'))
    expect(provider.createGlobalInvoice.mock.calls.map(([p]) => p.payment_form)).toEqual([DEBITO])
    expect((await avisos())[1]).toEqual(['REANUDADO', DEBITO, null])
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  it('🔴 4:00 a. m.: si no se pueden sacar las formas, no nace ningún renglón, queda el aviso del periodo y la noche siguiente salen todas', async () => {
    const v = await lasCuatro()
    const r = await emitirGlobalesPendientes(
      { emisorId, now: NOW, sandbox: true },
      { formasPorFacturar: () => Promise.reject(new Error('se cayó la base')) },
    )
    expect(r.resultados.find(x => x.period?.meses === '05')?.status).toBe('ERROR')
    expect(await facturas()).toEqual([])
    expect((await avisos()).filter(a => a[0] === 'DETENIDO' && a[1] === null).length).toBeGreaterThan(0)
    await trabajo(new Date('2026-06-04T10:00:00Z'))
    expect((await facturas()).map(f => f.status)).toEqual(['STAMPED', 'STAMPED', 'STAMPED'])
    await enUnaSola(Object.values(v).map(o => o.id))
  })

  it('🔴 la complementaria de débito sólo toma lo que llegó tarde con débito', async () => {
    await lasCuatro()
    await emitir()
    const tarde = await venta([['DEBIT_CARD', 50]])
    const deCredito = await venta([['CREDIT_CARD', 70]])
    const debito = (await facturas()).find(f => f.forma === DEBITO)!
    const r = await complementaria(debito.id)
    expect(r).toMatchObject({ status: 'STAMPED', complementariaDe: debito.id })
    expect(r.porForma).toBeUndefined()
    const c2 = (await facturas()).find(f => f.idempotencyKey === `${debito.idempotencyKey}-c2`)!
    expect(c2).toMatchObject({ formaPago: DEBITO, totalCents: 5000, ventas: [tarde.id] })
    expect(await prisma.cfdiGlobalOrden.count({ where: { orderId: deCredito.id } })).toBe(0)
  })

  it('🔴 r1 del plan: una venta tardía cuya forma no tenía factura tiene salida meses después, desde cualquier factura del periodo; el trabajo no la inventa', async () => {
    await lasCuatro()
    await emitir()
    const vales = await venta([['OTHER', 80, VALES]])
    const octubre = new Date('2026-10-05T15:00:00Z')
    expect((await trabajo(new Date('2026-06-04T10:00:00Z'))).filter(r => r.status === 'STAMPED')).toEqual([])
    expect((await facturas()).map(f => f.forma)).not.toContain(VALES)
    const credito = (await facturas()).find(f => f.forma === CREDITO)!
    const r = await complementaria(credito.id, octubre)
    expect(r).toMatchObject({ status: 'STAMPED', complementariaDe: credito.id })
    expect(r.porForma?.map(f => [f.forma, f.status])).toEqual([[VALES, 'STAMPED']])
    const f = await facturas()
    expect(f.find(x => x.forma === VALES)).toMatchObject({
      idempotencyKey: llaveDeLaForma(mayo, VALES),
      formaPago: VALES,
      totalCents: 8000,
      ventas: [vales.id],
    })
    expect(f).toHaveLength(4)
    expect((await complementaria(credito.id, octubre)).status).toBe('NOTHING_TO_INVOICE')
  })

  it('🔴 r2 del plan: si esa forma falla al primer intento, el mismo botón la retoma aunque el trabajo ya no la intente', async () => {
    await lasCuatro()
    await emitir()
    const vales = await venta([['OTHER', 80, VALES]])
    const octubre = new Date('2026-10-05T15:00:00Z')
    const credito = (await facturas()).find(f => f.forma === CREDITO)!
    await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalDesde: new Date('2026-10-01T00:00:00Z') } })
    try {
      falla([VALES], rechazo)
      const primero = await complementaria(credito.id, octubre)
      expect(primero).toMatchObject({ status: 'STAMP_FAILED', complementariaDe: credito.id })
      provider.createGlobalInvoice.mockImplementation(async () => valida())
      expect((await trabajo(octubre)).filter(r => r.status === 'STAMPED')).toEqual([])
      const otra = await complementaria(credito.id, octubre)
      expect(otra.porForma?.map(f => [f.forma, f.status])).toEqual([[VALES, 'STAMPED']])
      expect((await facturas()).find(x => x.forma === VALES)).toMatchObject({ status: 'STAMPED', ventas: [vales.id] })
    } finally {
      await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalDesde: null } })
    }
  })

  it('🔴 r2 del plan: la complementaria en duda no calla a la forma sin factura, ni al revés', async () => {
    await lasCuatro()
    await emitir()
    await venta([['CREDIT_CARD', 70]])
    await venta([['OTHER', 80, VALES]])
    const credito = (await facturas()).find(f => f.forma === CREDITO)!
    falla([CREDITO], () => new Error('ETIMEDOUT'))
    const r = await complementaria(credito.id)
    expect(r).toMatchObject({ status: 'STAMP_FAILED', candidateCount: 2 })
    expect(r.porForma?.map(f => [f.forma, f.status])).toEqual([
      [CREDITO, 'STAMP_FAILED'],
      [VALES, 'STAMPED'],
    ])
    // Sigue en duda: el segundo toque no puede con la de crédito, y lo dice como siempre.
    await expect(complementaria(credito.id)).rejects.toThrow(/procesando/)
  })

  it('🔴 «Emitir» de un periodo reciente también hace la forma que faltaba, sin tocar las que ya salieron', async () => {
    await lasCuatro()
    await emitir()
    provider.createGlobalInvoice.mockClear()
    await venta([['OTHER', 80, VALES]])
    const r = await emitir()
    expect(r.status).toBe('STAMPED')
    expect(r.yaTimbrada).toBeUndefined()
    expect(r.porForma?.filter(f => !f.yaTimbrada).map(f => f.forma)).toEqual([VALES])
    expect(provider.createGlobalInvoice).toHaveBeenCalledTimes(1)
  })

  it('🔴 r1 del plan: una forma que se quedó sin ventas no deja un renglón estorbando', async () => {
    await venta([['CREDIT_CARD', 100]])
    const debito = await venta([['DEBIT_CARD', 200]])
    falla([DEBITO], rechazo)
    await emitir()
    await prisma.payment.updateMany({ where: { orderId: debito.id }, data: { status: 'REFUNDED' as any } })
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    expect((await emitir()).status).toBe('STAMPED')
    expect((await facturas()).map(f => [f.forma, f.status])).toEqual([[CREDITO, 'STAMPED']])
    expect(await prisma.activityLog.count({ where: { venueId, action: 'CFDI_GLOBAL_INTENTO_RECHAZADO' } })).toBe(1) // su rastro queda
  })

  it('🔴 r1 del código: si esa forma vuelve a tener ventas, su envío lleva identidad nueva: la rechazada no se manda dos veces', async () => {
    await venta([['CREDIT_CARD', 100]])
    const debito = await venta([['DEBIT_CARD', 200]])
    falla([DEBITO], rechazo)
    await emitir()
    await emitir() // rechazada dos veces: #1 y #2
    await prisma.payment.updateMany({ where: { orderId: debito.id }, data: { status: 'REFUNDED' as any } })
    await emitir()
    expect((await facturas()).map(f => f.forma)).toEqual([CREDITO])
    await venta([['DEBIT_CARD', 70]])
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    expect((await emitir()).status).toBe('STAMPED')
    const enviadas = provider.createGlobalInvoice.mock.calls.map(([p]) => p.externalId).filter(id => id.includes(`-f${DEBITO}#`))
    expect(enviadas.map(id => id.split('#')[1])).toEqual(['1', '2', '3'])
  })

  it('🔴 un cobro con una clave que el SAT no tiene detiene el periodo, como en la global única: ni renglones ni facturas', async () => {
    await venta([['CREDIT_CARD', 100]])
    await venta([['OTHER', 50, '4']])
    await expect(emitir()).rejects.toThrow(/soporte/)
    expect(await facturas()).toEqual([])
  })

  it('sin ventas no sale nada, y se dice lo que quedó fuera', async () => {
    expect(await emitir()).toMatchObject({ status: 'NOTHING_TO_INVOICE', excluidas: {} })
    expect(await facturas()).toEqual([])
  })

  // ── Lo que ve el panel (Tarea 5) ──
  const panel = async (now = NOW) => {
    const r = await periodosDeLaGlobal({ venueId, emisorId, now })
    return { ...r, mayo: r.periodos.find(p => p.meses === '05')! }
  }
  const linea = (p: PeriodoDeLaGlobal, forma: string) => p.porForma!.find(f => f.forma === forma)!

  it('🔴 panel: cada forma con su estado, su importe y su motivo; el periodo no dice «Timbrada» mientras falte una', async () => {
    await lasCuatro()
    expect((await panel()).mayo).toMatchObject({ modo: 'POR_FORMA', estado: 'SIN_GLOBAL', cfdiId: null })
    expect((await panel()).mayo).not.toHaveProperty('porForma')
    falla([DEBITO], rechazo)
    await emitir()
    const a = (await panel()).mayo
    expect(a).toMatchObject({
      modo: 'POR_FORMA',
      estado: 'SIN_TIMBRAR',
      cfdiId: null,
      folio: null,
      corregidasPendientes: null,
      complementarias: [],
    })
    expect(a.porForma!.map(f => [f.forma, f.estado, f.totalCents, f.corregidasPendientes])).toEqual([
      [EFECTIVO, 'TIMBRADA', 30000, { n: 0, completo: true }],
      [CREDITO, 'TIMBRADA', 10000, { n: 0, completo: true }],
      [DEBITO, 'SIN_TIMBRAR', 30000, null],
    ])
    expect(linea(a, DEBITO).motivo).toContain('El SAT no aceptó')
    expect(a.motivo).toBe(linea(a, DEBITO).motivo)
    expect(linea(a, CREDITO)).toMatchObject({ motivo: null, cfdiId: expect.any(String), folio: expect.any(String) })
    expect(a).not.toHaveProperty('formasNuevas')
    provider.createGlobalInvoice.mockImplementation(async () => valida())
    await emitir()
    expect((await panel()).mayo).toMatchObject({ estado: 'TIMBRADA', motivo: null })
  })

  it('🔴 panel: lo que llegó tarde sale en SU forma; el de una forma sin factura se dice aparte y el periodo deja de decir «Timbrada»', async () => {
    await lasCuatro()
    await emitir()
    await venta([['DEBIT_CARD', 50]])
    await venta([['OTHER', 80, VALES]])
    const p = (await panel()).mayo
    expect(p.porForma!.map(f => [f.forma, f.estado, f.corregidasPendientes])).toEqual([
      [EFECTIVO, 'TIMBRADA', { n: 0, completo: true }],
      [CREDITO, 'TIMBRADA', { n: 0, completo: true }],
      [DEBITO, 'TIMBRADA', { n: 1, completo: true }],
    ])
    expect(p.formasNuevas).toEqual({ n: 1, completo: true, formas: [VALES] })
    expect(p.estado).toBe('SIN_TIMBRAR')
    await complementaria(linea(p, DEBITO).cfdiId!)
    const q = (await panel()).mayo
    expect(linea(q, DEBITO).complementarias.map(c => c.estado)).toEqual(['TIMBRADA'])
    expect(linea(q, VALES)).toMatchObject({ estado: 'TIMBRADA', totalCents: 8000 })
    expect(q).toMatchObject({ estado: 'TIMBRADA' })
  })

  it('🔴 panel: el aviso de una forma no es el motivo de otra, y uno del periodo entero de antes de tener renglones ya no manda', async () => {
    await lasCuatro()
    await emitirGlobalesPendientes(
      { emisorId, now: NOW, sandbox: true },
      { formasPorFacturar: () => Promise.reject(new Error('se cayó la base')) },
    )
    expect((await panel()).mayo.motivo).toBe(MOTIVO_ERROR_DEL_PERIODO)
    falla([DEBITO, CREDITO], rechazo)
    await trabajo(new Date('2026-06-04T10:00:00Z'))
    await prisma.cfdi.updateMany({
      where: { venueId, idempotencyKey: llaveDeLaForma(mayo, CREDITO) },
      data: { lastError: 'Lo de crédito' },
    })
    await prisma.activityLog.deleteMany({ where: { venueId, data: { path: ['forma'], equals: CREDITO } } })
    const p = (await panel(new Date('2026-06-04T17:00:00Z'))).mayo
    expect(linea(p, CREDITO).motivo).toBe('Lo de crédito')
    expect(linea(p, DEBITO).motivo).toContain('El SAT no aceptó')
  })

  it('🔴 «Ver cuáles»: desde la de crédito, lo que saldría al emitir su complementaria (lo suyo y lo de formas sin factura); desde el periodo, todo', async () => {
    await lasCuatro()
    await emitir()
    const credito = await venta([['CREDIT_CARD', 70]])
    const debito = await venta([['DEBIT_CARD', 50]])
    const vales = await venta([['OTHER', 80, VALES]])
    const f = await facturas()
    const lista = async (p: { principalId?: string; desde?: string }) => {
      const r = await listarExcluidasDeLaGlobal({ venueId, emisorId, now: NOW, ...p })
      expect(r.excluidas.every(x => x.motivo === 'CORREGIDA_DESPUES')).toBe(true)
      expect(r.corregidasPendientes).toEqual({ n: r.excluidas.length, completo: true })
      return { ...r, ids: r.excluidas.map(x => x.orderId).sort() }
    }
    const deCredito = await lista({ principalId: f.find(x => x.forma === CREDITO)!.id })
    expect(deCredito.ids).toEqual([credito.id, vales.id].sort())
    expect(deCredito.estadoDelPeriodo).toBe('TIMBRADA')
    const delPeriodo = await lista({ desde: closedPeriodFor('MENSUAL', NOW).periodStart.toISOString() })
    expect(delPeriodo.ids).toEqual([credito.id, debito.id, vales.id].sort())
  })

  it('🔴 vista previa de la complementaria: las suyas aparte de las formas que además saldrían', async () => {
    await lasCuatro()
    await emitir()
    await venta([['CREDIT_CARD', 70]])
    await venta([['OTHER', 116, VALES]])
    await venta([['DEBIT_CARD', 50]])
    const credito = (await facturas()).find(f => f.forma === CREDITO)!
    const v = await vistaPreviaComplementaria({ venueId, emisorId, principalId: credito.id, now: NOW })
    expect(v).toMatchObject({
      forma: CREDITO,
      corregidasPendientes: { n: 1, completo: true },
      formasSinFactura: [{ forma: VALES, estado: 'SIN_GLOBAL', cfdiId: null, ventas: 1, totalCents: 11600, taxCents: 1600, intento: null }],
    })
    // Una sola factura: nada nuevo en la respuesta.
    await limpiar()
    await opcion(false)
    await lasCuatro()
    await emitir()
    const [unica] = await facturas()
    const u = await vistaPreviaComplementaria({ venueId, emisorId, principalId: unica.id, now: NOW })
    expect(u).not.toHaveProperty('forma')
    expect(u).not.toHaveProperty('formasSinFactura')
  })

  it('🔴 vista previa de un periodo: qué facturas saldrían con cuánto, y cuáles ya están', async () => {
    await lasCuatro()
    const desde = closedPeriodFor('MENSUAL', NOW).periodStart.toISOString()
    const ver = async () => (await vistaPreviaPrincipal({ venueId, emisorId, desde, now: NOW, revisar: 1 })).porForma!
    expect((await ver()).map(f => [f.forma, f.estado, f.ventas, f.totalCents])).toEqual([
      [EFECTIVO, 'SIN_GLOBAL', 1, 30000],
      [CREDITO, 'SIN_GLOBAL', 1, 10000],
      [DEBITO, 'SIN_GLOBAL', 2, 30000],
    ])
    falla([DEBITO], () => new Error('ETIMEDOUT'))
    await emitir()
    expect((await ver()).map(f => [f.forma, f.estado, f.ventas, f.totalCents, f.intento])).toEqual([
      [EFECTIVO, 'TIMBRADA', 0, 0, null],
      [CREDITO, 'TIMBRADA', 0, 0, null],
      [DEBITO, 'SIN_TIMBRAR', 2, 30000, 'ENVIADA'],
    ])
    expect((await vistaPreviaPrincipal({ venueId, emisorId, desde, now: NOW })).estado).toBe('SIN_TIMBRAR')
  })

  it('panel: si el RFC cambia de periodicidad con una forma pendiente, se sigue viendo y dice de qué forma es', async () => {
    await lasCuatro()
    falla([DEBITO], () => new Error('ETIMEDOUT'))
    await emitir()
    await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalPeriodicity: 'SEMANAL' } })
    try {
      const { otrasPeriodicidades } = await panel()
      expect(otrasPeriodicidades.globales.map(g => [g.periodicidad, g.forma, g.estado])).toEqual([['MENSUAL', DEBITO, 'APARTADA']])
    } finally {
      await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalPeriodicity: 'MENSUAL' } })
    }
  })

  it('control — con la opción apagada: la misma llave, un solo documento con la forma que más suma, y nada nuevo en la respuesta', async () => {
    await opcion(false)
    await lasCuatro()
    const r = await emitir()
    expect(r).toMatchObject({ status: 'STAMPED', candidateCount: 4 })
    expect(r).not.toHaveProperty('porForma')
    expect((await facturas()).map(f => [f.idempotencyKey, f.formaPago, f.totalCents, f.ventas.length])).toEqual([
      [mayo, EFECTIVO, 70000, 4],
    ])
  })
})
