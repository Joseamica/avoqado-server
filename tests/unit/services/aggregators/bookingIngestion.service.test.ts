import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { NotFoundError } from '@/errors/AppError'
import { ingestBookingRequested } from '@/services/aggregators/core/bookingIngestion.service'
import { enqueuePassOutbox } from '@/services/aggregators/core/outbox.service'
import * as classBooking from '@/services/reservation/classBooking.service'

jest.mock('@/services/customers/clienteVivo', () => ({ exigirClienteVivo: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/aggregators/core/customerIdentity.service', () => ({
  resolvePassCustomer: jest.fn().mockResolvedValue({ customerId: 'cu1', created: false }),
}))

const logActionMock = logAction as jest.Mock
const NOW = new Date(Date.now() + 24 * 3600 * 1000)
const conn = { id: 'c1', venueId: 'v1', provider: 'TOTALPASS' as const }
const ev = {
  kind: 'BOOKING_REQUESTED' as const,
  externalBookingId: 'slot-1',
  externalOccurrenceId: 'occ-1',
  externalUserId: 'U1',
  externalPlanCode: 'PLAN1',
  placeId: 'place-1',
  user: { name: 'Ana', email: null, phone: null },
  seatRef: null,
}
const session = {
  id: 's1',
  productId: 'p1',
  startsAt: new Date(NOW.getTime() + 3600e3),
  endsAt: new Date(NOW.getTime() + 7200e3),
  duration: 60,
  capacity: 12,
  status: 'SCHEDULED',
  assignedStaffId: 'st1',
}

const lockSpy = jest.spyOn(classBooking, 'lockClassSession')
const occupiedSpy = jest.spyOn(classBooking, 'sumOccupiedSeats')
const passSpy = jest.spyOn(classBooking, 'sumPassSeats')

// Los «Once» que un camino no consume se quedarían para la prueba siguiente: se limpian todos.
beforeEach(() => {
  for (const fn of [
    lockSpy,
    occupiedSpy,
    passSpy,
    prismaMock.aggregatorBooking.findUnique,
    prismaMock.aggregatorBooking.create,
    prismaMock.aggregatorSessionLink.findFirst,
    prismaMock.aggregatorCapacityRule.findMany,
    prismaMock.venue.findUniqueOrThrow,
    prismaMock.reservation.findUnique,
    prismaMock.reservation.create,
    prismaMock.aggregatorOutbox.findFirst,
    prismaMock.aggregatorOutbox.create,
    prismaMock.aggregatorOutbox.update,
    prismaMock.aggregatorProductLink.findFirst,
    prismaMock.classSession.findMany,
  ])
    fn.mockReset()
  // Las pruebas asumen la clase ligada a un plan del proveedor (el caso que no, va aparte).
  prismaMock.aggregatorProductLink.findFirst.mockResolvedValue({ product: { layoutConfig: null } } as any)
})
afterAll(() => {
  lockSpy.mockRestore()
  occupiedSpy.mockRestore()
  passSpy.mockRestore()
})

function arrange(over: { occupied?: number; passes?: number; status?: string; existing?: any; startsAt?: Date } = {}) {
  prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce(over.existing ?? null)
  prismaMock.aggregatorSessionLink.findFirst.mockResolvedValueOnce({ classSessionId: 's1', connectionId: 'c1' } as any)
  lockSpy.mockResolvedValueOnce({ ...session, status: over.status ?? 'SCHEDULED', startsAt: over.startsAt ?? session.startsAt })
  occupiedSpy.mockResolvedValueOnce(over.occupied ?? 3)
  passSpy.mockResolvedValueOnce(over.passes ?? 0)
  prismaMock.aggregatorCapacityRule.findMany.mockResolvedValueOnce([])
  prismaMock.venue.findUniqueOrThrow.mockResolvedValueOnce({ timezone: 'America/Mexico_City' } as any)
  prismaMock.reservation.create.mockResolvedValueOnce({ id: 'r1' } as any)
  prismaMock.aggregatorBooking.create.mockResolvedValueOnce({ id: 'b1' } as any)
  prismaMock.aggregatorOutbox.findFirst.mockResolvedValue(null)
}

describe('ingestBookingRequested', () => {
  // nuevo
  it('hay lugar ⇒ Reservation CONFIRMED THIRD_PARTY de 1 lugar, sin créditos, y respuesta encolada', async () => {
    arrange()
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'ACCEPTED', reservationId: 'r1' })
    const data = prismaMock.reservation.create.mock.calls[0][0].data
    expect(data).toMatchObject({
      venueId: 'v1',
      classSessionId: 's1',
      status: 'CONFIRMED',
      channel: 'THIRD_PARTY',
      partySize: 1,
      customerId: 'cu1',
      spotIds: [],
      confirmedAt: NOW,
    })
    expect(data.confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(prismaMock.creditTransaction.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({
      decision: 'ACCEPTED',
      externalBookingId: 'slot-1',
      externalOccurrenceId: 'occ-1',
      reservationId: 'r1',
    })
    const ops = prismaMock.aggregatorOutbox.create.mock.calls.map((c: any) => c[0].data.operation)
    expect(ops).toEqual(expect.arrayContaining(['RESPOND_BOOKING', 'SYNC_SESSION']))
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PASS_BOOKING_ACCEPTED', entity: 'Reservation', entityId: 'r1', venueId: 'v1', staffId: null }),
    )
  })

  // nuevo — Review Focus 1: el último lugar
  it('clase llena ⇒ DENIED con CLASS_FULL, sin Reservation', async () => {
    arrange({ occupied: 12 })
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_FULL' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({
      decision: 'DENIED',
      denyReason: 'CLASS_FULL',
      reservationId: null,
    })
    expect(prismaMock.aggregatorOutbox.create.mock.calls.map((c: any) => c[0].data.operation)).toEqual(['RESPOND_BOOKING'])
  })

  // nuevo — Review Focus 1: queda exactamente un lugar
  it('queda un solo lugar ⇒ se acepta', async () => {
    arrange({ occupied: 11 })
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'ACCEPTED' })
  })

  // nuevo
  it('tope de pases alcanzado aunque haya lugares propios ⇒ DENIED', async () => {
    arrange({ occupied: 5, passes: 2 })
    prismaMock.aggregatorCapacityRule.findMany
      .mockReset()
      .mockResolvedValueOnce([{ scope: 'DEFAULT', weekday: null, startMinute: null, classSessionId: null, maxSpots: 2 }] as any)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_FULL' })
  })

  // nuevo — R6: entre reglas del mismo nivel gana la editada más reciente
  it('carga las reglas acotadas y de la más reciente a la más vieja', async () => {
    arrange()
    await ingestBookingRequested(conn, ev, NOW)
    const args = prismaMock.aggregatorCapacityRule.findMany.mock.calls[0][0]
    expect(args.orderBy).toEqual([{ updatedAt: 'desc' }, { id: 'asc' }])
    expect(args.take).toBeGreaterThan(0)
    expect(args.where.venueId).toBe('v1')
  })

  // nuevo — la regla semanal se compara en hora local del venue (lunes 09:00 CDMX = 15:00 UTC)
  it('regla semanal del día y hora locales de la clase ⇒ aplica su tope', async () => {
    const monday9 = new Date('2025-01-06T15:00:00Z')
    arrange({ passes: 1, startsAt: monday9 })
    prismaMock.aggregatorCapacityRule.findMany
      .mockReset()
      .mockResolvedValueOnce([{ scope: 'WEEKLY', weekday: 1, startMinute: 540, classSessionId: null, maxSpots: 1 }] as any)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_FULL' })
  })

  // nuevo — la misma regla, otro día: no aplica
  it('regla semanal de otro día ⇒ no aplica', async () => {
    const monday9 = new Date('2025-01-06T15:00:00Z')
    arrange({ passes: 1, startsAt: monday9 })
    prismaMock.aggregatorCapacityRule.findMany
      .mockReset()
      .mockResolvedValueOnce([{ scope: 'WEEKLY', weekday: 2, startMinute: 540, classSessionId: null, maxSpots: 1 }] as any)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'ACCEPTED' })
  })

  // nuevo
  it('sesión cancelada ⇒ DENIED con CLASS_CANCELLED', async () => {
    arrange({ status: 'CANCELLED' })
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(logActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PASS_BOOKING_DENIED',
        entity: 'AggregatorBooking',
        entityId: 'b1',
        data: expect.objectContaining({ provider: 'TOTALPASS', externalBookingId: 'slot-1', reason: 'CLASS_CANCELLED' }),
      }),
    )
    // Sin datos personales del socio en el rastro.
    expect(JSON.stringify(logActionMock.mock.calls[0][0])).not.toContain('Ana')
  })

  // nuevo — P1-4: una reserva que llega para una clase que el estudio acaba de desligar se rechaza
  it('el producto de la clase ya no está ligado a la conexión ⇒ DENIED CLASS_CANCELLED sin crear reserva', async () => {
    arrange()
    prismaMock.aggregatorProductLink.findFirst.mockResolvedValueOnce(null)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
    expect(prismaMock.aggregatorProductLink.findFirst.mock.calls[0][0].where).toEqual({
      connectionId: conn.id,
      productId: 'p1',
      active: true,
      product: { type: 'CLASS' },
    })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({
      decision: 'DENIED',
      denyReason: 'CLASS_CANCELLED',
      classSessionId: 's1',
      reservationId: null,
    })
  })

  // nuevo — Review Focus 2
  it('la misma reserva otra vez ⇒ DUPLICATE, sin escribir', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({ id: 'b1', decision: 'ACCEPTED', reservationId: 'r1' } as any)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DUPLICATE', reservationId: 'r1' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  // nuevo — Review Focus 2: dos copias del mismo evento a la vez; la segunda la ve ya guardada bajo el candado
  it('la otra copia ganó mientras esperaba el candado ⇒ DUPLICATE, sin escribir', async () => {
    arrange()
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({ id: 'b9', decision: 'ACCEPTED', reservationId: 'r9' } as any)
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DUPLICATE', reservationId: 'r9' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
  })

  /**
   * Ocurrencia sin liga (hz:a9278bba:D13). Al conectar, TODA reserva de la sucursal espera nuestro «sí», también las de clases que
   * Avoqado no publicó: contestar «no» le apagaba al estudio sus demás clases. Sólo es nuestra si coincide título y hora con una ligada.
   * Y si a esa hora el estudio sólo tiene clases canceladas (vacaciones), se niega: va por hora, porque el título de allá no es el de aquí.
   */
  describe('ocurrencia que Avoqado no publicó', () => {
    // 10:00 en CDMX (UTC-6) = 16:00Z
    const suelta = { ...ev, externalOccurrenceId: 'occ-ajena', classTitle: '  hatha FLOW ', classLocalStart: '2030-03-04T10:00:00.000' }
    const producto = (name: string, ligado = true) => ({ name, aggregatorProductLinks: ligado ? [{ id: 'l1' }] : [] })
    const candidata = (over: Record<string, unknown> = {}) => ({
      id: 's1',
      status: 'SCHEDULED',
      startsAt: session.startsAt,
      product: producto('Hatha Flow'),
      ...over,
    })

    function sinLiga(sesiones: unknown[], over: Parameters<typeof arrange>[0] = {}) {
      arrange(over)
      prismaMock.aggregatorSessionLink.findFirst.mockReset().mockResolvedValueOnce(null)
      // La zona se lee dos veces: para ubicar la hora del aviso y, si es nuestra, para las reglas de cupo.
      prismaMock.venue.findUniqueOrThrow.mockReset().mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      prismaMock.classSession.findMany.mockResolvedValueOnce(sesiones as any)
    }
    const esperaAjena = async (aviso: any) => {
      await expect(ingestBookingRequested(conn, aviso, NOW)).resolves.toEqual({ decision: 'ACCEPTED', reservationId: undefined })
      expect(lockSpy).not.toHaveBeenCalled()
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({
        decision: 'ACCEPTED',
        reservationId: null,
        classSessionId: null,
        externalBookingId: 'slot-1',
        externalOccurrenceId: suelta.externalOccurrenceId,
        externalUserId: 'U1',
      })
    }

    it('🔴 ajena ⇒ se ACEPTA sin clase, con una sola respuesta encolada y su rastro', async () => {
      sinLiga([])
      await esperaAjena(suelta)
      expect(prismaMock.aggregatorOutbox.create.mock.calls.map((c: any) => c[0].data)).toEqual([
        expect.objectContaining({ operation: 'RESPOND_BOOKING', aggregatorBookingId: 'b1' }),
      ])
      expect(logActionMock).toHaveBeenCalledTimes(1)
      expect(logActionMock).toHaveBeenCalledWith({
        staffId: null,
        venueId: 'v1',
        action: 'PASS_BOOKING_ACCEPTED',
        entity: 'AggregatorBooking',
        entityId: 'b1',
        data: { provider: 'TOTALPASS', externalBookingId: 'slot-1', sinClase: true },
      })
    })

    it('🔴 título y hora de una clase ligada ⇒ se decide como esa clase: entra con lugar', async () => {
      sinLiga([candidata()])
      await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'ACCEPTED', reservationId: 'r1' })
      expect(lockSpy).toHaveBeenCalledWith(expect.anything(), 'v1', 's1')
      expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({ classSessionId: 's1', reservationId: 'r1' })
      // La «Z» del aviso es falsa: las 10:00 son del estudio, no UTC. Y sólo cuentan las ligas activas de ESTA conexión.
      const args = prismaMock.classSession.findMany.mock.calls[0][0] as any
      expect(args.where).toEqual({
        venueId: 'v1',
        startsAt: { gte: new Date('2030-03-04T16:00:00Z'), lt: new Date('2030-03-04T16:01:00Z') },
      })
      expect(args.select.product.select.aggregatorProductLinks.where).toEqual({ connectionId: 'c1', active: true })
    })

    it('🔴 la hora del aviso se lee en la zona del negocio (Tijuana, UTC-8)', async () => {
      sinLiga([])
      prismaMock.venue.findUniqueOrThrow.mockReset().mockResolvedValue({ timezone: 'America/Tijuana' } as any)
      await esperaAjena(suelta)
      expect((prismaMock.classSession.findMany.mock.calls[0][0] as any).where.startsAt.gte).toEqual(new Date('2030-03-04T18:00:00Z'))
    })

    it('la clase cambió de hora entre buscarla y tomar su candado ⇒ no entra; el aviso se reintenta', async () => {
      sinLiga([candidata({ startsAt: new Date('2030-03-04T15:00:00Z') })])
      await expect(ingestBookingRequested(conn, suelta, NOW)).rejects.toThrow(/cambió de hora/)
      expect(prismaMock.aggregatorBooking.create).not.toHaveBeenCalled()
    })

    it('🔴 esa misma clase, llena ⇒ DENIED CLASS_FULL', async () => {
      sinLiga([candidata()], { occupied: 12 })
      await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_FULL' })
    })

    it.each([
      ['la ligada del mismo título', [candidata({ status: 'CANCELLED' })]],
      ['una sin ligar y con otro nombre', [candidata({ status: 'CANCELLED', product: producto('Yoga suave', false) })]],
      [
        'dos, ligada y sin ligar',
        [candidata({ status: 'CANCELLED' }), candidata({ id: 's2', status: 'CANCELLED', product: producto('X', false) })],
      ],
    ])('🔴 a esa hora el estudio sólo tiene canceladas (%s) ⇒ DENIED CLASS_CANCELLED', async (_caso, sesiones) => {
      sinLiga(sesiones)
      await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
      expect(lockSpy).not.toHaveBeenCalled()
      expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({
        decision: 'DENIED',
        denyReason: 'CLASS_CANCELLED',
        classSessionId: null,
        reservationId: null,
      })
      expect(prismaMock.aggregatorOutbox.create.mock.calls.map((c: any) => c[0].data.operation)).toEqual(['RESPOND_BOOKING'])
    })

    it('🔴 una cancelada y otra programada a la misma hora ⇒ ajena, se acepta', async () => {
      sinLiga([
        candidata({ id: 's0', status: 'CANCELLED', product: producto('Yoga suave', false) }),
        candidata({ product: producto('Barre', false) }),
      ])
      await esperaAjena(suelta)
    })

    it.each([
      ['ligada', true],
      ['sin ligar', false],
    ])(
      '🔴 la de ese título (%s) está cancelada, aunque haya otra programada a esa hora ⇒ DENIED CLASS_CANCELLED',
      async (_caso, ligada) => {
        sinLiga([
          candidata({ id: 's0', status: 'CANCELLED', product: producto('Hatha Flow', ligada) }),
          candidata({ product: producto('Barre') }),
        ])
        await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
        expect(lockSpy).not.toHaveBeenCalled()
      },
    )

    it('🔴 mismo título y hora, programada pero SIN ligar ⇒ ajena, se acepta sin ocupar lugar', async () => {
      sinLiga([candidata({ product: producto('Hatha Flow', false) })])
      await esperaAjena(suelta)
    })

    it('cancelada y vuelta a programar a la misma hora ⇒ manda la programada', async () => {
      sinLiga([candidata({ id: 's0', status: 'CANCELLED' }), candidata()])
      await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'ACCEPTED', reservationId: 'r1' })
      expect(lockSpy).toHaveBeenCalledWith(expect.anything(), 'v1', 's1')
    })

    it('🔴 a esa hora hay una ligada, pero con otro título ⇒ ajena', async () => {
      sinLiga([candidata({ product: producto('Yin Yoga') })])
      await esperaAjena(suelta)
    })

    it.each([
      ['sin hora', { classLocalStart: null }],
      ['con una hora que no se puede leer', { classLocalStart: 'mañana a las 10' }],
      ['con una fecha imposible', { classLocalStart: '2030-13-45T10:00:00.000' }],
    ])('🔴 aviso %s ⇒ ajena, sin buscar clases', async (_caso, over) => {
      sinLiga([])
      await esperaAjena({ ...suelta, ...over })
      expect(prismaMock.classSession.findMany).not.toHaveBeenCalled()
    })

    it('🔴 aviso sin título ⇒ nunca es una ligada, pero la hora sí cuenta', async () => {
      sinLiga([candidata()])
      await esperaAjena({ ...suelta, classTitle: null })
      sinLiga([candidata({ status: 'CANCELLED' })])
      await expect(ingestBookingRequested(conn, { ...suelta, classTitle: null }, NOW)).resolves.toMatchObject({ reason: 'CLASS_CANCELLED' })
    })

    it('la otra copia del aviso ganó ⇒ DUPLICATE, sin escribir', async () => {
      sinLiga([])
      prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({ id: 'b9', decision: 'ACCEPTED', reservationId: null } as any)
      await expect(ingestBookingRequested(conn, suelta, NOW)).resolves.toMatchObject({ decision: 'DUPLICATE' })
      expect(prismaMock.aggregatorBooking.create).not.toHaveBeenCalled()
      expect(logActionMock).not.toHaveBeenCalled()
    })
  })

  // nuevo — la sesión se borró entre leer la liga y tomar el candado
  it('la sesión ya no existe al tomar el candado ⇒ DENIED OTHER, sin Reservation', async () => {
    arrange()
    lockSpy.mockReset().mockRejectedValueOnce(new NotFoundError('Sesión de clase no encontrada'))
    await expect(ingestBookingRequested(conn, ev, NOW)).resolves.toMatchObject({ decision: 'DENIED', reason: 'OTHER' })
    expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.create.mock.calls[0][0].data).toMatchObject({ classSessionId: null, denyReason: 'OTHER' })
  })

  // regresión — un error que no es «no existe» no se convierte en rechazo
  it('error de base al tomar el candado ⇒ se propaga (el procesador reintenta)', async () => {
    arrange()
    lockSpy.mockReset().mockRejectedValueOnce(new Error('connection lost'))
    await expect(ingestBookingRequested(conn, ev, NOW)).rejects.toThrow('connection lost')
    expect(prismaMock.aggregatorBooking.create).not.toHaveBeenCalled()
  })
})

describe('enqueuePassOutbox', () => {
  const tx = prismaMock as any

  // nuevo
  it('sin trabajo igual pendiente ⇒ crea la fila con su llave de agrupación', async () => {
    tx.aggregatorOutbox.findFirst.mockResolvedValueOnce(null)
    await enqueuePassOutbox(tx, { venueId: 'v1', connectionId: 'c1', operation: 'SYNC_SESSION', classSessionId: 's1' })
    expect(tx.aggregatorOutbox.findFirst.mock.calls[0][0].where).toEqual({
      coalesceKey: 'SYNC_SESSION:c1:s1',
      status: { in: ['PENDING', 'FAILED'] },
    })
    expect(tx.aggregatorOutbox.create.mock.calls[0][0].data).toMatchObject({
      venueId: 'v1',
      connectionId: 'c1',
      operation: 'SYNC_SESSION',
      classSessionId: 's1',
      aggregatorBookingId: null,
      aggregatorVisitId: null,
      coalesceKey: 'SYNC_SESSION:c1:s1',
    })
  })

  // C7 (P2-8) — un reintento de Confirmar mientras el worker ya valida (IN_PROGRESS con lease vivo) no manda otra validación
  it('VALIDATE_VISIT con una igual en curso (lease vivo) ⇒ no crea otra ni la toca', async () => {
    tx.aggregatorOutbox.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'o1' })
    await expect(
      enqueuePassOutbox(tx, { venueId: 'v1', connectionId: 'c1', operation: 'VALIDATE_VISIT', aggregatorVisitId: 'vis1' }),
    ).resolves.toBe('IN_FLIGHT')
    expect(tx.aggregatorOutbox.findFirst.mock.calls[1][0].where).toEqual({
      coalesceKey: 'VALIDATE_VISIT:c1:vis1',
      status: 'IN_PROGRESS',
      leaseUntil: { gt: expect.any(Date) },
    })
    expect(tx.aggregatorOutbox.create).not.toHaveBeenCalled()
    expect(tx.aggregatorOutbox.update).not.toHaveBeenCalled()
  })
  // C7 — resincronizar una sesión conserva su semántica: el estado pudo cambiar después de que el worker lo leyó
  it('SYNC_SESSION no mira las filas en curso: crea otra', async () => {
    tx.aggregatorOutbox.findFirst.mockResolvedValueOnce(null)
    await expect(
      enqueuePassOutbox(tx, { venueId: 'v1', connectionId: 'c1', operation: 'SYNC_SESSION', classSessionId: 's1' }),
    ).resolves.toBe('CREATED')
    expect(tx.aggregatorOutbox.findFirst).toHaveBeenCalledTimes(1)
    expect(tx.aggregatorOutbox.create).toHaveBeenCalledTimes(1)
  })

  // nuevo
  it('ya hay uno igual esperando ⇒ no crea otro, lo adelanta', async () => {
    tx.aggregatorOutbox.findFirst.mockResolvedValueOnce({ id: 'o1' })
    await enqueuePassOutbox(tx, { venueId: 'v1', connectionId: 'c1', operation: 'RESPOND_BOOKING', aggregatorBookingId: 'b1' })
    expect(tx.aggregatorOutbox.create).not.toHaveBeenCalled()
    expect(tx.aggregatorOutbox.update).toHaveBeenCalledWith({ where: { id: 'o1' }, data: { scheduledAt: expect.any(Date) } })
  })
})
