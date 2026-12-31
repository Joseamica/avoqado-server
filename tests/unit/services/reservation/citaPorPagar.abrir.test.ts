/**
 * hz:ea4f509b:D7 — Abrir la cita por pagar del alta pública. Con anticipo en línea ya no se inserta la `Reservation`: un ensayo de
 * `createReservation` (que se deshace) dice el bloque que guardaría, el apartado se alarga hasta el fin del bloque y la liga + 15 min,
 * se guarda la cita por pagar y se abre la liga de Stripe. La cita nace cuando Stripe confirma el pago (`crearCitaPagada`).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'

const createReservation = jest.fn()
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/reservation.dashboard.service'),
  createReservation: (...a: unknown[]) => createReservation(...a),
}))
const mintNormalAppointmentHold = jest.fn()
jest.mock('@/services/reservation/appointmentSlotHold.service', () => ({
  ...jest.requireActual('@/services/reservation/appointmentSlotHold.service'),
  mintNormalAppointmentHold: (...a: unknown[]) => mintNormalAppointmentHold(...a),
}))
const getReservationSettings = jest.fn()
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  ...jest.requireActual('@/services/dashboard/reservationSettings.service'),
  getReservationSettings: (...a: unknown[]) => getReservationSettings(...a),
}))
const createCheckoutSession = jest.fn()
const expireAuthorizationCheckout = jest.fn()
jest.mock('@/services/payments/provider-registry', () => ({ getProvider: () => ({ createCheckoutSession, expireAuthorizationCheckout }) }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getVatRateBps: async () => 1600 }))

import { abrirCitaPorPagar, ExtrasCambiaron } from '@/services/reservation/citaPorPagar.service'
import { solicitudAJson } from '@/services/reservation/citaPorPagar.tipos'
import { calculateApplicationFeeWithVAT } from '@/services/payments/providers/money'

const NEGOCIO = 'negocio-d7'
const APARTADO = 'apartado-d7'
const INICIO = new Date('2026-12-20T17:00:00.000Z')
const FIN = new Date('2026-12-20T18:00:00.000Z')
const FIN_DEL_BLOQUE = new Date('2026-12-20T18:30:00.000Z')
const MINUTO = 60_000

const datos = {
  startsAt: INICIO,
  endsAt: FIN,
  duration: 60,
  channel: 'WEB' as const,
  productId: 'servicio-1',
  productIds: ['servicio-1'],
  guestName: 'Ana',
  guestEmail: 'ana@ejemplo.mx',
  partySize: 1,
  modifierSelections: [{ productId: 'servicio-1', modifierId: 'extra-1', quantity: 2 }],
}
const contexto = {
  paymentPolicyOverride: {
    deposits: {
      enabled: true,
      mode: 'deposit' as const,
      percentageOfTotal: null,
      fixedAmount: 250,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 60,
    },
  },
  cobroAceptado: { v: 1, total: '600.00', hoy: '250.00', enLaCita: '350.00', precioVariable: false },
}
const comercio = {
  id: 'comercio-d7',
  platformFeeBps: 500,
  providerCredentials: {},
  sandboxMode: true,
  provider: { code: 'STRIPE_CONNECT' },
}

const entrada = (o: Record<string, unknown> = {}) =>
  ({
    venue: { id: NEGOCIO, slug: 'negocio', website: null },
    data: datos,
    contexto,
    holdId: APARTADO,
    customerId: undefined,
    fingerprint: null,
    merchant: comercio,
    depositAmount: new Prisma.Decimal(250),
    extrasCotizados: new Prisma.Decimal(100),
    customerEmail: 'ana@ejemplo.mx',
    description: 'Reserva Negocio',
    ...o,
  }) as any

const extraDelEnsayo = { productId: 'servicio-1', modifierId: 'extra-1', name: 'Extra', quantity: 2, price: new Prisma.Decimal(50) }

/** El alta de verdad corre el callback dentro de su transacción y después confirmaría; aquí, con el doble de Prisma. */
const ensayoQueLlegaAlCallback = async (_venueId: string, _data: unknown, ctx: any) => {
  const reserva = {
    id: ctx.identidad.id,
    confirmationCode: ctx.identidad.confirmationCode,
    cancelSecret: ctx.identidad.cancelSecret,
    startsAt: INICIO,
    endsAt: FIN,
    blockedEndsAt: FIN_DEL_BLOQUE,
    duration: 60,
    assignedStaffId: 'prof-1',
  }
  await ctx.enLaMismaTransaccion(prismaMock, reserva, [extraDelEnsayo])
  return reserva
}

const apartadoBloqueado = (o: Record<string, unknown> = {}) => [
  { id: APARTADO, endsAt: FIN, expiresAt: new Date(Date.now() + 5 * MINUTO), tieneCitaPorPagar: false, ...o },
]

const ajustes = (o: Record<string, unknown> = {}) => ({
  scheduling: { capacityMode: 'per_staff', pacingMaxPerSlot: null, ...o },
  publicBooking: { showStaffPicker: true },
})

const sinCambios = () => {
  expect(prismaMock.reservationCheckout.create).not.toHaveBeenCalled()
  expect(prismaMock.slotHold.update).not.toHaveBeenCalled()
  expect(createCheckoutSession).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.$executeRaw.mockResolvedValue(0)
  prismaMock.$queryRaw.mockReset().mockResolvedValue(apartadoBloqueado())
  prismaMock.reservation.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.reservation.groupBy.mockReset().mockResolvedValue([])
  prismaMock.slotHold.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.classSession.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.externalBusyBlock.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.slotHold.findMany.mockReset().mockResolvedValue([])
  prismaMock.slotHold.update.mockReset().mockResolvedValue({})
  prismaMock.reservationCheckout.create.mockReset().mockImplementation(async ({ data }: any) => ({ id: 'cita-por-pagar-d7', ...data }))
  prismaMock.reservationCheckout.updateMany.mockReset().mockResolvedValue({ count: 1 })
  getReservationSettings.mockReset().mockResolvedValue(ajustes())
  createReservation.mockReset().mockImplementation(ensayoQueLlegaAlCallback)
  mintNormalAppointmentHold.mockReset()
  createCheckoutSession.mockReset().mockResolvedValue({ id: 'cs_d7', url: 'https://pagar.ejemplo/cs_d7', expiresAt: new Date() })
  expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
})

describe('D7 · abrirCitaPorPagar', () => {
  it('con anticipo en línea no se crea Reservation: se crea la cita por pagar y se responde la forma de hoy con su cancelSecret', async () => {
    const abierta = await abrirCitaPorPagar(entrada())

    // El ensayo corrió el alta de verdad con la identidad que tendrá la cita y el apartado de la página, y se deshizo: el callback
    // lanzó dentro de su transacción.
    expect(createReservation).toHaveBeenCalledTimes(1)
    const [venueId, data, ctx] = createReservation.mock.calls[0]
    expect(venueId).toBe(NEGOCIO)
    expect(data).toBe(datos)
    expect(ctx).toMatchObject({
      writeOrigin: 'PUBLIC',
      paymentPolicyOverride: contexto.paymentPolicyOverride,
      cobroAceptado: contexto.cobroAceptado,
      appointmentHoldId: APARTADO,
      identidad: { id: abierta.checkout.reservationId, cancelSecret: abierta.checkout.cancelSecret },
    })
    expect(ctx.nacePagada).toBeUndefined()
    await expect(createReservation.mock.results[0].value).rejects.toBeDefined()
    expect(abierta.checkout.reservationId).toMatch(/^c[a-z0-9]{24}$/)
    expect(abierta.checkout.confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(abierta.checkout.cancelSecret).toMatch(/^[0-9a-f-]{36}$/)

    const fila = (prismaMock.reservationCheckout.create.mock.calls[0][0] as any).data
    expect(fila).toMatchObject({
      venueId: NEGOCIO,
      reservationId: abierta.checkout.reservationId,
      confirmationCode: abierta.checkout.confirmationCode,
      cancelSecret: abierta.checkout.cancelSecret,
      solicitud: solicitudAJson({ data: datos, contexto }),
      bloqueAceptado: {
        finalEndsAt: FIN.toISOString(),
        blockedEndsAt: FIN_DEL_BLOQUE.toISOString(),
        duration: 60,
        assignedStaffId: 'prof-1',
        extras: [{ productId: 'servicio-1', modifierId: 'extra-1', name: 'Extra', quantity: 2, price: '50' }],
      },
      holdId: APARTADO,
      depositAmount: new Prisma.Decimal(250),
      ecommerceMerchantId: 'comercio-d7',
    })
    // F6: las URLs de regreso no se guardan (nadie las relee); van a Stripe con el id que tendrá la cita.
    expect(fila).not.toHaveProperty('successUrl')
    expect(fila).not.toHaveProperty('cancelUrl')
    const ligas = createCheckoutSession.mock.calls[0][1]
    expect(ligas.successUrl).toContain(`reservationId=${abierta.checkout.reservationId}`)
    expect(ligas.cancelUrl).toContain(`reservationId=${abierta.checkout.reservationId}`)
    // hz:0f02ba7c:D8: sin un sitio reconocido, al volver se abre esta cita con la clave que se guardó.
    expect(new URL(ligas.successUrl).searchParams.get('manage')).toBe(abierta.checkout.cancelSecret)
    expect(new URL(ligas.cancelUrl).searchParams.get('manage')).toBe(abierta.checkout.cancelSecret)

    expect(createCheckoutSession).toHaveBeenCalledWith(comercio, {
      amount: 25_000,
      currency: 'mxn',
      applicationFeeAmount: calculateApplicationFeeWithVAT(25_000, 500, 1600),
      successUrl: ligas.successUrl,
      cancelUrl: ligas.cancelUrl,
      expiresAt: fila.expiresAt,
      customerEmail: 'ana@ejemplo.mx',
      metadata: {
        type: 'reservation_checkout',
        reservationCheckoutId: 'cita-por-pagar-d7',
        reservationId: abierta.checkout.reservationId,
        venueId: NEGOCIO,
        confirmationCode: abierta.checkout.confirmationCode,
      },
      description: 'Reserva Negocio',
      statementDescriptorSuffix: 'RESERVA',
      idempotencyKey: 'reservation-checkout:cita-por-pagar-d7:v1',
      paymentMethodTypes: ['card'],
    })
    expect(prismaMock.reservationCheckout.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'cita-por-pagar-d7',
        venueId: NEGOCIO,
        status: 'ESPERANDO_PAGO',
        OR: [{ checkoutSessionId: null }, { checkoutSessionId: 'cs_d7' }],
      },
      data: { checkoutSessionId: 'cs_d7', ecommerceMerchantId: comercio.id },
    })
    expect(abierta).toMatchObject({
      checkout: { id: 'cita-por-pagar-d7' },
      checkoutUrl: 'https://pagar.ejemplo/cs_d7',
      bloque: { finalEndsAt: FIN.toISOString() },
    })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
  })

  it('el apartado queda con endsAt = blockedEndsAt y expiresAt = liga + 15 min (la liga, con la regla de hoy en minutos)', async () => {
    const antes = Date.now()
    await abrirCitaPorPagar(entrada())
    const despues = Date.now()

    const liga = (prismaMock.reservationCheckout.create.mock.calls[0][0] as any).data.expiresAt as Date
    expect(liga.getTime()).toBeGreaterThanOrEqual(antes + 60 * MINUTO)
    expect(liga.getTime()).toBeLessThanOrEqual(despues + 60 * MINUTO)
    expect(prismaMock.slotHold.update).toHaveBeenCalledWith({
      where: { id: APARTADO },
      data: { endsAt: FIN_DEL_BLOQUE, expiresAt: new Date(liga.getTime() + 15 * MINUTO) },
    })
    // Orden de candados: primero la agenda del negocio, luego el apartado.
    expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.$queryRaw.mock.invocationCallOrder[0])
    expect(prismaMock.slotHold.update.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.reservationCheckout.create.mock.invocationCallOrder[0],
    )
  })

  it('la liga vence con la regla de hoy: menos de 35 min se vuelve 35', async () => {
    const antes = Date.now()
    const conVentanaCorta = {
      ...contexto,
      paymentPolicyOverride: { deposits: { ...contexto.paymentPolicyOverride.deposits, paymentWindowHrs: 10 } },
    }

    await abrirCitaPorPagar(entrada({ contexto: conVentanaCorta }))

    const liga = (prismaMock.reservationCheckout.create.mock.calls[0][0] as any).data.expiresAt as Date
    expect(liga.getTime()).toBeGreaterThanOrEqual(antes + 35 * MINUTO)
    expect(liga.getTime()).toBeLessThan(antes + 36 * MINUTO)
  })

  it.each([
    ['ya tiene su cita por pagar (segundo POST con el mismo holdId)', apartadoBloqueado({ tieneCitaPorPagar: true })],
    ['ya venció', apartadoBloqueado({ expiresAt: new Date(Date.now() - MINUTO) })],
    ['ya no existe (lo consumió otra alta)', []],
  ])('un apartado que %s → el 409 de apartado inválido de hoy, sin otra fila ni otra sesión', async (_caso, filas) => {
    prismaMock.$queryRaw.mockResolvedValue(filas)

    await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject({
      statusCode: 409,
      message: 'Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.',
    })
    sinCambios()
  })

  it('sin holdId se aparta antes y se sigue igual', async () => {
    mintNormalAppointmentHold.mockResolvedValue({ id: 'apartado-nuevo', expiresAt: new Date(Date.now() + 10 * MINUTO), staffId: null })
    prismaMock.$queryRaw.mockResolvedValue(apartadoBloqueado({ id: 'apartado-nuevo' }))

    await abrirCitaPorPagar(entrada({ holdId: null }))

    expect(mintNormalAppointmentHold).toHaveBeenCalledWith({
      venueId: NEGOCIO,
      startsAt: INICIO,
      endsAt: FIN,
      productIds: ['servicio-1'],
      partySize: 1,
      fingerprint: null,
      staffId: undefined,
      modifierSelections: datos.modifierSelections,
      windowSemantics: undefined,
      // Superficie pública sin sesión: pasa por el candado de aprobación de clientes.
      customerId: null,
    })
    expect(mintNormalAppointmentHold.mock.invocationCallOrder[0]).toBeLessThan(createReservation.mock.invocationCallOrder[0])
    expect(createReservation.mock.calls[0][2]).toMatchObject({ appointmentHoldId: 'apartado-nuevo' })
    expect(prismaMock.slotHold.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'apartado-nuevo' } }))
    expect((prismaMock.reservationCheckout.create.mock.calls[0][0] as any).data.holdId).toBe('apartado-nuevo')
    expect(createCheckoutSession).toHaveBeenCalledTimes(1)
  })

  describe('el apartado que se pidió aquí no se queda ocupando el horario si la cita por pagar no se guardó', () => {
    beforeEach(() => {
      mintNormalAppointmentHold.mockResolvedValue({ id: 'apartado-nuevo', expiresAt: new Date(Date.now() + 10 * MINUTO), staffId: null })
      prismaMock.slotHold.deleteMany.mockReset().mockResolvedValue({ count: 1 })
    })

    it.each([
      ['el ensayo falla', () => createReservation.mockRejectedValue(new ConflictError('Este horario ya está reservado para esta mesa'))],
      [
        'los reintentos se agotan',
        () => createReservation.mockRejectedValue(new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo')),
      ],
      ['el tramo de preparación está ocupado', () => prismaMock.reservation.findFirst.mockResolvedValue({ id: 'otra-cita' })],
    ])('sin holdId y %s → se suelta (un reintento de la página vieja no lo vería ocupado)', async (_caso, preparar) => {
      prismaMock.$queryRaw.mockResolvedValue(apartadoBloqueado({ id: 'apartado-nuevo' }))
      preparar()

      await expect(abrirCitaPorPagar(entrada({ holdId: null }))).rejects.toBeInstanceOf(ConflictError)
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'apartado-nuevo', venueId: NEGOCIO }),
      })
    })

    it('sin holdId y el importe cambió → también se suelta', async () => {
      await expect(abrirCitaPorPagar(entrada({ holdId: null, extrasCotizados: new Prisma.Decimal(80) }))).rejects.toBeInstanceOf(
        ExtrasCambiaron,
      )
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'apartado-nuevo' }) })
    })

    it('el apartado de la página no se toca: la página lo reusa al reintentar', async () => {
      createReservation.mockRejectedValue(new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo'))

      await expect(abrirCitaPorPagar(entrada())).rejects.toBeInstanceOf(ConflictError)
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    })

    it('ya con la cita por pagar guardada, el apartado es de ella: una liga que no se instala no lo suelta aquí', async () => {
      prismaMock.$queryRaw.mockResolvedValue(apartadoBloqueado({ id: 'apartado-nuevo' }))
      prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

      await expect(abrirCitaPorPagar(entrada({ holdId: null }))).rejects.toMatchObject({ code: 'APPOINTMENT_DEPOSIT_EXPIRED' })
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    })
  })

  describe('el ensayo no deja ninguna Reservation (sólo se atrapa EnsayoTerminado; otros errores salen igual que hoy)', () => {
    it.each([
      ['horario ocupado', new ConflictError('Este horario ya está reservado para este miembro del equipo')],
      ['reintentos agotados', new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo')],
      ['un error cualquiera', new Error('se cayó la conexión')],
    ])('%s → sale el MISMO error, sin apartar ni cobrar', async (_caso, error) => {
      createReservation.mockRejectedValue(error)

      await expect(abrirCitaPorPagar(entrada())).rejects.toBe(error)
      sinCambios()
    })

    it('si el alta regresara sin pasar por el callback (sin deshacerse), no se abre nada', async () => {
      createReservation.mockResolvedValue({ id: 'cita-guardada' })

      await expect(abrirCitaPorPagar(entrada())).rejects.toThrow(/ensayo/i)
      sinCambios()
    })
  })

  describe('tramo de preparación ocupado → 409 de horario no disponible, sin sesión de Stripe', () => {
    const horarioNoDisponible = { statusCode: 409, message: 'Este horario ya no está disponible. Por favor elige otro horario.' }

    it('la profesionista ya tiene una cita en su preparación', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue({ id: 'otra-cita' })

      await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject(horarioNoDisponible)
      expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith({
        where: {
          venueId: NEGOCIO,
          assignedStaffId: 'prof-1',
          status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
          startsAt: { lt: FIN_DEL_BLOQUE },
          blockedEndsAt: { gt: FIN },
        },
        select: { id: true },
      })
      sinCambios()
    })

    it('hz:99f43982:D3: mientras se abría su pago, RECEPCIÓN le puso una clase en su preparación', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue({ id: 'clase' })

      await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject(horarioNoDisponible)
      expect(prismaMock.classSession.findFirst).toHaveBeenCalledWith({
        where: {
          venue: { organization: { venues: { some: { id: NEGOCIO } } } },
          assignedStaffId: 'prof-1',
          status: 'SCHEDULED',
          startsAt: { lt: FIN_DEL_BLOQUE },
          endsAt: { gt: FIN },
        },
        select: { id: true },
      })
      sinCambios()
    })

    it('hz:99f43982:D3: o entró un evento del calendario, suyo o del negocio', async () => {
      prismaMock.externalBusyBlock.findFirst.mockResolvedValue({ id: 'evento' })

      await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject(horarioNoDisponible)
      expect(prismaMock.externalBusyBlock.findFirst).toHaveBeenCalledWith({
        where: { OR: [{ venueId: NEGOCIO }, { staffId: 'prof-1' }], startsAt: { lt: FIN_DEL_BLOQUE }, endsAt: { gt: FIN } },
      })
      sinCambios()
    })

    it('la preparación cruza el apartado de pago de otra cita por pagar de la profesionista', async () => {
      prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'apartado-de-otra' })

      await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject(horarioNoDisponible)
      expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
        where: expect.objectContaining({
          // G2: los apartados de pago de la profesionista en cualquier sucursal de la organización.
          venue: { organization: { venues: { some: { id: NEGOCIO } } } },
          staffId: 'prof-1',
          startsAt: { lt: FIN_DEL_BLOQUE },
          endsAt: { gt: FIN },
          id: { not: APARTADO },
        }),
        select: { id: true },
      })
      sinCambios()
    })

    /** Tantas citas de otras profesionistas, justo en la preparación de ésta. */
    const deOtra = (_count: number) => ({ startsAt: FIN, endsAt: FIN_DEL_BLOQUE, blockedEndsAt: FIN_DEL_BLOQUE, _count })

    it('A8: dos profesionistas con cupo global de uno → la preparación llena el cupo aunque la suya esté libre', async () => {
      getReservationSettings.mockResolvedValue(ajustes({ pacingMaxPerSlot: 1 }))
      prismaMock.reservation.groupBy.mockResolvedValue([deOtra(1)]) // la cita de la otra profesionista empieza en esta preparación

      await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject(horarioNoDisponible)
      expect(prismaMock.slotHold.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            venueId: NEGOCIO,
            startsAt: { lt: FIN_DEL_BLOQUE },
            endsAt: { gt: FIN },
            id: { not: APARTADO },
          }),
        }),
      )
      sinCambios()
    })

    it('A8: sin cupo global configurado (negocio sin profesionistas) la preparación no se cuenta contra un cupo', async () => {
      getReservationSettings.mockResolvedValue({
        scheduling: { capacityMode: 'pacing', pacingMaxPerSlot: null },
        publicBooking: { showStaffPicker: false },
      })
      prismaMock.reservation.groupBy.mockResolvedValue([deOtra(3)])

      await abrirCitaPorPagar(entrada())

      expect(prismaMock.reservation.groupBy).not.toHaveBeenCalled()
      expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    })

    it('regresión: con el cupo global libre y la profesionista libre, se aparta y se cobra', async () => {
      getReservationSettings.mockResolvedValue(ajustes({ pacingMaxPerSlot: 2 }))
      prismaMock.reservation.groupBy.mockResolvedValue([deOtra(1)])

      await abrirCitaPorPagar(entrada())

      expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    })

    it('el apartado ya cubre la preparación → no hay tramo extra que revisar', async () => {
      prismaMock.$queryRaw.mockResolvedValue(apartadoBloqueado({ endsAt: FIN_DEL_BLOQUE }))

      await abrirCitaPorPagar(entrada())

      expect(prismaMock.reservation.findFirst).not.toHaveBeenCalled()
      expect(createCheckoutSession).toHaveBeenCalledTimes(1)
    })
  })

  it('la liga no se instala (cancelada en ese instante) → se vence y 409 APPOINTMENT_DEPOSIT_EXPIRED', async () => {
    prismaMock.reservationCheckout.updateMany.mockResolvedValue({ count: 0 })

    await expect(abrirCitaPorPagar(entrada())).rejects.toMatchObject({ statusCode: 409, code: 'APPOINTMENT_DEPOSIT_EXPIRED' })
    expect(expireAuthorizationCheckout).toHaveBeenCalledWith(comercio, 'cs_d7')
  })

  it('A12: la dueña cambia el precio de un extra entre el cobro y el ensayo → ExtrasCambiaron, sin apartar ni cobrar', async () => {
    await expect(abrirCitaPorPagar(entrada({ extrasCotizados: new Prisma.Decimal(80) }))).rejects.toBeInstanceOf(ExtrasCambiaron)
    sinCambios()
  })
})
