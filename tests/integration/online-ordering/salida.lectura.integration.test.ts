/**
 * Integración (base REAL desechable) — Shake al salir de clase (hz:a5bfc2b4:D1): la salida de una reserva.
 *
 * La clienta se queda con el código de cuando reservó. Aunque después cambie de clase o el estudio mueva la hora, la salida es la de la
 * clase de HOY: se lee cada vez de la clase, nunca de una copia. Los cambios los hacen los servicios reales.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))
// La de verdad, pero una prueba mete otro cambio de clase justo después de que conteste.
jest.mock('@/services/reservation/createOrderFromReservation', () => {
  const real = jest.requireActual('@/services/reservation/createOrderFromReservation')
  return { ...real, leerReservaDeHoy: jest.fn(real.leerReservaDeHoy) }
})

import prisma from '@/utils/prismaClient'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { claseEnPie, leerSalida } from '@/services/online-ordering/salida/salidaDeLaReserva'
import { leerReservaDeHoy } from '@/services/reservation/createOrderFromReservation'
import { H, mundoDeSalida } from './salida.mundo'

describe('Shake al salir: leerSalida y claseEnPie (integración, base real)', () => {
  const m = mundoDeSalida({ clave: 'lectura' })
  const { reserva, cambiar } = m
  /** Una clase de 60 min que empieza dentro de `horas`. */
  const clase = (horas: number, c?: Parameters<typeof m.clase>[1]) => m.clase(new Date(Date.now() + horas * H), c)
  const porId = (reservaId: string) => leerSalida(prisma, { venueId: m.venueId, reservaId })
  const porCodigo = (confirmationCode: string) => leerSalida(prisma, { venueId: m.venueId, confirmationCode })

  it('una reserva de clase: su clase, sus horas y de quién es; igual por id, por código y dentro de una transacción', async () => {
    const sesion = await clase(20)
    const r = await reserva(sesion)
    const esperada = {
      reservaDeHoyId: r.id,
      customerId: m.clientaId,
      reservaStatus: 'CONFIRMED',
      classSessionId: sesion.id,
      clase: 'Yoga',
      claseStatus: 'SCHEDULED',
      empieza: sesion.startsAt,
      salida: sesion.endsAt,
    }

    expect(await porId(r.id)).toEqual(esperada)
    expect(await porCodigo(r.confirmationCode)).toEqual(esperada)
    expect(await prisma.$transaction(tx => leerSalida(tx, { venueId: m.venueId, reservaId: r.id }))).toEqual(esperada)
  })

  it('🔴 cambio de clase (dos veces): con el id o el código viejos devuelve la reserva nueva y su salida', async () => {
    const [a, b, c] = [await clase(20), await clase(22), await clase(24)]
    const vieja = await reserva(a)
    const segunda = await cambiar(vieja.id, b.id)
    const nueva = await cambiar(segunda.id, c.id)
    const hoy = { reservaDeHoyId: nueva.id, reservaStatus: 'CONFIRMED', classSessionId: c.id, empieza: c.startsAt, salida: c.endsAt }

    expect(await porId(vieja.id)).toMatchObject(hoy)
    expect(await porCodigo(vieja.confirmationCode)).toMatchObject(hoy)
    expect(await porId(nueva.id)).toMatchObject(hoy)
  })

  it('🔴 la clase cambia OTRA vez mientras se lee: sigue hasta la de hoy, no contesta la que se acaba de cancelar', async () => {
    const [a, b] = [await clase(20), await clase(22)]
    const vieja = await reserva(a)
    let nueva = ''
    jest.mocked(leerReservaDeHoy).mockImplementationOnce(async (_db, { reservationId }) => {
      nueva = (await cambiar(vieja.id, b.id)).id
      return reservationId
    })

    expect(await porId(vieja.id)).toMatchObject({ reservaDeHoyId: nueva, classSessionId: b.id, salida: b.endsAt })
  })

  it('🔴 el estudio mueve la clase: la salida nueva, también para una reserva «No llegó» (que conserva la hora vieja en su copia)', async () => {
    const sesion = await clase(20)
    const viva = await reserva(sesion)
    const noLlego = await reserva(sesion, { status: 'NO_SHOW' })
    const nueva = { empieza: new Date(sesion.startsAt.getTime() + 3 * H), salida: new Date(sesion.endsAt.getTime() + 3 * H) }

    await m.mover(sesion, nueva.empieza)

    expect(await porId(viva.id)).toMatchObject(nueva)
    expect(await porId(noLlego.id)).toMatchObject(nueva)
  })

  it('reserva de otro negocio, cita sin clase o id inexistente → null, por id y por código', async () => {
    const ajena = await reserva(await clase(20, { venueId: m.otroVenueId, productId: await m.producto(m.otroVenueId) }), {
      venueId: m.otroVenueId,
      customerId: null,
      productId: null,
    })
    const cita = await reserva({ id: null, startsAt: new Date(Date.now() + 20 * H), endsAt: new Date(Date.now() + 21 * H) })

    for (const r of [ajena, cita, { id: 'no-existe', confirmationCode: 'NO-EXISTE' }]) {
      expect(await porId(r.id)).toBeNull()
      expect(await porCodigo(r.confirmationCode)).toBeNull()
    }
    // La ajena sí existe: en su negocio sí se lee.
    expect(await leerSalida(prisma, { venueId: m.otroVenueId, reservaId: ajena.id })).toMatchObject({ reservaDeHoyId: ajena.id })
  })

  describe('claseEnPie', () => {
    it('🔴 clase cancelada con la reserva CHECKED_IN (la cancelación no la toca) → false', async () => {
      const sesion = await clase(20)
      const r = await reserva(sesion, { status: 'CHECKED_IN' })
      expect(claseEnPie((await porId(r.id))!)).toBe(true)

      await cancelClassSession(m.venueId, sesion.id)

      const s = (await porId(r.id))!
      expect(s).toMatchObject({ reservaStatus: 'CHECKED_IN', claseStatus: 'CANCELLED' })
      expect(claseEnPie(s)).toBe(false)
    })

    it.each([
      ['NO_SHOW', true],
      ['CANCELLED', false],
    ] as const)('reserva %s con la clase SCHEDULED → %s', async (status, enPie) => {
      const r = await reserva(await clase(20), { status })
      expect(claseEnPie((await porId(r.id))!)).toBe(enPie)
    })
  })
})
