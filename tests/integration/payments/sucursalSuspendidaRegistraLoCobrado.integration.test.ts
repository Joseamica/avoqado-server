/**
 * hz:77a30fe8:D2 contra Postgres real: con la sucursal SUSPENDIDA la terminal ya no empieza cobros, pero el dinero que YA se movió se
 * registra siempre: una tarjeta aprobada, un efectivo cobrado sin internet que sube tarde y un reembolso que la terminal ya hizo. Es la
 * razón de que el freno viva en la admisión de POS → TPV y en el aviso del latido, y nunca en `venueSalesGuard`.
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand \
 *     --testPathPattern "sucursalSuspendidaRegistraLoCobrado" --ci
 */
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole, VenueStatus } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

let f: NegocioDelMotor
let server: Server
const latidoAntes = process.env.TOUCH_HEARTBEAT_ENABLED

const poner = (status: VenueStatus) => prisma.venue.update({ where: { id: f.venueId }, data: { status } })
const post = (ruta: string, cuerpo: Record<string, unknown>) =>
  request(server).post(`/api/v1/tpv/venues/${f.venueId}${ruta}`).set('Authorization', `Bearer ${f.token()}`).send(cuerpo)
const cobro = (folio: string, cambios: Record<string, unknown> = {}) => ({
  venueId: f.venueId,
  amount: 45000,
  tip: 0,
  status: 'COMPLETED',
  method: 'CREDIT_CARD',
  source: 'TPV',
  splitType: 'FULLPAYMENT',
  staffId: f.cajeroId,
  paidProductsId: [],
  currency: 'MXN',
  isInternational: false,
  authorizationNumber: '123456',
  referenceNumber: folio,
  idempotencyKey: folio,
  merchantAccountId: f.merchantId,
  blumonSerialNumber: f.crudo,
  ...cambios,
})
const guardado = (llave: string) =>
  prisma.payment.findMany({
    where: { venueId: f.venueId, idempotencyKey: llave },
    select: { status: true, method: true, type: true, amount: true },
    take: 5,
  })

beforeAll(async () => {
  exigirBaseDesechable()
  process.env.TOUCH_HEARTBEAT_ENABLED = 'false'
  f = await crearNegocioDelMotor('d2-suspendida')
  await prisma.venueRolePermission.create({
    data: {
      venueId: f.venueId,
      role: StaffRole.CASHIER,
      permissions: [],
      exactPermissions: ['menu:read', 'orders:read', 'payments:create', 'payments:refund'],
      exactSince: new Date(),
      modifiedBy: f.duenoId,
    },
  })
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
beforeEach(() => poner(VenueStatus.SUSPENDED))
// Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
afterEach(async () => {
  await new Promise(listo => setTimeout(listo, 1500))
  await prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await prisma.venueRolePermission.deleteMany({ where: { venueId: f.venueId } })
  await f.destruir()
  if (latidoAntes === undefined) delete process.env.TOUCH_HEARTBEAT_ENABLED
  else process.env.TOUCH_HEARTBEAT_ENABLED = latidoAntes
})

describe('hz:77a30fe8:D2 · sucursal suspendida: lo que ya se movió se registra', () => {
  it('una tarjeta que el banco ya aprobó', async () => {
    const folio = f.folio()
    expect((await post('/fast', cobro(folio))).status).toBe(201)
    expect(await guardado(folio)).toEqual([expect.objectContaining({ status: 'COMPLETED', method: 'CREDIT_CARD' })])
  })

  it('un efectivo cobrado sin internet que sube tarde', async () => {
    const folio = f.folio()
    const r = await post(
      '/fast',
      cobro(folio, {
        method: 'CASH',
        authorizationNumber: undefined,
        referenceNumber: undefined,
        merchantAccountId: undefined,
        blumonSerialNumber: undefined,
        isOfflineReplay: true,
      }),
    )
    expect(r.status).toBe(201)
    expect(await guardado(folio)).toEqual([expect.objectContaining({ status: 'COMPLETED', method: 'CASH' })])
  })

  it('un reembolso que la terminal ya le hizo a la tarjeta', async () => {
    const folio = f.folio()
    const venta = await post('/fast', cobro(folio))
    const llave = f.folio()
    const r = await post('/refunds', {
      originalPaymentId: venta.body.data.id,
      amount: 45000,
      reason: 'CUSTOMER_REQUEST',
      merchantAccountId: f.merchantId,
      blumonSerialNumber: f.crudo,
      authorizationNumber: '654321',
      referenceNumber: llave,
      currency: 'MXN',
      idempotencyKey: llave,
    })
    expect(r.status).toBe(201)
    // Su llave se guarda como huella (`refund.tpv.service`): se busca por su referencia del banco.
    expect(
      await prisma.payment.findMany({
        where: { venueId: f.venueId, referenceNumber: llave },
        select: { type: true, status: true },
        take: 5,
      }),
    ).toEqual([{ type: 'REFUND', status: 'COMPLETED' }])
  })
})

describe('hz:77a30fe8:D2 · sucursal suspendida: no se empieza otro', () => {
  const latir = async () =>
    (
      await request(server)
        .post('/api/v1/tpv/heartbeat')
        .send({ terminalId: `AVQD-${f.crudo}`, timestamp: new Date().toISOString(), status: 'ACTIVE', version: '2.30.0' })
    ).body.venue

  it('el latido le dice a la terminal que no opera, y al reactivar que sí', async () => {
    expect(await latir()).toEqual({ id: f.venueId, operational: false })
    await poner(VenueStatus.ACTIVE)
    expect(await latir()).toEqual({ id: f.venueId, operational: true })
  })

  it('POS → TPV: el cobro de la tablet se rechaza con su texto y el reintento repite lo mismo aunque ya se haya reactivado', async () => {
    terminalRegistry.register(`AVQD-${f.crudo}`, null, f.venueId, 'PAX Caja 1')
    const requestId = f.folio()
    const mandar = () =>
      terminalPaymentService.sendPaymentToTerminal({
        requestId,
        terminalId: `AVQD-${f.crudo}`,
        venueId: f.venueId,
        amountCents: 45000,
        requestedBy: f.cajeroId,
        senderDeviceName: 'Tablet',
      } as Parameters<typeof terminalPaymentService.sendPaymentToTerminal>[0])
    const rechazo = {
      statusCode: 412,
      code: 'VENUE_NOT_OPERATIONAL',
      message: 'Esta sucursal está suspendida temporalmente. Contacta al administrador para más información.',
      details: { requestId },
    }
    await expect(mandar()).rejects.toMatchObject(rechazo)
    await poner(VenueStatus.ACTIVE)
    await expect(mandar()).rejects.toMatchObject(rechazo)
    expect(
      await prisma.terminalPaymentRequest.findMany({ where: { venueId: f.venueId }, select: { status: true, failureCode: true }, take: 5 }),
    ).toEqual([{ status: 'FAILED', failureCode: 'REJECTED_VENUE_NOT_OPERATIONAL' }])
  })
})
