/**
 * El costo de lo que salió sin existencia se corrige al reponerlo (hz:77bc0e80:D41, v6; founder, 5-dic: como NetSuite y Odoo, en la
 * fecha de la entrada).
 *
 * Una venta por receta resta aunque no haya lotes (D14) y ese faltante se costea al costo de hoy, provisional. El insumo guarda cuánto
 * valía lo que debe (`negativeStockQuantity`, `negativeStockValue`); cuando una entrada paga esa deuda a otro precio, la diferencia se
 * suma al costo de ventas ese día con un movimiento de cantidad 0, como el de `corregirLoQueHayEnTx` y como la capa de Odoo.
 *
 * Lo que garantiza: costo de ventas + lotes − lo que se debe = lo que valieron las entradas, al centavo. Lo que entra sin precio vale lo
 * que ya se había anotado de lo que cubre: no corrige y tampoco se pierde (`valerLoAnotadoEnTx`).
 *
 * 🔴 Sólo corrige lo que ENTRA. «Deshacer producción» no mueve el costo de ventas (dirección Z, 26-dic): sin guardar qué venta pagó cada
 * entrada no se puede saber cuánto había que quitarle, y siete rondas de querer adivinarlo dejaban costo sin venta por otro lado. Lo que
 * nadie cubre se vuelve a deber con lo que ya estaba anotado; lo que cubre otro lote sale con eso, y la diferencia queda como ajuste suyo.
 *
 * Las dos columnas nacen nulas: lo que ya se debía al publicar es deuda HEREDADA, se paga primero y no se corrige (founder, 7-dic). Por
 * eso no hay interruptor. 🔴 Si se regresa el SERVIDOR a una versión anterior a ésta, antes de volver a publicarla hay que dejar las dos
 * columnas en nulo: la otra versión mueve la deuda sin tocarlas, y una deuda nueva se compararía con el valor de una vieja.
 */
import { Prisma, RawMaterialMovementType, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { formatMoney } from '../shared/receiptLayout/format'
import { proporcion } from './importeDelLote'

/** Lo que se debe de un insumo (`max(−saldo, 0)`) nacido con esta regla, y su costo provisional en centavos. */
type Deuda = { cantidad: Decimal; valor: Decimal }
type Guardada = { negativeStockQuantity: Decimal | null; negativeStockValue: Decimal | null }

const CERO = new Decimal(0)
const loQueSeDebe = (saldo: Decimal) => Decimal.max(saldo.neg(), 0)

/** La deuda con valor que de verdad sigue viva con ese saldo; el resto es heredada (de antes de esta regla, o de otra versión). */
export function deudaViva(saldo: Decimal, guardada: Guardada): Deuda & { heredada: Decimal } {
  const debe = loQueSeDebe(saldo)
  const antes = guardada.negativeStockQuantity ?? CERO
  const cantidad = Decimal.min(antes, debe)
  const valor = cantidad.isZero() ? CERO : proporcion(guardada.negativeStockValue ?? CERO, antes, cantidad)
  return { cantidad, valor, heredada: debe.sub(cantidad) }
}

/**
 * Una salida sin lote: suma sólo lo que de verdad se vuelve deuda (un saldo positivo que ningún lote respaldaba no se debe), con su
 * parte del costo. `costo` es positivo; sin costo conocido vale $0, que es lo que suma al costo de ventas.
 */
export function sumarFaltante(a: { saldoAntes: Decimal; faltante: Decimal; costo: Decimal | null; guardada: Guardada }): Deuda {
  const viva = deudaViva(a.saldoAntes, a.guardada)
  const nueva = loQueSeDebe(a.saldoAntes.sub(a.faltante)).sub(loQueSeDebe(a.saldoAntes))
  if (nueva.isZero()) return { cantidad: viva.cantidad, valor: viva.valor }
  return { cantidad: viva.cantidad.add(nueva), valor: viva.valor.add(proporcion(a.costo ?? CERO, a.faltante, nueva)) }
}

/**
 * Una entrada que paga `pagado` de la deuda con mercancía que vale `valorPagado`: lo que queda debiendo, y lo que costó de verdad contra
 * lo que se había anotado. La diferencia es la corrección. Una entrada a $0 no trae precio: paga y no corrige (founder, 5-dic: $0 es
 * costo no capturado, igual que en el promedio), salvo que se sepa que de verdad vale eso (`traePrecio`). Lo dice `importe`, el de la
 * entrada COMPLETA: la parte que paga puede redondear a $0.00 y aun así traer precio (Codex código r1 #1).
 */
export function pagarConValor(a: {
  saldoAntes: Decimal
  pagado: Decimal
  importe: Decimal
  valorPagado: Decimal
  traePrecio: boolean
  guardada: Guardada
}): { deuda: Deuda; real: Decimal; provisional: Decimal; sinPrecio: boolean } {
  const { cantidad, valor, heredada } = deudaViva(a.saldoAntes, a.guardada)
  const conValor = Decimal.min(a.pagado.sub(Decimal.min(a.pagado, heredada)), cantidad)
  const sinPrecio = entraSinPrecio(a.importe, a.traePrecio)
  if (conValor.isZero()) return { deuda: { cantidad, valor }, real: CERO, provisional: CERO, sinPrecio }
  // A 3 decimales, como se guarda: lo que no llega a una milésima ya no se debe y se lleva todo el valor.
  const queda = cantidad.sub(conValor).toDecimalPlaces(3)
  const provisional = queda.isZero() ? valor : proporcion(valor, cantidad, conValor)
  const real = sinPrecio ? provisional : proporcion(a.valorPagado, a.pagado, conValor)
  return { deuda: { cantidad: queda, valor: valor.sub(provisional) }, real, provisional, sinPrecio }
}

/** `RawMaterialMovement.costImpact` es numeric(10,4): lo que pasa de ahí va en varios renglones, para que nada se quede sin anotar. */
const MAXIMO_POR_RENGLON = new Decimal('999999.99')
function* enRenglones(importe: Decimal) {
  for (let falta = importe.abs(); falta.greaterThan(0); falta = falta.sub(MAXIMO_POR_RENGLON)) {
    const parte = Decimal.min(falta, MAXIMO_POR_RENGLON)
    yield importe.isNegative() ? parte.neg() : parte
  }
}
const enPesos = (importe: Decimal) => formatMoney(importe.mul(100).toNumber())

/** Las dos columnas, por su nombre: el `omit` global las esconde. Quien llama ya tiene el insumo tomado (o va en SERIALIZABLE). */
const leer = (tx: Prisma.TransactionClient, id: string): Promise<Guardada> =>
  tx.rawMaterial.findUniqueOrThrow({ where: { id }, select: { negativeStockQuantity: true, negativeStockValue: true } })
const guardar = (tx: Prisma.TransactionClient, id: string, deuda: Deuda) =>
  tx.rawMaterial.update({
    where: { id },
    data: { negativeStockQuantity: deuda.cantidad, negativeStockValue: deuda.valor },
    select: { id: true },
  })

/** Al restar sin lote: lo que se debe crece con su costo provisional. Sólo con los lotes con importe prendidos. */
export async function sumarFaltanteEnTx(
  tx: Prisma.TransactionClient,
  a: { rawMaterialId: string; saldoAntes: Decimal; faltante: Decimal; costo: Decimal | null },
): Promise<void> {
  await guardar(tx, a.rawMaterialId, sumarFaltante({ ...a, guardada: await leer(tx, a.rawMaterialId) }))
}

/**
 * Al entrar algo que paga deuda (`pagarDeudaAlEntrar`): la baja y, si costó distinto, escribe la corrección en el costo de ventas de hoy.
 * Va en la transacción de la entrada: si se repite, se repite entera. Sólo con los lotes con importe prendidos.
 */
export async function corregirAlPagarDeudaEnTx(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    rawMaterialId: string
    unit: Unit
    /** El saldo ANTES de la entrada, el mismo con que se calculó `pagado`. */
    saldoAntes: Decimal
    pagado: Decimal
    /** Lo que vale la entrada completa, y la parte que pagó la deuda. */
    importe: Decimal
    valorPagado: Decimal
    /** Aunque valga $0, es lo que vale: regresa de una venta que salió en $0, o es un lote con precio que el redondeo dejó en $0.00. */
    traePrecio?: boolean
    /** El lote que entra. */
    lote?: string
    /** El número de lote. 🔴 Nunca el id de una orden ni de un reembolso: el costo de ventas liga por ahí. */
    reference?: string
  },
): Promise<void> {
  if (a.pagado.lessThanOrEqualTo(0)) return
  const { deuda, real, provisional, sinPrecio } = pagarConValor({
    ...a,
    traePrecio: a.traePrecio ?? false,
    guardada: await leer(tx, a.rawMaterialId),
  })
  await guardar(tx, a.rawMaterialId, deuda)
  if (sinPrecio && a.lote) await valerLoAnotadoEnTx(tx, { ...a, lote: a.lote, saldo: a.saldoAntes, valia: CERO, valor: provisional })
  await escribirCorreccionEnTx(tx, { ...a, saldo: a.saldoAntes, real, provisional })
}

/** Una entrada en $0 no trae precio, salvo que quien la escribe sepa que eso vale (`traePrecio`). El lote lo guarda (`priceMissing`). */
export const entraSinPrecio = (importe: Decimal, traePrecio = false) => importe.isZero() && !traePrecio

/**
 * Al lote le falta su precio, y por eso no corrige lo que paga al liberarlo. Es lo que el lote guarda desde que entró, nunca lo que se
 * deduzca de sus movimientos. De antes de la columna: el que entró en $0.
 */
export const leFaltaPrecio = (lote: { priceMissing?: boolean | null; costPerUnit: Decimal; remainingValue?: Decimal | null }): boolean =>
  (lote.priceMissing ?? lote.costPerUnit.isZero()) && !!lote.remainingValue?.isZero()

/**
 * Lo que un lote cubre pasa a valer lo que ya se había anotado, con el mismo renglón que deja corregir el costo de lo que hay. Es un ajuste
 * de inventario: no toca el costo de ventas. En dos casos: el lote entró sin precio, o cubre lo que usó una producción que se deshace. Va en
 * el lote, así que si después se deshace también la suya, regresa la deuda con ese valor y la siguiente compra no lo suma otra vez.
 */
export async function valerLoAnotadoEnTx(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    rawMaterialId: string
    unit: Unit
    lote: string
    saldo: Decimal
    valia: Decimal
    valor: Decimal
    /** La referencia de la producción que se deshace, si el lote cubre lo que ella usó: el renglón lo dice, para que no parezca una corrección a mano. */
    deshacer?: string
    createdBy?: string
  },
): Promise<void> {
  for (const costImpact of enRenglones(a.valor.sub(a.valia))) {
    await tx.rawMaterialMovement.create({
      data: {
        venueId: a.venueId,
        rawMaterialId: a.rawMaterialId,
        batchId: a.lote,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: 0,
        unit: a.unit,
        previousStock: a.saldo,
        newStock: a.saldo,
        costImpact,
        // El DASHBOARD traduce las dos razones por su forma (`movementReason.ts`); la segunda es la de `corregirLoQueHayEnTx`.
        reason: a.deshacer
          ? `Corrección de costo: al deshacer una producción se tomó de otro lote lo que valía ${enPesos(a.valia)} y se había anotado en ${enPesos(a.valor)}`
          : `Corrección de costo: lo que había valía ${enPesos(a.valia)} y ahora vale ${enPesos(a.valor)}`,
        reference: a.deshacer,
        createdBy: a.createdBy,
      },
    })
  }
}

/** La diferencia entre lo que de verdad costó lo vendido y lo que se había anotado, en el costo de ventas de hoy. Sólo al ENTRAR algo. */
async function escribirCorreccionEnTx(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    rawMaterialId: string
    unit: Unit
    saldo: Decimal
    real: Decimal
    provisional: Decimal
    reference?: string
  },
): Promise<void> {
  for (const costImpact of enRenglones(a.provisional.sub(a.real))) {
    await tx.rawMaterialMovement.create({
      data: {
        venueId: a.venueId,
        rawMaterialId: a.rawMaterialId,
        // USAGE es costo de lo vendido, y en cantidad 0 sólo mueve dinero.
        type: RawMaterialMovementType.USAGE,
        quantity: 0,
        unit: a.unit,
        previousStock: a.saldo,
        newStock: a.saldo,
        costImpact,
        // El DASHBOARD traduce esta razón por su forma (`movementReason.ts`): si cambia aquí, cambia allá.
        reason: `Corrección de costo: lo que salió sin existencia costó ${enPesos(a.real)}, no ${enPesos(a.provisional)}`,
        reference: a.reference,
      },
    })
  }
}
