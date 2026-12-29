/**
 * 🔴 DINERO, contra Postgres REAL y con los servicios reales · hz:0e9fdf20:D8.
 *
 * Al llegar, una reserva se cobra al precio con que se reservó si el dueño lo subió después; antes nacía al precio de hoy y a quien ya había
 * pagado todo en línea le salía una diferencia. El precio de aquel día sale del historial, que escriben sólo los disparadores de la base.
 *
 * Correr: npx jest --selectProjects integration --testPathPattern precio-al-reservar --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getReservationById, rescheduleClassReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { totalDeLaLlegada } from '@/services/reservation/cuentaDeLaLlegada'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  crearMundoComisiones,
  type MundoComisiones,
} from '../commission/_mundoComisiones'
import { corraMigracion } from '../../__helpers__/corraMigracion'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))

let m: MundoComisiones
let n = 0
const HORA = 3_600_000
/** Un respiro entre reservar y cambiar el precio: el historial se fecha en milisegundos. */
const respiro = () => new Promise(r => setTimeout(r, 15))

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('precio-al-reservar')
})
afterEach(async () => {
  if (!m?.venueId) return
  await prisma.reservation.deleteMany({ where: { venueId: m.venueId } })
  await prisma.classSession.deleteMany({ where: { venueId: m.venueId } })
  await borrarMundoComisiones(m)
})

async function servicio(price: number, type: 'APPOINTMENTS_SERVICE' | 'CLASS' = 'APPOINTMENTS_SERVICE'): Promise<string> {
  const { id } = await prisma.product.create({
    data: { venueId: m.venueId, categoryId: await categoria(m), name: `Servicio ${++n}`, sku: `${m.key}-${n}`, price, type },
  })
  await respiro()
  return id
}
/** El DUEÑO cambia el precio en el panel. */
async function cambiaPrecio(id: string, price: number) {
  await respiro()
  await prisma.product.update({ where: { id }, data: { price } })
  await respiro()
}
async function reserva(productId: string, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}): Promise<string> {
  const startsAt = new Date(Date.now() + HORA)
  const endsAt = new Date(startsAt.getTime() + HORA)
  const { id } = await prisma.reservation.create({
    data: {
      venueId: m.venueId,
      confirmationCode: `${m.key}-${++n}`,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      status: 'CONFIRMED',
      productId,
      guestName: 'Ana',
      ...extra,
    },
  })
  return id
}
const pagado = (monto: number) => ({
  depositAmount: monto,
  depositStatus: 'PAID' as const,
  depositPaidAt: new Date(),
  depositProcessorRef: `pi_itest_${m.key}_${++n}`,
})
/** RECEPCIÓN toca «Marcar llegada». Regresa la cuenta que abrió: total, lo que falta y sus renglones. */
async function llega(reservationId: string) {
  const r = await checkInReservationAndOpenOrder({
    reservationId,
    venueId: m.venueId,
    actor: { type: 'HUMAN', staffId: m.owner },
    source: 'DASHBOARD',
    now: new Date(),
  })
  expect(r.orderError).toBeUndefined()
  if (!r.orderId) return null
  const o = await prisma.order.findUniqueOrThrow({
    where: { id: r.orderId },
    include: { items: { orderBy: { sequence: 'asc' } } },
  })
  return {
    id: o.id,
    total: o.total.toFixed(2),
    falta: o.remainingBalance.toFixed(2),
    renglones: o.items.map(i => `${i.quantity} × ${i.unitPrice.toFixed(2)}`),
  }
}
const rastro = async (orderId: string) =>
  (await prisma.activityLog.findMany({ where: { entityId: orderId, action: 'ORDER_PREVIOUS_PRICE_HONORED' } })).map(a => ({
    staffId: a.staffId,
    ...(a.data as object),
  }))

describe('la llegada cobra el precio con que se reservó (hz:0e9fdf20:D8)', () => {
  it('🔴 reservó a $300 y el dueño lo subió a $350: la cuenta nace en $300 y queda rastro de quién la abrió', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte)
    await cambiaPrecio(corte, 350)

    const cuenta = await llega(id)

    expect(cuenta).toMatchObject({ total: '300.00', falta: '300.00', renglones: ['1 × 300.00'] })
    expect(await rastro(cuenta!.id)).toEqual([
      expect.objectContaining({
        staffId: m.owner,
        reservationId: id,
        lineas: [expect.objectContaining({ productId: corte, cantidad: 1, precioRespetado: 300, precioActual: 350 })],
      }),
    ])
  })

  it('🔴 pagó los $300 en línea y el dueño subió a $350: no debe nada', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, pagado(300))
    await cambiaPrecio(corte, 350)
    expect(await llega(id)).toMatchObject({ total: '300.00', falta: '0.00' })
  })

  it('🔴 dejó $100 de anticipo y el dueño subió a $350: le faltan $200', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, pagado(100))
    await cambiaPrecio(corte, 350)
    expect(await llega(id)).toMatchObject({ total: '300.00', falta: '200.00' })
  })

  it('el dueño lo bajó a $250: paga $250, como siempre, y no hay nada que anotar', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte)
    await cambiaPrecio(corte, 250)
    const cuenta = await llega(id)
    expect(cuenta).toMatchObject({ total: '250.00', falta: '250.00' })
    expect(await rastro(cuenta!.id)).toEqual([])
  })

  it('🔴 pagó los $300 en línea y el dueño lo bajó a $250: la cuenta sale por los $300 que pagó, sin $50 perdidos', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, pagado(300))
    await cambiaPrecio(corte, 250)
    const cuenta = await llega(id)
    expect(cuenta).toMatchObject({ total: '300.00', falta: '0.00' })
    expect(await rastro(cuenta!.id)).toHaveLength(1)
  })

  it('dejó $100 de anticipo y el dueño lo bajó a $250: paga lo de hoy, le faltan $150', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, pagado(100))
    await cambiaPrecio(corte, 250)
    expect(await llega(id)).toMatchObject({ total: '250.00', falta: '150.00' })
  })

  it('con el pago en línea ya devuelto no cuenta como pagada: rige el más bajo', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, { ...pagado(300), refundStatus: 'SUCCEEDED' })
    await cambiaPrecio(corte, 250)
    expect(await llega(id)).toMatchObject({ total: '250.00', falta: '250.00' })
  })

  it('subió dos veces y luego bajó un poco: manda el del día en que reservó, no uno intermedio', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte)
    for (const precio of [350, 400, 320]) await cambiaPrecio(corte, precio)
    expect(await llega(id)).toMatchObject({ total: '300.00' })
  })

  it('varios servicios, dos personas y un extra: cada servicio con su precio más bajo y el extra con el que ya guardó', async () => {
    const [corte, tinte] = [await servicio(300), await servicio(500)]
    const id = await reserva(corte, {
      productIds: [corte, tinte],
      partySize: 2,
      modifiers: { create: { productId: corte, name: 'Tratamiento', quantity: 1, price: 40 } },
    })
    await cambiaPrecio(corte, 350)
    await cambiaPrecio(tinte, 450)
    // (300 + 40) × 2 + 450 × 2
    expect(await llega(id)).toMatchObject({ total: '1580.00', renglones: ['2 × 300.00', '2 × 450.00'] })
  })

  it('🔴 una clase cambiada de horario conserva el precio de la primera reserva', async () => {
    const yoga = await servicio(200, 'CLASS')
    const sesion = async (horas: number) => {
      const startsAt = new Date(Date.now() + horas * HORA)
      const endsAt = new Date(startsAt.getTime() + HORA)
      return prisma.classSession.create({ data: { venueId: m.venueId, productId: yoga, startsAt, endsAt, duration: 60, capacity: 5 } })
    }
    const [lunes, martes, jueves] = [await sesion(24), await sesion(48), await sesion(96)]
    let id = await reserva(yoga, { classSessionId: lunes.id, startsAt: lunes.startsAt, endsAt: lunes.endsAt, blockedEndsAt: lunes.endsAt })
    await cambiaPrecio(yoga, 260)
    for (const clase of [martes, jueves]) {
      await rescheduleClassReservation({ venueId: m.venueId, reservationId: id, newClassSessionId: clase.id, rescheduledBy: m.owner })
      id = (await prisma.reservation.findUniqueOrThrow({ where: { id } })).changedToReservationId!
    }
    expect(await llega(id)).toMatchObject({ total: '200.00' })
  })

  /** RECEPCIÓN abre la cita en el POS y toca «Editar». */
  const edita = (id: string, cambio: { productId?: string; partySize?: number }) =>
    updateReservation(m.venueId, id, cambio, { writeOrigin: 'DASHBOARD' }, m.owner)

  it('🔴 en el POS le cambian el servicio por otro que ya había subido: paga el precio que se vio al cambiarlo', async () => {
    const [corte, tinte] = [await servicio(300), await servicio(500)]
    const id = await reserva(corte)
    await cambiaPrecio(tinte, 600)
    await edita(id, { productId: tinte })
    await cambiaPrecio(tinte, 700)
    expect(await llega(id)).toMatchObject({ total: '600.00', renglones: ['1 × 600.00'] })
  })

  it('🔴 pagó $500 en línea y le cambian el servicio por uno que ya había bajado a $300: la cuenta no sale a su precio viejo', async () => {
    const [tinte, corte] = [await servicio(500), await servicio(450)]
    const id = await reserva(tinte, pagado(500))
    await cambiaPrecio(corte, 300)
    await edita(id, { productId: corte })
    expect(await llega(id)).toMatchObject({ total: '300.00' })
  })

  it('🔴 pagó $500 en línea, se la cambian por uno de $300 y ése baja a $250: paga el más bajo, porque de todos modos le sobra', async () => {
    const [tinte, corte] = [await servicio(500), await servicio(300)]
    const id = await reserva(tinte, pagado(500))
    await edita(id, { productId: corte })
    await cambiaPrecio(corte, 250)
    expect(await llega(id)).toMatchObject({ total: '250.00', falta: '0.00' })
  })

  it('cambiarle las personas, o guardar el mismo servicio, no le quita el precio con que reservó', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte)
    await cambiaPrecio(corte, 350)
    await edita(id, { productId: corte, partySize: 2 })
    expect(await llega(id)).toMatchObject({ total: '600.00', renglones: ['2 × 300.00'] })
  })

  /** La CLIENTA acepta y se va a pagar: la cita todavía no nace. Regresa el id que va a tener. */
  const aceptaYVaAPagar = async () => {
    const reservationId = `c${`${Date.now()}${++n}`.padStart(24, '0')}`
    await prisma.reservationCheckout.create({
      data: {
        venueId: m.venueId,
        reservationId,
        confirmationCode: `${m.key}-pp${n}`,
        cancelSecret: `${m.key}-pp${n}`,
        solicitud: {},
        bloqueAceptado: {},
        depositAmount: 100,
        ecommerceMerchantId: 'itest',
        expiresAt: new Date(Date.now() + HORA),
      },
    })
    return reservationId
  }

  it('🔴 la cita que nace cuando se paga en línea: cuenta el precio de cuando la clienta aceptó, no el de cuando entró el pago', async () => {
    const corte = await servicio(300)
    const id = await aceptaYVaAPagar()
    await cambiaPrecio(corte, 350)
    await reserva(corte, { id, ...pagado(100) })
    expect(await llega(id)).toMatchObject({ total: '300.00', falta: '200.00' })
  })

  it('🔴 pagada en línea y con el servicio cambiado después: cuenta el precio del cambio, no el de cuando aceptó el otro', async () => {
    const [corte, tinte] = [await servicio(300), await servicio(500)]
    const id = await aceptaYVaAPagar()
    await reserva(corte, { id, ...pagado(100) })
    await cambiaPrecio(tinte, 600)
    await edita(id, { productId: tinte })
    await cambiaPrecio(tinte, 700)
    expect(await llega(id)).toMatchObject({ total: '600.00', falta: '500.00' })
  })

  describe('las citas de antes de publicar D8: el SERVIDOR viejo no anotaba cuándo le cambiaron el servicio', () => {
    const HISTORIAL = new Date()
    /** RECEPCIÓN la editó en el SERVIDOR viejo: cambió lo que cambió y sólo quedó «se editó», sin decir qué. */
    const editadaAntes = async (id: string, cambio: Prisma.ReservationUncheckedUpdateInput = {}) => {
      await respiro()
      await prisma.reservation.update({ where: { id }, data: cambio })
      await prisma.activityLog.create({
        data: { venueId: m.venueId, staffId: m.owner, action: 'RESERVATION_UPDATED', entity: 'Reservation', entityId: id },
      })
      await respiro()
    }
    const publica = () => corraMigracion('20261228230000_citas_y_clases_de_antes')
    const cambio = async (id: string) => (await prisma.reservation.findUniqueOrThrow({ where: { id } })).servicesChangedAt

    it('🔴 le habían cambiado el servicio por otro que ya había subido a $350: paga $350, no los $200 de cuando reservó', async () => {
      const [corte, tinte] = [await servicio(300), await servicio(200)]
      const id = await reserva(corte)
      await cambiaPrecio(tinte, 350)
      await editadaAntes(id, { productId: tinte })
      await publica()
      expect(await llega(id)).toMatchObject({ total: '350.00', renglones: ['1 × 350.00'] })
    })

    it('🔴 el servicio nuevo no costaba nada cuando reservó y hoy cuesta $350: sí abre su cuenta', async () => {
      const [corte, tinte] = [await servicio(300), await servicio(0)]
      const id = await reserva(corte)
      await cambiaPrecio(tinte, 350)
      await editadaAntes(id, { productId: tinte })
      await publica()
      expect(await llega(id)).toMatchObject({ total: '350.00' })
    })

    it('si subió después de esa edición, conserva el precio del día en que la editaron', async () => {
      const [corte, tinte] = [await servicio(300), await servicio(200)]
      const id = await reserva(corte)
      await cambiaPrecio(tinte, 350)
      await editadaAntes(id, { productId: tinte })
      await cambiaPrecio(tinte, 400)
      await publica()
      expect(await llega(id)).toMatchObject({ total: '350.00' })
    })

    it('la que nadie editó conserva el precio con que se reservó', async () => {
      const corte = await servicio(300)
      const id = await reserva(corte)
      await cambiaPrecio(corte, 350)
      await publica()
      expect(await cambio(id)).toBeNull()
      expect(await llega(id)).toMatchObject({ total: '300.00' })
    })

    it('la que reservó en línea y sólo le editaron la nota lo conserva: lo que aceptó sigue guardado', async () => {
      const corte = await servicio(300)
      const cobroAceptado = { v: 1, total: '300.00', hoy: '0.00', enLaCita: '300.00', precioVariable: false }
      const id = await reserva(corte, { cobroAceptado })
      await cambiaPrecio(corte, 350)
      await editadaAntes(id, { internalNotes: 'Llega 10 min tarde' })
      await publica()
      expect(await cambio(id)).toBeNull()
      expect(await llega(id)).toMatchObject({ total: '300.00' })
    })

    it('correrla otra vez no mueve la hora de un cambio que el SERVIDOR nuevo ya anotó', async () => {
      const corte = await servicio(300)
      const id = await reserva(corte, { servicesChangedAt: HISTORIAL })
      await editadaAntes(id)
      await publica()
      expect(await cambio(id)).toEqual(HISTORIAL)
    })
  })

  it('la que reservó una clase sin costo no paga aunque hoy cueste $150', async () => {
    const yoga = await servicio(0, 'CLASS')
    const id = await reserva(yoga)
    await cambiaPrecio(yoga, 150)
    expect(await llega(id)).toBeNull()
  })

  it('de antes de que hubiera historial: el precio de hoy, como siempre', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte, { createdAt: new Date('2026-09-01T12:00:00Z') })
    await cambiaPrecio(corte, 350)
    expect(await llega(id)).toMatchObject({ total: '350.00' })
  })

  it('el tope del anticipo y la ficha del panel dicen lo mismo que va a cobrar la llegada', async () => {
    const corte = await servicio(300)
    const id = await reserva(corte)
    await cambiaPrecio(corte, 350)
    const tope = await prisma.$transaction(tx => totalDeLaLlegada(tx, { venueId: m.venueId, reservationId: id }))
    expect(tope?.toFixed(2)).toBe('300.00')
    const ficha = await getReservationById(m.venueId, id)
    expect(ficha.services.map(s => s.price?.toFixed(2))).toEqual(['300.00'])
  })
})
