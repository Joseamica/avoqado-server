/**
 * Lo que ve el cliente desde su liga: la última cotización que se le mandó y lo que ya aprobó.
 *
 * Todo sale campo por campo, nunca una fila entera: un dato nuevo no llega a la calle hasta que alguien lo escriba aquí. El borrador ni
 * se lee.
 */
import { Prisma } from '@prisma/client'
import { ServiceUnavailableError } from '@/errors/AppError'
import { isDemoVenue, NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { TRACKING_TOKEN_PATTERN } from '@/services/online-ordering/trackingToken'
import { NOMBRE_DEL_METODO } from '@/services/shared/seccionDelCobro'
import prisma from '@/utils/prismaClient'
import { estaCerrado } from './candado'
import { PARA_SU_SALDO, saldoDe, type ParaSuSaldo } from './cuenta'
import { abonosOriginales } from './dinero'
import { seOfrecenEncargos } from './disponibles'
import { ligasDeFotos } from './fotos.service'
import { diaDe, diaDeLaFecha, estaVencida, folioDeEncargo } from './reglas'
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

/**
 * Un renglón por abono, como quedó: con sus correcciones y sin lo que se le regresó. Suman lo que el negocio se quedó, y el que se le
 * regresó completo no sale.
 */
function abonosDe({ orders }: Pick<ParaSuSaldo, 'orders'>, zona: string): NonNullable<EncargoPublico['payments']> {
  const pagos = orders.flatMap(o => o.payments).sort((a, b) => +a.createdAt - +b.createdAt)
  const originales = abonosOriginales(pagos)
  const quedo = new Map<string, Prisma.Decimal>()
  for (const p of pagos) {
    const { id } = originales.get(p.id)!
    quedo.set(id, p.amount.plus(quedo.get(id) ?? 0))
  }
  return pagos.flatMap(({ id, createdAt, method }) => {
    const amount = quedo.get(id)?.toNumber() ?? 0
    return amount > 0 ? [{ on: diaDe(createdAt, zona), label: NOMBRE_DEL_METODO[method], amount }] : []
  })
}

/**
 * El dinero de un encargo aprobado. «Recibido» ya trae lo de antes de usar Avoqado, y lo que se le regresó sin que lo deba va aparte: así al
 * cliente le cierra la suma. Cancelado uno que trae dinero de antes, no dice con cuánto se quedó el negocio: no lo sabemos.
 */
function dineroDelCliente(encargo: ParaSuSaldo, zona: string): Partial<EncargoPublico> {
  const { recibido, perdonado, regresado, falta, anticipoQueFalta, vence } = saldoDe(encargo)
  const antes = encargo.receivedBefore ?? new Prisma.Decimal(0)
  return {
    received: recibido.plus(antes).toNumber(),
    forgiven: perdonado.toNumber(),
    remaining: falta.toNumber(),
    depositMissing: anticipoQueFalta.toNumber(),
    dueOn: vence,
    payments: abonosDe(encargo, zona),
    ...(antes.greaterThan(0) && { receivedBefore: antes.toNumber() }),
    ...(regresado.greaterThan(0) && { returned: regresado.toNumber() }),
    ...(encargo.status === 'CANCELLED' && antes.isZero() && { kept: recibido.toNumber(), returned: regresado.toNumber() }),
  }
}

export async function leerEncargoPublico(token: string): Promise<EncargoPublico | null> {
  const encargo = await prisma.workOrder.findUnique({
    where: suLiga(token),
    select: {
      ...PARA_SU_SALDO,
      id: true,
      number: true,
      promisedOn: true,
      promisedTime: true,
      acceptedQuoteId: true,
      venue: {
        select: {
          name: true,
          logo: true,
          timezone: true,
          status: true,
          workOrderSettings: { select: { itemNoun: true, howToPay: true, contactPhone: true } },
        },
      },
      acceptedQuote: {
        select: {
          ...PARA_SU_SALDO.acceptedQuote.select,
          ...{ number: true, promisedOn: true, promisedTime: true, acceptedAt: true, acceptedByName: true },
        },
      },
      // Las piezas vivas que todavía no están listas.
      _count: { select: { items: { where: { addedAt: { not: null }, removedAt: null, readyAt: null } } } },
      currentQuote: {
        select: {
          id: true,
          number: true,
          ivaTratamiento: true,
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
  // Un ejemplo no recibe dinero ni llamadas de nadie.
  const demo = isDemoVenue(venue.status)
  return {
    business: {
      name: venue.name,
      logo: venue.logo,
      contactPhone: (!demo && venue.workOrderSettings?.contactPhone) || null,
      timezone: venue.timezone,
    },
    folio: folioDeEncargo(encargo.number),
    status: encargo.status,
    itemNoun: venue.workOrderSettings?.itemNoun ?? 'pieza',
    howToPay: (!demo && venue.workOrderSettings?.howToPay) || null,
    ...(demo && { demo }),
    ready: encargo.status === 'ACCEPTED' && encargo._count.items === 0,
    taxIncluded: vigente.ivaTratamiento === 'IVA_16' || vigente.ivaTratamiento === 'IVA_8',
    ...(aprobada && dineroDelCliente(encargo, venue.timezone)),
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
