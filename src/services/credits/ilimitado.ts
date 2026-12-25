/**
 * Paquete «Ilimitado» de créditos (D679). Por dentro es un saldo de 99,999 con la marca `unlimited` (como Mindbody), así que
 * canjes, devoluciones y «Sí llegó» no cambian; lo que cambia es lo que se enseña y que el pase es personal.
 * Valores y textos fijos del plan: `docs/superpowers/plans/2026-11-22-d679-paquete-ilimitado.md` del workspace.
 */
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import type { Prisma, ReservationStatus } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { noAntesDe, usosVivos } from '@/services/credits/vigenciaDesdePrimeraClase'

export const UNLIMITED_QUANTITY = 99_999
/** Final del `reason` del REFUND cuando una clase pagada con Ilimitado se cancela dentro de la ventana tardía. */
export const UNLIMITED_LATE_CANCEL_MARK = 'ilimitado: cancelación tardía'
/**
 * Reservas que ocupan el lugar del pase en una clase: todas menos las canceladas. `NO_SHOW` también («Sí llegó» la regresa a
 * CHECKED_IN) y `COMPLETED` (su canje sigue registrado; Codex código r1 #4).
 */
export const LUGAR_DEL_PASE: ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'NO_SHOW']

export const CREDIT_UNLIMITED_ONE_SEAT = 'CREDIT_UNLIMITED_ONE_SEAT'
export const CREDIT_UNLIMITED_SAME_CLASS = 'CREDIT_UNLIMITED_SAME_CLASS'
export const CREDIT_UNLIMITED_AFTER_EXPIRY = 'CREDIT_UNLIMITED_AFTER_EXPIRY'
export const CREDIT_UNLIMITED_TITULAR = 'CREDIT_UNLIMITED_TITULAR'
export const CREDIT_UNLIMITED_NAME_LOCKED = 'CREDIT_UNLIMITED_NAME_LOCKED'
export const CREDIT_UNLIMITED_NO_ADJUST = 'CREDIT_UNLIMITED_NO_ADJUST'
export const CREDIT_UNLIMITED_ONE_AT_A_TIME = 'CREDIT_UNLIMITED_ONE_AT_A_TIME'
export const CREDIT_UNLIMITED_NEEDS_VALIDITY = 'CREDIT_UNLIMITED_NEEDS_VALIDITY'
export const CREDIT_UNLIMITED_EDIT_IN_PANEL = 'CREDIT_UNLIMITED_EDIT_IN_PANEL'
export const CREDIT_RESERVATION_NOT_ALIVE = 'CREDIT_RESERVATION_NOT_ALIVE'
export const CREDIT_UNLIMITED_LEAVES_OUT = 'CREDIT_UNLIMITED_LEAVES_OUT'

const TEXTOS = {
  [CREDIT_UNLIMITED_ONE_SEAT]: 'Tu Ilimitado es personal: cubre 1 lugar por reserva a tu nombre. Los demás lugares se pagan aparte.',
  [CREDIT_UNLIMITED_SAME_CLASS]: 'Ya tienes un lugar en esta clase con tu Ilimitado.',
  [CREDIT_UNLIMITED_TITULAR]:
    'Esta reserva se pagó con un Ilimitado y va a nombre de su titular: no se le puede cambiar el nombre ni el contacto.',
  [CREDIT_UNLIMITED_NAME_LOCKED]: 'Tu nombre está ligado a tu Ilimitado. Para corregirlo, pídeselo al estudio.',
  [CREDIT_UNLIMITED_NO_ADJUST]: 'Un paquete Ilimitado no tiene saldo que ajustar.',
  [CREDIT_UNLIMITED_ONE_AT_A_TIME]: 'Un paquete Ilimitado se canjea de uno en uno.',
  [CREDIT_UNLIMITED_NEEDS_VALIDITY]: 'Un paquete Ilimitado necesita días de vigencia.',
  [CREDIT_UNLIMITED_EDIT_IN_PANEL]: 'Este paquete tiene un renglón Ilimitado: cambia sus productos desde el panel actualizado.',
  [CREDIT_RESERVATION_NOT_ALIVE]: 'La reserva ya no está activa.',
} as const

/**
 * A quién le habla el texto (D687): `CLIENTA` es quien compró el pase (widget, app de clientes) y lee «tu»; `PERSONAL` es quien
 * atiende (DASHBOARD, POS, MCP) y lee el texto sin posesivo. El código del error es el mismo para los dos.
 */
export type Audiencia = 'CLIENTA' | 'PERSONAL'

/** Sólo los textos que le hablan de «tu» a quien lo compró y le pueden salir al personal; los demás ya son neutros. */
const TEXTOS_PERSONAL: Partial<Record<keyof typeof TEXTOS, string>> = {
  [CREDIT_UNLIMITED_ONE_SEAT]:
    'El Ilimitado es personal: cubre 1 lugar por reserva, a nombre de quien lo compró. Los demás lugares se pagan aparte.',
}

/** El 400 con su texto y su código. */
export function errorIlimitado(code: keyof typeof TEXTOS, audiencia: Audiencia = 'CLIENTA'): BadRequestError {
  return new BadRequestError((audiencia === 'PERSONAL' && TEXTOS_PERSONAL[code]) || TEXTOS[code], code)
}

/**
 * «Tu Ilimitado vence el 22 de diciembre, antes de este horario.» (el mismo texto del widget), con la fecha en la zona del negocio.
 * Al personal: «Este Ilimitado vence…». No dice «esta clase es después»: confundía si vence y la clase empieza el mismo día.
 */
export function mensajeVenceAntes(expiresAt: Date, timezone: string, audiencia: Audiencia = 'CLIENTA'): string {
  const fecha = formatInTimeZone(expiresAt, timezone, "d 'de' MMMM", { locale: es })
  return `${audiencia === 'PERSONAL' ? 'Este' : 'Tu'} Ilimitado vence el ${fecha}, antes de este horario.`
}

export function errorVenceAntes(expiresAt: Date, timezone: string, audiencia: Audiencia = 'CLIENTA'): BadRequestError {
  return new BadRequestError(mensajeVenceAntes(expiresAt, timezone, audiencia), CREDIT_UNLIMITED_AFTER_EXPIRY)
}

/**
 * hz:79185340:D6 · «Con lo que ya reservaste, tu Ilimitado cubre reservas desde el 13 de enero…» (al personal: «Con lo ya reservado, este
 * Ilimitado…»), con la fecha en la zona del negocio.
 */
export function errorDejaFuera(desde: Date, timezone: string, audiencia: Audiencia = 'CLIENTA'): BadRequestError {
  const fecha = formatInTimeZone(desde, timezone, "d 'de' MMMM", { locale: es })
  return new BadRequestError(
    audiencia === 'PERSONAL'
      ? `Con lo ya reservado, este Ilimitado cubre reservas desde el ${fecha}. Elige otra fecha o cancela la última reserva.`
      : `Con lo que ya reservaste, tu Ilimitado cubre reservas desde el ${fecha}. Elige otra fecha o cancela tu última reserva.`,
    CREDIT_UNLIMITED_LEAVES_OUT,
  )
}

/**
 * hz:79185340:D6 (founder, «A», 17-dic) · un Ilimitado que cuenta desde la primera clase no se reserva al revés: una clase más temprana que
 * dejaría fuera del periodo otra que HOY cabe se rechaza (si no, 30 días darían más de 30). Es de la compra, no del renglón: frena también
 * el otro producto de un paquete con Ilimitado. `sinReserva` = la que se canjea o se mueve (no se cuenta a sí misma); un pedido en línea no
 * tiene. Sin candado propio: quien llama ya corre en SERIALIZABLE, o ya tiene la compra bajo candado (`gastarPaqueteEnTx`), y tomar la compra
 * aquí invertiría el orden saldo → compra del cambio de clase.
 */
export async function exigirPeriodo(
  tx: Prisma.TransactionClient,
  args: { purchaseId: string; startsAt: Date; sinReserva?: string; timezone: string; audiencia?: Audiencia },
): Promise<void> {
  const compra = await tx.creditPackPurchase.findFirst({
    where: { id: args.purchaseId, daysFromFirstClass: { not: null }, itemBalances: { some: { unlimited: true } } },
    select: { daysFromFirstClass: true, expiresAt: true },
  })
  if (!compra?.daysFromFirstClass || !compra.expiresAt) return
  const usos = ((await usosVivos(tx, [args.purchaseId])).get(args.purchaseId) ?? []).filter(u => u.reservationId !== args.sinReserva)
  const desde = noAntesDe(usos, compra.expiresAt, compra.daysFromFirstClass, args.timezone)
  if (desde && args.startsAt < desde) throw errorDejaFuera(desde, args.timezone, args.audiencia)
}

/** hz:cc60a312:D1: un paquete NORMAL tampoco paga una clase o cita que empieza cuando ya venció. */
export const CREDIT_PACK_AFTER_EXPIRY = 'CREDIT_PACK_AFTER_EXPIRY'

/** «Tu paquete vence el 3 de enero, antes de este horario.» (al personal: «Este paquete vence…»), en la zona del negocio. */
export function errorPaqueteVenceAntes(expiresAt: Date, timezone: string, audiencia: Audiencia = 'CLIENTA'): BadRequestError {
  const fecha = formatInTimeZone(expiresAt, timezone, "d 'de' MMMM", { locale: es })
  return new BadRequestError(
    `${audiencia === 'PERSONAL' ? 'Este' : 'Tu'} paquete vence el ${fecha}, antes de este horario.`,
    CREDIT_PACK_AFTER_EXPIRY,
  )
}

/**
 * La marca de un renglón (W1–W3): lo que pide la petición; si no trae la llave, la del MISMO renglón que ya existía; si es nuevo,
 * normal. Nunca mira el número: un 99,999 suelto no convierte, y un Ilimitado no deja de serlo porque llegue otra cantidad.
 */
export function marcaDelRenglon(pedido: { unlimited?: boolean }, actual: { unlimited: boolean } | null): boolean {
  return pedido.unlimited ?? actual?.unlimited ?? false
}

/**
 * La vigencia con la que se entrega una venta (Codex código r1 #3). La entrega en línea sin foto lee el paquete fuera del candado de
 * la edición y en varias consultas: puede ver la vigencia vieja (vacía) y los renglones ya Ilimitados (la caja lo lee en una sola foto
 * de la base). La edición escribe las dos cosas juntas, así que ante un renglón Ilimitado sin vigencia se relee la vigente DENTRO de la
 * transacción de la entrega. Si aun así no tiene, no se entrega un Ilimitado eterno. Un paquete normal no se toca.
 *
 * hz:79185340:D6: devuelve la fecha y no el número. Con «desde la primera clase» la compra nace sin estrenar: sin fecha y con sus
 * días (`daysFromFirstClass`); la fecha la pone su primera clase. La relectura trae los dos campos juntos.
 */
export async function vigenciaAlEntregar(
  tx: {
    creditPack: {
      findUnique: (a: {
        where: { id: string }
        select: { validityDays: true; validityStartsOnFirstClass: true }
      }) => Promise<{ validityDays: number | null; validityStartsOnFirstClass: boolean } | null>
    }
  },
  pack: { id: string; validityDays: number | null; validityStartsOnFirstClass?: boolean; items: { unlimited?: boolean }[] },
  ahora: Date = new Date(),
): Promise<{ expiresAt: Date | null; daysFromFirstClass: number | null }> {
  let dias = pack.validityDays
  let desdeLaPrimera = pack.validityStartsOnFirstClass === true
  if (!dias && pack.items.some(item => item.unlimited)) {
    const vigente = await tx.creditPack.findUnique({
      where: { id: pack.id },
      select: { validityDays: true, validityStartsOnFirstClass: true },
    })
    if (!vigente?.validityDays) throw errorIlimitado('CREDIT_UNLIMITED_NEEDS_VALIDITY')
    dias = vigente.validityDays
    desdeLaPrimera = vigente.validityStartsOnFirstClass
  }
  if (!dias) return { expiresAt: null, daysFromFirstClass: null }
  if (desdeLaPrimera) return { expiresAt: null, daysFromFirstClass: dias }
  return { expiresAt: new Date(ahora.getTime() + dias * 24 * 60 * 60 * 1000), daysFromFirstClass: null }
}

/**
 * Los renglones del paquete que siguen existiendo AHORA, dentro de la transacción de la entrega. La venta lee el paquete antes de
 * abrirla: si en ese instante el panel le quitó un producto, su renglón ya no está y ligar el saldo a él tronaba con `P2003`
 * (cobrado y sin créditos). Lo vendido se entrega igual, sin ese enlace, como la entrega desde la copia firmada.
 */
export async function renglonesVivos(
  tx: {
    creditPackItem: { findMany: (a: { where: { id: { in: string[] } }; select: { id: true }; take: number }) => Promise<{ id: string }[]> }
  },
  items: { id: string | null }[],
): Promise<Set<string>> {
  const ids = items.flatMap(item => (item.id ? [item.id] : []))
  if (ids.length === 0) return new Set()
  return new Set((await tx.creditPackItem.findMany({ where: { id: { in: ids } }, select: { id: true }, take: ids.length })).map(i => i.id))
}
