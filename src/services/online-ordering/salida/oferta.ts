import type { Prisma } from '@prisma/client'
import AppError, { ConflictError, NotFoundError } from '@/errors/AppError'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import prisma from '@/utils/prismaClient'
import { hayCajaCapazDeSalidas } from '../alLlegar/cajaSignal.service'
import { SALIDA_MAX_HORAS } from '../constants'
import { getSettings } from '../settings.service'
import type { OnlineOrderingConfig } from '../types'
import { pedidoVivoDeLaSalida, piezasEnLaVentana } from './lugarEnLaBarra'
import { claseEnPie, leerSalida, type SalidaDeReserva } from './salidaDeLaReserva'
import { ventanaDeSalida } from './ventanaDeSalida'

/** Shake al salir (hz:a5bfc2b4:D1): ¿se le ofrece a esta clienta pedir algo para cuando termine su clase? */
export type OfertaDeSalida =
  | { permitido: true; reservaDeHoyId: string; clase: string; salida: Date; prepararDesde: Date; cierre: Date; libres: number }
  | {
      permitido: false
      motivo: 'NO_ES_TUYA' | 'NO_SE_OFRECE' | 'TARDE' | 'LEJOS' | 'BARRA_CERRADA' | 'LLENO' | 'YA_PEDISTE'
      /** Sólo con `YA_PEDISTE`: su propio pedido. */
      pedido?: { trackingToken: string; folio: string }
    }

type NoSeOfrece = Extract<OfertaDeSalida, { permitido: false }>

/** La oferta como la ve la tienda: la de `GET /salida/:codigo` y, con la misma forma, los `details` de un rechazo al pedir. */
export const ofertaParaLaTienda = (o: OfertaDeSalida) =>
  o.permitido
    ? { permitido: true, clase: o.clase, salida: o.salida.toISOString(), cierre: o.cierre.toISOString(), libres: o.libres }
    : { permitido: false, motivo: o.motivo, ...o.pedido }

/** La salida de SU reserva. Una ajena y una que no existe dan el mismo 404. */
export async function leerSuSalida(
  db: Prisma.TransactionClient,
  p: Parameters<typeof leerSalida>[1] & { customerId: string },
): Promise<SalidaDeReserva> {
  const salida = await leerSalida(db, p)
  if (salida?.customerId !== p.customerId) throw new NotFoundError('No encontramos esa reserva.', 'SALIDA_NO_ENCONTRADA')
  return salida
}

/**
 * ¿Los ajustes de la tienda admiten pedir para la salida? Encendida, sin pausa, «Nadie», «Recibir pedidos aunque no haya nadie en caja» y
 * pago en caja. No mira si está abierta AHORA: importa la hora de la salida (`ventanaDeSalida`). La pausa sola es de «Mi equipo».
 */
export const ajustesAdmitenSalidas = (c: OnlineOrderingConfig, now: Date): boolean =>
  c.enabled &&
  !c.manualPause &&
  !(c.pausedUntil && new Date(c.pausedUntil) > now) &&
  c.requiresAcceptance === false &&
  c.prepareOnArrival &&
  c.acceptsPayAtPickup

interface Pregunta {
  venueId: string
  salida: SalidaDeReserva
  customerId: string
  ajustes: OnlineOrderingConfig
  timezone: string
  now: Date
}
const no = (motivo: NoSeOfrece['motivo']): NoSeOfrece => ({ permitido: false, motivo })

/**
 * Lo primero, pase lo que pase con la tienda, la clase o la llegada: quien ya pidió siempre vuelve a su pedido. `null`: todavía no pide.
 * Sólo las reservas de su ficha: una de invitada (sin ficha) no se ofrece aunque su contacto esté probado.
 */
export async function siYaPidio(
  db: Prisma.TransactionClient,
  { venueId, salida, customerId, now }: Pick<Pregunta, 'venueId' | 'salida' | 'customerId' | 'now'>,
): Promise<NoSeOfrece | null> {
  if (salida.customerId !== customerId) return no('NO_ES_TUYA')
  const pedido = await pedidoVivoDeLaSalida(db, { venueId, reservaDeHoyId: salida.reservaDeHoyId, customerId, now })
  return pedido && { permitido: false, motivo: 'YA_PEDISTE', pedido }
}

/** El resto, para quien todavía no pide: la clase, la hora, la barra y su lugar. */
async function siPuedePedir(db: Prisma.TransactionClient, p: Pregunta): Promise<OfertaDeSalida> {
  const { venueId, salida: s, ajustes, now } = p
  if (s.reservaStatus !== 'CONFIRMED' || !claseEnPie(s)) return no('NO_SE_OFRECE')
  if (s.empieza <= now) return no('TARDE')
  if (s.salida.getTime() - now.getTime() > SALIDA_MAX_HORAS * 3_600_000) return no('LEJOS')
  const ventana = ventanaDeSalida({
    hours: ajustes.hours,
    timezone: p.timezone,
    empieza: s.empieza,
    salida: s.salida,
    prepMinutes: ajustes.defaultPrepMinutes,
  })
  if (!ventana) return no('BARRA_CERRADA')
  const libres = ajustes.bebidasPorSalida - (await piezasEnLaVentana(db, { venueId, salida: s.salida, now }))
  if (libres <= 0) return no('LLENO')
  return { permitido: true, reservaDeHoyId: s.reservaDeHoyId, clase: s.clase, salida: s.salida, ...ventana, libres }
}

/**
 * La decisión, sin la tienda. Todo sale de `db` (el cliente raíz o la transacción de quien ya tomó sus candados) y sólo lee.
 * La tienda la revisa quien llama: `ajustesAdmitenSalidas`, una caja que las muestre (`hayCajaCapazDeSalidas`) y el plan, que usa el cliente
 * raíz y por eso nunca entra aquí.
 */
export const ofertaDeSalida = async (db: Prisma.TransactionClient, p: Pregunta): Promise<OfertaDeSalida> =>
  (await siYaPidio(db, p)) ?? siPuedePedir(db, p)

const RECHAZOS = {
  SALIDA_CAMBIO: 'Tu salida cambió de hora. Revísala y confirma otra vez.',
  SALIDA_LLENA: 'La barra ya está llena para tu salida. Puedes pedir directo ahí.',
  SALIDA_YA_PEDISTE: 'Ya pediste para esta salida.',
  SALIDA_NO_DISPONIBLE: 'Ya no puedes pedir para esta salida.',
}
const rechazo = (code: keyof typeof RECHAZOS, o: OfertaDeSalida, texto = RECHAZOS[code]) =>
  new ConflictError(texto, code, ofertaParaLaTienda(o))
/** Pide más de lo que cabe, pero todavía hay lugar: quitando algo, entra. */
const yaSoloQuedan = (n: number) =>
  `Ya sólo ${n === 1 ? 'queda 1 lugar' : `quedan ${n} lugares`} para tu salida. Quita algo e inténtalo otra vez.`

/** El rechazo definitivo de lo que no se ofrece. */
export const rechazoDeSalida = (o: NoSeOfrece): ConflictError =>
  rechazo(o.motivo === 'YA_PEDISTE' ? 'SALIDA_YA_PEDISTE' : o.motivo === 'LLENO' ? 'SALIDA_LLENA' : 'SALIDA_NO_DISPONIBLE', o)

/**
 * Al CREAR, con el cliente raíz al cotizar y otra vez con la transacción que ya tomó sus candados: ¿este pedido, con sus `piezas`, entra a
 * la salida que ella vio? Si no, uno de los cuatro rechazos definitivos, con la oferta de hoy en `details`. «Ya pidió» le gana a la tienda
 * apagada. El plan no se mira aquí: usa el cliente raíz.
 */
export async function admitirSalida(
  db: Prisma.TransactionClient,
  p: Pregunta & { vista: string | undefined; piezas: number },
): Promise<Extract<OfertaDeSalida, { permitido: true }>> {
  const conTienda = ajustesAdmitenSalidas(p.ajustes, p.now) && (await hayCajaCapazDeSalidas(p.venueId, p.now, db))
  const oferta = conTienda ? await ofertaDeSalida(db, p) : ((await siYaPidio(db, p)) ?? no('NO_SE_OFRECE'))
  if (!oferta.permitido) throw rechazoDeSalida(oferta)
  if (oferta.salida.getTime() !== Date.parse(p.vista ?? '')) throw rechazo('SALIDA_CAMBIO', oferta)
  if (p.piezas > oferta.libres) throw rechazo('SALIDA_LLENA', oferta, yaSoloQuedan(oferta.libres))
  return oferta
}

/**
 * Lo que contesta la ruta pública, por el código de la reserva: los mismos pasos que `ofertaDeSalida`, con la tienda en medio. De quién es
 * se mira antes que nada: una reserva ajena y una inexistente dan el mismo 404 pase lo que pase con la tienda. Sin plan, «no se ofrece»; si
 * el plan no se pudo consultar, su 503.
 */
export async function ofertaPublicaDeSalida(p: {
  venueId: string
  codigo: string
  customerId: string
  now: Date
}): Promise<OfertaDeSalida> {
  const { venueId, customerId, now } = p
  const salida = await leerSuSalida(prisma, { venueId, customerId, confirmationCode: p.codigo })
  const yaPidio = await siYaPidio(prisma, { venueId, salida, customerId, now })
  if (yaPidio) return yaPidio

  const ajustes = await getSettings(venueId)
  if (!ajustesAdmitenSalidas(ajustes, now)) return no('NO_SE_OFRECE')
  try {
    await assertOrderingPlan(venueId)
  } catch (error) {
    if (error instanceof AppError && error.code === 'PLAN_REQUIRED') return no('NO_SE_OFRECE')
    throw error
  }
  if (!(await hayCajaCapazDeSalidas(venueId, now))) return no('NO_SE_OFRECE')

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return siPuedePedir(prisma, { venueId, salida, customerId, ajustes, timezone: venue?.timezone || 'America/Mexico_City', now })
}
