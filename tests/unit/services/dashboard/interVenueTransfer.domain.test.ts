import {
  allocateDispatchFIFO,
  allocateReceiptFIFO,
  calculateVarianceCostFIFO,
  assertTransferQuantities,
  assertTransferTransition,
  deriveTransferCompletionStatus,
  baseDeLaPresentacion,
  importeDelRenglon,
  presentacionDeLaBase,
} from '@/services/dashboard/interVenueTransfer.domain'

describe('interVenueTransfer.domain', () => {
  describe('assertTransferTransition', () => {
    it.each([
      ['REQUESTED', 'APPROVE'],
      ['REQUESTED', 'REJECT'],
      ['REQUESTED', 'CANCEL'],
      ['APPROVED', 'DISPATCH'],
      ['APPROVED', 'CANCEL'],
      ['IN_TRANSIT', 'RECEIVE'],
      ['IN_TRANSIT', 'RESOLVE_VARIANCE'],
      ['PARTIALLY_RECEIVED', 'RECEIVE'],
      ['PARTIALLY_RECEIVED', 'RESOLVE_VARIANCE'],
    ] as const)('permite %s -> %s', (status, action) => {
      expect(() => assertTransferTransition(status, action)).not.toThrow()
    })

    it.each([
      ['REQUESTED', 'DISPATCH'],
      ['APPROVED', 'RECEIVE'],
      ['COMPLETED', 'RECEIVE'],
      ['COMPLETED_WITH_VARIANCE', 'RESOLVE_VARIANCE'],
      ['REJECTED', 'APPROVE'],
      ['CANCELLED', 'DISPATCH'],
    ] as const)('rechaza %s -> %s', (status, action) => {
      expect(() => assertTransferTransition(status, action)).toThrow('No se puede')
    })

    it('dice en llano por qué (sin códigos) y responde 409', () => {
      let error: any
      try {
        assertTransferTransition('CANCELLED', 'DISPATCH')
      } catch (e) {
        error = e
      }
      expect(error.statusCode).toBe(409)
      expect(error.message).toBe('No se puede despachar este traslado: ya está cancelado.')
      expect(error.message).not.toMatch(/CANCELLED|DISPATCH|->/)
      // La app distingue este 409 de «existencia insuficiente» por su código y pone el estado real sin otra lectura.
      expect(error.code).toBe('TRANSFER_STATE_CHANGED')
      expect(error.details).toEqual({ status: 'CANCELLED' })
    })
  })

  describe('assertTransferQuantities', () => {
    it('acepta requested >= dispatched >= received y diferencias resueltas dentro del pendiente', () => {
      expect(() =>
        assertTransferQuantities({ requested: '10.000', dispatched: '8.000', received: '6.000', varianceResolved: '4.000' }),
      ).not.toThrow()
    })

    it.each([
      { requested: '0', dispatched: '0', received: '0', varianceResolved: '0' },
      { requested: '5', dispatched: '6', received: '0', varianceResolved: '0' },
      { requested: '5', dispatched: '4', received: '4.001', varianceResolved: '0' },
      { requested: '5', dispatched: '4', received: '3', varianceResolved: '2.001' },
    ])('rechaza cantidades inválidas: %j', quantities => {
      expect(() => assertTransferQuantities(quantities)).toThrow()
    })
  })

  describe('deriveTransferCompletionStatus', () => {
    it('queda en tránsito sin recepciones', () => {
      expect(deriveTransferCompletionStatus([{ requested: '10', dispatched: '10', received: '0', varianceResolved: '0' }])).toBe(
        'IN_TRANSIT',
      )
    })

    it('queda parcialmente recibido si todavía falta contabilizar cantidad', () => {
      expect(deriveTransferCompletionStatus([{ requested: '10', dispatched: '10', received: '4', varianceResolved: '0' }])).toBe(
        'PARTIALLY_RECEIVED',
      )
    })

    it('completa sin diferencia únicamente cuando todo lo solicitado fue recibido', () => {
      expect(deriveTransferCompletionStatus([{ requested: '10', dispatched: '10', received: '10', varianceResolved: '0' }])).toBe(
        'COMPLETED',
      )
    })

    it('completa con diferencia cuando cada faltante quedó resuelto explícitamente', () => {
      expect(
        deriveTransferCompletionStatus([
          { requested: '10', dispatched: '8', received: '7', varianceResolved: '3' },
          { requested: '4', dispatched: '4', received: '4', varianceResolved: '0' },
        ]),
      ).toBe('COMPLETED_WITH_VARIANCE')
    })
  })

  describe('FIFO de salida y recepción', () => {
    it('congela costo y caducidad tomando primero los lotes más antiguos', () => {
      const allocations = allocateDispatchFIFO(
        [
          { id: 'old', remainingQuantity: '3', costPerUnit: '2.50', receivedDate: new Date('2026-01-01'), expirationDate: null },
          {
            id: 'new',
            remainingQuantity: '10',
            costPerUnit: '3.75',
            receivedDate: new Date('2026-02-01'),
            expirationDate: new Date('2026-08-01'),
          },
        ],
        '5',
      )

      expect(allocations.map(a => ({ batchId: a.batchId, quantity: a.quantity.toString(), cost: a.costPerUnit.toString() }))).toEqual([
        { batchId: 'old', quantity: '3', cost: '2.5' },
        { batchId: 'new', quantity: '2', cost: '3.75' },
      ])
      expect(allocations[1].expirationDate).toEqual(new Date('2026-08-01'))
    })

    it('rechaza la salida si los lotes activos no alcanzan', () => {
      expect(() =>
        allocateDispatchFIFO(
          [{ id: 'only', remainingQuantity: '2', costPerUnit: '1', receivedDate: new Date(), expirationDate: null }],
          '3',
        ),
      ).toThrow('Stock insuficiente')
    })

    it('aplica cada recepción parcial contra las asignaciones FIFO pendientes', () => {
      const lines = allocateReceiptFIFO(
        [
          { id: 'a1', quantityDispatched: '3', quantityReceived: '1' },
          { id: 'a2', quantityDispatched: '4', quantityReceived: '0' },
        ],
        '5',
      )

      expect(lines.map(line => ({ allocationId: line.allocationId, quantity: line.quantity.toString() }))).toEqual([
        { allocationId: 'a1', quantity: '2' },
        { allocationId: 'a2', quantity: '3' },
      ])
    })

    it('no permite volver a recibir una cantidad ya resuelta como merma en tránsito', () => {
      const allocations = [
        { id: 'a1', quantityDispatched: 3, quantityReceived: 0 },
        { id: 'a2', quantityDispatched: 2, quantityReceived: 0 },
      ]

      expect(allocateReceiptFIFO(allocations, 3, 2).map(line => [line.allocationId, line.quantity.toString()])).toEqual([
        ['a1', '1'],
        ['a2', '2'],
      ])
      expect(() => allocateReceiptFIFO(allocations, 4, 2)).toThrow('La recepción supera la cantidad pendiente')
    })

    it('valúa una diferencia sólo una vez sobre las asignaciones en tránsito', () => {
      const allocations = [
        { id: 'a1', quantityDispatched: '3', quantityReceived: '1', costPerUnit: '2' },
        { id: 'a2', quantityDispatched: '4', quantityReceived: '0', costPerUnit: '5' },
      ]

      expect(calculateVarianceCostFIFO(allocations, '4').toString()).toBe('14')
      expect(calculateVarianceCostFIFO(allocations, '2', '2').toString()).toBe('10')
    })

    it('rechaza una diferencia mayor al tránsito pendiente', () => {
      expect(() =>
        calculateVarianceCostFIFO([{ id: 'a1', quantityDispatched: '3', quantityReceived: '2', costPerUnit: '2' }], '2'),
      ).toThrow('supera la cantidad pendiente en tránsito')
    })
  })

  // CEDIS fase 2 (hz:5e629f81:D4): el renglón se captura en caja, cono o kilo y el inventario se mueve en la unidad base.
  describe('surtir en presentación', () => {
    it('convierte a la unidad base con 3 decimales', () => {
      expect(baseDeLaPresentacion('3', '21.96').toString()).toBe('65.88')
      expect(baseDeLaPresentacion('2', '1.83').toString()).toBe('3.66')
      expect(baseDeLaPresentacion('50.5', '1').toString()).toBe('50.5')
    })

    it.each([
      ['0.333333', 3], // conos de 1/3 de kilo: 0.333 + 0.334 + 0.333
      ['1.0004', 2], // 1.000 + 1.001
      ['21.9605', 2],
      ['0.0625', 7],
    ])('de una en una suma lo mismo que todas juntas (factor %s × %i)', (factor, cuantas) => {
      let suma = baseDeLaPresentacion(0, factor)
      for (let ya = 0; ya < cuantas; ya++) suma = suma.add(baseDeLaPresentacion(1, factor, ya))
      expect(suma.toString()).toBe(baseDeLaPresentacion(cuantas, factor).toString())
    })

    it('una caja siempre vale una caja: nunca se lleva los gramos que faltaban de otra entrega', () => {
      // Quedan 21.970 kg porque la primera entrega trajo 21.950: la siguiente caja son 21.960, y los 0.010 siguen pendientes.
      expect(baseDeLaPresentacion('1', '21.96').toString()).toBe('21.96')
      expect(presentacionDeLaBase('21.97', '21.96', { yaIban: 0, completa: 2 })).toBeNull()
    })

    it('reconoce cuántas presentaciones son unos kilos, sólo si son exactas', () => {
      expect(presentacionDeLaBase('43.92', '21.96')!.toString()).toBe('2')
      expect(presentacionDeLaBase('20', '21.96')).toBeNull()
      expect(presentacionDeLaBase('0.001', '21.96')).toBeNull()
      // 1 empaque de 62.5 g se guarda como 0.063 kg: la tablet que despacha 0.063 mandó 1 empaque, no 1.008.
      expect(presentacionDeLaBase('0.063', '0.0625', { completa: 1 })!.toString()).toBe('1')
      // Lo pedido puede llevar decimales («50.5 kilo», «2.5 cajas»).
      expect(presentacionDeLaBase('54.9', '21.96', { completa: '2.5' })!.toString()).toBe('2.5')
      // Con una recibida de 3 conos de 1/3: lo que falta son 2, aunque 0.667 ÷ 0.333333 no sea 2 exacto.
      expect(presentacionDeLaBase('0.667', '0.333333', { yaIban: 1, completa: 2 })!.toString()).toBe('2')
      // Un sobre de 0.6 g: 0.001 kg pueden ser 1 o 2. Sólo se dice cuando es todo lo que falta (Codex r3).
      expect(presentacionDeLaBase('0.001', '0.0006')).toBeNull()
      expect(presentacionDeLaBase('0.001', '0.0006', { completa: 1 })!.toString()).toBe('1')
    })

    it('el importe sale a centavos, también cuando la salida fue en kilos', () => {
      expect(importeDelRenglon('50.5', '35').toString()).toBe('1767.5')
      expect(importeDelRenglon('1.005', '1').toString()).toBe('1.01')
      // 20 kg de una caja de 21.96 kg a $600: se redondea una sola vez, al final.
      expect(importeDelRenglon('20', '600', '21.96').toString()).toBe('546.45')
    })
  })
})
