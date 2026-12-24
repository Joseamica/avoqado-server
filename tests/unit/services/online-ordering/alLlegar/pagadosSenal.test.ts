// tests/unit/services/online-ordering/alLlegar/pagadosSenal.test.ts
/**
 * Tarjeta con la caja apagada (hz:be9ff982:D1, Task 3): la caja que sabe mostrar los pedidos PAGADOS que esperan «Ya llegó» lo dice con
 * `x-online-orders-pagados-al-llegar: 1`, además de la cabecera de la fase 1. Qué se anota y cómo se lee la marca: `cajaSignal.service.test.ts`.
 */
import { ONLINE_ORDERS_AL_LLEGAR_HEADER, ONLINE_ORDERS_PAGADOS_AL_LLEGAR_HEADER } from '@/services/online-ordering/constants'
import { pideLosPagados } from '@/services/online-ordering/alLlegar/pagadosSenal'

/** Un request con sólo las cabeceras (lo único que lee `pideLosPagados`). */
const conCabeceras = (h: Record<string, string>) => ({ header: (n: string) => h[n.toLowerCase()] }) as any

describe('pideLosPagados', () => {
  it('la cabecera nueva es x-online-orders-pagados-al-llegar y la de la fase 1 no cambia', () => {
    expect(ONLINE_ORDERS_PAGADOS_AL_LLEGAR_HEADER).toBe('x-online-orders-pagados-al-llegar')
    expect(ONLINE_ORDERS_AL_LLEGAR_HEADER).toBe('x-online-orders-al-llegar')
  })

  it('cuenta con las dos cabeceras en 1', () => {
    expect(pideLosPagados(conCabeceras({ 'x-online-orders-al-llegar': '1', 'x-online-orders-pagados-al-llegar': '1' }))).toBe(true)
  })

  it('la cabecera sola sin la de la fase 1 no cuenta', () => {
    expect(pideLosPagados(conCabeceras({ 'x-online-orders-pagados-al-llegar': '1' }))).toBe(false)
  })

  it('la de la fase 1 sola no cuenta (la caja de la fase 1 no sabe mostrar los pagados)', () => {
    expect(pideLosPagados(conCabeceras({ 'x-online-orders-al-llegar': '1' }))).toBe(false)
  })

  it('sólo el valor exacto «1» cuenta', () => {
    for (const v of ['0', 'true', '', ' 1']) {
      expect(pideLosPagados(conCabeceras({ 'x-online-orders-al-llegar': '1', 'x-online-orders-pagados-al-llegar': v }))).toBe(false)
    }
  })
})
