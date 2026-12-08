/**
 * hz:fa9494ad:D9 · «Puede que esta cita ya exista». Antes de crear una cita desde el POS nuevo (`checkDuplicates`), se busca una cita
 * ACTIVA de la misma persona, a la misma hora (al minuto: el POS la ve al minuto; una del MCP puede traer segundos) y con los mismos
 * servicios (comparados ya normalizados: el escalar viejo `productId` y la lista `[A]` son lo mismo; `A` y `A + B` no). La misma
 * persona = el mismo cliente, o el mismo teléfono comparado completo (`phonesMatch`; los últimos 10 dígitos sólo filtran en SQL).
 * Sin cliente ni teléfono no se puede saber: no se avisa. Sólo citas de servicio: las clases tienen su propio flujo.
 */
import type { Prisma } from '@prisma/client'
import { phoneLast10, phonesMatch } from '@/utils/phone'
import { reservationBookedProductIds } from '@/services/reservation/resolveAppointmentWindow'

export const POSSIBLE_DUPLICATE_RESERVATION = 'POSSIBLE_DUPLICATE_RESERVATION'
export const MENSAJE_CITA_DUPLICADA = 'Puede que esta cita ya exista.'

export interface CitaQueYaExiste {
  id: string
  confirmationCode: string
  startsAt: string
  nombre: string | null
}

/** Las que cuentan: una cancelada, completada o «No se presentó» no es la misma cita. */
const ACTIVAS = ['PENDING', 'CONFIRMED', 'CHECKED_IN'] as const

const mismosServicios = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|')

export async function buscarCitaIgual(
  tx: Prisma.TransactionClient,
  venueId: string,
  pedido: { startsAt: Date; productIds: string[]; customerId?: string | null; guestPhone?: string | null },
): Promise<CitaQueYaExiste | null> {
  const telefonoDelCliente = pedido.customerId
    ? ((await tx.customer.findFirst({ where: { id: pedido.customerId, venueId }, select: { phone: true } }))?.phone ?? null)
    : null
  const telefonos = [pedido.guestPhone, telefonoDelCliente].filter((t): t is string => !!t && t.trim().length > 0)
  const ultimos10 = [...new Set(telefonos.map(phoneLast10).filter((t): t is string => !!t))]
  if (!pedido.customerId && ultimos10.length === 0) return null

  const minuto = new Date(pedido.startsAt)
  minuto.setUTCSeconds(0, 0)
  const quien: Prisma.ReservationWhereInput[] = []
  if (pedido.customerId) quien.push({ customerId: pedido.customerId })
  for (const u of ultimos10) {
    quien.push({ guestPhone: { endsWith: u } }, { customer: { phone: { endsWith: u } } })
  }

  const candidatas = await tx.reservation.findMany({
    where: {
      venueId,
      classSessionId: null,
      status: { in: [...ACTIVAS] },
      startsAt: { gte: minuto, lt: new Date(minuto.getTime() + 60_000) },
      OR: quien,
    },
    select: {
      id: true,
      confirmationCode: true,
      startsAt: true,
      productId: true,
      productIds: true,
      customerId: true,
      guestName: true,
      guestPhone: true,
      customer: { select: { firstName: true, lastName: true, phone: true } },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 20,
  })

  for (const c of candidatas) {
    let servicios: string[]
    try {
      servicios = reservationBookedProductIds(c)
    } catch {
      continue
    }
    if (!mismosServicios(servicios, pedido.productIds)) continue
    const mismaPersona =
      (!!pedido.customerId && c.customerId === pedido.customerId) ||
      telefonos.some(t => phonesMatch(t, c.guestPhone) || phonesMatch(t, c.customer?.phone))
    if (!mismaPersona) continue
    const nombreDelCliente = [c.customer?.firstName, c.customer?.lastName].filter(Boolean).join(' ').trim()
    return {
      id: c.id,
      confirmationCode: c.confirmationCode,
      startsAt: c.startsAt.toISOString(),
      nombre: nombreDelCliente || c.guestName || null,
    }
  }
  return null
}
