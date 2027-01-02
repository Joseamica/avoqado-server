/**
 * El cupón en una venta de caja (D5, 5-nov-2026). Antes ninguna puerta de creación ligaba la fila al cupón (`/mobile/orders` lo
 * perdía como descuento libre y `/tpv/with-items` sólo aceptaba descuentos del catálogo) y sólo el cobro de terminal lo contaba:
 * producción tenía 8 cupones activos y 0 canjes. Como en Square y Toast, se aplica al crear y se canjea al quedar pagada.
 */
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { validateCouponCode, type CouponValidationResult } from '../dashboard/coupon.dashboard.service'
import { calculateDiscountCents } from './discount.service'
import { apartadosDeCupones, PARTE_QUE_CUENTA, SIN_CANJE_DE_LA_APLICACION } from './aplicacionDelDescuento'

export const CUPON_CAMBIO_DE_VALOR = 'El cupón cambió de valor. Quítalo y vuelve a aplicarlo.'

/** Lo que ve la cajera. `validateCouponCode` conserva su inglés porque lo usan otras puertas que ya lo leen así. */
export function textoDeRechazoDeCupon(r: Pick<CouponValidationResult, 'errorCode' | 'limite' | 'horario'>): string {
  switch (r.errorCode) {
    case 'NOT_FOUND':
      return 'No encontramos ese código de cupón.'
    case 'INACTIVE':
      return 'Este cupón está inactivo.'
    case 'NOT_STARTED':
      return 'Este cupón todavía no está vigente.'
    case 'EXPIRED':
      return 'Este cupón ya venció.'
    case 'OUT_OF_SCHEDULE':
      return `Fuera de horario. Este cupón vale ${r.horario}.`
    case 'USAGE_LIMIT':
      return 'Este cupón ya alcanzó su límite de usos.'
    case 'MIN_PURCHASE':
      return `Este cupón pide una compra mínima de $${(r.limite ?? 0).toFixed(2)}.`
    case 'CUSTOMER_LIMIT':
      return `Este cliente ya usó este cupón ${r.limite ?? 1} ${r.limite === 1 ? 'vez' : 'veces'}.`
    case 'CUSTOMER_REQUIRED':
      return 'Este cupón es sólo para un grupo de clientes. Elige primero al cliente y vuelve a ponerlo.'
    case 'NOT_IN_CUSTOMER_GROUP':
      return 'Este cupón es sólo para un grupo de clientes y este cliente no está en él.'
    default:
      return 'Este cupón no es válido.'
  }
}

export interface CuponDeLaVenta {
  id: string
  code: string
  /** La fila COMPLETA del catálogo: de ella salen el monto, el tope y la fila de la orden. */
  discount: any
  /** La compra mínima que rige, para revisarla cuando la base sólo se conoce después (una venta con combos). */
  minimo: number | null
}

/**
 * ponytail: un cupón por producto o categoría (todo `scope` que no es `ORDER`) se rechaza en caja; repartirlo por renglón es otro
 * trabajo (5-nov: 0 en producción). Lo usan la venta nueva, la tienda y el cupón sobre una cuenta abierta de la TPV (D6, hz:518a5782).
 */
export const CUPON_DIRIGIDO_EN_CAJA = 'Este cupón sólo aplica a ciertos productos y todavía no se puede usar en caja.'

/**
 * Valida el cupón contra lo que vale la venta y lo devuelve, o lanza el 400 con el texto de la caja. `basePesos` es lo que queda
 * tras los descuentos de renglón: la misma base que el monto, para que el mínimo y la rebaja midan lo mismo. Sin base (la venta trae
 * combos que todavía no se arman) el mínimo lo revisa quien la conozca, con `minimo`.
 *
 * `yaPuesto` (hz:2eb4740a:D4): la caja y la terminal lo validaron al teclearlo y aquí ya cobran; su horario no lo rechaza. En la tienda en
 * línea lo pone la clienta al pedir.
 */
export async function cuponDeLaVenta(
  db: Prisma.TransactionClient,
  venueId: string,
  codigo: string,
  basePesos: number | undefined,
  customerId: string | null | undefined,
  opciones: { yaPuesto?: boolean } = {},
): Promise<CuponDeLaVenta> {
  const v = await validateCouponCode(venueId, codigo, basePesos, customerId ?? undefined, db, opciones)
  if (!v.valid || !v.coupon) throw new BadRequestError(textoDeRechazoDeCupon(v))
  if (v.coupon.discount.scope !== 'ORDER') throw new BadRequestError(CUPON_DIRIGIDO_EN_CAJA)
  const discount = await db.discount.findFirst({ where: { id: v.coupon.discount.id, venueId } })
  if (!discount) throw new BadRequestError(textoDeRechazoDeCupon({ errorCode: 'NOT_FOUND' }))
  return { id: v.coupon.id, code: v.coupon.code, discount, minimo: v.minimo ?? null }
}

/** En centavos enteros, como las apps: en pesos flotantes, 10 % de $21.35 daba $2.13 y la caja rebajaba $2.14. */
export function montoDelCupon(discount: any, basePesos: number): number {
  return calculateDiscountCents(discount, Math.round(basePesos * 100)) / 100
}

/** La fila de cuenta ya armada, ligada al cupón: el canje y el reporte la encuentran por `couponCodeId`. */
export function ligarCupon(
  fila: Prisma.OrderDiscountUncheckedCreateInput,
  cupon: CuponDeLaVenta,
): Prisma.OrderDiscountUncheckedCreateInput {
  return {
    ...fila,
    discountId: cupon.discount.id,
    couponCodeId: cupon.id,
    type: cupon.discount.type,
    value: cupon.discount.value,
    name: `${cupon.discount.name} (${cupon.code})`,
    isManual: false,
  }
}

/**
 * Un uso apartado: una venta viva que trae el cupón y todavía no tiene canje, esté pagada o no (Codex r2 #2: al quedar pagada sale de
 * «sin cobrar» antes de que el canje suba el contador). Una pagada cuyo canje se perdió sigue apartando hasta que el barrido la cuenta.
 */
const APARTADO = { status: { notIn: ['CANCELLED', 'DELETED'] }, couponRedemption: { is: null } } satisfies Prisma.OrderWhereInput

/**
 * El candado es del DESCUENTO (Codex r2 #1): sus límites los comparten todos sus códigos. Lo toman apartar y canjear, y la tienda
 * híbrida (S10) lo toma PRIMERO al crear un folio con cupón (rango 5 de «Orden de candados de la parte 2»).
 */
export async function bloquearDescuentoDelCupon(tx: TxConReintento, discountId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`avoqado:cupon-descuento:v1:${discountId}`}, 0))::text`)
}

/**
 * 🔴 El último uso no se gasta dos veces (Codex r1 #1, r2 #1 y #2). Validar y canjear van separados (se canjea al cobrar), así que dos
 * cajas podían crear dos ventas con el último uso y cobrar las dos. Aquí, en la transacción que crea la venta y bajo el candado del
 * descuento, cuentan los canjes MÁS los usos apartados. Una venta abandonada lo aparta hasta que se cancela, como un apartado de Square.
 * El canje nunca rechaza: para entonces el dinero ya se cobró con la rebaja.
 *
 * Tienda híbrida (S10, R9/R9'): la cotización es una vista previa y no aparta nada compartido: `conCandado: false` lee los límites sin
 * el candado del descuento, y `usosPropios` son los usos de ese descuento que la MISMA transacción ya hizo sin escribir su contador (el
 * motor en simulación); se suman a `currentUses` como los habría sumado el contador. El default es el de la caja.
 */
export async function apartarCupon(
  tx: TxConReintento,
  venueId: string,
  cupon: CuponDeLaVenta,
  customerId: string | null | undefined,
  opciones: { conCandado?: boolean; usosPropios?: number } = {},
): Promise<void> {
  if (opciones.conCandado !== false) await bloquearDescuentoDelCupon(tx, cupon.discount.id)
  const usosPropios = opciones.usosPropios ?? 0
  const fresco = await tx.couponCode.findFirst({
    where: { id: cupon.id, discount: { venueId } },
    select: {
      currentUses: true,
      maxUses: true,
      maxUsesPerCustomer: true,
      discount: { select: { id: true, currentUses: true, maxTotalUses: true, maxUsesPerCustomer: true } },
    },
  })
  if (!fresco) throw new BadRequestError(textoDeRechazoDeCupon({ errorCode: 'NOT_FOUND' }))
  const agotado = () => new BadRequestError(textoDeRechazoDeCupon({ errorCode: 'USAGE_LIMIT' }))
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Los apartados se cuentan una vez por aplicación (una cuenta separada en dos aparta UNO) y sin canje de esa aplicación.
  if (fresco.maxUses != null) {
    const apartados = await apartadosDeCupones(tx, venueId, { couponCodeId: cupon.id })
    if (fresco.currentUses + apartados >= fresco.maxUses) throw agotado()
  }
  if (fresco.discount.maxTotalUses != null) {
    const apartados = await apartadosDeCupones(tx, venueId, { discountId: fresco.discount.id })
    if (fresco.discount.currentUses + usosPropios + apartados >= fresco.discount.maxTotalUses) throw agotado()
  }
  const porCliente = fresco.maxUsesPerCustomer ?? fresco.discount.maxUsesPerCustomer
  if (porCliente != null && customerId) {
    const delCupon = fresco.maxUsesPerCustomer != null ? { couponCodeId: cupon.id } : { couponCode: { discountId: fresco.discount.id } }
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // Los canjes ya son uno por aplicación y de su beneficiaria. Los apartados de sus cuentas sin separar se cuentan como siempre; los de
    // una aplicación separada, una vez y a su beneficiaria, no a la clienta que hoy trae la cuenta.
    const [canjes, apartados, separados] = await Promise.all([
      tx.couponRedemption.count({ where: { ...delCupon, customerId } }),
      tx.orderDiscount.count({ where: { ...delCupon, aplicacionId: null, order: { venueId, customerId, ...APARTADO } } }),
      apartadosDeCupones(
        tx,
        venueId,
        fresco.maxUsesPerCustomer != null ? { couponCodeId: cupon.id } : { discountId: fresco.discount.id },
        customerId,
      ),
    ])
    if (canjes + apartados + separados >= porCliente)
      throw new BadRequestError(textoDeRechazoDeCupon({ errorCode: 'CUSTOMER_LIMIT', limite: porCliente }))
  }
}

/**
 * El canje en la transacción de quien llama: el registro y los dos contadores juntos, bajo el candado del descuento. Devuelve el canje
 * (el nuevo, o el que ya tenía la aplicación).
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 * Con `aplicacionId` (la cuenta se separó): si esa aplicación ya tiene canje (la otra parte ya se cobró, o se canjeó antes de separar) no
 * hace nada: un canje por aplicación. Si no, el canje lleva la aplicación y quien llama pasa la clienta beneficiaria.
 */
export async function canjearCuponEnTx(
  tx: TxConReintento,
  c: {
    orderId: string
    couponCodeId: string
    discountId: string
    customerId: string | null
    amountSaved: Prisma.Decimal | number
    aplicacionId?: string | null
  },
): Promise<{ id: string; nuevo: boolean }> {
  await bloquearDescuentoDelCupon(tx, c.discountId)
  if (c.aplicacionId) {
    const ya = await tx.couponRedemption.findFirst({
      where: { OR: [{ aplicacionId: c.aplicacionId }, { orderId: c.orderId }] },
      select: { id: true },
    })
    if (ya) return { id: ya.id, nuevo: false }
  }
  const canje = await tx.couponRedemption.create({
    data: {
      couponCodeId: c.couponCodeId,
      orderId: c.orderId,
      customerId: c.customerId,
      amountSaved: c.amountSaved,
      // La hora del canje es la de DESPUÉS del candado (como el canje del panel), no la de quien esperaba.
      redeemedAt: new Date(),
      ...(c.aplicacionId ? { aplicacionId: c.aplicacionId } : {}),
    },
    select: { id: true },
  })
  await tx.couponCode.update({ where: { id: c.couponCodeId }, data: { currentUses: { increment: 1 } } })
  await tx.discount.update({ where: { id: c.discountId }, data: { currentUses: { increment: 1 } } })
  return { id: canje.id, nuevo: true }
}

/**
 * El canje: cuenta el cupón cuando la venta quedó PAGADA, nunca en un abono. Idempotente por `CouponRedemption.orderId` (único):
 * un segundo paso del cierre no cuenta otra vez, y un cierre simultáneo pierde en el índice sin lanzar.
 */
export async function finalizeCouponsForOrder(venueId: string, orderId: string): Promise<void> {
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Sólo una parte que cuenta (una en $0 no confirma el uso); el canje es de su aplicación y de su beneficiaria.
  const [fila] = await prisma.orderDiscount.findMany({
    where: { orderId, couponCodeId: { not: null }, OR: [{ aplicacionId: null }, { amount: { gt: 0 } }] },
    include: { couponCode: { select: { id: true, code: true, discountId: true } } },
    orderBy: { id: 'asc' },
    take: 1,
  })
  if (!fila?.couponCode) return

  const order = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { customerId: true, paymentStatus: true } })
  if (order?.paymentStatus !== 'PAID') return
  if (await prisma.couponRedemption.findUnique({ where: { orderId } })) return

  const { id: couponCodeId, code, discountId } = fila.couponCode
  try {
    await withDeadlockRetry(
      tx =>
        canjearCuponEnTx(tx, {
          orderId,
          couponCodeId,
          discountId,
          customerId: fila.aplicacionId ? fila.beneficiarioCustomerId : order.customerId,
          amountSaved: fila.amount,
          aplicacionId: fila.aplicacionId,
        }),
      { etiqueta: 'finalizeCouponsForOrder' },
    )
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return
    throw error
  }
  logger.info('✅ Cupón canjeado al quedar pagada la venta', { orderId, venueId, couponCode: code, amountSaved: fila.amount.toString() })
}

/**
 * La red de los canjes que se perdieron (Codex r2 #3): una venta PAGADA con cupón y sin canje (el proceso murió tras cobrar, o un camino
 * sin efecto durable falló). La corre el barrido de lealtad, que ya recupera el trabajo de las ventas pagadas.
 * ponytail: lote fijo y en orden de id; si un día se atoran más de `limite` filas que siempre fallan, las nuevas esperan (subir el lote).
 */
export async function barrerCuponesSinCanje(limite = 25): Promise<number> {
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Sólo partes que cuentan y sin canje de su aplicación: la otra parte cobrada de una aplicación ya canjeada no es «sin canje».
  const filas = await retry(
    () =>
      prisma.$queryRaw<Array<{ orderId: string; venueId: string }>>`
        SELECT DISTINCT od."orderId" AS "orderId", o."venueId" AS "venueId"
        FROM "OrderDiscount" od
        JOIN "Order" o ON o.id = od."orderId"
        WHERE od."couponCodeId" IS NOT NULL AND o."paymentStatus"::text = 'PAID' AND ${PARTE_QUE_CUENTA} AND ${SIN_CANJE_DE_LA_APLICACION}
        ORDER BY od."orderId" ASC
        LIMIT ${limite}`,
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cupones-sin-canje.find' },
  )
  let contados = 0
  for (const f of filas ?? []) {
    try {
      await finalizeCouponsForOrder(f.venueId, f.orderId)
      contados++
    } catch (error) {
      logger.error('⚠️ El barrido no pudo canjear el cupón de una venta pagada', { orderId: f.orderId, error: (error as Error).message })
    }
  }
  if (contados > 0) logger.warn('🎟️ El barrido canjeó cupones de ventas pagadas que se habían quedado sin contar', { contados })
  return contados
}
