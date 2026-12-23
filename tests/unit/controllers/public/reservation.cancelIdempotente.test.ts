import * as publicController from '@/controllers/public/reservation.public.controller'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'
import * as settingsService from '@/services/dashboard/reservationSettings.service'
import emailService from '@/services/email.service'
import { BadRequestError } from '@/errors/AppError'
import { prismaMock } from '../../../__helpers__/setup'

/** Las clases devueltas que puede usar (la cuenta de `clasesDevueltas`, la misma de la liga de la cancelada). */
const devueltas = (n: number | null) => prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: n } } as any)

/**
 * hz:cf6cbc51:D1 (founder, 7-dic: «como Stripe»): cancelar desde la liga de la clienta es idempotente. Si se perdió la respuesta
 * de su cancelación y la página la repite, el SERVIDOR contesta «Cancelada» en vez de «ya no se puede cancelar en línea».
 */
describe('cancelar desde la liga de la clienta es idempotente', () => {
  const futuro = new Date(Date.now() + 48 * 3_600_000)
  const base = {
    id: 'res-1',
    venueId: 'venue-1',
    // Lo que devuelve getReservationByCancelSecret: la liga es de esta misma reserva (hz:ea4f509b:D2).
    idDeLaLiga: 'res-1',
    confirmationCode: 'ABC123',
    startsAt: futuro,
    guestEmail: 'clienta@example.com',
    guestName: 'Clienta',
    depositStatus: 'PAID',
    venue: { timezone: 'America/Mexico_City', name: 'Negocio', slug: 'negocio' },
  }
  const cancelada = { ...base, status: 'CANCELLED', cancelledAt: new Date('2026-12-07T07:00:00Z'), depositStatus: 'REFUNDED' }

  function llamar() {
    const req: any = { params: { venueSlug: 'negocio', cancelSecret: 'secreto' }, body: {} }
    const res: any = { json: jest.fn() }
    const next = jest.fn()
    return { req, res, next, correr: () => publicController.cancelReservation(req, res, next) }
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      cancellation: { allowCustomerCancel: true, minHoursBeforeStart: 2 },
    } as any)
    jest.spyOn(emailService, 'sendReservationCancelledEmail').mockResolvedValue(undefined as any)
    devueltas(null)
  })

  // hz:ea4f509b:D2 (Codex r6 #3): «ya cancelada» pasa por el servicio, que no vuelve a cancelar ni devolver clases, pero termina la
  // devolución del depósito que la cancelación dejó pedida si se perdió su acuse antes de llegar a Stripe.
  const yaCancelada = () =>
    jest
      .spyOn(reservationService, 'cancelReservation')
      .mockResolvedValue({ ...cancelada, creditsRefunded: 0, yaEstabaCancelada: true } as any)

  it('ya estaba cancelada → 200 «CANCELLED» por el servicio, sin mandar otro correo', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(cancelada as any)
    const cancelar = yaCancelada()
    const { res, next, correr } = llamar()
    await correr()
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ confirmationCode: 'ABC123', status: 'CANCELLED', cancelledAt: cancelada.cancelledAt, creditsRefunded: 0 }),
    )
    expect(cancelar).toHaveBeenCalledWith('venue-1', 'res-1', 'CUSTOMER', undefined, { decididaEn: expect.any(Date) })
    expect(emailService.sendReservationCancelledEmail).not.toHaveBeenCalled()
  })

  // hz:6ecaa6e1:D2 (full-testing, 8-dic): la respuesta repetida dice la clase que ya se le devolvió, no «0».
  it('ya estaba cancelada con una clase devuelta → la repetición contesta creditsRefunded 1', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(cancelada as any)
    yaCancelada()
    devueltas(1)
    const { res, next, correr } = llamar()
    await correr()
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', creditsRefunded: 1 }))
    expect(prismaMock.creditTransaction.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'venue-1', reservationId: 'res-1' }) }),
    )
  })

  it('ya estaba cancelada y fuera de plazo → igual 200 (no «No se puede cancelar con menos de…»)', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      ...cancelada,
      startsAt: new Date(Date.now() + 30 * 60_000),
    } as any)
    yaCancelada()
    const { res, next, correr } = llamar()
    await correr()
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED' }))
  })

  it('dos a la vez: la que pierde la carrera relee y contesta «CANCELLED» con lo que quedó', async () => {
    jest
      .spyOn(reservationService, 'getReservationByCancelSecret')
      .mockResolvedValueOnce({ ...base, status: 'CONFIRMED' } as any)
      .mockResolvedValueOnce(cancelada as any)
    jest
      .spyOn(reservationService, 'cancelReservation')
      .mockRejectedValue(new BadRequestError('La reservacion ya fue modificada por otro proceso. Recarga e intenta de nuevo.'))
    const { res, next, correr } = llamar()
    await correr()
    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', creditsRefunded: 0 }))
    expect(emailService.sendReservationCancelledEmail).not.toHaveBeenCalled()
  })

  it('falla y NO quedó cancelada → el error sigue su camino', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({ ...base, status: 'CONFIRMED' } as any)
    const error = new Error('se cayó la base')
    jest.spyOn(reservationService, 'cancelReservation').mockRejectedValue(error)
    const { res, next, correr } = llamar()
    await correr()
    expect(next).toHaveBeenCalledWith(error)
    expect(res.json).not.toHaveBeenCalled()
  })

  it('sigue rechazando de verdad: completada → «ya no se puede cancelar en línea»', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({ ...base, status: 'COMPLETED' } as any)
    const { res, next, correr } = llamar()
    await correr()
    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0].message).toBe('Esta reservación ya no se puede cancelar en línea. Contacta al negocio directamente.')
  })

  // hz:6ecaa6e1:D2: si el ESTUDIO movió la clase, el plazo para cancelar en línea se estira hasta que empiece.
  describe('clase movida por el estudio (hz:6ecaa6e1:D2)', () => {
    const enMediaHora = { ...base, status: 'CONFIRMED', startsAt: new Date(Date.now() + 30 * 60_000) }

    it('regresión: sin cambio del estudio, a media hora sigue «No se puede cancelar con menos de 2 horas…»', async () => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(enMediaHora as any)
      const cancelar = jest.spyOn(reservationService, 'cancelReservation')
      const { res, next, correr } = llamar()
      await correr()
      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0].message).toContain('No se puede cancelar con menos de 2 horas')
      expect(cancelar).not.toHaveBeenCalled()
    })

    it('con la clase movida por el estudio, a media hora sí deja cancelar', async () => {
      devueltas(1)
      jest
        .spyOn(reservationService, 'getReservationByCancelSecret')
        .mockResolvedValue({ ...enMediaHora, classTimeChangedAt: new Date() } as any)
      const cancelar = jest
        .spyOn(reservationService, 'cancelReservation')
        .mockResolvedValue({ ...enMediaHora, status: 'CANCELLED', creditsRefunded: 1, yaEstabaCancelada: false } as any)
      const { res, next, correr } = llamar()
      await correr()
      expect(next).not.toHaveBeenCalled()
      // Codex r2 #1: el servicio decide la devolución con el MISMO momento con que la liga admitió la cancelación (antes del inicio).
      const { decididaEn } = cancelar.mock.calls[0][4] as { decididaEn: Date }
      expect(cancelar).toHaveBeenCalledWith('venue-1', 'res-1', 'CUSTOMER', undefined, { decididaEn })
      expect(decididaEn.getTime()).toBeLessThan(enMediaHora.startsAt.getTime())
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', creditsRefunded: 1 }))
    })

    // Codex r3 #2: la petición llegó un segundo antes del inicio y leer los ajustes tardó; el plazo se mide con cuándo llegó.
    it('llegó antes del inicio de la clase movida: pasa aunque el guardia corra ya empezada', async () => {
      const inicio = new Date('2026-12-09T16:00:00Z')
      jest.useFakeTimers({ now: new Date(inicio.getTime() - 1_000), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
      try {
        jest
          .spyOn(reservationService, 'getReservationByCancelSecret')
          .mockResolvedValue({ ...enMediaHora, startsAt: inicio, classTimeChangedAt: new Date('2026-12-09T10:00:00Z') } as any)
        jest.spyOn(settingsService, 'getReservationSettings').mockImplementation(async () => {
          jest.setSystemTime(new Date(inicio.getTime() + 1_000))
          return { cancellation: { allowCustomerCancel: true, minHoursBeforeStart: 2 } } as any
        })
        const cancelar = jest
          .spyOn(reservationService, 'cancelReservation')
          .mockResolvedValue({ ...enMediaHora, status: 'CANCELLED', creditsRefunded: 1, yaEstabaCancelada: false } as any)
        const { next, correr } = llamar()
        await correr()
        expect(next).not.toHaveBeenCalled()
        expect((cancelar.mock.calls[0][4] as { decididaEn: Date }).decididaEn.getTime()).toBe(inicio.getTime() - 1_000)
      } finally {
        jest.useRealTimers()
      }
    })
  })
})
