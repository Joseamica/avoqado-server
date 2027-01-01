/**
 * hz:39ee10e9:D9 · `emit_global_invoice`: qué se timbra ante el SAT, de quién, de qué días y por cuánto, dicho antes del «sí».
 * El timbrador (PAC) es SIEMPRE un doble de prueba.
 */
jest.mock('@/services/fiscal/fiscalProvider.factory', () => ({ resolveFiscalProvider: jest.fn() }))
jest.mock('@/services/storage.service', () => ({
  ...jest.requireActual('@/services/storage.service'),
  uploadFileToStorage: jest.fn(async () => 'https://test/file'),
}))
import { randomUUID } from 'crypto'
import { registerCfdiTools } from '@/mcp/tools/cfdi'
import { resolveFiscalProvider } from '@/services/fiscal/fiscalProvider.factory'
import { closedPeriodFor } from '@/services/fiscal/globalPeriod'
import { ProviderHttpError } from '@/services/fiscal/providers/facturapi.provider'
import prisma from '@/utils/prismaClient'
import { comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { xmlDeLaFila } from '../../../__helpers__/xml-del-pac'
import type { Cambio, Fila } from '../../../__helpers__/loQueCambio'
import { laFila, mundoDelAsistente, porDentro } from './_mundo'

const mundo = mundoDelAsistente('factura-global', registerCfdiTools)
const ZONA = 'America/Mexico_City'
const RFC = 'AAA010101AAA'
const mes = closedPeriodFor('MENSUAL', new Date(), ZONA)
const desde = mes.periodStart.toISOString()
const periodo = { desde, hasta: mes.periodEnd.toISOString(), meses: mes.meses, anio: mes.anio }
const MESES = 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre'.split(' ')
const nombreDelMes = `de ${MESES[Number(mes.meses) - 1]} de ${mes.anio}`
const LOS_DIAS = `del 1 ${nombreDelMes} al ${new Date(Date.UTC(mes.anio, Number(mes.meses), 0)).getUTCDate()} ${nombreDelMes}`
const DE_QUIEN = `de tu RFC ${RFC} (Prueba)`
const IRREVERSIBLE = 'Ya timbrada no se puede deshacer: sólo se cancela ante el SAT.'

const pac = {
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
let folio = 0
const delPac = () => ({
  providerInvoiceId: randomUUID(),
  uuid: randomUUID(),
  serie: 'G',
  folio: String(++folio),
  totalCents: 0,
  stampedAt: new Date(),
  status: 'valid' as const,
})
let emisorId: string
let merchantAccountId: string
let productId: string

beforeAll(async () => {
  const { venueId } = mundo.m
  const providerId = (
    await prisma.paymentProvider.create({
      data: { code: mundo.m.key, name: mundo.m.key, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
  ).id
  merchantAccountId = (
    await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: mundo.m.key, credentialsEncrypted: {} } })
  ).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Prueba', slug: mundo.m.key } })).id
  productId = (await prisma.product.create({ data: { venueId, categoryId, name: 'Corte', sku: 'CORTE', price: 174 } })).id
})
beforeEach(async () => {
  folio = 0
  emisorId = (
    await prisma.fiscalEmisor.create({
      data: {
        venueId: mundo.m.venueId,
        rfc: RFC,
        legalName: 'Prueba',
        regimenFiscal: '601',
        lugarExpedicion: '01000',
        csdStatus: 'ACTIVE',
        globalPeriodicity: 'MENSUAL',
        invoiceCashSales: true,
      },
    })
  ).id
  await prisma.merchantFiscalConfig.create({
    data: {
      venueId: mundo.m.venueId,
      merchantAccountId,
      fiscalEmisorId: emisorId,
      facturacionEnabled: true,
      autofacturaEnabled: true,
      includeInGlobal: true,
    },
  })
  for (const f of Object.values(pac)) if (typeof f === 'function') f.mockReset()
  jest.mocked(resolveFiscalProvider).mockReturnValue(pac as any)
  pac.createGlobalInvoice.mockImplementation(async () => delPac())
  pac.findByExternalId.mockResolvedValue(null)
  pac.downloadXml.mockImplementation(async (id: string) => xmlDeLaFila(prisma, id))
  pac.downloadPdf.mockResolvedValue(Buffer.from('%PDF'))
})
afterEach(async () => {
  const venueId = mundo.m.venueId
  await prisma.orderItemSelloIva.deleteMany({ where: { cfdi: { venueId } } })
  await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdi: { venueId } } })
  await prisma.cfdi.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.merchantFiscalConfig.deleteMany({ where: { fiscalEmisorId: emisorId } })
  await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  await prisma.merchantAccount.deleteMany({ where: { externalMerchantId: mundo.m.key } })
  await prisma.paymentProvider.deleteMany({ where: { code: mundo.m.key } })
})

/** Una venta de $174 ($150 + $24 de IVA) cobrada a media noche del periodo, o a la hora que se diga. */
const venta = (createdAt = new Date(mes.periodStart.getTime() + 12 * 3600_000), pesos = 174) =>
  prisma.order.create({
    data: {
      venueId: mundo.m.venueId,
      orderNumber: `F-${randomUUID().slice(0, 8)}`,
      subtotal: pesos,
      taxAmount: 0,
      total: pesos,
      paymentStatus: 'PAID',
      contratoDePrecio: 'IVA_INCLUIDO',
      items: { create: { productId, productName: 'Corte', quantity: 1, unitPrice: pesos, taxAmount: 0, total: pesos } },
      payments: {
        create: {
          venueId: mundo.m.venueId,
          merchantAccountId,
          amount: pesos,
          feePercentage: 0,
          feeAmount: 0,
          netAmount: pesos,
          method: 'CASH',
          status: 'COMPLETED',
          createdAt,
        },
      },
    },
    include: { items: true },
  })
const principal = () => ({ venueId: mundo.m.venueId, tipo: 'PRINCIPAL', desde })
const correr = (args: Record<string, unknown>) => mundo.c.call('emit_global_invoice', args)
const si = (v: Record<string, any>) => correr({ ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
const complementaria = async () => ({
  venueId: mundo.m.venueId,
  tipo: 'COMPLEMENTARIA',
  principalCfdiId: (await prisma.cfdi.findFirstOrThrow({ where: { fiscalEmisorId: emisorId, folio: '1' } })).id,
})

const interno = {
  ...porDentro(
    'Cfdi',
    ['usoCfdi', 'receptorRfc', 'receptorNombre', 'receptorRegimen', 'receptorCp', 'formaPago', 'metodoPago'],
    'los que el SAT pide en toda factura global, al público en general',
  ),
  ...porDentro(
    'Cfdi',
    ['uuid', 'serie', 'pdfUrl', 'xmlUrl', 'stampedAt', 'enviadoAt', 'taxBreakdown', 'xmlConceptos'],
    'el sello, sus archivos y su desglose',
  ),
  ...porDentro('Cfdi', ['flow', 'globalPeriod', 'idempotencyKey', 'entrada', 'entradaHuella'], 'cómo se reconoce la factura de esos días'),
  'CfdiGlobalOrden.huella': 'para saber si alguien toca esa venta',
  OrderItemSelloIva: 'el IVA de cada renglón, ya contado en el total',
  'OrderItem.ivaTratamiento': 'con qué IVA se facturó ese renglón, ya contado en el total',
}
/** Lo que gana la que ya estaba guardada al quedar timbrada. */
const alTimbrar = Object.fromEntries(
  ['serie', 'pdfUrl', 'xmlUrl', 'stampedAt', 'taxBreakdown', 'xmlConceptos', 'lastError'].map(c => [
    `Cfdi.${c}`,
    'el sello, sus archivos y su desglose',
  ]),
)
const montos = (total: number, iva: number) => ({ totalCents: total * 100, taxCents: iva * 100, subtotalCents: (total - iva) * 100 })
/** La factura nueva, timbrada con el id que le dio el PAC. */
const factura = (total: number, iva: number, num = '1', extra: Record<string, unknown> = {}): Efecto => ({
  tabla: 'Cfdi',
  es: { fiscalEmisorId: emisorId, folio: num, isGlobal: true },
  a: { status: 'STAMPED', facturapiId: expect.any(String), ...montos(total, iva), ...extra },
})
/** La que ya estaba guardada sin timbrar: lo que era y lo que queda. */
const terminada = (es: Record<string, unknown>, de: Record<string, unknown> = {}, a: Record<string, unknown> = {}): Efecto => ({
  tabla: 'Cfdi',
  es: { fiscalEmisorId: emisorId, isGlobal: true, ...es },
  de: { status: 'STAMP_FAILED', ...de },
  a: { status: 'STAMPED', folio: '1', facturapiId: expect.any(String), ...a },
})
/** Las ventas que ampara, una por una. */
const ampara = (...ventas: Array<{ id: string }>): Efecto[] => ventas.map(v => ({ tabla: 'CfdiGlobalOrden', es: {}, a: { orderId: v.id } }))
const conocidos = (...ventas: Array<{ id: string; items: Array<{ id: string }> }>) => [
  1, // el primer intento
  mundo.m.venueId,
  emisorId,
  ...ventas.flatMap(v => [v.id, ...v.items.map(i => i.id)]),
]
const mandado = (veces: number) => ({ leer: () => pac.createGlobalInvoice.mock.calls.length, es: veces })
const datos = (pedir: Record<string, unknown>, estado: string, n: number, totalMxn: number, ivaMxn: number) => ({
  tipo: pedir.tipo,
  periodo,
  estado,
  ventas: { n, completo: true },
  totalMxn,
  ivaMxn,
  confirmationArgs: { ...pedir, confirm: true },
})

/** El folio fiscal nace al timbrarse: se contesta el que quedó guardado. */
const timbrada =
  (folio: string, ventas: string, totalMxn: number, ivaMxn: number, mas: Fila = {}) =>
  (guardado: Cambio[]) => ({
    ...{
      ok: true,
      status: 'STAMPED',
      folio,
      uuid: laFila(guardado, 'Cfdi').uuid,
      ventas: parseInt(ventas),
      totalMxn,
      ivaMxn,
      excluidas: {},
    },
    message: `Se timbró la factura global ${folio} con ${ventas} por $${totalMxn}.00, con $${ivaMxn}.00 de IVA.`,
    ...mas,
  })

ensena('emit_global_invoice', 'la de un mes cerrado', ['venueId', 'emisorId', 'tipo=PRINCIPAL', 'desde'], async () => {
  const [una, otra] = [await venta(), await venta()]
  await venta(mes.periodEnd) // la del mes que sigue no entra
  const pedir = { ...principal(), emisorId }
  return {
    c: mundo.c,
    interno,
    conocidos: conocidos(una, otra),
    pedir,
    mandado: mandado(1),
    mensaje: [
      { dice: `Se timbra ante el SAT la factura global ${LOS_DIAS} ${DE_QUIEN}.`, guarda: factura(348, 48) },
      {
        dice: 'Hoy son 2 ventas por $348.00, con $48.00 de IVA. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.',
        guarda: [factura(348, 48), ...ampara(una, otra)],
      },
      { dice: IRREVERSIBLE, regla: 'se cancela con otra herramienta, ante el SAT' },
    ],
    datos: datos(pedir, 'SIN_GLOBAL', 2, 348, 48),
    contesta: timbrada('G1', '2 ventas', 348, 48),
  }
})

ensena('emit_global_invoice', 'la complementaria', ['venueId', 'tipo=COMPLEMENTARIA', 'principalCfdiId'], async () => {
  await venta()
  await si(await correr(principal()))
  const tarde = await venta() // se cobró ese mes y no alcanzó a entrar
  const pedir = await complementaria()
  return {
    c: mundo.c,
    interno,
    conocidos: conocidos(tarde),
    pedir,
    mandado: mandado(2),
    mensaje: [
      {
        dice: `Se timbra ante el SAT la factura global complementaria de la G1 (ventas ${LOS_DIAS}) ${DE_QUIEN}.`,
        guarda: factura(174, 24, '2', { entrada: expect.objectContaining({ complementariaDe: pedir.principalCfdiId }) }),
      },
      {
        dice: 'Hoy es 1 venta por $174.00, con $24.00 de IVA. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.',
        guarda: [factura(174, 24, '2'), ...ampara(tarde)],
      },
      { dice: IRREVERSIBLE, regla: 'se cancela con otra herramienta, ante el SAT' },
    ],
    datos: datos(pedir, 'TIMBRADA', 1, 174, 24),
    contesta: timbrada('G2', '1 venta', 174, 24, { complementariaDe: pedir.principalCfdiId }),
  }
})

// hz:eebc2dd4:D2: el negocio eligió «Una por forma de pago».
ensena('emit_global_invoice', 'una factura por forma de pago', ['venueId', 'tipo=PRINCIPAL', 'desde'], async () => {
  await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalPorFormaDePago: true } })
  const [efectivo, transferencia] = [await venta(), await venta()]
  await prisma.payment.updateMany({ where: { orderId: transferencia.id }, data: { method: 'BANK_TRANSFER' } })
  const pedir = principal()
  return {
    c: mundo.c,
    interno,
    conocidos: [...conocidos(efectivo, transferencia), '$348.00', '$48.00', 348, 48], // la suma de las dos
    pedir,
    mandado: mandado(2),
    mensaje: [
      {
        dice: `Se timbran ante el SAT 2 facturas globales, una por forma de pago (ventas ${LOS_DIAS}), ${DE_QUIEN}: Efectivo, 1 venta por $174.00, con $24.00 de IVA; Transferencia electrónica, 1 venta por $174.00, con $24.00 de IVA.`,
        guarda: [factura(174, 24, '1', { formaPago: '01' }), factura(174, 24, '2', { formaPago: '03' })],
      },
      { dice: 'En total, 2 ventas por $348.00, con $48.00 de IVA.', regla: 'la suma de las dos facturas' },
      {
        dice: 'Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.',
        guarda: ampara(efectivo, transferencia),
      },
      { dice: IRREVERSIBLE, regla: 'se cancela con otra herramienta, ante el SAT' },
    ],
    datos: {
      ...datos(pedir, 'SIN_GLOBAL', 2, 348, 48),
      porForma: ['Efectivo', 'Transferencia electrónica'].map(formaDePago => ({ formaDePago, ventas: 1, totalMxn: 174, ivaMxn: 24 })),
    },
    contesta: (guardado: Cambio[]) => {
      const uuids = Object.fromEntries(guardado.filter(g => g.tabla === 'Cfdi').map(g => [g.fila.folio, g.fila.uuid]))
      return {
        ok: true,
        status: 'STAMPED',
        porForma: [
          { formaDePago: 'Efectivo', timbrada: true, folio: 'G1', uuid: uuids['1'], totalMxn: 174, ivaMxn: 24 },
          { formaDePago: 'Transferencia electrónica', timbrada: true, folio: 'G2', uuid: uuids['2'], totalMxn: 174, ivaMxn: 24 },
        ],
        message:
          'Se timbraron 2 facturas globales: Efectivo G1 con 1 venta por $174.00, con $24.00 de IVA; Transferencia electrónica G2 con 1 venta por $174.00, con $24.00 de IVA.',
        excluidas: {},
      }
    },
  }
})

ensena('emit_global_invoice', 'ya se había mandado y no se supo', ['venueId', 'tipo=PRINCIPAL', 'desde'], async () => {
  const una = await venta()
  pac.createGlobalInvoice.mockRejectedValueOnce(new Error('fetch failed'))
  expect(await si(await correr(principal()))).toMatchObject({ ok: false, enDuda: true })
  await venta() // llega después: esa factura ya no la lleva
  pac.findByExternalId.mockImplementation(async () => delPac())
  const pedir = principal()
  return {
    c: mundo.c,
    interno: { ...interno, ...alTimbrar },
    conocidos: conocidos(una),
    pedir,
    mandado: mandado(1), // no se manda otra
    mensaje: [
      {
        dice: `Ya se había mandado al SAT la factura global ${LOS_DIAS} ${DE_QUIEN}: 1 venta por $174.00, con $24.00 de IVA. No se supo si quedó timbrada.`,
        guarda: terminada(montos(174, 24)),
      },
      {
        dice: 'Al confirmar se pregunta: si quedó, se termina ésa; si todavía no se sabe, no se manda otra.',
        guarda: { tabla: 'Cfdi', es: { fiscalEmisorId: emisorId }, de: { uuid: null }, a: { uuid: expect.any(String) } },
      },
    ],
    datos: datos(pedir, 'SIN_TIMBRAR', 1, 174, 24),
    contesta: timbrada('G1', '1 venta', 174, 24),
  }
})

ensena('emit_global_invoice', 'el SAT rechazó el intento anterior', ['venueId', 'tipo=PRINCIPAL', 'desde'], async () => {
  const una = await venta()
  pac.createGlobalInvoice.mockRejectedValueOnce(new ProviderHttpError(400, 'invalid_request', 'CFDI40999 rechazo'))
  expect(await si(await correr(principal()))).toMatchObject({ ok: false, motivo: expect.stringContaining('CFDI40999') })
  const otra = await venta()
  const pedir = principal()
  return {
    c: mundo.c,
    interno: {
      ...interno,
      ...alTimbrar,
      'Cfdi.attempts': 'es el segundo intento',
      'Cfdi.entrada': 'la misma factura, con las ventas de hoy',
      'Cfdi.entradaHuella': 'para saber si alguien la toca',
      'Cfdi.enviadoAt': 'cuándo se mandó',
      'Cfdi.uuid': 'su folio ante el SAT',
      'OrderItemSelloIva.intento': 'del segundo intento',
      'OrderItemSelloIva.cfdiId': 'la misma factura',
      'OrderItemSelloIva.createdAt': 'cuándo',
    },
    conocidos: [...conocidos(una, otra), 2],
    pedir,
    mandado: mandado(2),
    mensaje: [
      {
        dice: `Se vuelve a intentar la factura global ${LOS_DIAS} ${DE_QUIEN}. Primero se pregunta por el intento anterior: si sí quedó timbrado, se termina ése.`,
        guarda: [
          terminada({}, { ...montos(174, 24), falloDefinitivo: true }, { ...montos(348, 48), falloDefinitivo: false }),
          { tabla: 'CfdiGlobalOrden', es: { orderId: una.id }, a: null }, // la del intento rechazado se rehace
        ],
      },
      {
        dice: 'Si no, se timbra una nueva. Hoy son 2 ventas por $348.00, con $48.00 de IVA. Al confirmar entran las que ya estén pagadas en esas fechas, sean de ese RFC y no tengan otra factura.',
        guarda: [terminada({}, montos(174, 24), montos(348, 48)), ...ampara(una, otra)],
      },
      { dice: IRREVERSIBLE, regla: 'se cancela con otra herramienta, ante el SAT' },
    ],
    datos: datos(pedir, 'SIN_TIMBRAR', 2, 348, 48),
    contesta: timbrada('G1', '2 ventas', 348, 48),
  }
})

it('una venta que llega mientras se lee sí se factura, y al terminar se dice con cuántas quedó', async () => {
  await venta()
  const v = await correr(principal())
  expect(v.message).toContain('Hoy es 1 venta por $174.00')
  await venta()
  expect(await si(v)).toMatchObject({
    ok: true,
    message: 'Se timbró la factura global G1 con 2 ventas por $348.00, con $48.00 de IVA.',
  })
})

it('las que quedan fuera se dicen al terminar', async () => {
  await venta()
  const devuelta = await venta()
  await prisma.payment.create({
    data: {
      venueId: mundo.m.venueId,
      orderId: devuelta.id,
      merchantAccountId,
      amount: -174,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: -174,
      method: 'CASH',
      type: 'REFUND',
      status: 'COMPLETED',
    },
  })
  const v = await correr(principal())
  expect(v.message).toContain('Hoy es 1 venta por $174.00')
  expect((await si(v)).message).toBe(
    'Se timbró la factura global G1 con 1 venta por $174.00, con $24.00 de IVA. Quedó fuera 1 venta; te puedo decir cuáles y por qué.',
  )
})

it('si es de un solo día, dice ese día', async () => {
  await prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { globalPeriodicity: 'DIARIO' } })
  const ayer = closedPeriodFor('DIARIO', new Date(), ZONA)
  await venta(ayer.periodStart)
  const dia = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: ZONA }).format(ayer.periodStart)
  expect((await correr({ ...principal(), desde: ayer.periodStart.toISOString() })).message).toContain(
    `la factura global del ${dia} de tu RFC`,
  )
})

it('sin ventas por facturar lo dice, sin pedir el sí', async () => {
  expect(await correr(principal())).toEqual({ ok: false, error: 'No hay ventas por facturar en este periodo.' })
})

it.each([
  ['cambió el RFC', () => prisma.fiscalEmisor.update({ where: { id: emisorId }, data: { rfc: 'BBB010101BBB' } }), principal],
  [
    'otra persona la mandó y no se supo',
    async () => {
      pac.createGlobalInvoice.mockRejectedValueOnce(new Error('fetch failed'))
      await si(await correr(principal()))
    },
    principal,
  ],
])('%s mientras se leía: no se timbra', async (_, entretanto, pedir) => {
  await venta()
  await comprobarQueSeDetiene(mundo.c, 'emit_global_invoice', { pedir: pedir(), entretanto })
})

it('otra persona ya emitió la complementaria mientras se leía: no se timbra otra', async () => {
  await venta()
  await si(await correr(principal()))
  await venta()
  const pedir = await complementaria()
  await comprobarQueSeDetiene(mundo.c, 'emit_global_invoice', { pedir, entretanto: async () => si(await correr(pedir)) })
})
