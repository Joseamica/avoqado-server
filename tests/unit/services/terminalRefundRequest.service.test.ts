/**
 * Abrir una devolución en la terminal desde el POS.
 *
 * 🔑 El invariante que cuidan estos tests: **si el cobro no es elegible, la
 * terminal no se entera.** Un `terminal:refund_request` emitido de más manda a
 * un cajero a devolver algo que no debía —efectivo, un cobro que nunca se
 * completó, uno de otro negocio, o uno ya devuelto— y esa pantalla, con el
 * cliente enfrente, es muy difícil de deshacer.
 */

import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { terminalRegistry } from '@/communication/sockets/terminal-registry'
import { terminalPaymentService } from '@/services/terminal-payment.service'
import { BadRequestError, TerminalBusyError } from '@/errors/AppError'
import { exigirCancelacionParaDevolverEnTerminal } from '@/services/giftCards/giftCardCancel.service'
import { hayDevolucionEnTerminal, olvidarDevolucionEnTerminal } from '@/services/storeCredit/terminalRefundMarker'

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: { getServer: jest.fn() },
  socketManager: { getServer: jest.fn() },
}))

jest.mock('@/communication/sockets/terminal-registry', () => {
  const normalizeTerminalId = (id: string) => id.replace(/^AVQD-/i, '').toLowerCase()
  return {
    normalizeTerminalId,
    terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
  }
})

// Sólo la regla de las tarjetas de regalo: sin una cuenta de tarjetas contesta `undefined`, como la de verdad.
jest.mock('@/services/giftCards/giftCardCancel.service', () => ({
  ...jest.requireActual('@/services/giftCards/giftCardCancel.service'),
  exigirCancelacionParaDevolverEnTerminal: jest.fn(),
}))

const prismaMock = prisma as any
const mockedGetServer = (socketManager as unknown as { getServer: jest.Mock }).getServer
const mockedGetTerminal = terminalRegistry.getTerminal as jest.Mock

let emit: jest.Mock

const cardPayment = {
  id: 'pay-1',
  venueId: 'venue-1',
  status: 'COMPLETED',
  method: 'CREDIT_CARD',
  source: 'TPV', // la cobró nuestra terminal (seDevuelveEnTerminal)
  amount: 100,
  tipAmount: 20,
  processorData: {},
}

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    terminalId: 'AVQD-T1',
    venueId: 'venue-1',
    paymentId: 'pay-1',
    requestedBy: 'user-1',
    ...overrides,
  } as any
}

/** Responde el ACK de la terminal en cuanto se emitió el evento. */
function ackWith(status: 'opened' | 'rejected', errorMessage?: string) {
  emit.mockImplementation((_event: string, payload: any) => {
    setImmediate(() => terminalPaymentService.handleRefundRequestResult({ requestId: payload.requestId, status, errorMessage }))
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  emit = jest.fn()
  mockedGetServer.mockReturnValue({ to: jest.fn(() => ({ emit })) })
  mockedGetTerminal.mockImplementation((id: string) => ({
    socketId: `sock-${id}`,
    venueId: 'venue-1',
    terminalId: id.replace(/^AVQD-/i, '').toLowerCase(),
  }))
  prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment })
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
})

describe('requestRefundOnTerminal — abrir la devolución en el aparato', () => {
  it('con un cobro con tarjeta elegible, emite terminal:refund_request y resuelve con el ACK', async () => {
    ackWith('opened')

    const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest({ reason: 'Producto defectuoso' }))

    expect(result.status).toBe('opened')
    expect(emit).toHaveBeenCalledTimes(1)
    const [event, payload] = emit.mock.calls[0]
    expect(event).toBe('terminal:refund_request')
    expect(payload).toMatchObject({
      paymentId: 'pay-1',
      venueId: 'venue-1',
      maxRefundableCents: 12000,
      reason: 'Producto defectuoso',
    })
    expect(payload.requestId).toEqual(expect.any(String))
  })

  it('respeta el requestId del cliente (idempotencia del POS)', async () => {
    ackWith('opened')

    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ requestId: 'req-fijo' }))

    expect(emit.mock.calls[0][1].requestId).toBe('req-fijo')
  })

  it('la terminal puede contestar que NO pudo abrirla, y eso llega tal cual', async () => {
    // Un rechazo de la terminal no se disfraza de éxito.
    ackWith('rejected', 'La app está en otra pantalla')

    const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest())

    expect(result).toMatchObject({ status: 'rejected', errorMessage: 'La app está en otra pantalla' })
  })

  it('🔴 un cobro en EFECTIVO nunca llega a la terminal', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, method: 'CASH' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('🔴 un cobro que no se completó nunca llega a la terminal', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, status: 'PENDING' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('🔴 un cobro de OTRO negocio nunca llega a la terminal', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, venueId: 'venue-ajeno' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('🔴 un cobro ya devuelto completo nunca llega a la terminal', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, processorData: { refundedAmount: 120 } })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('un cobro que no existe no emite nada', async () => {
    prismaMock.payment.findUnique.mockResolvedValue(null)

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('una devolución parcial previa deja pasar el resto', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, processorData: { refundedAmount: 50 } })
    ackWith('opened')

    await terminalPaymentService.requestRefundOnTerminal(baseRequest())

    expect(emit.mock.calls[0][1].maxRefundableCents).toBe(7000)
  })

  it('🔴 no se le habla a una terminal de otro negocio, aunque el cobro sí sea nuestro', async () => {
    mockedGetTerminal.mockReturnValue({ socketId: 'sock-x', venueId: 'venue-ajeno', terminalId: 't1' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('una terminal no conectada falla claro y sin emitir', async () => {
    mockedGetTerminal.mockReturnValue(undefined)

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toThrow(/no está conectada/)
    expect(emit).not.toHaveBeenCalled()
  })

  it('🔴 una terminal a media venta NO recibe la devolución encima', async () => {
    // Quitarle la pantalla al cliente que está pagando es peor que esperar.
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({
      requestId: 'req-cobro-en-curso',
      amountCents: 5000,
      senderDevice: 'Caja 1',
      createdAt: new Date(),
    })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(TerminalBusyError)
    expect(prismaMock.terminalPaymentRequest.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ terminalId: 't1', venueId: 'venue-1' }) }),
    )
    expect(emit).not.toHaveBeenCalled()
  })

  it('un ACK sin solicitud pendiente no truena ni inventa un desenlace', () => {
    expect(terminalPaymentService.handleRefundRequestResult({ requestId: 'no-existe', status: 'opened' })).toBe(false)
  })
})

/**
 * hz:15ec4b14:D7 — la CAJERA escribe $50 en la caja y la terminal abría con el cobro completo. El importe viaja y manda el de la caja;
 * lo que esa terminal no puede respetar no se abre.
 */
describe('requestRefundOnTerminal — el importe que se eligió en la caja', () => {
  const abrir = (extra: Record<string, unknown>) => terminalPaymentService.requestRefundOnTerminal(baseRequest(extra))
  /** La terminal nueva dice con cuánto abrió, también si es todo. */
  const repiteElImporte = () =>
    emit.mockImplementation((_event: string, p: any) => {
      setImmediate(() =>
        terminalPaymentService.handleRefundRequestResult({
          requestId: p.requestId,
          status: 'opened',
          amountCents: p.amountCents ?? p.maxRefundableCents,
        }),
      )
    })
  beforeEach(() => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.terminal.findFirst.mockResolvedValue({ brand: 'PAX' })
    prismaMock.payment.findMany.mockResolvedValue([])
  })

  it('🔴 el importe y su propina llegan a la terminal, y la caja sabe con cuánto abrió', async () => {
    repiteElImporte()
    const r = await abrir({ amountCents: 5000, tipRefundCents: 0 })
    expect(emit.mock.calls[0][1]).toMatchObject({ amountCents: 5000, tipRefundCents: 0, maxRefundableCents: 12000 })
    expect(r).toMatchObject({ status: 'opened', openedAmountCents: 5000 })
  })

  it('🔴 una terminal de una versión vieja no repite el importe: no se afirma con cuánto abrió (quizá ni encontró el cobro)', async () => {
    ackWith('opened')
    const r = await abrir({ amountCents: 5000 })
    expect(r).toMatchObject({ status: 'opened', maxRefundableCents: 12000 })
    expect(r).not.toHaveProperty('openedAmountCents')
  })

  it('sin importe (caja vieja, asistente) el aviso a la terminal queda como siempre', async () => {
    ackWith('opened')
    const r = await abrir({})
    expect(Object.keys(emit.mock.calls[0][1])).not.toEqual(expect.arrayContaining(['amountCents']))
    expect(Object.keys(emit.mock.calls[0][1])).not.toEqual(expect.arrayContaining(['tipRefundCents']))
    expect(r).not.toHaveProperty('openedAmountCents')
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
  })

  it('todo lo que queda es el reembolso completo de siempre: sirve en cualquier terminal', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue({ brand: 'NEXGO' })
    repiteElImporte()
    const r = await abrir({ amountCents: 12000 })
    expect(emit.mock.calls[0][1].amountCents).toBeUndefined()
    expect(r.openedAmountCents).toBe(12000)
  })

  it('🔴 y si es todo pero la terminal es vieja, tampoco se afirma: contesta «abierta» antes de buscar el cobro', async () => {
    ackWith('opened')
    expect(await abrir({ amountCents: 12000 })).not.toHaveProperty('openedAmountCents')
  })

  it('🔴 una terminal que sólo reembolsa completo no se abre con el total: se dice y no sale nada', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue({ brand: 'NexGo' })
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-nexgo' })
    await expect(abrir({ paymentId: 'pay-nexgo', amountCents: 5000 })).rejects.toMatchObject({
      statusCode: 422,
      code: 'TERMINAL_FULL_REFUND_ONLY',
      message:
        'Esta terminal sólo reembolsa el cobro completo ($120.00) y no se abrió. Devuelve los $50.00 de otra forma, o reembolsa todo y vuelve a cobrar la diferencia.',
    })
    expect(emit).not.toHaveBeenCalled()
    expect(hayDevolucionEnTerminal('pay-nexgo')).toBe(false)
    expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue-1' }) }),
    )
  })

  it.each([[undefined], [7000]])(
    '🔴 Nexgo con una parte ya devuelta (importe %p): no se abre algo que al confirmar se niega',
    async amountCents => {
      prismaMock.terminal.findFirst.mockResolvedValue({ brand: 'NEXGO' })
      prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-nexgo-2', processorData: { refundedAmount: 50 } })
      await expect(abrir({ paymentId: 'pay-nexgo-2', amountCents })).rejects.toMatchObject({
        statusCode: 422,
        code: 'TERMINAL_FULL_REFUND_ONLY',
        message:
          'Esta terminal sólo reembolsa cobros completos y de éste ya se devolvió una parte: no se abrió. Devuelve los $70.00 de otra forma.',
      })
      expect(emit).not.toHaveBeenCalled()
      expect(hayDevolucionEnTerminal('pay-nexgo-2')).toBe(false)
    },
  )

  // Quedan $20 de venta y $20 de propina: «$30 sin propina» se registraba como $20 + $10 sin decirlo.
  describe('con otro reembolso de por medio', () => {
    const conDevueltos = { ...cardPayment, id: 'pay-reparto', processorData: { refundedAmount: 80 } }
    beforeEach(() => {
      prismaMock.payment.findUnique.mockResolvedValue(conDevueltos)
      prismaMock.payment.findMany.mockResolvedValue([{ amount: -80, tipAmount: 0, status: 'COMPLETED' }])
      repiteElImporte()
    })

    it.each([
      ['sin propina, pero ya sólo quedan $20 de venta', { amountCents: 3000, tipRefundCents: 0 }],
      ['más propina de la que queda', { amountCents: 2500, tipRefundCents: 2100 }],
      ['justo todo lo que queda, pero sin propina', { amountCents: 4000, tipRefundCents: 0 }],
    ])('🔴 %s: no se abre, y no se registra con otro reparto', async (_caso, extra) => {
      await expect(abrir({ paymentId: 'pay-reparto', ...extra })).rejects.toMatchObject({
        statusCode: 400,
        message: 'De este cobro ya se devolvió otra parte y lo que elegiste ya no cabe igual. Vuelve a abrir la venta y elígelo otra vez.',
      })
      expect(emit).not.toHaveBeenCalled()
      expect(hayDevolucionEnTerminal('pay-reparto')).toBe(false)
    })

    it('lo que sí cabe como se eligió, se abre', async () => {
      expect(await abrir({ paymentId: 'pay-reparto', amountCents: 2000, tipRefundCents: 0 })).toMatchObject({ openedAmountCents: 2000 })
      expect(await abrir({ paymentId: 'pay-reparto', amountCents: 3000 })).toMatchObject({ openedAmountCents: 3000 })
      // Sin elegir la propina, y todavía queda: la reparte el registro, y la terminal dice que la incluye.
      expect(emit.mock.calls[1][1].tipRefundCents).toBeUndefined()
    })

    it('🔴 si ya no queda propina, la terminal lo sabe y no dice que el reembolso la incluye', async () => {
      prismaMock.payment.findMany.mockResolvedValue([{ amount: -60, tipAmount: -20, status: 'COMPLETED' }])
      await abrir({ paymentId: 'pay-reparto', amountCents: 3000 })
      expect(emit.mock.calls[0][1]).toMatchObject({ amountCents: 3000, tipRefundCents: 0 })
    })
  })

  it('🔴 la venta de una tarjeta de regalo en cancelación se devuelve completa: una parte no se abre', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-regalo', orderId: 'order-gc' })
    ;(exigirCancelacionParaDevolverEnTerminal as jest.Mock).mockResolvedValueOnce('IN_PROGRESS')
    await expect(abrir({ paymentId: 'pay-regalo', amountCents: 5000 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'GIFT_CARD_SALE_REFUND_MUST_BE_FULL',
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it('🔴 más de lo que queda no se abre, y dice cuánto queda', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-poco', processorData: { refundedAmount: 90 } })
    await expect(abrir({ paymentId: 'pay-poco', amountCents: 5000 })).rejects.toMatchObject({
      statusCode: 400,
      message: 'A este cobro le quedan $30.00 por reembolsar. Revisa el importe.',
    })
    expect(emit).not.toHaveBeenCalled()
    expect(hayDevolucionEnTerminal('pay-poco')).toBe(false)
  })

  it.each([[0], [-100], [50.5], ['5000'], [Number.MAX_SAFE_INTEGER + 1]])(
    'un importe que no son centavos (%p) se rechaza antes de todo',
    async amountCents => {
      await expect(abrir({ amountCents })).rejects.toBeInstanceOf(BadRequestError)
      expect(emit).not.toHaveBeenCalled()
    },
  )

  it.each([[-1], [5001], [1.5]])('una propina que no cabe en el importe (%p) también', async tipRefundCents => {
    await expect(abrir({ amountCents: 5000, tipRefundCents })).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })

  it('el mismo número con OTRO importe no es la misma apertura', async () => {
    repiteElImporte()
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-otro-importe' })
    await abrir({ paymentId: 'pay-otro-importe', requestId: 'mismo-numero', amountCents: 5000 })
    await expect(abrir({ paymentId: 'pay-otro-importe', requestId: 'mismo-numero', amountCents: 6000 })).rejects.toMatchObject({
      code: 'REFUND_REQUEST_ID_REUSED',
    })
    expect(emit).toHaveBeenCalledTimes(1)
  })
})

/**
 * «Sólo saldo a favor» en la puerta de la terminal (spec 2026-10-30-saldo-a-favor §5.5, Codex plan r2 h6). Con el interruptor prendido,
 * pedir desde el POS una devolución en la TPV exige marcar la excepción (defecto, cobro por error, fraudulento o cuenta cancelada); sin
 * ella —apps viejas incluidas— se rechaza ANTES de mandar nada a la terminal. El registro de lo que la terminal ya devolvió
 * (`refund.tpv.service.ts`) no pasa por aquí: lo prueba `reembolsoDelPos.integration.test.ts`.
 */
describe('requestRefundOnTerminal — «Sólo saldo a favor»', () => {
  const soloSaldo = () => prismaMock.venueSettings.findUnique.mockResolvedValue({ storeCreditOnly: true })
  // `clearAllMocks` no borra lo que una prueba dejó resuelto: cada caso parte del negocio sin el interruptor.
  beforeEach(() => prismaMock.venueSettings.findUnique.mockResolvedValue(null))

  it('🔴 con sólo saldo y sin excepción, abrir la devolución en terminal da 422 y no emite el comando', async () => {
    soloSaldo()

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toMatchObject({
      statusCode: 422,
      code: 'STORE_CREDIT_ONLY',
      message:
        'Este negocio devuelve sólo como saldo a favor. Usa Reembolso → Saldo a favor, o marca que es por defecto o cobro por error.',
    })
    expect(emit).not.toHaveBeenCalled()
    expect(prismaMock.venueSettings.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { venueId: 'venue-1' } }))
  })

  it('🔴 D-1: sin las llaves el interruptor no restringe: sin excepción, la devolución en terminal se emite', async () => {
    soloSaldo()
    ackWith('opened')
    const llave = process.env.GIFT_CARD_HMAC_KEY
    delete process.env.GIFT_CARD_HMAC_KEY
    try {
      const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest())
      expect(result.status).toBe('opened')
      expect(emit).toHaveBeenCalledTimes(1)
    } finally {
      process.env.GIFT_CARD_HMAC_KEY = llave
    }
  })

  it('una excepción desconocida cuenta como ausente', async () => {
    soloSaldo()
    await expect(
      terminalPaymentService.requestRefundOnTerminal(baseRequest({ storeCreditOnlyException: 'PORQUE_SI' })),
    ).rejects.toMatchObject({ code: 'STORE_CREDIT_ONLY' })
    expect(emit).not.toHaveBeenCalled()
  })

  it.each(['DEFECTIVE', 'ACCIDENTAL_CHARGE', 'FRAUDULENT_CHARGE', 'CANCELLED_ORDER'])('con %s la emite', async excepcion => {
    soloSaldo()
    ackWith('opened')

    const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest({ storeCreditOnlyException: excepcion }))

    expect(result.status).toBe('opened')
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('🔴 D1: un POS publicado que no sabe del interruptor (posSinSoloSaldo) devuelve en la terminal sin excepción, como antes', async () => {
    soloSaldo()
    ackWith('opened')

    const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest({ posSinSoloSaldo: true }))

    expect(result.status).toBe('opened')
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('D1: un POS nuevo (posSinSoloSaldo: false) sin excepción sigue rechazando STORE_CREDIT_ONLY', async () => {
    soloSaldo()
    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ posSinSoloSaldo: false }))).rejects.toMatchObject({
      code: 'STORE_CREDIT_ONLY',
    })
    expect(emit).not.toHaveBeenCalled()
  })

  it('regresión: sin sólo saldo, una petición vieja sin el campo sigue igual', async () => {
    ackWith('opened')

    const result = await terminalPaymentService.requestRefundOnTerminal(baseRequest())

    expect(result.status).toBe('opened')
    expect(emit).toHaveBeenCalledTimes(1)
  })

  it('un cobro no elegible sigue respondiendo su 400 de siempre aunque haya sólo saldo', async () => {
    soloSaldo()
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, method: 'CASH' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest())).rejects.toBeInstanceOf(BadRequestError)
    expect(emit).not.toHaveBeenCalled()
  })
})

/**
 * S7 (spec 2026-10-30-saldo-a-favor §5.5, opción 1): abrir la devolución no aparta el importe y la terminal devuelve al banco ANTES de
 * avisar. Al emitir el comando queda una marca en memoria (3 min) y, mientras vive, el saldo a favor de ese cobro se rechaza.
 */
describe('requestRefundOnTerminal — la marca «la terminal está devolviendo este cobro»', () => {
  beforeEach(() => prismaMock.venueSettings.findUnique.mockResolvedValue(null))

  it('al emitir el comando deja la marca del cobro', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-marca' })
    ackWith('opened')

    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-marca' }))

    expect(emit).toHaveBeenCalledTimes(1)
    expect(hayDevolucionEnTerminal('pay-marca')).toBe(true)
  })

  // hz:801a9cf9:D2 (Codex r5 #2): la caja esperaba 3 minutos por una devolución que la terminal dijo que no abrió.
  it('🔴 si la terminal contesta que NO la abrió, ese cobro queda libre en el momento', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-rechaza' })
    ackWith('rejected', 'La app está en otra pantalla')

    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-rechaza' }))

    expect(hayDevolucionEnTerminal('pay-rechaza')).toBe(false)
  })

  it('🔴 si la rechaza porque ya la tenía abierta de antes, la marca de la primera sigue', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-ya-abierta' })
    ackWith('opened')
    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-ya-abierta' }))
    ackWith('rejected', 'Ya hay una devolución abierta')
    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-ya-abierta' }))

    expect(hayDevolucionEnTerminal('pay-ya-abierta')).toBe(true)
  })

  // hz:801a9cf9:D2 (Codex r6 #4): al rechazar la segunda volvía la marca de la primera, que también se había rechazado.
  it('🔴 dos cajas la piden a la vez y la terminal rechaza las dos: no queda ninguna marca', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-dos-cajas' })
    const pedidas = [1, 2].map(n =>
      terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-dos-cajas', requestId: `caja-${n}` })),
    )
    while (emit.mock.calls.length < 2) await new Promise(setImmediate)
    expect(hayDevolucionEnTerminal('pay-dos-cajas')).toBe(true)

    terminalPaymentService.handleRefundRequestResult({ requestId: 'caja-1', status: 'rejected' })
    expect(hayDevolucionEnTerminal('pay-dos-cajas')).toBe(true) // la otra todavía puede abrirse
    terminalPaymentService.handleRefundRequestResult({ requestId: 'caja-2', status: 'rejected' })
    await Promise.all(pedidas)

    expect(hayDevolucionEnTerminal('pay-dos-cajas')).toBe(false)
  })

  // hz:801a9cf9:D2 (Codex r7 #10): OkHttp repite solo la misma petición si se corta la conexión. Salían dos aperturas con el mismo número:
  // el «ya la tengo abierta» de la segunda se le contestaba a la caja, soltaba la marca de la primera y se podía devolver dos veces.
  it('🔴 el mismo pedido repetido no manda otra apertura: los dos reciben la respuesta de la primera', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-repetida' })
    const mismo = baseRequest({ paymentId: 'pay-repetida', requestId: 'la-misma' })
    const pedidas = [1, 2].map(() => terminalPaymentService.requestRefundOnTerminal({ ...mismo }))
    while (emit.mock.calls.length === 0) await new Promise(setImmediate)
    await new Promise(setImmediate)
    terminalPaymentService.handleRefundRequestResult({ requestId: 'la-misma', status: 'opened' })

    expect((await Promise.all(pedidas)).map(r => r.status)).toEqual(['opened', 'opened'])
    expect((await terminalPaymentService.requestRefundOnTerminal({ ...mismo })).status).toBe('opened') // y ya contestada, también
    expect(emit).toHaveBeenCalledTimes(1)
    expect(hayDevolucionEnTerminal('pay-repetida')).toBe(true)
  })

  it('🔴 lo que falló antes de salir a la terminal no se recuerda: el mismo pedido se puede repetir', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-ocupada' })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValueOnce({ requestId: 'r', amountCents: 1, createdAt: new Date() })
    const pedido = baseRequest({ paymentId: 'pay-ocupada', requestId: 'otra-vez' })
    await expect(terminalPaymentService.requestRefundOnTerminal(pedido)).rejects.toBeInstanceOf(TerminalBusyError)
    ackWith('opened')
    expect((await terminalPaymentService.requestRefundOnTerminal(pedido)).status).toBe('opened')
  })

  // Codex r8 #9: la terminal contesta sólo con el número; el «no» del segundo soltaba también la marca del primero.
  it('el mismo número para OTRO cobro no sale a la terminal, y lo del primero sigue protegido', async () => {
    ackWith('opened')
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-uno' })
    await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-uno', requestId: 'repite-numero' }))
    await expect(
      terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-otro', requestId: 'repite-numero' })),
    ).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_REQUEST_ID_REUSED' })
    expect(emit).toHaveBeenCalledTimes(1)
    expect(hayDevolucionEnTerminal('pay-uno')).toBe(true)
  })

  it('🔴 si el «no» llega después de los 20 s de espera, también la suelta', async () => {
    jest.useFakeTimers()
    try {
      prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-tarde' })
      const peticion = terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-tarde', requestId: 'tarde' }))
      while (emit.mock.calls.length === 0) await Promise.resolve()
      jest.advanceTimersByTime(21_000)
      expect((await peticion).status).toBe('timeout')

      terminalPaymentService.handleRefundRequestResult({ requestId: 'tarde', status: 'rejected' })

      expect(hayDevolucionEnTerminal('pay-tarde')).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it('si no contesta, la marca sigue: pudo haberla abierto', async () => {
    jest.useFakeTimers()
    try {
      prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-muda' })
      const peticion = terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-muda' }))
      while (emit.mock.calls.length === 0) await Promise.resolve()
      jest.advanceTimersByTime(60_000)

      expect((await peticion).status).toBe('timeout')
      expect(hayDevolucionEnTerminal('pay-muda')).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })

  // Codex r27: otra caja pasaba ese mismo cobro a saldo a favor y todavía no guardaba cuando la terminal leyó cuánto quedaba.
  describe('mientras otra caja lo pasa a saldo a favor', () => {
    const conVenta = { ...cardPayment, id: 'pay-cruce', orderId: 'orden-cruce' }
    const alBloquear = (devuelto: number) =>
      prismaMock.$queryRaw.mockImplementation(async (q: string[]) => {
        if (!/FOR UPDATE/.test(q.join('?'))) return []
        // La otra revisa la marca con la venta bloqueada: ya tiene que estar puesta. Al soltarla, su devolución ya se lee.
        marcadaAlEsperar = hayDevolucionEnTerminal('pay-cruce')
        prismaMock.payment.findUnique.mockResolvedValue({ ...conVenta, processorData: { refundedAmount: devuelto } })
        return [{ id: 'orden-cruce', scopeTooLarge: false }]
      })
    let marcadaAlEsperar = false
    beforeEach(() => {
      marcadaAlEsperar = false
      prismaMock.payment.findUnique.mockResolvedValue(conVenta)
    })
    afterEach(() => {
      prismaMock.$queryRaw.mockReset()
      olvidarDevolucionEnTerminal('pay-cruce')
    })

    it('🔴 si la otra devolvió todo, la terminal no abre nada y no queda marca', async () => {
      alBloquear(120)
      await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-cruce' }))).rejects.toBeInstanceOf(
        BadRequestError,
      )
      expect(marcadaAlEsperar).toBe(true)
      expect(emit).not.toHaveBeenCalled()
      expect(hayDevolucionEnTerminal('pay-cruce')).toBe(false)
    })

    it('🔴 si devolvió una parte, la terminal abre sólo con lo que queda', async () => {
      alBloquear(50)
      ackWith('opened')
      const r = await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-cruce' }))
      expect(r.maxRefundableCents).toBe(7000)
      expect(emit.mock.calls[0][1].maxRefundableCents).toBe(7000)
    })

    // Codex r28: la terminal acaba de registrar la devolución ANTERIOR de ese cobro; no puede soltar la que todavía no se le manda.
    it.each([['AVQD-T1'], [undefined]])(
      '🔴 si mientras tanto se registra una devolución anterior (terminal %s), ésta sigue protegida',
      async serie => {
        alBloquear(50)
        const bloquear = prismaMock.$queryRaw.getMockImplementation()
        prismaMock.$queryRaw.mockImplementation(async (q: string[]) => {
          const filas = await bloquear(q)
          olvidarDevolucionEnTerminal('pay-cruce', serie)
          return filas
        })
        ackWith('opened')
        await terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-cruce' }))
        expect(hayDevolucionEnTerminal('pay-cruce')).toBe(true)
        // Ya mandada, lo que registre la terminal sí la suelta.
        olvidarDevolucionEnTerminal('pay-cruce', serie)
        expect(hayDevolucionEnTerminal('pay-cruce')).toBe(false)
      },
    )

    it('si soporte movió el cobro a otra cuenta mientras tanto, no sale nada y no queda marca', async () => {
      alBloquear(0)
      const bloquear = prismaMock.$queryRaw.getMockImplementation()
      prismaMock.$queryRaw.mockImplementation(async (q: string[]) => {
        const filas = await bloquear(q)
        prismaMock.payment.findUnique.mockResolvedValue({ ...conVenta, orderId: 'otra-cuenta' })
        return filas
      })
      await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-cruce' }))).rejects.toMatchObject({
        statusCode: 400,
      })
      expect(emit).not.toHaveBeenCalled()
      expect(hayDevolucionEnTerminal('pay-cruce')).toBe(false)
    })

    it('si no se pudo mirar (la venta sigue ocupada), no sale nada y no queda marca', async () => {
      prismaMock.$queryRaw.mockImplementation(async (q: string[]) => {
        if (/FOR UPDATE/.test(q.join('?'))) throw new Error('timeout')
        return []
      })
      await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-cruce' }))).rejects.toThrow('timeout')
      expect(emit).not.toHaveBeenCalled()
      expect(hayDevolucionEnTerminal('pay-cruce')).toBe(false)
    })
  })

  it('si «sólo saldo» la rechaza antes de emitir, no deja marca', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ storeCreditOnly: true })
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-sin-marca' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-sin-marca' }))).rejects.toMatchObject({
      code: 'STORE_CREDIT_ONLY',
    })
    expect(hayDevolucionEnTerminal('pay-sin-marca')).toBe(false)
  })

  it('un cobro no elegible tampoco deja marca', async () => {
    prismaMock.payment.findUnique.mockResolvedValue({ ...cardPayment, id: 'pay-efectivo', method: 'CASH' })

    await expect(terminalPaymentService.requestRefundOnTerminal(baseRequest({ paymentId: 'pay-efectivo' }))).rejects.toBeInstanceOf(
      BadRequestError,
    )
    expect(hayDevolucionEnTerminal('pay-efectivo')).toBe(false)
  })
})
