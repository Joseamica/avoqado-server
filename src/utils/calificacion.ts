import crypto from 'crypto'
import { OrderSource, OrderType, PaymentMethod, Prisma, ReservationStatus, VenueType } from '@prisma/client'
import { ACCESS_TOKEN_SECRET } from '../config/env'
import { esFirmaNuestra } from './llavesParaLeer'
import { categoryOfVenueType } from './venueTypeCategory'

/** Tope de la pregunta que escribe el dueño: cabe en un renglón de la segunda pantalla y del ticket. */
export const PREGUNTA_DE_CALIFICACION_MAX = 60
/** La que se lee si el dueño no escribió la suya: la misma en la caja, la terminal y el ticket. */
export const PREGUNTA_DE_FABRICA = '¿Cómo te atendimos?'
/** Las que el dueño agrega a la principal (founder, 27-dic-2026: una sola pantalla; más preguntas la llenan). */
export const PREGUNTAS_EXTRA_MAX = 2

/** Donde un cliente sentado o atendido por una persona sí contesta. En los demás giros la caja nace sin preguntar (se puede prender). */
const GIROS_QUE_PREGUNTAN: ReadonlySet<VenueType> = new Set<VenueType>(['RESTAURANT', 'BAR', 'HOTEL_RESTAURANT', 'SALON', 'SPA'])

/**
 * Con qué nace «Pedir calificación» en un aparato nuevo, según el giro (founder, 25-dic-2026). Se guarda en el aparato y como excepción
 * suya: así «Guardar y aplicar» de la organización no la prende, y los aparatos que ya existen no cambian. `{}` = la de fábrica (prendida).
 * `config` es lo que el alta ya iba a guardar; si ahí viene elegido, manda eso.
 */
export async function calificacionAlNacer(
  db: Pick<Prisma.TransactionClient, 'venue'>,
  venueId: string,
  config?: unknown,
): Promise<{ config?: Prisma.InputJsonObject; configOverrides?: Prisma.InputJsonObject }> {
  const base = (config ?? {}) as { settings?: Record<string, unknown> }
  if (base.settings?.showReviewScreen !== undefined) return {}
  const venue = await db.venue.findUnique({ where: { id: venueId }, select: { type: true } })
  if (!venue || GIROS_QUE_PREGUNTAN.has(venue.type)) return {}
  return {
    config: { ...base, settings: { ...base.settings, showReviewScreen: false } } as Prisma.InputJsonObject,
    configOverrides: { showReviewScreen: false },
  }
}

const esComida = (giro: VenueType) => categoryOfVenueType(giro) === 'FOOD_SERVICE' || giro === 'HOTEL_RESTAURANT'

/** Desde que abrió su cuenta de comida, o empezó su cita, hasta que ya puede opinar de lo que recibió. */
const YA_LO_VIVIO_MS = 15 * 60_000

export interface VentaPorCalificar {
  giro: VenueType
  origen: OrderSource
  tipo: OrderType
  abierta: Date
  enMesa: boolean
  metodo: PaymentMethod
  /** La caja que cobró avisó que ella pregunta en su pantalla del cliente, o que no toca preguntar (`posHandlesReview`). */
  laCajaSeEncarga: boolean
  renglones: { creditPackId: string | null; giftCardId: string | null }[]
  cita: { status: ReservationStatus; startsAt: Date } | null
}

/**
 * Qué se le pregunta al cliente que ya pagó, según la pantalla que tiene enfrente (founder, 27-dic-2026, hz:736a17d8:D1: «en mesas el
 * cliente no vendrá a poner su calificación, la pondría la cajera»). Es el único lugar que lo decide para las tres apps; las filas son
 * las del mapa de flujos. Sin `pantalla`: el ticket en su celular, o una app que todavía no dice cuál es.
 */
export function queSePregunta(
  pantalla: 'cliente' | 'terminal' | undefined,
  venta: VentaPorCalificar,
  ahora = new Date(),
): 'NADA' | 'PRINCIPAL' | 'TODAS' {
  // Pidió por internet: todavía no recibe lo suyo.
  const enLinea = venta.origen === 'WEB' || venta.origen === 'PAYMENT_LINK'
  if (!pantalla) return enLinea ? 'PRINCIPAL' : 'TODAS'
  // Un paquete de clases o una tarjeta de regalo: todavía no recibe nada.
  if (venta.renglones.length > 0 && venta.renglones.every(r => r.creditPackId || r.giftCardId)) return 'NADA'
  // El cliente está sentado o en su casa: frente a la caja quedan el mesero, la cajera o el repartidor.
  const lejosDeLaCaja = venta.enMesa || venta.tipo === 'DELIVERY'
  if (pantalla === 'cliente' && lejosDeLaCaja) return 'NADA'
  if (pantalla === 'terminal') {
    // Sin tarjeta, el cliente nunca toca la terminal.
    if (venta.metodo !== 'CREDIT_CARD' && venta.metodo !== 'DEBIT_CARD') return 'NADA'
    if (venta.laCajaSeEncarga && !lejosDeLaCaja) return 'NADA'
  }
  if (enLinea) return 'PRINCIPAL'
  const conTodo = pantalla === 'terminal' ? 'PRINCIPAL' : 'TODAS'
  if (venta.cita) {
    if (venta.cita.status === 'COMPLETED') return conTodo
    const desdeQueEmpezo = ahora.getTime() - venta.cita.startsAt.getTime()
    if (desdeQueEmpezo < 0 || venta.cita.status === 'CANCELLED' || venta.cita.status === 'NO_SHOW') return 'NADA'
    return desdeQueEmpezo < YA_LO_VIVIO_MS ? 'PRINCIPAL' : conTodo
  }
  if (esComida(venta.giro) && (venta.tipo !== 'DINE_IN' || ahora.getTime() - venta.abierta.getTime() < YA_LO_VIVIO_MS)) return 'PRINCIPAL'
  return conTodo
}

export interface PreguntasMostradas {
  /** null = la de fábrica de esa pantalla. */
  principal: string | null
  extra: string[]
}

const firmaDe = (cuerpo: string, secreto = ACCESS_TOKEN_SECRET) =>
  crypto
    .createHmac('sha256', crypto.createHmac('sha256', secreto).update('avoqado-review-questions-v1').digest())
    .update(cuerpo)
    .digest('base64url')

/**
 * Comprobante de las preguntas que se le entregaron a la pantalla de un ticket. Regresa con las estrellas: así cada respuesta se guarda con
 * el texto que el cliente leyó, aunque el dueño lo cambie a media respuesta, y por esta ruta pública nadie escribe un texto suyo.
 * No vence: sólo prueba qué texto salió.
 */
export function firmarPreguntas(ticket: string, vistas: PreguntasMostradas): string {
  const cuerpo = Buffer.from(JSON.stringify([ticket, vistas.principal, ...vistas.extra])).toString('base64url')
  return `${cuerpo}.${firmaDe(cuerpo)}`
}

/** null = no hay comprobante, o no es de este ticket: la calificación vale igual, sin saber qué texto leyó. */
export function leerPreguntas(comprobante: unknown, ticket: string): PreguntasMostradas | null {
  if (typeof comprobante !== 'string') return null
  const [cuerpo, firma = ''] = comprobante.split('.')
  if (!esFirmaNuestra(firma, secreto => firmaDe(cuerpo, secreto)) || comprobante !== `${cuerpo}.${firma}`) return null
  const [de, principal, ...extra] = JSON.parse(Buffer.from(cuerpo, 'base64url').toString()) as [string, string | null, ...string[]]
  return de === ticket ? { principal, extra } : null
}

/** Los motivos que se ofrecen con 1 a 3 estrellas. La tercera palabra es la del giro. */
export function motivosDeCalificacion(type: VenueType): string[] {
  const queCompro = esComida(type) ? 'Comida' : categoryOfVenueType(type) === 'RETAIL' ? 'Producto' : 'Servicio'
  return ['Tiempo de espera', 'Atención', queCompro, 'Otro']
}
