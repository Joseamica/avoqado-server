/** hz:dfe25992:D22 · `configure_reservations`: cuánto se queda en línea cada grupo en su mesa. Los demás ajustes ya existían sin su caso. */
import prisma from '@/utils/prismaClient'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('ajustes-de-reservas', registerReservationTools)

const cambiarDuracion = async (de: number | null, a: number | null) => {
  const { venueId, owner } = mundo.m
  await prisma.reservationSettings.upsert({
    where: { venueId },
    create: { venueId, tableDurationMin: de },
    update: { tableDurationMin: de },
  })
  const antes = await getReservationSettings(venueId)
  const label = 'Duración de la mesa en línea (min; null = automática, según el grupo)'
  return {
    c: mundo.c,
    conocidos: [venueId, owner],
    pedir: { venueId, tableDurationMin: a },
    mensaje: [
      {
        dice: `Vas a cambiar 1 ajuste(s):\n• ${label}: ${de} → ${a}\n\nConfirma con el operador que esto es lo que pidió; luego vuelve a llamar con confirm:true.`,
        guarda: { tabla: 'ReservationSettings', es: { venueId }, de: { tableDurationMin: de }, a: { tableDurationMin: a } },
      },
    ],
    datos: { changes: [{ field: 'tableDurationMin', label, from: de, to: a }] },
    contesta: {
      ok: true,
      changed: ['tableDurationMin'],
      settings: { ...antes, scheduling: { ...antes.scheduling, tableDurationMin: a } },
      specialDates: [],
    },
  }
}

ensena('configure_reservations', 'los minutos que se queda cada grupo', ['venueId', 'tableDurationMin'], () => cambiarDuracion(null, 90))
ensena('configure_reservations', 'de regreso a automática', ['venueId', 'tableDurationMin'], () => cambiarDuracion(90, null))

/** hz:d3f49dab:D1 · «Calendario en la caja»: el «antes» es lo que hoy ven las cajas, no el null de quien no ha decidido. */
const cambiarCalendario = async (de: boolean, a: boolean) => {
  const { venueId, owner } = mundo.m
  await prisma.reservationSettings.upsert({
    where: { venueId },
    create: { venueId, calendarInPos: de },
    update: { calendarInPos: de },
  })
  const label = 'Calendario en la caja (todas las de la sucursal)'
  return {
    c: mundo.c,
    conocidos: [venueId, owner],
    pedir: { venueId, calendarInPos: a },
    mensaje: [
      {
        dice: `Vas a cambiar 1 ajuste(s):\n• ${label}: ${de} → ${a}\n\nConfirma con el operador que esto es lo que pidió; luego vuelve a llamar con confirm:true.`,
        guarda: { tabla: 'ReservationSettings', es: { venueId }, de: { calendarInPos: de }, a: { calendarInPos: a } },
      },
    ],
    datos: { changes: [{ field: 'calendarInPos', label, from: de, to: a }] },
    contesta: {
      ok: true,
      changed: ['calendarInPos'],
      settings: { ...(await getReservationSettings(venueId)), calendarInPos: a },
      specialDates: [],
    },
  }
}

ensena('configure_reservations', 'poner el Calendario en la caja', ['venueId', 'calendarInPos=true'], () => cambiarCalendario(false, true))
ensena('configure_reservations', 'quitar el Calendario de la caja', ['venueId', 'calendarInPos=false'], () =>
  cambiarCalendario(true, false),
)
