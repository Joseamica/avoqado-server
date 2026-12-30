/**
 * Lo que ve el cliente desde su liga: la última cotización que se le mandó y lo que ya aprobó.
 *
 * Todo sale campo por campo, nunca una fila entera: un dato nuevo no llega a la calle hasta que alguien lo escriba aquí. El borrador ni
 * se lee.
 */
import type { Prisma } from '@prisma/client'
import { ServiceUnavailableError } from '@/errors/AppError'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { TRACKING_TOKEN_PATTERN } from '@/services/online-ordering/trackingToken'
import prisma from '@/utils/prismaClient'
import { estaCerrado } from './candado'
import { seOfrecenEncargos } from './disponibles'
import { ligasDeFotos } from './fotos.service'
import { diaDeLaFecha, estaVencida, folioDeEncargo } from './reglas'
import type { EncargoPublico, PiezaVista } from './tipos'

/** La liga abre desde que se mandó la primera cotización, y sólo mientras el negocio opera: suspendido o cerrado, ni se lee ni se aprueba. */
export const suLiga = (token: string) =>
  ({
    publicToken: token,
    NOT: { currentQuoteId: null },
    venue: { status: { notIn: NON_OPERATIONAL_VENUE_STATUSES } },
  }) satisfies Prisma.WorkOrderWhereUniqueInput

/** De qué negocio es la liga, o nada si no abre. Una mal escrita no llega a la base. */
export async function negocioDeLaLiga(token: string): Promise<string | null> {
  if (!seOfrecenEncargos() || !TRACKING_TOKEN_PATTERN.test(token)) return null
  return (await prisma.workOrder.findUnique({ where: suLiga(token), select: { venueId: true } }))?.venueId ?? null
}

const entregaDe = ({ promisedOn, promisedTime }: { promisedOn: Date | null; promisedTime: string | null }) => ({
  promisedOn: promisedOn && diaDeLaFecha(promisedOn),
  promisedTime,
})

export async function leerEncargoPublico(token: string): Promise<EncargoPublico | null> {
  const encargo = await prisma.workOrder.findUnique({
    where: suLiga(token),
    select: {
      id: true,
      number: true,
      status: true,
      promisedOn: true,
      promisedTime: true,
      acceptedQuoteId: true,
      venue: {
        select: {
          name: true,
          logo: true,
          timezone: true,
          workOrderSettings: { select: { itemNoun: true, howToPay: true, contactPhone: true } },
        },
      },
      acceptedQuote: {
        select: { number: true, total: true, promisedOn: true, promisedTime: true, acceptedAt: true, acceptedByName: true },
      },
      currentQuote: {
        select: {
          id: true,
          number: true,
          total: true,
          depositAmount: true,
          validUntil: true,
          promisedOn: true,
          promisedTime: true,
          terms: true,
          items: {
            orderBy: { position: 'asc' },
            select: {
              title: true,
              fields: true,
              photoIds: true,
              total: true,
              lines: { orderBy: { position: 'asc' }, select: { concept: true, quantity: true, unitPrice: true, amount: true } },
            },
          },
        },
      },
    },
  })
  if (!encargo?.currentQuote) return null
  const { venue, acceptedQuote: aprobada, currentQuote: vigente } = encargo

  const elegidas = vigente.items.flatMap(p => p.photoIds)
  const ligas = await ligasDeFotos(
    await prisma.workOrderFile.findMany({ where: { id: { in: elegidas }, item: { workOrderId: encargo.id } }, take: elegidas.length }),
  )
  // Nadie aprueba sin ver todas las que el negocio eligió: con una menos no se enseña nada y se pide otra vez.
  if (elegidas.some(id => !ligas.has(id)))
    throw new ServiceUnavailableError('No pudimos cargar todas las fotos de este encargo. Inténtalo de nuevo.')

  const yaAprobada = vigente.id === encargo.acceptedQuoteId
  const validUntil = diaDeLaFecha(vigente.validUntil)
  const expired = !yaAprobada && estaVencida(validUntil, new Date(), venue.timezone)
  return {
    business: {
      name: venue.name,
      logo: venue.logo,
      contactPhone: venue.workOrderSettings?.contactPhone ?? null,
      timezone: venue.timezone,
    },
    folio: folioDeEncargo(encargo.number),
    status: encargo.status,
    itemNoun: venue.workOrderSettings?.itemNoun ?? 'pieza',
    howToPay: venue.workOrderSettings?.howToPay ?? null,
    ...entregaDe(encargo),
    agreed: aprobada && {
      number: aprobada.number,
      total: aprobada.total.toNumber(),
      ...entregaDe(aprobada),
      acceptedAt: aprobada.acceptedAt!.toISOString(),
      acceptedByName: aprobada.acceptedByName,
    },
    quote: {
      number: vigente.number,
      approvable: !yaAprobada && !expired && !estaCerrado(encargo),
      expired,
      total: vigente.total.toNumber(),
      depositAmount: vigente.depositAmount.toNumber(),
      validUntil,
      ...entregaDe(vigente),
      terms: vigente.terms,
      pieces: vigente.items.map(p => ({
        title: p.title,
        fields: (p.fields as unknown as PiezaVista['fields'])
          .filter(dato => dato.visibleToCustomer)
          .map(({ label, value }) => ({ label, value })),
        lines: p.lines.map(l => ({
          concept: l.concept,
          quantity: l.quantity.toNumber(),
          unitPrice: l.unitPrice.toNumber(),
          amount: l.amount.toNumber(),
        })),
        total: p.total.toNumber(),
        photos: p.photoIds.map(id => ligas.get(id)!),
      })),
    },
  }
}
