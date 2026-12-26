/** hz:86fd7984:D1: el recibo digital de una venta pagada con tarjeta de regalo decía «OTHER». */
import { conNombreDelCobro, mesesEnElRecibo, nombreDelPago, nombreEnElRecibo } from '@/services/shared/nombreDelPago'

describe('nombreEnElRecibo', () => {
  it('🔴 un cobro OTHER lleva el nombre con que se cobró', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })).toEqual({ tenderLabel: 'Tarjeta de regalo' })
  })

  it('la tarjeta de otra terminal, sin catálogo, lleva el texto de su botón', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', externalSource: 'Tarjeta (terminal externa)' })).toEqual({
      tenderLabel: 'Tarjeta (otra terminal)',
    })
  })

  // hz:9509ef76:D4: la entrada de pedidos guarda el cobro de la app sin nombre, sólo con el código en `externalSource`.
  it.each([
    ['RAPPI', 'Rappi'],
    ['UBER_EATS', 'Uber Eats'],
    ['DIDI_FOOD', 'DiDi Food'],
  ])('🔴 lo pagado dentro de una app dice su nombre, no «Otro método» ni el código (%s)', (externalSource, nombre) => {
    expect(nombreEnElRecibo({ method: 'OTHER', tenderLabel: null, externalSource })).toEqual({ tenderLabel: nombre })
    expect(nombreDelPago({ method: 'OTHER', externalSource })).toBe(nombre)
  })

  it('lo de una app que sí entró al cajón sigue siendo «Efectivo»', () => {
    expect(nombreEnElRecibo({ method: 'CASH', externalSource: 'RAPPI' })).toEqual({})
    expect(nombreDelPago({ method: 'CASH', externalSource: 'RAPPI' })).toBeNull()
  })

  it('🔴 un texto interno en `externalSource` no le llega al cliente', () => {
    expect(nombreEnElRecibo({ method: 'OTHER', externalSource: 'Conciliación turno noche' })).toEqual({})
    expect(nombreEnElRecibo({ method: 'OTHER', tenderLabel: '  ' })).toEqual({})
    for (const externalSource of ['DASHBOARD_MANUAL', 'DELIVERY_PLATFORM', 'constructor', ''])
      expect(nombreEnElRecibo({ method: 'OTHER', externalSource })).toEqual({})
  })

  it('los demás métodos ya tienen su nombre: la máquina de efectivo sigue diciendo «Efectivo»', () => {
    expect(nombreEnElRecibo({ method: 'CASH', tenderLabel: 'Efectivo · máquina' })).toEqual({})
    expect(nombreEnElRecibo({ method: 'CREDIT_CARD', tenderLabel: null })).toEqual({})
  })

  it('el detalle de la venta en el POS no cambia: ahí el nombre sale con cualquier método', () => {
    expect(nombreDelPago({ method: 'CASH', tenderLabel: 'Efectivo · máquina' })).toBe('Efectivo · máquina')
    expect(nombreDelPago({ method: 'CASH' })).toBeNull()
  })
})

// hz:801a9cf9:D6: el reembolso de un pedido de app decía «Otro»: su fila no guarda de dónde vino el cobro. La consulta contra Postgres vive
// en `tests/integration/dashboard/nombreDelReembolso.integration.test.ts`.
describe('conNombreDelCobro', () => {
  const reembolso = { id: 'r1', type: 'REFUND', method: 'OTHER', tenderLabel: null, externalSource: null }
  const base = (fila: Record<string, unknown> | null) => ({ $queryRaw: jest.fn().mockResolvedValue(fila ? [{ id: 'r1', ...fila }] : []) })
  const nombrar = async (db: ReturnType<typeof base>, pago: Record<string, unknown> = {}) =>
    nombreDelPago((await conNombreDelCobro(db as never, 'venue_1', [{ ...reembolso, ...pago }]))[0])

  it.each([
    ['Uber Eats', { externalSource: 'UBER_EATS' }],
    ['Rappi', { externalSource: 'RAPPI' }],
    ['DiDi Food', { externalSource: 'DIDI_FOOD' }],
    ['Tarjeta (otra terminal)', { externalSource: 'Tarjeta (terminal externa)' }],
  ])('🔴 el reembolso se llama como su cobro: %s', async (nombre, cobro) => {
    expect(await nombrar(base({ tenderLabel: null, formaDePago: null, ...cobro }))).toBe(nombre)
  })

  it('🔴 sin su cobro (el contracargo de la app) dice el nombre de su forma de pago', async () => {
    expect(await nombrar(base({ tenderLabel: null, externalSource: null, formaDePago: 'Uber Eats' }))).toBe('Uber Eats')
  })

  it('un texto interno del cobro sigue sin salir, y sin nada que decir queda como estaba', async () => {
    expect(await nombrar(base({ tenderLabel: null, externalSource: 'Conciliación turno noche', formaDePago: null }))).toBeNull()
    expect(await nombrar(base(null))).toBeNull()
  })

  it('🔴 una cartera digital no estrena nombre en el POS: hereda de dónde vino, y sigue sin nombre como su cobro (Codex r2 #1)', async () => {
    const db = base({ tenderLabel: null, externalSource: 'RAPPI', formaDePago: null })
    const [r] = await conNombreDelCobro(db as never, 'venue_1', [{ ...reembolso, method: 'DIGITAL_WALLET' }])
    expect(r).toMatchObject({ tenderLabel: null, externalSource: 'RAPPI' })
    expect(nombreDelPago(r)).toBeNull()
  })

  it.each([
    ['un cobro', { type: 'REGULAR' }],
    ['lo devuelto en efectivo', { method: 'CASH' }],
    ['lo devuelto a saldo a favor', { tenderLabel: 'Saldo a favor' }],
  ])('no pregunta ni cambia nada en %s', async (_caso, pago) => {
    const db = base({ tenderLabel: null, externalSource: 'UBER_EATS', formaDePago: null })
    const pagos = [{ ...reembolso, ...pago }]
    expect(await conNombreDelCobro(db as never, 'venue_1', pagos)).toBe(pagos)
    expect(db.$queryRaw).not.toHaveBeenCalled()
  })
})

// hz:4583764e:D3: a cuántos meses sin intereses se cobró la tarjeta (`processorData.installments`).
describe('mesesEnElRecibo', () => {
  it('🔴 un plazo de verdad sale con su número', () => {
    expect(mesesEnElRecibo({ installments: 3, cardBrand: 'VISA' })).toEqual({ installments: 3 })
  })

  it.each([
    ['de contado o de una terminal vieja', { cardBrand: 'VISA' }],
    ['null', { installments: null }],
    ['texto', { installments: '3' }],
    ['cero', { installments: 0 }],
    ['un solo pago', { installments: 1 }],
    ['negativo', { installments: -3 }],
    ['con decimales', { installments: 2.5 }],
    ['una lista', [3]],
    ['sin datos del procesador', null],
    ['sin datos del procesador (undefined)', undefined],
    ['texto suelto', 'installments'],
  ])('%s: no dice nada, ni «de contado»', (_caso, processorData) => {
    expect(mesesEnElRecibo(processorData)).toEqual({})
  })
})
