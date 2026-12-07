import { Unit, UnitType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { UNIT_METADATA } from '../../utils/unitConversion'

/**
 * D41 · T0b (hz:77bc0e80:D41): un renglón de compra no puede venir en una temperatura ni con precio negativo.
 *
 * °C y °F son «compatibles» entre sí y se convierten con desplazamiento: recibir 10 °C en un insumo en °F subía 50 °F, y
 * «No recibido» bajaba a 0 °C = 32 °F, dejando 32 unidades que nadie consumió. Un precio negativo hace que la recepción
 * valore la entrada en negativo. Lo usan todas las puertas por donde nace o se recibe un renglón, con los mismos textos.
 */
export const TEMPERATURA_NO_ES_CANTIDAD =
  'Una temperatura (°C o °F) no es una cantidad de compra: elige otra unidad, como kilos, litros o piezas'
export const PRECIO_NEGATIVO = 'El precio unitario no puede ser negativo'
/** La raíz de los demás caminos de compra (reorden, factura XML, presentaciones): toman la unidad del insumo, que ya no cambia. */
export const TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO =
  'Una temperatura (°C o °F) no sirve como unidad de un insumo: elige otra, como kilos, litros o piezas'

export const esUnidadDeTemperatura = (unit: Unit | string | null | undefined): boolean =>
  !!unit && UNIT_METADATA[unit as Unit]?.type === UnitType.TEMPERATURE

/** El motivo por el que un renglón no se puede guardar, o null si se puede. */
export function motivoDeRenglonDeCompraInvalido(item: {
  unit?: Unit | string | null
  unitPrice?: number | string | Decimal | null
}): string | null {
  if (esUnidadDeTemperatura(item.unit)) return TEMPERATURA_NO_ES_CANTIDAD
  if (item.unitPrice != null && new Decimal(item.unitPrice).lt(0)) return PRECIO_NEGATIVO
  return null
}
