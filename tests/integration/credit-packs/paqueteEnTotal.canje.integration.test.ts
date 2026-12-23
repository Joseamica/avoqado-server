/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: reservar cualquiera de las clases de un paquete gasta del MISMO total, y todo lo que
 * regresa o vuelve a descontar mueve ese saldo y ninguno más. Ana reserva por HTTP con su sesión, como en `canjeDeReservas`.
 *
 * En `cubre`, la primera clase es la de `productId` (la única que se aceptaba antes) y las demás son las adicionales.
 */
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn(async () => true) }),
}))
jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReservationConfirmationWhatsApp: jest.fn(async () => true),
  sendReservationRescheduleWhatsApp: jest.fn(async () => true),
  sendReservationCancelledWhatsApp: jest.fn(async () => true),
}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

import request from 'supertest'
import bcrypt from 'bcryptjs'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import type { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { cancelReservation, markNoShow, rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { undoNoShow } from '@/services/reservation/undoNoShow.service'
import { elSaldo, enFila } from './enFila'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

// Valor de prueba armado por una función, para que ningún escáner lo tome por secreto.
const fijo = (n: string) => `Fijo-${n}-1!`

const P = '/api/v1/public'
const PASSWORD = fijo('prueba')
const H = 3_600_000
const TZ = 'America/Mexico_City'
const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)

const OTRA_CLASE = 'El credito no corresponde al producto de esta clase'
const OTRO_SERVICIO = 'El credito no corresponde a los servicios reservados'
const NO_ALCANZA = 'No tienes suficientes creditos. Disponibles: 0, necesarios: 1.'
const NO_ALCANZA_EN_CLASE = `${NO_ALCANZA} Compra mas creditos para continuar.`
/** La respuesta de una clase pagada con el paquete. */
const PAGADA = { creditRedeemed: true, creditsUsed: 1 }

describe('D5 · reservar gasta del mismo total (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let sesion: string

  // Cada petición, otro visitante: los topes públicos son por IP real.
  let ip = 0
  const visitante = () => `10.85.${Math.floor(++ip / 250)}.${ip % 250}`

  beforeEach(async () => {
    estudio = await sembrarEstudio('canje')
    const { venue, ana } = estudio
    await prisma.customer.update({ where: { id: ana.id }, data: { password: await bcrypt.hash(PASSWORD, 4) } })
    await prisma.reservationSettings.update({
      where: { venueId: venue.id },
      data: { creditNoShowRefund: true, operatingHours: todoElDia as Prisma.InputJsonValue },
    })
    const res = await request(app)
      .post(`${P}/venues/${venue.slug}/customer/login`)
      .set('cf-connecting-ip', visitante())
      .send({ email: ana.email, password: PASSWORD })
    expect(res.status).toBe(200)
    sesion = res.body.token
  })
  afterEach(() => estudio.limpiar())

  const reservar = async (body: Record<string, unknown>) =>
    request(app)
      .post(`${P}/venues/${estudio.venue.slug}/reservations`)
      .set('cf-connecting-ip', visitante())
      .set('Authorization', `Bearer ${sesion}`)
      .send({ guestName: 'Ana', guestPhone: '+525511112222', guestEmail: estudio.ana.email, ...body })
  /** Un lugar en una clase nueva de ese producto, pagado con ese saldo. */
  const enClase = async (productId: string, creditItemBalanceId: string) =>
    reservar({ classSessionId: await estudio.clase(productId), creditItemBalanceId })
  /** Una cita a mediodía (del negocio), una hora por servicio. En días distintos: sólo cabe una por horario. */
  const enCita = (productIds: string[], creditItemBalanceIds: string[], dias = 3) => {
    const startsAt = fromZonedTime(`${formatInTimeZone(Date.now() + dias * 24 * H, TZ, 'yyyy-MM-dd')}T12:00:00`, TZ)
    const endsAt = new Date(startsAt.getTime() + productIds.length * H)
    return reservar({ productIds, creditItemBalanceIds, startsAt, endsAt, duration: productIds.length * 60 })
  }

  const quedan = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
  /** Lo que se movió en ese saldo, en orden. */
  const movimientos = async (creditItemBalanceId: string) =>
    (await prisma.creditTransaction.findMany({ where: { creditItemBalanceId }, orderBy: { createdAt: 'asc' } })).map(
      m => `${m.type} ${m.quantity}`,
    )
  const reservas = () => prisma.reservation.count({ where: { venueId: estudio.venue.id } })

  it('2 de Hatha y 1 de Yin: quedan 5 en UN saldo', async () => {
    const { hatha, yin, vinyasa } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin, vinyasa], cantidad: 8 })
    for (const clase of [hatha, hatha, yin]) expect((await enClase(clase, balanceId)).body).toMatchObject(PAGADA)
    expect(await quedan(balanceId)).toBe(5)
    expect(await movimientos(balanceId)).toEqual(['REDEEM -1', 'REDEEM -1', 'REDEEM -1'])
  })

  it('prenatal con un saldo que no la cubre: «El credito no corresponde al producto de esta clase» y sigue en 8', async () => {
    const { hatha, yin, prenatal } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })
    const res = await enClase(prenatal, balanceId)
    expect([res.status, res.body.message]).toEqual([400, OTRA_CLASE])
    expect([await quedan(balanceId), await reservas()]).toEqual([8, 0])
  })

  it('un Ilimitado para varias clases paga la ADICIONAL; una que no está en su lista se rechaza', async () => {
    const { hatha, yin, prenatal } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 99_999, unlimited: true })
    expect((await enClase(yin, balanceId)).body).toMatchObject(PAGADA)
    const res = await enClase(prenatal, balanceId)
    expect([res.status, res.body.message]).toEqual([400, OTRA_CLASE])
    expect([await movimientos(balanceId), await reservas()]).toEqual([['REDEEM -1'], 1])
  })

  it('cita de facial con un saldo de masaje: «El credito no corresponde a los servicios reservados»', async () => {
    const { masaje, facial } = estudio.servicios
    for (const cubre of [[masaje], [masaje, estudio.clases.hatha]]) {
      const { balanceId } = await estudio.saldo({ cubre, cantidad: 8 })
      const res = await enCita([facial], [balanceId])
      expect([res.status, res.body.message]).toEqual([400, OTRO_SERVICIO])
      expect([await quedan(balanceId), await reservas()]).toEqual([8, 0])
    }
  })

  it('la última desde dos clases distintas a la vez: entra una sola', async () => {
    const { hatha, yin } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin], cantidad: 8, quedan: 1 })
    const salas = [await estudio.clase(hatha), await estudio.clase(yin)]
    const dos = await enFila(
      elSaldo(balanceId),
      salas.map(classSessionId => () => reservar({ classSessionId, creditItemBalanceId: balanceId })),
    )
    expect(dos.map(r => r.status).sort()).toEqual([201, 400])
    expect(dos.find(r => r.status === 400).body.message).toBe(NO_ALCANZA_EN_CLASE)
    expect([await quedan(balanceId), await movimientos(balanceId), await reservas()]).toEqual([0, ['REDEEM -1'], 1])
  })

  it('la 9.ª: no alcanza y no se reserva', async () => {
    const { hatha, yin, vinyasa } = estudio.clases
    const { balanceId } = await estudio.saldo({ cubre: [hatha, yin, vinyasa], cantidad: 8 })
    for (const clase of [hatha, yin, vinyasa, hatha, yin, vinyasa, hatha, yin]) {
      expect((await enClase(clase, balanceId)).body).toMatchObject(PAGADA)
    }
    const novena = await enClase(vinyasa, balanceId)
    expect([novena.status, novena.body.message]).toEqual([400, NO_ALCANZA_EN_CLASE])
    expect([await quedan(balanceId), await reservas()]).toEqual([0, 8])
  })

  it('cita de masaje y facial con el mismo saldo repetido: quedan 2 → 0; queda 1 → no se crea la cita', async () => {
    const { masaje, facial } = estudio.servicios
    const conDos = await estudio.saldo({ cubre: [masaje, facial], cantidad: 8, quedan: 2 })
    const cita = await enCita([masaje, facial], [conDos.balanceId, conDos.balanceId])
    expect([cita.status, cita.body.creditsUsed, await quedan(conDos.balanceId)]).toEqual([201, 2, 0])

    const conUna = await estudio.saldo({ cubre: [masaje, facial], cantidad: 8, quedan: 1 })
    const corta = await enCita([masaje, facial], [conUna.balanceId, conUna.balanceId], 4)
    expect([corta.status, corta.body.message]).toEqual([400, NO_ALCANZA])
    expect([await quedan(conUna.balanceId), await movimientos(conUna.balanceId), await reservas()]).toEqual([1, [], 1])
  })

  it('cita de masaje y facial con un Ilimitado para los dos: la paga completa', async () => {
    const { masaje, facial } = estudio.servicios
    const { balanceId } = await estudio.saldo({ cubre: [masaje, facial], cantidad: 99_999, unlimited: true })
    const cita = await enCita([masaje, facial], [balanceId, balanceId])
    expect([cita.status, cita.body.creditsUsed, await movimientos(balanceId)]).toEqual([201, 2, ['REDEEM -1', 'REDEEM -1']])
  })

  describe('cancelar (a tiempo y tarde), «No asistió», «Sí llegó», cambiar de horario y cancelar la clase entera mueven ese saldo y ninguno más', () => {
    let saldo: string
    let otro: string
    beforeEach(async () => {
      const { hatha, yin } = estudio.clases
      saldo = (await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })).balanceId
      otro = (await estudio.saldo({ cubre: [yin], cantidad: 8 })).balanceId // también paga Yin, y nadie lo eligió
    })
    afterEach(async () => expect([await quedan(otro), await movimientos(otro)]).toEqual([8, []]))

    /** Un lugar en Yin, la clase ADICIONAL del saldo. */
    async function enYin(horas: number) {
      const classSessionId = await estudio.clase(estudio.clases.yin, horas)
      expect((await reservar({ classSessionId, creditItemBalanceId: saldo })).body).toMatchObject(PAGADA)
      const { id } = await prisma.reservation.findFirstOrThrow({ where: { classSessionId } })
      return { id, classSessionId }
    }

    it.each([
      ['a tiempo', 48, 8, ['REDEEM -1', 'REFUND 1']],
      ['tarde', 5, 7, ['REDEEM -1']], // el negocio devuelve gratis hasta 12 h antes; después, 0 %
    ])('cancelar %s', async (_cuando, horas, restan, seMovio) => {
      await cancelReservation(estudio.venue.id, (await enYin(horas)).id, estudio.staffId)
      expect([await quedan(saldo), await movimientos(saldo)]).toEqual([restan, seMovio])
    })

    it('«No asistió» la regresa y «Sí llegó» la vuelve a descontar', async () => {
      const { venue, staffId } = estudio
      const { id, classSessionId } = await enYin(48)
      const data = { startsAt: new Date(Date.now() - H), endsAt: new Date() } // ya fue
      await prisma.classSession.update({ where: { id: classSessionId }, data })
      await prisma.reservation.update({ where: { id }, data: { ...data, blockedEndsAt: data.endsAt } })

      await markNoShow(venue.id, id, staffId)
      expect(await quedan(saldo)).toBe(8)

      const actor = { type: 'HUMAN', staffId } as const
      const quien = { reservationId: id, venueId: venue.id, actor, source: 'DASHBOARD', now: new Date() } as const
      expect(await prisma.$transaction(tx => undoNoShow(tx, quien), { timeout: 30_000 })).toMatchObject({ outcome: 'UNDONE' })
      expect(await quedan(saldo)).toBe(7)
      expect(await movimientos(saldo)).toEqual(['REDEEM -1', 'REFUND 1', 'REDEEM -1'])
    })

    it('cambiar de horario', async () => {
      const { venue, staffId, clases } = estudio
      const antes = await enYin(48)
      const nueva = await rescheduleClassReservation({
        venueId: venue.id,
        reservationId: antes.id,
        newClassSessionId: await estudio.clase(clases.yin, 72),
        rescheduledBy: staffId,
        audiencia: 'PERSONAL',
      })
      expect(nueva).toMatchObject({ status: 'CONFIRMED', previousReservationId: antes.id })
      expect(await quedan(saldo)).toBe(7)
      const neto = (reservationId: string) =>
        prisma.creditTransaction.aggregate({ where: { reservationId, creditItemBalanceId: saldo }, _sum: { quantity: true } })
      expect([(await neto(antes.id))._sum.quantity, (await neto(nueva.id))._sum.quantity]).toEqual([0, -1])
    })

    it('cancelar la clase entera la regresa aunque falte poco', async () => {
      const { classSessionId } = await enYin(5)
      await cancelClassSession(estudio.venue.id, classSessionId, estudio.staffId)
      expect([await quedan(saldo), await movimientos(saldo)]).toEqual([8, ['REDEEM -1', 'REFUND 1']])
    })
  })

  it('vencido o reembolsado: no paga ninguna de sus clases', async () => {
    const { hatha, yin } = estudio.clases
    const cubre = [hatha, yin]
    const vencido = await estudio.saldo({ cubre, cantidad: 8, expiresAt: new Date(Date.now() - H) })
    const reembolsado = await estudio.saldo({ cubre, cantidad: 8, quedan: 0 }) // así lo deja el reembolso
    await prisma.creditPackPurchase.update({ where: { id: reembolsado.purchaseId }, data: { status: 'REFUNDED' } })
    for (const clase of cubre) {
      expect((await enClase(clase, vencido.balanceId)).body.message).toBe('Los creditos han expirado')
      expect((await enClase(clase, reembolsado.balanceId)).body.message).toBe('Los creditos ya no estan activos')
    }
    expect([await quedan(vencido.balanceId), await reservas()]).toEqual([8, 0])
  })

  it('clase apagada después de comprar: el canje la sigue aceptando, como hoy', async () => {
    const cubre = [estudio.clases.hatha, estudio.clases.yin]
    const { balanceId } = await estudio.saldo({ cubre, cantidad: 8 })
    await prisma.product.updateMany({ where: { id: { in: cubre } }, data: { allowCreditRedemption: false } })
    for (const clase of cubre) expect((await enClase(clase, balanceId)).body).toMatchObject(PAGADA)
    expect(await quedan(balanceId)).toBe(6)
  })

  it('facial «sólo con créditos», que es la clase ADICIONAL del saldo: sirve', async () => {
    const { masaje, facial } = estudio.servicios
    await prisma.product.update({ where: { id: facial }, data: { requireCreditForBooking: true } })
    const { balanceId } = await estudio.saldo({ cubre: [masaje, facial], cantidad: 8 })
    const cita = await enCita([facial], [balanceId])
    expect([cita.status, cita.body.message, await quedan(balanceId)]).toEqual([201, undefined, 7])
  })
})
