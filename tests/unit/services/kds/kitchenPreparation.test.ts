import {
  initialPreparation,
  transitionPreparation,
  preparationTicketStatus,
  deliverableQuantity,
  preparationPermissions,
  pasosParaTerminar,
  regresarListoAPreparando,
  horasDelProducto,
  type PreparationAction,
  type PreparationCounts,
  type PreparationState,
} from '@/services/kds/kitchenPreparation'

describe('kitchen preparation by product and station', () => {
  it('holds a standard course and sends immediate products to pending', () => {
    expect(initialPreparation(2, 'STANDARD').HELD).toBe(2)
    expect(initialPreparation(2, 'IMMEDIATE').PENDING).toBe(2)
    expect(() => transitionPreparation(initialPreparation(1, 'STANDARD'), 'START', 1)).toThrow()
  })

  it('releases only the selected quantities, without changing another product or future round', () => {
    const held = initialPreparation(3, 'STANDARD')
    const released = transitionPreparation(held, 'RELEASE', 1)
    expect(released).toMatchObject({ HELD: 2, PENDING: 1 })
    expect(held.HELD).toBe(3)
    expect(initialPreparation(1, 'STANDARD').HELD).toBe(1)
  })

  it('tracks partial preparation, readiness and delivery independently', () => {
    const started = transitionPreparation(initialPreparation(3, 'IMMEDIATE'), 'START', 2)
    const ready = transitionPreparation(started, 'READY', 1)
    const delivered = transitionPreparation(ready, 'DELIVER', 1)
    expect(delivered).toMatchObject({ PENDING: 1, PREPARING: 1, READY: 0, DELIVERED: 1 })
    expect(preparationTicketStatus([delivered, initialPreparation(1, 'STANDARD')])).toBe('PREPARING')
  })

  it('cannot deliver more than is ready in every station', () => {
    const ready = transitionPreparation(transitionPreparation(initialPreparation(2, 'IMMEDIATE'), 'START', 2), 'READY', 2)
    const halfReady = transitionPreparation(transitionPreparation(initialPreparation(2, 'IMMEDIATE'), 'START', 2), 'READY', 1)
    expect(deliverableQuantity([ready, halfReady])).toBe(1)
    expect(deliverableQuantity([ready, initialPreparation(2, 'IMMEDIATE')])).toBe(0)
  })

  it('requires a reason to cancel preparation or reopen completed quantities', () => {
    const preparing = transitionPreparation(initialPreparation(2, 'IMMEDIATE'), 'START', 2)
    expect(() => transitionPreparation(preparing, 'CANCEL', 1, 'PREPARING')).toThrow()
    const canceled = transitionPreparation(preparing, 'CANCEL', 1, 'PREPARING', 'Producto caído')
    const reopened = transitionPreparation(canceled, 'REOPEN', 1, 'CANCELLED', 'Reposición autorizada')
    expect(reopened).toMatchObject({ PREPARING: 1, PENDING: 1, CANCELLED: 0 })
  })
  it('corrects one product whose stations are at different preparation stages', () => {
    const mixed = { HELD: 1, PENDING: 1, PREPARING: 1, READY: 1, DELIVERED: 1, CANCELLED: 0 }
    const canceled = transitionPreparation(mixed, 'CANCEL', 2, undefined, 'Faltan insumos')
    expect(canceled).toEqual({ HELD: 0, PENDING: 0, PREPARING: 1, READY: 1, DELIVERED: 1, CANCELLED: 2 })
    const reopened = transitionPreparation(canceled, 'REOPEN', 2, undefined, 'Reposición')
    expect(reopened).toMatchObject({ PENDING: 2, CANCELLED: 0, DELIVERED: 1, READY: 1 })
    expect(mixed).toMatchObject({ HELD: 1, PENDING: 1 })
  })

  it.each([0, -1, 0.5, NaN, Infinity])('rejects invalid quantities: %s', quantity => {
    expect(() => transitionPreparation(initialPreparation(2, 'IMMEDIATE'), 'START', quantity)).toThrow()
  })

  it('rejects overproduction and illegal transitions', () => {
    const pending = initialPreparation(2, 'IMMEDIATE')
    expect(() => transitionPreparation(pending, 'START', 3)).toThrow()
    expect(() => transitionPreparation(pending, 'DELIVER', 1)).toThrow()
    expect(() => transitionPreparation(pending, 'CANCEL', 1, 'DELIVERED', 'Motivo')).toThrow()
    expect(() => transitionPreparation(pending, 'REOPEN', 1, 'HELD', 'Motivo')).toThrow()
  })

  it('derives completion only after all quantities are delivered or canceled', () => {
    const complete = { ...initialPreparation(1, 'IMMEDIATE'), PENDING: 0, DELIVERED: 1 }
    expect(preparationTicketStatus([complete, initialPreparation(1, 'STANDARD')])).toBe('NEW')
    expect(preparationTicketStatus([complete])).toBe('COMPLETED')
    expect(preparationTicketStatus([])).toBe('NEW')
  })

  it('uses the canonical actor permissions for floor, kitchen and exceptional actions', () => {
    expect(preparationPermissions('RELEASE')).toEqual(['orders:update', 'orders:create'])
    expect(preparationPermissions('DELIVER')).toEqual(['orders:update', 'orders:create'])
    expect(preparationPermissions('START')).toEqual(['orders:update'])
    expect(preparationPermissions('REOPEN')).toEqual(['orders:update', 'orders:cancel'])
    expect(preparationPermissions('CANCEL')).toEqual(['orders:update', 'orders:cancel'])
  })

  // Legacy ticket state remains a distinct contract: new work never implies delivery.
  it('ready still remains active, and held products prevent global readiness', () => {
    const ready = { ...initialPreparation(1, 'IMMEDIATE'), PENDING: 0, READY: 1 }
    expect(preparationTicketStatus([ready])).toBe('READY')
    expect(preparationTicketStatus([ready, initialPreparation(1, 'STANDARD')])).toBe('NEW')
  })

  // hz:6ee38407:D2 · «Terminar comanda» desde la cocina: aprieta los botones de siempre, en orden y con la cantidad completa.
  describe('pasosParaTerminar (terminar la comanda)', () => {
    const final = (pasos: ReturnType<typeof pasosParaTerminar>) => pasos[pasos.length - 1].after
    it('Liberar → Preparar → Listo, cada uno desde donde quedó el anterior; no toca lo entregado ni lo cancelado', () => {
      const before = { HELD: 1, PENDING: 2, PREPARING: 1, READY: 1, DELIVERED: 1, CANCELLED: 1 }
      const pasos = pasosParaTerminar(before, { keepHeld: false })
      expect(pasos.map(p => [p.action, p.quantity])).toEqual([
        ['RELEASE', 1],
        ['START', 3],
        ['READY', 4],
      ])
      expect(pasos[1].before).toEqual(pasos[0].after)
      expect(pasos[2].before).toEqual(pasos[1].after)
      expect(final(pasos)).toEqual({ HELD: 0, PENDING: 0, PREPARING: 0, READY: 5, DELIVERED: 1, CANCELLED: 1 })
      expect(before).toMatchObject({ HELD: 1, PENDING: 2 }) // no muta la entrada
    })
    it('se salta el botón que no tiene nada (sólo Listo si todo se prepara; nada si ya está listo)', () => {
      expect(
        pasosParaTerminar({ HELD: 0, PENDING: 0, PREPARING: 2, READY: 0, DELIVERED: 0, CANCELLED: 0 }, { keepHeld: false }),
      ).toHaveLength(1)
      expect(pasosParaTerminar({ HELD: 0, PENDING: 0, PREPARING: 0, READY: 2, DELIVERED: 0, CANCELLED: 0 }, { keepHeld: false })).toEqual(
        [],
      )
    })
    it('con keepHeld no libera (producto de varias estaciones: lo libera la caja)', () => {
      const pasos = pasosParaTerminar({ HELD: 1, PENDING: 1, PREPARING: 0, READY: 0, DELIVERED: 0, CANCELLED: 0 }, { keepHeld: true })
      expect(pasos.map(p => p.action)).toEqual(['START', 'READY'])
      expect(final(pasos)).toEqual({ HELD: 1, PENDING: 0, PREPARING: 0, READY: 1, DELIVERED: 0, CANCELLED: 0 })
    })
    it('quita la urgencia al terminar, y la conserva si queda algo retenido', () => {
      const urgency = { requestId: 'u-1', acknowledged: false }
      const urgente = { HELD: 0, PENDING: 1, PREPARING: 1, READY: 0, DELIVERED: 0, CANCELLED: 0, urgency }
      expect(final(pasosParaTerminar(urgente, { keepHeld: false })).urgency).toBeNull()
      expect(final(pasosParaTerminar({ ...urgente, HELD: 1 }, { keepHeld: true })).urgency).toEqual(urgency)
    })
  })

  // hz:nube0000:na45839e · Historial de cocina: la posición n es cuándo hubo n piezas sueltas, o n listas.
  describe('horasDelProducto (a qué hora se soltó y quedó lista cada pieza)', () => {
    const a = (hora: string) => new Date(`2026-12-22T${hora}:00Z`)
    /** Un producto con sus horas; `pasa` aplica la transición de verdad y guarda lo que `horasDelProducto` diga, como los escritores. */
    const producto = (cantidad: number, kind: 'IMMEDIATE' | 'STANDARD') => {
      let cuentas = initialPreparation(cantidad, kind)
      let horas = { releasedTimes: [] as Date[], readyTimes: [] as Date[] }
      const guarda = (ahora: PreparationCounts, hora: string) => {
        horas = { ...horas, ...horasDelProducto(horas, cuentas, ahora, a(hora)) }
        cuentas = ahora
        return horas
      }
      return {
        pasa: (action: PreparationAction, n: number, hora: string, from?: PreparationState) =>
          guarda(transitionPreparation(cuentas, action, n, from, 'Motivo', 'aviso-1'), hora),
        deshacer: (hora: string) => guarda(regresarListoAPreparando(cuentas), hora),
      }
    }

    it('cada pieza guarda la suya; cancelar no cambia nada y reabrir vuelve a poner la de quien se reabrió', () => {
      const p = producto(2, 'STANDARD')
      p.pasa('RELEASE', 1, '14:05')
      expect(p.pasa('RELEASE', 1, '14:19').releasedTimes).toEqual([a('14:05'), a('14:19')])
      expect(p.pasa('CANCEL', 1, '14:25')).toEqual({ releasedTimes: [a('14:05'), a('14:19')], readyTimes: [] })
      expect(p.pasa('REOPEN', 1, '14:30', 'CANCELLED').releasedTimes).toEqual([a('14:05'), a('14:30')])
    })

    it('«Preparar» no cambia ninguna; «Listo» pone la suya y «Deshacer» la quita', () => {
      const p = producto(2, 'STANDARD')
      const suelto = p.pasa('RELEASE', 2, '14:05')
      expect(suelto.releasedTimes).toEqual([a('14:05'), a('14:05')])
      expect(p.pasa('START', 2, '14:07')).toEqual(suelto)
      expect(p.pasa('READY', 1, '14:10').readyTimes).toEqual([a('14:10')])
      expect(p.deshacer('14:12')).toEqual(suelto)
    })

    it('«Deshacer» respeta la que ya se entregó', () => {
      const p = producto(2, 'IMMEDIATE')
      p.pasa('START', 2, '14:01')
      p.pasa('READY', 1, '14:05')
      p.pasa('DELIVER', 1, '14:06')
      expect(p.pasa('READY', 1, '14:20').readyTimes).toEqual([a('14:05'), a('14:20')])
      expect(p.deshacer('14:21').readyTimes).toEqual([a('14:05')])
    })

    it('«Urgente» suelta lo retenido: pone su hora', () => {
      expect(producto(1, 'STANDARD').pasa('URGENT', 1, '14:08').releasedTimes).toEqual([a('14:08')])
    })

    it('🔴 si falta la hora de una pieza anterior, la nueva no ocupa su lugar', () => {
      const [antes, ahora] = [1, 2].map(READY => ({ HELD: 0, PENDING: 0, PREPARING: 2 - READY, READY, DELIVERED: 0, CANCELLED: 0 }))
      const sinHoras = { releasedTimes: [], readyTimes: [] }
      expect(horasDelProducto(sinHoras, antes, ahora, a('14:20'))).toEqual(sinHoras)
    })

    it.each([
      [999, 999, 999],
      [1_000, 1_000, 0],
      [1_000_000, 1_000_000, 0],
      [1_000_000, 5, 0],
    ])('🔴 de un producto de %i piezas se marcan %i: %i horas (una cantidad imposible no llena la memoria)', (cantidad, n, horas) => {
      const p = producto(cantidad, 'STANDARD')
      p.pasa('RELEASE', n, '14:05')
      p.pasa('START', n, '14:07')
      const { releasedTimes, readyTimes } = p.pasa('READY', n, '14:10')
      expect([releasedTimes.length, readyTimes.length]).toEqual([horas, horas])
    })
  })
})
