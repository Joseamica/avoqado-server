/**
 * POS → TPV con el MOTOR propio (hz:4583764e:D4, D-5): el aviso de Blumon se ata a la solicitud de la tablet por NUESTRO folio, que la
 * terminal ligó antes de encender el lector. Contra Postgres real.
 *
 * Vetar: con un aprobado de Blumon de un folio ligado, los 10 s de silencio no dicen «no se cobró»; si consta el reverso de ese folio
 * (lo reportó la terminal o lo avisó Blumon), sí. Una solicitud que un aprobado volvió a apartar se suelta cuando su folio se reversa.
 * Cerrar: el rechazo de Blumon de TODOS los folios ligados dice «el banco rechazó», con el motivo.
 * Registrar: con la terminal muda, a los 90 s el aprobado queda registrado en su cuenta, con la cuenta de Blumon de esa terminal, y la
 * tablet lee «Cobrado»; si algo no cuadra no crea nada (a los 30 min nace su caso, como siempre). El método y el país los acredita la
 * terminal cuando vuelve, y con eso se calcula la comisión.
 * Deshacer: el reverso confirmado que llega tarde gana. Lo que registró el aviso se devuelve completo y se le avisa al dueño; lo que
 * registró o acreditó la terminal no se toca, y queda su caso.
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
import { conciliarAvisosDelMotor } from '@/services/tpv/avisoDelMotor'
import { issuePosRefund } from '@/services/storeCredit/storeCreditRefund.service'
import { settleDeferredTransactionCost } from '@/services/payments/deferredTransactionCost.service'
import * as reembolsos from '@/services/tpv/refund.tpv.service'
import { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano } from '@/services/moneyCases/casosDelVigilante'
import { recordFastPayment, recordOrderPayment } from '@/services/tpv/payment.tpv.service'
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

/** La sesión de socket de esa terminal. */
const tpv = () => ({ socketId: 'socket-motor', terminalId: `AVQD-${f.crudo}`, venueId: f.venueId, terminalPaymentExecutionVersion: 1 })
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

  it('una persona lo devolvió en Blumon y cerró su caso «Devuelto»: la cuenta se suelta; «Explicado» no la suelta', async () => {
    for (const [resolutionKind, queda] of [
      ['EXPLICADO', { status: 'TIMED_OUT', failureCode: 'BANK_APPROVED_AWAITING_PAYMENT' }],
      ['DEVUELTO', NO_COBRADO],
    ] as const) {
      const s = await solicitud()
      const folio = await ligar(s.requestId)
      await cerrar(s.requestId)
      const evento = await f.avisoDeVenta({ reference: folio, haceMs: 0 })
      await svc.retenerLiberadasConSenalPositiva()
      await prisma.moneyAnomaly.create({
        data: {
          category: CATEGORIA_BLUMON_HUERFANO,
          stripeEventId: llaveDeBlumonHuerfano(evento.id),
          venueId: f.venueId,
          expectedState: {},
          observedState: {},
          resolvedAt: new Date(),
          resolutionKind,
        },
      })

      await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 11 * SEG))

      expect(await fila(s.requestId)).toMatchObject(queda)
    }
  })

  it('si no se pueden soltar las reversadas, las vencidas se cierran igual', async () => {
    const s = await solicitud()
    await ligar(s.requestId)
    const original = prisma.$executeRaw
    const falla = jest
      .spyOn(prisma, '$executeRaw')
      .mockImplementation(((...a: Parameters<typeof original>) =>
        String(a[0]).includes('AUTO_RELEASED') ? Promise.reject(new Error('base ocupada')) : original.apply(prisma, a)) as never)
    try {
      await terminalPaymentService.cerrarSinRespuestaVencidas(new Date(Date.now() + 11 * SEG))
    } finally {
      falla.mockRestore()
    }
    expect(await fila(s.requestId)).toMatchObject(NO_COBRADO)
  })

  it('el correo de operación dice que se registra solo, no «conciliar a mano»', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await cerrar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 0 })
    await svc.retenerLiberadasConSenalPositiva()

    const correo = jest
      .mocked(sendOpsAlert)
      .mock.calls.map(([c]) => c.lines.join(' '))
      .find(l => l.includes(s.requestId))
    expect(correo).toContain('se registra solo')
    expect(correo).toContain('se le avisa al dueño')
    expect(correo).not.toContain('conciliar a mano')
  })

  it('…y si lo soltó el cajero, que nadie le avisa al dueño: hay que avisarle', async () => {
    const s = await solicitud({ status: 'FAILED', failureCode: 'OPERATOR_RECONCILED_NO_CHARGE' })
    const folio = await ligar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 0 })
    await svc.retenerLiberadasConSenalPositiva()

    const correo = jest
      .mocked(sendOpsAlert)
      .mock.calls.map(([c]) => c.lines.join(' '))
      .find(l => l.includes(s.requestId))
    expect(correo).toContain('se registra solo')
    expect(correo).not.toContain('se le avisa al dueño')
    expect(correo).toContain('Avísale al dueño')
  })

  it('la búsqueda por folio usa su índice', async () => {
    // Con miles de avisos y estadísticas al día, en una transacción que se deshace: con la tabla casi vacía el plan cambia solo.
    const DESHACER = new Error('deshacer')
    let texto = ''
    await prisma
      .$transaction(
        async tx => {
          await tx.$executeRaw`
            INSERT INTO "ProviderEventLog" ("id", "provider", "eventId", "type", "payload", "status", "createdAt")
            SELECT 'indice-' || n, 'PAYMENT_PROCESSOR', 'blumon-tpv-indice-' || n, 'VENTA',
              jsonb_build_object('reference', md5(n::text), 'codeResponse', '00'), 'PROCESSED', now()
            FROM generate_series(1, 5000) n`
          await tx.$executeRaw`ANALYZE "ProviderEventLog"`
          const plan = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>`EXPLAIN ${aprobadosDelMotorSql(Prisma.sql`${f.folio()}`)}`
          texto = plan.map(l => l['QUERY PLAN']).join('\n')
          throw DESHACER
        },
        { timeout: 30_000 },
      )
      .catch(e => {
        if (e !== DESHACER) throw e
      })
    expect(texto).toContain('ProviderEventLog_folio_del_motor_idx')
    expect(texto).not.toContain('Seq Scan on "ProviderEventLog"')
  })
})

describe('D-5 · el rechazo de Blumon cierra', () => {
  const rechazo = (reference: string, codeResponse = '51', cambios = {}) =>
    f.webhook({ reference, codeResponse, descriptionResponse: 'FONDOS INSUFICIENTES', ...cambios })

  it('rechazado el único folio: «el banco rechazó», con su motivo', async () => {
    const s = await solicitud()
    await rechazo(await ligar(s.requestId))

    expect(await cerrar(s.requestId)).toBe('BANK_DECLINED')
    const { status, failureCode, resultJson } = await fila(s.requestId)
    expect({ status, failureCode }).toEqual({ status: 'FAILED', failureCode: 'BANK_DECLINED' })
    expect(resultJson).toMatchObject({
      errorMessage: 'El banco rechazó este cobro. No tiene fondos suficientes. No se cobró nada: puedes volver a cobrar.',
      bankDeclined: { origen: 'BLUMON', descripcion: '51 FONDOS INSUFICIENTES' },
    })
  })

  it('rechazado A con B ligado y sin respuesta: no es «el banco rechazó»; rechazados los dos, sí', async () => {
    const s = await solicitud()
    await rechazo(await ligar(s.requestId))
    const b = await ligar(s.requestId)
    const conLosDos = await solicitud()
    await rechazo(await ligar(conLosDos.requestId))
    await rechazo(await ligar(conLosDos.requestId), '05')

    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
    expect(await cerrar(conLosDos.requestId)).toBe('BANK_DECLINED')
    expect(b).toHaveLength(32)
  })

  it('rechazado A y aprobado B: manda el aprobado', async () => {
    const s = await solicitud()
    await rechazo(await ligar(s.requestId))
    await f.avisoDeVenta({ reference: await ligar(s.requestId), haceMs: 5 * SEG })

    expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')
  })

  it.each([
    ['un REVERSO rechazado', '51', { operationType: 'REVERSO', operationNumber: 77_010 }],
    ['una DEVOLUCION rechazada', '51', { operationType: 'DEVOLUCION', operationNumber: 77_011 }],
    ['un `68` (el banco no contestó)', '68', {}],
    ['un `TX_009`', 'TX_009', {}],
  ])('%s no es un rechazo de la venta', async (_, codigo, cambios) => {
    const s = await solicitud()
    await rechazo(await ligar(s.requestId), codigo, cambios)

    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
  })
})

const cuentaDeLaTablet = (total = 15) =>
  prisma.order.create({
    data: {
      venueId: f.venueId,
      orderNumber: `POS-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: total,
      taxAmount: 0,
      total,
      createdById: f.cajeroId,
    },
    select: { id: true },
  })
const cobros = (folio: string) =>
  prisma.payment.findMany({ where: { venueId: f.venueId, OR: [{ referenceNumber: folio }, { idempotencyKey: folio }] } })
/** Lo que manda la terminal al volver, por la venta de $20 del aviso. */
const deLaTerminal = (requestId: string, folio: string, cambios = {}) =>
  ({
    venueId: f.venueId,
    amount: 2000,
    tip: 0,
    status: 'COMPLETED',
    method: 'DEBIT_CARD',
    source: 'AVOQADO_TPV',
    splitType: 'FULLPAYMENT',
    staffId: f.cajeroId,
    authorizationNumber: '123456',
    referenceNumber: folio,
    idempotencyKey: folio,
    merchantAccountId: f.merchantId,
    maskedPan: '411111******1234',
    cardBrand: 'VISA',
    entryMode: 'CONTACTLESS',
    currency: 'MXN',
    isInternational: false,
    paidProductsId: [],
    deviceSerialNumber: `AVQD-${f.crudo}`,
    authenticatedTerminalSerial: f.crudo,
    terminalPaymentRequestId: requestId,
    ...cambios,
  }) as any
/** Los avisos de campanita de un cobro, esperando a que haya `cuantos`: van fuera de la transacción. */
const avisosDe = async (entityId: string, cuantos: number) => {
  let avisos: { recipientId: string; message: string }[] = []
  for (let i = 0; i < 100 && avisos.length < cuantos; i++) {
    await new Promise(listo => setTimeout(listo, 50))
    avisos = await prisma.notification.findMany({ where: { venueId: f.venueId, entityId } })
  }
  return avisos
}
/** Una solicitud muda con el aprobado de su folio, que llegó hace `haceMs`. */
const aprobadoSinTerminal = async (haceMs = 91 * SEG, cambios = {}, aviso = {}) => {
  const s = await solicitud(cambios)
  const folio = await ligar(s.requestId)
  const evento = await f.avisoDeVenta({ reference: folio, haceMs, ...aviso })
  return { s, folio, evento }
}

describe('D-5 · el aprobado se registra aunque la terminal no vuelva', () => {
  it('a los 90 s: un solo cobro en su cuenta, con su propina, su autorización y su cuenta de Blumon; la tablet lee «Cobrado»', async () => {
    const cuenta = await cuentaDeLaTablet(15)
    const { s, folio, evento } = await aprobadoSinTerminal(91 * SEG, { orderId: cuenta.id, amountCents: 1500, tipCents: 500 })
    expect(await cerrar(s.requestId)).toBe('APROBADO_POR_REGISTRAR')

    expect(await conciliarAvisosDelMotor()).toMatchObject({ registrados: 1 })
    expect(await conciliarAvisosDelMotor()).toMatchObject({ registrados: 0 })

    const [pago, ...mas] = await cobros(folio)
    expect(mas).toHaveLength(0)
    expect(pago).toMatchObject({
      status: 'COMPLETED',
      orderId: cuenta.id,
      merchantAccountId: f.merchantId,
      terminalId: f.terminalId,
      terminalPaymentRequestId: s.requestId,
      referenceNumber: folio,
      idempotencyKey: folio,
      authorizationNumber: '123456',
    })
    expect([Number(pago.amount), Number(pago.tipAmount)]).toEqual([15, 5])
    expect(pago.processorData).toMatchObject({
      registradoVia: 'webhook',
      methodProvisional: true,
      pricing: { merchantAccountId: f.merchantId, slot: 'PRIMARY' },
    })
    expect(await fila(s.requestId)).toMatchObject({ status: 'COMPLETED', paymentId: pago.id, closedVia: 'webhook' })
    expect(await terminalPaymentService.getPaymentStatus(s.requestId, f.venueId)).toMatchObject({ outcome: 'CHARGED' })
    expect(await prisma.order.findUnique({ where: { id: cuenta.id } })).toMatchObject({ paymentStatus: 'PAID' })
    expect(await prisma.providerEventLog.findUnique({ where: { id: evento.id } })).toMatchObject({
      paymentId: pago.id,
      status: 'PROCESSED',
    })
  })

  it('despierta a la tablet que espera, una sola vez', async () => {
    const confirmar = jest.spyOn(terminalPaymentService, 'confirmFromWebhook')
    const { s, folio } = await aprobadoSinTerminal()
    await conciliarAvisosDelMotor()
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    expect(confirmar.mock.calls.map(([c]) => c)).toEqual([
      expect.objectContaining({ requestId: s.requestId, paymentId: pago.id, attemptId: folio, amountCents: 2000, tipCents: 0 }),
    ])
    confirmar.mockRestore()
  })

  it('antes de los 90 s todavía no: puede faltar su reverso', async () => {
    const { folio } = await aprobadoSinTerminal(80 * SEG)
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
  })

  it.each([
    ['con su reverso', {}, async (folio: string) => void (await f.reporte(folio, REVERSADA))],
    ['sin código', { codeResponse: null }, async () => undefined],
    ['aprobado en parte (`10`)', { codeResponse: '10' }, async () => undefined],
  ])('un aviso %s no crea nada', async (_, aviso, antes) => {
    const { folio } = await aprobadoSinTerminal(91 * SEG, {}, aviso)
    await antes(folio)
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
  })

  it.each([
    ['dijo «no se cobró»', { status: 'FAILED', failureCode: 'TPV_CONFIRMED_NO_CHARGE' }],
    ['aceptó la cancelación', { status: 'CANCELLED', cancelDisposition: 'ACCEPTED' }],
  ] as const)('si la terminal ya %s, no lo registra: a los 30 min queda su caso', async (_, cierre) => {
    const { folio, evento } = await aprobadoSinTerminal(31 * MIN, { ...cierre, resultJson: { outcomeEvidence: 'PRE_AUTHORIZATION' } })
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
    expect(await prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llaveDeBlumonHuerfano(evento.id) } })).toMatchObject({
      resolvedAt: null,
    })
  })

  // El aviso ganó: el «no» de la terminal ya no cierra la solicitud (hay un aprobado), pero queda en su sobre. Lo ve una persona.
  it.each([
    [
      'contesta «no se cobró»',
      (requestId: string) =>
        svc.handlePaymentResultFromSocket(
          { requestId, status: 'failed', outcomeEvidence: 'PRE_AUTHORIZATION', errorMessage: 'No se cobró' },
          tpv(),
        ),
    ],
    [
      'dice que el banco la rechazó',
      (requestId: string) =>
        svc.handlePaymentResultFromSocket(
          { requestId, status: 'failed', outcomeEvidence: 'PROCESSOR_DECLINED', errorMessage: 'Rechazada' },
          tpv(),
        ),
    ],
    ['acepta la cancelación', (requestId: string) => svc.handleCancelDispositionFromSocket({ requestId, disposition: 'ACCEPTED' }, tpv())],
  ])('el aviso llegó primero y la terminal %s: tampoco lo registra', async (_, contestar) => {
    const { s, folio, evento } = await aprobadoSinTerminal(31 * MIN, { status: 'SENT', noResponseAt: null })
    await contestar(s.requestId)
    const enOnceS = new Date(Date.now() + 11 * SEG)
    expect(await terminalPaymentService.cerrarSinRespuesta(s.requestId, f.venueId, enOnceS)).toBe('APROBADO_POR_REGISTRAR')

    await conciliarAvisosDelMotor()

    expect(await cobros(folio)).toHaveLength(0)
    expect(await fila(s.requestId)).toMatchObject({ status: 'UNKNOWN', paymentId: null })
    expect(await prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llaveDeBlumonHuerfano(evento.id) } })).toMatchObject({
      resolvedAt: null,
    })
  })

  it('por otro importe no crea nada', async () => {
    const { folio } = await aprobadoSinTerminal(91 * SEG, { amountCents: 2500 })
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
  })

  it('un aprobado sin solicitud de la tablet no crea nada (Pago rápido lo registra la terminal)', async () => {
    const folio = f.folio()
    await f.avisoDeVenta({ reference: folio, haceMs: 91 * SEG })
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
  })

  it('con la cuenta de otra sucursal no crea nada', async () => {
    const otro = await crearNegocioDelMotor('pos-tpv-otro')
    try {
      const { folio } = await aprobadoSinTerminal(91 * SEG, {}, { serial: otro.crudo })
      await conciliarAvisosDelMotor()
      expect(await cobros(folio)).toHaveLength(0)
    } finally {
      await otro.destruir()
    }
  })

  it('con una cuenta asignada sólo a la terminal, fuera de la configuración, sí; si dos cuentas activas traen esa serie, no', async () => {
    const virtual = await f.afiliacionVirtual()
    const una = await aprobadoSinTerminal(91 * SEG, {}, { serial: virtual.serial })
    await conciliarAvisosDelMotor()
    expect(await cobros(una.folio)).toMatchObject([{ merchantAccountId: virtual.merchantId }])

    const { providerId } = await exigir(prisma.merchantAccount.findUnique({ where: { id: virtual.merchantId } }))
    const gemela = await prisma.merchantAccount.create({
      data: { providerId, externalMerchantId: `gemela-${randomUUID()}`, credentialsEncrypted: {}, blumonSerialNumber: virtual.serial },
    })
    try {
      const dos = await aprobadoSinTerminal(91 * SEG, {}, { serial: virtual.serial })
      await conciliarAvisosDelMotor()
      expect(await cobros(dos.folio)).toHaveLength(0)
    } finally {
      await prisma.merchantAccount.delete({ where: { id: gemela.id } })
    }
  })

  it('si Blumon aprueba dos veces el mismo folio, se registra una', async () => {
    const { folio } = await aprobadoSinTerminal(95 * SEG)
    await f.avisoDeVenta({ reference: folio, haceMs: 92 * SEG })
    await conciliarAvisosDelMotor()
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(1)
  })

  it('con un cobro de ese folio en cualquier estado, ni crea ni vuelve a avisar', async () => {
    const confirmar = jest.spyOn(terminalPaymentService, 'confirmFromWebhook')
    const { folio } = await aprobadoSinTerminal()
    await f.pago(folio, { por: 'llave', status: 'PENDING' })
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(1)
    expect(confirmar).not.toHaveBeenCalled()
    confirmar.mockRestore()
  })

  it('la terminal registra al mismo tiempo: un solo cobro', async () => {
    const cuenta = await cuentaDeLaTablet(20)
    const { s, folio } = await aprobadoSinTerminal(91 * SEG, { orderId: cuenta.id })
    await Promise.all([
      conciliarAvisosDelMotor(),
      recordOrderPayment(f.venueId, cuenta.id, deLaTerminal(s.requestId, folio), f.cajeroId),
      conciliarAvisosDelMotor(),
    ])
    const pagos = await cobros(folio)
    expect(pagos).toHaveLength(1)
    expect(await fila(s.requestId)).toMatchObject({ status: 'COMPLETED', paymentId: pagos[0].id })
  })

  it('ya decía «no se cobró»: vuelve a «Cobrado» y se avisa al dueño y al gerente, no a la cajera', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
    await f.avisoDeVenta({ reference: folio, haceMs: 91 * SEG })

    await conciliarAvisosDelMotor()

    const [pago] = await cobros(folio)
    expect(await fila(s.requestId)).toMatchObject({ status: 'COMPLETED', paymentId: pago.id })
    const avisos = await avisosDe(pago.id, 2)
    expect(avisos.map(a => a.recipientId).sort()).toEqual([f.duenoId, f.gerenteId].sort())
    expect(avisos[0].message).toContain('$20.00')
  })

  it('ya decía «no se cobró» y el vigía la volvió a apartar: se registra igual y se avisa al dueño', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await cerrar(s.requestId)
    await f.avisoDeVenta({ reference: folio, haceMs: 91 * SEG })
    await svc.retenerLiberadasConSenalPositiva()
    expect(await fila(s.requestId)).toMatchObject({ failureCode: 'BANK_APPROVED_AWAITING_PAYMENT' })

    await conciliarAvisosDelMotor()

    const [pago] = await cobros(folio)
    expect(await fila(s.requestId)).toMatchObject({ status: 'COMPLETED', paymentId: pago.id })
    expect((await avisosDe(pago.id, 2)).map(a => a.recipientId).sort()).toEqual([f.duenoId, f.gerenteId].sort())
  })

  it('en la cuenta de una mesa, la terminal vuelve y lo registra: el mismo cobro, ya con débito', async () => {
    const cuenta = await cuentaDeLaTablet(20)
    const { s, folio } = await aprobadoSinTerminal(91 * SEG, { orderId: cuenta.id })
    await conciliarAvisosDelMotor()
    const [nacido] = await cobros(folio)

    await recordOrderPayment(f.venueId, cuenta.id, deLaTerminal(s.requestId, folio), f.cajeroId)

    const [pago, ...mas] = await cobros(folio)
    expect(mas).toHaveLength(0)
    expect(pago).toMatchObject({ id: nacido.id, method: 'DEBIT_CARD', cardBrand: 'VISA' })
    expect(await prisma.order.findUnique({ where: { id: cuenta.id } })).toMatchObject({ paymentStatus: 'PAID' })
  })

  it.each([
    ['la pagaron en efectivo', 40],
    ['la cancelaron', 20],
  ])('si mientras tanto %s, el aprobado es dinero real: se registra en su cuenta', async (caso, pagado) => {
    const cuenta = await cuentaDeLaTablet(20)
    const { s, folio } = await aprobadoSinTerminal(91 * SEG, { orderId: cuenta.id })
    if (caso === 'la cancelaron') await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED' } })
    else {
      const enEfectivo = { method: 'CASH', terminalPaymentRequestId: undefined, maskedPan: undefined, cardBrand: undefined }
      await recordOrderPayment(f.venueId, cuenta.id, deLaTerminal(s.requestId, f.folio(), enEfectivo), f.cajeroId)
    }

    await conciliarAvisosDelMotor()

    const [pago, ...mas] = await cobros(folio)
    expect(mas).toHaveLength(0)
    expect(pago).toMatchObject({ status: 'COMPLETED', orderId: cuenta.id })
    expect(await fila(s.requestId)).toMatchObject({ status: 'COMPLETED', paymentId: pago.id })
    expect(Number((await exigir(prisma.order.findUnique({ where: { id: cuenta.id } }))).paidAmount)).toBe(pagado)
  })

  it('la terminal vuelve y lo registra: el mismo cobro queda con débito, su comisión y su fecha de depósito', async () => {
    const desde = new Date('2025-01-01T00:00:00Z')
    const { providerId } = await exigir(prisma.merchantAccount.findUnique({ where: { id: f.merchantId } }))
    const tasas = { amexRate: 0.035, internationalRate: 0.045, includesTax: true, effectiveFrom: desde, active: true }
    await prisma.providerCostStructure.create({
      data: { providerId, merchantAccountId: f.merchantId, debitRate: 0.015, creditRate: 0.02, fixedCostPerTransaction: 0, ...tasas },
    })
    await prisma.venuePricingStructure.create({
      data: { venueId: f.venueId, accountType: 'PRIMARY', debitRate: 0.05, creditRate: 0.1, fixedFeePerTransaction: 0, ...tasas },
    })
    for (const cardType of ['DEBIT', 'CREDIT'] as const)
      await prisma.settlementConfiguration.create({
        data: {
          merchantAccountId: f.merchantId,
          cardType,
          settlementDays: 1,
          settlementDayType: 'CALENDAR_DAYS',
          cutoffTime: '23:00',
          cutoffTimezone: 'America/Mexico_City',
          effectiveFrom: desde,
        },
      })
    try {
      const { s, folio } = await aprobadoSinTerminal()
      await conciliarAvisosDelMotor()
      const [nacido] = await cobros(folio)
      expect(await prisma.transactionCost.count({ where: { paymentId: nacido.id } })).toBe(0)

      await recordFastPayment(f.venueId, deLaTerminal(s.requestId, folio, { installments: 3 }), f.cajeroId)

      const [pago, ...mas] = await cobros(folio)
      expect(mas).toHaveLength(0)
      // A cuántos meses fue tampoco lo sabe el aviso.
      expect(pago).toMatchObject({ id: nacido.id, method: 'DEBIT_CARD', cardBrand: 'VISA', processorData: { installments: 3 } })
      // El trabajador de efectos lo calcula en su vuelta; aquí se le pide la suya.
      const efecto = await exigir(prisma.paymentEffect.findFirst({ where: { paymentId: pago.id, kind: 'TRANSACTION_COST' } }))
      expect(await settleDeferredTransactionCost(pago.id, efecto.payload as Record<string, unknown>, new Date())).toBe(true)
      const costo = await exigir(prisma.transactionCost.findUnique({ where: { paymentId: pago.id } }))
      expect([costo.transactionType, Number(costo.venueRate), Number(costo.venueChargeAmount)]).toEqual(['DEBIT', 0.05, 1])
      const deposito = await exigir(prisma.venueTransaction.findUnique({ where: { paymentId: pago.id } }))
      expect(deposito.estimatedSettlementDate).not.toBeNull()
    } finally {
      await prisma.venuePricingStructure.deleteMany({ where: { venueId: f.venueId } })
      await prisma.providerCostStructure.deleteMany({ where: { merchantAccountId: f.merchantId } })
      await prisma.settlementConfiguration.deleteMany({ where: { merchantAccountId: f.merchantId } })
    }
  })
})

describe('el reverso confirmado que llega tarde gana', () => {
  const caso = (eventoId: string) => prisma.moneyAnomaly.findFirst({ where: { stripeEventId: llaveDeBlumonHuerfano(eventoId) } })
  const devoluciones = () => prisma.payment.findMany({ where: { venueId: f.venueId, type: 'REFUND' } })
  const avisosAlDueno = (pagoId: string) => prisma.notification.findMany({ where: { recipientId: f.duenoId, entityId: pagoId } })

  it.each([
    ['la terminal lo reporta', (folio: string) => f.reporte(folio, REVERSADA)],
    ['lo avisa Blumon', (folio: string) => f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 77_020 })],
  ])('ya registrado por el aviso y %s: se devuelve completo, una vez, y se le dice al dueño', async (_, reversar) => {
    const cuenta = await cuentaDeLaTablet(15)
    const { folio, evento } = await aprobadoSinTerminal(31 * MIN, { orderId: cuenta.id, amountCents: 1500, tipCents: 500 })
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    await reversar(folio)

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 1 })
    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })

    const [devolucion, ...mas] = await devoluciones()
    expect(mas).toHaveLength(0)
    expect([Number(devolucion.amount), Number(devolucion.tipAmount)]).toEqual([-15, -5])
    expect(devolucion).toMatchObject({
      idempotencyKey: expect.stringMatching(/^refund:/),
      referenceNumber: folio,
      processedById: f.duenoId,
      // Por este texto la reconoce «Para revisar» (`porRevisar/ventas.ts`): si cambia aquí, cambia allá.
      processorData: { refundReason: 'Blumon canceló el cobro' },
    })
    const avisos = await avisosAlDueno(pago.id)
    expect(avisos).toHaveLength(1)
    expect(avisos[0].message).toContain('Blumon canceló un cobro de $20.00')
    expect(await caso(evento.id)).toBeNull()
  })

  it('ya le habían devuelto una parte: sólo se devuelve lo que falta, una vez', async () => {
    const { folio } = await aprobadoSinTerminal(31 * MIN)
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    await reembolsos.recordRefund(
      f.venueId,
      {
        venueId: f.venueId,
        originalPaymentId: pago.id,
        amount: 500,
        reason: 'OTHER',
        authorizationNumber: '1',
        referenceNumber: '1',
        isPartialRefund: true,
        currency: 'MXN',
      },
      f.gerenteId,
    )
    await f.reporte(folio, REVERSADA)

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 1 })
    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })

    expect((await devoluciones()).map(d => Number(d.amount)).sort((a, b) => a - b)).toEqual([-15, -5])
    expect(await prisma.moneyAnomaly.count({ where: { venueId: f.venueId, resolvedAt: null } })).toBe(0)
  })

  // Lo devuelto sin pasar por el banco no baja lo que Blumon ya le regresó: el cliente se quedaría con las dos cosas.
  it.each([
    ['una parte', 500],
    ['todo', 2000],
  ])(
    'le habían pasado %s a saldo a favor: se anota todo lo que regresó el banco, el saldo queda bloqueado y se avisa',
    async (_, centavos) => {
      const elDeSiempre = f
      f = await crearNegocioDelMotor('pos-tpv-saldo') // la libreta de saldo a favor no se borra: este negocio se queda en la base desechable
      try {
        const clienta = await prisma.customer.create({
          data: { venueId: f.venueId, firstName: 'Ana', phone: `55${String(Math.floor(Math.random() * 100_000_000)).padStart(8, '0')}` },
        })
        const { folio } = await aprobadoSinTerminal(31 * MIN)
        await conciliarAvisosDelMotor()
        const [pago] = await cobros(folio)
        await issuePosRefund({
          venueId: f.venueId,
          paymentId: pago.id,
          amount: centavos,
          reason: 'RETURNED_GOODS',
          staffId: f.gerenteId,
          refundMethod: 'STORE_CREDIT',
          customerId: clienta.id,
          idempotencyKey: `saldo-${randomUUID().slice(0, 12)}`,
        })
        await f.reporte(folio, REVERSADA)

        expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 1 })
        expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })

        expect((await devoluciones()).map(d => Number(d.amount)).sort((a, b) => a - b)).toEqual([-20, -centavos / 100])
        expect(await prisma.giftCard.findMany({ where: { venueId: f.venueId } })).toMatchObject([{ status: 'BLOCKED' }])
        const anomalia = { category: 'GIFT_CARD_STORE_CREDIT_DOUBLE_REFUND', expectedState: { path: ['venueId'], equals: f.venueId } }
        expect(await prisma.moneyAnomaly.count({ where: anomalia })).toBe(1)
        expect(await avisosAlDueno(pago.id)).toHaveLength(1)
      } finally {
        await prisma.providerEventLog.deleteMany({ where: { venueId: f.venueId } })
        f = elDeSiempre
      }
    },
  )

  it.each(['CREDIT', 'DIFFERENCE'])('un Cambio había usado una parte (%s): también se anota todo lo que regresó el banco', async role => {
    const { folio } = await aprobadoSinTerminal(31 * MIN)
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    const { orderId, method, merchantAccountId } = pago
    // Lo que deja un Cambio en el cobro original: su REFUND marcado y el acumulado del cobro.
    await prisma.payment.create({
      data: {
        ...{ venueId: f.venueId, orderId, method, merchantAccountId, status: 'COMPLETED', type: 'REFUND' },
        ...{ amount: -5, tipAmount: 0, feePercentage: 0, feeAmount: 0, netAmount: -5 },
        processorData: { originalPaymentId: pago.id, exchange: { role, exchangeId: `cambio-${randomUUID()}` } },
      },
    })
    await prisma.payment.update({
      where: { id: pago.id },
      data: { processorData: { ...(pago.processorData as Prisma.JsonObject), refundedAmount: 5, refundedAmountCents: 500 } },
    })
    await f.reporte(folio, REVERSADA)

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 1 })
    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })

    expect((await devoluciones()).map(d => Number(d.amount)).sort((a, b) => a - b)).toEqual([-20, -5])
  })

  it('lo que el cliente se llevó no regresa al inventario', async () => {
    const categoria = await prisma.menuCategory.create({ data: { venueId: f.venueId, name: 'Motor', slug: `motor-${randomUUID()}` } })
    const producto = await prisma.product.create({
      data: {
        venueId: f.venueId,
        categoryId: categoria.id,
        sku: `motor-${randomUUID()}`,
        name: 'Blusa',
        price: 20,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        inventory: { create: { venueId: f.venueId, currentStock: 10 } },
      },
    })
    const cuenta = await cuentaDeLaTablet(20)
    await prisma.orderItem.create({
      data: { orderId: cuenta.id, productId: producto.id, productName: 'Blusa', quantity: 1, unitPrice: 20, taxAmount: 0, total: 20 },
    })
    const { folio } = await aprobadoSinTerminal(31 * MIN, { orderId: cuenta.id })
    await conciliarAvisosDelMotor()
    await f.reporte(folio, REVERSADA)

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 1 })

    expect(await prisma.inventoryPosting.count({ where: { orderId: cuenta.id, effectKind: 'CUSTOMER_RETURN' } })).toBe(0)
  })

  it('el reverso llega antes que el aviso: nunca se registra', async () => {
    const s = await solicitud()
    const folio = await ligar(s.requestId)
    await f.reporte(folio, REVERSADA)
    await f.avisoDeVenta({ reference: folio, haceMs: 91 * SEG })
    await conciliarAvisosDelMotor()
    expect(await cobros(folio)).toHaveLength(0)
    expect(await cerrar(s.requestId)).toBe('NO_COBRADO')
  })

  it.each([
    ['lo registró la terminal', false],
    ['lo registró el aviso y la terminal ya lo acreditó', true],
  ])('%s: no se toca, y a los 30 min queda su caso abierto con su negocio', async (_, antesElAviso) => {
    const { s, folio, evento } = await aprobadoSinTerminal(31 * MIN)
    if (antesElAviso) await conciliarAvisosDelMotor()
    await recordFastPayment(f.venueId, deLaTerminal(s.requestId, folio), f.cajeroId)
    await f.reporte(folio, REVERSADA)

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })
    await conciliarAvisosDelMotor()

    expect(await devoluciones()).toHaveLength(0)
    expect(await caso(evento.id)).toMatchObject({
      resolvedAt: null,
      venueId: f.venueId,
      expectedState: { motivo: expect.stringContaining('Blumon canceló este cobro y en Avoqado sigue registrado') },
    })
  })

  it('Blumon aprobó dos veces el folio y canceló una: no se devuelve (el reverso no dice cuál), quedan los dos casos', async () => {
    const { folio, evento } = await aprobadoSinTerminal(40 * MIN)
    await conciliarAvisosDelMotor()
    const segundo = await f.avisoDeVenta({ reference: folio, haceMs: 31 * MIN, operationNumber: 77_031 })
    await f.webhook({ reference: folio, operationType: 'REVERSO', operationNumber: 77_032 })

    expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })

    expect(await devoluciones()).toHaveLength(0)
    // Sin reporte de la terminal, el negocio del caso es el del pago.
    expect(await caso(evento.id)).toMatchObject({ resolvedAt: null, venueId: f.venueId })
    expect(await caso(segundo.id)).toMatchObject({ resolvedAt: null, observedState: { repetido: true } })
  })

  it('…y ese caso se cierra solo cuando alguien registra la devolución', async () => {
    const { s, folio, evento } = await aprobadoSinTerminal(31 * MIN)
    await recordFastPayment(f.venueId, deLaTerminal(s.requestId, folio), f.cajeroId)
    await f.reporte(folio, REVERSADA)
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    await reembolsos.recordRefund(
      f.venueId,
      {
        venueId: f.venueId,
        originalPaymentId: pago.id,
        amount: 2000,
        reason: 'OTHER',
        authorizationNumber: '1',
        referenceNumber: '1',
        isPartialRefund: false,
        currency: 'MXN',
      },
      f.gerenteId,
    )
    await conciliarAvisosDelMotor()
    expect(await caso(evento.id)).toMatchObject({ resolvedBy: 'SYSTEM', resolutionKind: 'DEVUELTO' })
  })

  it('si la devolución no se pudo guardar, no se avisa y queda su caso', async () => {
    const { folio, evento } = await aprobadoSinTerminal(31 * MIN)
    await conciliarAvisosDelMotor()
    const [pago] = await cobros(folio)
    await f.reporte(folio, REVERSADA)
    const falla = jest.spyOn(reembolsos, 'recordRefund').mockRejectedValue(new Error('base caída'))
    try {
      expect(await conciliarAvisosDelMotor()).toMatchObject({ deshechos: 0 })
    } finally {
      falla.mockRestore()
    }
    expect(await caso(evento.id)).toMatchObject({ resolvedAt: null })
    expect(await avisosAlDueno(pago.id)).toHaveLength(0)
  })
})
