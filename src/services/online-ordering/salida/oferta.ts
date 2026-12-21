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

/**
 * La decisión, para enseñarla y para crear el pedido. Todo sale de `db` (el cliente raíz o la transacción de quien ya tomó sus candados) y
 * sólo lee. Antes, quien llama ya revisó la tienda: `ajustesAdmitenSalidas`, una caja capaz (`estadoDeCajas`) y el plan, que usa el
 * cliente raíz y por eso nunca entra aquí.
 */
export async function ofertaDeSalida(
  db: Prisma.TransactionClient,
  p: { venueId: string; salida: SalidaDeReserva; customerId: string; ajustes: OnlineOrderingConfig; timezone: string; now: Date },
): Promise<OfertaDeSalida> {
  const { venueId, salida: s, ajustes, now } = p
  const no = (motivo: Extract<OfertaDeSalida, { permitido: false }>['motivo']): OfertaDeSalida => ({ permitido: false, motivo })
  // Sólo las de su ficha: una de invitada (sin ficha) no se ofrece aunque su contacto esté probado.
  if (s.customerId !== p.customerId) return no('NO_ES_TUYA')
  if (s.reservaStatus !== 'CONFIRMED' || !claseEnPie(s)) return no('NO_SE_OFRECE')
  // Antes que la hora: con la clase ya empezada también vuelve a su pedido.
  const pedido = await pedidoVivoDeLaSalida(db, { venueId, reservaDeHoyId: s.reservaDeHoyId, customerId: p.customerId, now })
  if (pedido) return { permitido: false, motivo: 'YA_PEDISTE', pedido }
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
 * Lo que contesta la ruta pública, por el código de la reserva. De quién es se mira antes que nada: una reserva ajena y una inexistente dan
 * el mismo 404 pase lo que pase con la tienda. Sin plan, «no se ofrece»; si el plan no se pudo consultar, su 503.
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

  const noSeOfrece: OfertaDeSalida = { permitido: false, motivo: 'NO_SE_OFRECE' }
  const ajustes = await getSettings(venueId)
  if (!ajustesAdmitenSalidas(ajustes, now)) return noSeOfrece
  try {
    await assertOrderingPlan(venueId)
  } catch (error) {
    if (error instanceof AppError && error.code === 'PLAN_REQUIRED') return noSeOfrece
    throw error
  }
  if (!(await estadoDeCajas(venueId, now)).hayCapaz) return noSeOfrece

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return ofertaDeSalida(prisma, { venueId, salida, customerId, ajustes, timezone: venue?.timezone || 'America/Mexico_City', now })
}
