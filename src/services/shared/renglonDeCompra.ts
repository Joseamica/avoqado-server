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
/** Una cantidad negativa bajaría la existencia al recibir sin dejar merma (Codex t0b-r2 #3). Ni el CFDI ni Square la aceptan. */
export const CANTIDAD_NEGATIVA = 'La cantidad no puede ser negativa'
/** Lo que Prisma no puede guardar como número («», « 2 », «1,5») daba 500 (Codex t0b-r3 #3): ahora 400 con su motivo. */
export const CANTIDAD_INVALIDA = 'La cantidad debe ser un número, como 2 o 1.5'
export const PRECIO_INVALIDO = 'El precio unitario debe ser un número, como 25 o 25.50'
/** La raíz de los demás caminos de compra (reorden, factura XML, presentaciones): toman la unidad del insumo, que ya no cambia. */
export const TEMPERATURA_NO_ES_UNIDAD_DE_INSUMO =
  'Una temperatura (°C o °F) no sirve como unidad de un insumo: elige otra, como kilos, litros o piezas'

export const esUnidadDeTemperatura = (unit: Unit | string | null | undefined): boolean =>
  !!unit && UNIT_METADATA[unit as Unit]?.type === UnitType.TEMPERATURE

/** El motivo por el que un renglón no se puede guardar, o null si se puede. */
export function motivoDeRenglonDeCompraInvalido(item: {
  unit?: Unit | string | null
  unitPrice?: number | string | Decimal | null
  quantity?: number | string | Decimal | null
  quantityOrdered?: number | string | Decimal | null
}): string | null {
  if (esUnidadDeTemperatura(item.unit)) return TEMPERATURA_NO_ES_CANTIDAD
  if (item.unitPrice != null) {
    const precio = comoDecimal(item.unitPrice)
    if (!precio) return PRECIO_INVALIDO
    if (precio.lt(0)) return PRECIO_NEGATIVO
  }
  const cantidad = item.quantity ?? item.quantityOrdered
  // El cero sigue entrando por móvil y chatbot, como antes (el panel ya lo rechaza en su esquema).
  if (cantidad != null) {
    const c = comoDecimal(cantidad)
    if (!c) return CANTIDAD_INVALIDA
    if (c.lt(0)) return CANTIDAD_NEGATIVA
  }
  return null
}

/** Lee el valor igual que Prisma al guardarlo; null si Prisma no podría (texto mal formado, NaN, infinito). */
function comoDecimal(x: number | string | Decimal): Decimal | null {
  try {
    const d = new Decimal(x)
    return d.isFinite() ? d : null
  } catch {
    return null
  }
}

/**
 * Lo único peligroso al RECIBIR: convertir entre °C y °F, que lleva desplazamiento (10 °C = 50 °F, 0 °C = 32 °F) y rompe
 * «cantidad × costo». En la misma unidad (o con presentación, que multiplica por un factor) no hay conversión: un renglón viejo
 * de un insumo o producto viejo en °C se recibe como siempre (Codex t0b-r2 #1 y #2; hay 0 en producción, medido el 6-dic).
 */
export const convierteEntreTemperaturas = (deUnidad: Unit | string, aUnidad: Unit | string): boolean =>
  deUnidad !== aUnidad && (esUnidadDeTemperatura(deUnidad) || esUnidadDeTemperatura(aUnidad))
