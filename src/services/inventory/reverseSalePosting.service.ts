/**
 * Devuelve al inventario lo que una venta descontó, cuando esa venta se cae.
 *
 * 🔴 POR QUÉ NO EXISTÍA Y POR QUÉ IMPORTA: hasta el 2026-08-20 NINGÚN camino de la
 * plataforma devolvía stock — ni las cancelaciones de delivery ni los reembolsos. Un pedido
 * cancelado dejaba los ingredientes descontados para siempre: la comida nunca se hizo, pero
 * el sistema juraba que se gastó. El faltante aparecía semanas después en un conteo físico,
 * ya sin forma de rastrear de dónde salió.
 *
 * 🔴 LA DECISIÓN DE DISEÑO QUE HACE ESTO CORRECTO: se revierte leyendo los MOVIMIENTOS que
 * la venta dejó (`postingLineId`), no recalculando desde la orden. La diferencia no es
 * cosmética:
 *   · La receta pudo cambiar entre la venta y la cancelación — recalcular devolvería una
 *     cantidad distinta de la que se tomó.
 *   · PEPS tomó de LOTES concretos, cada uno con su costo. Devolver los 3 kg al lote activo
 *     en vez de repartirlos como salieron deja el costeo mal para siempre, y el reporte de
 *     margen miente sin que nada falle.
 * Los movimientos son el hecho consumado; la orden es sólo la intención.
 */
import { BatchStatus, MovementType, Prisma, RawMaterialMovementType } from '@prisma/client'

import { recalcularRecetasDeInsumosSinEsperar } from '@/services/dashboard/costRecalculationTrigger.service'
import { costoPromedioAlEntrar, crearLoteEnTx, pagarDeudaAlEntrar } from '@/services/dashboard/fifoBatch.service'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '@/services/inventory/decimalesDelCosto'
import { destinoDeLoDevuelto } from '@/services/inventory/destinoDeLoDevuelto'
import { centavos, importeInicial, repartirEntrada } from '@/services/inventory/importeDelLote'
import { modoDeLotesEnTx } from '@/services/inventory/modoDeLotes'
import { NO_REPONER } from '@/services/inventory/inventoryPosting.service'
import { renglonesQueSeReponen } from '@/services/inventory/reponerLoQueFalta'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

/**
 * 🔴 NO CONECTAR ESTO A LOS REEMBOLSOS SIN LEER ESTO PRIMERO.
 *
 * Parece el siguiente paso obvio —"ya existe la reversa, que los reembolsos también
 * devuelvan stock"— y es un error. Una CANCELACIÓN y un REEMBOLSO no son lo mismo:
 *
 *   · Cancelación: la comida NUNCA se hizo. Los ingredientes siguen en la bodega y el
 *     sistema debe reflejarlo. Es lo que hace este servicio.
 *   · Reembolso: la comida SÍ se hizo y se entregó, y el cliente se quejó. Los ingredientes
 *     ya no existen. Devolverlos INVENTA inventario que físicamente se consumió — y ese
 *     faltante aparece semanas después en un conteo, igual que el bug que este servicio vino
 *     a arreglar, pero en la dirección contraria.
 *
 * [mercado, verificado 2026-08-21] Los dos referentes lo tratan como DECISIÓN HUMANA, nunca
 * automática:
 *   · Toast pregunta "Return items to inventory" y el staff elige qué artículos se
 *     reingresan.
 *   · Square: una devolución POR ARTÍCULO pregunta si se reingresa; un reembolso POR MONTO
 *     asume que NO y no toca el inventario.
 *
 * O sea que el comportamiento actual —los reembolsos no devuelven stock— es el CORRECTO y
 * coincide con el mercado. Si algún día se quiere ofrecer el reingreso, va con una decisión
 * explícita por artículo en la UI del reembolso, no automático y no reusando esta función
 * tal cual (que revierte la venta COMPLETA y sería falso en un reembolso parcial).
 */
export type ReverseOutcome = 'REVERSED' | 'ALREADY_REVERSED' | 'NOTHING_TO_REVERSE'

/** El vale SALE de una venta cancelada antes de terminar de descontarse (lo lee la tool `inventory_postings` en `skipReason`). */
export const VENTA_CANCELADA = 'ORDER_CANCELLED'
/** Estados de un vale SALE que todavía puede descontar algo (los que el reclamo y el barrido vuelven a tomar). */
const VALE_SIN_TERMINAR = ['PENDING', 'APPLYING', 'PARTIAL_FAILED']

/**
 * Un lote bloqueado por la reversa. Prendido, el mismo candado trae también lo que hace falta para sumarle su importe; apagado esas
 * tres no se leen (el SQL es el de hoy).
 */
type LoteBloqueado = {
  id: string
  status: BatchStatus
  expirationDate: Date | null
  batchNumber: string
  remainingQuantity?: Prisma.Decimal
  costPerUnit?: Prisma.Decimal
  remainingValue?: Prisma.Decimal | null
}

/** El importe guardado de un lote bloqueado; uno nulo (nació apagado) toma su importe inicial, como R1. Sólo prendido. */
function importeGuardado(lote: LoteBloqueado | undefined): Prisma.Decimal {
  // Todo lote del que salió la venta se bloqueó arriba (mismo venue): sin él no hay de dónde partir, y no se inventa.
  if (!lote) throw new Error('Lotes con importe: el lote al que regresa la venta cancelada no se bloqueó')
  if (lote.remainingValue != null) return new Prisma.Decimal(lote.remainingValue)
  // Prendido, el candado los trae siempre; si faltan, se leyó con el SQL de apagado, y un $0 inventado escondería ese error.
  if (lote.remainingQuantity == null || lote.costPerUnit == null) {
    throw new Error('Lotes con importe: el lote al que regresa la venta cancelada se leyó sin su cantidad o su costo')
  }
  return importeInicial({ remainingQuantity: lote.remainingQuantity, costPerUnit: lote.costPerUnit }, [])
}

/**
 * I de un grupo (insumo, lote): lo que se llevaron las salidas con costo guardado, más las que no lo tienen a `cantidad × costo
 * vigente` del insumo (como E20), en centavos. `vigente` es el del insumo ya bloqueado por esta transacción.
 */
function importeDeLoQueRegresa(d: { salioConCosto: Prisma.Decimal; cantidadSinCosto: Prisma.Decimal }, vigente: Prisma.Decimal) {
  return centavos(d.salioConCosto.add(d.cantidadSinCosto.mul(vigente)))
}

/** Lo que hace falta, por insumo, para promediar su costo después de que le regresa lo vendido (sólo prendido). */
type PromedioDelInsumo = {
  saldoAntes: Prisma.Decimal
  costoAntes: Prisma.Decimal
  producedInHouse: boolean
  saldoDespues: Prisma.Decimal
  /** Lo que regresó con costo y no pagó deuda, a su importe. */
  valorQueQueda: Prisma.Decimal
  /** Lo que regresó SIN costo (salió a $0 o con costo desconocido) y quedó en un lote: no entra al saldo del promedio. */
  sinCostoQueQueda: Prisma.Decimal
  /** Importe y cantidad de lo que regresó con costo: su costo por unidad es el de «lo que llega». */
  importe: Prisma.Decimal
  cantidad: Prisma.Decimal
  entroConPrecio: boolean
}

const TOPE_DE_REGRESOS = 500

/** Lo que las devoluciones ya resolvieron de la venta, por renglón: lo que de verdad repusieron y lo que decidieron no reponer. */
type LoResuelto = {
  /** Cantidad de cada renglón que la regla de las devoluciones repone (`renglonesQueSeReponen`); los demás regresan como siempre. */
  de: Map<string, number>
  /** Cantidad de cada renglón que una devolución decidió NO reponer (`NO_REPONER`): esa parte tampoco regresa al cancelar. */
  noReponer: Map<string, number>
  /** `renglón::producto` → piezas repuestas, o por reponer (la línea sigue PENDING o FAILED: el aplicador la repone después). */
  piezas: Map<string, Prisma.Decimal>
  /** `renglón::insumo` → lo que la devolución de verdad repuso de ese insumo (sus movimientos ligados a la línea del vale). */
  insumos: Map<string, Prisma.Decimal>
  /** Rebasó el tope: no se adivina y nada de esos renglones regresa (como `yaResuelto` de las devoluciones). */
  sinRegreso: boolean
}

const sumar = (mapa: Map<string, Prisma.Decimal>, clave: string, v: Prisma.Decimal.Value) =>
  mapa.set(clave, (mapa.get(clave) ?? new Prisma.Decimal(0)).add(v))

/**
 * Codex c1 #3 / c2 #3 (hz:fa9494ad:D14): lo que una devolución ya resolvió no regresa otra vez al cancelar. «Ya regresó» es lo que la
 * devolución de verdad repuso de CADA insumo y de cada pieza, no la cantidad de producto: la reposición de una receta usa la receta
 * de HOY (`restockItem`), y si cambió un ingrediente entre la venta y la devolución, el de la venta nunca regresó. Sin devoluciones
 * anotadas, `null`: todo regresa, como siempre.
 */
async function loYaResuelto(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<LoResuelto | null> {
  const lineas = await tx.inventoryPostingLine.findMany({
    where: { posting: { venueId, orderId, effectKind: 'CUSTOMER_RETURN' }, orderItemId: { not: null } },
    select: { id: true, orderItemId: true, productId: true, effectKey: true, status: true, expectedQuantityBase: true },
    take: TOPE_DE_REGRESOS + 1,
  })
  if (lineas.length === 0) return null
  const renglones = await renglonesQueSeReponen(tx, venueId, orderId)
  const de = new Map(renglones.map(r => [r.orderItemId, r.quantity]))
  const pesadas = new Map(renglones.filter(r => r.esPesada).map(r => [r.orderItemId, r.quantity]))
  const resuelto: LoResuelto = { de, noReponer: new Map(), piezas: new Map(), insumos: new Map(), sinRegreso: false }
  if (lineas.length > TOPE_DE_REGRESOS) {
    logger.error('Venta con demasiados regresos anotados: al cancelarla no regresa lo de sus renglones devueltos', { venueId, orderId })
    return { ...resuelto, sinRegreso: true }
  }
  const renglonDeLaLinea = new Map<string, string>()
  for (const l of lineas) {
    const renglon = l.orderItemId!
    if (l.effectKey.endsWith(NO_REPONER)) {
      // Una pesada se devuelve entera: queda fuera completa, también la que se anotó «1» antes de hz:7bbc2870:D2.
      const fuera = pesadas.get(renglon) ?? (resuelto.noReponer.get(renglon) ?? 0) + Number(l.expectedQuantityBase)
      resuelto.noReponer.set(renglon, fuera)
      continue
    }
    renglonDeLaLinea.set(l.id, renglon)
    // SKIPPED: no se repuso como pieza (era receta: sus insumos regresan por `restockItem`, y se cuentan abajo).
    if (l.status !== 'SKIPPED' && l.productId) sumar(resuelto.piezas, `${renglon}::${l.productId}`, l.expectedQuantityBase)
  }
  if (renglonDeLaLinea.size > 0) {
    const repuestos = await tx.rawMaterialMovement.groupBy({
      by: ['postingLineId', 'rawMaterialId'],
      where: { venueId, postingLineId: { in: [...renglonDeLaLinea.keys()] }, quantity: { gt: 0 } },
      _sum: { quantity: true },
    })
    for (const r of repuestos) {
      const renglon = r.postingLineId ? renglonDeLaLinea.get(r.postingLineId) : undefined
      if (renglon && r._sum.quantity) sumar(resuelto.insumos, `${renglon}::${r.rawMaterialId}`, r._sum.quantity)
    }
  }
  return resuelto
}

export interface ReverseResult {
  outcome: ReverseOutcome
  /** Cuántos movimientos de devolución se escribieron. */
  movements: number
}

export async function reverseSalePosting(params: {
  venueId: string
  orderId: string
  reason: string
  staffId?: string | null
}): Promise<ReverseResult> {
  const { venueId, orderId } = params

  try {
    // Repite la transacción COMPLETA si Postgres la elige como víctima de un bloqueo mutuo (40P01): todo lo suyo se deshizo.
    // Prendido, el cuerpo devuelve también los insumos cuyo costo cambió: sus recetas se recalculan DESPUÉS de confirmar.
    const { insumosConCostoNuevo = [], ...resultado } = await withDeadlockRetry(
      tx => reverseSalePostingEnTx(tx, params),
      // 15 s: el primer paso ESPERA el candado del vale, que un descuento en curso tiene mientras escribe. Con los 5 s por omisión
      // la devolución vencía esperando, se deshacía entera y quien cancela se tragaba el error: la venta cancelada quedaba
      // descontada (hz:a66e7173:D1, nota de 7dc9092c). No lo cubre todo: una receta puede tener el vale hasta 15 s por intento, y
      // más plazo aquí también retiene más los lotes que devuelve (Codex r4 #3 y #4, los dos extremadamente raros). La red que lo
      // cierra es la marca «inventario devuelto» que completa el barrido (familia 2b de D1), no un plazo mayor.
      { etiqueta: 'reverseSalePosting', timeout: 15_000 },
    )
    if (insumosConCostoNuevo.length > 0) recalcularRecetasDeInsumosSinEsperar(venueId, insumosConCostoNuevo)
    return resultado
  } catch (error) {
    // P2002 = el UNIQUE del posting de arriba: alguien ya revirtió esta orden. La
    // transacción entera se deshizo, así que NADA se devolvió dos veces. Sólo si esa reversa EXISTE: otro UNIQUE de la
    // misma transacción (el folio repetido de un lote nuevo) también es P2002, y tomarlo por «ya revertida» dejaba la
    // venta cancelada con su inventario descontado (Codex, unión D1 + D2, hallazgo 4).
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const reversa = await prisma.inventoryPosting.findFirst({
        where: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'CANCELLATION' },
        select: { status: true },
      })
      // Sólo una reversa APLICADA es «ya devuelto»; un SKIPPED es la decisión «ya preparado» (2b): nada regresa.
      if (reversa?.status === 'APPLIED') return { outcome: 'ALREADY_REVERSED', movements: 0 }
      if (reversa?.status === 'SKIPPED') return { outcome: 'NOTHING_TO_REVERSE', movements: 0 }
    }
    throw error
  }
}

/**
 * El cuerpo de `reverseSalePosting` en la transacción de quien llama. hz:fa9494ad:D14: «Deshacer llegada» anula en UNA transacción el
 * anticipo aplicado y la cuenta que la llegada ya descontó (la cuenta nunca se consumió: es una cancelación, no un reembolso). Quien
 * llama, si devuelve `insumosConCostoNuevo`, recalcula sus recetas DESPUÉS de confirmar.
 */
export async function reverseSalePostingEnTx(
  tx: Prisma.TransactionClient,
  params: { venueId: string; orderId: string; reason: string; staffId?: string | null },
): Promise<ReverseResult & { insumosConCostoNuevo?: string[] }> {
  const { venueId, orderId, reason, staffId } = params
  // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento.
  const { prendido } = await modoDeLotesEnTx(tx)
  // 🔴 1. El candado del vale SALE, PRIMERO y dentro de la transacción (hz:a66e7173:D1). Cada descuento de la venta
  // bloquea esta misma fila con su cerca (`assertPostingFence`) mientras escribe: aquí se espera a que termine el que
  // esté en curso, y lo que se lee después ya trae todo lo que descontó. Antes se leía FUERA de la transacción: con la
  // venta a medio aplicar salía NOTHING_TO_REVERSE (o una reversa parcial) y el aplicador descontaba el resto después,
  // para una comida que nunca se hizo.
  const [bloqueada] = await tx.$queryRaw<Array<{ id: string; status: string }>>`
    SELECT id, status::text AS status
    FROM "InventoryPosting"
    WHERE "venueId" = ${venueId} AND "sourceKind" = 'ORDER' AND "sourceId" = ${orderId} AND "effectKind" = 'SALE'
    FOR UPDATE
  `

  // Sin venta aplicada no hay nada que devolver, y eso NO es un error: una orden puede
  // cancelarse antes de cobrarse, o el venue puede no llevar inventario.
  if (!bloqueada) return { outcome: 'NOTHING_TO_REVERSE' as const, movements: 0 }

  // 🔴 2. Un vale que todavía no termina se CANCELA: ya no descuenta lo que falta. Cambiar el estado cambia `updatedAt`,
  // así que el trabajador que lo tenga reclamado pierde su cerca en el siguiente descuento, y ni el reclamo ni el barrido
  // vuelven a tomar un SKIPPED.
  if (VALE_SIN_TERMINAR.includes(bloqueada.status)) {
    await tx.inventoryPosting.update({
      where: { id: bloqueada.id },
      data: { status: 'SKIPPED', skipReason: VENTA_CANCELADA, lastError: null },
    })
    await tx.inventoryPostingLine.updateMany({
      where: { postingId: bloqueada.id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'SKIPPED', reason: VENTA_CANCELADA },
    })
  }

  // 🔴 2b. La cocina ya lo había empezado (hz:a66e7173:D1, familia 2b): la cancelación dejó un vale CANCELLATION SKIPPED y
  // lo ya descontado se queda como consumo («Uso»). Va DESPUÉS del paso 2, a propósito: lo que la venta no alcanzó a
  // descontar se cancela como hoy, para que el barrido no lo reste encima de un conteo ya hecho (Codex r8 #1). Un aviso
  // repetido llega aquí y tampoco devuelve.
  const decision = await tx.inventoryPosting.findFirst({
    where: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'CANCELLATION', status: 'SKIPPED' },
    select: { id: true },
  })
  if (decision) return { outcome: 'NOTHING_TO_REVERSE' as const, movements: 0 }

  const venta = await tx.inventoryPosting.findUnique({
    where: { id: bloqueada.id },
    include: { lines: { select: { id: true, orderItemId: true } } },
  })
  if (!venta || venta.lines.length === 0) return { outcome: 'NOTHING_TO_REVERSE' as const, movements: 0 }

  const lineIds = venta.lines.map(l => l.id)
  const [movProducto, movMateria] = await Promise.all([
    tx.inventoryMovement.findMany({ where: { postingLineId: { in: lineIds } }, include: { inventory: { select: { productId: true } } } }),
    tx.rawMaterialMovement.findMany({ where: { postingLineId: { in: lineIds } } }),
  ])

  const deducciones = {
    producto: movProducto.filter(m => m.quantity.lessThan(0)),
    materia: movMateria.filter(m => m.quantity.lessThan(0)),
  }
  if (deducciones.producto.length + deducciones.materia.length === 0) {
    return { outcome: 'NOTHING_TO_REVERSE' as const, movements: 0 }
  }

  // Codex c1 #3 / c2 #3 (hz:fa9494ad:D14): lo que una devolución ya resolvió no regresa otra vez; la venta se cancela igual (su vale
  // de abajo). Por renglón y por insumo (o pieza): regresa lo que salió, menos la parte que se decidió no reponer, menos lo que de
  // verdad se repuso de ESE insumo. Cada salida del grupo se toma en esa proporción, a la escala de sus columnas.
  // ponytail: la parte proporcional se redondea a 3 decimales (costo a 4); un grupo repartido en partes no divisibles puede dejar
  // menos de una milésima en el kardex. Regresar por salida si eso llega a importar.
  const resuelto = await loYaResuelto(tx, venueId, orderId)
  const renglonDe = new Map(venta.lines.map(l => [l.id, l.orderItemId]))
  type Salida = { postingLineId: string | null; quantity: Prisma.Decimal; costImpact?: Prisma.Decimal | null }
  const grupoDe = (m: Salida, de: string | undefined) => {
    const renglon = m.postingLineId ? renglonDe.get(m.postingLineId) : null
    return renglon && resuelto?.de.has(renglon) ? { renglon, clave: `${renglon}::${de}` } : null
  }
  const salio = new Map<string, Prisma.Decimal>()
  const deLaPieza = (m: (typeof deducciones.producto)[number]) => grupoDe(m, m.inventory?.productId)
  const delInsumo = (m: (typeof deducciones.materia)[number]) => grupoDe(m, m.rawMaterialId)
  for (const m of deducciones.producto) {
    const g = deLaPieza(m)
    if (g) sumar(salio, `pieza:${g.clave}`, m.quantity.abs())
  }
  for (const m of deducciones.materia) {
    const g = delInsumo(m)
    if (g) sumar(salio, `insumo:${g.clave}`, m.quantity.abs())
  }
  const enLoQueFalta = <M extends Salida>(
    m: M,
    g: { renglon: string; clave: string } | null,
    repuesto: Map<string, Prisma.Decimal>,
    tipo: string,
  ): M | null => {
    if (!g || !resuelto) return m
    if (resuelto.sinRegreso) return null
    const total = salio.get(`${tipo}:${g.clave}`)!
    const fuera = total
      .mul(resuelto.noReponer.get(g.renglon) ?? 0)
      .div(resuelto.de.get(g.renglon)!)
      .add(repuesto.get(g.clave) ?? 0)
    const regresa = Prisma.Decimal.max(0, total.sub(fuera))
    if (regresa.greaterThanOrEqualTo(total)) return m
    const escala = (v: Prisma.Decimal, decimales: number) => v.mul(regresa).div(total).toDecimalPlaces(decimales)
    const quantity = escala(m.quantity, 3)
    if (regresa.lessThanOrEqualTo(0) || quantity.isZero()) return null
    return { ...m, quantity, ...(m.costImpact != null ? { costImpact: escala(m.costImpact, 4) } : {}) }
  }
  const devolver = {
    producto: deducciones.producto.map(m => enLoQueFalta(m, deLaPieza(m), resuelto?.piezas ?? new Map(), 'pieza')).filter(m => m != null),
    materia: deducciones.materia.map(m => enLoQueFalta(m, delInsumo(m), resuelto?.insumos ?? new Map(), 'insumo')).filter(m => m != null),
  }

  // 🔴 EL CANDADO DE IDEMPOTENCIA. Se crea ANTES de tocar una sola cantidad: el UNIQUE
  // (venueId, sourceKind, sourceId, effectKind) hace que un segundo intento reviente
  // aquí. Sin esto, un reintento del webhook —que son at-least-once— infla el inventario:
  // el mismo daño que el problema original, en la dirección contraria y mucho más difícil
  // de notar.
  const reversa = await tx.inventoryPosting.create({
    data: {
      venueId,
      sourceKind: 'ORDER',
      sourceId: orderId,
      effectKind: 'CANCELLATION',
      orderId,
      status: 'APPLIED',
      appliedAt: new Date(),
    },
  })

  let escritos = 0

  for (const m of devolver.producto) {
    const cantidad = m.quantity.abs()
    const inv = await tx.inventory.update({
      where: { id: m.inventoryId },
      data: { currentStock: { increment: cantidad } },
    })
    await tx.inventoryMovement.create({
      data: {
        inventoryId: m.inventoryId,
        // `ADJUSTMENT` y no `PURCHASE`: no entró mercancía nueva, se deshizo una salida.
        // El enum no tiene un tipo "reversa" y agregarlo pide migración; el motivo lo
        // deja explícito para quien lea el kardex.
        type: MovementType.ADJUSTMENT,
        quantity: cantidad,
        previousStock: inv.currentStock.sub(cantidad),
        newStock: inv.currentStock,
        reason: `Devolución por venta cancelada: ${reason}`,
        reference: orderId,
        createdBy: staffId ?? null,
      },
    })
    escritos++
  }

  // Agrupado por lote: la venta pudo tomar del MISMO lote en varias líneas (producto y
  // modificador con el mismo ingrediente), y actualizarlo dos veces por separado deja
  // `previousStock`/`newStock` incoherentes en el kardex.
  // Prendido, eso regresa: `salioConCosto` = Σ −costImpact de las salidas que lo guardaron; `cantidadSinCosto` = Σ cantidad
  // de las que no, que valen `cantidad × costo vigente` cuando se conoce el insumo bloqueado (`importeDeLoQueRegresa`).
  const porLote = new Map<
    string,
    {
      batchId: string | null
      rawMaterialId: string
      unit: (typeof deducciones.materia)[number]['unit']
      cantidad: Prisma.Decimal
      salioConCosto: Prisma.Decimal
      cantidadSinCosto: Prisma.Decimal
    }
  >()
  for (const m of devolver.materia) {
    const clave = `${m.rawMaterialId}::${m.batchId ?? 'sin-lote'}`
    const previo = porLote.get(clave)
    const salioConCosto = previo?.salioConCosto ?? new Prisma.Decimal(0)
    const cantidadSinCosto = previo?.cantidadSinCosto ?? new Prisma.Decimal(0)
    porLote.set(clave, {
      batchId: m.batchId,
      rawMaterialId: m.rawMaterialId,
      unit: m.unit,
      cantidad: (previo?.cantidad ?? new Prisma.Decimal(0)).add(m.quantity.abs()),
      salioConCosto: m.costImpact == null ? salioConCosto : salioConCosto.sub(m.costImpact),
      cantidadSinCosto: m.costImpact == null ? cantidadSinCosto.add(m.quantity.abs()) : cantidadSinCosto,
    })
  }

  // 🔴 Lotes PRIMERO y después los insumos, cada grupo por id (hz:a66e7173:D1): es el orden de la venta (lotes →
  // insumo). Al revés (insumo → lote) una venta del mismo insumo con el lote tomado esperaba el insumo que teníamos
  // nosotros, y nosotros su lote: bloqueo mutuo. Dentro de cada insumo, lo que salió SIN lote va primero (`''` ordena
  // antes que cualquier id): D14 (Codex r1 #6) lo pide así para que eso pague la deuda y lo que salió de un lote
  // regrese a ESE lote, con su costo y su caducidad.
  const devoluciones = [...porLote.values()].sort((a, b) =>
    a.rawMaterialId === b.rawMaterialId ? (a.batchId ?? '').localeCompare(b.batchId ?? '') : a.rawMaterialId.localeCompare(b.rawMaterialId),
  )
  const lotes = devoluciones.filter(d => d.batchId)
  const estadoDelLote = new Map<string, LoteBloqueado>()
  const fueraDeLaVenta = new Map<string, { batchNumber: string; estado: 'retenido' | 'caducado' }>()
  if (lotes.length > 0) {
    // Se toman en el orden en que los toman la venta y la salida de traslados (fecha de recepción, luego id).
    // Prendido, el mismo candado trae lo que hace falta para sumarle su importe (apagado, `Prisma.empty`: el SQL de hoy).
    const importeDelLote = prendido ? Prisma.sql`, "remainingQuantity", "costPerUnit", "remainingValue"` : Prisma.empty
    const bloqueados = await tx.$queryRaw<LoteBloqueado[]>`
      SELECT id, status, "expirationDate", "batchNumber"${importeDelLote} FROM "StockBatch"
      WHERE id IN (${Prisma.join(lotes.map(d => d.batchId!))}) AND "venueId" = ${venueId}
      ORDER BY "receivedDate" ASC, id ASC
      FOR UPDATE
    `
    for (const b of bloqueados) estadoDelLote.set(b.id, b)
  }
  for (const d of lotes) {
    const lote = estadoDelLote.get(d.batchId!)
    const destino = lote ? destinoDeLoDevuelto(lote) : 'A_LA_VENTA'
    // A la venta: lo devuelve el ciclo de abajo (sube el insumo, paga su deuda primero —D14— y regresa lo que
    // sobra a ESTE lote, ACTIVE). Aquí sólo los lotes que salieron de la venta a propósito.
    if (destino === 'A_LA_VENTA') continue
    // 🔴 hz:a66e7173:D2 — un lote RETENIDO o CADUCADO salió del disponible a propósito: revivirlo
    // regresaba a la venta todo lo retenido (se vendían 2 de 10, se retenían las 8 restantes, se
    // cancelaba la venta y el lote volvía ACTIVE con 10). Lo devuelto se queda con SU lote, que
    // conserva su estado; un lote AGOTADO con la fecha vencida queda CADUCADO (el cron no lo vería).
    // El estado se decidió con el lote ya bloqueado arriba.
    const caducaAhora = destino === 'CADUCA_AHORA'
    await tx.stockBatch.update({
      where: { id: d.batchId! },
      data: {
        remainingQuantity: { increment: d.cantidad },
        // Prendido, la cantidad nunca se mueve sin nombrar el importe (la base lo rechaza, F1b): aquí el que ya tenía; lo que suma
        // se sabe abajo, con el insumo bloqueado.
        ...(prendido ? { remainingValue: importeGuardado(lote) } : {}),
        ...(caducaAhora ? { status: BatchStatus.EXPIRED, depletedAt: null } : {}),
      },
    })
    fueraDeLaVenta.set(d.batchId!, {
      batchNumber: lote!.batchNumber,
      estado: caducaAhora || lote!.status === BatchStatus.EXPIRED ? 'caducado' : 'retenido',
    })
  }

  const promedios = new Map<string, PromedioDelInsumo>()
  const insumosConCostoNuevo: string[] = []
  for (const d of devoluciones) {
    const fuera = d.batchId ? fueraDeLaVenta.get(d.batchId) : undefined
    if (fuera) {
      // INVARIANTE (fifoBatch.service.ts): disponible = Σ remanente de lotes ACTIVE. Este lote no
      // cuenta, así que el disponible NO sube. El kardex lleva UN renglón con cantidad 0 (el
      // disponible no se movió) que dice qué regresó y a qué lote; un par «entrada + merma»
      // inventaría merma y consumo en los reportes (Codex r2 de D2). Liberar el lote lo regresa.
      // El insumo se bloquea aquí, en el mismo punto del orden que en la rama de abajo (lotes → insumo,
      // por id): así el saldo del renglón no es uno viejo si otro escritor del insumo confirma en medio.
      // Prendido, el mismo candado trae el costo vigente (para las salidas sin costo guardado); apagado, el SQL de hoy.
      const costoVigente = prendido ? Prisma.sql`, "costPerUnit"` : Prisma.empty
      const [{ currentStock, costPerUnit }] = await tx.$queryRaw<Array<{ currentStock: Prisma.Decimal; costPerUnit?: Prisma.Decimal }>>`
        SELECT "currentStock"${costoVigente} FROM "RawMaterial" WHERE id = ${d.rawMaterialId} FOR UPDATE
      `
      if (prendido) {
        // Spec §5: lo que llega a un lote retenido o caducado suma TODO a su importe guardado (no paga deuda: no entra al
        // disponible) y su movimiento sigue en cantidad 0 e importe 0. Liberarlo regresa todo el importe. Se escribe aquí,
        // con el insumo ya bloqueado, porque una salida sin costo guardado vale al costo vigente; el lote ya está bloqueado
        // desde arriba, así que esto no toma ningún candado nuevo ni cambia su orden.
        if (costPerUnit == null) throw new Error('Lotes con importe: el insumo de la venta cancelada se leyó sin su costo')
        await tx.stockBatch.update({
          where: { id: d.batchId! },
          data: { remainingValue: importeGuardado(estadoDelLote.get(d.batchId!)).add(importeDeLoQueRegresa(d, costPerUnit)) },
        })
      }
      await tx.rawMaterialMovement.create({
        data: {
          rawMaterialId: d.rawMaterialId,
          venueId,
          batchId: d.batchId,
          type: RawMaterialMovementType.ADJUSTMENT,
          quantity: new Prisma.Decimal(0),
          unit: d.unit,
          previousStock: currentStock,
          newStock: currentStock,
          reason: `Devolución por venta cancelada: ${reason} · regresan ${d.cantidad.toString()} al lote ${fuera.batchNumber}, que está ${fuera.estado}: no vuelven a la venta`,
          reference: orderId,
          createdBy: staffId ?? null,
        },
      })
      escritos++
      continue
    }

    const mp = await tx.rawMaterial.update({
      where: { id: d.rawMaterialId },
      data: { currentStock: { increment: d.cantidad } },
    })

    // D14: una venta por receta pudo dejar el insumo en negativo (lo que restó SIN lote). Lo que regresa es una entrada
    // más y paga primero esa deuda: si el saldo ANTES de regresar era negativo, sólo lo que sobra vuelve a un lote.
    // Sin esto el saldo y los lotes dejan de cuadrar (p. ej. el lote volvía a 2 con el saldo en −1).
    const { pagado, quedaEnLote } = pagarDeudaAlEntrar(mp.currentStock.sub(d.cantidad), d.cantidad)
    let batchId = d.batchId
    // Prendido (spec §5): regresa lo que se llevaron esas salidas (I); R2 lo reparte con lo que pagó deuda con el saldo de
    // ANTES, y sólo `valorDelLote` va a un lote. El movimiento lleva I entero (I1: lo demás es lo que pagó deuda).
    const importe = importeDeLoQueRegresa(d, mp.costPerUnit)
    const { valorDelLote } = repartirEntrada(importe, d.cantidad, pagado)

    if (d.batchId && quedaEnLote.greaterThan(0)) {
      // Al lote EXACTO del que salió (ya bloqueado arriba). Y si estaba agotado vuelve a ACTIVE con su
      // `depletedAt` limpio: dejarlo DEPLETED con cantidad > 0 lo esconde del motor
      // PEPS, o sea que ese stock existiría en el total pero nadie podría venderlo.
      await tx.stockBatch.update({
        where: { id: d.batchId },
        data: {
          remainingQuantity: { increment: quedaEnLote },
          status: BatchStatus.ACTIVE,
          depletedAt: null,
          ...(prendido ? { remainingValue: importeGuardado(estadoDelLote.get(d.batchId)).add(valorDelLote) } : {}),
        },
      })
    } else if (!d.batchId && quedaEnLote.greaterThan(0)) {
      // Salió SIN lote (el faltante de la venta, D14) y la deuda ya la pagó una entrada posterior: lo que regresa
      // necesita un lote para seguir cuadrando, al costo vigente (igual que la reversa de un vale por área). Con el
      // saldo ya subido arriba, `crearLoteEnTx` no ve deuda y no vuelve a descontar. Lote NUEVO: no cruza candados.
      // Prendido, nace con lo que le toca de lo que salió (`valorDelLote`), no con vigente × cantidad (el vigente sólo pone
      // precio a una salida que no guardó su costo).
      const lote = await crearLoteEnTx(
        venueId,
        d.rawMaterialId,
        {
          quantity: quedaEnLote.toNumber(),
          unit: d.unit,
          costPerUnit: mp.costPerUnit.toNumber(),
          receivedDate: new Date(),
          prendido,
          importe: prendido ? valorDelLote : undefined,
        },
        tx,
      )
      batchId = lote.id
    }

    if (prendido) {
      const previo = promedios.get(d.rawMaterialId)
      const p: PromedioDelInsumo = previo ?? {
        saldoAntes: mp.currentStock.sub(d.cantidad),
        costoAntes: mp.costPerUnit,
        producedInHouse: mp.producedInHouse,
        saldoDespues: mp.currentStock,
        valorQueQueda: new Prisma.Decimal(0),
        sinCostoQueQueda: new Prisma.Decimal(0),
        importe: new Prisma.Decimal(0),
        cantidad: new Prisma.Decimal(0),
        entroConPrecio: false,
      }
      p.saldoDespues = mp.currentStock
      if (importe.greaterThan(0)) {
        p.valorQueQueda = p.valorQueQueda.add(valorDelLote)
        p.importe = p.importe.add(importe)
        p.cantidad = p.cantidad.add(d.cantidad)
        if (quedaEnLote.greaterThan(0)) p.entroConPrecio = true
      } else {
        p.sinCostoQueQueda = p.sinCostoQueQueda.add(quedaEnLote)
      }
      promedios.set(d.rawMaterialId, p)
    }

    // Este movimiento lleva TODO lo que regresa (`d.cantidad`), no sólo lo que fue a un lote; prendido, con su importe I.
    await tx.rawMaterialMovement.create({
      data: {
        rawMaterialId: d.rawMaterialId,
        venueId,
        batchId,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: d.cantidad,
        unit: d.unit,
        previousStock: mp.currentStock.sub(d.cantidad),
        newStock: mp.currentStock,
        reason: `Devolución por venta cancelada: ${reason}`,
        reference: orderId,
        createdBy: staffId ?? null,
        ...(prendido ? { costImpact: importe } : {}),
      },
    })
    escritos++
  }

  // Prendido: el costo del insumo promedia lo que había con lo que regresó, con la MISMA regla que una compra o un traslado
  // (hz:a66e7173:D10). El insumo ya está bloqueado por esta transacción (su `update` de arriba): no es un candado nuevo. Sólo
  // se escribe si cambia: una cancelación al mismo costo no recalcula recetas.
  for (const [rawMaterialId, p] of promedios) {
    const costoDeLoQueLlega = p.cantidad.greaterThan(0) ? p.importe.div(p.cantidad) : p.costoAntes
    const costo = costoPromedioAlEntrar(
      p.saldoAntes,
      p.costoAntes,
      p.valorQueQueda,
      p.saldoDespues.sub(p.sinCostoQueQueda),
      costoDeLoQueLlega,
    ).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
    const conCosto = (costo.greaterThan(0) || p.entroConPrecio) && !p.producedInHouse
    if (!conCosto || costo.equals(p.costoAntes)) continue
    await tx.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: costo, avgCostPerUnit: costo } })
    insumosConCostoNuevo.push(rawMaterialId)
  }

  await tx.inventoryPostingLine.create({
    data: {
      postingId: reversa.id,
      effectKey: `reversa:${orderId}`,
      expectedQuantityBase: new Prisma.Decimal(escritos),
      appliedQuantityBase: new Prisma.Decimal(escritos),
      status: 'APPLIED',
      reason,
    },
  })

  return { outcome: 'REVERSED' as const, movements: escritos, insumosConCostoNuevo }
}
