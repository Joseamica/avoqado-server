/**
 * S-motor-2 contra Postgres real: el banco aprobó un cobro del MOTOR (folio de 32 hex) y Avoqado no lo tiene ⇒ la vuelta del job de
 * conciliación de Blumon avisa al dueño y a los gerentes, una sola vez, y corrige el aviso si el pago o el reverso llegan después.
 *
 * Cada regla sólo con su condición; lo que calla al aviso (un cobro registrado, un reverso confirmado del motor o de Blumon) y lo que
 * no (un pendiente, un reembolso, un reverso rechazado); la sucursal (reporte, aviso, cuenta); las fallas a la mitad (la segunda
 * notificación, el socket, el push); el tope de 50 por vuelta; la convivencia con el job real; la llave de `/fast` con un folio del
 * motor (un solo cobro, también a la vez, y ese cobro calla al aviso); y la venta del motor con el cuerpo de la TPV y su aviso por
 * el webhook, en los dos órdenes de llegada: se empareja con su cobro y a las 24 h no queda huérfana.
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern avisoDelMotor.integration --detectOpenHandles=false --ci
 */
jest.mock('@/services/mobile/push.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/push.mobile.service'),
  sendPushToStaff: jest.fn(),
}))

import type { Server } from 'http'
import { randomUUID } from 'crypto'
import request from 'supertest'
import type { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import socketManager from '@/communication/sockets'
import { sendPushToStaff } from '@/services/mobile/push.mobile.service'
import { avisarAprobadosDelMotorSinPago, candidatosDelAvisoSql } from '@/services/tpv/avisoDelMotor'
import { buildBlumonEventId, type BlumonWebhookPayload } from '@/services/tpv/blumon-webhook.service'
import { BlumonWebhookReconciliationJob } from '@/jobs/blumon-webhook-reconciliation.job'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { avisoAprobado, crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

const MIN = 60_000
const TITULO = 'El banco aprobó un cobro que no está registrado'
const PUSH_OK = { success: true, successCount: 1, failureCount: 0, failedTokens: [] }

let f: NegocioDelMotor
let otro: NegocioDelMotor
let virtual: { merchantId: string; serial: string }
let server: Server
const latidoAntes = process.env.TOUCH_HEARTBEAT_ENABLED

beforeAll(async () => {
  exigirBaseDesechable()
  // El middleware de `/tpv` toca el latido de la terminal en cada petición: aquí el latido lo pone cada prueba.
  process.env.TOUCH_HEARTBEAT_ENABLED = 'false'
  f = await crearNegocioDelMotor('aviso')
  otro = await crearNegocioDelMotor('aviso-otro')
  virtual = await f.afiliacionVirtual()
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
beforeEach(async () => {
  jest.clearAllMocks()
  ;(sendPushToStaff as jest.Mock).mockResolvedValue(PUSH_OK)
  await prisma.terminal.updateMany({ where: { id: { in: [f.terminalId, otro.terminalId] } }, data: { lastHeartbeat: null } })
  await prisma.venuePaymentConfig.updateMany({
    where: { venueId: { in: [f.venueId, otro.venueId] } },
    data: { secondaryAccountId: null, tertiaryAccountId: null },
  })
})
afterEach(async () => {
  await f.limpiarEventos()
  await otro.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await otro.destruir()
  await f.destruir()
  if (latidoAntes === undefined) delete process.env.TOUCH_HEARTBEAT_ENABLED
  else process.env.TOUCH_HEARTBEAT_ENABLED = latidoAntes
})

const vuelta = () => avisarAprobadosDelMotorSinPago()
const vueltaDelJob = (job: BlumonWebhookReconciliationJob) => (Reflect.get(job, 'run').bind(job) as () => Promise<void>)()
const porLlave = (eventId: string) =>
  prisma.providerEventLog.findUnique({ where: { provider_eventId: { provider: 'PAYMENT_PROCESSOR', eventId } } })
const marcador = (folio: string) => porLlave(`aviso-motor-${folio}`)
const correccion = (folio: string) => porLlave(`aviso-motor-correccion-${folio}`)
const cuantos = (eventId: string) => prisma.providerEventLog.count({ where: { eventId } })
const avisos = (entityId: string) => prisma.notification.findMany({ where: { entityId }, orderBy: { recipientId: 'asc' }, take: 10 })
/** Las llamadas al log de UN folio: del folio sólo viajan sus 4 últimos. */
const delFolio = (mock: unknown, mensaje: string, folio: string) =>
  (mock as jest.Mock).mock.calls.filter(([m, datos]) => m === mensaje && datos?.reference === '…' + folio.slice(-4))

async function hasta(condicion: () => boolean | Promise<boolean>, ms = 5000) {
  const fin = Date.now() + ms
  while (!(await condicion())) {
    if (Date.now() > fin) throw new Error('la condición no llegó a tiempo')
    await new Promise(listo => setTimeout(listo, 50))
  }
}

/** El aviso emitido en la sucursal del negocio: el marcador y una notificación al dueño y otra al gerente (nunca al cajero). */
async function avisado(folio: string) {
  const m = await marcador(folio)
  expect(m).toMatchObject({ type: 'AVISO_AL_DUENO', status: 'PROCESSED', venueId: f.venueId, errorReason: null })
  const n = await avisos(m!.id)
  expect(n.map(x => x.recipientId).sort()).toEqual([f.duenoId, f.gerenteId].sort())
  for (const x of n) {
    expect(x).toMatchObject({
      venueId: f.venueId,
      type: 'PAYMENT_RECEIVED',
      priority: 'HIGH',
      title: TITULO,
      entityType: 'ProviderEventLog',
      metadata: { motorSinPago: true },
    })
  }
  return { m: m!, n }
}

describe('S-motor-2 · aviso al dueño de un cobro del motor que no está en Avoqado', () => {
  describe('las tres reglas, cada una sólo con su condición', () => {
    it('(a) la terminal reportó un reverso fallido y el aviso tiene ≥ 90 s: avisa y pide revisar el portal; a los 60 s o sin reporte, no', async () => {
      const [vencido, joven, sinReporte] = [f.folio(), f.folio(), f.folio()]
      await f.avisoDeVenta({ reference: vencido, haceMs: 2 * MIN })
      expect((await f.reporte(vencido, { codigo: 'TX_013' })).http).toBe(200)
      await f.avisoDeVenta({ reference: joven, haceMs: 60_000 })
      expect((await f.reporte(joven, { codigo: 'TX_013' })).http).toBe(200)
      await f.avisoDeVenta({ reference: sinReporte, haceMs: 2 * MIN })

      await vuelta()

      const { m, n } = await avisado(vencido)
      expect(m.payload).toMatchObject({ reference: vencido, regla: 'a', parcial: false, amount: '20.00', terminalNombre: 'PAX Caja 1' })
      expect(m.terminalId).toBe(f.terminalId)
      expect(n[0].message).toMatch(
        /^El banco aprobó \$20\.00 en la terminal PAX Caja 1 a las \d{2}:\d{2} y no está registrado en Avoqado\./,
      )
      expect(n[0].message).toContain('revisa en el portal de Blumon si ya aparece la devolución')
      expect(await marcador(joven)).toBeNull()
      expect(await marcador(sinReporte)).toBeNull()
    })

    it('(b) a los 10 min sólo si la terminal tuvo latido ≥ 3 min después del aviso', async () => {
      const folio = f.folio()
      const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 11 * MIN })
      const latido = (ms: number) =>
        prisma.terminal.update({ where: { id: f.terminalId }, data: { lastHeartbeat: new Date(aviso.createdAt.getTime() + ms) } })

      await latido(2 * MIN)
      await vuelta()
      expect(await marcador(folio)).toBeNull()

      await latido(4 * MIN)
      await vuelta()
      const { m } = await avisado(folio)
      expect(m.payload).toMatchObject({ regla: 'b' })
    })

    it('(c) a los 30 min aunque la terminal no vuelva; a los 29, todavía no', async () => {
      const [vencido, joven] = [f.folio(), f.folio()]
      await f.avisoDeVenta({ reference: vencido, haceMs: 31 * MIN })
      await f.avisoDeVenta({ reference: joven, haceMs: 29 * MIN })

      await vuelta()

      const { m, n } = await avisado(vencido)
      expect(m.payload).toMatchObject({ regla: 'c', parcial: false })
      expect(n[0].message).not.toContain('portal de Blumon')
      expect(n[0].message).toContain('Si la terminal dijo «No se cobró» y el cliente pagó otra vez, devuélvele $20.00.')
      expect(await marcador(joven)).toBeNull()
    })
  })

  describe('lo que calla al aviso y lo que no', () => {
    it('un cobro COMPLETED con el folio (en la referencia o en la llave) lo calla; uno pendiente o un reembolso, no', async () => {
      const [porReferencia, enLaLlave, pendiente, reembolso] = [f.folio(), f.folio(), f.folio(), f.folio()]
      for (const folio of [porReferencia, enLaLlave, pendiente, reembolso]) await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
      await f.pago(porReferencia)
      await f.pago(enLaLlave, { por: 'llave' })
      await f.pago(pendiente, { status: 'PENDING' })
      await f.pago(reembolso, { type: 'REFUND', amount: -20 })

      await vuelta()

      expect(await marcador(porReferencia)).toBeNull()
      expect(await marcador(enLaLlave)).toBeNull()
      await avisado(pendiente)
      await avisado(reembolso)
    })

    it('un reverso confirmado del motor, o uno APROBADO de Blumon de la misma operación, lo calla; uno RECHAZADO, no', async () => {
      const [delMotor, deBlumon, rechazado] = [f.folio(), f.folio(), f.folio()]
      await f.avisoDeVenta({ reference: delMotor, haceMs: 31 * MIN })
      expect((await f.reporte(delMotor, { descripcion: 'REVERSADA' })).http).toBe(200)
      await f.avisoDeVenta({ reference: deBlumon, haceMs: 31 * MIN, operationNumber: 7001 })
      await f.webhook({ operationType: 'REVERSO', reference: deBlumon, operationNumber: 7001 })
      await f.avisoDeVenta({ reference: rechazado, haceMs: 31 * MIN, operationNumber: 7002 })
      const negado = await f.webhook({ operationType: 'REVERSO', reference: rechazado, operationNumber: 7002, codeResponse: '05' })
      expect(negado).toMatchObject({ status: 'ERROR', errorReason: 'NOT_APPROVED', type: 'REVERSO' })

      await vuelta()

      expect(await marcador(delMotor)).toBeNull()
      expect(await marcador(deBlumon)).toBeNull()
      await avisado(rechazado)
    })

    it('un aviso sin código, o uno de reverso, no es candidato', async () => {
      const [sinCodigo, reverso] = [f.folio(), f.folio()]
      await f.avisoDeVenta({ reference: sinCodigo, haceMs: 31 * MIN, codeResponse: null })
      await f.webhook({ operationType: 'REVERSO', reference: reverso }, 31 * MIN)

      await vuelta()

      expect(await marcador(sinCodigo)).toBeNull()
      expect(await marcador(reverso)).toBeNull()
    })

    it('un «10» que el procesador guardó como rechazo, sin pago ni reverso: avisa con el texto del parcial', async () => {
      const folio = f.folio()
      const aviso = await f.webhook({ reference: folio, codeResponse: '10' }, 31 * MIN)
      expect(aviso).toMatchObject({ status: 'ERROR', errorReason: 'NOT_APPROVED', type: 'VENTA', venueId: f.venueId })

      await vuelta()

      const { m, n } = await avisado(folio)
      expect(m.payload).toMatchObject({ parcial: true, regla: 'c' })
      expect(n[0].message).toMatch(
        /^El banco aprobó una parte \(\$20\.00\) de un cobro en la terminal PAX Caja 1 a las \d{2}:\d{2} y no está registrada en Avoqado\./,
      )
    })

    it('una venta del SDK (folio UUID con guiones) no avisa', async () => {
      const referencia = randomUUID()
      await f.avisoDeVenta({ reference: referencia, haceMs: 31 * MIN })

      await vuelta()

      expect(await marcador(referencia)).toBeNull()
    })
  })

  describe('la sucursal del aviso', () => {
    it('con reporte del motor, la del reporte aunque la cuenta esté en dos sucursales', async () => {
      await f.enLaConfiguracion(virtual.merchantId, 'secondaryAccountId')
      await otro.enLaConfiguracion(virtual.merchantId, 'secondaryAccountId')
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 2 * MIN, serial: virtual.serial })
      expect((await f.reporte(folio, { codigo: 'TX_013' })).http).toBe(200)

      await vuelta()

      const { m } = await avisado(folio)
      expect(m.payload).toMatchObject({ regla: 'a' })
      expect(await prisma.notification.count({ where: { venueId: otro.venueId } })).toBe(0)
    })

    it('sin reporte, la del aviso aunque la cuenta también esté en otra sucursal', async () => {
      await otro.enLaConfiguracion(f.merchantId, 'tertiaryAccountId')
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })

      await vuelta()

      await avisado(folio)
      expect(await prisma.notification.count({ where: { venueId: otro.venueId } })).toBe(0)
    })

    it('sin reporte ni sucursal en el aviso y con la cuenta en dos sucursales: nadie recibe nada; el error y el marcador SIN_SUCURSAL, una vez', async () => {
      await f.enLaConfiguracion(virtual.merchantId, 'secondaryAccountId')
      await otro.enLaConfiguracion(virtual.merchantId, 'secondaryAccountId')
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, serial: virtual.serial })

      await vuelta()
      await vuelta()

      const m = await marcador(folio)
      expect(m).toMatchObject({ type: 'AVISO_AL_DUENO', status: 'PROCESSED', venueId: null, errorReason: 'SIN_SUCURSAL' })
      expect(await cuantos(`aviso-motor-${folio}`)).toBe(1)
      expect(await avisos(m!.id)).toHaveLength(0)
      expect(await prisma.notification.count({ where: { venueId: { in: [f.venueId, otro.venueId] } } })).toBe(0)
      expect(delFolio(logger.error, '🚨 [Motor] aviso sin sucursal única', folio)).toHaveLength(1)
    })

    it('hz:4583764e:D1 · la cuenta puesta SÓLO en la terminal (serie virtual, fuera de las cuentas de cobro), sin reporte ni sucursal en el aviso: avisa al dueño de esa sucursal', async () => {
      // `afiliacionVirtual()` la puso en `assignedMerchantIds` de la terminal de f; ninguna configuración de cobro la trae.
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, serial: virtual.serial })

      await vuelta()

      const { m } = await avisado(folio)
      expect(m.payload).toMatchObject({ regla: 'c' })
      expect(await prisma.notification.count({ where: { venueId: otro.venueId } })).toBe(0)
    })
  })

  describe('una sola vez, aunque algo falle a la mitad', () => {
    it('dos vueltas ⇒ un solo aviso', async () => {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })

      await vuelta()
      await vuelta()

      const { n } = await avisado(folio)
      expect(n).toHaveLength(2)
      expect(await cuantos(`aviso-motor-${folio}`)).toBe(1)
      expect(delFolio(logger.warn, '🧾 [Motor] cobro aprobado sin registrar — avisado al dueño y a los gerentes', folio)).toHaveLength(1)
    })

    it('la SEGUNDA notificación falla: no queda el marcador ni la primera, y la vuelta siguiente avisa una vez', async () => {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
      // La transacción real, con su `tx` envuelto: la segunda `notification.create` de cada transacción truena.
      const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opciones?: unknown) => {
        if (typeof arg !== 'function') return original(arg, opciones)
        const cuerpo = arg as (tx: any) => Promise<unknown>
        return original(async (tx: any) => {
          let creadas = 0
          const notificaciones = new Proxy(tx.notification, {
            get: (t, p) =>
              p === 'create'
                ? (...a: unknown[]) => (++creadas === 2 ? Promise.reject(new Error('falla la segunda notificación')) : t.create(...a))
                : Reflect.get(t, p),
          })
          return cuerpo(new Proxy(tx, { get: (t, p) => (p === 'notification' ? notificaciones : Reflect.get(t, p)) }))
        }, opciones)
      }) as never)
      try {
        await vuelta()
      } finally {
        espia.mockRestore()
      }

      expect(await marcador(folio)).toBeNull()
      expect(await prisma.notification.count({ where: { venueId: f.venueId } })).toBe(0)
      const reintento = '🚨 [Motor] no se pudo avisar al dueño de un cobro sin registrar — se reintenta en la siguiente vuelta'
      expect(delFolio(logger.error, reintento, folio)).toHaveLength(1)

      await vuelta()

      const { n } = await avisado(folio)
      expect(n).toHaveLength(2)
      expect(await cuantos(`aviso-motor-${folio}`)).toBe(1)
    })

    it('el socket y el push fallan después del commit: el aviso queda en el buzón y no se repite', async () => {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
      const socket = jest.spyOn(socketManager, 'getBroadcastingService').mockReturnValue({
        broadcastNewNotification: () => {
          throw new Error('socket caído')
        },
      } as never)
      // Sólo el primer push de ESTE aviso truena (la vuelta puede llevar avisos de otras suites de la misma base).
      let yaFallo = false
      ;(sendPushToStaff as jest.Mock).mockImplementation(async (_staffId: string, mensaje: { data?: { entityId?: string } }) => {
        const m = await marcador(folio)
        if (!yaFallo && m && mensaje?.data?.entityId === m.id) {
          yaFallo = true
          throw new Error('push caído')
        }
        return PUSH_OK
      })
      try {
        await vuelta()
      } finally {
        socket.mockRestore()
      }

      const { m, n } = await avisado(folio)
      const ids = new Set(n.map(x => x.id))
      const deEsteAviso = (mensaje: string) => () =>
        (logger.warn as jest.Mock).mock.calls.filter(([t, datos]) => t === mensaje && ids.has(datos?.notificationId)).length
      expect(deEsteAviso('⚠️ [Motor] el socket del aviso falló — ya está en el buzón')()).toBe(2)
      expect((sendPushToStaff as jest.Mock).mock.calls.filter(([, mensaje]) => mensaje?.data?.entityId === m.id)).toHaveLength(2)
      await hasta(() => deEsteAviso('⚠️ [Motor] el push del aviso falló — ya está en el buzón')() === 1)

      await vuelta()

      expect(await cuantos(`aviso-motor-${folio}`)).toBe(1)
      expect(await avisos(m.id)).toHaveLength(2)
    })

    it('50 avisos más viejos con pago, con reverso confirmado o ya avisados no tapan al siguiente que sí vence', async () => {
      // Lo que ya venció de otras suites de esta base se avisa o se marca antes: sólo compiten los 50 de esta prueba.
      for (let i = 0; i < 5 && (await prisma.$queryRaw<unknown[]>(candidatosDelAvisoSql(new Date()))).length > 0; i++) await vuelta()
      for (let i = 0; i < 50; i++) {
        const folio = f.folio()
        const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 44 * MIN - i * 5_000 })
        const venta = aviso.payload as unknown as BlumonWebhookPayload
        if (i % 4 === 0) await f.pago(folio)
        else if (i % 4 === 1) await f.reporte(folio, { descripcion: 'REVERSADA' })
        else if (i % 4 === 2) {
          const reverso = { ...venta, operationType: 'REVERSO' } as BlumonWebhookPayload
          await prisma.providerEventLog.create({
            data: {
              provider: 'PAYMENT_PROCESSOR',
              eventId: buildBlumonEventId(reverso)!,
              type: 'REVERSO',
              status: 'PROCESSED',
              venueId: f.venueId,
              terminalId: f.terminalId,
              payload: reverso as unknown as Prisma.InputJsonValue,
            },
          })
        } else {
          await prisma.providerEventLog.create({
            data: {
              provider: 'PAYMENT_PROCESSOR',
              eventId: `aviso-motor-${folio}`,
              type: 'AVISO_AL_DUENO',
              status: 'PROCESSED',
              venueId: f.venueId,
              payload: { reference: folio },
            },
          })
        }
      }
      const siguiente = f.folio()
      await f.avisoDeVenta({ reference: siguiente, haceMs: 35 * MIN })

      await vuelta()

      await avisado(siguiente)
    })
  })

  describe('corrección', () => {
    it('un pago que llega después ⇒ una sola corrección, aunque el aviso de Blumon ya no esté PENDING', async () => {
      const folio = f.folio()
      const aviso = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })
      await vuelta()
      const { m } = await avisado(folio)
      await prisma.providerEventLog.update({
        where: { id: aviso.id },
        data: { status: 'ERROR', errorReason: 'ORPHANED', processedAt: new Date() },
      })
      await f.pago(folio)

      await vuelta()
      await vuelta()

      const c = await correccion(folio)
      expect(c).toMatchObject({
        type: 'CORRECCION_AL_DUENO',
        status: 'PROCESSED',
        venueId: f.venueId,
        errorReason: null,
        payload: { avisoMarcadorId: m.id, reference: folio, motivo: 'PAGO' },
      })
      expect(await cuantos(`aviso-motor-correccion-${folio}`)).toBe(1)
      const n = await avisos(c!.id)
      expect(n.map(x => x.recipientId).sort()).toEqual([f.duenoId, f.gerenteId].sort())
      for (const x of n) {
        expect(x.title).toBe('Actualización: ese cobro ya quedó registrado')
        expect(x.message).toContain('ya quedó registrado en Avoqado')
        expect(x.metadata).toMatchObject({ avisoMarcadorId: m.id, motorSinPago: true, correccion: true })
      }
    })

    it('un reverso confirmado después de un aviso (a) ⇒ «no le devuelvas nada»', async () => {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 2 * MIN })
      expect((await f.reporte(folio, { codigo: 'SIN_RESPUESTA' })).http).toBe(200)
      await vuelta()
      const { m } = await avisado(folio)
      expect(m.payload).toMatchObject({ regla: 'a' })
      expect((await f.reporte(folio, { descripcion: 'REVERSADA' })).http).toBe(200)

      await vuelta()

      const c = await correccion(folio)
      expect(c).toMatchObject({ type: 'CORRECCION_AL_DUENO', payload: { avisoMarcadorId: m.id, reference: folio, motivo: 'REVERSO' } })
      const n = await avisos(c!.id)
      expect(n).toHaveLength(2)
      for (const x of n) {
        expect(x.title).toBe('Corrección: ese cobro ya se canceló')
        expect(x.message).toContain('No le devuelvas nada por ese cobro.')
      }
    })
  })

  it('convivencia por el job real: una venta del SDK, un reverso de Blumon y un aviso de AngelPay siguen como hoy; el del motor avisa', async () => {
    const ventaDelSdk = randomUUID()
    const venta = await f.avisoDeVenta({ reference: ventaDelSdk, haceMs: 31 * MIN })
    const folioDelReverso = f.folio()
    const reverso = await f.webhook({ operationType: 'REVERSO', reference: folioDelReverso }, 31 * MIN)
    const folioDeAngel = f.folio()
    const angel = await prisma.providerEventLog.create({
      data: {
        provider: 'PAYMENT_PROCESSOR',
        eventId: `angelpay-${randomUUID()}`,
        type: 'send_transaction',
        status: 'PENDING',
        venueId: f.venueId,
        payload: { reference: folioDeAngel, codeResponse: '00', amount: '20.00' },
        createdAt: new Date(Date.now() - 31 * MIN),
      },
    })
    const motor = f.folio()
    await f.avisoDeVenta({ reference: motor, haceMs: 31 * MIN })
    const estados = () =>
      prisma.providerEventLog.findMany({
        where: { id: { in: [venta.id, reverso.id, angel.id] } },
        select: { id: true, status: true, errorReason: true, processedAt: true },
        orderBy: { id: 'asc' },
        take: 3,
      })
    const antes = await estados()

    await vueltaDelJob(new BlumonWebhookReconciliationJob())

    expect(await estados()).toEqual(antes)
    expect(antes.find(e => e.id === venta.id)).toMatchObject({ status: 'PENDING', errorReason: null })
    for (const referencia of [ventaDelSdk, folioDelReverso, folioDeAngel]) {
      expect(await marcador(referencia)).toBeNull()
    }
    await avisado(motor)
  })

  describe('`/fast` con el folio del motor como llave', () => {
    const cobrar = (folio: string) =>
      request(server).post(`/api/v1/tpv/venues/${f.venueId}/fast`).set('Authorization', `Bearer ${f.token()}`).send({
        venueId: f.venueId,
        amount: 2000,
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
      })
    const cobros = (folio: string) =>
      prisma.payment.findMany({
        where: { venueId: f.venueId, referenceNumber: folio },
        select: { id: true, status: true, type: true },
        take: 5,
      })
    const es2xx = (status: number) => status >= 200 && status < 300
    // Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
    afterEach(() => new Promise(listo => setTimeout(listo, 1500)))

    it('el mismo folio dos veces ⇒ UN solo cobro, y las dos respuestas 2xx con ese cobro', async () => {
      const folio = f.folio()

      const a = await cobrar(folio)
      const b = await cobrar(folio)

      expect(a.status).toBe(201)
      expect(es2xx(b.status)).toBe(true)
      expect(b.body.data.id).toBe(a.body.data.id)
      expect(await cobros(folio)).toHaveLength(1)
    })

    it('los dos a la vez ⇒ UN solo cobro y dos 2xx con ese cobro', async () => {
      const folio = f.folio()

      const [a, b] = await Promise.all([cobrar(folio), cobrar(folio)])

      expect([es2xx(a.status), es2xx(b.status)]).toEqual([true, true])
      const [unico, ...mas] = await cobros(folio)
      expect(mas).toHaveLength(0)
      expect([a.body.data.id, b.body.data.id]).toEqual([unico.id, unico.id])
    })

    it('el cobro que deja `/fast` con el folio calla al aviso', async () => {
      const folio = f.folio()
      await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN })

      expect((await cobrar(folio)).status).toBe(201)
      expect(await cobros(folio)).toEqual([expect.objectContaining({ status: 'COMPLETED', type: 'FAST' })])
      await vuelta()

      expect(await marcador(folio)).toBeNull()
    })
  })

  describe('la venta del motor por `/fast` y su aviso por el webhook se emparejan: a las 24 h no queda huérfana', () => {
    const IP_DE_BLUMON = '3.132.184.158'
    /**
     * El cuerpo que manda la TPV a `/fast` por una venta del motor (Pago rápido, sin propina, registro en vivo), campo por campo
     * como su `buildFastPaymentRequest`; Gson omite los nulos (turno, cola, edad del intento, solicitud del POS). La operación sólo
     * viaja si cabe en Int (D5).
     */
    const cuerpoDeLaTpv = (folio: string, operacion: number | null) => ({
      venueId: f.venueId,
      amount: 2000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CREDIT_CARD',
      source: 'AVOQADO_TPV',
      splitType: 'FULLPAYMENT',
      staffId: f.cajeroId,
      authorizationNumber: '123456',
      referenceNumber: folio,
      merchantAccountId: f.merchantId,
      blumonSerialNumber: f.crudo,
      maskedPan: '411111******1234',
      cardBrand: 'VISA',
      entryMode: 'CONTACTLESS',
      currency: 'MXN',
      isInternational: false,
      ...(operacion === null ? {} : { blumonOperationNumber: operacion }),
      deviceSerialNumber: `AVQD-${f.crudo}`,
      idempotencyKey: folio,
    })
    /** Cada tira del emparejador de Blumon que devolvió cobros de este negocio: la primera que devuelve uno es la que empareja. */
    let tiras: { tira: string; ids: string[] }[]
    let espia: jest.SpyInstance
    beforeEach(() => {
      tiras = []
      const real = prisma.payment.findMany.bind(prisma.payment)
      espia = jest.spyOn(prisma.payment, 'findMany').mockImplementation((async (args: { where?: any }) => {
        const filas = (await real(args as never)) as { id: string }[]
        const w = args?.where
        if (w?.type?.not === 'REFUND' && w?.order?.venueId?.in?.includes(f.venueId) && filas.length > 0) {
          const tira = w.OR
            ? 'OP_NUMBER'
            : typeof w.referenceNumber === 'string'
              ? 'REFERENCE_EXACT'
              : w.authorizationNumber
                ? 'AUTH_CODE'
                : 'REFERENCE_PARTIAL'
          tiras.push({ tira, ids: filas.map(x => x.id) })
        }
        return filas
      }) as never)
    })
    // Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
    afterEach(async () => {
      espia.mockRestore()
      await new Promise(listo => setTimeout(listo, 1500))
    })
    /** La alerta de Better Stack de un cobro sin pago: lleva la referencia completa. */
    const huerfanos = (folio: string) =>
      (logger.error as unknown as jest.Mock).mock.calls.filter(
        ([m, datos]) => String(m).startsWith('🚨 [Blumon recon] ORPHANED') && datos?.reference === folio,
      )

    it.each([
      ['el /fast llega antes del aviso', false, true, 'OP_NUMBER'],
      ['el aviso llega antes del /fast', true, true, 'OP_NUMBER'],
      ['el /fast antes del aviso, con una operación que no cabe en Int', false, false, 'REFERENCE_EXACT'],
      ['el aviso antes del /fast, con una operación que no cabe en Int', true, false, 'REFERENCE_EXACT'],
    ])('%s', async (_, avisoPrimero, cabeEnInt, tiraEsperada) => {
      const folio = f.folio()
      // El aviso de esa venta: el folio en `reference`, su operación y el serial de la afiliación con la que cobró el motor.
      const aviso = avisoAprobado(f.crudo, folio)
      if (!cabeEnInt) aviso.operationNumber = 2 ** 31 + Math.floor(Math.random() * 1_000_000)
      const eventId = buildBlumonEventId(aviso)!
      const cobrar = () =>
        request(server)
          .post(`/api/v1/tpv/venues/${f.venueId}/fast`)
          .set('Authorization', `Bearer ${f.token()}`)
          .send(cuerpoDeLaTpv(folio, cabeEnInt ? aviso.operationNumber! : null))
      const avisar = () => request(server).post('/api/v1/webhooks/blumon/tpv').set('CF-Connecting-IP', IP_DE_BLUMON).send(aviso)
      const job = new BlumonWebhookReconciliationJob()

      let pagoId: string
      if (avisoPrimero) {
        const a = await avisar()
        expect([a.status, a.body.action]).toEqual([200, 'NOT_FOUND'])
        const c = await cobrar()
        expect(c.status).toBe(201)
        pagoId = c.body.data.id
        // Hoy el relleno de `/fast` no lo alcanza (busca `blumon-tpv-<folio>` y la llave es `blumon-tpv-<operación>-<folio>`): lo
        // empareja la vuelta del job, cada 30 s. Si un día el relleno lo alcanza, sólo esta línea cambia.
        await new Promise(listo => setTimeout(listo, 1500))
        const fila = await porLlave(eventId)
        expect(fila?.status).toBe('PENDING')
        // La vuelta toma los 100 pendientes más viejos de las últimas 24 h: con 100 delante, éste esperaría a la siguiente.
        const delante = await prisma.providerEventLog.count({
          where: {
            provider: 'PAYMENT_PROCESSOR',
            status: 'PENDING',
            eventId: { startsWith: 'blumon-tpv-' },
            createdAt: { gte: new Date(Date.now() - 24 * 60 * MIN), lt: fila!.createdAt },
          },
        })
        expect(delante).toBeLessThan(100)
        await vueltaDelJob(job)
      } else {
        const c = await cobrar()
        expect(c.status).toBe(201)
        pagoId = c.body.data.id
        const a = await avisar()
        expect([a.status, a.body.action, a.body.paymentId]).toEqual([200, 'MATCHED', pagoId])
      }

      expect(await porLlave(eventId)).toMatchObject({ status: 'PROCESSED', paymentId: pagoId, errorReason: null })

      // A los 31 min (sin el cobro, ya saldría el aviso al dueño) y a las 25 h (sin el cobro, la alerta de huérfano), la vuelta
      // del job no hace nada.
      const envejecer = (ms: number) =>
        prisma.providerEventLog.update({
          where: { provider_eventId: { provider: 'PAYMENT_PROCESSOR', eventId } },
          data: { createdAt: new Date(Date.now() - ms) },
        })
      await envejecer(31 * MIN)
      await vueltaDelJob(job)
      expect(await marcador(folio)).toBeNull()
      await envejecer(25 * 60 * MIN)
      await vueltaDelJob(job)

      expect(await porLlave(eventId)).toMatchObject({ status: 'PROCESSED', paymentId: pagoId, errorReason: null })
      expect(huerfanos(folio)).toEqual([])
      expect(await marcador(folio)).toBeNull()
      expect(await prisma.notification.count({ where: { venueId: f.venueId, title: TITULO } })).toBe(0)
      // Una sola vez el emparejador encontró cobro: con esta tira y con ESE cobro.
      expect(tiras).toEqual([{ tira: tiraEsperada, ids: [pagoId] }])
    })

    it('testigo: el mismo aviso SIN su cobro sí queda huérfano a las 24 h, y la prueba ve la alarma', async () => {
      const folio = f.folio()
      const fila = await f.avisoDeVenta({ reference: folio, haceMs: 25 * 60 * MIN })

      await vueltaDelJob(new BlumonWebhookReconciliationJob())

      expect(await porLlave(fila.eventId!)).toMatchObject({ status: 'ERROR', errorReason: 'ORPHANED', paymentId: null })
      expect(huerfanos(folio)).toHaveLength(1)
    })
  })
})
