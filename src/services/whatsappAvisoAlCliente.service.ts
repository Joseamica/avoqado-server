import { Prisma, ReservationStatus, VenueStatus } from '@prisma/client'

import { canonicalPhoneE164 } from '@/utils/phone'
import prisma from '@/utils/prismaClient'

const HORA_MS = 3600_000
const DIAS_RECIENTES = 7
const CONTESTANDO_MS = 60_000

// Con el texto, los únicos tipos que se contestan.
export const NON_TEXT_TYPES = new Set(['image', 'audio', 'video', 'sticker', 'document', 'location'])

// Citas, fichas y tickets guardan el mismo celular con lada, sin lada o en el formato mexicano viejo.
// ponytail: igualdad sin índice por teléfono; sólo corre una vez por persona y hora. Si esas tablas pasan de unos cientos de miles, índice.
function formasGuardadas(phone: string): string[] {
  const canonico = canonicalPhoneE164(phone)
  if (!canonico) return [phone]
  const digitos = canonico.slice(1)
  if (!/^52\d{10}$/.test(digitos)) return [canonico, digitos]
  const diez = digitos.slice(2)
  return [canonico, digitos, diez, `+${diez}`, `+521${diez}`, `521${diez}`]
}

// El negocio por el que lo más probable es que escriba: su cita en curso o la próxima; si no, el último ticket que se le mandó; si no, su
// cita de estos días (o la que le cancelaron); si no, su última compra de estos días.
async function negocioProbable(phone: string, ahora: Date) {
  const formas = formasGuardadas(phone)
  const reciente = new Date(ahora.getTime() - DIAS_RECIENTES * 24 * HORA_MS)
  const venue = { status: { not: VenueStatus.LIVE_DEMO } }
  const select = { venue: { select: { name: true, phone: true } } }
  const suya: Prisma.ReservationWhereInput = {
    OR: [{ guestPhone: { in: formas } }, { customer: { phone: { in: formas } } }],
    venue,
  }
  const hallado =
    (await prisma.reservation.findFirst({
      where: { ...suya, endsAt: { gte: ahora }, status: { not: ReservationStatus.CANCELLED } },
      orderBy: { startsAt: 'asc' },
      select,
    })) ??
    (
      await prisma.digitalReceipt.findFirst({
        where: { recipientPhone: { in: formas }, sentAt: { gte: reciente }, payment: { venue } },
        orderBy: { sentAt: 'desc' },
        select: { payment: { select } },
      })
    )?.payment ??
    (await prisma.reservation.findFirst({ where: { ...suya, startsAt: { gte: reciente } }, orderBy: { startsAt: 'desc' }, select })) ??
    (await prisma.customer.findFirst({
      where: { phone: { in: formas }, lastVisitAt: { gte: reciente }, venue },
      orderBy: { lastVisitAt: 'desc' },
      select,
    }))
  return hallado?.venue ?? null
}

/**
 * Lo que se le contesta a un CLIENTE que escribe al número central (hz:b59097b3:D1): desde ahí sólo salen avisos y nadie lee lo que
 * entra. «Si necesitas algo de…» va en condicional porque el negocio se deduce de su teléfono. `null` = ya se le contestó hace menos de
 * una hora: no se insiste, y dos contestadoras automáticas no se quedan hablando solas.
 */
export async function avisoParaElCliente(eventId: string, phone: string, ahora = new Date()): Promise<string | null> {
  const mio = await prisma.whatsappInboundEvent.findUnique({ where: { id: eventId }, select: { receivedAt: true } })
  const llego = mio?.receivedAt ?? ahora
  const yaContestado = await prisma.whatsappInboundEvent.findFirst({
    where: {
      fromPhone: phone,
      id: { not: eventId },
      OR: [
        { replySentAt: { gt: new Date(ahora.getTime() - HORA_MS) } },
        // Tres fotos juntas entran a la vez: contesta la que llegó primero. Si ésa falla, Meta la reintenta y se contesta ahí.
        {
          processedAt: null,
          messageType: { in: ['text', ...NON_TEXT_TYPES] },
          OR: [{ receivedAt: { lt: llego, gt: new Date(llego.getTime() - CONTESTANDO_MS) } }, { receivedAt: llego, id: { lt: eventId } }],
        },
      ],
    },
    select: { id: true },
  })
  if (yaContestado) return null

  const inicio = 'Hola 👋 Este número de Avoqado sólo manda avisos: nadie lee lo que escribes aquí y tu mensaje no le llegó al negocio.'
  const negocio = await negocioProbable(phone, ahora)
  if (!negocio) return `${inicio}\n\nSi necesitas algo, comunícate directo con el negocio.`
  const telefono = negocio.phone ? (canonicalPhoneE164(negocio.phone) ?? negocio.phone.trim()) : ''
  return `${inicio}\n\nSi necesitas algo de *${negocio.name}*, comunícate directo ${telefono ? `al ${telefono}` : 'con ellos'}.`
}
