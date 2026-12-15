import { Prisma, type Unit, UnitType } from '@prisma/client'
import { BadRequestError } from '../../errors/AppError'
import { getUnitType } from '../../utils/unitConversion'

/**
 * «Pesar en báscula» al recibir una compra (CEDIS fase 1, hz:8c61d087:D1). Por cada captura, el panel manda lo que marcó la báscula
 * (`bruto`, la suma de sus pesadas) y lo que pesa el cartón de todos los empaques (`empaqueVacio`, ya multiplicado por `empaques`), en
 * la unidad del renglón. Entra el neto (bruto − cartón).
 *
 * Con `nota` (lo que cobra el proveedor en su nota, misma unidad) entra lo MENOR entre la nota y el neto: lo que se paga. Si la báscula
 * da más, lo de más no se paga y no entra; si da menos, se descuenta de la nota (el cliente, 14-dic: «se paga lo que dice la nota» y
 * «se ingresa lo que pesó la báscula y se le descuenta de la nota»).
 *
 * Un renglón puede llevar varias capturas en el mismo envío (dos entregas antes de «Guardar»): cada una con su nota, y lo que se recibe
 * es la SUMA de lo que entra de cada una (Codex r1 #2: lo menor de cada captura no es lo menor de la suma).
 */
export interface Pesada {
  empaques: number
  bruto: number
  empaqueVacio: number
  nota?: number | null
}

/** A lo más tantas capturas por renglón en un envío: el panel junta las de una sola sesión. */
const MAXIMO_DE_CAPTURAS = 50

const tresDecimales = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && new Prisma.Decimal(n).decimalPlaces() <= 3

function leerCaptura(pesada: unknown) {
  const p = pesada as Partial<Pesada> | null
  if (
    !p ||
    typeof p !== 'object' ||
    !Number.isInteger(p.empaques) ||
    p.empaques! < 0 ||
    p.empaques! > 100_000 ||
    !tresDecimales(p.bruto) ||
    !tresDecimales(p.empaqueVacio) ||
    p.empaqueVacio! < 0 ||
    (p.nota != null && (!tresDecimales(p.nota) || p.nota <= 0))
  ) {
    throw new BadRequestError('La pesada no es válida: báscula, empaque vacío y nota en números con hasta 3 decimales (la nota, más de 0).')
  }
  const bruto = new Prisma.Decimal(p.bruto!)
  const empaqueVacio = new Prisma.Decimal(p.empaqueVacio!)
  const neto = bruto.minus(empaqueVacio)
  if (!neto.isPositive() || neto.isZero()) {
    throw new BadRequestError('El empaque vacío pesa lo mismo o más que lo que marcó la báscula. Revisa los números.')
  }
  const nota = p.nota != null ? new Prisma.Decimal(p.nota) : null
  const entra = nota ? Prisma.Decimal.min(neto, nota) : neto
  return {
    empaques: p.empaques!,
    bruto: bruto.toString(),
    empaqueVacio: empaqueVacio.toString(),
    neto: neto.toString(),
    nota: nota?.toString() ?? null,
    entra,
  }
}

/**
 * Revisa las pesadas de un renglón contra lo que se recibe y devuelve lo que se guarda en la bitácora. Lanza 400 en llano si no cuadra.
 * Sólo un renglón de insumo por peso. Dos formas:
 * - **en kilos (o gramos):** lo que se recibe es Σ entra, en la unidad del renglón;
 * - **en cajas** (presentación de un insumo por peso, v4.1 «las cajas cuentan, los kilos pagan»): lo que se recibe son CAJAS = Σ
 *   empaques, y el peso real (`peso`, Σ entra, en la unidad del insumo, que es la del renglón) es con lo que nace el lote. El factor
 *   de la caja es sólo el estimado de la orden.
 */
export function revisarPesadas(
  renglon: {
    id: string
    unit: Unit
    presentationFactor: Prisma.Decimal | null
    quantityOrdered: Prisma.Decimal
    rawMaterialId: string | null
    presentationName?: string | null
  },
  recibido: number,
  pesadas: unknown,
) {
  if (!Array.isArray(pesadas) || pesadas.length === 0 || pesadas.length > MAXIMO_DE_CAPTURAS) {
    throw new BadRequestError('La pesada no es válida: báscula, empaque vacío y nota en números con hasta 3 decimales (la nota, más de 0).')
  }
  const capturas = pesadas.map(leerCaptura)
  if (!renglon.rawMaterialId || getUnitType(renglon.unit) !== UnitType.WEIGHT) {
    throw new BadRequestError('Sólo se pesa en báscula un renglón de un insumo por peso (en kilos, en gramos o en cajas).')
  }
  const entra = capturas.reduce((suma, c) => suma.plus(c.entra), new Prisma.Decimal(0))
  if (renglon.presentationFactor) {
    // En cajas: cada captura trae sus cajas y lo que se recibe es la suma de cajas; el peso va aparte.
    if (capturas.some(c => c.empaques < 1)) {
      throw new BadRequestError('Cada pesada de un renglón en cajas lleva al menos una caja.')
    }
    // Lo que se paga es la nota (el cliente, 14-dic): en cajas cada pesada la trae, para no meter más kilos de los que se pagan
    // (Codex r6 #1). En kilos sigue opcional, como antes.
    if (capturas.some(c => c.nota === null)) {
      throw new BadRequestError('En un renglón en cajas, cada pesada lleva lo que dice la nota del proveedor.')
    }
    const cajas = capturas.reduce((suma, c) => suma + c.empaques, 0)
    if (!new Prisma.Decimal(cajas).equals(new Prisma.Decimal(recibido))) {
      throw new BadRequestError('Las cajas que se pesaron no son las que se reciben. Vuelve a pesar.')
    }
    return {
      itemId: renglon.id,
      unidad: renglon.unit,
      presentacion: renglon.presentationName ?? null,
      pedido: renglon.quantityOrdered.toString(),
      cajas,
      peso: entra,
      entra: entra.toString(),
      capturas: capturas.map(c => ({ ...c, entra: c.entra.toString() })),
    }
  }
  if (!entra.equals(new Prisma.Decimal(recibido))) {
    throw new BadRequestError(
      capturas.some(c => c.nota !== null)
        ? 'Lo que se recibe no es lo menor entre la nota y lo que marcó la báscula menos el empaque vacío. Vuelve a pesar.'
        : 'Lo que se recibe no es lo que marcó la báscula menos el empaque vacío. Vuelve a pesar.',
    )
  }
  return {
    itemId: renglon.id,
    unidad: renglon.unit,
    pedido: renglon.quantityOrdered.toString(),
    entra: entra.toString(),
    capturas: capturas.map(c => ({ ...c, entra: c.entra.toString() })),
  }
}
