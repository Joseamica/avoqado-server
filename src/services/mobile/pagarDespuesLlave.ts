/**
 * D9 (tablero hz:fa2343a0:D9): «cerrar la llave» de una «Pagar después».
 *
 * Cuando el SERVIDOR rechaza el REENVÍO de una «Pagar después» (por ejemplo, el producto se apagó mientras el POS estaba sin red),
 * el POS quiere devolver la venta a «Carritos guardados». Sólo es seguro si la cuenta NO existe y nunca va a existir: un envío
 * anterior pudo crearla y perder la respuesta (un 403 del permiso llega ANTES de buscar la cuenta por su llave; D3, Codex r4), o
 * todavía estar en vuelo. Por eso el POS no adivina: pide `release` y el SERVIDOR, bajo el MISMO candado con que
 * `crearVentaDeMostradorEnTx` busca la cuenta por su llave, o la encuentra o deja la llave cerrada (`OrderKeyRelease`). Una creación
 * que llegue después con esa llave da 409 `ORDER_KEY_RELEASED`. El candado ordena las dos operaciones: la segunda ve lo que hizo la
 * primera (Codex plan r1 #1).
 *
 * La llave `pay-later:` es SÓLO de este circuito (ANDROID e iOS, por `/mobile`): las otras entradas que aceptan una llave de la app
 * (TPV y la sincronización de SoftRestaurant) la rechazan, igual que `exchange:` (Codex plan r2 #1).
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { juntadaCon } from '@/services/shared/cuentaUnida'
import { duenoDeLaCuenta } from '@/services/shared/porCobrar'
import { dejarComoPagarDespues } from '@/services/shared/ventaDeCobrar'

type Tx = Prisma.TransactionClient

/** La llave de una «Pagar después» de ANDROID e iOS: `pay-later:<uuid>`. */
export const PREFIJO_DE_PAGAR_DESPUES = 'pay-later:'
const LARGO_MAXIMO = 128
/**
 * hz:ca384958:D3: la llave del alta de una venta de mostrador de ANDROID e iOS (un uuid, sin prefijo). La caja la cierra cuando la
 * cajera cancela un cobro en efectivo con premio combo cuyo alta se quedó sin respuesta. Sólo esta forma: las llaves de otros
 * circuitos (`exchange:`, `giftpay:`, `maquina-…` de la máquina de efectivo, que ya tiene el dinero) nunca se cierran desde aquí.
 */
const LLAVE_DEL_ALTA = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** EL candado de la llave de una cuenta de `/mobile`: crear la cuenta y cerrar su llave toman este mismo. */
export function candadoDeLaLlave(venueId: string, externalId: string): Prisma.Sql {
  return Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`avoqado:order-mobile-external:v1:${venueId}:${externalId}`}, 0))::text`
}

/** Para las entradas que NO son `/mobile`: una llave de «Pagar después» no se acepta ahí. */
export function rechazarLlaveDePagarDespues(externalId: string | null | undefined): void {
  if (externalId?.trim().startsWith(PREFIJO_DE_PAGAR_DESPUES))
    throw new BadRequestError('Ese identificador de cuenta está reservado para «Pagar después».')
}

/** Dentro del candado de la llave: si el POS ya la cerró, la cuenta no se crea. */
export async function rechazarSiLaLlaveSeCerroEnTx(tx: Tx, venueId: string, externalId: string): Promise<void> {
  const cerrada = await tx.orderKeyRelease.findUnique({
    where: { venueId_externalId: { venueId, externalId } },
    select: { id: true },
  })
  if (cerrada) {
    throw new ConflictError('Esta venta ya regresó a «Carritos guardados» en el aparato: cóbrala desde ahí.', 'ORDER_KEY_RELEASED')
  }
}

/** De quién es la venta que ya existía, cuando no es del cliente que la caja manda ahora. */
export type DeOtroCliente = { name: string | null; orderNumber: string }

/**
 * hz:f240839f:D14 (Codex r3 a r5): la caja perdió la respuesta, cambió de cliente y reintenta con la misma llave. La deuda sigue siendo
 * del primero. Lo compara el SERVIDOR porque sabe quién debe (`duenoDeLaCuenta`) y porque el cliente mandado ya pasó por
 * `fichaJuntadaEnCuerpo`. null = es del mismo, o la caja no mandó cliente.
 */
export async function deOtroCliente(
  db: Pick<Tx, 'order' | 'customer'>,
  orderId: string,
  customerId: string | null | undefined,
): Promise<DeOtroCliente | null> {
  const mandado = customerId?.trim()
  if (!mandado) return null
  const orden = await db.order.findUnique({
    where: { id: orderId },
    select: { orderNumber: true, customerId: true, orderCustomers: { select: { customerId: true, isPrimary: true } } },
  })
  const dueno = orden && duenoDeLaCuenta(orden)
  if (!orden || dueno === mandado) return null
  const ficha = dueno ? await db.customer.findUnique({ where: { id: dueno }, select: { firstName: true, lastName: true } }) : null
  return { name: [ficha?.firstName, ficha?.lastName].filter(Boolean).join(' ') || null, orderNumber: orden.orderNumber }
}

/** Cómo está AHORA la cuenta que la terminal dejó en «Pagar después» y que ya existía. */
export type ComoQuedoElFiado = {
  status: string
  paymentStatus: string
  total: number
  /** Lo que vale la venta, sin la propina que otra caja ya cobró (`total` sí la trae). */
  saleTotal: number
  /** false: nunca quedó como fiado (nació «para cobrar» y ya traía dinero, o la cancelaron antes): no sale en «Cuentas por cobrar». */
  payLater: boolean
  /** Se juntó con otra: su deuda vive allá, aunque ésta diga CANCELLED. */
  juntadaCon?: { orderId: string; orderNumber: string }
}

/**
 * hz:ec8ddb18:D3 (Codex código r1 #1, #5 y #7): la deja como fiado si todavía se puede y la LEE DESPUÉS. Lo que se leyó antes puede ya no ser
 * cierto (la cancelaron, la cobraron) y la terminal borra su copia con esta respuesta. La comparten `/mobile/…/orders` y cerrar su llave.
 */
export async function dejarloComoFiado(db: Pick<Tx, 'order'>, venueId: string, orderId: string): Promise<ComoQuedoElFiado> {
  await dejarComoPagarDespues(db, venueId, orderId)
  const orden = await db.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { status: true, paymentStatus: true, total: true, tipAmount: true, payLater: true, mergedIntoOrderId: true },
  })
  const junta = await juntadaCon(db, venueId, orden.mergedIntoOrderId)
  return {
    status: orden.status,
    paymentStatus: orden.paymentStatus,
    total: Number(orden.total),
    saleTotal: orden.total.minus(orden.tipAmount).toNumber(),
    payLater: orden.payLater !== false,
    ...(junta ? { juntadaCon: junta } : {}),
  }
}

type CuentaDeLaLlave = { id: string; total: number; status: string; paymentStatus: string; otherCustomer?: DeOtroCliente }

export type ResultadoDeCerrarLaLlave = { released: true } | { released: false; order: CuentaDeLaLlave & Partial<ComoQuedoElFiado> }

/**
 * Cierra la llave si su cuenta no existe (idempotente); si existe, la devuelve sin cerrar nada. [pagarDespues] (hz:ec8ddb18:D3): quien
 * pregunta la dejó en «Pagar después»; si la venta había nacido «para cobrar», queda como fiado (`dejarloComoFiado`).
 */
export async function liberarLlaveDePagarDespues(
  venueId: string,
  externalId: string,
  staffId: string | null,
  customerId?: string | null,
  pagarDespues = false,
): Promise<ResultadoDeCerrarLaLlave> {
  const llave = externalId.trim()
  const dePagarDespues = llave.startsWith(PREFIJO_DE_PAGAR_DESPUES) && llave.length <= LARGO_MAXIMO
  if (!dePagarDespues && !LLAVE_DEL_ALTA.test(llave)) {
    throw new BadRequestError('Esa llave no es de una venta del POS que se pueda cerrar.')
  }
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(candadoDeLaLlave(venueId, llave))
    const cuenta = await tx.order.findUnique({
      where: { venueId_externalId: { venueId, externalId: llave } },
      select: { id: true, total: true, status: true, paymentStatus: true },
    })
    if (cuenta) {
      const fiado = pagarDespues ? await dejarloComoFiado(tx, venueId, cuenta.id) : null
      const otherCustomer = await deOtroCliente(tx, cuenta.id, customerId)
      return {
        released: false as const,
        order: {
          id: cuenta.id,
          total: Number(cuenta.total),
          status: cuenta.status,
          paymentStatus: cuenta.paymentStatus,
          ...fiado,
          ...(otherCustomer ? { otherCustomer } : {}),
        },
      }
    }
    await tx.orderKeyRelease.upsert({
      where: { venueId_externalId: { venueId, externalId: llave } },
      update: {},
      create: { venueId, externalId: llave, staffId },
    })
    return { released: true as const }
  })
}
