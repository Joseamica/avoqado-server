import { Request, Response, NextFunction } from 'express'
import * as creditPackPublicService from '../../services/dashboard/creditPack.public.service'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { buildPackCheckoutReturnUrls } from '../../services/reservation/reservationReturnUrl'

// ==========================================
// PUBLIC CREDIT PACK CONTROLLER (Unauthenticated)
// For booking widget / public storefront
// ==========================================

async function resolveVenueBySlug(venueSlug: string) {
  const venue = await prisma.venue.findFirst({
    where: { slug: venueSlug, active: true },
    select: { id: true, name: true, slug: true, website: true },
  })
  if (!venue) throw new NotFoundError('Negocio no encontrado')
  return venue
}

/**
 * GET /public/venues/:venueSlug/credit-packs
 */
export async function getAvailablePacks(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug } = req.params
    const venue = await resolveVenueBySlug(venueSlug)
    const { productId, seats, startsAt, classSessionId } = req.query as {
      productId?: string
      seats?: string
      startsAt?: string
      classSessionId?: string
    }
    // hz:58b8415a:D2: con el horario de la reserva, cada paquete dice si llega a él y si la paga.
    const hora = await creditPackPublicService.horaDeLaReserva(venue.id, { startsAt, classSessionId })
    const packs = await creditPackPublicService.getAvailablePacks(
      venue.id,
      productId,
      hora ? { startsAt: hora.startsAt, seats: seats ? Math.max(1, parseInt(seats, 10) || 1) : undefined, productId } : undefined,
    )

    // hz:cf6cbc51:D5: `version` dice qué se compra, con todas sus clases. La página la regresa al pagar: si el paquete cambió, 409. El que
    // no la tiene (`undefined`) sale sin el campo.
    res.json(packs.map(pack => ({ ...pack, version: creditPackPublicService.versionDeLoMostrado(pack) })))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /public/venues/:venueSlug/pack-purchase/:sessionId
 *
 * La página del celular de la alumna tras pagar en el kiosco (contrato §3). Nunca se guarda en caché ni viaja en un
 * `Referer`: el id de la sesión de Stripe es la llave. También en los errores.
 */
export async function getKioskPurchase(req: Request, res: Response, next: NextFunction) {
  try {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    const { venueSlug, sessionId } = req.params
    if (!/^cs_[A-Za-z0-9_]{1,250}$/.test(sessionId ?? '')) throw new NotFoundError('Compra no encontrada')
    res.json(await creditPackPublicService.getKioskPurchaseForPhone({ venueSlug, sessionId }))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /public/venues/:venueSlug/credit-packs/balance?seats=N&productId=&productIds=a,b,c
 *
 * Fase 0.B: requiere sesión de cliente (`authenticateCustomer` en la ruta). El balance es
 * del customer del token; `email`/`phone` en la query ya no identifican a nadie (antes,
 * conocer el email de alguien bastaba para ver y canjear sus créditos).
 *
 * `seats` (optional): when provided, each balance is annotated with `sufficient: boolean`
 *   indicating whether remainingQuantity >= seats. Widget uses this to disable balances
 *   that can't cover the requested party size.
 * `productId` (optional): when provided, balances for other products are filtered out of
 *   the response purely as a UX convenience.
 * `productIds` (optional): comma-separated list. Widget uses this on the multi-service
 *   /appointments wizard so PaymentChoiceInline can verify the customer has matching
 *   balances for EVERY service at once (Square's "pay with credits" only enables when
 *   all services are covered). Wins over `productId` when both are present.
 */
export async function getCustomerBalance(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug } = req.params
    // La ruta ya corrió resolveVenueBySlug (req.publicVenue); no repetir la consulta.
    const venue = ((req as any).publicVenue as { id: string } | undefined) ?? (await resolveVenueBySlug(venueSlug))
    const sessionCustomerId = ((req as any).customerAuth?.customerId as string | undefined) ?? ''
    const { seats, productId, productIds, startsAt, classSessionId } = req.query as {
      seats?: string
      productId?: string
      productIds?: string
      startsAt?: string
      classSessionId?: string
    }

    const seatsNum = seats ? Math.max(1, parseInt(seats, 10) || 1) : undefined

    // Parse comma-separated productIds. Cap at 20 to avoid abuse.
    const productIdsArr =
      typeof productIds === 'string'
        ? productIds
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
            .slice(0, 20)
        : undefined

    // hz:58b8415a:D2: con el horario (o la clase), cada saldo trae el veredicto del canje.
    const hora = await creditPackPublicService.horaDeLaReserva(venue.id, { startsAt, classSessionId })
    const result = await creditPackPublicService.lookupCustomerCredits(venue.id, sessionCustomerId, {
      seats: seatsNum,
      productId,
      productIds: productIdsArr,
      ...(hora ? { startsAt: hora.startsAt, classSessionId: hora.classSessionId } : {}),
    })

    res.json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /public/venues/:venueSlug/credit-packs/:packId/checkout
 */
export async function createCheckout(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueSlug, packId } = req.params
    const venue = await resolveVenueBySlug(venueSlug)
    const { email, phone, paraLaClase, shown } = req.body
    // Fase 0.B: con sesión (authenticateCustomerOptional ya validó el token contra el slug),
    // la compra se liga al customer del token; el email del body no manda.
    const sessionCustomerId = ((req as any).customerAuth?.customerId as string | undefined) ?? null
    // D655: la invitada se identifica por su teléfono (como siempre). Con sesión, la compra va por su id y el
    // teléfono sobra: quien entró con Google no tiene, y la tienda manda `phone: ''`.
    if (!sessionCustomerId && !phone) throw new BadRequestError('El teléfono es requerido')

    const { successUrl, cancelUrl } = buildPackCheckoutReturnUrls({
      venueSlug: venue.slug,
      venueWebsite: venue.website,
      requestedSuccessUrl: req.body.successUrl,
      requestedCancelUrl: req.body.cancelUrl,
    })
    const result = await creditPackPublicService.createCheckoutSession(venue.id, packId, email, phone, successUrl, cancelUrl, {
      customerId: sessionCustomerId,
      paraLaClase,
      // hz:79185340:D6: lo que la página enseñó; se coteja como el kiosco (409 «El paquete cambió»).
      shown,
    })

    res.json(result)
  } catch (error) {
    next(error)
  }
}
