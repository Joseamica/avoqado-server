/**
 * Como `resolveVenueBySlug`, pero exige un venue OPERATIVO y que no sea el demo público: una tienda en línea no recibe
 * pedidos de un negocio suspendido o cerrado (`resolveVenueBySlug` sólo pide `active: true`), ni de un `LIVE_DEMO`
 * (anónimo; recibiría pedidos reales y gastaría OTP de WhatsApp). Los `TRIAL` son prospectos reales y sí pueden (R10).
 * Nace aparte para no cambiar el comportamiento de reservas.
 */
import { VenueStatus } from '@prisma/client'
import type { NextFunction, Request, Response } from 'express'
import { NotFoundError } from '../errors/AppError'
import { OPERATIONAL_VENUE_STATUSES } from '../lib/venueStatus.constants'
import prisma from '../utils/prismaClient'
import type { PublicVenueContext } from './resolveVenueBySlug.middleware'

const ORDERING_VENUE_STATUSES = OPERATIONAL_VENUE_STATUSES.filter(s => s !== VenueStatus.LIVE_DEMO)
/**
 * Un solo filtro para el middleware (por slug) y para `assertOperationalVenue` (por id): activo, operativo, sin demo y que VENDE
 * (hz:ddfcd1d0:D5: un almacén no toma pedidos en línea, así que no hay «Ya llegó» ni tarjeta que capturar).
 */
const ORDERING_VENUE_WHERE = { active: true, status: { in: ORDERING_VENUE_STATUSES }, salesEnabled: true }

/** P1-06: lo mismo que el middleware, por id, para un pedido NUEVO; crear pedido lo pide DESPUÉS de buscar la repetición. */
export async function assertOperationalVenue(venueId: string): Promise<void> {
  const venue = await prisma.venue.findFirst({ where: { id: venueId, ...ORDERING_VENUE_WHERE }, select: { id: true } })
  if (!venue) throw new NotFoundError('Negocio no encontrado', 'VENUE_NOT_FOUND')
}

export async function resolveOperationalVenueBySlug(req: Request, res: Response, next: NextFunction) {
  const slug = typeof req.params?.venueSlug === 'string' ? req.params.venueSlug : ''
  if (!slug) return res.status(404).json({ message: 'Negocio no encontrado', code: 'VENUE_NOT_FOUND' })

  const venue = await prisma.venue.findFirst({
    where: { slug, ...ORDERING_VENUE_WHERE },
    select: { id: true, slug: true },
  })
  if (!venue) return res.status(404).json({ message: 'Negocio no encontrado', code: 'VENUE_NOT_FOUND' })
  ;(req as any).publicVenue = { id: venue.id, slug: venue.slug } satisfies PublicVenueContext
  return next()
}
