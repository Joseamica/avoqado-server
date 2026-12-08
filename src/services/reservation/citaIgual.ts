/**
 * hz:fa9494ad:D9 · «Puede que esta cita ya exista». Antes de crear una cita desde el POS nuevo (`checkDuplicates`), se busca una cita
 * ACTIVA de la misma persona, a la misma hora (al minuto: el POS la ve al minuto; una del MCP puede traer segundos) y con los mismos
 * servicios (comparados ya normalizados: el escalar viejo `productId` y la lista `[A]` son lo mismo; `A` y `A + B` no). La misma
 * persona = el mismo cliente, o el mismo teléfono comparado completo (`phonesMatch`), aunque se haya escrito con espacios o guiones.
 * Sin cliente ni teléfono no se puede saber: no se avisa. Sólo citas de servicio: las clases tienen su propio flujo.
 */
import type { Prisma } from '@prisma/client'
import { phonesMatch } from '@/utils/phone'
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

/** Páginas de la búsqueda: todas las citas activas de ESE minuto en la sucursal, por partes (Codex r3 #6: sin tope que esconda). */
const PAGINA = 100

/** Codex r3 #3: sin espacios ni signos antes de comparar, para que «+55 2468 1357» se lea como el «+5524681357» histórico. */
const sinFormato = (t: string | null | undefined) => (t ? t.replace(/[\s\-().]/g, '') : t)

export async function buscarCitaIgual(
  tx: Prisma.TransactionClient,
  venueId: string,
  pedido: { startsAt: Date; productIds: string[]; customerId?: string | null; guestPhone?: string | null },
): Promise<CitaQueYaExiste | null> {
  const telefonoDelCliente = pedido.customerId
    ? ((await tx.customer.findFirst({ where: { id: pedido.customerId, venueId }, select: { phone: true } }))?.phone ?? null)
    : null
  const telefonos = [pedido.guestPhone, telefonoDelCliente].map(sinFormato).filter((t): t is string => !!t && t.length > 0)
  if (!pedido.customerId && telefonos.length === 0) return null

  const minuto = new Date(pedido.startsAt)
  minuto.setUTCSeconds(0, 0)
  // Codex r2 #1 y #2: la persona y los servicios se comparan aquí, no en SQL. El teléfono se guarda como se escribió («55 8765 4321»)
  // y un filtro por texto lo dejaba fuera; y un tope antes de comparar podía esconder la cita que sí coincide. Las citas activas de
  // una sucursal en UN minuto son pocas (su cupo), y se leen por páginas con el índice de sucursal, hora y estado.
  let cursor: string | undefined
  for (;;) {
    const candidatas = await tx.reservation.findMany({
      where: {
        venueId,
        classSessionId: null,
        status: { in: [...ACTIVAS] },
        startsAt: { gte: minuto, lt: new Date(minuto.getTime() + 60_000) },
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
      orderBy: { id: 'asc' },
      take: PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const c of candidatas) {
      const mismaPersona =
        (!!pedido.customerId && c.customerId === pedido.customerId) ||
        telefonos.some(t => phonesMatch(t, sinFormato(c.guestPhone)) || phonesMatch(t, sinFormato(c.customer?.phone)))
      if (!mismaPersona) continue
      let servicios: string[]
      try {
        servicios = reservationBookedProductIds(c)
      } catch {
        continue
      }
      if (!mismosServicios(servicios, pedido.productIds)) continue
      const nombreDelCliente = [c.customer?.firstName, c.customer?.lastName].filter(Boolean).join(' ').trim()
      return {
        id: c.id,
        confirmationCode: c.confirmationCode,
        startsAt: c.startsAt.toISOString(),
        nombre: nombreDelCliente || c.guestName || null,
      }
    }
    if (candidatas.length < PAGINA) return null
    cursor = candidatas[candidatas.length - 1].id
  }
}
