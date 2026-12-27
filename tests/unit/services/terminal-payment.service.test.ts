/**
 * Terminal Payment Service — durable per-terminal payment lock + recovery (Slice 1)
 *
 * The lock is a durable TerminalPaymentRequest row whose partial UNIQUE index
 * (active statuses) is the per-terminal mutex. A concurrent second active
 * charge fails with P2002 → rejected fast with TerminalBusyError; the in-memory
 * Map is only the long-poll transport. Recovery: closeRow (CAS), the TPV REST
 * close, and the watchdog reconcile.
 *
 * 1. NEW FEATURE TESTS — DB-backed lock, replay, recovery
 * 2. REGRESSION TESTS — single charge, not-connected, independent terminals
 */

import { Prisma, TerminalPaymentRequestStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import {
  desenlaceCanonico,
  leerProcedencia,
  TERMINAL_ATTEMPT_LINK_VERSION,
  terminalPaymentService,
  UNPROVEN_NEGATIVE_WINDOW_MS,
} from '@/services/terminal-payment.service'
import AppError, {
  BadRequestError,
  OrderAlreadyPaidError,
  TerminalBusyError,
  TerminalPaymentAdmissionRetryError,
  TerminalUnavailableError,
} from '@/errors/AppError'

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getServer: jest.fn() },
  socketManager: { getServer: jest.fn() },
}))

jest.mock('@/communication/sockets/terminal-registry', () => {
  const normalizeTerminalId = (id: string) => id.replace(/^AVQD-/i, '').toLowerCase()
  return {
    normalizeTerminalId,
    terminalRegistry: {
      getTerminal: jest.fn(),
      getTerminalBySocketId: jest.fn(),
      getAllTerminalIds: jest.fn(() => []),
    },
  }
})

const prismaMock = prisma as any
const mockedGetServer = (socketManager as unknown as { getServer: jest.Mock }).getServer
const mockedGetTerminal = terminalRegistry.getTerminal as jest.Mock
const mockedGetTerminalBySocketId = terminalRegistry.getTerminalBySocketId as jest.Mock
const tpr = () => prismaMock.terminalPaymentRequest

const P2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
const flush = () => new Promise(resolve => setImmediate(resolve))

// Socket success references an already committed Payment. The real PostgreSQL
// suite exercises creation, transaction rollback and conflicting associations.
function committedRequests(payments: Record<string, string>) {
  tpr().findFirst.mockImplementation(async ({ where }: any) =>
    payments[where.requestId]
      ? {
          requestId: where.requestId,
          venueId: 'venue-1',
          status: 'COMPLETED',
          paymentId: payments[where.requestId],
          resultJson: null,
        }
      : null,
  )
}

/**
 * Codex r3 (P1-N2): los barridos (vencidas, UNKNOWN, liberadas) y la liberación manual cierran por `closeRowFromPaymentTx`
 * dentro de `prisma.$transaction` (el mock entrega el propio `prismaMock` como `tx`). Ese cierre RELEE la fila (`before`) y el
 * Payment con su procedencia, escribe la fila con CAS `paymentId: null` y ETIQUETA al Payment como ganador. Arma esas lecturas.
 */
function cierreComunCon(row: Record<string, unknown>, payment: Record<string, unknown>) {
  tpr().findFirst.mockResolvedValue(row)
  prismaMock.payment.findFirst.mockResolvedValue({
    processorData: {},
    terminalPaymentRequestId: null,
    orderId: row.orderId ?? null,
    source: 'TPV',
    amount: new Prisma.Decimal(100),
    tipAmount: new Prisma.Decimal(0),
    ...payment,
  })
  prismaMock.payment.updateMany.mockResolvedValue({ count: 1 })
}
/** La escritura del cierre común: CAS «todavía sin ganador» sobre la solicitud, y la etiqueta del ganador en el Payment. */
function cerradaPorElCierreComun(requestId: string, paymentId: string, data: Record<string, unknown> = {}) {
  expect(tpr().updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { requestId, venueId: 'venue-1', paymentId: null },
      data: expect.objectContaining({ status: 'COMPLETED', paymentId, ...data }),
    }),
  )
  expect(prismaMock.payment.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: paymentId, venueId: 'venue-1' },
      data: expect.objectContaining({
        terminalPaymentRequestId: requestId,
        processorData: expect.objectContaining({ terminalPaymentRequestId: requestId }),
      }),
    }),
  )
}

let emit: jest.Mock
let directEmit: jest.Mock

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    terminalId: 'T-DEFAULT',
    amountCents: 10000,
    venueId: 'venue-1',
    requestedBy: 'user-1',
    ...overrides,
  } as any
}

beforeEach(() => {
  jest.clearAllMocks()
  delete process.env.TERMINAL_PAYMENT_LOCK_ENABLED

  emit = jest.fn()
  directEmit = jest.fn((_event: string, payload: { requestId: string }, callback?: (error: null, response: unknown) => void) => {
    callback?.(null, { accepted: true, requestId: payload.requestId })
  })
  const directSocket = {
    emit: directEmit,
    timeout: jest.fn(() => ({ emit: directEmit })),
  }
  const io = {
    to: jest.fn(() => ({ emit })),
    sockets: { sockets: { get: jest.fn(() => directSocket) } },
  }
  mockedGetServer.mockReturnValue(io)

  mockedGetTerminal.mockImplementation((id: string) => {
    const normalized = id.replace(/^AVQD-/i, '').toLowerCase()
    return {
      socketId: `sock-${normalized}`,
      venueId: 'venue-1',
      terminalId: normalized,
      registeredAt: new Date(),
      lastHeartbeat: new Date(),
      terminalPaymentAckVersion: 1,
    }
  })
  mockedGetTerminalBySocketId.mockImplementation((socketId: string) => ({
    socketId,
    venueId: 'venue-1',
    terminalId: socketId.replace(/^sock-/, ''),
    registeredAt: new Date(),
    lastHeartbeat: new Date(),
    terminalPaymentAckVersion: 1,
  }))

  // Durable-row mock defaults: INSERT succeeds, nothing pre-existing, CAS updates 1 row.
  tpr().create.mockReset().mockResolvedValue({})
  tpr().findUnique.mockReset().mockResolvedValue(null)
  tpr().findFirst.mockReset().mockResolvedValue(null)
  tpr().findMany.mockReset().mockResolvedValue([])
  tpr().updateMany.mockReset().mockResolvedValue({ count: 1 })
  // Codex r1 (P1-A): `closeRow` enumera los vínculos de la solicitud ante TODO negativo; sin vínculos no consulta el veto bancario.
  // Sin este default el mock devolvía `undefined` y el `.map` caía al `catch` (UNKNOWN) — un camino distinto del real.
  prismaMock.terminalPaymentAttemptLink.findMany.mockReset().mockResolvedValue([])
  prismaMock.payment.findFirst.mockResolvedValue(null)
  prismaMock.order.findFirst.mockReset().mockResolvedValue({ paymentStatus: 'PENDING', orderNumber: 'TEST-ORDER' })
  // La procedencia de la entrega se graba con $executeRaw ANTES de emitir: 1 fila = grabada. (El mock global
  // resuelve 0, que el servicio lee —a propósito— como «no se pudo grabar» y entonces NO emite.)
  prismaMock.$executeRaw.mockReset().mockResolvedValue(1)
  prismaMock.activityLog.findFirst.mockReset().mockResolvedValue(null)
})

describe('leerProcedencia — qué dice la fila sobre sus entregas', () => {
  // Auditoría 11-sep (P3-4): filtrar las entradas malformadas convertía «hubo algo que no sé leer» en «nunca se
  // entregó» ([]), que es justo lo que autoriza a la sonda a liberar y al replay a reenviar. Lo que no se sabe leer
  // es procedencia DESCONOCIDA (null), igual que una fila anterior a la columna.
  const valida = {
    protocol: 'DURABLE',
    ackVersion: 1,
    cancelDispositionVersion: 1,
    probeVersion: 1,
    socketId: 's',
    at: '2026-09-11T10:00:00.000Z',
    replay: false,
  }
  it('sin columna, sin objeto o sin arreglo ⇒ desconocida', () => {
    expect(leerProcedencia(null)).toBeNull()
    expect(leerProcedencia('x')).toBeNull()
    expect(leerProcedencia({})).toBeNull()
    expect(leerProcedencia({ deliveries: 'x' })).toBeNull()
  })
  it('arreglo vacío ⇒ nunca entregada; entradas válidas ⇒ se devuelven tal cual', () => {
    expect(leerProcedencia({ deliveries: [] })).toEqual([])
    expect(leerProcedencia({ deliveries: [valida, { ...valida, protocol: 'LEGACY', ackVersion: 0 }] })).toHaveLength(2)
  })
  it('una sola entrada malformada o con protocolo desconocido vuelve DESCONOCIDA toda la procedencia', () => {
    expect(leerProcedencia({ deliveries: [{ foo: 1 }] })).toBeNull()
    expect(leerProcedencia({ deliveries: [valida, null] })).toBeNull()
    expect(leerProcedencia({ deliveries: [{ ...valida, protocol: 'OTRO' }] })).toBeNull()
  })
})

describe('TerminalPaymentService — durable per-terminal lock (Slice 1)', () => {
  it.each(['ACK_TIMEOUT', 'ACK_REJECTED'])('legacy FAILED %s is UNKNOWN on recovery GET', async failureCode => {
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-OLD',
      venueId: 'venue-1',
      terminalId: 't-default',
      status: 'FAILED',
      failureCode,
      paymentId: null,
      amountCents: 10000,
      tipCents: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    expect(await terminalPaymentService.getPaymentStatus('REQ-OLD', 'venue-1')).toMatchObject({ status: 'UNKNOWN' })
  })

  it('a cancelled socket result cannot contradict an already committed payment in the HTTP response', async () => {
    const pending = terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'REQ-RACE' }))
    await flush()
    tpr().findFirst.mockResolvedValue({ requestId: 'REQ-RACE', status: 'COMPLETED', paymentId: 'pay-committed', resultJson: null })
    tpr().updateMany.mockResolvedValue({ count: 0 })
    // Codex r2 (P1-A): el negativo se escribe con un UPDATE crudo condicional bajo candado; 0 filas = la fila ya no es la leída.
    prismaMock.$executeRaw.mockResolvedValue(0)
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-RACE', status: 'cancelled' },
      { terminalId: 't-default', venueId: 'venue-1', socketId: 'sock-t-default' },
    )
    expect(await pending).toMatchObject({ status: 'success', paymentId: 'pay-committed' })
  })

  it('a result whose durable close failed stays uncertain in the HTTP response', async () => {
    const pending = terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'REQ-DB-FAIL' }))
    await flush()
    tpr().findFirst.mockResolvedValue({ requestId: 'REQ-DB-FAIL' })
    tpr().updateMany.mockRejectedValue(new Error('database offline'))
    prismaMock.$executeRaw.mockRejectedValue(new Error('database offline')) // Codex r2 (P1-A): la escritura del negativo es cruda
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-DB-FAIL', status: 'cancelled' },
      { terminalId: 't-default', venueId: 'venue-1', socketId: 'sock-t-default' },
    )
    expect(await pending).toMatchObject({ status: 'timeout' })
  })

  it('a cancellation without a request identity never reaches the native terminal', async () => {
    expect(await terminalPaymentService.cancelPayment('t-default', undefined, undefined, 'venue-1')).toEqual({
      cancelIntent: 'MISSING_REQUEST_ID',
      cancelEmitted: false,
      payment: null,
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['ACK_TIMEOUT', 'ACK_REJECTED'])('legacy FAILED %s replays uncertainty instead of permitting a charge', async failureCode => {
    tpr().create.mockRejectedValueOnce(P2002)
    tpr().findFirst.mockResolvedValueOnce({
      venueId: 'venue-1',
      terminalId: 't-default',
      tipCents: 0,
      orderId: null,
      requestId: 'REQ-LEGACY-ACK',
      status: 'FAILED',
      failureCode,
      paymentId: null,
      resultJson: { requestId: 'REQ-LEGACY-ACK', status: 'failed', errorMessage: 'No se inició ningún cargo' },
      amountCents: 10000,
      createdAt: new Date(),
    })
    expect(await terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'REQ-LEGACY-ACK' }))).toMatchObject({
      status: 'timeout',
    })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('cancel cannot emit or unblock a different terminal request when its scoped CAS matched nothing', async () => {
    tpr().updateMany.mockResolvedValueOnce({ count: 0 })
    expect(await terminalPaymentService.cancelPayment('t-foreign', 'REQ-OTHER', undefined, 'venue-1')).toEqual({
      cancelIntent: 'NOT_FOUND',
      cancelEmitted: false,
      payment: null,
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it('committed Payment beats an older cancelled resultJson during idempotent replay', async () => {
    tpr().create.mockRejectedValueOnce(P2002)
    tpr().findFirst.mockResolvedValueOnce({
      venueId: 'venue-1',
      terminalId: 't-default',
      tipCents: 0,
      orderId: null,
      requestId: 'REQ-MONEY',
      status: 'COMPLETED',
      paymentId: 'pay-committed',
      resultJson: { requestId: 'REQ-MONEY', status: 'cancelled' },
      amountCents: 10000,
      createdAt: new Date(),
    })
    expect(await terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'REQ-MONEY' }))).toMatchObject({
      status: 'success',
      paymentId: 'pay-committed',
    })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('Cobro simple · S1: un `timeout` de la terminal entra a «sin respuesta» (UNKNOWN + noResponseAt) y programa el cierre de 10 s', async () => {
    const pending = terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'REQ-UNKNOWN-RESULT' }))
    await flush()
    prismaMock.$executeRaw.mockResolvedValueOnce(1)
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-UNKNOWN-RESULT', status: 'timeout' })
    await pending
    await flush()
    const entrada = prismaMock.$executeRaw.mock.calls.find((c: unknown[]) => (c[0] as string[]).join('?').includes('"noResponseAt" = COALESCE'))
    expect(entrada).toBeDefined()
    // El sobre conserva lo que dijo la terminal (`terminalResult`) y la causa.
    expect(JSON.stringify(entrada)).toContain('terminalResult')
    expect(JSON.stringify(entrada)).toContain('NO_RESPONSE')
    expect(tpr().updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'TIMED_OUT' }) }))
    const cierres = (terminalPaymentService as any).cierresSinRespuesta as Map<string, NodeJS.Timeout>
    expect(cierres.has('REQ-UNKNOWN-RESULT')).toBe(true)
    clearTimeout(cierres.get('REQ-UNKNOWN-RESULT')!)
    cierres.delete('REQ-UNKNOWN-RESULT')
  })

  it('cancel intent is durable before the terminal can synchronously acknowledge it', async () => {
    let persisted = false
    tpr().updateMany.mockImplementation(async ({ data }: any) => {
      if (data.status === 'CANCEL_REQUESTED') persisted = true
      return { count: 1 }
    })
    emit.mockImplementation(() => {
      expect(persisted).toBe(true)
    })
    await terminalPaymentService.cancelPayment('T-CANCEL', 'REQ-CANCEL-ORDER', undefined, 'venue-1')
  })

  it('cancel admission refused by the terminal persists ACTIVE without a financial close', async () => {
    tpr().findFirst.mockResolvedValueOnce({ id: 'row-active', requestId: 'REQ-ACTIVE', status: 'CANCEL_REQUESTED' })
    const accepted = await (terminalPaymentService as any).handleCancelDispositionFromSocket(
      { requestId: 'REQ-ACTIVE', disposition: 'ACTIVE' },
      { socketId: 'socket-1', terminalId: 'T-ACTIVE', venueId: 'venue-1' },
    )
    expect(accepted).toBe(true)
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId: 'REQ-ACTIVE', venueId: 'venue-1', terminalId: 't-active' }),
        data: expect.objectContaining({ cancelDisposition: 'ACTIVE' }),
      }),
    )
    expect((tpr().updateMany as jest.Mock).mock.calls.some(([arg]) => ['CANCELLED', 'FAILED'].includes(arg.data.status))).toBe(false)
  })

  it('another terminal cannot report cancellation disposition for someone else’s charge', async () => {
    tpr().findFirst.mockResolvedValueOnce(null)
    expect(
      await (terminalPaymentService as any).handleCancelDispositionFromSocket(
        { requestId: 'REQ-FOREIGN', disposition: 'ACCEPTED' },
        { socketId: 'attacker', terminalId: 'attacker', venueId: 'venue-2' },
      ),
    ).toBe(false)
    expect(tpr().updateMany).not.toHaveBeenCalled()
  })

  it('a confirmed pre-execution cancellation goes through the vetted negative writer (CANCELLED/ACCEPTED, with the money vetoes)', async () => {
    // Codex S1 r3 (R3-2): ya no es un `updateMany` sin vetos; el CAS real contra Postgres está en `cobroSimple.elAprobadoManda`.
    tpr().findFirst.mockResolvedValueOnce({ id: 'row-accepted', requestId: 'REQ-ACCEPTED', status: 'CANCEL_REQUESTED' })
    const escritor = jest
      .spyOn(terminalPaymentService as any, 'cerrarConNegativo')
      .mockResolvedValue({ requestId: 'REQ-ACCEPTED', status: 'cancelled' })
    try {
      expect(
        await (terminalPaymentService as any).handleCancelDispositionFromSocket(
          { requestId: 'REQ-ACCEPTED', disposition: 'ACCEPTED' },
          { socketId: 'socket', terminalId: 't-accepted', venueId: 'venue-1' },
        ),
      ).toBe(true)
      expect(escritor).toHaveBeenCalledWith('REQ-ACCEPTED', 'venue-1', expect.objectContaining({ status: 'cancelled' }), { acreditado: true })
      expect(tpr().updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'CANCELLED' }) }))
    } finally {
      escritor.mockRestore()
    }
  })

  it('rejects a second concurrent charge during physical admission with a busy error naming the blocker (and leaves its tombstone)', async () => {
    // El bloqueador se ve BAJO el candado de la terminal: la decisión es el rechazo, no un choque del índice.
    tpr()
      .findFirst.mockResolvedValueOnce(null) // my requestId not in table
      .mockResolvedValueOnce({
        requestId: 'REQ-A',
        venueId: 'venue-1',
        amountCents: 35000,
        senderDevice: 'iPad Caja 1',
        createdAt: new Date(Date.now() - 12_000),
        status: 'PENDING',
      })

    let busy: any
    try {
      await terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-LOCK', requestId: 'REQ-B' }))
      throw new Error('expected TerminalBusyError')
    } catch (e) {
      busy = e
    }

    expect(busy).toBeInstanceOf(TerminalBusyError)
    expect(busy.code).toBe('TERMINAL_BUSY')
    expect(busy.details.blockingRequest.requestId).toBe('REQ-A')
    expect(busy.details.blockingRequest.amountCents).toBe(35000)
    expect(busy.details.blockingRequest.senderDevice).toBe('iPad Caja 1')
    expect(busy.details.requestId).toBe('REQ-B') // correlación: el POS sabe que ESTE cobro no se creó
    // La ÚNICA escritura es la LÁPIDA (FAILED, fuera de la ranura): nunca una fila que ocupe la terminal.
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({
      requestId: 'REQ-B',
      terminalId: 't-lock',
      status: 'FAILED',
      failureCode: 'REJECTED_TERMINAL_BUSY',
      deliveryProvenance: { deliveries: [] },
      resultJson: { httpStatus: 409, code: 'TERMINAL_BUSY', message: busy.message, details: busy.details },
    })
    expect(directEmit).not.toHaveBeenCalled() // never reached the terminal
  })

  it('idempotent replay: same requestId on an already-COMPLETED row returns the stored result, no re-emit', async () => {
    tpr().create.mockRejectedValueOnce(P2002)
    tpr().findFirst.mockResolvedValueOnce({
      venueId: 'venue-1',
      terminalId: 't-replay',
      tipCents: 0,
      orderId: null,
      requestId: 'REQ-A',
      status: 'COMPLETED',
      paymentId: 'pay-1',
      resultJson: { requestId: 'REQ-A', status: 'success', paymentId: 'pay-1' },
      amountCents: 10000,
      createdAt: new Date(),
    })

    const result = await terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-REPLAY', requestId: 'REQ-A' }))
    expect(result.status).toBe('success')
    expect(result.paymentId).toBe('pay-1')
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('same requestId still in flight replays uncertainty without a negative response or second emit', async () => {
    tpr().create.mockRejectedValueOnce(P2002)
    tpr().findFirst.mockResolvedValueOnce({
      venueId: 'venue-1',
      terminalId: 't-dup',
      tipCents: 0,
      orderId: null,
      requestId: 'REQ-A',
      status: 'PENDING',
      amountCents: 10000,
      senderDevice: null,
      createdAt: new Date(),
    })

    await expect(
      terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-DUP', requestId: 'REQ-A' })),
    ).resolves.toMatchObject({ status: 'timeout' })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('happy path: INSERT succeeds → emits → recorded payment produces the canonical result', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-OK', requestId: 'REQ-1' }))
    // give the async create a tick, then assert the emit happened
    await flush()
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-1' }),
      expect.any(Function),
    )

    committedRequests({ 'REQ-1': 'pay-9' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-1', status: 'success', paymentId: 'pay-9' })
    const result = await p1
    expect(result.status).toBe('success')

    await flush() // let the fire-and-forget closeRow run
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId: 'REQ-1', status: 'COMPLETED', paymentId: 'pay-9' }),
      }),
    )
  })

  it('persiste el contrato completo antes de entregar: vendedor, rating y omisión de review', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({
        terminalId: 'T-CONTRACT',
        requestId: 'REQ-CONTRACT',
        processedByStaffId: 'staff-pos',
        rating: 5,
        skipReview: true,
      }),
    )
    await flush()

    expect(tpr().create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          processedByStaffId: 'staff-pos',
          rating: 5,
          skipReview: true,
        }),
      }),
    )

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-CONTRACT', status: 'cancelled' })
    await p1
  })

  it('sólo marca SENT y renueva expiración después del ACK durable de la TPV', async () => {
    const before = Date.now()
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-ACK', requestId: 'REQ-ACK' }))
    await flush()

    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-ACK' }),
      expect.any(Function),
    )
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId: 'REQ-ACK', venueId: 'venue-1', status: 'PENDING' }),
        data: expect.objectContaining({
          status: 'SENT',
          acknowledgedAt: expect.any(Date),
          expiresAt: expect.any(Date),
        }),
      }),
    )
    const ackUpdate = (tpr().updateMany as jest.Mock).mock.calls.find(call => call[0]?.data?.status === 'SENT')?.[0]
    expect(ackUpdate.data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 299_000)

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-ACK', status: 'cancelled' })
    await p1
  })

  it('Cobro simple · S1: un ACK perdido entra a «sin respuesta» (ACK_TIMEOUT), manda el cancel y el POS SIGUE esperando el cierre', async () => {
    directEmit.mockImplementationOnce((_event: string, _payload: unknown, callback: (error: Error) => void) =>
      callback(new Error('operation has timed out')),
    )
    prismaMock.$executeRaw.mockResolvedValue(1)
    let resuelto = false
    const p = terminalPaymentService
      .sendPaymentToTerminal(baseRequest({ terminalId: 'T-NO-ACK', requestId: 'REQ-NO-ACK' }))
      .then(r => ((resuelto = true), r))
    await flush()
    await flush()
    const entrada = prismaMock.$executeRaw.mock.calls.find((c: unknown[]) => (c[0] as string[]).join('?').includes('"noResponseAt" = COALESCE'))
    expect(JSON.stringify(entrada)).toContain('ACK_TIMEOUT')
    expect(resuelto).toBe(false)
    const esperas = (terminalPaymentService as any).pendingPayments as Map<string, { resolve: (r: unknown) => void; timeout: NodeJS.Timeout }>
    const espera = esperas.get('REQ-NO-ACK')!
    expect(espera).toBeDefined()
    const cierres = (terminalPaymentService as any).cierresSinRespuesta as Map<string, NodeJS.Timeout>
    expect(cierres.has('REQ-NO-ACK')).toBe(true)
    clearTimeout(cierres.get('REQ-NO-ACK')!)
    cierres.delete('REQ-NO-ACK')
    clearTimeout(espera.timeout)
    esperas.delete('REQ-NO-ACK')
    espera.resolve({ requestId: 'REQ-NO-ACK', status: 'failed' })
    await p
    prismaMock.$executeRaw.mockResolvedValue(0)
  })

  it('una TPV publicada sin capacidad ACK conserva la entrega única compatible', async () => {
    mockedGetTerminal.mockReturnValueOnce({
      socketId: 'sock-t-legacy',
      venueId: 'venue-1',
      terminalId: 't-legacy',
      registeredAt: new Date(),
      lastHeartbeat: new Date(),
    })

    const pending = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-LEGACY', requestId: 'REQ-LEGACY' }))
    await flush()

    expect(directEmit).toHaveBeenCalledWith('terminal:payment_request', expect.objectContaining({ requestId: 'REQ-LEGACY' }))
    expect(directEmit).toHaveBeenCalledTimes(1)

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-LEGACY', status: 'cancelled' })
    await pending
  })

  it('rechaza un resultado cuyo socket no corresponde a la terminal y venue de la solicitud', async () => {
    tpr().findFirst.mockResolvedValueOnce(null)

    const handled = await (terminalPaymentService as any).handlePaymentResultFromSocket(
      { requestId: 'REQ-FOREIGN', status: 'success', paymentId: 'pay-foreign' },
      { socketId: 'sock-attacker', terminalId: 'attacker', venueId: 'venue-2' },
    )

    expect(handled).toBe(false)
    expect(tpr().findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId: 'REQ-FOREIGN', terminalId: 'attacker', venueId: 'venue-2' }),
      }),
    )
    expect(tpr().updateMany).not.toHaveBeenCalled()
  })

  it('acepta el resultado sólo desde el socket registrado para esa solicitud', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-AUTH', requestId: 'REQ-AUTH' }))
    await flush()
    committedRequests({ 'REQ-AUTH': 'pay-auth' })

    const handled = await (terminalPaymentService as any).handlePaymentResultFromSocket(
      { requestId: 'REQ-AUTH', status: 'success', paymentId: 'pay-auth' },
      { socketId: 'sock-t-auth', terminalId: 't-auth', venueId: 'venue-1' },
    )

    expect(handled).toBe(true)
    expect((await p1).paymentId).toBe('pay-auth')
  })

  it('al reconectar reentrega una solicitud fresca SENT, nunca una expirada', async () => {
    tpr().findMany.mockResolvedValueOnce([
      {
        requestId: 'REQ-RECONNECT',
        terminalId: 't-reconnect',
        venueId: 'venue-1',
        status: 'SENT',
        amountCents: 10000,
        tipCents: 500,
        rating: 5,
        skipReview: true,
        orderId: null,
        senderDevice: 'iPad',
        processedByStaffId: 'staff-pos',
        expiresAt: new Date(Date.now() + 60_000),
        // Una SENT fue ACK-eada por un socket durable: su procedencia lo dice, y es lo que autoriza el replay.
        deliveryProvenance: {
          deliveries: [{ protocol: 'DURABLE', ackVersion: 1, socketId: 'sock-old', at: new Date().toISOString(), replay: false }],
        },
      },
    ])

    await (terminalPaymentService as any).replayPendingForTerminal('T-RECONNECT', 'venue-1', 'sock-t-reconnect')

    expect(tpr().findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          terminalId: 't-reconnect',
          venueId: 'venue-1',
          OR: [{ expiresAt: { gt: expect.any(Date) } }, { status: 'CANCEL_REQUESTED' }],
        }),
      }),
    )
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-RECONNECT', processedByStaffId: 'staff-pos' }),
      expect.any(Function),
    )
  })

  // Checkpoint 2 · N0 (Codex sobre el diseño v1, 16-sep): la capacidad del servidor viaja EN la solicitud, en los DOS payloads.
  // La TPV sólo espera el ACK del vínculo (S1) si la solicitud que está cobrando trae la bandera; contra un servidor anterior —o una
  // solicitud reentregada por uno— no espera nada. Aditivo: ningún campo desaparece.
  it('N0 · la entrega fresca lleva `attemptLinkVersion: 1` además de todos los campos de siempre', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-OK', requestId: 'REQ-N0' }))
    await flush()
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({
        requestId: 'REQ-N0',
        amountCents: expect.any(Number),
        tipCents: expect.any(Number),
        venueId: expect.any(String),
        timestamp: expect.any(String),
        attemptLinkVersion: TERMINAL_ATTEMPT_LINK_VERSION,
      }),
      expect.any(Function),
    )
    expect(TERMINAL_ATTEMPT_LINK_VERSION).toBe(1)
    committedRequests({ 'REQ-N0': 'pay-n0' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-N0', status: 'success', paymentId: 'pay-n0' })
    await p1
  })

  it('N0 · el replay al reconectar lleva la MISMA bandera, conservando la restricción de procedencia durable', async () => {
    tpr().findMany.mockResolvedValueOnce([
      {
        requestId: 'REQ-N0-REPLAY',
        terminalId: 't-reconnect',
        venueId: 'venue-1',
        status: 'SENT',
        amountCents: 10000,
        tipCents: 0,
        rating: null,
        skipReview: true,
        orderId: null,
        senderDevice: 'iPad',
        processedByStaffId: 'staff-pos',
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: {
          deliveries: [{ protocol: 'DURABLE', ackVersion: 1, socketId: 'sock-old', at: new Date().toISOString(), replay: false }],
        },
      },
    ])
    await (terminalPaymentService as any).replayPendingForTerminal('T-RECONNECT', 'venue-1', 'sock-t-reconnect')
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-N0-REPLAY', attemptLinkVersion: TERMINAL_ATTEMPT_LINK_VERSION }),
      expect.any(Function),
    )
  })

  it('al reconectar NO reentrega una fila de procedencia desconocida ni una entregada a un socket legacy', async () => {
    // Codex 11-sep (3): la fila pudo llegar a una app SIN bandeja; reentregarla a una bandeja que no la conoce la ejecuta otra vez.
    tpr().findMany.mockResolvedValueOnce([
      {
        requestId: 'REQ-SIN-PROCEDENCIA',
        id: 'row-1',
        terminalId: 't-reconnect',
        venueId: 'venue-1',
        status: 'SENT',
        amountCents: 10000,
        tipCents: 0,
        orderId: null,
        expiresAt: new Date(Date.now() + 60_000),
      },
      {
        requestId: 'REQ-LEGACY',
        id: 'row-2',
        terminalId: 't-reconnect',
        venueId: 'venue-1',
        status: 'PENDING',
        amountCents: 10000,
        tipCents: 0,
        orderId: null,
        expiresAt: new Date(Date.now() + 60_000),
        deliveryProvenance: {
          deliveries: [{ protocol: 'LEGACY', ackVersion: 0, socketId: 'sock-old', at: new Date().toISOString(), replay: false }],
        },
      },
    ])

    await (terminalPaymentService as any).replayPendingForTerminal('T-RECONNECT', 'venue-1', 'sock-t-reconnect')

    expect(directEmit).not.toHaveBeenCalled()
    expect(prismaMock.$executeRaw).not.toHaveBeenCalled()
  })

  it('a legacy rollback flag cannot bypass the durable authorization barrier', async () => {
    process.env.TERMINAL_PAYMENT_LOCK_ENABLED = 'false'
    // La barrera es el candado de la terminal + el bloqueador visto BAJO él (ya no un choque del índice, que el
    // flujo viejo simulaba con un P2002 en el `create` del cobro). Con el flag puesto, igual rechaza y no emite.
    tpr().findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      requestId: 'REQ-A',
      amountCents: 10000,
      senderDevice: null,
      createdAt: new Date(),
      status: 'PENDING',
    })
    const result = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-FLAG', requestId: 'REQ-B' }))
    const settled = result.then(
      value => value,
      error => error,
    )
    await flush()
    const emitted = directEmit.mock.calls.length
    if (emitted) terminalPaymentService.handlePaymentResult({ requestId: 'REQ-B', status: 'timeout' })
    expect(await settled).toBeInstanceOf(TerminalBusyError)
    expect(emitted).toBe(0)
    // Ninguna fila que ocupe la terminal: la única escritura es la lápida del rechazo.
    for (const [{ data }] of tpr().create.mock.calls)
      expect(data).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_TERMINAL_BUSY' })
  })

  it('isTerminalBusy / getBusyTerminalIds read the durable rows', async () => {
    tpr().findFirst.mockResolvedValueOnce({ id: 'x' })
    expect(await terminalPaymentService.isTerminalBusy('AVQD-ABC', 'venue-1')).toBe(true)
    tpr().findFirst.mockResolvedValueOnce(null)
    expect(await terminalPaymentService.isTerminalBusy('AVQD-ABC', 'venue-1')).toBe(false)

    tpr().groupBy.mockResolvedValueOnce([{ terminalId: 'a' }, { terminalId: 'b' }])
    const set = await terminalPaymentService.getBusyTerminalIds('venue-1', ['a', 'b'])
    expect(set).toEqual(new Set(['a', 'b']))
  })

  it('cancelPayment marks the row CANCEL_REQUESTED (holds slot) and resolves the long-poll', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-CANCEL', requestId: 'REQ-C' }))
    await flush()

    await terminalPaymentService.cancelPayment('T-CANCEL', 'REQ-C', undefined, 'venue-1')
    const result = await p1
    expect(result.status).toBe('timeout')
    // La marca deja que el controlador baje el log a info sin cambiar el 504 (3-oct-2026).
    expect(result.cancelRequested).toBe(true)
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCEL_REQUESTED' }) }),
    )
  })

  it('cancelPayment scopes the row write by venueId (a requestId alone cannot touch another venue)', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-SCOPE', requestId: 'REQ-S1' }))
    await flush()

    await terminalPaymentService.cancelPayment('T-SCOPE', 'REQ-S1', 'user cancel', 'venue-1')

    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId: 'REQ-S1', venueId: 'venue-1' }),
        data: expect.objectContaining({ status: 'CANCEL_REQUESTED' }),
      }),
    )
    await p1
  })

  it('cancelPayment still cancels the row when the terminal is OFFLINE (intent is not lost)', async () => {
    // Returning early on an unreachable terminal used to leave the row holding the
    // slot until expiresAt (5 min) while the POS had already cancelled and moved on.
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-OFF', requestId: 'REQ-OFF' }))
    await flush()
    mockedGetTerminal.mockReturnValue(null) // terminal dropped off after dispatch

    const resultado = await terminalPaymentService.cancelPayment('T-OFF', 'REQ-OFF', 'user cancel', 'venue-1')

    // …y ahora lo DICE por separado (§8 C.2): la intención quedó guardada aunque no se pudiera emitir. Antes los dos
    // casos salían como el mismo `false` y el POS no podía distinguirlos.
    expect(resultado).toMatchObject({ cancelIntent: 'RECORDED', cancelEmitted: false }) // could not notify the terminal…
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'CANCEL_REQUESTED' }) }),
    ) // …but the row IS cancelled
    const result = await p1
    expect(result.status).toBe('timeout') // and the POS long-poll unblocks
  })

  it('getPaymentStatus returns a pesos projection and enforces tenant isolation', async () => {
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-A',
      venueId: 'venue-1',
      terminalId: 'abc',
      status: 'COMPLETED',
      amountCents: 35000,
      tipCents: 500,
      orderId: 'o1',
      paymentId: 'pay-1',
      senderDevice: 'iPad',
      lateResult: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    // El ticket se escribe justo después del cobro: si la caja pregunta en ese instante, se espera un momento y se vuelve a leer.
    ;(prisma as any).digitalReceipt.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ accessKey: 'ticket-1' })
    jest.useFakeTimers()
    const consulta = terminalPaymentService.getPaymentStatus('REQ-A', 'venue-1')
    await jest.advanceTimersByTimeAsync(1000)
    jest.useRealTimers()
    const status = await consulta
    expect(status?.receiptAccessKey).toBe('ticket-1') // hz:736a17d8:D1: si se perdió la respuesta del cobro, la caja recupera su ticket
    expect(status?.amount).toBe(350) // cents → pesos
    expect(status?.tip).toBe(5)
    expect(status?.status).toBe('COMPLETED')

    // Wrong venue → null (tenant isolation)
    tpr().findFirst.mockResolvedValueOnce(null)
    expect(await terminalPaymentService.getPaymentStatus('REQ-A', 'venue-OTHER')).toBeNull()
    expect(tpr().findFirst).toHaveBeenLastCalledWith({ where: { requestId: 'REQ-A', venueId: 'venue-OTHER' } })
  })
})

const entroSinRespuesta = () =>
  (prisma as any).$executeRaw.mock.calls.some((c: unknown[]) => (c[0] as string[]).join('?').includes('"noResponseAt" = COALESCE'))

describe('TerminalPaymentService — watchdog reconcile (Slice 1)', () => {
  const now = new Date('2026-07-11T12:00:00.000Z')
  // Codex R14-4: la limpieza de aliases corre en `prisma.$transaction` (el mock entrega el propio `prismaMock`) con SAVEPOINT y una
  // relectura NOWAIT por `$queryRaw`; por defecto ninguna fila ajena queda tomada ni releída (`[]`) — así un mutante que llegue a la
  // limpieza donde no debía cae por ASERCIÓN (lo que afirma cada prueba) y no por un TypeError sobre `undefined`.
  beforeEach(() => {
    prismaMock.$executeRaw = jest.fn().mockResolvedValue(0)
    prismaMock.$queryRaw.mockResolvedValue([])
  })

  it('P1 la recuperación no cierra la petición con un cobro hecho en OTRA terminal', async () => {
    // El Payment lleva la etiqueta del requestId, es del mismo venue y está COMPLETED, pero se
    // cobró en OTRO aparato. El camino del socket ya exige que la terminal física coincida; la
    // recuperación se lo saltaba, así que el barrido siguiente cerraba la petición con un cobro
    // ajeno — y liberaba el slot de una terminal que quizá seguía ejecutando el suyo.
    tpr().findMany.mockResolvedValueOnce([
      {
        id: 'row-otra',
        requestId: 'REQ-OTRA-TERMINAL',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: 'o-otra',
        status: 'PENDING',
        createdAt: new Date(now.getTime() - 400_000),
      },
    ])
    prismaMock.payment.findFirst.mockResolvedValueOnce({
      id: 'pay-de-otra-terminal',
      source: 'TPV',
      terminal: { serialNumber: 'XYZ-999' },
    })

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(summary.completed).toBe(0)
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ paymentId: 'pay-de-otra-terminal' }) }),
    )
  })

  it('a stale row whose order now has a Payment → COMPLETED (late) por el cierre común, que ETIQUETA al Payment como ganador', async () => {
    const row = {
      id: 'row-1',
      requestId: 'REQ-A',
      venueId: 'venue-1',
      terminalId: 'abc',
      orderId: 'o1',
      status: 'PENDING',
      createdAt: new Date(now.getTime() - 400_000),
    }
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-1', terminal: { serialNumber: 'abc' } })

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(summary.completed).toBe(1)
    // Una fila en vuelo pero VENCIDA (el POS ya recibió su timeout) queda `lateResult`, como escribía el barrido de antes.
    cerradaPorElCierreComun('REQ-A', 'pay-1', { lateResult: true })
  })

  it('🔴 P1 la recuperación cierra un cobro por un importe DISTINTO del pedido sin marcarlo ni avisar', async () => {
    // El MISMO descuadre de dinero se descubre por DOS rutas y sólo una avisa: el cierre por
    // socket/REST (`closeRowFromPaymentTx`) marca CONTRACT_MISMATCH y dispara el 🚨; el barrido
    // que recupera un cobro tardío cierra la fila como si nada. Pedido $100.00, cobrado $150.00:
    // la orden queda «pagada» y los $50 de diferencia no aparecen en ningún lado.
    // No se puede rechazar el dinero — ya salió de la tarjeta. Lo mínimo es que quede MARCADO
    // en la fila y que un humano se entere, igual que en la otra ruta.
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const row = {
      id: 'row-descuadre',
      requestId: 'REQ-DESCUADRE',
      venueId: 'venue-1',
      terminalId: 'abc',
      orderId: 'o-descuadre',
      status: 'PENDING',
      amountCents: 10_000,
      tipCents: 0,
      createdAt: new Date(now.getTime() - 400_000),
    }
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-descuadre', terminal: { serialNumber: 'abc' }, amount: new Prisma.Decimal(150) })

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    // El dinero se movió: la fila SE CIERRA igual. Lo que cambia es que queda marcada (Codex r3: la marca la pone el cierre común).
    expect(summary.completed).toBe(1)
    cerradaPorElCierreComun('REQ-DESCUADRE', 'pay-descuadre', {
      failureCode: 'CONTRACT_MISMATCH',
      resultJson: expect.objectContaining({
        reconciliationRequired: true,
        requested: { amountCents: 10_000, tipCents: 0, totalCents: 10_000 },
        reported: { amountCents: 15_000, tipCents: 0, totalCents: 15_000 },
      }),
    })
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Terminal-payment contract mismatch]'),
      expect.objectContaining({ requestId: 'REQ-DESCUADRE', paymentId: 'pay-descuadre' }),
    )
    errSpy.mockRestore()
  })

  it('un importe IGUAL al pedido se cierra limpio, sin marca ni alarma (el camino normal no cambia)', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const row = {
      id: 'row-cuadra',
      requestId: 'REQ-CUADRA',
      venueId: 'venue-1',
      terminalId: 'abc',
      orderId: 'o-cuadra',
      status: 'PENDING',
      amountCents: 10_000,
      tipCents: 1_500,
      createdAt: new Date(now.getTime() - 400_000),
    }
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-cuadra', terminal: { serialNumber: 'abc' }, tipAmount: new Prisma.Decimal(15) })

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(summary.completed).toBe(1)
    cerradaPorElCierreComun('REQ-CUADRA', 'pay-cuadra', { lateResult: true })
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ failureCode: 'CONTRACT_MISMATCH' }) }),
    )
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('contract mismatch'), expect.anything())
    errSpy.mockRestore()
  })

  it('Cobro simple · S1: a stale row with no reconcilable Payment → «sin respuesta» (10 s y «no cobrado»), sin 🚨 ni correo', async () => {
    prismaMock.$executeRaw.mockResolvedValue(1)
    tpr().findMany.mockResolvedValueOnce([
      {
        id: 'row-2',
        requestId: 'REQ-B',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: null,
        status: 'PENDING',
        createdAt: new Date(now.getTime() - 400_000),
      },
    ])
    prismaMock.payment.findFirst.mockResolvedValue(null)

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(summary.unknown).toBe(1)
    expect(entroSinRespuesta()).toBe(true)
  })

  it('Cobro simple · S1: cancel silence after 10 s enters «sin respuesta» (the 10 s close decides, not a person)', async () => {
    prismaMock.$executeRaw.mockResolvedValue(1)
    tpr().findMany.mockResolvedValueOnce([
      {
        id: 'row-cancel-silent',
        requestId: 'REQ-CANCEL-SILENT',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: null,
        status: 'CANCEL_REQUESTED',
        createdAt: new Date(now.getTime() - 400_000),
      },
    ])
    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(summary.cancelled).toBe(0)
    expect(summary.unknown).toBe(1)
    expect(entroSinRespuesta()).toBe(true)
  })

  it('requires the exact request identity rather than a similar payment on the same order', async () => {
    prismaMock.$executeRaw.mockResolvedValue(1)
    const rowCreatedAt = new Date(now.getTime() - 200_000)
    tpr().findMany.mockResolvedValueOnce([
      { id: 'row-1', requestId: 'REQ-A', venueId: 'venue-1', terminalId: 'abc', orderId: 'o1', status: 'PENDING', createdAt: rowCreatedAt },
    ])
    prismaMock.payment.findFirst.mockResolvedValueOnce(null) // DB filter leaves no qualifying payment

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    // Codex r2 (P2-N1): la etiqueta de la solicitud es una rama del `OR` (la otra, la llave de intento, sólo existe con vínculos).
    expect(prismaMock.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          orderId: 'o1',
          venueId: 'venue-1',
          status: 'COMPLETED',
          OR: [{ processorData: { path: ['terminalPaymentRequestId'], equals: 'REQ-A' } }],
        }),
      }),
    )
    expect(summary.completed).toBe(0)
    expect(summary.unknown).toBe(1) // no qualifying payment → HELD, never falsely completed
  })

  it('does NOT complete against a Payment whose ACCREDITED owner is ANOTHER request (tagged for it, charged on its terminal) → UNKNOWN (never free blind)', async () => {
    // Split/multi-card orders record several payments; a payment ACCREDITED to a different terminal request is not ours.
    // Stealing it would free the slot on a mis-linked payment. Codex R13-7: el veto exige procedencia, no mera existencia.
    prismaMock.$executeRaw.mockResolvedValue(1)
    const rowCreatedAt = new Date(now.getTime() - 400_000)
    tpr().findMany.mockResolvedValueOnce([
      {
        id: 'row-stale',
        requestId: 'REQ-STALE',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: 'o1',
        status: 'PENDING',
        createdAt: rowCreatedAt,
      },
    ])
    prismaMock.payment.findFirst.mockResolvedValueOnce({
      id: 'pay-other',
      source: 'TPV',
      orderId: 'o1',
      processorData: { terminalPaymentRequestId: 'REQ-STALE' },
      terminalPaymentRequestId: 'REQ-OWNER',
      terminal: { serialNumber: 'abc' },
      amount: new Prisma.Decimal(100),
      tipAmount: new Prisma.Decimal(0),
    }) // a payment exists on the order… (la COLUMNA acredita a REQ-OWNER)
    // …y REQ-OWNER lo reclama con procedencia: etiquetado con ella (columna) y cobrado en su terminal.
    tpr().findMany.mockResolvedValueOnce([
      { id: 'row-owner', requestId: 'REQ-OWNER', orderId: 'o1', terminalId: 'abc', status: 'COMPLETED' },
    ])

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(tpr().findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: 'pay-other', requestId: { not: 'REQ-STALE' } }) }),
    )
    expect(summary.completed).toBe(0)
    expect(tpr().updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED' }) }))
    // El dueño acreditado se conserva: ningún puntero ajeno se retira.
    expect(tpr().updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: { paymentId: null } }))
    expect(summary.unknown).toBe(1)
    expect(entroSinRespuesta()).toBe(true)
  })

  // Codex R13-7: la pregunta inversa de R12-6 — «otra solicitud apunta a MI Payment» sin procedencia (alias contaminado por el
  // antiguo productor no-success) NO veta al cargo auténtico: el alias se retira (CAS sobre su valor), con 🚨 y bitácora.
  it('a contaminated alias (another request pointing at the Payment WITHOUT provenance) does not veto: the alias is resolved (CAS), audited, and the authentic row completes', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const rowCreatedAt = new Date(now.getTime() - 400_000)
    tpr().findMany.mockResolvedValueOnce([
      {
        id: 'row-real',
        requestId: 'REQ-REAL',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: 'o1',
        status: 'PENDING',
        createdAt: rowCreatedAt,
      },
    ])
    // Codex r3 (P1-N2): el cierre común relee la fila auténtica y el Payment (persistente: lo relee dos veces).
    cierreComunCon(
      {
        id: 'row-real',
        requestId: 'REQ-REAL',
        venueId: 'venue-1',
        terminalId: 'abc',
        orderId: 'o1',
        status: 'PENDING',
        createdAt: rowCreatedAt,
      },
      {
        id: 'pay-real',
        orderId: 'o1',
        processorData: { terminalPaymentRequestId: 'REQ-REAL', deviceSerialNumber: 'abc' },
        terminalPaymentRequestId: 'REQ-REAL',
        terminal: { serialNumber: 'abc' },
      },
    )
    // REQ-AJENA apunta a pay-real, pero pay-real está etiquetado con REQ-REAL: sin procedencia para REQ-AJENA.
    tpr().findMany.mockResolvedValueOnce([{ id: 'row-ajena', requestId: 'REQ-AJENA', orderId: null, terminalId: 'xyz', status: 'UNKNOWN' }])
    // Codex R14-4: la limpieza corre en una transacción real (aquí `$transaction` entrega el propio mock); la relectura NOWAIT del
    // alias ajeno devuelve la fila apuntando a pay-real.
    prismaMock.$executeRaw = jest.fn().mockResolvedValue(0)
    prismaMock.$queryRaw.mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(
        strings.join('').includes('alias ajeno') ? [{ paymentId: 'pay-real', orderId: null, terminalId: 'xyz', status: 'UNKNOWN' }] : [],
      ),
    )

    const summary = await terminalPaymentService.reconcileStaleRequests(now)
    expect(prismaMock.$transaction).toHaveBeenCalled()
    expect(tpr().updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'row-ajena', paymentId: 'pay-real' }, data: { paymentId: null } }),
    )
    expect(summary.completed).toBe(1)
    cerradaPorElCierreComun('REQ-REAL', 'pay-real')
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('contaminated alias resolved'),
      expect.objectContaining({
        requestId: 'REQ-AJENA',
        paymentId: 'pay-real',
        authenticRequestId: 'REQ-REAL',
        reason: 'PAYMENT_TAGGED_FOR_ANOTHER_REQUEST',
        origen: 'barrido',
      }),
    )
    const { logAction } = require('@/services/dashboard/activity-log.service')
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TERMINAL_PAYMENT_CONTAMINATED_ALIAS_RESOLVED',
        entityId: 'REQ-AJENA',
        venueId: 'venue-1',
        data: expect.objectContaining({
          paymentId: 'pay-real',
          authenticRequestId: 'REQ-REAL',
          reason: 'PAYMENT_TAGGED_FOR_ANOTHER_REQUEST',
        }),
      }),
    )
    errSpy.mockRestore()
  })
})

describe('TerminalPaymentService — regression (existing behavior intact)', () => {
  it('single charges to different terminals do not block each other', async () => {
    const pA = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-A', requestId: 'REQ-A' }))
    const pB = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-B', requestId: 'REQ-B' }))
    await flush()
    expect(directEmit).toHaveBeenCalledTimes(2)

    committedRequests({ 'REQ-A': 'pay-a', 'REQ-B': 'pay-b' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-A', status: 'success', paymentId: 'pay-a' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-B', status: 'success', paymentId: 'pay-b' })
    const [rA, rB] = await Promise.all([pA, pB])
    expect(rA.status).toBe('success')
    expect(rB.status).toBe('success')
  })

  it('still throws when the terminal is not connected: with the POS requestId it writes ONLY its tombstone, never an admitted row', async () => {
    mockedGetTerminal.mockReturnValueOnce(null)
    await expect(
      terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-GONE', requestId: 'REQ-X' })),
    ).rejects.toMatchObject({
      message: expect.stringContaining('no está conectada'),
      statusCode: 404,
      code: 'TERMINAL_NOT_CONNECTED',
      details: { requestId: 'REQ-X' },
    })
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({
      requestId: 'REQ-X',
      status: 'FAILED',
      failureCode: 'REJECTED_TERMINAL_NOT_CONNECTED',
    })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('still throws when the terminal is not connected, and without a POS requestId never writes a row', async () => {
    mockedGetTerminal.mockReturnValueOnce(null)
    await expect(terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-GONE' }))).rejects.toThrow('no está conectada')
    expect(tpr().create).not.toHaveBeenCalled()
  })
})

describe('TerminalPaymentService — closeRowFromPaymentTx (money moved beats a prior close)', () => {
  // Un cobro de terminal SIEMPRE trae su procedencia: la fila conoce su terminal y el Payment la
  // suya (resuelta del serial del token). Un fixture sin ninguna de las dos describe un estado que
  // no existe — y desde la auditoría del 10-sep el cierre sin identidad acreditada se NIEGA.
  /**
   * Codex R14-4: el alias ajeno se toma con `FOR UPDATE NOWAIT` (marcador `alias ajeno`) y se RELEE bajo el candado; el mock
   * contesta esa relectura con la fila que la prueba declare en `aliasAjeno` (por defecto ninguna).
   */
  const txWith = (status: string, payment: Record<string, unknown> = {}, aliasAjeno: Record<string, unknown> | null = null) =>
    ({
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: jest
        .fn()
        .mockImplementation((strings: TemplateStringsArray) =>
          Promise.resolve(strings.join('').includes('alias ajeno') && aliasAjeno ? [aliasAjeno] : []),
        ),
      payment: {
        findFirst: jest.fn().mockResolvedValue({
          processorData: {},
          amount: new Prisma.Decimal(100),
          tipAmount: new Prisma.Decimal(0),
          source: 'TPV',
          terminal: { serialNumber: 'AVQD-T-1' },
          ...payment,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      terminalPaymentRequest: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: any) => Promise.resolve(where.paymentId ? null : { status, terminalId: 't-1' })),
        // Codex R13-7: las reclamaciones de OTRAS solicitudes sobre el Payment (ninguna, por defecto).
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }) as any

  it('refuses to close when the Payment carries NO accredited identity (no FK, no caller serial, no persisted serial)', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('SENT', { terminal: null })
    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-SIN-ID', 'pay-sin-id', 'venue-1')
    expect(tx.terminalPaymentRequest.updateMany).not.toHaveBeenCalled()
    expect(tx.payment.updateMany).not.toHaveBeenCalled()
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('no accredited terminal identity'), expect.any(Object))
    errSpy.mockRestore()
  })

  it('closes from the AUTHENTICATED serial when the FK did not resolve, and persists that provenance', async () => {
    const tx = txWith('SENT', { terminal: null })
    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-FK', 'pay-fk', 'venue-1', undefined, 'REST', 'AVQD-T-1')
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-fk' }) }),
    )
    // S0: la columna del ganador viaja en la MISMA escritura que la procedencia.
    expect(tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          terminalPaymentRequestId: 'REQ-FK',
          processorData: expect.objectContaining({ deviceSerialNumber: 'AVQD-T-1' }),
        }),
      }),
    )
  })

  it('refuses to close when the authenticated serial contradicts the request terminal', async () => {
    const tx = txWith('SENT', { terminal: null })
    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-OTRA', 'pay-otra', 'venue-1', undefined, 'REST', 'AVQD-T-2')
    expect(tx.terminalPaymentRequest.updateMany).not.toHaveBeenCalled()
  })

  it('a committed payment replaces stale cancel admission and response in the same transaction', async () => {
    const tx = txWith('CANCEL_REQUESTED')
    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-PAID', 'pay-durable', 'venue-1')
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          cancelDisposition: null,
          resultJson: { requestId: 'REQ-PAID', status: 'success', paymentId: 'pay-durable' },
        }),
      }),
    )
  })

  it('reconciles an already-CANCELLED row to COMPLETED (a recorded Payment is money-moved ground truth) and alerts 🚨', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('CANCELLED')

    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-Z', 'pay-late', 'venue-1')

    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // S0: el CAS es «todavía sin ganador», no «todavía no COMPLETED» (una COMPLETED sin paymentId también liga).
        where: { requestId: 'REQ-Z', venueId: 'venue-1', paymentId: null },
        data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-late', lateResult: true }),
      }),
    )
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('🚨 [Terminal-payment]'), expect.any(Object))
    errSpy.mockRestore()
  })

  // 🔴 Hallazgo de la auditoría de Codex (12-sep): el 🚨 sólo cubría CANCELLED/FAILED/CANCEL_REQUESTED.
  // Una fila SOLTADA POR TIEMPO queda TIMED_OUT/AUTO_RELEASED, y es justo el caso donde un cobro
  // tardío es un DOBLE COBRO probable (la ranura ya se reutilizó): cerrarla en silencio es lo peor.
  it('money landing on a TIMED_OUT row (auto-released by time) reconciles to COMPLETED AND alerts 🚨 — the release was by policy, not by evidence', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('TIMED_OUT')

    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-T', 'pay-late-t', 'venue-1')

    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'REQ-T', venueId: 'venue-1', paymentId: null },
        data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-late-t', lateResult: true }),
      }),
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Terminal-payment]'),
      expect.objectContaining({ requestId: 'REQ-T', priorStatus: 'TIMED_OUT' }),
    )
    errSpy.mockRestore()
  })

  it('normal in-flight close (PENDING → COMPLETED) sets lateResult=false and does NOT alert', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('PENDING')

    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-P', 'pay-1', 'venue-1')

    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED', lateResult: false }) }),
    )
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('🚨 [Terminal-payment]'), expect.any(Object))
    errSpy.mockRestore()
  })

  it('registra y alerta una diferencia de base, propina y total sin rechazar dinero ya cobrado', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      payment: {
        findFirst: jest.fn().mockResolvedValue({
          processorData: {},
          amount: new Prisma.Decimal(100),
          tipAmount: new Prisma.Decimal(0),
          source: 'TPV',
          terminal: { serialNumber: 'AVQD-T-1' },
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      terminalPaymentRequest: {
        findFirst: jest
          .fn()
          .mockImplementation(({ where }: any) =>
            Promise.resolve(where.paymentId ? null : { status: 'SENT', terminalId: 't-1', amountCents: 47_500, tipCents: 4_750 }),
          ),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    } as any

    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-MISMATCH', 'pay-mismatch', 'venue-1', {
      amountCents: 52_250,
      tipCents: 0,
    })

    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMPLETED',
          paymentId: 'pay-mismatch',
          failureCode: 'CONTRACT_MISMATCH',
          resultJson: expect.objectContaining({
            requested: { amountCents: 47_500, tipCents: 4_750, totalCents: 52_250 },
            reported: { amountCents: 52_250, tipCents: 0, totalCents: 52_250 },
          }),
        }),
      }),
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Terminal-payment contract mismatch]'),
      expect.objectContaining({ requestId: 'REQ-MISMATCH', paymentId: 'pay-mismatch' }),
    )
    errSpy.mockRestore()
  })

  it('is a no-op on a row that ALREADY has its ACCREDITED winner (idempotent — never clobbers a stored paymentId that is a charge of this request)', async () => {
    // Codex R12-6: «ya ligada» exige que el puntero sea un cobro acreditado de ESTA solicitud (etiquetado con ella y de
    // esta terminal) — el mismo criterio que el árbitro. El ganador `pay-1` lo es.
    const tx = txWith('COMPLETED', { terminalPaymentRequestId: 'REQ-DONE' })
    tx.terminalPaymentRequest.findFirst = jest.fn().mockResolvedValue({ status: 'COMPLETED', terminalId: 't-1', paymentId: 'pay-1' })
    expect(await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-DONE', 'pay-2', 'venue-1')).toEqual({
      bound: false,
      reason: 'ALREADY_BOUND',
    })
    expect(tx.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'pay-1', venueId: 'venue-1', status: { in: ['COMPLETED', 'REFUNDED'] } }),
      }),
    )
    expect(tx.terminalPaymentRequest.updateMany).not.toHaveBeenCalled()
    expect(tx.payment.updateMany).not.toHaveBeenCalled()
  })

  // Codex R12-6: un resultado no-success del socket podía escribir en `paymentId` una venta AJENA; el cierre la trataba
  // como «ya ligada» y el cargo auténtico quedaba fuera. Un puntero sin procedencia se reemplaza — con CAS sobre SU valor
  // (nunca sobre un ganador acreditado escrito en medio), 🚨 y bitácora.
  it('a stored pointer WITHOUT provenance (not tagged for this request) is replaced by the authentic charge: CAS on the old pointer, 🚨 and audit trail', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('TIMED_OUT')
    // `pay-ajeno` es un cobro real del mismo venue, pero de OTRA venta (sin la etiqueta de REQ-CONTAMINADA) y de otra terminal.
    tx.payment.findFirst = jest.fn().mockImplementation(({ where }: any) =>
      Promise.resolve(
        where.id === 'pay-ajeno'
          ? {
              processorData: {},
              amount: new Prisma.Decimal(100),
              tipAmount: new Prisma.Decimal(0),
              source: 'TPV',
              terminalPaymentRequestId: null,
              terminal: { serialNumber: 'AVQD-T-9' },
            }
          : {
              processorData: {},
              amount: new Prisma.Decimal(100),
              tipAmount: new Prisma.Decimal(0),
              source: 'TPV',
              terminalPaymentRequestId: null,
              terminal: { serialNumber: 'AVQD-T-1' },
            },
      ),
    )
    tx.terminalPaymentRequest.findFirst = jest
      .fn()
      .mockImplementation(({ where }: any) =>
        Promise.resolve(where.paymentId ? null : { status: 'TIMED_OUT', terminalId: 't-1', paymentId: 'pay-ajeno' }),
      )
    tx.terminalPaymentRequest.findMany = jest.fn().mockResolvedValue([])

    const outcome = await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-CONTAMINADA', 'pay-autentico', 'venue-1')

    expect(outcome).toMatchObject({ bound: true, reopened: true, previousStatus: 'TIMED_OUT' })
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'REQ-CONTAMINADA', venueId: 'venue-1', paymentId: 'pay-ajeno' },
        data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-autentico', lateResult: true }),
      }),
    )
    expect(tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pay-autentico', venueId: 'venue-1' },
        data: expect.objectContaining({ terminalPaymentRequestId: 'REQ-CONTAMINADA' }),
      }),
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('NOT an accredited charge of this request'),
      expect.objectContaining({
        requestId: 'REQ-CONTAMINADA',
        ignoredPaymentId: 'pay-ajeno',
        reason: 'NOT_TAGGED_FOR_THIS_REQUEST',
        origen: 'cierre',
      }),
    )
    const { logAction } = require('@/services/dashboard/activity-log.service') // mock global del setup
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'TERMINAL_PAYMENT_UNACCREDITED_WINNER_IGNORED',
        entityId: 'REQ-CONTAMINADA',
        venueId: 'venue-1',
        data: expect.objectContaining({ ignoredPaymentId: 'pay-ajeno', reason: 'NOT_TAGGED_FOR_THIS_REQUEST', origen: 'cierre' }),
      }),
    )
    errSpy.mockRestore()
  })

  // Codex R13-7: la reclamación de OTRA solicitud sobre el Payment sólo veta el cierre si está acreditada por el mismo criterio.
  it('Codex R13-7 · another request that claims the Payment WITH provenance (tagged for it, charged on its terminal) vetoes: PAYMENT_BOUND_ELSEWHERE, nothing written', async () => {
    const tx = txWith('UNKNOWN', { terminalPaymentRequestId: 'REQ-DUENA', orderId: null })
    tx.terminalPaymentRequest.findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'row-duena', requestId: 'REQ-DUENA', orderId: null, terminalId: 't-1', status: 'COMPLETED' }])
    expect(await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-OTRA', 'pay-1', 'venue-1')).toEqual({
      bound: false,
      reason: 'PAYMENT_BOUND_ELSEWHERE',
    })
    expect(tx.terminalPaymentRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentId: 'pay-1', venueId: 'venue-1', requestId: { not: 'REQ-OTRA' } }),
      }),
    )
    expect(tx.terminalPaymentRequest.updateMany).not.toHaveBeenCalled()
    expect(tx.payment.updateMany).not.toHaveBeenCalled()
  })

  it('Codex R13-7 · another request pointing at the Payment WITHOUT provenance (contaminated alias) does not veto: the alias is resolved by CAS, 🚨 + audit, and this request binds', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith(
      'UNKNOWN',
      { terminalPaymentRequestId: null, orderId: null },
      { paymentId: 'pay-1', orderId: null, terminalId: 't-9', status: 'UNKNOWN' },
    )
    tx.terminalPaymentRequest.findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'row-ajena', requestId: 'REQ-AJENA', orderId: null, terminalId: 't-9', status: 'UNKNOWN' }])
    const outcome = await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-REAL', 'pay-1', 'venue-1')
    expect(outcome).toMatchObject({ bound: true, previousStatus: 'UNKNOWN' })
    // Codex R14-4: la fila ajena se tomó SIN esperar (NOWAIT) dentro de un savepoint, y se releyó antes del CAS.
    expect(tx.$executeRaw.mock.calls.map((c: TemplateStringsArray[]) => c[0].join(''))).toEqual([
      expect.stringContaining('SAVEPOINT alias_ajeno'),
      expect.stringContaining('RELEASE SAVEPOINT alias_ajeno'),
    ])
    expect(
      tx.$queryRaw.mock.calls.map((c: TemplateStringsArray[]) => c[0].join('')).filter((q: string) => q.includes('alias ajeno')),
    ).toEqual([expect.stringContaining('FOR UPDATE NOWAIT')])
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'row-ajena', paymentId: 'pay-1' }, data: { paymentId: null } }),
    )
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'REQ-REAL', venueId: 'venue-1', paymentId: null },
        data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-1' }),
      }),
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('contaminated alias resolved'),
      expect.objectContaining({
        requestId: 'REQ-AJENA',
        paymentId: 'pay-1',
        authenticRequestId: 'REQ-REAL',
        reason: 'NOT_TAGGED_FOR_THIS_REQUEST',
        origen: 'cierre',
      }),
    )
    const { logAction } = require('@/services/dashboard/activity-log.service')
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'TERMINAL_PAYMENT_CONTAMINATED_ALIAS_RESOLVED', entityId: 'REQ-AJENA', venueId: 'venue-1' }),
    )
    errSpy.mockRestore()
  })

  it('a stored pointer that is the SAME payment being bound is idempotent (ALREADY_BOUND) without re-reading it', async () => {
    const tx = txWith('COMPLETED')
    tx.terminalPaymentRequest.findFirst = jest.fn().mockResolvedValue({ status: 'COMPLETED', terminalId: 't-1', paymentId: 'pay-1' })
    expect(await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-MISMO', 'pay-1', 'venue-1')).toEqual({
      bound: false,
      reason: 'ALREADY_BOUND',
    })
    expect(tx.payment.findFirst).not.toHaveBeenCalled()
    expect(tx.terminalPaymentRequest.updateMany).not.toHaveBeenCalled()
  })

  // S0 (Codex, 13-sep): cerrada por el SOCKET antes de que llegara el registro ⇒ COMPLETED sin paymentId. Antes salía
  // en falso y dejaba al primer registro sin vínculo — y al segundo sin nadie que le dijera que era el segundo.
  // No es un «reopen» (la terminal la cerró con éxito): sin lateResult y sin 🚨.
  it('a COMPLETED row WITHOUT paymentId (closed by socket before the REST registration) binds the first recorded Payment', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('COMPLETED')
    expect(await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-SOCKET-FIRST', 'pay-2', 'venue-1')).toEqual({
      bound: true,
      reopened: false,
      contractMismatch: false,
      previousStatus: 'COMPLETED',
      alarmed: false,
    })
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { requestId: 'REQ-SOCKET-FIRST', venueId: 'venue-1', paymentId: null },
        data: expect.objectContaining({ paymentId: 'pay-2', closedVia: 'terminal', lateResult: false }),
      }),
    )
    expect(tx.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ terminalPaymentRequestId: 'REQ-SOCKET-FIRST' }) }),
    )
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('🚨 [Terminal-payment] Payment recorded'), expect.anything())
    errSpy.mockRestore()
  })

  // P1-5 (Codex): la SOLICITUD se bloquea antes que el Payment, también cuando se llega desde el socket.
  it('locks the request row BEFORE the Payment row (same lock protocol as the registrar)', async () => {
    const tx = txWith('SENT')
    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-LOCKS', 'pay-1', 'venue-1')
    const sqls = (tx.$queryRaw as jest.Mock).mock.calls.map(([strings]: [unknown]) =>
      Array.isArray(strings) ? strings.join('?') : String(strings),
    )
    expect(sqls[0]).toContain('"TerminalPaymentRequest"')
    expect(sqls[1]).toContain('"Payment"')
  })

  // El perdedor de la carrera por la fila NO estampa su Payment: la fila primero, el Payment después.
  it('when the row CAS loses (already bound by a concurrent close), the Payment is left untouched', async () => {
    const tx = txWith('SENT')
    tx.terminalPaymentRequest.updateMany = jest.fn().mockResolvedValue({ count: 0 })
    expect(await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-RACE', 'pay-9', 'venue-1')).toEqual({
      bound: false,
      reason: 'ALREADY_BOUND',
    })
    expect(tx.payment.updateMany).not.toHaveBeenCalled()
  })

  it('money landing on a CANCEL_REQUESTED row reconciles to COMPLETED AND alerts 🚨 (cancel lost the race — a human must know)', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    const tx = txWith('CANCEL_REQUESTED')

    await terminalPaymentService.closeRowFromPaymentTx(tx, 'REQ-CR', 'pay-race', 'venue-1')

    // CANCEL_REQUESTED is still in-flight → a normal close (lateResult=false), not a reopen
    expect(tx.terminalPaymentRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'COMPLETED', paymentId: 'pay-race', lateResult: false }) }),
    )
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Terminal-payment]'),
      expect.objectContaining({ priorStatus: 'CANCEL_REQUESTED' }),
    )
    errSpy.mockRestore()
  })
})

describe('TerminalPaymentService — hasChargeBlockingOrderCancel (guard for cancelOrder)', () => {
  it('blocks cancelling the order until a requested terminal cancellation is actually confirmed', async () => {
    tpr().findFirst.mockResolvedValueOnce({ requestId: 'REQ-LIVE' })

    const blocked = await terminalPaymentService.hasChargeBlockingOrderCancel('venue-1', 'order-1')

    expect(blocked).toBe(true)
    const where = (tpr().findFirst as jest.Mock).mock.calls[0][0].where
    expect(where).toMatchObject({ venueId: 'venue-1', orderId: 'order-1' })
    // Cobro simple · S1: la cuenta queda cercada mientras su cobro está en vuelo o en sus 10 s de «sin respuesta» (UNKNOWN), ya no
    // por una TIMED_OUT soltada (eso obligaba a una persona a declarar).
    expect(where.OR).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: { in: ['PENDING', 'SENT', 'CANCEL_REQUESTED', 'UNKNOWN'] } }),
      ]),
    )
  })

  it('returns false when the order has no live/unknown terminal charge', async () => {
    tpr().findFirst.mockResolvedValueOnce(null)
    expect(await terminalPaymentService.hasChargeBlockingOrderCancel('venue-1', 'order-2')).toBe(false)
  })
})

describe('TerminalPaymentService — candado de sobrepago (orden YA pagada, caso Mindform 2026-06-21)', () => {
  /**
   * Una cuenta de $380 YA saldada aceptó $122 y luego $232 más porque el POS tenía la lista de
   * órdenes rancia y la mandó a cobrar de nuevo. Este es el ÚNICO punto del flujo remoto donde
   * bloquear es seguro: el request aún no llegó a la terminal, no hay dinero movido.
   */
  const order = () => prismaMock.order

  it('🔴 REGRESIÓN: orden PAID → rechaza con ORDER_ALREADY_PAID ANTES de tocar la terminal', async () => {
    order().findFirst.mockResolvedValue({ paymentStatus: 'PAID', orderNumber: 'ORD-380' })

    await expect(
      terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-PAID', orderId: 'order-mindform' })),
    ).rejects.toThrow(OrderAlreadyPaidError)

    // Ni fila del lock, ni emit a la terminal: el cobro murió antes de existir
    expect(tpr().create).not.toHaveBeenCalled()
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('🔴 Rappi 2b: un pedido de Rappi en efectivo no se manda a la terminal (412 RAPPI_CASH_ORDER_CASH_ONLY, hz:5bda0b30:D1), antes de tocarla', async () => {
    order().findFirst.mockResolvedValue({ paymentStatus: 'PENDING', orderNumber: 'R-1', status: 'CONFIRMED', thirdPartyCashDue: '10.00' })

    const error = await terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-RAPPI', orderId: 'order-rappi' })).then(
      () => null,
      (e: any) => e,
    )
    expect(error).toMatchObject({ statusCode: 412, code: 'RAPPI_CASH_ORDER_CASH_ONLY' })
    expect(tpr().create).not.toHaveBeenCalled()
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('Pedidos en línea fase 2: un pedido pagado con tarjeta en línea no se manda a la terminal (412 ONLINE_ORDER_PAID_BY_CARD, hz:5bda0b30:D1), con lápida', async () => {
    order().findFirst.mockResolvedValue({ paymentStatus: 'PENDING', orderNumber: 'WEB-1', status: 'PENDING', thirdPartyCashDue: null })
    prismaMock.onlineOrder.findFirst.mockResolvedValueOnce({
      paymentMode: 'CARD_ONLINE',
      charge: { id: 'ch1', status: 'AUTHORIZED', paymentIntentId: 'pi_1' },
    } as any)

    const error = await terminalPaymentService
      .sendPaymentToTerminal(baseRequest({ terminalId: 'T-WEB', orderId: 'order-web', requestId: 'REQ-WEB' }))
      .then(
        () => null,
        (e: any) => e,
      )
    expect(error).toMatchObject({ statusCode: 412, code: 'ONLINE_ORDER_PAID_BY_CARD', details: { requestId: 'REQ-WEB' } })
    // La lápida guarda el mismo estado que viajó: su réplica responde igual.
    expect(tpr().create.mock.calls[0][0].data.resultJson).toMatchObject({ httpStatus: 412, code: 'ONLINE_ORDER_PAID_BY_CARD' })
    // Sólo la lápida (FAILED): ningún cobro PENDING nace y la terminal no se entera.
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_ORDER_PAID_BY_CARD' })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('orden PENDING → el cobro procede normal (el candado no estorba cuentas abiertas)', async () => {
    order().findFirst.mockResolvedValue({ paymentStatus: 'PENDING', orderNumber: 'ORD-OPEN' })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: null, tipAmount: null } } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-OPEN', orderId: 'order-open', requestId: 'REQ-G1' }),
    )
    await flush()
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-G1' }),
      expect.any(Function),
    )

    committedRequests({ 'REQ-G1': 'pay-g1' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-G1', status: 'success', paymentId: 'pay-g1' })
    expect((await p1).status).toBe('success')
  })

  it('orden PARTIAL → procede (los pagos divididos son legítimos) si el cobro no pasa de lo que falta (hz:ce654971:D7)', async () => {
    // $200 con $50 abonados: faltan $150 y se cobran $100.
    order().findFirst.mockResolvedValue({ paymentStatus: 'PARTIAL', orderNumber: 'ORD-SPLIT', subtotal: '200', status: 'PENDING' })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '50', tipAmount: '0' } } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-SPLIT', orderId: 'order-split', requestId: 'REQ-G2' }),
    )
    await flush()
    expect(tpr().create).toHaveBeenCalledTimes(1)

    committedRequests({ 'REQ-G2': 'pay-g2' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-G2', status: 'success', paymentId: 'pay-g2' })
    expect((await p1).status).toBe('success')
  })

  it('a failed order read must not authorize a charge whose unpaid state cannot be verified', async () => {
    order().findFirst.mockRejectedValue(new Error('connection refused'))
    const pending = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-FO', orderId: 'order-x', requestId: 'REQ-G3' }),
    )
    const settled = pending.then(
      value => value,
      error => error,
    )
    await flush()
    const emitted = directEmit.mock.calls.length
    if (emitted) terminalPaymentService.handlePaymentResult({ requestId: 'REQ-G3', status: 'timeout' })
    expect(await settled).toBeInstanceOf(Error)
    expect(emitted).toBe(0)
  })

  it('cobro rápido SIN orden → ni siquiera consulta la orden (cero costo para el flujo Cobrar)', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-FAST', requestId: 'REQ-G4' }))
    await flush()
    expect(order().findFirst).not.toHaveBeenCalled()

    committedRequests({ 'REQ-G4': 'pay-g4' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-G4', status: 'success', paymentId: 'pay-g4' })
    expect((await p1).status).toBe('success')
  })
})

describe('TerminalPaymentService — D53: el cobro de vales se detiene si la cuenta cambió mientras se cobraba', () => {
  /**
   * hz:e9ce0be7:D53. La caja de ANDROID arma la venta de vales (el SERVIDOR le dice cuánto debe) y luego la manda a la terminal
   * con el importe que calculó. Si en medio alguien abona en el DASHBOARD, el importe ya no es el saldo. La caja manda lo que
   * debía la cuenta al armarla (`expectedBalanceBeforeCents`) y la admisión, bajo el candado de la orden, no cobra si ya no es.
   */
  const order = () => prismaMock.order
  const rechazo = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e,
    )

  it('P1 abono de $0.50 entre armar y enviar (Codex r5, pago completo) ⇒ 412 ORDER_BALANCE_CHANGED con lápida, sin tocar la terminal', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'AREA-80',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '79.50',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D53',
          orderId: 'order-vales',
          requestId: 'REQ-D53-1',
          amountCents: 8000,
          expectedBalanceBeforeCents: 8000,
        }),
      ),
    )

    expect(error).toMatchObject({
      statusCode: 412,
      code: 'ORDER_BALANCE_CHANGED',
      details: { requestId: 'REQ-D53-1', remainingCents: 7950, expectedBalanceBeforeCents: 8000 },
    })
    expect(error.message).toMatch(/^La cuenta AREA-80 cambió/)
    expect(error.message).toContain('$79.50')
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_ORDER_BALANCE_CHANGED' })
    expect(tpr().create.mock.calls[0][0].data.resultJson).toMatchObject({ httpStatus: 412, code: 'ORDER_BALANCE_CHANGED' })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('P1 partes iguales: abono de $35 sobre $80 y la parte de $40 ⇒ 412 (la regla D7 sola la dejaba pasar y quedaban $5)', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'AREA-81',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '45.00',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '35', tipAmount: '0' }, _count: 1 } as any)

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D53B',
          orderId: 'order-vales',
          requestId: 'REQ-D53-2',
          amountCents: 4000,
          expectedBalanceBeforeCents: 8000,
        }),
      ),
    )

    expect(error).toMatchObject({ statusCode: 412, code: 'ORDER_BALANCE_CHANGED', details: { remainingCents: 4500 } })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('el saldo esperado es el de la cuenta: igual ⇒ el cobro sigue, con propina aparte', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PENDING',
      orderNumber: 'AREA-82',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '80.00',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: null, tipAmount: null }, _count: 0 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({
        terminalId: 'T-D53C',
        orderId: 'order-vales',
        requestId: 'REQ-D53-3',
        amountCents: 8000,
        tipCents: 1200,
        expectedBalanceBeforeCents: 8000,
      }),
    )
    await flush()
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'PENDING', amountCents: 8000, tipCents: 1200 })
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-D53-3' }),
      expect.any(Function),
    )

    committedRequests({ 'REQ-D53-3': 'pay-d53-3' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D53-3', status: 'success', paymentId: 'pay-d53-3' })
    expect((await p1).status).toBe('success')
  })

  it('regresión (ANDROID ≥ 2.22 e iOS ≥ 1.13 publicados): sin el dato, el mismo abono de $0.50 pasa como hoy (sólo la regla D7)', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'AREA-83',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '79.50',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-D53D', orderId: 'order-vales', requestId: 'REQ-D53-4', amountCents: 8000 }),
    )
    await flush()
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'PENDING' })
    expect(directEmit).toHaveBeenCalled()

    committedRequests({ 'REQ-D53-4': 'pay-d53-4' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D53-4', status: 'success', paymentId: 'pay-d53-4' })
    expect((await p1).status).toBe('success')
  })

  it('la MISMA solicitud repetida (red, 503) reproduce el 412 guardado en la lápida, con su texto y details, sin tocar la terminal', async () => {
    const texto =
      'La cuenta AREA-80 cambió mientras se cobraba: ahora falta $79.50. No se cobró la tarjeta. Sal del cobro y cobra el saldo pendiente.'
    const details = { requestId: 'REQ-D53-R', remainingCents: 7950, expectedBalanceBeforeCents: 8000 }
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-D53-R',
      venueId: 'venue-1',
      terminalId: 't-d53r',
      amountCents: 8000,
      tipCents: 0,
      orderId: 'order-vales',
      status: 'FAILED',
      failureCode: 'REJECTED_ORDER_BALANCE_CHANGED',
      resultJson: {
        requestId: 'REQ-D53-R',
        status: 'failed',
        errorMessage: texto,
        httpStatus: 412,
        code: 'ORDER_BALANCE_CHANGED',
        message: texto,
        details,
      },
    })

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D53R',
          orderId: 'order-vales',
          requestId: 'REQ-D53-R',
          amountCents: 8000,
          expectedBalanceBeforeCents: 8000,
        }),
      ),
    )
    expect(error).toMatchObject({ statusCode: 412, code: 'ORDER_BALANCE_CHANGED', message: texto, details })
    expect(tpr().create).not.toHaveBeenCalled()
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('si se perdió la respuesta del POST, la consulta del estado trae el mismo texto (como el «falta $X» de D7)', async () => {
    const texto = 'La cuenta AREA-80 cambió mientras se cobraba: ahora falta $79.50. No se cobró la tarjeta.'
    tpr().findFirst.mockResolvedValue({
      requestId: 'REQ-D53-6',
      venueId: 'venue-1',
      terminalId: 't-d53',
      status: 'FAILED',
      failureCode: 'REJECTED_ORDER_BALANCE_CHANGED',
      amountCents: 8000,
      tipCents: 0,
      orderId: 'order-vales',
      paymentId: null,
      senderDevice: null,
      lateResult: false,
      cancelDisposition: null,
      resultJson: { requestId: 'REQ-D53-6', status: 'failed', errorMessage: texto, httpStatus: 412, code: 'ORDER_BALANCE_CHANGED' },
      createdAt: new Date('2026-11-18T20:00:00.000Z'),
      updatedAt: new Date('2026-11-18T20:00:00.000Z'),
    })
    const estado = await terminalPaymentService.getPaymentStatus('REQ-D53-6', 'venue-1')
    expect(estado).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_ORDER_BALANCE_CHANGED', errorMessage: texto })
  })

  it('regresión: un abono que pasa por mucho de lo que falta sigue saliendo con el «falta $X» de D7 cuando no viene el dato', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'AREA-84',
      status: 'CONFIRMED',
      subtotal: '134',
      remainingBalance: '84.00',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '50', tipAmount: '0' }, _count: 1 } as any)

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({ terminalId: 'T-D53E', orderId: 'order-x', requestId: 'REQ-D53-5', amountCents: 13400 }),
      ),
    )
    expect(error).toMatchObject({ statusCode: 412, code: 'AMOUNT_EXCEEDS_REMAINING_BALANCE' })
  })
})

describe('TerminalPaymentService — el CLIENTE de la venta va a la FILA, nunca a la terminal', () => {
  // 🔴 El defecto: el cobro con TARJETA nacía anónimo. En efectivo el POS registra el
  // cobro él mismo y manda el cliente; con tarjeta lo registra la TPV con su propio
  // payload, que no lleva cliente. La fila de arbitraje es el único punto donde el
  // server tiene el cliente que eligió el cajero — por eso se persiste aquí.

  it('persiste el customerId que mandó el POS en la fila de arbitraje', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-CUST', requestId: 'REQ-CUST', customerId: 'cust-1' }),
    )
    await flush()

    expect(tpr().create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ customerId: 'cust-1' }) }))

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-CUST', status: 'success' })
    await p1
  })

  it('🔴 el payload del socket NO lleva el customerId', async () => {
    // La TPV no consume ese id y no tiene nada que hacer con él: mandarlo sería PII
    // viajando a un aparato en el mostrador sin ningún consumidor. Además obligaría a
    // desplegar la TPV (3-5 días por la firma PAX) para un arreglo que es sólo del
    // server.
    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-PII', requestId: 'REQ-PII', customerId: 'cust-1' }),
    )
    await flush()

    const payload = directEmit.mock.calls[0][1]
    expect(payload.requestId).toBe('REQ-PII') // el emit sí ocurrió…
    expect(payload).not.toHaveProperty('customerId') // …y no lleva al cliente

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-PII', status: 'success' })
    await p1
  })

  it('sin cliente escribe null explícito — la venta anónima se comporta igual que hoy', async () => {
    const p1 = terminalPaymentService.sendPaymentToTerminal(baseRequest({ terminalId: 'T-ANON', requestId: 'REQ-ANON' }))
    await flush()

    expect(tpr().create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ customerId: null }) }))

    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-ANON', status: 'success' })
    await p1
  })
})

describe('TerminalPaymentService — el watchdog no cierra con el pago de otro', () => {
  // 🔴 El watchdog reconcilia una solicitud vencida contra un Payment de la MISMA orden.
  // Tenía dos guardas (no anterior a la solicitud, no reclamado por otra) pero NINGUNA
  // sobre qué CLASE de pago es. Una orden lleva varios pagos por split/tender parcial, así
  // que un efectivo posterior —o una tarjeta RECHAZADA— cerraba la solicitud como cobrada.
  //
  // El daño es el caro y silencioso: el POS le dice al cajero "ya se cobró", el cajero no
  // cobra, y el comercio pierde la venta. Nadie reclama un cobro que no ocurrió.
  //
  // La dirección segura ya la eligió este archivo: si no consta, cae en UNKNOWN, que RETIENE
  // la ranura y levanta alerta. Molesto y correcto — nunca liberar a ciegas.

  const staleRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'row-1',
    requestId: 'REQ-W1',
    venueId: 'venue-1',
    terminalId: 't-w1',
    orderId: 'order-w1',
    status: 'SENT',
    createdAt: new Date('2026-08-11T10:00:00Z'),
    ...overrides,
  })

  it('un pago RECHAZADO de la misma orden NO cierra la solicitud como cobrada', async () => {
    tpr().findMany.mockResolvedValueOnce([staleRow()])
    prismaMock.payment.findFirst.mockResolvedValueOnce(null) // el filtro lo descarta

    const res = await terminalPaymentService.reconcileStaleRequests(new Date('2026-08-11T10:10:00Z'))

    expect(res.completed).toBe(0)
    expect(res.unknown).toBe(1)
    const where = prismaMock.payment.findFirst.mock.calls[0][0].where
    expect(where.status).toBe('COMPLETED')
  })

  it('un pago en EFECTIVO de la misma orden tampoco la cierra — no prueba que la tarjeta pasó', async () => {
    tpr().findMany.mockResolvedValueOnce([staleRow({ id: 'row-2', requestId: 'REQ-W2' })])
    prismaMock.payment.findFirst.mockResolvedValueOnce(null)

    await terminalPaymentService.reconcileStaleRequests(new Date('2026-08-11T10:10:00Z'))

    const where = prismaMock.payment.findFirst.mock.calls[0][0].where
    expect(where.method).toEqual({ in: ['CREDIT_CARD', 'DEBIT_CARD'] })
  })

  it('un pago con TARJETA y COMPLETED sí la cierra — el camino bueno no se rompe (por el cierre común, con etiqueta)', async () => {
    const row = staleRow({ id: 'row-3', requestId: 'REQ-W3' })
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-ok', terminal: { serialNumber: 't-w1' } })

    const res = await terminalPaymentService.reconcileStaleRequests(new Date('2026-08-11T10:10:00Z'))

    expect(res.completed).toBe(1)
    expect(res.unknown).toBe(0)
    cerradaPorElCierreComun('REQ-W3', 'pay-ok', { lateResult: true })
  })
})

describe('TerminalPaymentService — un cobro que pasó pese al cancel SIEMPRE avisa', () => {
  // 🔴 El mismo evento de dinero se descubre por DOS rutas, y sólo una avisaba.
  //
  // `closeRowFromPaymentTx` (la TPV registra el pago por REST) dispara el 🚨 cuando la fila
  // venía cancelada: "a human must know a cancelled attempt actually took money".
  // El WATCHDOG hace el mismo ascenso a COMPLETED y no avisaba nada — así que si el
  // descubrimiento llegaba por ahí, nadie se enteraba de que el cajero canceló y el dinero
  // se fue igual.
  //
  // Importa porque no hay forma de prevenirlo en la caja: medido en esta base, el registro
  // tardío llega entre 65 s y 3 HORAS después. Retener la venta ese tiempo sería peor que el
  // problema. Si no se puede prevenir, lo mínimo es que un humano se entere.

  it('el watchdog también dispara la alerta cuando el dinero se movió pese a la cancelación', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    errSpy.mockClear()

    const row = {
      id: 'row-c1',
      requestId: 'REQ-C1',
      venueId: 'venue-1',
      terminalId: 't-c1',
      orderId: 'order-c1',
      status: 'CANCEL_REQUESTED',
      createdAt: new Date('2026-08-11T10:00:00Z'),
    }
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-c1', terminal: { serialNumber: 't-c1' } })

    await terminalPaymentService.reconcileStaleRequests(new Date('2026-08-11T10:10:00Z'))

    cerradaPorElCierreComun('REQ-C1', 'pay-c1')
    const alerted = errSpy.mock.calls.some(c => String(c[0]).includes('🚨') && String(c[0]).toLowerCase().includes('cancel'))
    expect(alerted).toBe(true)
    // El token del vigía sigue (Better Stack lo machea), además del del cierre común.
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('money moved despite cancel)'),
      expect.objectContaining({ requestId: 'REQ-C1' }),
    )
  })

  it('un cobro normal que sólo llegó tarde NO dispara la alarma — no se cansa a nadie con ruido', async () => {
    const logger = require('@/config/logger').default
    const errSpy = jest.spyOn(logger, 'error')
    errSpy.mockClear()

    const row = {
      id: 'row-c2',
      requestId: 'REQ-C2',
      venueId: 'venue-1',
      terminalId: 't-c2',
      orderId: 'order-c2',
      status: 'SENT', // nadie canceló: es una reconciliación normal
      createdAt: new Date('2026-08-11T10:00:00Z'),
    }
    tpr().findMany.mockResolvedValueOnce([row])
    cierreComunCon(row, { id: 'pay-c2', terminal: { serialNumber: 't-c2' } })

    await terminalPaymentService.reconcileStaleRequests(new Date('2026-08-11T10:10:00Z'))

    cerradaPorElCierreComun('REQ-C2', 'pay-c2') // sí se cerró (antes esta prueba pasaba sin cerrar nada: `findFirst` → null)
    const alerted = errSpy.mock.calls.some(c => String(c[0]).includes('🚨'))
    expect(alerted).toBe(false)
  })
})

describe('Audit round1 lost captured socket', () => {
  it('post-reservation socket loss never claims no authorization started', async () => {
    mockedGetServer().sockets.sockets.get.mockReturnValue(undefined)
    // 🔴 Se EXIGE el desenlace canónico incierto, no «algún error». Antes se rechazaba, y un
    // rechazo sale como HTTP 400: para un POS publicado eso significa «no se cobró» y le da
    // permiso para volver a pasar la tarjeta. La afirmación que este test guarda —«nunca
    // afirma que no se inició autorización»— sólo se cumple de verdad con `status:'timeout'`,
    // que los clientes ya publicados leen como incierto (504).
    // Cobro simple · S1: el POS ya no recibe el 504 al instante — SIGUE esperando y lo despierta el cierre de los 10 s (422
    // `failed`, «el cobro no llegó a la terminal»). Lo que se guarda sigue siendo «no afirmes que no se inició»: nunca FAILED aquí.
    prismaMock.$executeRaw.mockResolvedValue(1)
    let resuelto = false
    const p = terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId: 'lost-captured-socket' })).then(r => ((resuelto = true), r))
    await flush()
    await flush()
    expect(resuelto).toBe(false)
    const esperas = (terminalPaymentService as any).pendingPayments as Map<string, { resolve: (r: unknown) => void; timeout: NodeJS.Timeout }>
    const cierres = (terminalPaymentService as any).cierresSinRespuesta as Map<string, NodeJS.Timeout>
    clearTimeout(cierres.get('lost-captured-socket')!)
    cierres.delete('lost-captured-socket')
    const espera = esperas.get('lost-captured-socket')!
    clearTimeout(espera.timeout)
    esperas.delete('lost-captured-socket')
    espera.resolve({ requestId: 'lost-captured-socket', status: 'failed' })
    await p
    prismaMock.$executeRaw.mockResolvedValue(0)
    // 🔴 `failUndelivered` pasó de `updateMany` a SQL crudo el 21-sep (P1 de Codex: el sobre se FUSIONA
    // para no borrar una afirmación de cobro ya guardada). Aquí se comprueba lo que importa —que la
    // retención se escribe y NUNCA se marca FAILED—; la semántica exacta del UPDATE la fija la prueba de
    // integración contra Postgres (`unchargedReconciliation.integration`, «CONSERVA una afirmación»).
    const sqlDeRetencion = prismaMock.$executeRaw.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(sqlDeRetencion).toContain('UNKNOWN')
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'FAILED' }),
      }),
    )
  })
})

describe('Busy picker query budget', () => {
  it('P2 no anuncia libre una terminal cuya reserva viva quedó en otro venue', async () => {
    // La terminal se movió de sucursal y su cobro sin resolver quedó en la anterior. La reserva
    // es FÍSICA —del aparato, no del venue—, así que el picker de la sucursal nueva tiene que
    // verla OCUPADA; si la anuncia libre, se manda un segundo cobro al mismo aparato.
    // Se fija la FORMA de la consulta: acotarla por venue es exactamente lo que la ocultaba.
    // El retorno sigue siendo sólo el flag de ocupado — ningún dato financiero ajeno cruza.
    // 🔴 El mock SIMULA la base: devuelve la fila SÓLO si el `where` de verdad la alcanzaría.
    // Un mock que la devuelve pase lo que pase no guarda nada — con el filtro por venue
    // reintroducido seguiría diciendo «ocupada» y esta prueba pasaría por el motivo equivocado.
    // Así, si alguien vuelve a acotar la consulta al venue, la fila no se encuentra y esto FALLA.
    const filaViva = { terminalId: 't-movida', venueId: 'venue-viejo' }
    tpr().groupBy.mockImplementation(async ({ where }: any) => {
      const alcanzaElVenue = where.venueId === undefined || where.venueId === filaViva.venueId
      const alcanzaLaTerminal = where.terminalId?.in?.includes(filaViva.terminalId) ?? false
      return alcanzaElVenue && alcanzaLaTerminal ? [{ terminalId: filaViva.terminalId }] : []
    })

    // COMPORTAMIENTO: desde la sucursal NUEVA, la terminal se reporta OCUPADA.
    const busy = await terminalPaymentService.getBusyTerminalIds('venue-nuevo', ['t-movida'])
    expect(busy.has('t-movida')).toBe(true)
    // Y no se filtra nada más que el hecho de estar ocupada.
    expect([...busy]).toEqual(['t-movida'])
    for (const [query] of tpr().groupBy.mock.calls) {
      expect(query.where).not.toHaveProperty('venueId')
    }
  })

  it('aggregates every candidate in bounded batches without dropping the last terminal', async () => {
    const candidates = Array.from({ length: 201 }, (_, index) => 'terminal-' + index)
    tpr().groupBy.mockImplementation(async ({ where }: any) => where.terminalId.in.map((terminalId: string) => ({ terminalId })))
    const busy = await terminalPaymentService.getBusyTerminalIds('venue-1', candidates)
    expect(busy.size).toBe(201)
    expect(busy.has('terminal-200')).toBe(true)
    expect(tpr().groupBy).toHaveBeenCalledTimes(3)
    for (const [query] of tpr().groupBy.mock.calls) {
      expect(query.take).toBe(100)
      expect(query.where.terminalId.in.length).toBeLessThanOrEqual(100)
      expect(query.by).toEqual(['terminalId'])
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Lápida de admisión (H.5/H.6): contención de la transacción, choque de unicidad y réplica
// ═══════════════════════════════════════════════════════════════════════════
describe('TerminalPaymentService — lápida de admisión: contención, choque de unicidad y réplica', () => {
  const send = (overrides: Record<string, unknown>) => terminalPaymentService.sendPaymentToTerminal(baseRequest(overrides))
  const P2028 = Object.assign(new Error('Transaction already closed: A query cannot be executed on an expired transaction'), {
    code: 'P2028',
  })
  const P2034 = Object.assign(new Error('Transaction failed due to a write conflict or a deadlock. Please retry your transaction'), {
    code: 'P2034',
  })
  const errorDe = async (promesa: Promise<unknown>) =>
    promesa.then(
      () => {
        throw new Error('se esperaba un rechazo')
      },
      (e: unknown) => e as any,
    )

  it.each([
    ['P2028', P2028],
    ['P2034', P2034],
  ])(
    '(h) %s en la admisión ⇒ 503 TERMINAL_PAYMENT_ADMISSION_RETRY con details.requestId: «reintenta con la MISMA solicitud; todavía no se sabe»',
    async (_code, err) => {
      prismaMock.$transaction.mockImplementationOnce(() => Promise.reject(err))
      const error = await errorDe(send({ terminalId: 'T-TX', requestId: 'REQ-TX' }))
      expect(error).toBeInstanceOf(TerminalPaymentAdmissionRetryError)
      expect(error).toMatchObject({ statusCode: 503, code: 'TERMINAL_PAYMENT_ADMISSION_RETRY', details: { requestId: 'REQ-TX' } })
      expect(tpr().create).not.toHaveBeenCalled()
      expect(directEmit).not.toHaveBeenCalled()
    },
  )

  it('la transacción de admisión espera hasta 15 s y hasta 5 s por una conexión', async () => {
    const pending = send({ terminalId: 'T-OPTS', requestId: 'REQ-OPTS' })
    await flush()
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 15_000, maxWait: 5_000 })
    committedRequests({ 'REQ-OPTS': 'pay-opts' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-OPTS', status: 'success', paymentId: 'pay-opts' })
    expect((await pending).status).toBe('success')
  })

  it('P2002 al escribir la lápida (otra copia del MISMO requestId ganó) ⇒ relee y REPRODUCE su rechazo; nunca crea', async () => {
    const lapidaGanadora = {
      requestId: 'REQ-DUP',
      venueId: 'venue-1',
      terminalId: 't-dup',
      amountCents: 10000,
      tipCents: 0,
      orderId: null,
      status: 'FAILED',
      failureCode: 'REJECTED_TERMINAL_BUSY',
      resultJson: {
        requestId: 'REQ-DUP',
        status: 'failed',
        httpStatus: 409,
        code: 'TERMINAL_BUSY',
        message: 'La terminal T-DUP está ocupada por un cobro de $350.00 enviado hace 0 min',
        details: { requestId: 'REQ-DUP', blockingRequest: { requestId: 'REQ-A', amountCents: 35000, ageSeconds: 3 } },
      },
    }
    tpr()
      .findFirst.mockResolvedValueOnce(null) // la fila de esta solicitud todavía no se ve
      .mockResolvedValueOnce({
        requestId: 'REQ-A',
        venueId: 'venue-1',
        amountCents: 35000,
        senderDevice: null,
        createdAt: new Date(),
        status: 'PENDING',
      })
      .mockResolvedValueOnce(lapidaGanadora) // relectura tras el choque
    tpr().create.mockRejectedValueOnce(P2002)
    const error = await errorDe(send({ terminalId: 'T-DUP', requestId: 'REQ-DUP' }))
    expect(error).toBeInstanceOf(TerminalBusyError)
    expect(error.message).toBe(lapidaGanadora.resultJson.message)
    // A5: la réplica de una lápida vieja (sin `scope` guardado) lo deriva de su motivo.
    expect(error.details).toEqual({ ...lapidaGanadora.resultJson.details, scope: 'TERMINAL' })
    expect(tpr().create).toHaveBeenCalledTimes(1) // sólo la lápida que chocó: ninguna fila que ocupe la terminal
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('P2002 al crear el cobro sin que aparezca la fila de esta solicitud ⇒ re-decide UNA vez bajo el candado y, si sigue sin poder, 503 — nunca un «no se creó» sin lápida', async () => {
    tpr().create.mockRejectedValue(P2002) // la ranura choca siempre y nunca se ve quién la ocupa
    const error = await errorDe(send({ terminalId: 'T-GHOST', requestId: 'REQ-GHOST' }))
    expect(error).toBeInstanceOf(TerminalPaymentAdmissionRetryError)
    expect(error).toMatchObject({ statusCode: 503, code: 'TERMINAL_PAYMENT_ADMISSION_RETRY', details: { requestId: 'REQ-GHOST' } })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(tpr().create).toHaveBeenCalledTimes(2)
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('sin requestId del cliente, el choque de ranura sigue saliendo como TERMINAL_BUSY y no escribe lápida (nada podría reproducirla)', async () => {
    tpr().create.mockRejectedValueOnce(P2002)
    tpr()
      .findFirst.mockResolvedValueOnce(null) // la fila propia antes del choque
      .mockResolvedValueOnce(null) // bloqueador bajo el candado: no se ve
      // Este cobro va SIN orden, así que la admisión comprueba además si la terminal arrastra una venta sin
      // desenlace — el rastro del «rodeo del pago rápido» (P1-2 de Codex). Aquí no hay ninguna.
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null) // relectura tras el choque: la fila propia no existe
      .mockResolvedValueOnce({
        requestId: 'REQ-HOLD',
        venueId: 'venue-1',
        amountCents: 5000,
        senderDevice: null,
        createdAt: new Date(),
        status: 'PENDING',
      })
    const error = await errorDe(send({ terminalId: 'T-LEGACY' }))
    expect(error).toBeInstanceOf(TerminalBusyError)
    expect(error.details.blockingRequest.requestId).toBe('REQ-HOLD')
    expect(error.details.requestId).toBeUndefined()
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data.status).toBe('PENDING')
    expect(directEmit).not.toHaveBeenCalled()
  })

  it.each([
    { failureCode: 'REJECTED_TERMINAL_NOT_CONNECTED', httpStatus: 404, code: 'TERMINAL_NOT_CONNECTED', clase: TerminalUnavailableError },
    { failureCode: 'REJECTED_TERMINAL_NO_SOCKET', httpStatus: 422, code: 'TERMINAL_NO_SOCKET', clase: TerminalUnavailableError },
    { failureCode: 'REJECTED_TERMINAL_OTHER_VENUE', httpStatus: 403, code: 'TERMINAL_NOT_IN_VENUE', clase: TerminalUnavailableError },
    { failureCode: 'REJECTED_TERMINAL_BUSY', httpStatus: 409, code: 'TERMINAL_BUSY', clase: TerminalBusyError },
    { failureCode: 'REJECTED_ORDER_BUSY', httpStatus: 409, code: 'TERMINAL_BUSY', clase: TerminalBusyError },
    { failureCode: 'REJECTED_ORDER_CANCELLED', httpStatus: 400, code: 'ORDER_CANCELLED_NO_NEW_CHARGE', clase: BadRequestError },
    { failureCode: 'REJECTED_ORDER_PAID', httpStatus: 409, code: 'ORDER_ALREADY_PAID', clase: OrderAlreadyPaidError },
    { failureCode: 'REJECTED_ORDER_NOT_FOUND', httpStatus: 400, code: 'ORDER_NOT_FOUND', clase: BadRequestError },
    { failureCode: 'REJECTED_ORDER_RAPPI_CASH', httpStatus: 412, code: 'RAPPI_CASH_ORDER_CASH_ONLY', clase: AppError },
    { failureCode: 'REJECTED_ORDER_PAID_BY_CARD', httpStatus: 412, code: 'ONLINE_ORDER_PAID_BY_CARD', clase: AppError },
    // hz:e9ce0be7:D53
    { failureCode: 'REJECTED_ORDER_BALANCE_CHANGED', httpStatus: 412, code: 'ORDER_BALANCE_CHANGED', clase: AppError },
    // hz:ddfcd1d0:D5 (Codex r7 #3)
    { failureCode: 'REJECTED_VENUE_SALES_DISABLED', httpStatus: 403, code: 'VENUE_SALES_DISABLED', clase: AppError },
    // hz:77a30fe8:D2
    { failureCode: 'REJECTED_VENUE_NOT_OPERATIONAL', httpStatus: 412, code: 'VENUE_NOT_OPERATIONAL', clase: AppError },
  ])(
    'la réplica de una lápida $failureCode reproduce el rechazo ($httpStatus $code) aunque su respuesta guardada no se pueda leer',
    async ({ failureCode, httpStatus, code, clase }) => {
      tpr().findFirst.mockResolvedValueOnce({
        requestId: 'REQ-L',
        venueId: 'venue-1',
        terminalId: 't-l',
        amountCents: 10000,
        tipCents: 0,
        orderId: null,
        status: 'FAILED',
        failureCode,
        resultJson: null,
      })
      const error = await errorDe(send({ terminalId: 'T-L', requestId: 'REQ-L' }))
      expect(error).toBeInstanceOf(clase)
      expect(error).toMatchObject({ statusCode: httpStatus, code, details: { requestId: 'REQ-L' } })
      expect(error.message).toEqual(expect.any(String))
      expect(tpr().create).not.toHaveBeenCalled()
      expect(directEmit).not.toHaveBeenCalled()
    },
  )

  it('🔴 hz:ddfcd1d0:D5 (Codex r7 #3): con las ventas apagadas no se manda un cobro nuevo a la terminal; queda lápida con el 403', async () => {
    prismaMock.venue.findUnique.mockResolvedValueOnce({ salesEnabled: false } as any)
    const error = await errorDe(send({ terminalId: 'T-ALM', requestId: 'REQ-ALM' }))
    expect(error).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED', details: { requestId: 'REQ-ALM' } })
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_VENUE_SALES_DISABLED' })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it.each([
    ['SUSPENDED', 'Esta sucursal está suspendida temporalmente. Contacta al administrador para más información.'],
    ['ADMIN_SUSPENDED', 'Esta sucursal ha sido suspendida por el administrador. Contacta a soporte para más información.'],
    ['CLOSED', 'Esta sucursal ha sido cerrada permanentemente.'],
  ])(
    '🔴 hz:77a30fe8:D2: sucursal %s: el cobro no sale a la terminal, 412 con su texto, y el reintento repite lo mismo',
    async (status, texto) => {
      prismaMock.venue.findUnique.mockResolvedValueOnce({ salesEnabled: true, status } as any)
      const error = await errorDe(send({ terminalId: 'T-SUS', requestId: 'REQ-SUS' }))
      expect(error).toMatchObject({ statusCode: 412, code: 'VENUE_NOT_OPERATIONAL', message: texto, details: { requestId: 'REQ-SUS' } })
      const lapida = tpr().create.mock.calls[0][0].data
      expect(lapida).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_VENUE_NOT_OPERATIONAL' })

      // La copia tardía del MISMO POST llega con la sucursal ya reactivada: el mismo rechazo, sin cobro nuevo.
      tpr().findFirst.mockResolvedValueOnce({ ...lapida })
      const repetido = await errorDe(send({ terminalId: 'T-SUS', requestId: 'REQ-SUS' }))
      expect(repetido).toMatchObject({ statusCode: 412, code: 'VENUE_NOT_OPERATIONAL', message: texto, details: { requestId: 'REQ-SUS' } })
      expect(tpr().create).toHaveBeenCalledTimes(1)
      expect(directEmit).not.toHaveBeenCalled()
    },
  )

  it('hz:77a30fe8:D2: un cobro que YA salió se contesta con el suyo, sin mirar la sucursal', async () => {
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-YA',
      venueId: 'venue-1',
      terminalId: 't-ya',
      amountCents: 10000,
      tipCents: 0,
      orderId: null,
      status: 'COMPLETED',
      failureCode: null,
      paymentId: 'pay-ya',
      resultJson: { requestId: 'REQ-YA', status: 'success' },
    })
    prismaMock.venue.findUnique.mockClear()
    await expect(send({ terminalId: 'T-YA', requestId: 'REQ-YA' })).resolves.toMatchObject({ status: 'success', paymentId: 'pay-ya' })
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(tpr().create).not.toHaveBeenCalled()
  })

  it('P2 el 409 de la orden trae details.scope ORDER y el de la terminal TERMINAL', async () => {
    // A5 (contrato SERVIDOR → POS): el POS distingue «esta VENTA tiene un cobro pendiente» de «esta TERMINAL está ocupada».
    // VIVO, terminal: el bloqueador se ve bajo el candado de la terminal.
    tpr().findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      requestId: 'REQ-T',
      venueId: 'venue-1',
      amountCents: 5000,
      senderDevice: null,
      createdAt: new Date(),
      status: 'UNKNOWN',
    })
    const terminal = await errorDe(send({ terminalId: 'T-SC1', requestId: 'REQ-SC1' }))
    expect(terminal).toBeInstanceOf(TerminalBusyError)
    expect(terminal.details).toMatchObject({ scope: 'TERMINAL', requestId: 'REQ-SC1', blockingRequest: { requestId: 'REQ-T' } })
    // …y la lápida guarda el mismo `details` (la réplica lo reproduce igual).
    expect(tpr().create.mock.calls[0][0].data.resultJson.details).toMatchObject({ scope: 'TERMINAL' })

    // VIVO, orden: la terminal está libre, pero la VENTA tiene un cobro sin desenlace (en otra terminal).
    tpr().create.mockClear()
    tpr()
      .findFirst.mockResolvedValueOnce(null) // la fila propia
      .mockResolvedValueOnce(null) // nadie ocupa la terminal
      .mockResolvedValueOnce(null) // la fila propia, otra vez bajo el candado de la orden
      .mockResolvedValueOnce({
        requestId: 'REQ-O',
        venueId: 'venue-1',
        amountCents: 5000,
        senderDevice: null,
        createdAt: new Date(),
        status: 'UNKNOWN',
      })
    const orden = await errorDe(send({ terminalId: 'T-SC2', requestId: 'REQ-SC2', orderId: 'order-sc' }))
    expect(orden).toBeInstanceOf(TerminalBusyError)
    expect(orden.details).toMatchObject({ scope: 'ORDER', requestId: 'REQ-SC2', blockingRequest: { requestId: 'REQ-O' } })
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({
      failureCode: 'REJECTED_ORDER_BUSY',
      resultJson: { details: { scope: 'ORDER' } },
    })

    // RÉPLICA de lápidas viejas (sin `scope` guardado): se deriva del motivo.
    for (const [failureCode, scope] of [
      ['REJECTED_ORDER_BUSY', 'ORDER'],
      ['REJECTED_TERMINAL_BUSY', 'TERMINAL'],
    ] as const) {
      tpr().findFirst.mockResolvedValueOnce({
        requestId: `REQ-R-${scope}`,
        venueId: 'venue-1',
        terminalId: 't-r',
        amountCents: 10000,
        tipCents: 0,
        orderId: null,
        status: 'FAILED',
        failureCode,
        resultJson: null,
      })
      const replica = await errorDe(send({ terminalId: 'T-R', requestId: `REQ-R-${scope}` }))
      expect(replica).toBeInstanceOf(TerminalBusyError)
      expect(replica.details.scope).toBe(scope)
    }
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('una copia con OTRO contrato sobre una lápida es conflicto de solicitud: no hereda el rechazo ajeno', async () => {
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-L2',
      venueId: 'venue-1',
      terminalId: 't-l2',
      amountCents: 10000,
      tipCents: 0,
      orderId: null,
      status: 'FAILED',
      failureCode: 'REJECTED_TERMINAL_NOT_CONNECTED',
      resultJson: null,
    })
    await expect(send({ terminalId: 'T-L2', requestId: 'REQ-L2', amountCents: 20000 })).rejects.toThrow(
      'Esta solicitud ya pertenece a otro cobro',
    )
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('la terminal de OTRO venue se rechaza en el servicio, bajo el candado y con su lápida (403 TERMINAL_NOT_IN_VENUE)', async () => {
    mockedGetTerminal.mockReturnValueOnce({ socketId: 'sock-x', venueId: 'venue-OTRO', terminalId: 't-x', terminalPaymentAckVersion: 1 })
    const error = await errorDe(send({ terminalId: 'T-X', requestId: 'REQ-X2' }))
    expect(error).toBeInstanceOf(TerminalUnavailableError)
    expect(error).toMatchObject({ statusCode: 403, code: 'TERMINAL_NOT_IN_VENUE', details: { requestId: 'REQ-X2' } })
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({
      requestId: 'REQ-X2',
      status: 'FAILED',
      failureCode: 'REJECTED_TERMINAL_OTHER_VENUE',
    })
    expect(directEmit).not.toHaveBeenCalled()
  })
})

describe('Codex R1 (P2) · resolvePendingFromDurableState consulta por LOTES acotados', () => {
  it('con 250 esperas en memoria hace 3 consultas de a lo sumo 100 ids, nunca una sola con todos', async () => {
    const { terminalPaymentService } = await import('../../../src/services/terminal-payment.service')
    const mapa = (terminalPaymentService as unknown as { pendingPayments: Map<string, { requestId: string }> }).pendingPayments
    const ids = Array.from({ length: 250 }, (_, i) => `lote-${i}`)
    for (const id of ids) mapa.set(id, { requestId: id })
    const findMany = prismaMock.terminalPaymentRequest.findMany as jest.Mock
    findMany.mockReset()
    findMany.mockResolvedValue([])
    try {
      const r = await terminalPaymentService.resolvePendingFromDurableState()
      expect(r).toEqual({ resolved: 0, checked: 250 })
      expect(findMany).toHaveBeenCalledTimes(3)
      const tamanos = findMany.mock.calls.map(([args]) => (args.where.requestId.in as string[]).length)
      expect(tamanos).toEqual([100, 100, 50])
      for (const [args] of findMany.mock.calls) expect(args.take).toBe((args.where.requestId.in as string[]).length)
    } finally {
      for (const id of ids) mapa.delete(id)
    }
  })
})

describe('Codex S1 r2 (R2-4) · el POS que sigue esperando recibe el desenlace FINAL, no el 504', () => {
  const cerradaNoCobrada = {
    requestId: 'REQ-NC',
    venueId: 'venue-nc',
    status: TerminalPaymentRequestStatus.FAILED,
    paymentId: null,
    failureCode: 'NO_EVIDENCE_AFTER_WINDOW',
    cancelDisposition: null,
    resultJson: { requestId: 'REQ-NC', status: 'failed', outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW', noChargeCause: 'ACK_TIMEOUT' },
  }
  const svc = () => terminalPaymentService as any
  function esperaDelPos() {
    const resolve = jest.fn()
    const timeout = setTimeout(() => undefined, 60_000)
    svc().pendingPayments.set('REQ-NC', { resolve, reject: jest.fn(), timeout, requestId: 'REQ-NC', terminalId: 't', venueId: 'venue-nc' })
    return { resolve, timeout }
  }
  afterEach(() => {
    const p = svc().pendingPayments.get('REQ-NC')
    if (p) clearTimeout(p.timeout)
    svc().pendingPayments.delete('REQ-NC')
  })

  it('fila cerrada «no cobrada» con el POS aún esperando: el rescate del vigía le contesta `failed` (422), no espera al 504', async () => {
    const { resolve } = esperaDelPos()
    const findMany = tpr().findMany as jest.Mock
    findMany.mockReset().mockResolvedValue([cerradaNoCobrada])
    ;(tpr().findFirst as jest.Mock).mockReset().mockResolvedValue(cerradaNoCobrada)
    const r = await terminalPaymentService.resolvePendingFromDurableState()
    expect(r).toEqual({ resolved: 1, checked: 1 })
    expect(findMany.mock.calls[0][0].where).not.toHaveProperty('status')
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'REQ-NC', status: 'failed', outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW' }))
    expect(svc().pendingPayments.has('REQ-NC')).toBe(false)
  })

  it('Codex S1 r3 (R3-7) · el lote leyó «no cobrada» pero la fila ya cerró con su cobro: el POS recibe el cobro (lectura fresca), nunca el negativo viejo', async () => {
    const { resolve } = esperaDelPos()
    ;(tpr().findMany as jest.Mock).mockReset().mockResolvedValue([cerradaNoCobrada])
    ;(tpr().findFirst as jest.Mock).mockReset().mockResolvedValue({
      ...cerradaNoCobrada,
      status: TerminalPaymentRequestStatus.COMPLETED,
      paymentId: 'pay-1',
      failureCode: null,
      resultJson: { requestId: 'REQ-NC', status: 'success', paymentId: 'pay-1' },
    })
    await terminalPaymentService.resolvePendingFromDurableState()
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ status: 'success', paymentId: 'pay-1' }))
  })

  it('…y una fila todavía sin desenlace (UNKNOWN en sus 10 s) no se contesta', async () => {
    const { resolve } = esperaDelPos()
    ;(tpr().findMany as jest.Mock).mockReset().mockResolvedValue([
      { ...cerradaNoCobrada, status: TerminalPaymentRequestStatus.UNKNOWN, failureCode: null, resultJson: { status: 'timeout' } },
    ])
    expect(await terminalPaymentService.resolvePendingFromDurableState()).toEqual({ resolved: 0, checked: 1 })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('al vencer el long-poll con la fila ya final negativa contesta ese final', async () => {
    ;(tpr().findFirst as jest.Mock).mockReset().mockResolvedValue(cerradaNoCobrada)
    expect(await svc().desenlaceDurableAlVencer('REQ-NC', 'venue-nc')).toMatchObject({ requestId: 'REQ-NC', status: 'failed' })
  })

  it('entrega fallida que ya no puede entrar a «sin respuesta» (otro la cerró): despierta al POS con la fila', async () => {
    const entrar = jest.spyOn(svc(), 'entrarSinRespuestaYProgramar').mockResolvedValue(false)
    const despertar = jest.spyOn(svc(), 'resolverEsperaDelPos').mockResolvedValue(true)
    try {
      await svc().failUndelivered('REQ-NC', 'venue-nc', 'SOCKET_NOT_FOUND', 't')
      expect(despertar).toHaveBeenCalledWith('REQ-NC', 'venue-nc')
    } finally {
      entrar.mockRestore()
      despertar.mockRestore()
    }
  })
})

describe('Codex S1 r4 (R4-A) · UNA lectura decide qué se le contesta al POS que espera', () => {
  const base = { requestId: 'REQ-L', venueId: 'venue-l', paymentId: null, cancelDisposition: null, noResponseAt: null }
  const leer = (fila: Record<string, unknown>) => {
    ;(tpr().findFirst as jest.Mock).mockReset().mockResolvedValue({ ...base, ...fila })
    return (terminalPaymentService as any).leerParaLaEspera('REQ-L', 'venue-l')
  }

  it('con desenlace final ⇒ FINAL con ese final', async () => {
    const r = await leer({ status: TerminalPaymentRequestStatus.FAILED, failureCode: 'NO_EVIDENCE_AFTER_WINDOW', resultJson: { status: 'failed', outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW' } })
    expect(r).toMatchObject({ tipo: 'FINAL', resultado: expect.objectContaining({ status: 'failed' }) })
  })

  it('en «sin respuesta» sin decisión ⇒ EN_ESPERA (el POS sigue esperando)', async () => {
    expect(await leer({ status: TerminalPaymentRequestStatus.UNKNOWN, failureCode: null, noResponseAt: new Date(), resultJson: { status: 'timeout' } })).toEqual({ tipo: 'EN_ESPERA' })
  })

  it('ni final ni en espera ⇒ SIN_FINAL (se contesta el `timeout` de siempre)', async () => {
    expect(await leer({ status: TerminalPaymentRequestStatus.UNKNOWN, failureCode: null, noResponseAt: null, resultJson: { status: 'timeout' } })).toEqual({ tipo: 'SIN_FINAL' })
  })

  it('un «no cobrado» con un «sí» de la terminal guardado NO es final para despertar al POS', async () => {
    const r = await leer({
      status: TerminalPaymentRequestStatus.FAILED,
      failureCode: 'NO_EVIDENCE_AFTER_WINDOW',
      resultJson: { status: 'failed', outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW', claimedSuccess: { status: 'success' } },
    })
    expect(r).toEqual({ tipo: 'SIN_FINAL' })
  })
})

describe('desenlaceCanonico — ventana de confirmación', () => {
  it('FAILED/NO_EVIDENCE_AFTER_WINDOW acredita «no se cobró» con clase SERVER (la ventana venció sin webhook, historial ni cajero)', () => {
    expect(desenlaceCanonico({ status: TerminalPaymentRequestStatus.FAILED, failureCode: 'NO_EVIDENCE_AFTER_WINDOW' })).toEqual({
      outcome: 'NOT_CHARGED',
      outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW',
      evidenceClass: 'SERVER',
    })
  })

  it('un TIMED_OUT con resultado de la terminal pero sin código sigue UNRESOLVED: la ventana todavía no venció', () => {
    expect(
      desenlaceCanonico({ status: TerminalPaymentRequestStatus.TIMED_OUT, failureCode: null, resultJson: { status: 'timeout' } }).outcome,
    ).toBe('UNRESOLVED')
  })
})

describe('programarLiberacionPorVentana', () => {
  it('a los 30 s llama a releaseUnprovenNegative con origen TIMER, una sola vez por solicitud, y no retiene el proceso', () => {
    jest.useFakeTimers()
    try {
      const spy = jest.spyOn(terminalPaymentService, 'releaseUnprovenNegative').mockResolvedValue('NOT_ELIGIBLE')
      const svc = terminalPaymentService as any
      svc.programarLiberacionPorVentana('req-t', 'venue-t')
      svc.programarLiberacionPorVentana('req-t', 'venue-t') // idempotente: un solo temporizador
      jest.advanceTimersByTime(UNPROVEN_NEGATIVE_WINDOW_MS - 1)
      expect(spy).not.toHaveBeenCalled()
      jest.advanceTimersByTime(2)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('req-t', 'venue-t', 'TIMER')
      expect((svc.ventanasProgramadas as Map<string, unknown>).has('req-t')).toBe(false)
      spy.mockRestore()
    } finally {
      jest.useRealTimers()
    }
  })
})

// ── Codex r1 · P1-B: el barrido de 30 min de las filas LIBERADAS avanza (keyset), no relee las mismas 200 ──
describe('P1-B · reconcileUnknownRequests pagina las filas liberadas por keyset (updatedAt, id) con tope de lotes', () => {
  const logger = require('@/config/logger').default
  const now = new Date('2026-09-16T12:00:00.000Z')
  const fila = (prefijo: string, i: number, extra: Record<string, unknown>) => ({
    id: `${prefijo}-id-${String(i).padStart(5, '0')}`,
    requestId: `${prefijo}-req-${i}`,
    venueId: 'venue-1',
    terminalId: 't-1',
    orderId: `o-${i}`,
    amountCents: 10_000,
    tipCents: 0,
    createdAt: new Date(now.getTime() - 25 * 60_000),
    // Dos filas por instante: el desempate por `id` es lo que hace estable el cursor.
    updatedAt: new Date(now.getTime() - 20 * 60_000 + Math.floor(i / 2) * 1000),
    ...extra,
  })
  const liberada = (i: number) => fila('rel', i, { status: 'TIMED_OUT', failureCode: 'AUTO_RELEASED' })
  const porVentana = (i: number) => fila('win', i, { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW' })
  const esLiberadas = (where: any) => where?.status === 'TIMED_OUT' && !!where?.failureCode?.in
  const esVentana = (where: any) => where?.status === 'FAILED' && where?.failureCode === 'NO_EVIDENCE_AFTER_WINDOW'
  /** La etiqueta que `findReconcilablePayment` busca (Codex r2, P2-N1: vive en la primera rama del `OR`). */
  const etiquetaBuscada = (where: any) => where?.OR?.[0]?.processorData?.equals

  beforeEach(() => {
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.payment.findFirst.mockReset().mockResolvedValue(null)
  })

  it('con findMany devolviendo 200, 200 y 3 filas liberadas (y 200 + 1 por ventana) las recorre TODAS: tres/dos consultas con el cursor de la última fila del lote anterior', async () => {
    const paginasLiberadas = [
      Array.from({ length: 200 }, (_, i) => liberada(i)),
      Array.from({ length: 200 }, (_, i) => liberada(200 + i)),
      [400, 401, 402].map(liberada),
    ]
    const paginasVentana = [Array.from({ length: 200 }, (_, i) => porVentana(i)), [porVentana(200)]]
    tpr().findMany.mockImplementation(async ({ where }: any) => {
      if (esLiberadas(where)) return paginasLiberadas.shift() ?? []
      if (esVentana(where)) return paginasVentana.shift() ?? []
      return []
    })
    await terminalPaymentService.reconcileUnknownRequests(now)
    const llamadas = tpr().findMany.mock.calls.map(([args]: any[]) => args)
    const deLiberadas = llamadas.filter((a: any) => esLiberadas(a.where))
    const deVentana = llamadas.filter((a: any) => esVentana(a.where))
    expect(deLiberadas).toHaveLength(3)
    expect(deVentana).toHaveLength(2)
    for (const a of [...deLiberadas, ...deVentana]) {
      expect(a.take).toBe(200)
      expect(a.orderBy).toEqual([{ updatedAt: 'asc' }, { id: 'asc' }])
    }
    // Primera consulta SIN cursor; segunda y tercera con el cursor keyset de la última fila del lote anterior.
    expect(deLiberadas[0].where.OR).toBeUndefined()
    const ultima1 = liberada(199)
    expect(deLiberadas[1].where.OR).toEqual([
      { updatedAt: { gt: ultima1.updatedAt } },
      { updatedAt: ultima1.updatedAt, id: { gt: ultima1.id } },
    ])
    const ultima2 = liberada(399)
    expect(deLiberadas[2].where.OR).toEqual([
      { updatedAt: { gt: ultima2.updatedAt } },
      { updatedAt: ultima2.updatedAt, id: { gt: ultima2.id } },
    ])
    const ultimaV = porVentana(199)
    expect(deVentana[1].where.OR).toEqual([
      { updatedAt: { gt: ultimaV.updatedAt } },
      { updatedAt: ultimaV.updatedAt, id: { gt: ultimaV.id } },
    ])
    // Y el filtro de la ventana de 30 min se conserva en TODAS las consultas (el cursor se le suma, no lo sustituye). D26: en las
    // soltadas va dentro de un AND, junto a las 3 h desde el cancel del POS (el `OR` de arriba es del cursor).
    for (const a of deVentana) expect(a.where.updatedAt).toEqual({ gte: expect.any(Date) })
    for (const a of deLiberadas)
      expect(a.where.AND).toEqual([{ OR: [{ updatedAt: { gte: expect.any(Date) } }, { cancelRequestedAt: { gte: expect.any(Date) } }] }])
    // Se procesaron las 403 + 201: cada fila buscó su Payment reconciliable.
    const buscadas = prismaMock.payment.findFirst.mock.calls.map(([a]: any[]) => etiquetaBuscada(a.where))
    expect(buscadas.filter((r: string) => r?.startsWith('rel-req-'))).toHaveLength(403)
    expect(buscadas.filter((r: string) => r?.startsWith('win-req-'))).toHaveLength(201)
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('batch cap'), expect.anything())
  })

  it('el tope corta: con lotes de 200 sin fin se detiene en 25 (5 000 filas) y lo avisa con logger.warn', async () => {
    let n = 0
    tpr().findMany.mockImplementation(async ({ where }: any) => {
      if (esLiberadas(where)) return Array.from({ length: 200 }, () => liberada(n++))
      return []
    })
    await terminalPaymentService.reconcileUnknownRequests(now)
    const deLiberadas = tpr().findMany.mock.calls.filter(([a]: any[]) => esLiberadas(a.where))
    expect(deLiberadas).toHaveLength(25)
    expect(
      prismaMock.payment.findFirst.mock.calls.filter(([a]: any[]) => String(etiquetaBuscada(a.where)).startsWith('rel-req-')),
    ).toHaveLength(5000)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('batch cap'), expect.objectContaining({ lotes: 25, filas: 5000 }))
  })
})

// ── Codex r2 · P1-D: la sonda pasa TODAS las señales positivas del sobre de la bandeja a `closeRow`, no sólo paymentId ──
describe('P1-D (r2) · handleProbeResultFromSocket conserva las señales positivas del finalResult', () => {
  it('un RESOLVED/success con paymentId, transactionId, authorizationCode, reference, readMode y approved llega a closeRow con las seis', async () => {
    const svc = terminalPaymentService as any
    tpr().findFirst.mockResolvedValue({
      id: 'row-p',
      status: 'UNKNOWN',
      acknowledgedAt: null,
      lastDeliveredAt: null,
      deliveryProvenance: null,
      expiresAt: new Date(0),
      terminalId: 't-probe',
    })
    const closeRow = jest.spyOn(svc, 'closeRow').mockResolvedValue({ requestId: 'REQ-PROBE', status: 'timeout' })
    try {
      const ok = await svc.handleProbeResultFromSocket(
        {
          requestId: 'REQ-PROBE',
          disposition: 'RESOLVED',
          finalResult: {
            requestId: 'REQ-PROBE',
            status: 'success',
            paymentId: 'pay-p',
            transactionId: 'tx-p',
            authorizationCode: 'A1',
            reference: 'ref-p',
            readMode: 'CONTACTLESS',
            approved: true,
            errorMessage: 'ok',
            completedAt: '2026-09-16T00:00:00.000Z', // NO es señal positiva: no viaja
          },
        },
        { socketId: 'sock-t-probe', terminalId: 't-probe', venueId: 'venue-1' },
      )
      expect(ok).toBe(true)
      expect(closeRow).toHaveBeenCalledTimes(1)
      expect(closeRow.mock.calls[0][2]).toEqual({
        requestId: 'REQ-PROBE',
        status: 'success',
        paymentId: 'pay-p',
        transactionId: 'tx-p',
        authorizationCode: 'A1',
        reference: 'ref-p',
        readMode: 'CONTACTLESS',
        approved: true,
        errorMessage: 'ok',
      })
    } finally {
      closeRow.mockRestore()
    }
  })

  it('las señales vacías o de tipo equivocado no viajan (una cadena vacía o un `approved: "yes"` no afirman nada)', async () => {
    const svc = terminalPaymentService as any
    tpr().findFirst.mockResolvedValue({
      id: 'row-q',
      status: 'UNKNOWN',
      acknowledgedAt: null,
      lastDeliveredAt: null,
      deliveryProvenance: null,
      expiresAt: new Date(0),
      terminalId: 't-probe',
    })
    const closeRow = jest.spyOn(svc, 'closeRow').mockResolvedValue({ requestId: 'REQ-PROBE-2', status: 'timeout' })
    try {
      await svc.handleProbeResultFromSocket(
        {
          requestId: 'REQ-PROBE-2',
          disposition: 'RESOLVED',
          finalResult: { requestId: 'REQ-PROBE-2', status: 'success', transactionId: '', reference: 7, approved: 'yes', readMode: null },
        },
        { socketId: 'sock-t-probe', terminalId: 't-probe', venueId: 'venue-1' },
      )
      expect(closeRow.mock.calls[0][2]).toEqual({ requestId: 'REQ-PROBE-2', status: 'success' })
    } finally {
      closeRow.mockRestore()
    }
  })
})

// ── Revisión final de la rama (17-sep) · A: el POS se entera SOLO de la liberación y de la declaración (Important #1) ──
//
// Antes: `handlePaymentResultFromSocket` resolvía la espera del long-poll AL INSTANTE con el sobre degradado (`timeout` ⇒ 504).
// El POS sondeaba tres veces, leía TIMED_OUT sin veredicto y se quedaba en «Estamos confirmando el cobro…» hasta un «Volver a
// consultar» manual — y el `pending.resolve` de la liberación ya no encontraba a nadie. Ahora un `timeout` CON sobre de la
// terminal (= la fila ENTRÓ a la ventana) deja la espera viva para que la resuelva la ventana, la declaración o el dinero.
describe('Revisión final · A: el long-poll del POS no se rinde al entrar en la VENTANA', () => {
  type Espera = { resolve: (r: unknown) => void; timeout: NodeJS.Timeout; venueId: string }
  const esperas = () => (terminalPaymentService as any).pendingPayments as Map<string, Espera>
  const programadas = () => (terminalPaymentService as any).ventanasProgramadas as Map<string, NodeJS.Timeout>
  const socket = { terminalId: 't-default', venueId: 'venue-1', socketId: 'sock-t-default' }

  /** Un cobro con su long-poll VIVO. `estado.valor` es lo que recibiría el POS. La fila le pertenece al socket de la terminal. */
  async function cobroEnEspera(requestId: string) {
    const estado: { resuelto: boolean; valor?: Record<string, unknown> } = { resuelto: false }
    void terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId })).then(v => {
      estado.resuelto = true
      estado.valor = v as unknown as Record<string, unknown>
    })
    await flush()
    expect(esperas().has(requestId)).toBe(true)
    tpr().findFirst.mockResolvedValue({ id: `row-${requestId}`, requestId, status: 'SENT', failureCode: null, updatedAt: new Date() })
    return estado
  }

  afterEach(() => {
    for (const [id, p] of esperas()) {
      clearTimeout(p.timeout)
      esperas().delete(id)
      p.resolve({ requestId: id, status: 'timeout' })
    }
    for (const t of programadas().values()) clearTimeout(t)
    programadas().clear()
  })

  // Cobro simple · S1: ya no es la VENTANA (TIMED_OUT, 30 s) sino «sin respuesta» (UNKNOWN + `noResponseAt`, 10 s). El POS sigue
  // esperando mientras la FILA esté en sus 10 s; lo contesta el cierre (`cerrarSinRespuesta` → 422 `failed`) o el dinero.
  const enSinRespuesta = (requestId: string) => {
    prismaMock.$executeRaw.mockResolvedValue(1)
    tpr().findFirst.mockResolvedValue({ id: `row-${requestId}`, requestId, status: 'UNKNOWN', noResponseAt: new Date(), failureCode: null, updatedAt: new Date() })
  }
  const cierres = () => (terminalPaymentService as any).cierresSinRespuesta as Map<string, NodeJS.Timeout>
  afterEach(() => {
    for (const t of cierres().values()) clearTimeout(t)
    cierres().clear()
    prismaMock.$executeRaw.mockResolvedValue(0)
  })

  it('un `timeout` de la terminal entra a «sin respuesta» (noResponseAt) y NO resuelve ni borra la espera: decide el cierre de los 10 s', async () => {
    const estado = await cobroEnEspera('REQ-A-TIMEOUT')
    enSinRespuesta('REQ-A-TIMEOUT')
    const handled = await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-A-TIMEOUT', status: 'timeout', errorMessage: 'No pude verificar el resultado' },
      socket,
    )
    await flush()
    await flush()
    const sql = prismaMock.$executeRaw.mock.calls.map((c: unknown[]) => (c[0] as string[]).join('?'))
    expect(sql.some((q: string) => q.includes('"noResponseAt" = COALESCE'))).toBe(true)
    expect(estado.resuelto).toBe(false)
    expect(esperas().has('REQ-A-TIMEOUT')).toBe(true)
    expect(handled).toBe(true)
    expect(cierres().has('REQ-A-TIMEOUT')).toBe(true)
  })

  it('un `failed` SIN evidencia (degradado a «sin respuesta») tampoco la resuelve', async () => {
    const estado = await cobroEnEspera('REQ-A-FAILED')
    enSinRespuesta('REQ-A-FAILED')
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-A-FAILED', status: 'failed', errorMessage: 'SDK U100' },
      socket,
    )
    await flush()
    await flush()
    expect(estado.resuelto).toBe(false)
    expect(esperas().has('REQ-A-FAILED')).toBe(true)
  })

  it('regresión: un `failed` CON evidencia (PROCESSOR_DECLINED) la resuelve al instante con el FAILED de la terminal', async () => {
    const estado = await cobroEnEspera('REQ-A-DECLINED')
    // Codex S1 r5 (R5-A): el negativo sale de la lectura única de la fila (`leerParaLaEspera`, la que pide `noResponseAt`), que ya
    // ve lo que `closeRow` escribió; el camino real contra Postgres está en `cobroSimple.elAprobadoManda` (CONTROL de R5-A).
    const enVuelo = { id: 'row-REQ-A-DECLINED', requestId: 'REQ-A-DECLINED', status: 'SENT', failureCode: null, updatedAt: new Date() }
    const declinada = {
      requestId: 'REQ-A-DECLINED',
      status: 'FAILED',
      failureCode: 'TPV_CONFIRMED_NO_CHARGE',
      paymentId: null,
      cancelDisposition: null,
      noResponseAt: null,
      resultJson: { requestId: 'REQ-A-DECLINED', status: 'failed', outcomeEvidence: 'PROCESSOR_DECLINED', errorMessage: 'Declinada' },
    }
    tpr().findFirst.mockImplementation(async (args: any) => (args?.select?.noResponseAt ? declinada : enVuelo))
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-A-DECLINED', status: 'failed', outcomeEvidence: 'PROCESSOR_DECLINED', errorMessage: 'Declinada' },
      socket,
    )
    await flush()
    expect(estado).toMatchObject({ resuelto: true, valor: { status: 'failed', outcomeEvidence: 'PROCESSOR_DECLINED' } })
    expect(esperas().has('REQ-A-DECLINED')).toBe(false)
  })

  it('regresión: un `success` cuyo Payment no se acredita queda UNKNOWN (sin terminalResult) y resuelve la espera como hoy: `timeout`', async () => {
    const estado = await cobroEnEspera('REQ-A-SIN-PAGO')
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-A-SIN-PAGO', status: 'success', paymentId: 'pay-inexistente', transactionId: 'tx-1' },
      socket,
    )
    await flush()
    expect(estado.resuelto).toBe(true)
    expect(estado.valor).toMatchObject({ status: 'timeout', claimedSuccess: expect.objectContaining({ paymentId: 'pay-inexistente' }) })
    expect(estado.valor).not.toHaveProperty('terminalResult')
    expect(esperas().has('REQ-A-SIN-PAGO')).toBe(false)
  })
})

describe('Revisión final · A: resolverEsperaDelPos despierta al POS SÓLO con un desenlace durable', () => {
  type Espera = { resolve: (r: unknown) => void; timeout: NodeJS.Timeout; venueId: string }
  const esperas = () => (terminalPaymentService as any).pendingPayments as Map<string, Espera>
  async function cobroEnEspera(requestId: string) {
    const estado: { resuelto: boolean; valor?: Record<string, unknown> } = { resuelto: false }
    void terminalPaymentService.sendPaymentToTerminal(baseRequest({ requestId })).then(v => {
      estado.resuelto = true
      estado.valor = v as unknown as Record<string, unknown>
    })
    await flush()
    expect(esperas().has(requestId)).toBe(true)
    return estado
  }
  afterEach(() => {
    for (const [id, p] of esperas()) {
      clearTimeout(p.timeout)
      esperas().delete(id)
      p.resolve({ requestId: id, status: 'timeout' })
    }
  })
  const fila = (requestId: string, extra: Record<string, unknown>) => ({
    requestId,
    venueId: 'venue-1',
    paymentId: null,
    cancelDisposition: null,
    ...extra,
  })

  it('fila liberada por la ventana ⇒ el long-poll recibe el sobre de la liberación: FAILED con NO_EVIDENCE_AFTER_WINDOW', async () => {
    const estado = await cobroEnEspera('REQ-R-LIBERADA')
    const sobre = {
      requestId: 'REQ-R-LIBERADA',
      status: 'failed',
      outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW',
      errorMessage: 'No se confirmó el cobro en la ventana de 30 s. Se puede volver a cobrar.',
    }
    tpr().findFirst.mockResolvedValue(
      fila('REQ-R-LIBERADA', { status: 'FAILED', failureCode: 'NO_EVIDENCE_AFTER_WINDOW', resultJson: sobre }),
    )
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-LIBERADA', 'venue-1')).toBe(true)
    await flush()
    expect(estado).toMatchObject({ resuelto: true, valor: sobre })
    expect(esperas().has('REQ-R-LIBERADA')).toBe(false)
    expect(tpr().findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { requestId: 'REQ-R-LIBERADA', venueId: 'venue-1' } }))
  })

  it('fila DECLARADA por el cajero ⇒ FAILED con OPERATOR_RECONCILED (la fila dice OPERATOR_RECONCILED_NO_CHARGE)', async () => {
    const estado = await cobroEnEspera('REQ-R-DECLARADA')
    const sobre = {
      requestId: 'REQ-R-DECLARADA',
      status: 'failed',
      outcomeEvidence: 'OPERATOR_RECONCILED',
      errorMessage: 'La terminal confirmó que no se presentó tarjeta. Se puede volver a cobrar.',
    }
    tpr().findFirst.mockResolvedValue(
      fila('REQ-R-DECLARADA', { status: 'FAILED', failureCode: 'OPERATOR_RECONCILED_NO_CHARGE', resultJson: sobre }),
    )
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-DECLARADA', 'venue-1')).toBe(true)
    await flush()
    expect(estado).toMatchObject({ resuelto: true, valor: sobre })
  })

  it('fila COMPLETED con su Payment (la aprobación tardía reabrió la fila) ⇒ success con ese Payment', async () => {
    const estado = await cobroEnEspera('REQ-R-COBRADA')
    tpr().findFirst.mockResolvedValue(
      fila('REQ-R-COBRADA', { status: 'COMPLETED', failureCode: null, paymentId: 'pay-tardio', resultJson: { status: 'success' } }),
    )
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-COBRADA', 'venue-1')).toBe(true)
    await flush()
    expect(estado).toMatchObject({ resuelto: true, valor: { status: 'success', paymentId: 'pay-tardio' } })
  })

  it('fila SIN desenlace (TIMED_OUT retenida por el banco) ⇒ NO la resuelve: el POS sigue esperando', async () => {
    const estado = await cobroEnEspera('REQ-R-RETENIDA')
    tpr().findFirst.mockResolvedValue(
      fila('REQ-R-RETENIDA', {
        status: 'TIMED_OUT',
        failureCode: 'BANK_APPROVED_AWAITING_PAYMENT',
        resultJson: { status: 'timeout', terminalResult: { status: 'failed' } },
      }),
    )
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-RETENIDA', 'venue-1')).toBe(false)
    await flush()
    expect(estado.resuelto).toBe(false)
    expect(esperas().has('REQ-R-RETENIDA')).toBe(true)
  })

  it('la espera de OTRA sucursal no se toca, y sin espera en memoria no se consulta la base', async () => {
    const estado = await cobroEnEspera('REQ-R-AJENA')
    tpr().findFirst.mockClear()
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-AJENA', 'venue-2')).toBe(false)
    expect(await terminalPaymentService.resolverEsperaDelPos('REQ-R-NADIE-ESPERA', 'venue-1')).toBe(false)
    expect(tpr().findFirst).not.toHaveBeenCalled()
    expect(estado.resuelto).toBe(false)
  })
})

// ── Revisión final (17-sep) · C: el 🚨 de `paymentId` en un resultado no-success no grita por un `null` ──
// La TPV publicada (2.9.2) manda `"paymentId": null` en TODO failed/cancelled: con `!== undefined` eran 2–17 alertas falsas al
// día por terminal. Un id presente sigue gritando y se descarta (R12-6).
describe('Revisión final · C: `paymentId` nulo en un negativo no es una anomalía', () => {
  const logger = require('@/config/logger').default
  const socket = { terminalId: 't-default', venueId: 'venue-1', socketId: 'sock-t-default' }
  const gritos = () =>
    (logger.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes('Non-success socket result carried a paymentId'))
  const sobreEscrito = () => {
    const llamada = prismaMock.$executeRaw.mock.calls.find((c: any[]) =>
      (c[0] as string[]).join('?').includes('UPDATE "TerminalPaymentRequest"'),
    )
    const json = llamada?.slice(1).find((v: unknown) => typeof v === 'string' && v.startsWith('{')) as string | undefined
    return json ? (JSON.parse(json) as Record<string, unknown>) : null
  }
  beforeEach(() => {
    tpr().findFirst.mockResolvedValue({ id: 'row-c', requestId: 'REQ-C', status: 'SENT', failureCode: null, updatedAt: new Date() })
    ;(logger.error as jest.Mock).mockClear()
  })

  it.each(['failed', 'cancelled'] as const)('`%s` con `paymentId: null` ⇒ sin 🚨, y el sobre escrito no lleva la llave', async status => {
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-C', status, outcomeEvidence: 'PRE_AUTHORIZATION', paymentId: null as unknown as string },
      socket,
    )
    expect(gritos()).toEqual([])
    expect(sobreEscrito()).not.toBeNull()
    expect(sobreEscrito()).not.toHaveProperty('paymentId')
  })

  it('`failed` con un `paymentId` REAL ⇒ 🚨 una vez y el id se descarta (no llega al sobre)', async () => {
    await terminalPaymentService.handlePaymentResultFromSocket(
      { requestId: 'REQ-C', status: 'failed', outcomeEvidence: 'PRE_AUTHORIZATION', paymentId: 'pay-ajeno' },
      socket,
    )
    expect(gritos()).toHaveLength(1)
    expect(gritos()[0][1]).toMatchObject({ requestId: 'REQ-C', ignoredPaymentId: 'pay-ajeno' })
    expect(sobreEscrito()).not.toHaveProperty('paymentId')
  })
})

// ── Revisión final (17-sep) · B: una aprobación del banco que llega DESPUÉS de liberar (ventana o cajero) re-retiene la solicitud ──
//
// Antes: el webhook APROBADO con importe distinto (y sus hermanos: fallo del registrador, serial que contradice el vínculo,
// colisión de referencia) dejaba el evento como evidencia SIN crear Payment y NO tocaba la solicitud: si la ventana o el cajero ya
// la habían liberado, el POS seguía diciendo «puedes volver a cobrar» con el banco habiendo aprobado. La regla es literalmente lo
// que el veto de la ventana (`aprobacionBancariaConocida`) habría visto un segundo antes: aprobado vinculado y ningún Payment ligado.
describe('Revisión final · B: retenerSolicitudLiberadaPorAprobacion', () => {
  const svc = terminalPaymentService as any
  const opsAlert = require('@/services/alerts/opsAlert.service')
  const logger = require('@/config/logger').default
  const entrada = {
    requestId: 'REQ-B',
    venueId: 'venue-1',
    attemptId: 'att-b',
    eventLogId: 'evt-b',
    motivo: 'AMOUNT_MISMATCH' as const,
  }
  const liberadaEn = '2026-09-17T10:00:00.000Z'
  const liberada = (extra: Record<string, unknown> = {}) => ({
    id: 'row-b',
    requestId: 'REQ-B',
    venueId: 'venue-1',
    terminalId: 't-b',
    orderId: 'order-b',
    amountCents: 10000,
    tipCents: 0,
    status: 'FAILED',
    failureCode: 'NO_EVIDENCE_AFTER_WINDOW',
    paymentId: null,
    updatedAt: new Date('2026-09-17T10:05:00.000Z'),
    resultJson: {
      requestId: 'REQ-B',
      status: 'failed',
      outcomeEvidence: 'NO_EVIDENCE_AFTER_WINDOW',
      errorMessage: 'No se confirmó el cobro en la ventana de 30 s. Se puede volver a cobrar.',
      releasedAfterWindow: { windowMs: 30_000, releasedAt: liberadaEn, origen: 'TIMER' },
      terminalResult: { status: 'failed', errorMessage: 'SDK U100', outcomeEvidence: null },
    },
    ...extra,
  })
  /** El texto COMPLETO del UPDATE del CAS: las plantillas y los fragmentos `Prisma.sql` anidados. */
  const casDe = (llamada: any[]) => {
    const [strings, ...values] = llamada
    const fragmentos = values.filter(v => v && typeof v === 'object' && typeof (v as { sql?: unknown }).sql === 'string')
    return { texto: (strings as string[]).join('?'), fragmentos: fragmentos.map(f => (f as { sql: string }).sql), values }
  }
  const llamadasDelCas = () =>
    prismaMock.$executeRaw.mock.calls.filter((c: any[]) => (c[0] as string[]).join('?').includes('UPDATE "TerminalPaymentRequest"'))
  let alerta: jest.SpyInstance
  let orden: string[]

  beforeEach(() => {
    orden = []
    alerta = jest.spyOn(opsAlert, 'sendOpsAlert').mockImplementation(async () => {
      orden.push('correo')
      return true
    })
    prismaMock.$transaction.mockImplementation(async (callback: any) => {
      orden.push('abre-tx')
      const r = await callback(prismaMock)
      orden.push('commit')
      return r
    })
    prismaMock.$queryRaw.mockImplementation(async (strings: string[], ...values: unknown[]) => {
      if (strings.join('?').includes('pg_advisory_xact_lock')) orden.push(`candado:${values[0]}:${values[1]}`)
      return []
    })
    prismaMock.terminalPaymentAttemptLink.findMany.mockImplementation(async () => {
      orden.push('vinculos')
      return [{ attemptId: 'att-z' }, { attemptId: 'att-b' }]
    })
    prismaMock.$executeRaw.mockImplementation(async (strings: string[]) => {
      if (strings.join('?').includes('UPDATE "TerminalPaymentRequest"')) orden.push('cas')
      return 1
    })
    prismaMock.payment.count.mockResolvedValue(2)
    prismaMock.activityLog.create.mockImplementation(async () => {
      orden.push('asiento')
      return { id: 'log-b' }
    })
    ;(logger.error as jest.Mock).mockClear()
    ;(logger.warn as jest.Mock).mockClear()
  })
  afterEach(() => {
    alerta.mockRestore()
    prismaMock.$transaction.mockImplementation((callback: any) => callback(prismaMock))
    prismaMock.$queryRaw.mockReset()
    prismaMock.payment.count.mockReset()
    prismaMock.activityLog.create.mockReset()
  })

  it.each([
    ['sin fila', null],
    ['FAILED con evidencia de la terminal (TPV_CONFIRMED_NO_CHARGE)', { failureCode: 'TPV_CONFIRMED_NO_CHARGE' }],
    ['FAILED/NO_EVIDENCE_AFTER_WINDOW que ya tiene su Payment', { paymentId: 'pay-x' }],
    ['todavía EN la ventana (TIMED_OUT sin código)', { status: 'TIMED_OUT', failureCode: null }],
    ['ya retenida (TIMED_OUT/BANK_APPROVED_AWAITING_PAYMENT)', { status: 'TIMED_OUT', failureCode: 'BANK_APPROVED_AWAITING_PAYMENT' }],
    ['COMPLETED', { status: 'COMPLETED', failureCode: null, paymentId: 'pay-y' }],
  ])('%s ⇒ NOT_APPLICABLE sin abrir transacción ni escribir', async (_nombre, extra) => {
    tpr().findFirst.mockResolvedValue(extra === null ? null : liberada(extra))
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('NOT_APPLICABLE')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(llamadasDelCas()).toEqual([])
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    expect(alerta).not.toHaveBeenCalled()
  })

  it('liberada por la ventana ⇒ candado de la SOLICITUD, vínculos DENTRO, candado de CADA intento en orden, y el CAS exige lo que el veto de la ventana vería', async () => {
    tpr().findFirst.mockResolvedValue(liberada())
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('HELD')
    expect(orden.slice(0, 6)).toEqual([
      'abre-tx',
      'candado:7310114:REQ-B',
      'vinculos',
      'candado:7310113:att-b',
      'candado:7310113:att-z',
      'cas',
    ])
    expect(prismaMock.terminalPaymentAttemptLink.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { requestId: 'REQ-B', venueId: 'venue-1' } }),
    )
    const [cas] = llamadasDelCas()
    const { texto, fragmentos, values } = casDe(cas)
    expect(texto).toMatch(/SET "status" = 'TIMED_OUT', "failureCode" = 'BANK_APPROVED_AWAITING_PAYMENT'/)
    expect(texto).toMatch(/"resultJson" = coalesce\("resultJson", '\{\}'::jsonb\) \|\| /)
    expect(texto).toMatch(/"updatedAt" = \(NOW\(\) AT TIME ZONE 'UTC'\)/)
    expect(texto).toMatch(/WHERE "id" = \? AND "status" = 'FAILED' AND "failureCode" = \? AND "paymentId" IS NULL/)
    expect(values).toEqual(expect.arrayContaining(['row-b', 'NO_EVIDENCE_AFTER_WINDOW']))
    // EXISTS de APROBADO vinculado (el mismo SQL del veto) y NOT EXISTS de Payment ligado, evaluados EN la escritura.
    expect(fragmentos.some(f => /^EXISTS \(/.test(f) && f.includes('"ProviderEventLog"') && f.includes("'send_transaction'"))).toBe(true)
    expect(fragmentos.some(f => /^NOT EXISTS \(/.test(f) && f.includes('FROM "Payment" p'))).toBe(true)
    // El sobre se FUNDE (jsonb `||`): conserva `releasedAfterWindow` y el sobre de la terminal, y ya no dice «puedes volver a cobrar».
    const sobre = JSON.parse(values.find((v: unknown) => typeof v === 'string' && v.includes('bankApprovedAfterRelease')) as string)
    expect(sobre).toMatchObject({
      status: 'timeout',
      outcomeEvidence: null,
      bankApprovedAfterRelease: {
        eventLogId: 'evt-b',
        attemptId: 'att-b',
        reason: 'AMOUNT_MISMATCH',
        previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
        releasedAt: liberadaEn,
        otherCardPaymentsOnOrderAfterRelease: 2,
      },
    })
    expect(sobre).not.toHaveProperty('releasedAfterWindow') // se conserva por la fusión, no se reescribe
    expect(String(sobre.errorMessage)).not.toMatch(/volver a cobrar\./)
  })

  it('HELD ⇒ UN asiento DENTRO de la transacción, 🚨, y el correo DESPUÉS del commit con los otros cobros desde la liberación', async () => {
    tpr().findFirst.mockResolvedValue(liberada())
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('HELD')
    expect(orden).toEqual([
      'abre-tx',
      'candado:7310114:REQ-B',
      'vinculos',
      'candado:7310113:att-b',
      'candado:7310113:att-z',
      'cas',
      'asiento',
      'commit',
      'correo',
    ])
    expect(prismaMock.payment.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        venueId: 'venue-1',
        orderId: 'order-b',
        status: 'COMPLETED',
        createdAt: { gt: new Date(liberadaEn) },
      }),
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
        entity: 'TerminalPaymentRequest',
        entityId: 'row-b',
        venueId: 'venue-1',
        data: expect.objectContaining({
          requestId: 'REQ-B',
          attemptId: 'att-b',
          eventLogId: 'evt-b',
          reason: 'AMOUNT_MISMATCH',
          previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
          otherCardPaymentsOnOrderAfterRelease: 2,
          terminalId: 't-b',
          orderId: 'order-b',
          amountCents: 10000,
        }),
      }),
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({
        requestId: 'REQ-B',
        venueId: 'venue-1',
        eventLogId: 'evt-b',
        previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
      }),
    )
    expect(alerta).toHaveBeenCalledTimes(1)
    const correo = alerta.mock.calls[0][0] as { subject: string; lines: string[] }
    expect(correo.subject).toContain('t-b')
    expect(correo.lines.join(' ')).toContain('REQ-B')
    expect(correo.lines.join(' ')).toMatch(/2 cobro\(s\) con tarjeta/)
  })

  it('DECLARADA por el cajero ⇒ cuenta los cobros desde la DECLARACIÓN (acceptedAt) y guarda el código previo', async () => {
    const declaradaEn = '2026-09-17T11:00:00.000Z'
    tpr().findFirst.mockResolvedValue(
      liberada({
        failureCode: 'OPERATOR_RECONCILED_NO_CHARGE',
        resultJson: {
          status: 'failed',
          outcomeEvidence: 'OPERATOR_RECONCILED',
          operatorResolution: { id: 'res-1', kind: 'NO_INSTRUMENT_PRESENTED', acceptedAt: declaradaEn, staffId: 's-1', by: 'SESSION' },
        },
      }),
    )
    expect(await svc.retenerSolicitudLiberadaPorAprobacion({ ...entrada, motivo: 'PROCESSING_ERROR' })).toBe('HELD')
    expect(prismaMock.payment.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ createdAt: { gt: new Date(declaradaEn) } }),
    })
    const { values } = casDe(llamadasDelCas()[0])
    expect(values).toEqual(expect.arrayContaining(['OPERATOR_RECONCILED_NO_CHARGE']))
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        data: expect.objectContaining({
          previousFailureCode: 'OPERATOR_RECONCILED_NO_CHARGE',
          reason: 'PROCESSING_ERROR',
          releasedAt: declaradaEn,
        }),
      }),
    })
  })

  it('sin orden ligada ⇒ no cuenta cobros (null) y lo dice', async () => {
    tpr().findFirst.mockResolvedValue(liberada({ orderId: null }))
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('HELD')
    expect(prismaMock.payment.count).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ data: expect.objectContaining({ otherCardPaymentsOnOrderAfterRelease: null }) }),
    })
  })

  it('CAS en 0 (otra pasada ya la retuvo, apareció un Payment ligado o el aprobado no es del venue) ⇒ NOT_APPLICABLE, sin asiento, sin 🚨 ni correo', async () => {
    tpr().findFirst.mockResolvedValue(liberada())
    prismaMock.$executeRaw.mockImplementation(async () => 0)
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('NOT_APPLICABLE')
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    expect((logger.error as jest.Mock).mock.calls.filter(c => String(c[0]).includes('🚨'))).toEqual([])
    expect(alerta).not.toHaveBeenCalled()
  })

  it('la fila cambió BAJO el candado (relectura) ⇒ NOT_APPLICABLE sin intentar el CAS', async () => {
    tpr()
      .findFirst.mockResolvedValueOnce(liberada())
      .mockResolvedValueOnce(liberada({ status: 'COMPLETED', paymentId: 'pay-z' }))
    expect(await svc.retenerSolicitudLiberadaPorAprobacion(entrada)).toBe('NOT_APPLICABLE')
    expect(llamadasDelCas()).toEqual([])
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it.each([
    ['55P03 (candado ocupado)', Object.assign(new Error('canceling statement due to lock timeout'), { meta: { code: '55P03' } })],
    ['la base cayó', new Error('Connection terminated')],
  ])('%s ⇒ DEFERRED sin lanzar (el siguiente evento o el worker lo reintentan), sin asiento ni correo', async (_n, error) => {
    tpr().findFirst.mockResolvedValue(liberada())
    prismaMock.$transaction.mockRejectedValueOnce(error)
    await expect(svc.retenerSolicitudLiberadaPorAprobacion(entrada)).resolves.toBe('DEFERRED')
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    expect(alerta).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('deferred'), expect.objectContaining({ requestId: 'REQ-B' }))
  })
})

describe('IQ: cancelación recuperable tras reiniciar la TPV', () => {
  const now = new Date('2026-10-23T16:23:38Z')
  const requestId = 'REQ-CANCEL-RESTART'
  const row = () => ({
    id: 'row-cancel-restart',
    requestId,
    venueId: 'venue-1',
    terminalId: 't-restart',
    status: TerminalPaymentRequestStatus.CANCEL_REQUESTED,
    amountCents: 485000,
    tipCents: 0,
    orderId: 'order-restart',
    paymentId: null,
    resultJson: null,
    failureCode: null,
    createdAt: new Date('2026-10-23T16:21:09Z'),
    updatedAt: new Date('2026-10-23T16:23:03Z'),
    expiresAt: new Date('2026-10-23T16:26:09Z'),
    cancelDisposition: null,
    deliveryProvenance: {
      deliveries: [
        {
          protocol: 'DURABLE',
          ackVersion: 1,
          cancelDispositionVersion: 2,
          probeVersion: 1,
          socketId: 'previous-process',
          at: '2026-10-23T16:21:09Z',
          replay: false,
        },
      ],
    },
  })

  beforeEach(() => {
    mockedGetTerminal.mockReturnValue({
      socketId: 'sock-restart',
      terminalId: 't-restart',
      venueId: 'venue-1',
      identityVerified: true,
      terminalPaymentAckVersion: 1,
      terminalPaymentProbeVersion: 1,
    })
    tpr().findFirst.mockImplementation(async ({ where }: any) =>
      where.venueId === 'venue-1' && (!where.requestId || where.requestId === requestId) ? row() : null,
    )
    tpr().findMany.mockResolvedValue([row()])
    prismaMock.payment.findFirst.mockResolvedValue(null)
  })

  it('consulta la solicitud cancelada inmediatamente, sin esperar al watchdog ni ejecutar otro cobro', async () => {
    await terminalPaymentService.cancelPayment('AVQD-T-RESTART', requestId, 'Cancelar desde POS', 'venue-1')
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_probe',
      expect.objectContaining({ requestId, venueId: 'venue-1', terminalId: 'AVQD-T-RESTART' }),
      expect.any(Function),
    )
    expect(tpr().findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ requestId, terminalId: 't-restart', venueId: 'venue-1' }),
        take: 1,
      }),
    )
    expect(directEmit).not.toHaveBeenCalledWith('terminal:payment_request', expect.anything(), expect.anything())
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    )
  })

  it('si la consulta falla, conserva la cancelación durable y deja responder al POS', async () => {
    tpr().findMany.mockRejectedValueOnce(new Error('Connection terminated'))
    await expect(terminalPaymentService.cancelPayment('t-restart', requestId, 'Cancelar', 'venue-1')).resolves.toMatchObject({
      cancelIntent: 'RECORDED',
      cancelEmitted: true,
    })
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    )
  })

  it.each([
    ['APK sin sonda', { terminalPaymentProbeVersion: 0 }],
    ['identidad no acreditada', { identityVerified: false }],
    ['otra sucursal', { venueId: 'venue-other' }],
  ])('%s: no se sondea ni se inventa una cancelación segura', async (_name, override) => {
    mockedGetTerminal.mockReturnValue({
      socketId: 'sock-restart',
      terminalId: 't-restart',
      venueId: 'venue-1',
      identityVerified: true,
      terminalPaymentAckVersion: 1,
      terminalPaymentProbeVersion: 1,
      ...override,
    })
    await terminalPaymentService.cancelPayment('t-restart', requestId, 'Cancelar', 'venue-1')
    expect(directEmit).not.toHaveBeenCalled()
    expect(tpr().updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CANCELLED' }),
      }),
    )
  })

  it('al reconectar consulta una cancelación pendiente incluso si venció, sin reenviar el cobro', async () => {
    tpr().findMany.mockResolvedValue([{ ...row(), expiresAt: new Date(Date.now() - 60_000) }])
    await terminalPaymentService.replayPendingForTerminal('t-restart', 'venue-1', 'sock-restart')
    expect(directEmit).toHaveBeenCalledWith('terminal:payment_probe', expect.objectContaining({ requestId }), expect.any(Function))
    expect(tpr().findMany.mock.calls[0][0].where).toMatchObject({
      OR: expect.arrayContaining([{ status: 'CANCEL_REQUESTED' }]),
    })
    expect(directEmit.mock.calls.filter(([event]) => event === 'terminal:payment_request')).toHaveLength(0)
  })

  it('Cobro simple · S1: la cancelación sin respuesta entra a «sin respuesta» sin correo a operaciones (se cierra sola a los 10 s)', async () => {
    const opsAlert = require('@/services/alerts/opsAlert.service')
    const alert = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true)
    prismaMock.$executeRaw.mockResolvedValue(1)
    try {
      expect((await terminalPaymentService.reconcileStaleRequests(now)).unknown).toBe(1)
      expect(alert).not.toHaveBeenCalled()
    } finally {
      alert.mockRestore()
      prismaMock.$executeRaw.mockResolvedValue(0)
    }
  })

  it('una fila que otro camino ya cerró no genera alerta crítica ni correo desde una lectura antigua', async () => {
    const logger = require('@/config/logger').default
    const opsAlert = require('@/services/alerts/opsAlert.service')
    const alert = jest.spyOn(opsAlert, 'sendOpsAlert').mockResolvedValue(true)
    tpr().updateMany.mockResolvedValue({ count: 0 })
    prismaMock.$executeRaw.mockResolvedValue(0)
    try {
      expect((await terminalPaymentService.reconcileStaleRequests(now)).unknown).toBe(0)
      expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('🚨 [Terminal-payment watchdog]'), expect.anything())
      expect(alert).not.toHaveBeenCalled()
    } finally {
      alert.mockRestore()
    }
  })
})

describe('TerminalPaymentService — hz:bdd815fd:D5: «Pedidos → Cobrar» manda lo que faltaba según su pantalla', () => {
  /**
   * La pantalla de «Pedidos» de ANDROID enseña `preBillBalance.remainingBalanceCents` (`saldoPorCobrar`, calculado con los pagos y sus
   * propinas) y manda la tarjeta por ese importe. Si en medio alguien abona en el DASHBOARD, el importe ya no es lo que falta: la regla
   * D7 sólo frena si pasa de lo que falta + $1. La caja manda lo que faltaba según su pantalla (`expectedRemainingCents`) y la
   * admisión lo compara, bajo el candado de la orden, con lo que falta calculado con la MISMA cuenta. No con la columna guardada
   * `Order.remainingBalance` (la de D53): esa columna se descuadra con la propina y frenaría cobros buenos.
   */
  const order = () => prismaMock.order
  const rechazo = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => e,
    )

  it('P1 abono de $0.50 en el panel entre leer la cuenta y enviar ⇒ 412 ORDER_BALANCE_CHANGED con lápida, sin tocar la terminal', async () => {
    // La pantalla leyó $80.00; ahora hay $0.50 abonados: faltan $79.50 y la caja manda $80.00 (D7 sola lo dejaba pasar).
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'ORD-80',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '79.50',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D5',
          orderId: 'order-abierta',
          requestId: 'REQ-D5-1',
          amountCents: 8000,
          expectedRemainingCents: 8000,
        }),
      ),
    )

    expect(error).toMatchObject({
      statusCode: 412,
      code: 'ORDER_BALANCE_CHANGED',
      details: { requestId: 'REQ-D5-1', remainingCents: 7950, expectedRemainingCents: 8000 },
    })
    expect(error.message).toMatch(/^La cuenta ORD-80 cambió mientras se cobraba: ahora falta \$79\.50\./)
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'FAILED', failureCode: 'REJECTED_ORDER_BALANCE_CHANGED' })
    expect(tpr().create.mock.calls[0][0].data.resultJson).toMatchObject({ httpStatus: 412, code: 'ORDER_BALANCE_CHANGED' })
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('P1 la columna guardada descuadrada por la propina NO frena: mesa de $50 con $25 + $10 de propina, la pantalla dice $25 ⇒ cobra', async () => {
    // Lo que falta (misma cuenta que la pantalla): total $50 + $10 de propina − $35 recibidos = $25. La columna dice otra cosa ($15):
    // con el dato de D53 este cobro recibiría 412 en cada intento y la mesa nunca se podría cobrar con tarjeta desde «Pedidos».
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'MESA-50',
      status: 'CONFIRMED',
      subtotal: '50',
      remainingBalance: '15.00',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '25', tipAmount: '10' }, _count: 1 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({
        terminalId: 'T-D5B',
        orderId: 'order-mesa',
        requestId: 'REQ-D5-2',
        amountCents: 2500,
        tipCents: 300,
        expectedRemainingCents: 2500,
      }),
    )
    await flush()
    expect(tpr().create).toHaveBeenCalledTimes(1)
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'PENDING', amountCents: 2500, tipCents: 300 })
    expect(directEmit).toHaveBeenCalledWith(
      'terminal:payment_request',
      expect.objectContaining({ requestId: 'REQ-D5-2' }),
      expect.any(Function),
    )

    committedRequests({ 'REQ-D5-2': 'pay-d5-2' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D5-2', status: 'success', paymentId: 'pay-d5-2' })
    expect((await p1).status).toBe('success')
  })

  it('un cobro parcial por menos de lo que falta sigue si la cuenta no cambió (el dato es lo que faltaba, no el importe)', async () => {
    order().findFirst.mockResolvedValue({ paymentStatus: 'PENDING', orderNumber: 'ORD-90', status: 'CONFIRMED', subtotal: '90' })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: null, tipAmount: null }, _count: 0 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-D5C', orderId: 'order-90', requestId: 'REQ-D5-3', amountCents: 3000, expectedRemainingCents: 9000 }),
    )
    await flush()
    expect(directEmit).toHaveBeenCalled()
    committedRequests({ 'REQ-D5-3': 'pay-d5-3' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D5-3', status: 'success', paymentId: 'pay-d5-3' })
    expect((await p1).status).toBe('success')
  })

  it('Codex D5 r2: lo que falta SUBIÓ (otra caja agregó $20 y el panel abonó $10) ⇒ los $80 de la pantalla son una parte válida y pasan', async () => {
    // La pantalla leyó $80. Ahora la cuenta es de $100 con $10 abonados: faltan $90. Cobrar $80 no es cobrar de más; la pantalla
    // relee y ofrece los $10 que quedan (como hoy con D7). Frenarlo quitaba esa salida.
    order().findFirst.mockResolvedValue({ paymentStatus: 'PARTIAL', orderNumber: 'ORD-90', status: 'CONFIRMED', subtotal: '100' })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '10', tipAmount: '0' }, _count: 1 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-D5D', orderId: 'order-crecio', requestId: 'REQ-D5-4', amountCents: 8000, expectedRemainingCents: 8000 }),
    )
    await flush()
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'PENDING', amountCents: 8000 })
    expect(directEmit).toHaveBeenCalled()
    committedRequests({ 'REQ-D5-4': 'pay-d5-4' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D5-4', status: 'success', paymentId: 'pay-d5-4' })
    expect((await p1).status).toBe('success')
  })

  it('lo que falta BAJÓ pero el importe todavía cabe (una parte de $40, o justo lo que falta) ⇒ pasa: no hay cobro de más', async () => {
    for (const [amountCents, requestId] of [
      [4000, 'REQ-D5-8'],
      [7950, 'REQ-D5-9'],
    ] as const) {
      order().findFirst.mockResolvedValue({ paymentStatus: 'PARTIAL', orderNumber: 'ORD-80C', status: 'CONFIRMED', subtotal: '80' })
      prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)
      directEmit.mockClear()
      const p1 = terminalPaymentService.sendPaymentToTerminal(
        baseRequest({ terminalId: `T-${requestId}`, orderId: 'order-80c', requestId, amountCents, expectedRemainingCents: 8000 }),
      )
      await flush()
      expect(directEmit).toHaveBeenCalledWith('terminal:payment_request', expect.objectContaining({ requestId }), expect.any(Function))
      committedRequests({ [requestId]: `pay-${requestId}` })
      terminalPaymentService.handlePaymentResult({ requestId, status: 'success', paymentId: `pay-${requestId}` })
      expect((await p1).status).toBe('success')
    }
  })

  it('un reembolso que reabrió saldo (D19) sube lo que falta: el importe de la pantalla sigue siendo una parte válida ⇒ pasa', async () => {
    // $100 cobrados de $100 y un reembolso de $20 que vuelve a deberse: faltan $20; la pantalla había leído $10.
    order().findFirst.mockResolvedValue({ paymentStatus: 'PARTIAL', orderNumber: 'ORD-100', status: 'CONFIRMED', subtotal: '100' })
    prismaMock.payment.aggregate
      .mockResolvedValueOnce({ _sum: { amount: '100', tipAmount: '0' }, _count: 1 } as any)
      .mockResolvedValueOnce({ _sum: { reopenedAmount: '20', reopenedTipAmount: '0' } } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-D5H', orderId: 'order-100', requestId: 'REQ-D5-10', amountCents: 1000, expectedRemainingCents: 1000 }),
    )
    await flush()
    expect(directEmit).toHaveBeenCalled()
    committedRequests({ 'REQ-D5-10': 'pay-d5-10' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D5-10', status: 'success', paymentId: 'pay-d5-10' })
    expect((await p1).status).toBe('success')
  })

  it('la MISMA solicitud repetida tras el 412 de D5 reproduce el rechazo guardado, sin tocar la terminal', async () => {
    const texto =
      'La cuenta ORD-80 cambió mientras se cobraba: ahora falta $79.50. No se cobró la tarjeta. Sal del cobro y cobra el saldo pendiente.'
    const details = { requestId: 'REQ-D5-R', remainingCents: 7950, expectedRemainingCents: 8000 }
    tpr().findFirst.mockResolvedValueOnce({
      requestId: 'REQ-D5-R',
      venueId: 'venue-1',
      terminalId: 't-d5r',
      amountCents: 8000,
      tipCents: 0,
      orderId: 'order-abierta',
      status: 'FAILED',
      failureCode: 'REJECTED_ORDER_BALANCE_CHANGED',
      resultJson: {
        requestId: 'REQ-D5-R',
        status: 'failed',
        errorMessage: texto,
        httpStatus: 412,
        code: 'ORDER_BALANCE_CHANGED',
        message: texto,
        details,
      },
    })
    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D5R',
          orderId: 'order-abierta',
          requestId: 'REQ-D5-R',
          amountCents: 8000,
          expectedRemainingCents: 8000,
        }),
      ),
    )
    expect(error).toMatchObject({ statusCode: 412, code: 'ORDER_BALANCE_CHANGED', message: texto, details })
    expect(tpr().create).not.toHaveBeenCalled()
    expect(directEmit).not.toHaveBeenCalled()
  })

  it('regresión (apps publicadas): sin el dato, el mismo abono de $0.50 pasa como hoy (sólo la regla D7)', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'ORD-80B',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '79.50',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)

    const p1 = terminalPaymentService.sendPaymentToTerminal(
      baseRequest({ terminalId: 'T-D5E', orderId: 'order-abierta', requestId: 'REQ-D5-5', amountCents: 8000 }),
    )
    await flush()
    expect(tpr().create.mock.calls[0][0].data).toMatchObject({ status: 'PENDING' })
    expect(directEmit).toHaveBeenCalled()
    committedRequests({ 'REQ-D5-5': 'pay-d5-5' })
    terminalPaymentService.handlePaymentResult({ requestId: 'REQ-D5-5', status: 'success', paymentId: 'pay-d5-5' })
    expect((await p1).status).toBe('success')
  })

  it('regresión D53: el dato de vales sigue comparando la columna guardada, aunque venga también el de la pantalla', async () => {
    order().findFirst.mockResolvedValue({
      paymentStatus: 'PARTIAL',
      orderNumber: 'AREA-85',
      status: 'CONFIRMED',
      subtotal: '80',
      remainingBalance: '79.50',
    })
    prismaMock.payment.aggregate.mockResolvedValueOnce({ _sum: { amount: '0.50', tipAmount: '0' }, _count: 1 } as any)

    const error = await rechazo(
      terminalPaymentService.sendPaymentToTerminal(
        baseRequest({
          terminalId: 'T-D5F',
          orderId: 'order-vales',
          requestId: 'REQ-D5-6',
          amountCents: 7950,
          expectedBalanceBeforeCents: 8000,
          expectedRemainingCents: 7950,
        }),
      ),
    )
    expect(error).toMatchObject({ statusCode: 412, code: 'ORDER_BALANCE_CHANGED', details: { expectedBalanceBeforeCents: 8000 } })
    expect(directEmit).not.toHaveBeenCalled()
  })
})
