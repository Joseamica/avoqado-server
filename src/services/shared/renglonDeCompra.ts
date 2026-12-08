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

/**
 * El motivo por el que el precio o la cantidad de un renglón no se pueden guardar, o null si se pueden. Se aplica a los valores
 * TAL COMO LLEGAN, antes de convertirlos (Codex t0b-r4 #2: el controlador del móvil volvía «» un 0 antes de revisarlo).
 */
export function motivoDeRenglonDeCompraInvalido(item: {
  unitPrice?: number | string | Decimal | null
  quantity?: number | string | Decimal | null
  quantityOrdered?: number | string | Decimal | null
}): string | null {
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

/**
 * Un texto es número sólo con el formato documentado, como el de Square y el XSD del CFDI del SAT: dígitos con un punto
 * decimal opcional y signo opcional. Sin espacios (quien recibe el texto lo recorta antes), exponentes, guion bajo, coma ni
 * hexadecimal: «1_000», «0x10», «1e3» o «-1e-400» los leían distinto Prisma y JavaScript (Codex t0b-r4 #3, r6 #2).
 */
const DECIMAL_SIMPLE = /^[+-]?(\d+\.?\d*|\.\d+)$/

/** Lee el valor como lo guarda Prisma; null si no se puede guardar (NaN, infinito, texto fuera del formato). */
function comoDecimal(x: number | string | Decimal): Decimal | null {
  if (typeof x === 'string' && !DECIMAL_SIMPLE.test(x)) return null
  try {
    const d = new Decimal(x)
    return d.isFinite() ? d : null
  } catch {
    return null
  }
}

/**
 * Un renglón en grados sólo si su insumo o producto está en esos MISMOS grados: así nunca hay conversión entre °C y °F y un
 * renglón viejo se edita como antes (Codex t0b-r4 #4). Uno nuevo no nace en grados porque el insumo ya no puede (alta del insumo).
 */
export const motivoDeUnidadDelRenglon = (
  unidadDelRenglon: Unit | string | null | undefined,
  unidadDelArticulo: Unit | string | null | undefined,
): string | null => (esUnidadDeTemperatura(unidadDelRenglon) && unidadDelRenglon !== unidadDelArticulo ? TEMPERATURA_NO_ES_CANTIDAD : null)

/**
 * hz:7b93121d:D2: la unidad con que se GUARDA un renglón SIN presentación (con presentación se guarda la base del insumo).
 *
 * Recibir exige que la unidad del renglón sea del mismo tipo que la del insumo (kilos con gramos, no kilos con litros) o IGUAL a
 * la del producto. Una que no cumple dejaba la orden imposible de recibir: el asistente del panel mandaba siempre KILOGRAM, y el
 * POS sin unidad guardaba PIECE. En el panel la cantidad se teclea junto a la unidad del artículo, así que eso quiso decir quien
 * compra: se guarda la del artículo. Una compatible pero distinta (gramos de un insumo en kilos) se respeta. Las temperaturas las
 * rechaza antes `motivoDeUnidadDelRenglon`.
 *
 * `unidadesYaGuardadas` (sólo al EDITAR): las unidades con que este artículo ya estaba en la orden (un borrador viejo puede
 * traerlo en dos renglones). Si el renglón conserva cualquiera, no se toca: no se distingue un renglón viejo mal guardado de un
 * artículo que cambió de unidad DESPUÉS de la orden (un producto que pasó de pieza a «por peso»), y normalizar ese volvería
 * «2 piezas» en «2 kg» sin avisar. Recibir lo sigue frenando con su aviso.
 *
 * Esto es para una unidad «de relleno» (el panel viejo mandaba KILOGRAM; ANDROID no manda unidad). Si la unidad la DIJO una
 * persona (el asistente), no se corrige: quien llama rechaza con `unidadNoSirve` cuando esto la cambiaría.
 */
export function unidadDelRenglonAGuardar(
  unidadDelRenglon: Unit | string | null | undefined,
  unidadDelArticulo: Unit | null | undefined,
  esProducto: boolean,
  unidadesYaGuardadas?: ReadonlySet<Unit | string>,
): Unit {
  // Nunca HACIA grados: «2 piezas» se volverían 2 °C en el inventario. Queda como llegó y recibir lo frena (Codex D2 r2 #2).
  if (!unidadDelArticulo || unidadDelRenglon === unidadDelArticulo || esUnidadDeTemperatura(unidadDelArticulo)) {
    return unidadDelRenglon as Unit
  }
  if (unidadDelRenglon && unidadesYaGuardadas?.has(unidadDelRenglon)) return unidadDelRenglon as Unit
  const tipo = UNIT_METADATA[unidadDelRenglon as Unit]?.type
  const seRecibe = !esProducto && tipo !== undefined && tipo === UNIT_METADATA[unidadDelArticulo]?.type
  return seRecibe ? (unidadDelRenglon as Unit) : unidadDelArticulo
}

/** Qué hacer si la unidad del renglón no se podría recibir: la de relleno se cambia por la del artículo; la que dijo una persona se rechaza. */
export type SiLaUnidadNoCuadra = 'usarLaDelArticulo' | 'rechazar'

export const unidadNoSirve = (unidad: string, articulo: string | null | undefined, unidadDelArticulo: string): string =>
  `La unidad ${unidad} no sirve para ${articulo ?? 'este artículo'}: se lleva en ${unidadDelArticulo}`

/**
 * Lo único peligroso al RECIBIR: convertir entre °C y °F, que lleva desplazamiento (10 °C = 50 °F, 0 °C = 32 °F) y rompe
 * «cantidad × costo». En la misma unidad (o con presentación, que multiplica por un factor) no hay conversión: un renglón viejo
 * de un insumo o producto viejo en °C se recibe como siempre (Codex t0b-r2 #1 y #2; hay 0 en producción, medido el 6-dic).
 */
export const convierteEntreTemperaturas = (deUnidad: Unit | string, aUnidad: Unit | string): boolean =>
  deUnidad !== aUnidad && (esUnidadDeTemperatura(deUnidad) || esUnidadDeTemperatura(aUnidad))
