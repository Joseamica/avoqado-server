/**
 * S-motor-1 por la RUTA real (app + JWT de la terminal) y contra Postgres real: la terminal reporta cómo terminó el reverso de un
 * cobro del motor (`POST /tpv/venues/:venueId/terminal-payment/attempts/:folio/reverso/resultado`).
 *
 * Un resultado por folio: el mismo reporte otra vez es 200 con la misma fila; «reversed» sube sobre «sin confirmar» y nada lo baja;
 * otra sucursal u otra terminal reciben 404 (nunca 403); dos reportes a la vez dejan UNA fila y gana «reversed»; la fila nace
 * PROCESSED y el job de conciliación de Blumon no la toca; y lo que contesta pasa el analizador de la terminal
 * (`ReversoDelServidorHttp`, copiado como fixture en `acuseDelReversoDeLaTerminal`).
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern reversoDelMotor.integration --detectOpenHandles=false --ci
 */
import type { Server } from 'http'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { BlumonWebhookReconciliationJob } from '@/jobs/blumon-webhook-reconciliation.job'
import { acuseDeLaTerminal } from '@tests/__helpers__/acuseDelReversoDeLaTerminal'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, serialAlAzar, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

let f: NegocioDelMotor
let otro: NegocioDelMotor
let server: Server
const latidoAntes = process.env.TOUCH_HEARTBEAT_ENABLED

beforeAll(async () => {
  exigirBaseDesechable()
  // El middleware de `/tpv` toca el latido de la terminal en cada petición; aquí no se mide y se apaga como en producción.
  process.env.TOUCH_HEARTBEAT_ENABLED = 'false'
  f = await crearNegocioDelMotor('reverso')
  otro = await crearNegocioDelMotor('reverso-otro')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
beforeEach(() => jest.clearAllMocks())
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

const REVERSADA = { descripcion: 'REVERSADA', operationNumber: 4321, reversadoEn: '2026-12-03T10:15:00-06:00' }
const SIN_RESPUESTA = { codigo: 'SIN_RESPUESTA', operationNumber: null, reversadoEn: '2026-12-03T10:15:30-06:00' }
const RECHAZADO = { codigo: 'TX_013', reversadoEn: '2026-12-03T10:16:00-06:00' }

const ruta = (venueId: string, folio: string) => `/api/v1/tpv/venues/${venueId}/terminal-payment/attempts/${folio}/reverso/resultado`
const reportar = (folio: string, cuerpo: object, o: { token?: string; venueId?: string } = {}) =>
  request(server)
    .post(ruta(o.venueId ?? f.venueId, folio))
    .set('Authorization', `Bearer ${o.token ?? f.token()}`)
    .send(cuerpo)
const filas = (folio: string) => prisma.providerEventLog.findMany({ where: { eventId: `motor-reverso-${folio}` }, take: 5 })
const bitacora = () => (logAction as jest.Mock).mock.calls.filter(([e]) => e?.action === 'MOTOR_REVERSAL_REPORTED')
const vuelta = (job: BlumonWebhookReconciliationJob) => (Reflect.get(job, 'run').bind(job) as () => Promise<void>)()

describe('S-motor-1 · la terminal reporta el resultado del reverso del motor', () => {
  it('el mismo reporte dos veces ⇒ 200 las dos con la misma fila; nace PROCESSED con su sucursal, su terminal y el folio', async () => {
    const folio = f.folio()

    const a = await reportar(folio, REVERSADA)
    const b = await reportar(folio, REVERSADA)

    expect([a.status, b.status]).toEqual([200, 200])
    expect(a.body).toEqual({ estado: 'reversed', eventLogId: expect.any(String), attemptId: folio })
    expect(b.body).toEqual(a.body)
    const [fila, ...mas] = await filas(folio)
    expect(mas).toHaveLength(0)
    expect(fila).toMatchObject({
      id: a.body.eventLogId,
      provider: 'PAYMENT_PROCESSOR',
      type: 'REVERSO_TERMINAL',
      status: 'PROCESSED',
      attemptId: folio,
      venueId: f.venueId,
      terminalId: f.terminalId,
    })
    expect(fila.processedAt).not.toBeNull()
    expect(fila.payload).toMatchObject({ estado: 'reversed', descripcion: 'REVERSADA', operationNumber: 4321 })
    // La bitácora sólo anota lo que cambió: el segundo reporte igual no escribe otra vez.
    expect(bitacora()).toEqual([[expect.objectContaining({ venueId: f.venueId, staffId: f.cajeroId, entityId: fila.id })]])
  })

  it('un código como TX_013 ⇒ reverse_failed; y otro resultado después ⇒ 409 REVERSAL_RESULT_CONFLICT con el guardado', async () => {
    const folio = f.folio()

    const primero = await reportar(folio, RECHAZADO)
    const despues = await reportar(folio, REVERSADA)

    expect(primero.status).toBe(200)
    expect(primero.body.estado).toBe('reverse_failed')
    expect(despues.status).toBe(409)
    expect(despues.body).toMatchObject({ code: 'REVERSAL_RESULT_CONFLICT', estado: 'reverse_failed' })
    const [fila, ...mas] = await filas(folio)
    expect(mas).toHaveLength(0)
    expect(fila.payload).toMatchObject({ estado: 'reverse_failed', codigo: 'TX_013' })
  })

  it('SIN_RESPUESTA y después REVERSADA ⇒ 200 reversed en la MISMA fila, con el reporte anterior guardado', async () => {
    const folio = f.folio()

    const primero = await reportar(folio, SIN_RESPUESTA)
    const despues = await reportar(folio, REVERSADA)

    expect(primero.body.estado).toBe('reverse_unconfirmed')
    expect(despues.status).toBe(200)
    expect(despues.body).toEqual({ estado: 'reversed', eventLogId: primero.body.eventLogId, attemptId: folio })
    const [fila, ...mas] = await filas(folio)
    expect(mas).toHaveLength(0)
    expect(fila.payload).toMatchObject({ estado: 'reversed', previo: { estado: 'reverse_unconfirmed', codigo: 'SIN_RESPUESTA' } })
    expect(bitacora()).toHaveLength(2)
  })

  it('REVERSADA y después SIN_RESPUESTA ⇒ 409 con «reversed»: nada baja un reverso confirmado', async () => {
    const folio = f.folio()

    await reportar(folio, REVERSADA)
    const despues = await reportar(folio, SIN_RESPUESTA)

    expect(despues.status).toBe(409)
    expect(despues.body).toMatchObject({ code: 'REVERSAL_RESULT_CONFLICT', estado: 'reversed' })
    expect((await filas(folio))[0].payload).toMatchObject({ estado: 'reversed' })
  })

  it.each([
    ['REVERSADA primero', REVERSADA, SIN_RESPUESTA, [200, 409]],
    ['SIN_RESPUESTA primero', SIN_RESPUESTA, REVERSADA, [200, 200]],
  ] as const)('dos POST a la vez (%s, dos conexiones) ⇒ una sola fila y queda reversed', async (_caso, primero, segundo, codigos) => {
    const folio = f.folio()
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const uno = reportar(folio, primero).then(r => r)
      const pid = await aTiempo(aparcada.pid, 15_000, 'el primer reporte no llegó a su transacción')
      const dos = reportar(folio, segundo).then(r => r)

      // El segundo espera el candado del folio que tiene tomado el primero (aún sin commit): el cruce se COMPRUEBA, no se supone.
      const espera = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /pg_advisory_xact_lock/ })
      expect(espera).not.toBeNull()
      aparcada.soltar()
      const [r1, r2] = await Promise.all([uno, dos])

      expect([r1.status, r2.status]).toEqual(codigos)
      const [fila, ...mas] = await filas(folio)
      expect(mas).toHaveLength(0)
      expect(fila.payload).toMatchObject({ estado: 'reversed' })
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  })

  it('la terminal se resuelve por el serial del JWT dentro de la sucursal: con o sin AVQD- es la misma terminal', async () => {
    const folio = f.folio()

    const r = await reportar(folio, REVERSADA, { token: f.token({ serial: `AVQD-${f.crudo}` }) })

    expect(r.status).toBe(200)
    expect((await filas(folio))[0].terminalId).toBe(f.terminalId)
  })

  it('otra sucursal, un serial que no es de esta sucursal u otra terminal sobre un reporte guardado ⇒ 404 (nunca 403)', async () => {
    const folio = f.folio()
    const serialDeCaja2 = serialAlAzar()
    await prisma.terminal.create({
      data: { venueId: f.venueId, name: 'PAX Caja 2', type: 'TPV_ANDROID', brand: 'PAX', serialNumber: `AVQD-${serialDeCaja2}` },
    })

    const deOtraSucursal = await reportar(folio, REVERSADA, { token: otro.token() })
    const serialAjeno = await reportar(folio, REVERSADA, { token: f.token({ serial: otro.crudo }) })
    const aOtraRuta = await reportar(folio, REVERSADA, { venueId: otro.venueId })
    expect([deOtraSucursal.status, serialAjeno.status, aOtraRuta.status]).toEqual([404, 404, 404])
    expect(deOtraSucursal.body).toMatchObject({ code: 'REVERSAL_NOT_FOUND' })
    expect(await filas(folio)).toHaveLength(0)

    const guardado = await reportar(folio, REVERSADA)
    const deCaja2 = await reportar(folio, REVERSADA, { token: f.token({ serial: serialDeCaja2 }) })

    expect(guardado.status).toBe(200)
    expect(deCaja2.status).toBe(404)
    expect(deCaja2.body).toMatchObject({ code: 'REVERSAL_NOT_FOUND' })
    const [fila, ...mas] = await filas(folio)
    expect(mas).toHaveLength(0)
    expect(fila.terminalId).toBe(f.terminalId)
  })

  it('folio sin forma, o cuerpo sin «descripcion» ni «codigo» ⇒ 400 y no se guarda nada; sin sesión ⇒ 401', async () => {
    const folio = f.folio()

    const mayusculas = await reportar(folio.toUpperCase(), REVERSADA)
    const conGuiones = await reportar('0d9f6b2e-7c4a-4e1b-9a3f-5c2d8e7b1a60', REVERSADA)
    const sinResultado = await reportar(folio, { reversadoEn: '2026-12-03T10:15:00-06:00' })
    const sinSesion = await request(server).post(ruta(f.venueId, folio)).send(REVERSADA)

    expect([mayusculas.status, conGuiones.status, sinResultado.status, sinSesion.status]).toEqual([400, 400, 400, 401])
    expect(sinResultado.body).toMatchObject({ code: 'REVERSAL_RESULT_INVALID' })
    expect(await prisma.providerEventLog.count({ where: { type: 'REVERSO_TERMINAL', venueId: f.venueId } })).toBe(0)
  })

  it('la fila nace PROCESSED y una vuelta del job de conciliación de Blumon no la toca', async () => {
    const folio = f.folio()
    await reportar(folio, SIN_RESPUESTA)
    const [antes] = await filas(folio)

    await vuelta(new BlumonWebhookReconciliationJob())

    const [despues] = await filas(folio)
    expect(despues).toEqual(antes)
    expect(despues.status).toBe('PROCESSED')
  })

  it('la forma de la respuesta: el 200 y el 409 pasan el analizador de la terminal (ReversoDelServidorHttp)', async () => {
    const folio = f.folio()

    const ok = await reportar(folio, REVERSADA)
    const conflicto = await reportar(folio, SIN_RESPUESTA)
    const ajeno = await reportar(folio, REVERSADA, { token: otro.token() })

    expect(acuseDeLaTerminal(ok.status, JSON.stringify(ok.body), folio)).toEqual({
      tipo: 'Guardado',
      estado: 'REVERSED',
      eventLogId: ok.body.eventLogId,
      paymentId: null,
    })
    expect(acuseDeLaTerminal(conflicto.status, JSON.stringify(conflicto.body), folio)).toEqual({
      tipo: 'Conflicto',
      estadoGuardado: 'REVERSED',
    })
    expect(acuseDeLaTerminal(ajeno.status, JSON.stringify(ajeno.body), folio)).toEqual({ tipo: 'NoEncontrado' })
  })
})
