/**
 * La devolución de la terminal que llega DESPUÉS del saldo a favor (spec 2026-10-30-saldo-a-favor §5.5, opción 1 del founder: avisar y
 * congelar; tarea S7). Aquí lo que no necesita Postgres:
 * - la marca «la terminal está devolviendo este cobro» (memoria, 3 min) y el rechazo del Reembolso a saldo mientras vive;
 * - lo duplicado es el exceso NUEVO sobre el cobro (no se cuenta dos veces lo que ya se avisó);
 * - el tope de la terminal: lo que se pasó a saldo no salió del banco, así que el banco todavía lo tiene.
 * Lo que sólo prueba Postgres (anomalía, sobres congelados, cadena del Cambio, interbloqueo) está en
 * `tests/integration/storeCredit/devolucionTardiaDeTerminal.integration.test.ts`.
 */
jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/refund.dashboard.service'),
  issueRefund: jest.fn(),
}))
jest.mock('@/services/storeCredit/storeCreditTender', () => ({
  ...jest.requireActual('@/services/storeCredit/storeCreditTender'),
  prepararMediosDeSaldoAFavor: jest.fn().mockResolvedValue(undefined),
}))

import { issueRefund, type IssueRefundInput } from '@/services/dashboard/refund.dashboard.service'
import { prepararMediosDeSaldoAFavor } from '@/services/storeCredit/storeCreditTender'
import { issuePosRefund, type PosRefundInput } from '@/services/storeCredit/storeCreditRefund.service'
import {
  hayDevolucionEnTerminal,
  marcarDevolucionEnTerminal,
  olvidarAperturaRechazada,
  olvidarDevolucionEnTerminal,
} from '@/services/storeCredit/terminalRefundMarker'
import { centavosQueNoPasaronPorElBanco, duplicadoCents } from '@/services/exchanges/exchangeTerminalRefund'
import { WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT } from '@/services/exchanges/exchangeMarks'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'cmvixy2n100006kwa5fvmb7r7'
const CREDITO = 'cmvixy2n200026kwa0nkl078r'
const RAIZ = 'cmvixy2n200016kwa586a3ucx'

describe('la marca «la terminal está devolviendo este cobro»', () => {
  afterEach(() => jest.useRealTimers())

  it('vive 3 minutos y después se va sola', () => {
    jest.useFakeTimers({ now: new Date('2026-10-31T12:00:00Z') })
    marcarDevolucionEnTerminal('cobro-ttl')

    expect(hayDevolucionEnTerminal('cobro-ttl')).toBe(true)
    expect(hayDevolucionEnTerminal('otro-cobro')).toBe(false)
    jest.advanceTimersByTime(3 * 60_000 - 1)
    expect(hayDevolucionEnTerminal('cobro-ttl')).toBe(true)
    jest.advanceTimersByTime(1)
    expect(hayDevolucionEnTerminal('cobro-ttl')).toBe(false)
  })

  it('volver a abrir la devolución renueva los 3 minutos', () => {
    jest.useFakeTimers({ now: new Date('2026-10-31T12:00:00Z') })
    marcarDevolucionEnTerminal('cobro-renueva')
    jest.advanceTimersByTime(2 * 60_000)
    marcarDevolucionEnTerminal('cobro-renueva')
    jest.advanceTimersByTime(2 * 60_000)
    expect(hayDevolucionEnTerminal('cobro-renueva')).toBe(true)
    jest.advanceTimersByTime(60_000)
    expect(hayDevolucionEnTerminal('cobro-renueva')).toBe(false)
  })

  // hz:801a9cf9:D2 (Codex r5 #1): el registro de una devolución anterior llegaba tarde y soltaba la que otra terminal tiene abierta.
  it('🔴 lo que registra una terminal no suelta lo que está abierto en otra', () => {
    marcarDevolucionEnTerminal('cobro-dos', 'AVQD-ABC1')
    marcarDevolucionEnTerminal('cobro-dos', 'xyz2')

    olvidarDevolucionEnTerminal('cobro-dos', 'abc1') // el mismo número, sin el prefijo
    expect(hayDevolucionEnTerminal('cobro-dos')).toBe(true)
    olvidarDevolucionEnTerminal('cobro-dos', 'AVQD-XYZ2')
    expect(hayDevolucionEnTerminal('cobro-dos')).toBe(false)
  })

  it('si no se sabe qué terminal la registró, ese cobro queda libre: su devolución ya cuenta', () => {
    marcarDevolucionEnTerminal('cobro-sin-serie', 'abc1')
    marcarDevolucionEnTerminal('cobro-ajeno', 'abc1')

    olvidarDevolucionEnTerminal('cobro-sin-serie')
    expect(hayDevolucionEnTerminal('cobro-sin-serie')).toBe(false)
    expect(hayDevolucionEnTerminal('cobro-ajeno')).toBe(true)
  })

  it('🔴 un «no la abrí» quita sólo esa apertura, y una sin número no quita nada', () => {
    marcarDevolucionEnTerminal('cobro-reabre', 'abc1', 'primera')
    marcarDevolucionEnTerminal('cobro-reabre', 'abc1', 'segunda')
    marcarDevolucionEnTerminal('cobro-sin-numero', 'abc1')

    olvidarAperturaRechazada('')
    expect(hayDevolucionEnTerminal('cobro-sin-numero')).toBe(true)
    olvidarAperturaRechazada('segunda')
    expect(hayDevolucionEnTerminal('cobro-reabre')).toBe(true)
    olvidarAperturaRechazada('primera')
    expect(hayDevolucionEnTerminal('cobro-reabre')).toBe(false)
  })
})

describe('lo duplicado es el exceso NUEVO sobre el cobro, medido bajo su candado', () => {
  it.each([
    ['terminal $400 + saldo $150 sobre $500 → $50', { totalCents: 50000, devueltoAntesCents: 15000, esteCents: 40000 }, 5000],
    ['después otra de $100 → $100 (suman $150, no $200)', { totalCents: 50000, devueltoAntesCents: 55000, esteCents: 10000 }, 10000],
    ['sin exceso → nada', { totalCents: 50000, devueltoAntesCents: 15000, esteCents: 30000 }, 0],
    ['justo hasta el total → nada', { totalCents: 50000, devueltoAntesCents: 15000, esteCents: 35000 }, 0],
  ])('%s', (_n, entrada, esperado) => {
    expect(duplicadoCents(entrada)).toBe(esperado)
  })
})

describe('el tope de la terminal: lo que no pasó por el banco, el banco todavía lo tiene', () => {
  const fila = (cents: number, extra: Record<string, unknown> = {}) => ({
    amount: -cents / 100,
    tipAmount: 0,
    status: 'COMPLETED',
    processorData: {},
    tenderType: null,
    ...extra,
  })

  it('cuenta el saldo a favor, el gemelo del crédito y la diferencia de un Cambio, cada uno una sola vez', () => {
    expect(
      centavosQueNoPasaronPorElBanco([
        fila(15000, { tenderType: { systemKind: 'STORE_CREDIT' } }),
        fila(30000, { processorData: { exchange: { role: 'CREDIT', exchangeId: 'x1' } } }),
        // La diferencia de un Cambio que se fue a saldo: lleva las dos marcas y cuenta UNA vez.
        fila(20000, { processorData: { exchange: { role: 'DIFFERENCE', exchangeId: 'x1' } }, tenderType: { systemKind: 'STORE_CREDIT' } }),
      ]),
    ).toBe(65000)
  })

  it('no cuenta lo que devolvió la terminal, ni lo que no se completó', () => {
    expect(
      centavosQueNoPasaronPorElBanco([
        fila(40000),
        fila(15000, { status: 'FAILED', tenderType: { systemKind: 'STORE_CREDIT' } }),
        fila(1000, { tenderType: { systemKind: 'GIFT_CARD' } }),
      ]),
    ).toBe(0)
  })
})

describe('con la marca viva, el saldo a favor de ese cobro se rechaza', () => {
  const issueRefundMock = issueRefund as jest.Mock
  const prepararMock = prepararMediosDeSaldoAFavor as jest.Mock
  const pedir = (over: Partial<PosRefundInput> = {}): PosRefundInput => ({
    venueId: VENUE,
    paymentId: 'cobro-con-marca',
    amount: 15000,
    reason: 'RETURNED_GOODS',
    staffId: 'cajera-1',
    refundMethod: 'STORE_CREDIT',
    customerId: 'clienta-1',
    idempotencyKey: 'reembolso-saldo-marca-1',
    ...over,
  })

  const resultado = { refundId: 'r1', originalPaymentId: 'cobro-con-marca', amount: 150, remainingRefundable: 0 }
  beforeEach(() => {
    prismaMock.payment.findFirst.mockResolvedValue({
      method: 'CREDIT_CARD',
      source: 'TPV',
      externalSource: null,
      tenderSatFormaPago: '04',
      fundsFlow: 'AVOQADO_PROCESSED',
      tenderTypeId: null,
      tenderCountsAsCash: null,
      tenderType: null,
    })
    // El núcleo corre `reglasBajoCandado` con el cobro bloqueado y DESPUÉS de reconocer la llave (S10, I1); aquí con la base de prueba.
    issueRefundMock.mockImplementation(async (input: IssueRefundInput) => {
      await input.reglasBajoCandado?.(prismaMock as never, { original: { tenderSystemKind: null } } as never)
      return resultado
    })
    prismaMock.giftCardActivity.findMany.mockResolvedValue([])
  })

  it('el Reembolso a saldo responde 409 STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS desde el núcleo (bajo el candado, tras la llave) y no escribe nada', async () => {
    marcarDevolucionEnTerminal('cobro-con-marca')

    await expect(issuePosRefund(pedir())).rejects.toMatchObject({
      statusCode: 409,
      code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS',
      message: expect.stringContaining('La terminal está devolviendo un cobro de esta compra'),
    })
    // S10 (I1): ya no rechaza afuera con una lectura sin candado; la regla la corre el núcleo, y su transacción no escribe nada.
    expect(issueRefundMock).toHaveBeenCalledTimes(1)
    expect(issueRefundMock.mock.calls[0][0].reglasBajoCandado).toEqual(expect.any(Function))
  })

  it('🔴 también si la terminal está devolviendo OTRO cobro de la compra: el de la misma cuenta o el de una ligada por un «Cambio»', async () => {
    marcarDevolucionEnTerminal(RAIZ)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'venta-1' }, { id: 'venta-original' }])
    prismaMock.payment.count.mockResolvedValue(1)
    issueRefundMock.mockImplementation(async (input: IssueRefundInput) => {
      await input.reglasBajoCandado?.(
        prismaMock as never,
        { original: { id: CREDITO, orderId: 'venta-1', tenderSystemKind: null } } as never,
      )
      return resultado
    })

    await expect(issuePosRefund(pedir({ paymentId: CREDITO }))).rejects.toMatchObject({ code: 'STORE_CREDIT_TERMINAL_REFUND_IN_PROGRESS' })
    // Se busca entre los marcados (acotado por las marcas, no por la historia), con la transacción del núcleo.
    expect(prismaMock.payment.count).toHaveBeenCalledWith({
      where: { venueId: VENUE, orderId: { in: ['venta-1', 'venta-original'] }, id: { in: expect.arrayContaining([RAIZ]) } },
    })
    prismaMock.payment.count.mockReset()
    prismaMock.$queryRaw.mockReset()
  })

  // Alguien (el dueño con el asistente, la terminal, otra caja) devolvió $100; una hoja abierta desde antes pide los mismos $100 a saldo.
  it('🔴 si de esa compra salió dinero hace menos de 3 minutos, quien no dice qué vio espera: sea quien sea y también desde la cuenta de un Cambio', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-27T12:00:00Z') })
    try {
      issueRefundMock.mockImplementation(async (input: IssueRefundInput) => {
        await input.reglasBajoCandado?.(
          prismaMock as never,
          { original: { id: input.paymentId, orderId: 'venta-1', tenderSystemKind: null } } as never,
        )
        return resultado
      })
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'venta-1' }, { id: 'venta-original' }])
      // Las marcas que dejaron las pruebas de arriba siguen vivas: sólo cuentan las devoluciones.
      prismaMock.payment.count.mockImplementation((async (q: { where: { type?: string } }) => (q.where.type === 'REFUND' ? 1 : 0)) as never)
      const paymentId = 'cobro-de-liga'
      await expect(issuePosRefund(pedir({ paymentId }))).rejects.toMatchObject({ statusCode: 409, code: 'STORE_CREDIT_RECENT_REFUND' })
      expect(prismaMock.payment.count).toHaveBeenCalledWith({
        where: {
          venueId: VENUE,
          type: 'REFUND',
          orderId: { in: ['venta-1', 'venta-original'] },
          createdAt: { gt: new Date('2026-12-27T11:57:00Z') },
          AND: [WHERE_PAYMENT_IS_NOT_EXCHANGE_CREDIT],
        },
      })
      prismaMock.payment.count.mockClear()
      await expect(issuePosRefund(pedir({ paymentId, vioLasDevoluciones: true }))).resolves.toBeDefined()
      expect(prismaMock.payment.count).not.toHaveBeenCalledWith({ where: expect.objectContaining({ type: 'REFUND' }) })
      expect(issueRefundMock.mock.calls.at(-1)![0]).not.toHaveProperty('vioLasDevoluciones')
      prismaMock.payment.count.mockResolvedValue(0)
      await expect(issuePosRefund(pedir({ paymentId }))).resolves.toBeDefined()
    } finally {
      prismaMock.payment.count.mockReset()
      prismaMock.$queryRaw.mockReset()
      jest.useRealTimers()
    }
  })

  it('sin marca de ese cobro pasa igual que hoy', async () => {
    marcarDevolucionEnTerminal('otro-cobro-con-marca')

    await issuePosRefund(pedir({ paymentId: 'cobro-sin-marca' }))
    expect(issueRefundMock).toHaveBeenCalledTimes(1)
    expect(prepararMock).toHaveBeenCalledWith(VENUE)
  })

  it('regresión: devolver como se pagó (sin saldo a favor) no mira la marca', async () => {
    marcarDevolucionEnTerminal('cobro-efectivo')

    await issuePosRefund(pedir({ paymentId: 'cobro-efectivo', refundMethod: 'CASH', customerId: undefined }))
    expect(issueRefundMock).toHaveBeenCalledTimes(1)
  })

  it('una repetición por llave se contesta como se escribió, aunque la marca esté viva: afuera no hay nada que la rechace', async () => {
    marcarDevolucionEnTerminal('cobro-repetido')
    issueRefundMock.mockResolvedValue(resultado) // el núcleo reconoce la llave bajo el candado: contesta lo escrito, sin reglas

    await expect(issuePosRefund(pedir({ paymentId: 'cobro-repetido' }))).resolves.toMatchObject({ refundId: 'r1' })
    expect(issueRefundMock).toHaveBeenCalledTimes(1)
  })
})
