/**
 * Integración (base REAL desechable) — hz:433063d4:D18: la comisión del empleado en un folio con paquete, por la app real y con sesión.
 *
 * Cada devolución que mueve dinero (por la puerta o por artículos) le descuenta la parte de SU cobro que ESA devolución regresó, una sola
 * vez. «Retirar el paquete» y «El negocio absorbe» no mueven dinero: no la tocan. («Ya se devolvió por fuera» está en
 * `paqueteEnElFolio.porFuera`.)
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import request from 'supertest'
import { Prisma } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import app from '@/app'
import type { EstadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { createCommissionForPayment } from '@/services/dashboard/commission/commission-calculation.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import prisma from '@/utils/prismaClient'
import { sembrarTienda, type Folio, type Tienda } from './sembrarFolioConPaquete'

jest.setTimeout(180_000)

let t: Tienda
let server: Server
beforeAll(async () => {
  t = await sembrarTienda('d18-comision')
  // 10 % de lo cobrado, para quien cobró.
  await prisma.commissionConfig.create({
    data: {
      venueId: t.venueId,
      name: 'Comisión 10 %',
      createdById: t.staffId,
      recipient: 'PROCESSOR',
      defaultRate: new Prisma.Decimal(0.1),
      includeTax: true,
      categoryIds: [],
      effectiveFrom: new Date('2020-01-01T00:00:00Z'),
    },
  })
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (t) {
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: t.orgId } })
    await prisma.commissionCalculation.deleteMany({ where: { venueId: t.venueId } })
    await prisma.commissionConfig.deleteMany({ where: { venueId: t.venueId } })
    await t.limpiar()
  }
  await prisma.$disconnect()
})

const ruta = (f: Folio) => `/api/v1/dashboard/venues/${t.venueId}/orders/${f.orderId}/credit-packs`
const conSesion = (r: request.Test) => r.set('Authorization', `Bearer ${t.gerente.token}`)
/** Lo que enseña el folio al abrirse y lo que su hoja manda de vuelta. */
async function abrir(f: Folio) {
  const res = await conSesion(request(server).get(ruta(f)))
  expect([res.status, res.body.message]).toEqual([200, undefined])
  const estado = res.body as EstadoDelPaqueteEnElFolio
  const { compra } = estado.paquetes[0]
  return {
    estado,
    clases: {
      clasesVistas: compra!.clases.map(c => ({ productId: c.productId, restantes: c.restantes })),
      movimientosVistos: compra!.movimientos,
    },
  }
}
/** «Devolver paquete» o «Devolver más», por el mismo medio. */
async function devolver(f: Folio, centavos: number, cobro: number, llave = randomUUID()) {
  const { estado, clases } = await abrir(f)
  const cuerpo = {
    idempotencyKey: llave,
    paymentId: f.pagos[cobro].id,
    amountCents: centavos,
    destino: 'MISMO_MEDIO',
    ...clases,
    devolucionesDelFolioVistas: estado.devolucionesDelFolio.map(d => d.refundPaymentId),
  }
  const enviar = () => conSesion(request(server).post(`${ruta(f)}/${f.linea}/refund`)).send(cuerpo)
  const res = await enviar()
  expect([res.status, res.body.message]).toEqual([201, undefined])
  return { refundPaymentId: res.body.refundPaymentId as string, enviar }
}

/** Un folio ya comisionado: cada cobro dejó su 10 %. */
async function comisionado(o: Parameters<Tienda['folio']>[0]) {
  const f = await t.folio(o)
  for (const p of f.pagos) await createCommissionForPayment(p.id)
  return f
}
/** Lo que se le descuenta al empleado por cada devolución de la cuenta, en pesos: `[devolución, comisión]`, en orden. */
async function descontado(f: Folio) {
  const filas = await prisma.paymentEffect.findMany({
    where: { venueId: t.venueId, orderId: f.orderId, kind: 'COMMISSION' },
    orderBy: { createdAt: 'asc' },
    take: 20,
  })
  return filas.map(e => [e.paymentId, Number((e.payload as { netCommission?: unknown }).netCommission)])
}
const pagadas = async (f: Folio) =>
  (await prisma.commissionCalculation.findMany({ where: { orderId: f.orderId }, orderBy: { id: 'asc' }, take: 20 })).map(c => [
    c.paymentId,
    c.status,
    c.netCommission.toFixed(2),
  ])

it('el shake por artículos, «Devolver paquete» y «Devolver más» descuentan cada uno lo suyo, una vez', async () => {
  const f = await comisionado({
    shake: true,
    cobros: [{ pesos: 600 }, { pesos: 500, method: 'BANK_TRANSFER', fundsFlow: 'EXTERNAL_RECORDED' }],
  })
  expect((await pagadas(f)).map(c => c[2]).sort()).toEqual(['50.00', '60.00'])

  // El shake ($100 de la transferencia): $10, y nada de lo del paquete.
  const { id } = await prisma.orderItem.findFirstOrThrow({ where: { orderId: f.orderId, creditPackId: null }, select: { id: true } })
  const shake = await issueRefund({
    venueId: t.venueId,
    paymentId: f.pagos[1].id,
    items: [{ orderItemId: id, quantity: 1 }],
    reason: 'RETURNED_GOODS',
    staffId: t.staffId,
  })
  expect(await descontado(f)).toEqual([[shake.refundId, -10]])

  const paquete = await devolver(f, 60000, 0)
  const mas = await devolver(f, 40000, 1)
  const esperado = [
    [shake.refundId, -10],
    [paquete.refundPaymentId, -60],
    [mas.refundPaymentId, -40],
  ]
  expect(await descontado(f)).toEqual(esperado)
  // Los reenvíos con la misma llave contestan la misma devolución y no descuentan otra vez.
  for (const { enviar, refundPaymentId } of [paquete, mas]) expect((await enviar()).body.refundPaymentId).toBe(refundPaymentId)
  expect(await descontado(f)).toEqual(esperado)
})

it('«Retirar el paquete» y «El negocio absorbe» no mueven dinero: sólo descuenta lo que devolvió la terminal', async () => {
  for (const accion of ['retire', 'absorb'] as const) {
    const f = await comisionado({ cobros: [{ ...t.TARJETA_TPV, pesos: 1000 }] })
    await recordRefund(
      t.venueId,
      {
        venueId: t.venueId,
        originalPaymentId: f.pagos[0].id,
        originalOrderId: f.orderId,
        amount: 40000,
        reason: 'CUSTOMER_REQUEST',
        merchantAccountId: t.comercioId,
        authorizationNumber: 'ANGELPAY_SDK',
        referenceNumber: `REF-${accion}`,
        isPartialRefund: true,
        currency: 'MXN',
        processor: 'angelpay',
        idempotencyKey: randomUUID(),
      } as Parameters<typeof recordRefund>[1],
      t.staffId,
    )
    const [antes, filas] = [await descontado(f), await pagadas(f)]
    expect(antes.map(d => d[1])).toEqual([-40])
    const { estado, clases } = await abrir(f)
    const faltanteVistoCents = estado.caso!.faltanteCents
    const res = await conSesion(request(server).post(accion === 'retire' ? `${ruta(f)}/${f.linea}/retire` : `${ruta(f)}/absorb`)).send({
      idempotencyKey: randomUUID(),
      faltanteVistoCents,
      ...(accion === 'retire' ? clases : {}),
    })
    expect([res.status, res.body.resultado]).toEqual([200, accion === 'retire' ? 'RETIRADO' : 'ABSORBIDO'])
    expect([await descontado(f), await pagadas(f)]).toEqual([antes, filas])
  }
})
