/**
 * POS → TPV con el MOTOR propio (hz:4583764e:D4, D-5): el aviso de Blumon se ata a la solicitud de la tablet por NUESTRO folio, que la
 * terminal ligó antes de encender el lector. Contra Postgres real.
 *
 * Vetar: con un aprobado de Blumon de un folio ligado, los 10 s de silencio no dicen «no se cobró»; si consta el reverso de ese folio
 * (lo reportó la terminal o lo avisó Blumon), sí. Una solicitud que un aprobado volvió a apartar se suelta cuando su folio se reversa.
 *
 * Correr (base desechable): TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand \
 *   --testPathPattern cobroSimple.avisoDeBlumon --detectOpenHandles=false --ci
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { terminalIdentityKey } from '@/utils/terminalSerial'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { sendOpsAlert } from '@/services/alerts/opsAlert.service'
import { aprobadosDelMotorSql } from '@/services/tpv/avisoDelMotorSql'
import { exigir, exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.setTimeout(120_000)

const svc = terminalPaymentService as any
const SEG = 1000
const MIN = 60 * SEG

let f: NegocioDelMotor

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearNegocioDelMotor('pos-tpv')
})
beforeEach(() => jest.clearAllMocks())
afterEach(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiarEventos()
})
afterAll(() => f.destruir())

const hace = (ms: number) => new Date(Date.now() - ms)

/** La solicitud de la tablet por $20 (lo que cobra el aviso de prueba): sin respuesta desde hace 11 s, salvo que la prueba diga otra cosa. */
const solicitud = (cambios: Partial<Prisma.TerminalPaymentRequestUncheckedCreateInput> = {}) =>
  prisma.terminalPaymentRequest.create({
    data: {
      requestId: randomUUID(),
      venueId: f.venueId,
      terminalId: terminalIdentityKey(f.crudo),
      amountCents: 2000,
      tipCents: 0,
      status: 'UNKNOWN',
      noResponseAt: hace(11 * SEG),
      expiresAt: new Date(Date.now() + 5 * MIN),
      ...cambios,
    },
  })

/** Lo que hace la terminal antes del lector (`terminal:payment_attempt_opened`): su folio queda ligado a la solicitud. */
const ligar = async (requestId: string, folio = f.folio()) => {
  await prisma.terminalPaymentAttemptLink.create({
    data: { attemptId: folio, requestId, venueId: f.venueId, terminalId: terminalIdentityKey(f.crudo) },
  })
  return folio
}

const fila = (requestId: string) => exigir(prisma.terminalPaymentRequest.findUnique({ where: { requestId } }))
const cerrar = (requestId: string) => terminalPaymentService.cerrarSinRespuesta(requestId, f.venueId)
const NO_COBRADO = { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW', paymentId: null }
const REVERSADA = { descripcion: 'REVERSADA', operationNumber: 4321 }

describe('D-5 · un aprobado de Blumon frena el «no se cobró»', () => {
  it('aprobado de un folio ligado y la terminal muda: a los 10 s no dice «no cobrado» y la cuenta sigue apartada', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 8 * SEG })

    expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')
    expect(await fila(s.requestId)).toMatchObject({ status: 'UNKNOWN', paymentId: null })
  })

  it('un aviso sin código o un `10` (aprobado en parte) sin reverso también frenan', async () => {
    for (const codeResponse of [null, '10']) {
      const s = await solicitud()
      const folio = await ligar(s.requestId)
      await f.avisoDeVenta({ reference: folio, haceMs: 8 * SEG, codeResponse })

      expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')
    }
  })

  it('aprobado y reversado: «no cobrado», lo haya dicho la terminal o Blumon', async () => {
    const porLaTerminal = await solicitud()
    const folioA = await ligar(porLaTerminal.requestId)
    await f.avisoDeVenta({ reference: folioA, haceMs: 9 * SEG })
    await f.reporte(folioA, REVERSADA)

    const porBlumon = await solicitud()
    const folioB = await ligar(porBlumon.requestId)
    await f.avisoDeVenta({ reference: folioB, haceMs: 9 * SEG })
    await f.webhook({ reference: folioB, operationType: 'REVERSO', operationNumber: 77_001 })

    expect(await cerrar(porLaTerminal.requestId)).toBe('NO_COBRADO')
    expect(await cerrar(porBlumon.requestId)).toBe('NO_COBRADO')
    expect(await fila(porLaTerminal.requestId)).toMatchObject(NO_COBRADO)
    expect(await fila(porBlumon.requestId)).toMatchObject(NO_COBRADO)
  })

  it('el reverso llega después de los 10 s: la siguiente vuelta cierra «no cobrado»', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 8 * SEG })
    expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')

    await f.reporte(folio, REVERSADA)

    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
    expect(await fila(s.requestId)).toMatchObject(NO_COBRADO)
  })

  it('un reverso sin confirmar, uno que falló o un REVERSO rechazado de Blumon no quitan el freno', async () => {
    const sinConfirmar = await solicitud()
    const folioA = await ligar(sinConfirmar.requestId)
    await f.avisoDeVenta({ reference: folioA, haceMs: 9 * SEG })
    await f.reporte(folioA, { codigo: 'SIN_RESPUESTA', operationNumber: null })

    const fallido = await solicitud()
    const folioB = await ligar(fallido.requestId)
    await f.avisoDeVenta({ reference: folioB, haceMs: 9 * SEG })
    await f.reporte(folioB, { codigo: 'TX_013' })

    const rechazado = await solicitud()
    const folioC = await ligar(rechazado.requestId)
    await f.avisoDeVenta({ reference: folioC, haceMs: 9 * SEG })
    await f.webhook({ reference: folioC, operationType: 'REVERSO', operationNumber: 77_002, codeResponse: 'TX_009' })

    for (const s of [sinConfirmar, fallido, rechazado]) expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')
  })

  it('el aprobado de otra solicitud, o el de una venta del SDK (UUID con guiones), no frenan a ésta', async () => {
    const otra = await solicitud()
    await f.avisoDeVenta({ reference: await ligar(otra.requestId), haceMs: 8 * SEG })

    const s = await solicitud()
    await ligar(s.requestId)
    const delSdk = await solicitud()
    const uuid = await ligar(delSdk.requestId, randomUUID())
    await f.avisoDeVenta({ reference: uuid, haceMs: 8 * SEG })

    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
    expect(await cerrar(delSdk.requestId)).toBe('NO_COBRADO')
    expect(await cerrar(otra.requestId)).toBe('APROBADO_POR_REGISTRAR')
  })

  it('ya decía «no cobrado», llega el aprobado y la vuelve a apartar; con su reverso se suelta en la siguiente vuelta, sin alarma', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
    await f.avisoDeVenta({ reference: folio, haceMs: 0 })
    await svc.retenerLiberadasConSenalPositiva()
    expect(await fila(s.requestId)).toMatchObject({ status: 'TIMED_OUT', failureCode: 'BANK_APPROVED_AWAITING_PAYMENT' })
    jest.mocked(sendOpsAlert).mockClear()

    await f.reporte(folio, REVERSADA)
    await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 11 * SEG))

    expect(await fila(s.requestId)).toMatchObject(NO_COBRADO)
    expect(sendOpsAlert).not.toHaveBeenCalled()
  })

  it('…y sin reverso sigue apartada', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await cerrar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 0 })
    await svc.retenerLiberadasConSenalPositiva()

    await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 11 * SEG))

    expect(await fila(s.requestId)).toMatchObject({ status: 'TIMED_OUT', failureCode: 'BANK_APPROVED_AWAITING_PAYMENT' })
  })

  it('la búsqueda por folio usa su índice', async () => {
    const plan = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`
      return tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN ${aprobadosDelMotorSql(Prisma.sql`${f.folio()}`)}`
    })
    const texto = plan.map(l => l['QUERY PLAN']).join('\n')
    expect(texto.match(/ProviderEventLog_folio_del_motor_idx/g)?.length).toBeGreaterThanOrEqual(2)
  })
})
