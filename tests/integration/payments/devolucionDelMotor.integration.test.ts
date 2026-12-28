/**
 * Una devolución con tarjeta del MOTOR que la tarjeta sí recibió, o que quedó en duda, y que Avoqado no tiene registrada (hz:4583764e:D4,
 * D-8): abre UN caso en «Casos de dinero» a los 30 min, y se cierra solo si llega su registro. Todo por el folio de la DEVOLUCIÓN, que es el
 * que mandan la terminal y el aviso de Blumon. La terminal reporta por su ruta real; el aviso entra por el procesador real.
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern devolucionDelMotor.integration --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { CATEGORIA_DEVOLUCION_SIN_REGISTRAR } from '@/services/exchanges/exchangeTerminalRefund'
import { conciliarAvisosDelMotor } from '@/services/tpv/avisoDelMotor'
import { aprobadosDelMotorSql } from '@/services/tpv/avisoDelMotorSql'
import { Prisma } from '@prisma/client'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

const MIN = 60_000

let f: NegocioDelMotor
let server: Server
const llaves = new Set<string>()

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearNegocioDelMotor('devolver')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterEach(async () => {
  await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { in: [...llaves] } } })
  llaves.clear()
  await f.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await f.destruir()
})

/** El folio de una devolución, con su llave anotada para la limpieza. */
const folioDeDevolucion = () => {
  const folio = f.folio()
  llaves.add(`devolucion-del-motor:${folio}`)
  return folio
}
const avisoDeBlumon = (folio: string, haceMs = 31 * MIN, cambios = {}) =>
  f.webhook({ reference: folio, operationType: 'CANCELACION', ...cambios }, haceMs)
const enDuda = async (folio: string, folioOriginal: string | undefined, haceMs = 31 * MIN) => {
  const r = await request(server)
    .post(`/api/v1/tpv/venues/${f.venueId}/terminal-payment/attempts/${folio}/reverso/resultado`)
    .set('Authorization', `Bearer ${f.token()}`)
    .send({ codigo: 'SIN_RESPUESTA', reversadoEn: '2026-12-23T18:00:00-06:00', operacion: 'CANCELACION', folioOriginal })
  if (r.status === 200) {
    await prisma.providerEventLog.update({ where: { id: r.body.eventLogId }, data: { createdAt: new Date(Date.now() - haceMs) } })
  }
  return r
}
const casos = (folio: string) =>
  prisma.moneyAnomaly.findMany({ where: { stripeEventId: `devolucion-del-motor:${folio}`, category: CATEGORIA_DEVOLUCION_SIN_REGISTRAR } })
const motivo = (c: { expectedState: Prisma.JsonValue }) => (c.expectedState as { motivo: string }).motivo

describe('una devolución del motor sin registrar abre su caso', () => {
  it('Blumon avisó que sí se devolvió y a los 30 min no está: un caso con su negocio y su importe; antes de 30 min, ninguno', async () => {
    const folio = folioDeDevolucion()
    const aviso = await avisoDeBlumon(folio, 29 * MIN)
    await conciliarAvisosDelMotor()
    expect(await casos(folio)).toHaveLength(0)

    await prisma.providerEventLog.update({ where: { id: aviso.id }, data: { createdAt: new Date(Date.now() - 31 * MIN) } })
    await conciliarAvisosDelMotor()
    await conciliarAvisosDelMotor()

    const [caso, ...mas] = await casos(folio)
    expect(mas).toHaveLength(0)
    expect(caso.venueId).toBe(f.venueId)
    expect(Number(caso.amount)).toBe(20)
    expect(motivo(caso)).toMatch(/Blumon avisó que la tarjeta sí recibió/)
    expect(caso.observedState).toMatchObject({ referenceNumber: folio })
  })

  it('la terminal no supo: entra por su ruta con sus dos campos y el caso dice de qué venta es', async () => {
    const venta = f.folio()
    const original = await f.pago(venta, { propina: 3 })
    const folio = folioDeDevolucion()

    const r = await enDuda(folio, venta)
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ estado: 'reverse_unconfirmed', eventLogId: expect.any(String), attemptId: folio })
    const fila = await prisma.providerEventLog.findUniqueOrThrow({ where: { id: r.body.eventLogId } })
    expect(fila).toMatchObject({ eventId: `motor-cancelacion-${folio}`, type: 'CANCELACION_TERMINAL', attemptId: folio })
    expect(fila.payload).toMatchObject({ operacion: 'CANCELACION', folioOriginal: venta })

    await conciliarAvisosDelMotor()
    const [caso] = await casos(folio)
    expect(motivo(caso)).toMatch(/La terminal no supo si Blumon devolvió/)
    expect(Number(caso.amount)).toBe(23)
    expect(caso.observedState).toMatchObject({ originalPaymentId: original.id, referenceNumber: folio })
  })

  it('reporte y aviso de la misma devolución: un solo caso, y manda lo que dijo Blumon', async () => {
    const venta = f.folio()
    await f.pago(venta)
    const folio = folioDeDevolucion()
    await enDuda(folio, venta)
    await avisoDeBlumon(folio)

    await conciliarAvisosDelMotor()

    const lista = await casos(folio)
    expect(lista).toHaveLength(1)
    expect(motivo(lista[0])).toMatch(/Blumon avisó que la tarjeta sí recibió/)
  })

  it('con su REFUND no abre; si llega después, el caso se cierra solo', async () => {
    const [registrada, tardia] = [folioDeDevolucion(), folioDeDevolucion()]
    await f.pago(registrada, { type: 'REFUND', amount: -20 })
    await avisoDeBlumon(registrada)
    await avisoDeBlumon(tardia)
    await conciliarAvisosDelMotor()
    expect(await casos(registrada)).toHaveLength(0)
    expect(await casos(tardia)).toMatchObject([{ resolvedAt: null }])

    const reembolso = await f.pago(tardia, { type: 'REFUND', amount: -20 })
    await conciliarAvisosDelMotor()

    const [caso] = await casos(tardia)
    expect(caso).toMatchObject({ resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO' })
    expect(caso.resolution).toContain(reembolso.id)
  })

  it('el gerente ya la había devuelto en el panel (otra referencia): sí abre, y dice que el dinero pudo salir dos veces', async () => {
    const venta = f.folio()
    const original = await f.pago(venta, { autorizacion: '654321' })
    await prisma.payment.update({ where: { id: original.id }, data: { processorData: { refundedAmountCents: 2000 } } })
    await f.pago(`panel-${randomUUID()}`, { type: 'REFUND', amount: -20 })
    // Sin reporte de la terminal: la venta se reconoce por la autorización, que Blumon repite en la cancelación.
    const folio = folioDeDevolucion()
    await avisoDeBlumon(folio, 31 * MIN, { authorizationCode: '654321' })

    await conciliarAvisosDelMotor()

    const [caso] = await casos(folio)
    expect(caso.observedState).toMatchObject({ originalPaymentId: original.id })
    expect(motivo(caso)).toMatch(/ya tiene otra devolución registrada/)
  })

  it('si el SERVIDOR ya abrió un caso al rechazar su registro, no abre otro', async () => {
    const folio = folioDeDevolucion()
    const llave = `tpv-devolucion-sin-registrar:${randomUUID()}`
    llaves.add(llave)
    await abrirCasos(prisma, [
      {
        category: CATEGORIA_DEVOLUCION_SIN_REGISTRAR,
        key: llave,
        venueId: f.venueId,
        amount: '20.00',
        expectedState: { motivo: 'no cabía' },
        observedState: { referenceNumber: folio },
      },
    ])
    await avisoDeBlumon(folio)
    await conciliarAvisosDelMotor()
    expect(await casos(folio)).toHaveLength(0)
  })

  it('un reporte de devolución no cuenta como reverso de una venta ni quita el veto de la tablet', async () => {
    const folio = folioDeDevolucion()
    await f.avisoDeVenta({ reference: folio, haceMs: 5 * MIN })
    await enDuda(folio, folio)
    expect(await prisma.providerEventLog.count({ where: { eventId: `motor-reverso-${folio}` } })).toBe(0)
    expect(await prisma.$queryRaw<unknown[]>(aprobadosDelMotorSql(Prisma.sql`${folio}`))).toHaveLength(1)
  })

  it('una devolución rechazada por Blumon, o una del SDK (UUID con guiones), no abre nada', async () => {
    const rechazada = folioDeDevolucion()
    await avisoDeBlumon(rechazada, 31 * MIN, { codeResponse: '05' })
    const delSdk = randomUUID()
    llaves.add(`devolucion-del-motor:${delSdk}`)
    await avisoDeBlumon(delSdk)
    await conciliarAvisosDelMotor()
    expect([await casos(rechazada), await casos(delSdk)]).toEqual([[], []])
  })
})
