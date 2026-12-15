import { casoDeDevolucionSinRegistrar, mandarCambiosARevisarEnTx } from '@/services/exchanges/exchangeTerminalRefund'

// Codex rM2 #1: si guardar la liga del recibo sube `resultRevision` entre la lectura y la escritura, el CAS fallaba y el cambio se
// quedaba COMPLETED, fuera de «Cambios por revisar». La fila del cambio se aparta ANTES de leerla.
describe('mandarCambiosARevisarEnTx', () => {
  const credito = { amount: -500, tipAmount: 0, status: 'COMPLETED', processorData: { exchange: { role: 'CREDIT', exchangeId: 'ex1' } } }

  it('aparta el cambio antes de leerlo y escribe con la versión leída bajo el candado', async () => {
    const orden: string[] = []
    const tx = {
      $queryRaw: jest.fn(async (q: unknown) => {
        orden.push('candado:' + (Array.isArray(q) ? q.join('?') : String((q as { sql?: string }).sql)).replace(/\s+/g, ' ').trim())
        return [{ id: 'ex1' }]
      }),
      exchange: {
        findFirst: jest.fn(async () => {
          orden.push('lee')
          return { status: 'COMPLETED', resultRevision: 2, result: { status: 'COMPLETED', receiptUrl: 'https://r' } }
        }),
        updateMany: jest.fn(async () => {
          orden.push('escribe')
          return { count: 1 }
        }),
      },
      activityLog: { create: jest.fn(async () => ({})) },
    }
    const ids = await mandarCambiosARevisarEnTx(tx as never, {
      venueId: 'v',
      filas: [credito],
      originalPaymentId: 'p',
      refundPaymentId: 'r',
      refundCents: 50000,
      staffId: 's',
    })
    expect(ids).toEqual(['ex1'])
    expect(orden[0]).toMatch(/^candado:SELECT id FROM "Exchange" WHERE id = \? AND "venueId" = \? FOR UPDATE$/)
    expect(orden.slice(1)).toEqual(['lee', 'escribe'])
    expect(tx.exchange.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ex1', venueId: 'v', status: 'COMPLETED', resultRevision: 2 },
        data: expect.objectContaining({
          status: 'NEEDS_REVIEW',
          result: { status: 'NEEDS_REVIEW', receiptUrl: 'https://r', reviewReason: 'TERMINAL_REFUND_AFTER_EXCHANGE' },
        }),
      }),
    )
  })
})

describe('casoDeDevolucionSinRegistrar (hz:8c55a053:D1)', () => {
  const fila = (i: number, authorizationNumber: string, referenceNumber: string) => ({
    id: `r${i}`,
    createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
    authorizationNumber,
    referenceNumber,
    amount: -1,
    tipAmount: 0,
    status: 'COMPLETED',
    processorData: { provenance: 'TERMINAL' },
    tenderType: null,
  })
  const caso = (filas: ReturnType<typeof fila>[]) =>
    casoDeDevolucionSinRegistrar({
      venueId: 'v1',
      originalPaymentId: 'p1',
      orderId: 'o1',
      orderNumber: 'ORD-1',
      terminalRefundCents: 100,
      quedabanCents: 0,
      totalDelCobroCents: 2100,
      devueltoAntesCents: 2100,
      filas,
      llaveDelCliente: null,
      authorizationNumber: 'AUT-REPETIDA',
      referenceNumber: 'REF-REPETIDA',
      processor: 'blumon',
      serial: null,
      staffId: 's1',
    })

  it('con más de 20 devoluciones, la que comparte autorización con este envío nunca queda fuera del detalle (Codex r3 #2)', () => {
    const filas = [...Array.from({ length: 20 }, (_, i) => fila(i, `AUT${i}`, `REF${i}`)), fila(20, 'AUT-REPETIDA', 'REF-OTRA')]
    const { observedState } = caso(filas) as unknown as {
      observedState: { devolucionesAntes: { refundPaymentId: string }[]; devolucionesAntesTotal: number }
    }

    expect(observedState.devolucionesAntes).toHaveLength(20)
    expect(observedState.devolucionesAntes[0].refundPaymentId).toBe('r20')
    expect(observedState.devolucionesAntesTotal).toBe(21)
  })

  it('la que coincide en autorización Y referencia va antes que 20 que sólo comparten la autorización (Codex r4 #2)', () => {
    const filas = [...Array.from({ length: 20 }, (_, i) => fila(i, 'AUT-REPETIDA', `REF${i}`)), fila(20, 'AUT-REPETIDA', 'REF-REPETIDA')]
    const { observedState } = caso(filas) as unknown as { observedState: { devolucionesAntes: { refundPaymentId: string }[] } }

    expect(observedState.devolucionesAntes[0].refundPaymentId).toBe('r20')
  })

  it('sin coincidencia, el detalle conserva el orden en que llegaron', () => {
    const { observedState } = caso([fila(0, 'A', 'B'), fila(1, 'C', 'D')]) as unknown as {
      observedState: { devolucionesAntes: { refundPaymentId: string }[] }
    }
    expect(observedState.devolucionesAntes.map(d => d.refundPaymentId)).toEqual(['r0', 'r1'])
  })
})
