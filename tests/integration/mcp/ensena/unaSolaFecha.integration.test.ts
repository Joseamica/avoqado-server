/** hz:nube0000:na2e9b25 · `set_reservation_special_dates`: cerrar un solo día, ponerle otro horario o quitárselo. */
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { enLetra, otroDia } from '@/services/reservation/ratoAbierto'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('una-sola-fecha', registerReservationTools)
const TABLA = 'ReservationDateOverride'
const uno = otroDia(formatInTimeZone(new Date(), 'America/Mexico_City', 'yyyy-MM-dd'), 10)
const dos = otroDia(uno, 1)
const CONFIRMA = { dice: 'Confirma con el operador; luego vuelve a llamar con confirm:true.', regla: 'es la instrucción para confirmar' }
const nada = { total: 0, reservations: [] }

ensena('set_reservation_special_dates', 'cerrar dos días seguidos', ['venueId', 'from', 'to', 'action=CLOSE'], async () => {
  const { venueId, owner } = mundo.m
  await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
  const cerrado = (date: string) => ({ tabla: TABLA, es: { venueId, date }, a: { enabled: false, ranges: [], createdById: owner } })
  return {
    c: mundo.c,
    conocidos: [venueId, owner],
    pedir: { venueId, from: uno, to: dos, action: 'CLOSE' },
    mensaje: [
      { dice: `Del ${enLetra(uno)} al ${enLetra(dos)} cierras: nadie puede reservar en línea.`, guarda: [cerrado(uno), cerrado(dos)] },
      CONFIRMA,
    ],
    datos: { reservationsOutside: 0 },
    contesta: { ok: true, specialDates: [uno, dos].map(date => ({ date, enabled: false, ranges: [] })), outside: nada },
  }
})

ensena(
  'set_reservation_special_dates',
  'otro horario ese día, con una reserva que queda fuera',
  ['venueId', 'from', 'action=HOURS', 'ranges[].open', 'ranges[].close'],
  async () => {
    const { venueId, owner } = mundo.m
    await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
    await prisma.reservation.deleteMany({ where: { venueId } })
    const startsAt = new Date(`${uno}T18:00:00.000-06:00`)
    const endsAt = new Date(`${uno}T19:00:00.000-06:00`)
    const suya = await prisma.reservation.create({
      data: {
        venueId,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        confirmationCode: `UF-${uno}`,
        partySize: 2,
        guestName: 'Ana',
      },
    })
    const ranges = [
      { open: '10:00', close: '13:00' },
      { open: '14:00', close: '16:30' },
    ]
    return {
      c: mundo.c,
      conocidos: [venueId, owner, 1, suya.partySize],
      pedir: { venueId, from: uno, action: 'HOURS', ranges },
      mensaje: [
        {
          dice: `El ${enLetra(uno)} recibes reservas en línea de 10:00 a 13:00 y de 14:00 a 16:30.`,
          guarda: { tabla: TABLA, es: { venueId, date: uno }, a: { enabled: true, ranges, createdById: owner } },
        },
        {
          dice: `1 reserva queda fuera del horario del ${enLetra(uno)} y su madrugada. Sigue en pie.`,
          sigueIgual: { tabla: 'Reservation', es: { id: suya.id, status: 'CONFIRMED' } },
        },
        CONFIRMA,
      ],
      datos: { reservationsOutside: 1 },
      contesta: {
        ok: true,
        specialDates: [{ date: uno, enabled: true, ranges }],
        outside: {
          total: 1,
          reservations: [
            {
              id: suya.id,
              confirmationCode: suya.confirmationCode,
              startsAt: startsAt.toISOString(),
              partySize: 2,
              name: 'Ana',
              service: null,
            },
          ],
        },
      },
    }
  },
)

ensena('set_reservation_special_dates', 'volver al horario de la semana', ['venueId', 'from', 'action=REMOVE'], async () => {
  const { venueId, owner } = mundo.m
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.reservationDateOverride.deleteMany({ where: { venueId } })
  await prisma.reservationDateOverride.create({ data: { venueId, date: uno, enabled: false, ranges: [] } })
  return {
    c: mundo.c,
    conocidos: [venueId, owner],
    pedir: { venueId, from: uno, action: 'REMOVE' },
    mensaje: [
      {
        dice: `El ${enLetra(uno)} vuelves a tu horario de la semana.`,
        guarda: { tabla: TABLA, es: { venueId, date: uno }, de: { enabled: false, ranges: [] }, a: null },
      },
      CONFIRMA,
    ],
    datos: { reservationsOutside: 0 },
    contesta: { ok: true, specialDates: [], outside: nada },
  }
})
