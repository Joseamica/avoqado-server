/**
 * Integración (base REAL desechable) — hz:6ecaa6e1:D2: el ESTUDIO cambia la hora de una clase ya reservada.
 *
 * Antes: la política de cancelación se calculaba con la hora NUEVA. Si RECEPCIÓN adelantaba la clase de 24 h a 6 h, la clienta que
 * ya no podía ir perdía su clase del paquete (y, con menos de 2 h, su depósito y hasta la opción de cancelar en línea).
 * Ahora: la reserva queda marcada y cancelarla no le cuesta hasta que empiece la clase. Si nadie la movió, todo sigue igual.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
// Los avisos se prueban en tests/unit/services/reservation/avisosDeClase.test.ts; aquí, sólo a quién se le avisa.
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
}))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { updateClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { cancelReservation } from '@/services/dashboard/reservation.dashboard.service'
import { cancelReservation as cancelarDesdeLiga, getReservation } from '@/controllers/public/reservation.public.controller'
import { avisarClaseMovida } from '@/services/reservation/avisosDeClase'

const RUN = Date.now()
const H = 3_600_000

describe('hz:6ecaa6e1:D2 · el estudio mueve la clase: cancelar no le cuesta a la clienta (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let clienta: { id: string }
  let yoga: { id: string }
  let pack: { id: string }
  let slug: string
  let n = 0

  /** Clase dentro de `horas`, con una reserva confirmada pagada con 1 de 5 clases (saldo 4). */
  const inscrita = async (horas: number, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
    n += 1
    const purchase = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: clienta.id,
        creditPackId: pack.id,
        amountPaid: new Prisma.Decimal(1000),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        itemBalances: { create: [{ productId: yoga.id, originalQuantity: 5, remainingQuantity: 5 }] },
      },
      select: { itemBalances: { select: { id: true } } },
    })
    const balanceId = purchase.itemBalances[0].id
    const startsAt = new Date(Date.now() + horas * H)
    const endsAt = new Date(startsAt.getTime() + H)
    const clase = await prisma.classSession.create({
      data: { venueId: venueId!, productId: yoga.id, startsAt, endsAt, duration: 60, capacity: 10 },
      select: { id: true },
    })
    const reserva = await prisma.reservation.create({
      data: {
        venueId: venueId!,
        classSessionId: clase.id,
        confirmationCode: `MOVIDA-${RUN}-${n}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        customerId: clienta.id,
        productId: yoga.id,
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        cancelSecret: `secreto-movida-${RUN}-${n}`,
        ...extra,
      },
      select: { id: true },
    })
    await prisma.$transaction(tx =>
      redeemCreditsForReservation(tx, {
        venueId: venueId!,
        reservationId: reserva.id,
        confirmationCode: reserva.id,
        balanceIds: [balanceId],
        creditsPerBalance: 1,
        customerId: clienta.id,
      }),
    )
    return { sessionId: clase.id, reservationId: reserva.id, balanceId, startsAt, cancelSecret: `secreto-movida-${RUN}-${n}` }
  }

  const saldo = async (balanceId: string) =>
    (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId }, select: { remainingQuantity: true } })).remainingQuantity
  const reserva = (id: string) =>
    prisma.reservation.findUniqueOrThrow({
      where: { id },
      select: { status: true, startsAt: true, classTimeChangedAt: true, depositStatus: true, refundStatus: true },
    })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Clase movida', email: `itest-movida-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    slug = `itest-movida-${RUN}`
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Clase movida',
        slug,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    venueId = venue.id
    // Política: completa con 12 h o más; más tarde, nada. Retiene el depósito con menos de 2 h.
    await prisma.reservationSettings.create({
      data: {
        venueId,
        creditRefundMode: 'TIME_BASED',
        creditFreeRefundHoursBefore: 12,
        creditLateRefundPercent: 0,
        forfeitDeposit: true,
        minHoursBeforeCancel: 2,
        googleCalendarPushEnabled: false,
      },
    })
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
    yoga = await prisma.product.create({
      data: { venueId, sku: `MOVIDA-yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
      select: { id: true },
    })
    pack = await prisma.creditPack.create({
      data: {
        venueId,
        name: '5 clases',
        price: new Prisma.Decimal(1000),
        validityDays: 30,
        items: { create: [{ productId: yoga.id, quantity: 5 }] },
      },
      select: { id: true },
    })
    clienta = await prisma.customer.create({ data: { venueId, firstName: 'Karla' }, select: { id: true } })
  })

  afterAll(async () => {
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  beforeEach(() => jest.clearAllMocks())

  it('🔴 adelantada de 24 h a 6 h: queda marcada, se le avisa, y al cancelar recupera su clase del paquete', async () => {
    const { sessionId, reservationId, balanceId, startsAt } = await inscrita(24)
    const nueva = new Date(Date.now() + 6 * H)

    await updateClassSession(venueId!, sessionId, {
      startsAt: nueva.toISOString(),
      endsAt: new Date(nueva.getTime() + H).toISOString(),
    } as any)

    const movida = await reserva(reservationId)
    expect(movida.startsAt.getTime()).toBe(nueva.getTime())
    expect(movida.classTimeChangedAt).not.toBeNull()
    expect(avisarClaseMovida).toHaveBeenCalledWith({
      venueId,
      reservationIds: [reservationId],
      antes: startsAt,
      nueva,
      marca: movida.classTimeChangedAt,
    })

    const r = await cancelReservation(venueId!, reservationId, 'CUSTOMER')

    expect(r.creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  it('regresión: si nadie movió la clase, cancelar a 6 h sigue sin devolver la clase (política del negocio)', async () => {
    const { reservationId, balanceId } = await inscrita(6)

    const r = await cancelReservation(venueId!, reservationId, 'CUSTOMER')

    expect(r.creditsRefunded).toBe(0)
    expect(await saldo(balanceId)).toBe(4)
    expect((await reserva(reservationId)).classTimeChangedAt).toBeNull()
  })

  it('cambiar sólo la hora de fin no la marca', async () => {
    const { sessionId, reservationId, startsAt } = await inscrita(24)

    await updateClassSession(venueId!, sessionId, { endsAt: new Date(startsAt.getTime() + 2 * H).toISOString() } as any)

    expect((await reserva(reservationId)).classTimeChangedAt).toBeNull()
    expect(avisarClaseMovida).not.toHaveBeenCalled()
  })

  it('🔴 movida a menos de 2 h: el depósito no se retiene (queda la devolución pedida, no FORFEITED)', async () => {
    const { sessionId, reservationId } = await inscrita(24, {
      depositAmount: new Prisma.Decimal(100),
      depositStatus: 'PAID',
      depositProcessorRef: `pi_movida_${RUN}`,
    })
    const nueva = new Date(Date.now() + H)

    await updateClassSession(venueId!, sessionId, {
      startsAt: nueva.toISOString(),
      endsAt: new Date(nueva.getTime() + H).toISOString(),
    } as any)
    await cancelReservation(venueId!, reservationId, 'CUSTOMER')

    // Este negocio de prueba no tiene Stripe: no se retiene y la devolución queda marcada como fallida, a la vista.
    expect(await reserva(reservationId)).toMatchObject({ status: 'CANCELLED', depositStatus: 'PAID', refundStatus: 'FAILED' })
  })

  /** La adelanta de 24 h a 6 h: queda marcada. */
  const movida = async () => {
    const r = await inscrita(24)
    const nueva = new Date(Date.now() + 6 * H)
    await updateClassSession(venueId!, r.sessionId, {
      startsAt: nueva.toISOString(),
      endsAt: new Date(nueva.getTime() + H).toISOString(),
    } as any)
    return r
  }
  /** Como si ya hubiera pasado la hora de inicio (la reserva conserva su marca). */
  const yaEmpezo = (reservationId: string) =>
    prisma.reservation.update({ where: { id: reservationId }, data: { startsAt: new Date(Date.now() - 60_000) } })

  // Codex r2 #1: la cancelación se admitió antes del inicio; si se escribe un instante después, conserva lo que se le prometió.
  it('🔴 cancelación admitida antes de empezar: devuelve la clase aunque se escriba ya empezada', async () => {
    const { reservationId, balanceId } = await movida()
    await yaEmpezo(reservationId)

    const r = await cancelReservation(venueId!, reservationId, 'CUSTOMER', undefined, { decididaEn: new Date(Date.now() - 120_000) })

    expect(r.creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  // Codex r4 #1: sin clase movida, la liga admitió a 12 h 6 min del inicio (clase completa y depósito de vuelta) y se escribe a
  // 11 h 54 min; y admitió a 2 h 6 min (sin retener el depósito) y se escribe a 1 h 54 min. Se mide con el instante admitido.
  it('🔴 cancelación admitida antes del corte: devuelve la clase y no retiene el depósito aunque se escriba después', async () => {
    const clase = await inscrita(11.9)
    const deposito = await inscrita(1.9, {
      depositAmount: new Prisma.Decimal(100),
      depositStatus: 'PAID',
      depositProcessorRef: `pi_corte_${RUN}`,
    })
    const decididaEn = new Date(Date.now() - 0.2 * H)

    expect((await cancelReservation(venueId!, clase.reservationId, 'CUSTOMER', undefined, { decididaEn })).creditsRefunded).toBe(1)
    await cancelReservation(venueId!, deposito.reservationId, 'CUSTOMER', undefined, { decididaEn })

    expect(await saldo(clase.balanceId)).toBe(5)
    expect((await reserva(deposito.reservationId)).depositStatus).not.toBe('FORFEITED')
  })

  it('regresión: cancelar ya empezada la clase movida sigue la política del negocio (no devuelve)', async () => {
    const { reservationId, balanceId } = await movida()
    await yaEmpezo(reservationId)

    const r = await cancelReservation(venueId!, reservationId, 'staff-de-prueba', 'No llegó')

    expect(r.creditsRefunded).toBe(0)
    expect(await saldo(balanceId)).toBe(4)
  })

  // Codex r5 #1: la clienta confirma con el diálogo que le prometía la clase, pero mientras tanto cruzó el plazo: no se cancela
  // sin devolverla; 409 REFUND_CHANGED con la cifra de hoy y la reserva sigue igual.
  const confirmarEnLaLiga = async (cancelSecret: string, body: Record<string, unknown>) => {
    const res: any = { json: jest.fn() }
    const next = jest.fn()
    await cancelarDesdeLiga({ params: { venueSlug: slug, cancelSecret }, body } as any, res, next)
    return { res, next }
  }

  it('🔴 si ya se devolverían menos clases de las que prometió la liga, no cancela: 409 con la cifra de hoy', async () => {
    const { reservationId, balanceId, cancelSecret } = await inscrita(11.9) // pasó de 12 h: la política ya no devuelve
    const { res, next } = await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 1 })

    expect(res.json).not.toHaveBeenCalled()
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 409, code: 'REFUND_CHANGED', details: { creditsRefundable: 0 } }),
    )
    expect((await reserva(reservationId)).status).toBe('CONFIRMED')
    expect(await saldo(balanceId)).toBe(4)
  })

  it('con lo prometido todavía vigente, cancela y devuelve la clase', async () => {
    const { reservationId, balanceId, cancelSecret } = await inscrita(24)
    const { res, next } = await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 1 })

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ creditsRefunded: 1 }))
    expect((await reserva(reservationId)).status).toBe('CANCELLED')
    expect(await saldo(balanceId)).toBe(5)
  })

  it('regresión: una página que no dice qué prometió cancela como siempre (sin devolver, por la política)', async () => {
    const { reservationId, balanceId, cancelSecret } = await inscrita(11.9)
    const { next } = await confirmarEnLaLiga(cancelSecret, {})

    expect(next).not.toHaveBeenCalled()
    expect((await reserva(reservationId)).status).toBe('CANCELLED')
    expect(await saldo(balanceId)).toBe(4)
  })

  // Codex r5 #4: la liga de la cancelada no dice «te devolvimos» si el paquete ya estaba reembolsado (ese crédito no sirve).
  it('la liga de la cancelada no cuenta la clase devuelta a un paquete reembolsado', async () => {
    const { reservationId, cancelSecret } = await movida()
    const compra = await prisma.creditTransaction.findFirstOrThrow({
      where: { reservationId, type: 'REDEEM' },
      select: { creditPackPurchaseId: true },
    })
    await prisma.creditPackPurchase.update({ where: { id: compra.creditPackPurchaseId }, data: { status: 'REFUNDED' } })
    await cancelReservation(venueId!, reservationId, 'CUSTOMER')

    const res: any = { json: jest.fn() }
    await getReservation({ params: { venueSlug: slug, cancelSecret } } as any, res, jest.fn())
    expect(res.json.mock.calls[0][0].cancellation).toMatchObject({ creditsRefundable: 0 })
  })

  // Codex r6 #2: si su paquete ya se reembolsó (o venció), la liga no promete esa clase: no se podría usar.
  it('🔴 la liga no promete devolver una clase a un paquete reembolsado, y cancelar con lo prometido no da 409', async () => {
    const { reservationId, cancelSecret } = await movida()
    const compra = await prisma.creditTransaction.findFirstOrThrow({
      where: { reservationId, type: 'REDEEM' },
      select: { creditPackPurchaseId: true },
    })
    await prisma.creditPackPurchase.update({ where: { id: compra.creditPackPurchaseId }, data: { status: 'REFUNDED' } })

    const res: any = { json: jest.fn() }
    await getReservation({ params: { venueSlug: slug, cancelSecret } } as any, res, jest.fn())
    expect(res.json.mock.calls[0][0].cancellation).toMatchObject({ creditsUsed: 1, creditsRefundable: 0 })

    const { res: resCancelar, next } = await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 0 })
    expect(next).not.toHaveBeenCalled()
    expect((await reserva(reservationId)).status).toBe('CANCELLED')
    // Codex r7 #2: la confirmación tampoco dice «Te devolvimos 1 crédito»: esa clase no se puede usar.
    expect(resCancelar.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED', creditsRefunded: 0 })
  })

  // hz:cc60a312:D1: con el paquete ya vencido, la liga dice cuántas clases perdería si cancela (el WIDGET le ofrece cambiar de horario).
  it('🔴 la liga dice las clases que se perderían por un paquete vencido; reembolsado o vigente no cuenta', async () => {
    const { cancelSecret, reservationId } = await movida()
    const compra = await prisma.creditTransaction.findFirstOrThrow({
      where: { reservationId, type: 'REDEEM' },
      select: { creditPackPurchaseId: true },
    })
    const leer = async () => {
      const res: any = { json: jest.fn() }
      await getReservation({ params: { venueSlug: slug, cancelSecret } } as any, res, jest.fn())
      return res.json.mock.calls[0][0].cancellation
    }

    expect((await leer()).creditsLostToExpiry).toBeUndefined()

    await prisma.creditPackPurchase.update({
      where: { id: compra.creditPackPurchaseId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    })
    expect(await leer()).toMatchObject({ creditsUsed: 1, creditsRefundable: 0, creditsLostToExpiry: 1 })

    await prisma.creditPackPurchase.update({ where: { id: compra.creditPackPurchaseId }, data: { status: 'REFUNDED' } })
    expect((await leer()).creditsLostToExpiry).toBeUndefined()
  })

  // Codex r7 #2: la confirmación cuenta lo devuelto igual que la liga de la cancelada (aquí sí se puede usar).
  it('🔴 la confirmación de cancelar dice la clase devuelta a un paquete vigente', async () => {
    const { cancelSecret } = await movida()
    const { res, next } = await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 1 })
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED', creditsRefunded: 1 })
  })

  // Full-testing (8-dic): se perdió la respuesta y la página repite la MISMA cancelación. La segunda respuesta dice la clase que ya se
  // le devolvió (no 0), sin devolver otra: el aviso «Te devolvimos 1 crédito» no desaparece.
  it('🔴 repetir la cancelación (respuesta perdida) contesta la misma clase devuelta, sin devolver otra', async () => {
    const { balanceId, cancelSecret } = await movida()
    await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 1 })
    const { res, next } = await confirmarEnLaLiga(cancelSecret, { expectedCreditsRefunded: 1 })
    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0]).toMatchObject({ status: 'CANCELLED', creditsRefunded: 1 })
    expect(await saldo(balanceId)).toBe(5)
  })

  // Codex r2 #5: la liga de una reserva ya cancelada sigue diciendo lo que se le devolvió, aunque se abra después del inicio.
  it('🔴 la liga de la cancelada sigue diciendo «Te devolvimos 1 crédito» después del inicio', async () => {
    const { reservationId, cancelSecret } = await movida()
    await cancelReservation(venueId!, reservationId, 'CUSTOMER')
    await yaEmpezo(reservationId)

    const res: any = { json: jest.fn() }
    const next = jest.fn()
    await getReservation({ params: { venueSlug: slug, cancelSecret } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.json.mock.calls[0][0].cancellation).toMatchObject({ creditsUsed: 1, creditsRefundable: 1 })
  })

  // Codex r3 #1: la liga de una cancelada dice lo que SÍ se le devolvió, aunque el negocio cambie su política después.
  it('🔴 la liga de la cancelada no promete lo que la política de hoy daría', async () => {
    const { reservationId, balanceId, cancelSecret } = await inscrita(6)
    await cancelReservation(venueId!, reservationId, 'CUSTOMER') // tarde: no se devuelve
    expect(await saldo(balanceId)).toBe(4)
    await prisma.reservationSettings.update({ where: { venueId: venueId! }, data: { creditRefundMode: 'ALWAYS' } })
    try {
      const res: any = { json: jest.fn() }
      const next = jest.fn()
      await getReservation({ params: { venueSlug: slug, cancelSecret } } as any, res, next)
      expect(next).not.toHaveBeenCalled()
      expect(res.json.mock.calls[0][0].cancellation).toMatchObject({ creditsUsed: 1, creditsRefundable: 0 })
    } finally {
      await prisma.reservationSettings.update({ where: { venueId: venueId! }, data: { creditRefundMode: 'TIME_BASED' } })
    }
  })

  // Decisión A del founder (8-dic): RECEPCIÓN corre a más tarde una clase que ya empezó (la coach no llegó): cuenta como cambio,
  // se avisa y cancelar no cuesta hasta la hora nueva (Codex r4 #2 y #4: borrar la marca abría carreras).
  it('🔴 correr a más tarde una clase que ya empezó la marca, avisa y cancelar devuelve la clase', async () => {
    const { sessionId, reservationId, balanceId } = await inscrita(24)
    const empezo = new Date(Date.now() - 30 * 60_000)
    await prisma.classSession.update({ where: { id: sessionId }, data: { startsAt: empezo, endsAt: new Date(empezo.getTime() + H) } })
    await prisma.reservation.update({ where: { id: reservationId }, data: { startsAt: empezo, endsAt: new Date(empezo.getTime() + H) } })
    const nueva = new Date(Date.now() + H)

    await updateClassSession(venueId!, sessionId, {
      startsAt: nueva.toISOString(),
      endsAt: new Date(nueva.getTime() + H).toISOString(),
    } as any)

    const movida = await reserva(reservationId)
    expect(movida.classTimeChangedAt).not.toBeNull()
    expect(avisarClaseMovida).toHaveBeenCalledWith(
      expect.objectContaining({ reservationIds: [reservationId], marca: movida.classTimeChangedAt }),
    )
    expect((await cancelReservation(venueId!, reservationId, 'CUSTOMER')).creditsRefunded).toBe(1)
    expect(await saldo(balanceId)).toBe(5)
  })

  it('pasar el inicio a una hora que ya pasó borra la marca anterior y no avisa', async () => {
    const { sessionId, reservationId } = await inscrita(24)
    const empezo = new Date(Date.now() - 30 * 60_000)
    await prisma.classSession.update({ where: { id: sessionId }, data: { startsAt: empezo, endsAt: new Date(empezo.getTime() + H) } })
    await prisma.reservation.update({
      where: { id: reservationId },
      data: { startsAt: empezo, endsAt: new Date(empezo.getTime() + H), classTimeChangedAt: new Date(Date.now() - 2 * H) },
    })
    const nueva = new Date(Date.now() - H)

    await updateClassSession(venueId!, sessionId, {
      startsAt: nueva.toISOString(),
      endsAt: new Date(nueva.getTime() + H).toISOString(),
    } as any)

    expect((await reserva(reservationId)).classTimeChangedAt).toBeNull()
    expect(avisarClaseMovida).not.toHaveBeenCalled()
  })
})
