// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
/**
 * «Juntar cuentas»: qué cuentas ya separadas se pueden juntar (`compatibilidadDeLaUnion`). Puro: sólo las columnas que esa función lee.
 */
import { compatibilidadDeLaUnion } from '@/services/mobile/separarCuenta/unirPartes'

type Cuenta = Parameters<typeof compatibilidadDeLaUnion>[0]
const cuenta = (descuentos: object[], cargos: object[] = []) => ({ descuentos, cargos }) as unknown as Cuenta

/** La parte que una cuenta tiene de un descuento de cuenta ya separado: los centavos de sus productos. */
const parte = (aplicacionId: string, type: 'PERCENTAGE' | 'FIXED_AMOUNT', couponCodeId: string | null = null) => ({
  aplicacionId,
  type,
  couponCodeId,
  value: 10,
  appliedToItemIds: [],
  reparto: {
    v: 1,
    alcance: 'DIRIGIDO',
    conPromociones: null,
    espejo: false,
    renglones: { pozole: 900 },
    guardaLoQueCabe: true,
    guardadoPorRenglon: { pozole: 900 },
  },
})
/** Un descuento que nunca se separó: de toda la cuenta, o de un solo producto. */
const sinSeparar = (type: 'PERCENTAGE' | 'FIXED_AMOUNT', alcance: 'CUENTA' | 'DIRIGIDO') => ({
  aplicacionId: null,
  type,
  couponCodeId: null,
  value: 10,
  appliedToItemIds: [],
  reparto: { v: 1, alcance, conPromociones: alcance === 'CUENTA' ? false : null, espejo: false, renglones: { postre: 500 } },
})
/** Una parte del servicio automático de la regla `serviceChargeId`. */
const servicio = (aplicacionId: string, serviceChargeId = 'regla-10') => ({ aplicacionId, serviceChargeId, isAutomatic: true })

const [cupon10, servicio10] = [parte('cupon-10', 'PERCENTAGE', 'MESA10'), servicio('servicio-10')]
const fijo20 = parte('fijo-20', 'FIXED_AMOUNT')

describe('compatibilidadDeLaUnion', () => {
  it.each<[string, Cuenta, Cuenta]>([
    ['la pareja de siempre (10 % y servicio)', cuenta([cupon10], [servicio10]), cuenta([cupon10], [servicio10])],
    [
      'la pareja, con un fijo que se quedó completo en la original',
      cuenta([cupon10], [servicio10]),
      cuenta([cupon10, fijo20], [servicio10]),
    ],
    ['lo mismo, sin % (sólo servicio y fijo)', cuenta([], [servicio10]), cuenta([fijo20], [servicio10])],
    ['con una tercera cuenta sin nada', cuenta([cupon10], [servicio10]), cuenta([])],
    [
      'con una tercera que trae un descuento de un solo producto',
      cuenta([cupon10], [servicio10]),
      cuenta([sinSeparar('FIXED_AMOUNT', 'DIRIGIDO')]),
    ],
  ])('se juntan: %s', (_caso, origen, destino) => {
    expect(compatibilidadDeLaUnion(origen, destino)).toBe(true)
  })

  it.each<[string, Cuenta, Cuenta]>([
    [
      'dos cupones fijos de mesas distintas',
      cuenta([parte('a', 'FIXED_AMOUNT', 'MENOS20')]),
      cuenta([parte('b', 'FIXED_AMOUNT', 'MENOS30')]),
    ],
    ['dos fijos sin cupón de mesas distintas', cuenta([fijo20]), cuenta([parte('b', 'FIXED_AMOUNT')])],
    ['un cupón fijo contra un cupón de % de otra mesa', cuenta([parte('a', 'FIXED_AMOUNT', 'MENOS20')]), cuenta([cupon10])],
    ['una trae un % de cuenta sin separar', cuenta([cupon10]), cuenta([sinSeparar('PERCENTAGE', 'CUENTA')])],
    ['las dos traen el servicio de la misma regla, de mesas distintas', cuenta([], [servicio10]), cuenta([], [servicio('otra-mesa')])],
  ])('no se juntan, en ningún sentido: %s', (_caso, a, b) => {
    expect([compatibilidadDeLaUnion(a, b), compatibilidadDeLaUnion(b, a)]).toEqual([false, false])
  })
})
