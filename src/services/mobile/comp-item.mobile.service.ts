import { bloquearCuentaParaEditar } from '../shared/cuentaCancelada'
import {
  alBajarElTotalEnTx,
  cabeceraConPago,
  rechazarQuitarConAbonoEnTx,
  tieneAbonoEnTx,
  totalSinPropinaDeLaCabecera,
} from '../shared/cuentaConAbono'
/**
 * Mobile Comp-Item Service ("Dar de cortesía")
 *
 * Square's item-level comp: a line stays visible on the check (so the kitchen
 * ticket and the audit trail keep it) but stops costing money — its `total`
 * goes to 0 and the order's subtotal/total are recomputed.
 *
 * Reuses the OrderItem.isCortesia / cortesiaReason columns that already exist
 * for the TPV "Cobrar" flow, so the dashboard and receipts can already explain
 * the comp without JSON inference.
 *
 * MONEY SAFETY: an item can only be comped while the order is still unpaid —
 * comping after payment would silently change what was already charged.
 */

import { Prisma } from '@prisma/client'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { esEntero } from '../../lib/llavesDeCuenta'
import { logAction } from '../dashboard/activity-log.service'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { ORDER_LOCK_WAIT_BUDGET } from '../shared/paymentShiftClaim'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { impuestoQueSeCobraAparte } from '../shared/orderBalance'
import { rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { aCentavos, importesDeLasFilas } from '../shared/repartoDescuento'
import { baseDeCargos, importeDeCargo } from '../shared/serviceCharges'
import { baseDelCargo, guardarCargoPorRenglonesEnTx } from '../shared/cargoPorRenglones'
import {
  RENGLON_PARA_REPARTO_SELECT,
  conservarDescuentoHistorico,
  recortarDescuentosDeRenglones,
  sincronizarRepartos,
} from '../shared/repartoDescuentoTx'
import {
  AutorizacionNoSirveError,
  exigirPinDeOperacionEnTx,
  pinGastadoEnSuLlave,
  type AutorizacionAtada,
} from './permission-override.mobile.service'

/** Square's comp reasons (`39_cortesia.png`). Kept as free text + validated here. */
export const COMP_REASONS = [
  'Error de entrada',
  'El cliente cambió de parecer',
  'Reclamo del cliente',
  'Amigos y familia',
  'Descuento de empleado',
  'Especial del administrador',
] as const

/** «Cortesía en la cuenta» sobre una cuenta en la que todo ya es cortesía: la cola lo toma como hecho (hz:95925cb6:D15). */
export const CUENTA_YA_DE_CORTESIA = 'CUENTA_YA_DE_CORTESIA'

/**
 * Never mutate the money of an order that was already paid (or partially). «Ya pagada» queda para la venta cerrada (devolver no la
 * reabre, así que no se pide) y para el pago anotado sólo en el resumen; con un abono registrado decide `rechazarQuitarConAbonoEnTx`
 * (hz:518a5782:D11 la cortesía de un producto, hz:26a49023:D1 la de toda la cuenta).
 */
async function rechazarCortesiaSiYaEstaPagada(
  tx: TxConReintento,
  venueId: string,
  order: { id: string; paymentStatus: string | null; paidAmount: Prisma.Decimal | null },
): Promise<void> {
  if (order.paymentStatus === 'PAID' || (cabeceraConPago(order) && !(await tieneAbonoEnTx(tx, venueId, order)))) {
    throw new BadRequestError('No se puede dar cortesía en una orden ya pagada')
  }
}

export async function compOrderItemInTransaction(
  tx: TxConReintento,
  params: { venueId: string; orderId: string; itemId: string; reason: string; staffId?: string; captureBenefits?: boolean },
) {
  const { venueId, orderId, itemId, reason, staffId } = params

  if (!reason?.trim()) {
    throw new BadRequestError('reason es requerido para dar de cortesía')
  }

  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  const order = await tx.order.findUnique({
    where: { id: orderId, venueId },
    select: { id: true, paymentStatus: true, discountAmount: true, paidAmount: true, originSystem: true },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cortesías')

  await rechazarCortesiaSiYaEstaPagada(tx, venueId, order)
  // D3 (Codex r1 #2, r2 #4): deciden los cobros registrados, no la cabecera (vales V7 la escriben en otra transacción; cuentas viejas
  // en PENDING con pagos; y un abono devuelto deja PARTIAL con pagado $0, que vuelve a dejar como en la TPV), y la terminal cobrando
  // esta cuenta (POS → TPV), bajo el mismo candado de la cuenta.
  await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId })

  const item = await tx.orderItem.findFirst({
    where: { id: itemId, orderId },
    select: { id: true, productName: true, isCortesia: true, total: true, quantity: true, unitPrice: true, creditPackId: true },
  })
  if (!item) throw new NotFoundError('Producto no encontrado en la orden')
  // hz:433063d4:D18: el paquete se cobra a su precio; quitarlo del folio sí se puede.
  if (esRenglonDePaquete(item)) throw errorDePaquete('PACK_LINE_LOCKED')
  if (item.isCortesia) throw new BadRequestError('El producto ya está dado de cortesía')

  // R7-1 (ruling de B2): el recálculo es Σ filas; el resto de cabecera sin fila se congela en la suya ANTES del recorte.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  // P5 (founder, 1-oct): el descuento propio del renglón que se regala (y lo dirigido a él) se retira con sus beneficios
  // ANTES de regalarlo; si no, su fila espejo seguía restando sobre los demás renglones.
  const recorte = await recortarDescuentosDeRenglones(tx, orderId, {
    renglones: [itemId],
    venueId,
    staffId,
    captureBenefits: params.captureBenefits,
    seQuedanEnLaCuenta: true, // T-S: el renglón regalado sigue en la cuenta
  })

  // The line stays on the check (kitchen + audit) but costs 0.
  await tx.orderItem.update({
    where: { id: itemId },
    data: {
      isCortesia: true,
      cortesiaReason: reason.trim(),
      total: 0,
      discountAmount: item.total, // what the comp gave away
      appliedDiscountId: null, // su espejo lo acaba de retirar el recorte
    },
  })

  const totals = await recalculateOrderTotals(
    orderId,
    Math.max(0, Number(order.discountAmount || 0) - recorte.recortadoPesos),
    Number(order.paidAmount || 0),
    tx,
  )

  return { item, totals, recorte }
}

export async function compOrderItem(params: { venueId: string; orderId: string; itemId: string; reason: string; staffId?: string }) {
  const { venueId, orderId, itemId, reason, staffId } = params

  const { item, totals, recorte } = await withDeadlockRetry(tx => compOrderItemInTransaction(tx, params), {
    etiqueta: 'compOrderItem',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  avisarQueCambioLaCuenta(venueId, orderId)

  void logAction({
    action: 'ORDER_ITEM_COMPED',
    entity: 'OrderItem',
    entityId: itemId,
    staffId,
    venueId,
    data: {
      orderId,
      reason: reason.trim(),
      productName: item.productName,
      amount: Number(item.total),
      ...(recorte.retiradas.length > 0 ? { descuentosRetirados: recorte.retiradas } : {}),
    },
  })

  return { itemId, reason: reason.trim(), ...totals }
}

type Recorte = Awaited<ReturnType<typeof recortarDescuentosDeRenglones>>

/** Permisos 4e-5 (hz:1c2e2347:D7): lo que vio el gerente al poner su PIN, tal como llegó en el cuerpo (sin validar). */
type CortesiaConPin = { autorizacion: AutorizacionAtada; version: number; hastaCentavos: number }

/** La fila `ORDER_COMPED`: con PIN se escribe en la transacción que regala; sin él, después del commit, como siempre. */
const bitacoraDeLaCortesia = (
  { venueId, orderId, reason, staffId }: { venueId: string; orderId: string; reason: string; staffId?: string },
  hecha: { order: { orderNumber: string }; items: unknown[]; compedAmount: number; recorte: { retiradas: Recorte['retiradas'] } },
  autorizadoPor?: string,
) => ({
  action: 'ORDER_COMPED',
  entity: 'Order',
  entityId: orderId,
  staffId,
  venueId,
  data: {
    reason: reason.trim(),
    items: hecha.items.length,
    amount: hecha.compedAmount,
    orderNumber: hecha.order.orderNumber,
    ...(hecha.recorte.retiradas.length > 0 ? { descuentosRetirados: hecha.recorte.retiradas } : {}),
    ...(autorizadoPor ? { autorizadoPor } : {}),
  },
})

/** Los renglones que nombra la lista de la caja: por su id del SERVIDOR o por la llave con que se enviaron sin red. */
const deLaLista = (lista: string[]) => ({ OR: [{ id: { in: lista } }, { externalId: { in: lista } }] })

const nuncaSeSeparo = async (tx: TxConReintento, venueId: string, orderId: string) =>
  (await tx.activityLog.count({
    where: { venueId, entity: 'Order', entityId: orderId, action: { in: ['ORDER_SPLIT', 'ORDER_SPLIT_BY_SEAT'] } },
  })) === 0

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): no queda nada pendiente en la lista de la caja; ¿porque ESTA cortesía ya había entrado? Sí, si algo de la
 * lista está regalado por este motivo y al separar no se llevaron nada suyo: todos siguen aquí (también un paquete, que no se regala) o la
 * cuenta nunca se separó.
 */
async function yaEntroConSuLista(tx: TxConReintento, p: { venueId: string; orderId: string; reason: string }, lista: string[]) {
  const quedan = await tx.orderItem.findMany({
    where: { orderId: p.orderId, ...deLaLista(lista) },
    select: { id: true, externalId: true, isCortesia: true, cortesiaReason: true },
    take: 2 * lista.length, // no recorta nada: cada uno casa a lo más con un `id` y con una llave de esta cuenta
  })
  return (
    quedan.some(r => r.isCortesia && (r.cortesiaReason === p.reason || r.cortesiaReason === p.reason.trim())) &&
    (lista.every(visto => quedan.some(r => r.id === visto || r.externalId === visto)) || (await nuncaSeSeparo(tx, p.venueId, p.orderId)))
  )
}

/**
 * Square's "Cortesía en la cuenta": comps EVERY not-yet-comped line of the
 * open order with one reason, then recomputes totals once. Same money guards
 * as the per-item comp.
 */
export async function compWholeOrderInTransaction(
  tx: TxConReintento,
  params: {
    venueId: string
    orderId: string
    reason: string
    staffId?: string
    captureBenefits?: boolean
    /**
     * hz:a3cf9914:D15: la cortesía que llega por la cola sin red regala SÓLO los renglones que la caja veía al darla (id del SERVIDOR o
     * `externalId` de lo enviado sin red), si siguen en la cuenta y sin cortesía; lo que otra caja agregó mientras tanto se cobra.
     * Sin la lista, todo lo que hay (botón, el `COMP_ORDER` de una app vieja, MCP y la ruta en línea).
     */
    soloRenglones?: string[]
    /**
     * Permisos 4e-5 (hz:1c2e2347:D7): la cortesía con la `autorizacion` de un gerente cubre TODO, pero sólo si la cuenta sigue en la
     * versión que vio y no regala más de `hastaCentavos`; se revisa también si la persona ya tiene el permiso. El PIN se gasta aquí, y la
     * bitácora se escribe aquí.
     */
    conPin?: CortesiaConPin
  },
) {
  const { venueId, orderId, reason, staffId, soloRenglones, conPin } = params

  if (!reason?.trim()) {
    throw new BadRequestError('reason es requerido para dar de cortesía')
  }
  if (conPin && ![conPin.version, conPin.hastaCentavos].every(esEntero)) {
    throw new AutorizacionNoSirveError('NO_SIRVE', conPin.autorizacion.llave)
  }

  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Orden no encontrada')
  // Permisos 4e-5 (hz:1c2e2347:D7): la misma petición otra vez (se perdió la respuesta): ya se dio, así que contesta la cuenta de hoy sin
  // escribir nada, aunque después haya cambiado o ya esté pagada. Si después se CANCELÓ, contesta el 400 de cuenta cancelada (lo da el
  // candado de arriba), que es verdad.
  if (conPin && (await pinGastadoEnSuLlave(tx, venueId, conPin.autorizacion))) {
    const { orderNumber, version, ...pesos } = await tx.order.findUniqueOrThrow({
      where: { id: orderId, venueId },
      select: { orderNumber: true, subtotal: true, discountAmount: true, serviceChargeAmount: true, total: true, version: true },
    })
    const totals = {
      subtotal: Number(pesos.subtotal),
      discountAmount: Number(pesos.discountAmount),
      serviceChargeAmount: Number(pesos.serviceChargeAmount),
      total: Number(pesos.total),
      version,
    }
    const recorte: Recorte = { recortadoPesos: 0, impuestoDevuelto: new Prisma.Decimal(0), retiradas: [] }
    return { order: { orderNumber }, items: [], compedAmount: 0, totals, recorte, yaHecha: true as const }
  }
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  const order = await tx.order.findUnique({
    where: { id: orderId, venueId },
    select: {
      id: true,
      paymentStatus: true,
      discountAmount: true,
      paidAmount: true,
      orderNumber: true,
      originSystem: true,
      version: true,
      total: true,
    },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cortesías')
  // D3 (Codex r1 #2, r2 #4): deciden los cobros registrados, no la cabecera (vales V7 la escriben en otra transacción; cuentas viejas
  // en PENDING con pagos; y un abono devuelto deja PARTIAL con pagado $0, que vuelve a dejar como en la TPV), y la terminal cobrando
  // esta cuenta (POS → TPV), bajo el mismo candado de la cuenta. Con cobros registrados, «primero devuelve el pago» («D»); la cuenta
  // cerrada o pagada sólo en el resumen sigue con «orden ya pagada», y las dos ANTES de preguntar por la terminal (Codex r7 #3): un
  // rechazo definitivo nunca sale como el 409 que deja la cola esperando.
  await rechazarCortesiaSiYaEstaPagada(tx, venueId, order)
  await rechazarQuitarConAbonoEnTx(tx, { venueId, orderId })
  // Permisos 4e-5 (hz:1c2e2347:D7): la cuenta ya no es la que vio el gerente. Bajo su candado y antes de escribir.
  if (conPin && order.version !== conPin.version) throw new AutorizacionNoSirveError('CUENTA_CAMBIO', conPin.autorizacion.llave)

  // hz:433063d4:D18: «Cortesía en la cuenta» salta el renglón del paquete (se cobra a su precio): el folio sigue debiéndolo.
  const items = await tx.orderItem.findMany({
    where: { orderId, isCortesia: false, creditPackId: null, ...(soloRenglones ? deLaLista(soloRenglones) : {}) },
    select: { id: true, total: true },
  })
  // hz:a3cf9914:D15: con la lista, «ninguno» = lo que veía la caja se quitó o ya se regaló. Sin código, para que la cola lo deje a la vista.
  if (items.length === 0 && soloRenglones) {
    const yaDada = await yaEntroConSuLista(tx, params, soloRenglones)
    throw new BadRequestError('Los productos de la cortesía ya no están en la cuenta', yaDada ? CUENTA_YA_DE_CORTESIA : undefined)
  }
  if (items.length === 0) {
    // hz:95925cb6:D15: ¿no quedaba nada porque ESTA cortesía ya entró (se perdió la respuesta)? El texto es el mismo; el código lo
    // distingue para la cola. La prueba es el motivo que la cortesía dejó en sus renglones, en su misma transacción (POS y TPV). No basta
    // cualquier renglón regalado, ni si a la cuenta le separaron productos: lo separado se sigue debiendo en el otro folio y nadie lo
    // regaló (Codex r1 #1, r2 #1 a #3). En la duda, el rechazo de siempre, que se ve.
    const yaDada =
      (await tx.orderItem.count({ where: { orderId, isCortesia: true, cortesiaReason: { in: [reason, reason.trim()] } } })) > 0 &&
      (await nuncaSeSeparo(tx, venueId, orderId))
    throw new BadRequestError('La cuenta no tiene productos por dar de cortesía', yaDada ? CUENTA_YA_DE_CORTESIA : undefined)
  }

  // R7-1 y P5, como en `compOrderItem`: conservar el resto de cabecera y retirar lo dirigido a los renglones ANTES de regalarlos.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  const recorte = await recortarDescuentosDeRenglones(tx, orderId, {
    renglones: items.map(i => i.id),
    venueId,
    staffId,
    captureBenefits: params.captureBenefits,
    seQuedanEnLaCuenta: true, // T-S: el renglón regalado sigue en la cuenta
  })

  const compedAmount = items.reduce((sum, i) => sum + Number(i.total), 0)
  for (const item of items) {
    await tx.orderItem.update({
      where: { id: item.id },
      data: { isCortesia: true, cortesiaReason: reason.trim(), total: 0, discountAmount: item.total, appliedDiscountId: null },
    })
  }

  const totals = await recalculateOrderTotals(
    orderId,
    Math.max(0, Number(order.discountAmount || 0) - recorte.recortadoPesos),
    Number(order.paidAmount || 0),
    tx,
  )

  let autorizadoPor: string | undefined
  if (conPin) {
    // Permisos 4e-5 (hz:1c2e2347:D7): la TPV cambia un descuento sin subir la versión, así que el tope es lo que de verdad se regaló.
    // Cualquier error de aquí en adelante revierte la cortesía entera, el gasto del PIN y su bitácora.
    if (aCentavos(order.total) - aCentavos(totals.total) > conPin.hastaCentavos) {
      throw new AutorizacionNoSirveError('CUENTA_CAMBIO', conPin.autorizacion.llave)
    }
    if (conPin.autorizacion.requerido) autorizadoPor = await exigirPinDeOperacionEnTx(tx, venueId, conPin.autorizacion)
    await tx.activityLog.create({ data: bitacoraDeLaCortesia(params, { order, items, compedAmount, recorte }, autorizadoPor) })
  }

  return { order, items, compedAmount, totals, recorte, autorizadoPor }
}

export async function compWholeOrder(params: {
  venueId: string
  orderId: string
  reason: string
  staffId?: string
  soloRenglones?: string[]
  conPin?: CortesiaConPin
}) {
  const { venueId, orderId, reason, conPin } = params

  const hecha = await withDeadlockRetry(tx => compWholeOrderInTransaction(tx, params), {
    etiqueta: 'compWholeOrder',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  const { items, compedAmount, totals } = hecha
  // Permisos 4e-5 (hz:1c2e2347:D7): la repetida no cambió nada, y con PIN la bitácora ya se escribió en la transacción.
  if (!hecha.yaHecha) avisarQueCambioLaCuenta(venueId, orderId)
  if (!conPin) void logAction(bitacoraDeLaCortesia(params, hecha))

  return { itemsComped: items.length, compedAmount, reason: reason.trim(), ...totals }
}

/**
 * Recomputes subtotal/total from the CURRENT item rows (comped lines contribute
 * 0) and re-derives percentage discounts, mirroring addItemsToOrder's recalc so
 * both paths agree on the order's money.
 *
 * `db` is the caller's transaction and is REQUIRED: the caller already holds this
 * Order's canonical lock in it (or created the Order privately in it) and passes
 * `paidAmount`/`fallbackDiscount` from that locked read. A standalone recalculation
 * could never make the caller's earlier child writes atomic with these totals.
 * Zero fallback deliberately drops an inline discount; comp and promotions pass the
 * inherited one.
 *
 * `propinaYaCobrada`: para una cuenta con abonos cuyo `paidAmount` ya trae propina (quitar un canje al regresar saldo, Codex r1; quitar un
 * descuento con abono, D6).
 * El `Order.total` que escribe un cobro la incluye (`computeOrderBalance`); sin esto, el total perdería la propina y el saldo quedaría corto.
 *
 * `puerta` (D3 «D»): quien BAJA la cuenta (quitar un cargo o un descuento, comensales, separar) pasa por la puerta común antes de
 * guardar (`alBajarElTotalEnTx`). «Antes» sale de la cabecera leída AL EMPEZAR, que todavía no refleja lo que el llamador movió en
 * renglones o filas; quien ya tocó la cabecera (el impuesto al quitar un descuento) lo calcula antes y lo pasa.
 */
export async function recalculateOrderTotals(
  orderId: string,
  fallbackDiscount: number,
  paidAmount: number,
  db: Prisma.TransactionClient,
  propinaYaCobrada = 0,
  puerta?: { venueId: string; antesSinPropina?: Prisma.Decimal },
) {
  const cabecera = puerta
    ? await db.order.findUnique({
        where: { id: orderId },
        select: {
          subtotal: true,
          discountAmount: true,
          serviceChargeAmount: true,
          contratoDePrecio: true,
          taxAmount: true,
          status: true,
          paymentStatus: true,
          paidAmount: true,
          tipAmount: true,
        },
      })
    : null
  const items = await db.orderItem.findMany({ where: { orderId }, select: RENGLON_PARA_REPARTO_SELECT })
  const newSubtotal = items.reduce((sum, i) => sum + Number(i.total), 0)
  const orderDiscounts = await db.orderDiscount.findMany({ where: { orderId } })
  // 🔴 MONEY (auditoría): las filas con appliedToItemIds son POR ARTÍCULO y se respetan; el valor es el DENORMALIZADO de la
  // fila, y las líneas de promoción quedan FUERA de la base de un % de cuenta (el combo ya trae su precio: $20 → $39.80).
  // B2: UNA regla para los recalculadores (`importesDeLasFilas`): % de cuenta sobre los renglones sin promoción, como
  // hoy; % dirigido con ámbito dentro de su ámbito (P1, Codex r2 N1). Repartos sincronizados en esta misma tx.
  const { montosRederivados, descuento } = importesDeLasFilas(items, orderDiscounts)
  let newDiscountAmount = descuento
  const sincronizado = await sincronizarRepartos(db, orderId, { renglones: items, filas: orderDiscounts, montosRederivados })
  if (orderDiscounts.length === 0 && fallbackDiscount > 0) {
    newDiscountAmount = fallbackDiscount
  }

  // Cobros por servicio: se calculan sobre la base YA descontada (lo que Square
  // hace) y SUMAN al total — es ingreso gravable del negocio, no propina.
  // La base y el % en `Prisma.Decimal`, con la MISMA regla que `baseDeCargos` + `recalcularCargosPorServicio`: la suma de
  // renglones llega en `Number` (25.02 + 25.33 = 50.349999999999994) y su 10 % daba 5.03 aquí y 5.04 por el otro camino
  // (Codex r3 #2 de «Anular producto»: quitar otro cargo bajaba el % un centavo sin cambiar la mercancía).
  const baseDec = baseDeCargos(newSubtotal, newDiscountAmount)
  const serviceCharges = await db.orderServiceCharge.findMany({ where: { orderId } })
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una parte de un cargo separado (trae `renglones`) cobra lo guardado de sus renglones (sin anulados ni cortesías) y, si es un %, lo de
  // los que llegaron después o ya no valen lo mismo; y lo guarda.
  const basePorRenglon = serviceCharges.some(sc => sc.renglones != null) ? baseDelCargo(items, sincronizado.repartos.values()) : {}
  let cargosDec = new Prisma.Decimal(0)
  for (const sc of serviceCharges) {
    const deCuenta = sc.type === 'PERCENTAGE' && sc.renglones == null
    const amountDec = deCuenta ? importeDeCargo(sc.type, sc.value, baseDec) : await guardarCargoPorRenglonesEnTx(db, sc, basePorRenglon)
    const amount = amountDec.toNumber()
    // Un % se re-calcula cuando cambia la cuenta; un monto fijo se respeta.
    if (deCuenta && !amountDec.equals(sc.amount)) {
      await db.orderServiceCharge.update({ where: { id: sc.id }, data: { amount } })
    }
    cargosDec = cargosDec.plus(amountDec)
  }
  const newServiceChargeAmount = cargosDec.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()

  // A check can never owe a negative amount: a FIXED_AMOUNT discount bigger
  // than the subtotal (catalog discount or loyalty redemption on a shrinking
  // check) would otherwise store a negative total and corrupt the corte.
  //
  // P12: más el IVA que va aparte, con la regla compartida. Se lee DESPUÉS de sincronizar: la sincronización pudo mover el
  // impuesto en esta misma transacción (y quitar un descuento desde el móvil lo devuelve antes de llamar aquí).
  const orden = await db.order.findUnique({ where: { id: orderId }, select: { contratoDePrecio: true, taxAmount: true, status: true } })
  const impuestoAparte = impuestoQueSeCobraAparte({
    contratoDePrecio: orden?.contratoDePrecio,
    taxAmount: orden?.taxAmount,
    status: orden?.status,
  }).toNumber()
  const newTotal = baseDec
    .plus(impuestoAparte)
    .plus(newServiceChargeAmount)
    .plus(propinaYaCobrada)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber()
  if (puerta && cabecera) {
    await alBajarElTotalEnTx(db, {
      venueId: puerta.venueId,
      orderId,
      cabecera,
      antesSinPropina: puerta.antesSinPropina ?? totalSinPropinaDeLaCabecera(cabecera),
      nuevoSinPropina: new Prisma.Decimal(newTotal).minus(propinaYaCobrada),
    })
  }
  const updated = await db.order.update({
    where: { id: orderId },
    data: {
      subtotal: newSubtotal,
      discountAmount: newDiscountAmount,
      serviceChargeAmount: newServiceChargeAmount,
      total: newTotal,
      remainingBalance: Math.max(0, newTotal - paidAmount),
      version: { increment: 1 },
    },
    select: { subtotal: true, discountAmount: true, serviceChargeAmount: true, total: true, version: true },
  })

  return {
    subtotal: Number(updated.subtotal),
    discountAmount: Number(updated.discountAmount),
    serviceChargeAmount: Number(updated.serviceChargeAmount),
    total: Number(updated.total),
    version: updated.version,
  }
}
