/**
 * hz:a5bfc2b4:D1 · los créditos de paquete que paga un pedido de la tienda en línea: cuáles valen, gastarlos al PEDIR y regresarlos si el
 * pedido muere sin pagarse. Sin reserva de por medio: el origen de cada movimiento es la cuenta (`orderId`) o el pedido guardado que todavía
 * no lo es (`guardadoId`).
 */
import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { cubreElProducto, OTRAS_IDS, OTRAS_NOMBRES, saldosQueCubren } from '@/services/credits/coberturaDelSaldo'
import { CREDIT_UNLIMITED_LEAVES_OUT, exigirPeriodo } from '@/services/credits/ilimitado'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { bloquearSaldosYComprasPorId, zonaDelNegocio } from '@/services/reservation/creditRedemption.service'
import type { TxConReintento } from '@/utils/serializableRetry'

export const NOTA_CON_PAQUETE = 'Pagado con paquete'

/**
 * ¿Es la parte de un renglón que pagó un paquete? La marca exacta que escribe `crearCuentaDelPedidoEnTx` en SU cuenta, y en $0: un producto
 * normal de $0 (de la caja, la terminal o la misma tienda) no lo es.
 */
export const pagadoConPaquete = (
  cuenta: { externalId: string | null },
  renglon: { externalId: string | null; sequence: number; unitPrice: Prisma.Decimal | number },
): boolean => !!cuenta.externalId && renglon.externalId === `${cuenta.externalId}-${renglon.sequence}p` && Number(renglon.unitPrice) === 0

/**
 * Un renglón del carrito, en las partes en que se guarda y se ve: lo que pagó su paquete, con su nota, y lo demás. Sin paquete, una sola: el
 * renglón de siempre. La cuenta del pedido y la lista de la caja (cuando todavía no hay cuenta) parten aquí.
 */
export const partesDelRenglon = (r: { quantity: number; conPaquete?: number; note?: string | null }) => {
  const cubiertas = r.conPaquete ?? 0
  return [
    { cubierta: true, quantity: cubiertas, note: [NOTA_CON_PAQUETE, r.note].filter(Boolean).join(' · ') },
    { cubierta: false, quantity: r.quantity - cubiertas, note: r.note ?? null },
  ].filter(parte => parte.quantity > 0)
}

export type RenglonPorCubrir = { lineIndex: number; productId: string; unidades: number }
export type SaldoParaPedir = {
  id: string
  creditPackPurchaseId: string
  productId: string
  alsoCovers: { productId: string }[]
  remainingQuantity: number
  expiresAt: Date | null
  purchasedAt: Date
}
export type Gasto = { lineIndex: number; balanceId: string; unidades: number }
export type OrigenDelGasto = { orderId: string } | { guardadoId: string }

/** Ya no alcanza. NO es AppError: el pedido se deshace y ella ve el precio nuevo, no un 400 cualquiera (diseño §10.2). */
export class PaqueteNoAlcanza extends Error {
  name = 'PaqueteNoAlcanza'
  constructor() {
    super('El paquete ya no alcanza para este pedido.')
  }
}

/**
 * Qué crédito paga cada unidad. Renglones en su orden; saldos por vencimiento (los que no vencen, al final), compra más vieja e id. Lo que no
 * alcanza no sale.
 * ponytail: es voraz. Con saldos «para varias» puede dejar sin cubrir algo que otro acomodo cubriría; ella ve ese precio antes de pedir.
 */
export function repartir(renglones: RenglonPorCubrir[], saldos: SaldoParaPedir[]): Gasto[] {
  const enTurno = saldos
    .map(s => ({ ...s, vence: s.expiresAt?.getTime() ?? Infinity }))
    // `Infinity - Infinity` es NaN: dos que no vencen se comparan como iguales.
    .sort((a, b) => (a.vence === b.vence ? 0 : a.vence - b.vence) || +a.purchasedAt - +b.purchasedAt || (a.id < b.id ? -1 : 1))
  const gastos: Gasto[] = []
  for (const { lineIndex, productId, unidades } of renglones) {
    let faltan = unidades
    for (const saldo of enTurno) {
      const toma = cubreElProducto(saldo, productId) ? Math.min(faltan, saldo.remainingQuantity) : 0
      if (toma <= 0) continue
      saldo.remainingQuantity -= toma
      faltan -= toma
      gastos.push({ lineIndex, balanceId: saldo.id, unidades: toma })
    }
  }
  return gastos
}

/**
 * Los saldos que HOY pagan alguno de esos productos en la tienda. Es el único filtro: cotizar, el borrador de tarjeta y gastar preguntan aquí.
 * `aceptan` = los productos que se pagan con créditos. Un saldo «para varias» sale si paga ALGUNO, así que quien reparte quita antes los
 * renglones que no estén en `aceptan`.
 */
export async function saldosParaPedir(
  db: Prisma.TransactionClient,
  { venueId, customerId, productIds, ahora }: { venueId: string; customerId: string; productIds: string[]; ahora: Date },
): Promise<{ saldos: SaldoParaPedir[]; aceptan: Set<string> }> {
  const productos = await db.product.findMany({
    where: { id: { in: productIds }, venueId, allowCreditRedemption: true },
    select: { id: true },
    take: productIds.length,
  })
  const aceptan = new Set(productos.map(p => p.id))
  if (aceptan.size === 0) return { saldos: [], aceptan }

  const filas = await db.creditItemBalance.findMany({
    where: {
      unlimited: false,
      remainingQuantity: { gt: 0 },
      creditPackPurchase: {
        venueId,
        customerId,
        status: CreditPurchaseStatus.ACTIVE,
        OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }],
      },
      ...saldosQueCubren([...aceptan]),
    },
    select: {
      id: true,
      creditPackPurchaseId: true,
      productId: true,
      remainingQuantity: true,
      ...OTRAS_IDS,
      creditPackPurchase: { select: { expiresAt: true, purchasedAt: true, daysFromFirstClass: true } },
    },
    // El orden de `repartir`: si alguien pasara del tope, quedan los que se gastan primero.
    orderBy: [
      { creditPackPurchase: { expiresAt: { sort: 'asc', nulls: 'last' } } },
      { creditPackPurchase: { purchasedAt: 'asc' } },
      { id: 'asc' },
    ],
    take: 200,
  })

  // Un paquete con «Ilimitado» que cuenta desde la primera clase no se usa si empezar a contarlo hoy dejaría fuera una clase ya reservada.
  const desdeLaPrimera = new Set(filas.filter(f => f.creditPackPurchase.daysFromFirstClass).map(f => f.creditPackPurchaseId))
  if (desdeLaPrimera.size) {
    const timezone = await zonaDelNegocio(db, venueId)
    for (const purchaseId of desdeLaPrimera) {
      const cabe = await exigirPeriodo(db, { purchaseId, startsAt: ahora, timezone }).then(
        () => true,
        (error: unknown) => {
          if (error instanceof BadRequestError && error.code === CREDIT_UNLIMITED_LEAVES_OUT) return false
          throw error
        },
      )
      if (cabe) desdeLaPrimera.delete(purchaseId)
    }
  }

  return {
    saldos: filas
      .filter(f => !desdeLaPrimera.has(f.creditPackPurchaseId))
      .map(({ creditPackPurchase: { expiresAt, purchasedAt }, ...saldo }) => ({ ...saldo, expiresAt, purchasedAt })),
    aceptan,
  }
}

/**
 * Gasta TODOS los renglones o ninguno (`PaqueteNoAlcanza`, sin haber escrito nada). Candados: saldos y luego compras, por id, como los demás
 * canjes; se toman sobre todos los candidatos y se vuelve a preguntar con ellos en la mano, porque otro celular o la caja pudieron gastarlos.
 */
export async function gastarPaqueteEnTx(
  tx: TxConReintento,
  i: { venueId: string; customerId: string | null; origen: OrigenDelGasto; folio: string; renglones: RenglonPorCubrir[]; ahora: Date },
): Promise<void> {
  const { venueId, customerId, renglones, ahora } = i
  if (renglones.length === 0) return
  if (!customerId) throw new PaqueteNoAlcanza()
  const pregunta = { venueId, customerId, productIds: [...new Set(renglones.map(r => r.productId))], ahora }

  const candidatos = (await saldosParaPedir(tx, pregunta)).saldos.map(s => s.id)
  await bloquearSaldosYComprasPorId(tx, candidatos)
  const { saldos, aceptan } = await saldosParaPedir(tx, pregunta)
  // Uno que apareció mientras esperaba no está bajo candado: no se gasta.
  const bajoCandado = saldos.filter(s => candidatos.includes(s.id))
  const gastos = repartir(
    renglones.filter(r => aceptan.has(r.productId)),
    bajoCandado,
  )
  // `repartir` nunca da de más a un renglón: si la suma cuadra, cada uno quedó completo.
  const suma = (xs: { unidades: number }[]) => xs.reduce((n, x) => n + x.unidades, 0)
  if (suma(gastos) !== suma(renglones)) throw new PaqueteNoAlcanza()

  const compras = new Set<string>()
  for (const { id, creditPackPurchaseId } of bajoCandado) {
    const unidades = suma(gastos.filter(g => g.balanceId === id))
    if (!unidades) continue
    compras.add(creditPackPurchaseId)
    await tx.creditItemBalance.update({ where: { id }, data: { remainingQuantity: { decrement: unidades } } })
    await tx.creditTransaction.create({
      data: {
        venueId,
        customerId,
        creditPackPurchaseId,
        creditItemBalanceId: id,
        type: 'REDEEM',
        quantity: -unidades,
        ...i.origen,
        reason: `Pedido en línea ${i.folio}`,
      },
    })
  }
  await tx.creditPackPurchase.updateMany({
    where: { id: { in: [...compras] }, itemBalances: { none: { remainingQuantity: { gt: 0 } } } },
    data: { status: CreditPurchaseStatus.EXHAUSTED },
  })
  await recalcularVigencia(tx, [...compras])
}

/**
 * Los movimientos de una cuenta: los suyos y los del pedido guardado del que nació. El guardado se lee aparte y no con un `OR` a través de la
 * relación: ése no usa índices y recorría todos los guardados en cada folio que se cancela, o que la caja mueve con la cuenta bloqueada.
 */
export async function movimientosDeLaCuenta(
  db: Pick<Prisma.TransactionClient, 'onlineOrderGuardado'>,
  orderId: string,
): Promise<Prisma.CreditTransactionWhereInput> {
  const guardado = await db.onlineOrderGuardado.findUnique({ where: { orderId }, select: { id: true } })
  return guardado ? { OR: [{ orderId }, { guardadoId: guardado.id }] } : { orderId }
}

/** Lo que esa cuenta gastó y no ha regresado: el NETO por saldo y origen. */
const netoGastado = (
  db: Pick<Prisma.TransactionClient, 'creditTransaction'>,
  venueId: string,
  origen: Prisma.CreditTransactionWhereInput,
) =>
  db.creditTransaction.groupBy({
    by: ['creditItemBalanceId', 'creditPackPurchaseId', 'orderId', 'guardadoId'],
    where: { venueId, type: { in: ['REDEEM', 'REFUND'] }, ...origen },
    _sum: { quantity: true },
    having: { quantity: { _sum: { lt: 0 } } },
  })

/** ¿Esa cuenta tiene créditos gastados que podrían regresar? La misma cuenta que `regresarPaqueteEnTx`, sin candados: sólo para decirlo. */
export async function gastoCreditosDePaquete(db: Prisma.TransactionClient, venueId: string, orderId: string): Promise<boolean> {
  const compras = (await netoGastado(db, venueId, await movimientosDeLaCuenta(db, orderId))).map(p => p.creditPackPurchaseId)
  return (
    compras.length > 0 &&
    (await db.creditPackPurchase.count({ where: { id: { in: compras }, status: { not: CreditPurchaseStatus.REFUNDED } } })) > 0
  )
}

/** Lo que regresaría `regresarPaqueteEnTx`, sin candados: de cada saldo, cuántas unidades y de qué clases (hz:39ee10e9:D9). */
export async function creditosPorRegresar(
  db: Prisma.TransactionClient,
  { venueId, orderId }: { venueId: string; orderId: string },
): Promise<{ balanceId: string; unidades: number; clases: string[] }[]> {
  const gastado = new Map<string, number>()
  for (const { creditItemBalanceId: id, _sum } of await netoGastado(db, venueId, await movimientosDeLaCuenta(db, orderId)))
    gastado.set(id, (gastado.get(id) ?? 0) - _sum.quantity!)
  if (gastado.size === 0) return []
  const saldos = await db.creditItemBalance.findMany({
    where: { id: { in: [...gastado.keys()] }, creditPackPurchase: { venueId, status: { not: CreditPurchaseStatus.REFUNDED } } },
    select: { id: true, product: { select: { name: true } }, ...OTRAS_NOMBRES },
    orderBy: { id: 'asc' },
    take: gastado.size,
  })
  return saldos.map(s => ({
    balanceId: s.id,
    unidades: gastado.get(s.id)!,
    clases: [s.product.name, ...s.alsoCovers.map(o => o.product.name)],
  }))
}

/**
 * Regresa lo que gastó ese pedido y todavía no ha regresado; devuelve cuántas unidades. Con `orderId` encuentra también lo que gastó el pedido
 * guardado del que nació la cuenta. Repetirlo no hace nada: se regresa el NETO, vuelto a leer bajo candado. `porque` termina el motivo del
 * historial: uno ya pagado que no se entregó y se devolvió completo también regresa su crédito. El folio de una cuenta, si no viene, se lee
 * sólo cuando hay algo que regresar.
 */
export async function regresarPaqueteEnTx(
  tx: TxConReintento,
  i: { venueId: string; porque?: 'no se pagó' | 'se devolvió' } & (
    | { orderId: string; folio?: string }
    | { guardadoId: string; folio: string }
  ),
): Promise<number> {
  const { venueId, porque = 'no se pagó' } = i
  const origen = 'orderId' in i ? await movimientosDeLaCuenta(tx, i.orderId) : { guardadoId: i.guardadoId }
  const pendientes = () => netoGastado(tx, venueId, origen)

  const compras = await bloquearSaldosYComprasPorId(
    tx,
    (await pendientes()).map(p => p.creditItemBalanceId),
  )
  // Lo devuelto nunca vuelve a tener créditos (hz:433063d4:D18): ese dinero ya se le regresó.
  const viva = new Set(compras.filter(c => c.status !== CreditPurchaseStatus.REFUNDED).map(c => c.id))
  if (viva.size === 0) return 0
  const folio =
    'orderId' in i
      ? (i.folio ?? (await tx.order.findFirstOrThrow({ where: { id: i.orderId, venueId }, select: { orderNumber: true } })).orderNumber)
      : i.folio

  let regresadas = 0
  const recibieron = new Set<string>()
  for (const { _sum, creditItemBalanceId, creditPackPurchaseId, orderId, guardadoId } of await pendientes()) {
    if (!viva.has(creditPackPurchaseId)) continue
    const unidades = -_sum.quantity!
    // La clienta se lee de la compra: su ficha pudo juntarse con otra desde que pidió.
    const { creditPackPurchase } = await tx.creditItemBalance.update({
      where: { id: creditItemBalanceId },
      data: { remainingQuantity: { increment: unidades } },
      select: { creditPackPurchase: { select: { customerId: true } } },
    })
    await tx.creditTransaction.create({
      data: {
        venueId,
        customerId: creditPackPurchase.customerId,
        creditPackPurchaseId,
        creditItemBalanceId,
        type: 'REFUND',
        quantity: unidades,
        // El MISMO origen de su gasto: así se cancelan entre sí, y un paquete que cuenta desde el primer uso no queda empezado.
        orderId,
        guardadoId,
        reason: `Pedido en línea ${folio}: ${porque}`,
      },
    })
    regresadas += unidades
    recibieron.add(creditPackPurchaseId)
  }
  // Sólo las que recibieron: si otra cancelación ya lo regresó y la caja lo canjeó mientras ésta esperaba, esa compra sigue agotada.
  await tx.creditPackPurchase.updateMany({
    where: { id: { in: [...recibieron] }, status: CreditPurchaseStatus.EXHAUSTED },
    data: { status: CreditPurchaseStatus.ACTIVE },
  })
  await recalcularVigencia(tx, [...recibieron])
  return regresadas
}
