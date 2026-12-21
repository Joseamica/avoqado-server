import type { Prisma } from '@prisma/client'
import AppError, { NotFoundError } from '@/errors/AppError'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import prisma from '@/utils/prismaClient'
import { estadoDeCajas } from '../alLlegar/cajaSignal.service'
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
const no = (motivo: Extract<OfertaDeSalida, { permitido: false }>['motivo']): OfertaDeSalida => ({ permitido: false, motivo })

/**
 * Lo primero, pase lo que pase con la tienda, la clase o la llegada: quien ya pidió siempre vuelve a su pedido. `null`: todavía no pide.
 * Sólo las reservas de su ficha: una de invitada (sin ficha) no se ofrece aunque su contacto esté probado.
 */
async function siYaPidio(
  db: Prisma.TransactionClient,
  { venueId, salida, customerId, now }: Pick<Pregunta, 'venueId' | 'salida' | 'customerId' | 'now'>,
): Promise<OfertaDeSalida | null> {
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
 * La decisión para quien crea el pedido. Todo sale de `db` (el cliente raíz o la transacción de quien ya tomó sus candados) y sólo lee.
 * La tienda la revisa quien llama: `ajustesAdmitenSalidas`, una caja capaz (`estadoDeCajas`) y el plan, que usa el cliente raíz y por eso
 * nunca entra aquí.
 */
export const ofertaDeSalida = async (db: Prisma.TransactionClient, p: Pregunta): Promise<OfertaDeSalida> =>
  (await siYaPidio(db, p)) ?? siPuedePedir(db, p)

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
  const salida = await leerSalida(prisma, { venueId, confirmationCode: p.codigo })
  if (salida?.customerId !== customerId) throw new NotFoundError('No encontramos esa reserva.', 'SALIDA_NO_ENCONTRADA')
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
  if (!(await estadoDeCajas(venueId, now)).hayCapaz) return no('NO_SE_OFRECE')

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return siPuedePedir(prisma, { venueId, salida, customerId, ajustes, timezone: venue?.timezone || 'America/Mexico_City', now })
}
