/**
 * Shake al salir de clase (hz:a5bfc2b4:D1): la caja que sabe mostrar lo ya pagado que espera su hora lo dice con `x-online-orders-salida: 1`,
 * además de la cabecera de la fase 1. Qué se anota y cómo se lee la marca: `cajaSignal.service.test.ts`.
 */
import { pideLosPagados } from '@/services/online-ordering/alLlegar/pagadosSenal'
import { ONLINE_ORDERS_SALIDA_HEADER } from '@/services/online-ordering/constants'
import { pideLasSalidas } from '@/services/online-ordering/salida/senal'

const FASE_1 = 'x-online-orders-al-llegar'
const PAGADOS = 'x-online-orders-pagados-al-llegar'
const SALIDA = 'x-online-orders-salida'
/** Un request con sólo las cabeceras (lo único que se lee). */
const con = (...nombres: string[]) => ({ header: (n: string) => (nombres.includes(n.toLowerCase()) ? '1' : undefined) }) as any

describe('pideLasSalidas', () => {
  it('la cabecera se llama x-online-orders-salida', () => {
    expect(ONLINE_ORDERS_SALIDA_HEADER).toBe(SALIDA)
  })

  it('cuenta con la de la fase 1 y la suya, las dos en 1', () => {
    expect(pideLasSalidas(con(FASE_1, SALIDA))).toBe(true)
    expect(pideLasSalidas(con(SALIDA))).toBe(false)
    expect(pideLasSalidas(con(FASE_1))).toBe(false)
  })

  it('sólo el valor exacto «1» cuenta', () => {
    for (const v of ['0', 'true', '', ' 1']) {
      const req = { header: (n: string) => ({ [FASE_1]: '1', [SALIDA]: v })[n.toLowerCase()] } as any
      expect(pideLasSalidas(req)).toBe(false)
    }
  })

  it('🔴 no depende de «pagados», ni «pagados» de ella: cada cabecera dice sólo lo suyo', () => {
    expect([pideLasSalidas(con(FASE_1, SALIDA)), pideLosPagados(con(FASE_1, SALIDA))]).toEqual([true, false])
    expect([pideLasSalidas(con(FASE_1, PAGADOS)), pideLosPagados(con(FASE_1, PAGADOS))]).toEqual([false, true])
    expect([pideLasSalidas(con(FASE_1, PAGADOS, SALIDA)), pideLosPagados(con(FASE_1, PAGADOS, SALIDA))]).toEqual([true, true])
  })
})
