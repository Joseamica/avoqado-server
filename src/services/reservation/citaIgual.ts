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

export async function buscarCitaIgual(
  tx: Prisma.TransactionClient,
  venueId: string,
  pedido: { startsAt: Date; productIds: string[]; customerId?: string | null; guestPhone?: string | null },
): Promise<CitaQueYaExiste | null> {
  const telefonoDelCliente = pedido.customerId
    ? ((await tx.customer.findFirst({ where: { id: pedido.customerId, venueId }, select: { phone: true } }))?.phone ?? null)
    : null
  // «El mismo teléfono» es la regla de toda la plataforma (`phonesMatch`), no una propia de D9 (Codex r4 #2 y #3: cada limpieza
  // extra abría otro caso; los formatos exóticos quedan en docs/audit/huecos-extremadamente-raros.md del workspace).
  const telefonos = [pedido.guestPhone, telefonoDelCliente].filter((t): t is string => !!t && t.trim().length > 0)
  if (!pedido.customerId && telefonos.length === 0) return null

  const minuto = new Date(pedido.startsAt)
  minuto.setUTCSeconds(0, 0)
  // Codex r2 #1 y #2: la persona y los servicios se comparan aquí, no en SQL. El teléfono se guarda como se escribió («55 8765 4321»)
  // y un filtro por texto lo dejaba fuera; y un tope antes de comparar podía esconder la cita que sí coincide. Las citas activas de
  // una sucursal en UN minuto son pocas (su cupo), y se leen por páginas con el índice de sucursal, hora y estado.
  let cursor: string | undefined
  let porTelefono: CitaQueYaExiste | null = null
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
      const mismaFicha = !!pedido.customerId && c.customerId === pedido.customerId
      if (!mismaFicha && (porTelefono || !telefonos.some(t => phonesMatch(t, c.guestPhone) || phonesMatch(t, c.customer?.phone)))) {
        continue
      }
      let servicios: string[]
      try {
        servicios = reservationBookedProductIds(c)
      } catch {
        continue
      }
      if (!mismosServicios(servicios, pedido.productIds)) continue
      // Codex r5 #1: la de la MISMA ficha gana a la de otra persona que comparte el teléfono.
      if (mismaFicha) return comoCitaQueYaExiste(c)
      porTelefono = comoCitaQueYaExiste(c)
    }
    if (candidatas.length < PAGINA) return porTelefono
    cursor = candidatas[candidatas.length - 1].id
  }
}

function comoCitaQueYaExiste(c: {
  id: string
  confirmationCode: string
  startsAt: Date
  guestName: string | null
  customer: { firstName: string | null; lastName: string | null } | null
}): CitaQueYaExiste {
  const nombreDelCliente = [c.customer?.firstName, c.customer?.lastName].filter(Boolean).join(' ').trim()
  return {
    id: c.id,
    confirmationCode: c.confirmationCode,
    startsAt: c.startsAt.toISOString(),
    nombre: nombreDelCliente || c.guestName || null,
  }
}
