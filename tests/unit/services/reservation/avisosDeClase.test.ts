/**
 * hz:6ecaa6e1:D2 — avisos a la clienta cuando el ESTUDIO mueve o cancela su clase.
 *
 *  - Mover: sólo a las reservas CONFIRMADAS que se movieron, por correo y WhatsApp, con la hora de antes y la nueva y su MISMA
 *    liga. Justo antes de cada envío se relee la reserva: si se canceló o la clase se volvió a mover (otra marca), ya no sale.
 *  - Le ofrece sólo lo que el negocio deja hacer en línea; la socia de un pase no recibe nada (su app le avisa).
 *  - Cancelar la clase o la reservación: correo Y WhatsApp (plantilla `reservation_cancelled`) a cada reserva que se canceló por eso,
 *    cada uno si hay el dato (hz:cc60a312:D2); si uno falla el otro sale igual.
 *  - Un aviso que falla no detiene a los demás ni lanza.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockReagendada = jest.fn()
const mockCancelada = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendReservationRescheduledEmail: (...a: unknown[]) => mockReagendada(...a),
    sendReservationCancelledEmail: (...a: unknown[]) => mockCancelada(...a),
  },
}))
const mockWhats = jest.fn()
const mockWhatsCancelada = jest.fn()
jest.mock('@/services/whatsapp.service', () => ({
  sendReservationRescheduleWhatsApp: (...a: unknown[]) => mockWhats(...a),
  sendReservationCancelledWhatsApp: (...a: unknown[]) => mockWhatsCancelada(...a),
}))
const mockAjustes = jest.fn()
jest.mock('@/services/dashboard/reservationSettings.service', () => ({ getReservationSettings: (...a: unknown[]) => mockAjustes(...a) }))

import { avisarClaseCancelada, avisarClaseMovida, reiniciarFilaDeCorreos } from '@/services/reservation/avisosDeClase'

const P = prismaMock
const VENUE = { name: 'Estudio Uno', slug: 'estudio-uno', timezone: 'America/Mexico_City' }
// 16:00Z = 10:00 y 18:00Z = 12:00 en Ciudad de México (domingo 14 de diciembre de 2036).
const ANTES = new Date('2036-12-14T16:00:00Z')
const AHORA = new Date('2036-12-14T18:00:00Z')
const MARCA = new Date('2036-12-13T15:00:00Z')
const DEJA_TODO = { cancellation: { allowCustomerCancel: true, allowCustomerReschedule: true } }

const reserva = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  status: 'CONFIRMED',
  startsAt: AHORA,
  confirmationCode: 'RES-AAA111',
  cancelSecret: 'secreto-1',
  guestName: 'Ana',
  guestEmail: 'ana@correo.mx',
  guestPhone: '+525511112222',
  customer: null,
  product: { name: 'Yoga' },
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  reiniciarFilaDeCorreos()
  P.venue.findUnique.mockResolvedValue(VENUE as any)
  mockReagendada.mockResolvedValue(true)
  mockCancelada.mockResolvedValue(true)
  mockWhats.mockResolvedValue(true)
  mockWhatsCancelada.mockResolvedValue(true)
  mockAjustes.mockResolvedValue(DEJA_TODO)
  P.reservation.findFirst.mockResolvedValue({ status: 'CONFIRMED', classTimeChangedAt: MARCA } as any)
  P.creditTransaction.findMany.mockResolvedValue([])
})

describe('avisarClaseMovida', () => {
  it('manda correo y WhatsApp a la confirmada, con la hora de antes, la nueva y su misma liga', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })

    expect(P.reservation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'v1', id: { in: ['r1'] } }), take: 1 }),
    )
    expect(mockReagendada).toHaveBeenCalledWith(
      'ana@correo.mx',
      expect.objectContaining({
        venueName: 'Estudio Uno',
        serviceName: 'Yoga',
        oldDateTime: expect.stringContaining('10:00'),
        newDateTime: expect.stringContaining('12:00'),
        confirmationCode: 'RES-AAA111',
        manageUrl: expect.stringContaining('/estudio-uno?manage=secreto-1'),
        customMessage: expect.stringContaining('cambió la hora'),
      }),
    )
    expect(mockWhats).toHaveBeenCalledWith('+525511112222', expect.objectContaining({ time: '12:00', venueName: 'Estudio Uno' }))
    expect(mockWhats.mock.calls[0][1].message).toContain('Antes: Yoga')
    expect(mockWhats.mock.calls[0][1].message).toContain('manage=secreto-1')
  })

  it('no avisa a la pendiente, a la cancelada ni a la que ya tiene otra hora (otro movimiento la dejó atrás)', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ id: 'r1', status: 'PENDING' }),
      reserva({ id: 'r2', status: 'CANCELLED' }),
      reserva({ id: 'r3', startsAt: new Date('2036-12-14T20:00:00Z') }),
    ] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2', 'r3'], antes: ANTES, nueva: AHORA, marca: MARCA })

    expect(mockReagendada).not.toHaveBeenCalled()
    expect(mockWhats).not.toHaveBeenCalled()
  })

  it('usa el correo y el teléfono del cliente si la reserva no trae los suyos', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ guestEmail: null, guestPhone: null, customer: { email: 'cli@correo.mx', phone: '+525533334444' } }),
    ] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })

    expect(mockReagendada).toHaveBeenCalledWith('cli@correo.mx', expect.anything())
    expect(mockWhats).toHaveBeenCalledWith('+525533334444', expect.anything())
  })

  // Codex r6 #3: si la clienta cambió su número en «Mi cuenta», el aviso va al de su ficha, como los demás avisos de cambio de hora.
  it('🔴 prefiere el correo y el teléfono de la ficha de la clienta sobre los que quedaron en la reserva', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ guestEmail: 'viejo@correo.mx', guestPhone: '+525500000000', customer: { email: 'cli@correo.mx', phone: '+525533334444' } }),
    ] as any)

    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })

    expect(mockReagendada).toHaveBeenCalledWith('cli@correo.mx', expect.anything())
    expect(mockWhats).toHaveBeenCalledWith('+525533334444', expect.anything())
  })

  it('un aviso que falla no detiene a los demás ni lanza', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ id: 'r1', guestEmail: 'falla@correo.mx' }),
      reserva({ id: 'r2', guestEmail: 'bien@correo.mx' }),
    ] as any)
    mockReagendada.mockRejectedValueOnce(new Error('Resend caído'))
    mockWhats.mockRejectedValue(new Error('Meta caído'))

    await expect(
      avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA }),
    ).resolves.toBeUndefined()

    expect(mockReagendada).toHaveBeenCalledTimes(2)
    expect(mockReagendada).toHaveBeenLastCalledWith('bien@correo.mx', expect.anything())
  })

  // Codex r1 #2: RECEPCIÓN la vuelve a mover mientras salen los avisos: el aviso de la edición anterior ya no sale.
  it('si otra edición la volvió a mover (otra marca), no sale', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)
    P.reservation.findFirst.mockResolvedValue({ status: 'CONFIRMED', classTimeChangedAt: new Date('2036-12-13T15:05:00Z') } as any)
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada).not.toHaveBeenCalled()
    expect(mockWhats).not.toHaveBeenCalled()
  })

  it('relee antes de CADA envío: la que se canceló entre un envío y otro ya no recibe el segundo', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)
    // La primera relectura (sea del correo o del WhatsApp) la ve confirmada; la segunda, ya cancelada.
    P.reservation.findFirst
      .mockResolvedValueOnce({ status: 'CONFIRMED', classTimeChangedAt: MARCA } as any)
      .mockResolvedValueOnce({ status: 'CANCELLED', classTimeChangedAt: MARCA } as any)
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada.mock.calls.length + mockWhats.mock.calls.length).toBe(1)
    expect(P.reservation.findFirst).toHaveBeenCalledTimes(2)
    expect(P.reservation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1', venueId: 'v1' } }))
  })

  // Codex r5 #3: con la clase ya empezada, el aviso invitaría a cancelar cuando la liga ya no deja: no sale.
  it('no manda el aviso si la hora nueva ya llegó', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ startsAt: new Date(Date.now() - 1000) })] as any)
    const yaEmpezo = new Date(Date.now() - 1000)
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: yaEmpezo, marca: MARCA })
    expect(mockReagendada).not.toHaveBeenCalled()
    expect(mockWhats).not.toHaveBeenCalled()
  })

  // Codex r5 #3: un WhatsApp lento no retrasa los correos (son dos filas aparte).
  it('un WhatsApp lento no retrasa el correo de las demás', async () => {
    P.reservation.findMany.mockResolvedValue(['r1', 'r2'].map(id => reserva({ id, guestEmail: `${id}@correo.mx` })) as any)
    let soltarWhats: () => void = () => {}
    mockWhats.mockImplementationOnce(() => new Promise<boolean>(r => (soltarWhats = () => r(true))))
    const fin = avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA })
    await new Promise(r => setTimeout(r, 600))
    expect(mockReagendada).toHaveBeenCalledTimes(2)
    soltarWhats()
    await fin
    expect(mockWhats).toHaveBeenCalledTimes(2)
  })

  // Codex r5 #5: los correos salen separados (Resend limita por segundo a toda la cuenta), también entre dos clases a la vez.
  // Con reloj simulado (hz:545006c0:D3): con el reloj real, un runner cargado atrasa unos ms el primer envío y la distancia
  // medida bajaba de 200 (GitHub, 9-dic: 193) aunque los turnos sí iban separados.
  it('deja al menos 200 ms entre un correo y el siguiente, también entre clases distintas', async () => {
    jest.useFakeTimers()
    try {
      P.reservation.findMany.mockResolvedValue(['r1', 'r2'].map(id => reserva({ id, guestEmail: `${id}@correo.mx` })) as any)
      const horas: number[] = []
      mockReagendada.mockImplementation(async () => {
        horas.push(Date.now())
        return true
      })
      const fin = Promise.all([
        avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA }),
        avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA }),
      ])
      await jest.advanceTimersByTimeAsync(1_000)
      await fin
      horas.sort((x, y) => x - y)
      expect(horas).toHaveLength(4)
      for (let i = 1; i < horas.length; i++) expect(horas[i] - horas[i - 1]).toBeGreaterThanOrEqual(200)
    } finally {
      jest.useRealTimers()
    }
  })

  // Codex r1 #3: a la socia de TotalPass o Wellhub le avisa su app (TotalPass reemplaza la reserva); nuestro aviso la contradiría.
  it('no avisa a la socia de un pase', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ aggregatorBooking: { id: 'ab1' } })] as any)
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada).not.toHaveBeenCalled()
    expect(mockWhats).not.toHaveBeenCalled()
  })

  // Codex r1 #7: no le ofrece lo que el negocio tiene apagado.
  it('si el negocio no deja cancelar ni cambiar en línea, le dice que se comunique con el estudio', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)
    mockAjustes.mockResolvedValue({ cancellation: { allowCustomerCancel: false, allowCustomerReschedule: false } })
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })
    const correo = mockReagendada.mock.calls[0][1].customMessage as string
    expect(correo).toContain('comunícate con Estudio Uno')
    expect(correo).not.toMatch(/cancela|cambia tu/)
    expect(mockWhats.mock.calls[0][1].message).toContain('comunícate con Estudio Uno')
  })

  it('si sólo deja cancelar, sólo le ofrece cancelar', async () => {
    P.reservation.findMany.mockResolvedValue([reserva()] as any)
    mockAjustes.mockResolvedValue({ cancellation: { allowCustomerCancel: true, allowCustomerReschedule: false } })
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada.mock.calls[0][1].customMessage).toContain('cancela tu reservación desde tu liga')
    expect(mockWhats.mock.calls[0][1].message).toContain('cancela aquí')
  })

  // Codex r2 #4: un fallo de la base al releer a UNA clienta no deja sin aviso a las demás.
  it('si releer a una falla, se salta esa y sigue con las demás', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ id: 'r1', guestEmail: 'a@correo.mx' }),
      reserva({ id: 'r2', guestEmail: 'b@correo.mx' }),
    ] as any)
    P.reservation.findFirst.mockImplementation((async (a: any) => {
      if (a.where.id === 'r1') throw new Error('conexión perdida')
      return { status: 'CONFIRMED', classTimeChangedAt: MARCA }
    }) as any)
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada).toHaveBeenCalledTimes(1)
    expect(mockReagendada).toHaveBeenCalledWith('b@correo.mx', expect.anything())
    expect(mockWhats).toHaveBeenCalledTimes(1)
  })

  // Codex r3 #4: un correo que se queda colgado no deja a las demás sin aviso hasta que empieza la clase.
  it('un envío que no contesta en 15 s no detiene el aviso de las demás', async () => {
    jest.useFakeTimers()
    try {
      P.reservation.findMany.mockResolvedValue([
        reserva({ id: 'r1', guestEmail: 'lenta@correo.mx' }),
        reserva({ id: 'r2', guestEmail: 'b@correo.mx' }),
      ] as any)
      mockReagendada.mockImplementation((email: string) => (email === 'lenta@correo.mx' ? new Promise(() => {}) : Promise.resolve(true)))
      const fin = avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2'], antes: ANTES, nueva: AHORA, marca: MARCA })
      await jest.advanceTimersByTimeAsync(15_000)
      await fin
      expect(mockReagendada).toHaveBeenCalledWith('b@correo.mx', expect.anything())
      expect(mockWhats).toHaveBeenCalledTimes(2)
    } finally {
      jest.useRealTimers()
    }
  })

  // Codex r4 #3: Resend limita los envíos por segundo de toda la cuenta: una clase llena no los manda todos juntos.
  it('manda los avisos uno por uno', async () => {
    P.reservation.findMany.mockResolvedValue(['r1', 'r2', 'r3'].map(id => reserva({ id, guestEmail: `${id}@correo.mx` })) as any)
    let enCurso = 0
    let maximo = 0
    mockReagendada.mockImplementation(async () => {
      maximo = Math.max(maximo, ++enCurso)
      await new Promise(r => setTimeout(r, 5))
      enCurso--
      return true
    })
    await avisarClaseMovida({ venueId: 'v1', reservationIds: ['r1', 'r2', 'r3'], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(mockReagendada).toHaveBeenCalledTimes(3)
    expect(maximo).toBe(1)
  })

  it('sin reservas no lee nada', async () => {
    await avisarClaseMovida({ venueId: 'v1', reservationIds: [], antes: ANTES, nueva: AHORA, marca: MARCA })
    expect(P.reservation.findMany).not.toHaveBeenCalled()
  })
})

describe('avisarClaseCancelada', () => {
  it('manda el correo de «canceló tu reservación» con el motivo, a cada reserva cancelada por la clase', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ status: 'CANCELLED', startsAt: ANTES }),
      reserva({ id: 'r2', status: 'CANCELLED', guestEmail: null, customer: null }),
    ] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1', 'r2'] })

    expect(mockCancelada).toHaveBeenCalledTimes(1)
    expect(mockCancelada).toHaveBeenCalledWith(
      'ana@correo.mx',
      expect.objectContaining({
        venueName: 'Estudio Uno',
        venueSlug: 'estudio-uno',
        confirmationCode: 'RES-AAA111',
        time: '10:00',
        cancelledBy: 'STAFF',
        reason: expect.stringContaining('canceló la clase'),
        // Codex r2 #6: «Reservar nuevo horario» lleva a la página del estudio (con sus clases), no a «Citas».
        bookAgainUrl: expect.stringMatching(/\/estudio-uno$/),
      }),
    )
  })

  // Codex r4 #5: el correo dice que se devolvió la clase sólo si de verdad se devolvió (un paquete ya reembolsado no la recupera).
  it('dice «Ya regresamos la clase a tu paquete» sólo a quien se le devolvió', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ status: 'CANCELLED' }),
      reserva({ id: 'r2', status: 'CANCELLED', guestEmail: 'b@correo.mx' }),
    ] as any)
    P.creditTransaction.findMany.mockResolvedValue([{ reservationId: 'r1' }] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1', 'r2'] })

    const motivo = (email: string) => mockCancelada.mock.calls.find(([e]) => e === email)?.[1].reason
    expect(motivo('ana@correo.mx')).toBe('Estudio Uno canceló la clase. Ya regresamos la clase a tu paquete.')
    expect(motivo('b@correo.mx')).toBe('Estudio Uno canceló la clase.')
    // Codex r5 #4: cuenta sólo la devolución a un paquete que se puede usar (sin vencer y no reembolsado).
    expect(P.creditTransaction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'REFUND',
          quantity: { gt: 0 },
          creditPackPurchase: { status: { not: 'REFUNDED' }, OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] },
        }),
      }),
    )
  })

  it('no avisa a la socia de un pase', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED', aggregatorBooking: { id: 'ab1' } })] as any)
    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })
    expect(mockCancelada).not.toHaveBeenCalled()
  })

  it('no manda nada a una reserva que ya no está cancelada', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CONFIRMED' })] as any)
    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })
    expect(mockCancelada).not.toHaveBeenCalled()
  })

  // hz:cc60a312:D2: la clienta SIN correo también se entera, por WhatsApp (plantilla reservation_cancelled).
  it('manda el WhatsApp de cancelación a quien no tiene correo, con su nombre, negocio, día, hora y el slug para «Reservar otro horario»', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED', startsAt: ANTES, guestEmail: null })] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })

    expect(mockCancelada).not.toHaveBeenCalled()
    expect(mockWhatsCancelada).toHaveBeenCalledTimes(1)
    expect(mockWhatsCancelada).toHaveBeenCalledWith('+525511112222', {
      customerName: 'Ana',
      venueName: 'Estudio Uno',
      venueSlug: 'estudio-uno',
      date: 'Domingo 14 de diciembre',
      time: '10:00',
    })
  })

  it('manda correo y WhatsApp a quien tiene los dos, y el teléfono de su ficha manda sobre el de la reserva', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED', customer: { email: null, phone: '+525599990000' } })] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })

    expect(mockCancelada).toHaveBeenCalledTimes(1)
    expect(mockWhatsCancelada).toHaveBeenCalledWith('+525599990000', expect.objectContaining({ customerName: 'Ana' }))
  })

  it('no manda nada a quien no tiene ni correo ni teléfono, y no avisa por WhatsApp a la socia de un pase', async () => {
    P.reservation.findMany.mockResolvedValue([
      reserva({ status: 'CANCELLED', guestEmail: null, guestPhone: null }),
      reserva({ id: 'r2', status: 'CANCELLED', aggregatorBooking: { id: 'ab1' } }),
    ] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1', 'r2'] })

    expect(mockCancelada).not.toHaveBeenCalled()
    expect(mockWhatsCancelada).not.toHaveBeenCalled()
  })

  it('si Meta rechaza el WhatsApp (plantilla aún sin aprobar), el correo sale igual y nada lanza', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED' })] as any)
    mockWhatsCancelada.mockRejectedValue(new Error('132001 plantilla no existe'))

    await expect(avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })).resolves.toBeUndefined()

    expect(mockCancelada).toHaveBeenCalledTimes(1)
  })

  it('si el correo falla, el WhatsApp sale igual', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED' })] as any)
    mockCancelada.mockRejectedValue(new Error('resend caído'))

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'] })

    expect(mockWhatsCancelada).toHaveBeenCalledTimes(1)
  })

  it('una reserva suelta cancelada por el negocio dice «canceló tu reservación», no «la clase»', async () => {
    P.reservation.findMany.mockResolvedValue([reserva({ status: 'CANCELLED' })] as any)

    await avisarClaseCancelada({ venueId: 'v1', reservationIds: ['r1'], tipo: 'RESERVACION' })

    expect(mockCancelada).toHaveBeenCalledWith(
      'ana@correo.mx',
      expect.objectContaining({ reason: 'Estudio Uno canceló tu reservación.', cancelledBy: 'STAFF' }),
    )
  })
})
