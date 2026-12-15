/** hz:433063d4:D18 (diseño §3.3): qué devoluciones le quitan a la clienta los puntos y los sellos. Lo que se escribe, en la integración. */
import { articulosDeLaDevolucion, devolucionQuitaLealtad } from '@/services/shared/devolucionQuitaLealtad'

const de = (...ids: string[]) => ids.map(orderItemId => ({ orderItemId }))
const PK = new Set(['pk'])

describe('devolucionQuitaLealtad', () => {
  it.each<[string, Array<{ orderItemId: string }> | null | undefined, Set<string>, boolean]>([
    ['por importe, cuenta con paquete', null, PK, false],
    ['por importe (sin la llave), cuenta con paquete', undefined, PK, false],
    ['por importe (lista vacía), cuenta con paquete', [], PK, false],
    ['sólo el paquete (la puerta)', de('pk'), PK, false],
    ['sólo paquetes, dos', de('pk', 'pk2'), new Set(['pk', 'pk2']), false],
    ['el shake', de('shake'), PK, true],
    ['el shake y el paquete', de('pk', 'shake'), PK, true],
    ['sin paquete, por importe: como hoy', null, new Set(), true],
    ['sin paquete, lista vacía: como hoy', [], new Set(), true],
    ['sin paquete, por renglones: como hoy', de('shake'), new Set(), true],
  ])('%s', (_caso, refundedItems, renglonesDePaquete, esperado) => {
    expect(devolucionQuitaLealtad({ refundedItems, renglonesDePaquete })).toBe(esperado)
  })
})

describe('articulosDeLaDevolucion (lo que dice la fila guardada)', () => {
  it.each([
    ['sin datos', null, null],
    ['por importe', { originalPaymentId: 'p1' }, null],
    ['por renglones', { refundedItems: [{ orderItemId: 'shake', quantity: 1, amountCents: 10000 }] }, ['shake']],
    ['un elemento ilegible no cuenta ni truena', { refundedItems: [null, 7, {}, { orderItemId: 'pk' }] }, ['pk']],
  ])('%s', (_caso, processorData, esperado) => {
    expect(articulosDeLaDevolucion(processorData as never)?.map(i => i.orderItemId) ?? null).toEqual(esperado)
  })
})
