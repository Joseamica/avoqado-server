/**
 * D8 (hz:1d10e3f9:D8, founder «A», 4-dic) contra Postgres real: una tarjeta que el banco YA aprobó se registra aunque la sesión de la
 * terminal no tenga «Cobrar» (`payments:create`), con UNA bitácora y UN aviso al dueño y al gerente por cobro. El efectivo y la tarjeta
 * sin evidencia siguen en 403. El reintento con la misma llave (motor propio, respuesta perdida) da el MISMO cobro y nunca un 403.
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern cobroSinPermiso.integration --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { claimPaymentEffects, runClaimedPaymentEffect } from '@/services/tpv/paymentEffects.service'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

let f: NegocioDelMotor
let server: Server
const latidoAntes = process.env.TOUCH_HEARTBEAT_ENABLED

/** El CAJERO sin «Cobrar»: lista exacta del rol sin `payments:create` (como la deja el editor de «Roles y permisos»). */
const quitarCobrar = () =>
  prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId: f.venueId, role: StaffRole.CASHIER } },
    create: {
      venueId: f.venueId,
      role: StaffRole.CASHIER,
      permissions: [],
      exactPermissions: ['menu:read', 'orders:read'],
      exactSince: new Date(),
      modifiedBy: f.duenoId,
    },
    update: { exactPermissions: ['menu:read', 'orders:read'], exactSince: new Date() },
  })
const devolverCobrar = () => prisma.venueRolePermission.deleteMany({ where: { venueId: f.venueId, role: StaffRole.CASHIER } })

const tarjeta = (folio: string, cambios: Record<string, unknown> = {}) => ({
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
const cobrar = (cuerpo: Record<string, unknown>) =>
  request(server).post(`/api/v1/tpv/venues/${f.venueId}/fast`).set('Authorization', `Bearer ${f.token()}`).send(cuerpo)
const cobrosConLlave = (llave: string) =>
  prisma.payment.findMany({ where: { venueId: f.venueId, idempotencyKey: llave }, select: { id: true, status: true }, take: 5 })
const efectos = (paymentId: string) =>
  prisma.paymentEffect.findMany({ where: { paymentId, kind: 'AVISO_COBRO_SIN_PERMISO' }, select: { id: true, status: true }, take: 5 })
const bitacora = (paymentId: string) =>
  prisma.activityLog.findMany({ where: { venueId: f.venueId, action: 'CARD_RECORDED_WITHOUT_PERMISSION', entityId: paymentId }, take: 5 })
const avisos = (paymentId: string) =>
  prisma.notification.findMany({
    where: { venueId: f.venueId, entityId: paymentId, entityType: 'Payment' },
    orderBy: { recipientId: 'asc' },
    take: 10,
  })
/**
 * El barrido de efectos, sólo para este negocio: el reclamo toma un lote de 25 de TODA la base y, con todas las suites
 * juntas, otros archivos dejan efectos vencidos delante (D15). Lo vencido de este negocio va primero y sólo se corre eso.
 */
const barrer = async () => {
  const ahora = new Date()
  await prisma.paymentEffect.updateMany({
    where: { venueId: f.venueId, status: 'PENDING', nextAttemptAt: { lte: ahora } },
    data: { nextAttemptAt: new Date(0) },
  })
  const claims = (await claimPaymentEffects({ now: ahora })).filter(c => c.venueId === f.venueId)
  for (const c of claims) await runClaimedPaymentEffect(c)
}
const es2xx = (status: number) => status >= 200 && status < 300

beforeAll(async () => {
  exigirBaseDesechable()
  process.env.TOUCH_HEARTBEAT_ENABLED = 'false'
  f = await crearNegocioDelMotor('d8')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
beforeEach(() => quitarCobrar())
// Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
afterEach(async () => {
  await new Promise(listo => setTimeout(listo, 1500))
  await prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await devolverCobrar()
  await f.destruir()
  if (latidoAntes === undefined) delete process.env.TOUCH_HEARTBEAT_ENABLED
  else process.env.TOUCH_HEARTBEAT_ENABLED = latidoAntes
})

describe('D8 · tarjeta ya aprobada desde una sesión sin «Cobrar»', () => {
  it('se registra (201), nace UN efecto y el barrido deja UNA bitácora y avisa al dueño y al gerente, nunca al cajero', async () => {
    const folio = f.folio()
    const r = await cobrar(tarjeta(folio))

    expect(r.status).toBe(201)
    const [pago] = await cobrosConLlave(folio)
    expect(pago).toMatchObject({ status: 'COMPLETED' })
    expect(await efectos(pago.id)).toHaveLength(1)

    await barrer()
    await barrer()

    const [fila, ...otras] = await bitacora(pago.id)
    expect(otras).toHaveLength(0)
    expect(fila).toMatchObject({ staffId: f.cajeroId, entity: 'Payment' })
    expect(fila.data).toMatchObject({ permission: 'payments:create', role: 'CASHIER', terminalSerial: f.crudo, amount: 450 })
    const n = await avisos(pago.id)
    expect(n.map(x => x.recipientId).sort()).toEqual([f.duenoId, f.gerenteId].sort())
    expect(n[0]).toMatchObject({ type: 'PAYMENT_RECEIVED', priority: 'HIGH', title: 'Se cobró con tarjeta sin el permiso «Cobrar»' })
    expect(n[0].message).toContain('cobró $450.00 con tarjeta')
  })

  it('motor propio: el MISMO POST dos veces (respuesta perdida) ⇒ un solo cobro, las dos 2xx, ningún 403, un solo aviso', async () => {
    const folio = f.folio()
    const primero = await cobrar(tarjeta(folio))
    const reintento = await cobrar(tarjeta(folio))

    expect(es2xx(primero.status)).toBe(true)
    expect(es2xx(reintento.status)).toBe(true)
    expect(reintento.body.data.id).toBe(primero.body.data.id)
    expect(await cobrosConLlave(folio)).toHaveLength(1)
    expect(await efectos(primero.body.data.id)).toHaveLength(1)
    await barrer()
    expect(await bitacora(primero.body.data.id)).toHaveLength(1)
    expect(await avisos(primero.body.data.id)).toHaveLength(2)
  })

  it('motor propio: los dos POST a la vez ⇒ un solo cobro y ningún 403', async () => {
    const folio = f.folio()
    const [a, b] = await Promise.all([cobrar(tarjeta(folio)), cobrar(tarjeta(folio))])

    expect([a.status, b.status].every(es2xx)).toBe(true)
    expect(await cobrosConLlave(folio)).toHaveLength(1)
  })

  it('Nexgo sin número de autorización pero con referencia ⇒ se registra', async () => {
    const folio = f.folio()
    const r = await cobrar(tarjeta(folio, { authorizationNumber: '' }))
    expect(es2xx(r.status)).toBe(true)
  })

  it.each([
    ['efectivo', { method: 'CASH', authorizationNumber: undefined, merchantAccountId: undefined, blumonSerialNumber: undefined }],
    ['tarjeta sin autorización ni referencia', { authorizationNumber: '', referenceNumber: '' }],
    ['tarjeta no completada', { status: 'PENDING' }],
  ])('%s ⇒ 403 como hoy, sin cobro', async (_caso, cambios) => {
    const folio = f.folio()
    const r = await cobrar(tarjeta(folio, cambios))
    expect(r.status).toBe(403)
    expect(await cobrosConLlave(folio)).toHaveLength(0)
  })

  it('quien SÍ tiene «Cobrar» cobra igual que hoy, sin aviso', async () => {
    await devolverCobrar()
    const folio = f.folio()
    const r = await cobrar(tarjeta(folio))
    expect(r.status).toBe(201)
    expect(await efectos(r.body.data.id)).toHaveLength(0)
  })

  it('Codex r1 #4: cobró CON el permiso, se lo quitan y el reintento llega después ⇒ el mismo cobro, sin 403 y sin acusarlo', async () => {
    await devolverCobrar()
    const folio = f.folio()
    const primero = await cobrar(tarjeta(folio))
    await quitarCobrar()
    const reintento = await cobrar(tarjeta(folio))

    expect(es2xx(reintento.status)).toBe(true)
    expect(reintento.body.data.id).toBe(primero.body.data.id)
    expect(await efectos(primero.body.data.id)).toHaveLength(0)
  })
})
