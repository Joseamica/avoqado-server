/**
 * hz:dfe25992:D34 — el negocio se entera de una reserva de MESA hecha, movida o cancelada en línea. Aquí: cuándo avisa, a quién, qué dice y
 * cuándo va también por correo. La entrega (una vez por persona, correo y campana) es la de `noShowNotices`, con sus propias pruebas.
 */
import { NotificationType, StaffRole, VenueType } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'

const mockDestinatarios = jest.fn()
const mockEntregar = jest.fn()
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  nombreCorto: (c: any, g: string | null) => (c ? c.firstName : (g ?? 'Invitado')),
  destinatarios: (...a: unknown[]) => mockDestinatarios(...a),
  entregar: (...a: unknown[]) => mockEntregar(...a),
}))

import { avisarMesaEnLinea, type MovimientoDeMesa } from '@/services/reservation/avisoDeMesaEnLinea'

const P = prismaMock
// Sábado 26 de diciembre, 10:00 en Ciudad de México.
const AHORA = new Date('2026-12-26T16:00:00Z')
const HOY_20 = new Date('2026-12-27T02:00:00Z')
const EN_3_DIAS = new Date('2026-12-30T02:00:00Z')

const reserva = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  venueId: 'v1',
  status: 'CONFIRMED',
  startsAt: HOY_20,
  partySize: 4,
  classSessionId: null,
  productId: null,
  productIds: [],
  depositStatus: null,
  depositRequestedAt: null,
  guestName: 'Ana',
  customer: null,
  venue: { name: 'Fonda', slug: 'fonda', timezone: 'America/Mexico_City', type: VenueType.RESTAURANT },
  ...over,
})
const avisar = async (fila: unknown, mov: MovimientoDeMesa = { tipo: 'NUEVA' }) => {
  P.reservation.findUnique.mockResolvedValue(fila as never)
  await avisarMesaEnLinea('r1', mov)
  return mockEntregar.mock.calls[0] as [any, any[], boolean] | undefined
}

beforeEach(() => {
  jest.useFakeTimers({ now: AHORA })
  P.reservation.findUnique.mockReset()
  P.product.findFirst.mockReset().mockResolvedValue(null)
  mockEntregar.mockReset().mockResolvedValue(true)
  mockDestinatarios.mockReset().mockResolvedValue([{ staffId: 's1', email: 'gerente@correo.mx' }])
})
afterEach(() => jest.useRealTimers())

describe('avisarMesaEnLinea · qué dice', () => {
  it('nueva: cuántas personas y el día con su fecha, en la hora del negocio', async () => {
    const [aviso, para, enProceso] = (await avisar(reserva()))!
    expect(aviso).toMatchObject({
      venueId: 'v1',
      type: NotificationType.RESERVATION_ONLINE_TABLE,
      entityId: 'r1:NUEVA',
      title: 'Nueva reserva de mesa: 4 personas, sábado 26 de diciembre a las 20:00',
      message: 'Ana reservó en línea.',
      actionUrl: 'reservations/r1',
      priority: 'HIGH',
    })
    expect(para).toEqual([{ staffId: 's1', email: 'gerente@correo.mx' }])
    expect(enProceso).toBe(true)
  })

  it('una persona, en singular; por confirmar, lo dice', async () => {
    const [aviso] = (await avisar(reserva({ status: 'PENDING', partySize: 1 })))!
    expect(aviso.title).toBe('Reserva de mesa por confirmar: 1 persona, sábado 26 de diciembre a las 20:00')
    expect(aviso.message).toContain('Ábrela para confirmarla')
  })

  it('cambio: la hora nueva y la de antes, y cada movimiento con su llave', async () => {
    const [aviso] = (await avisar(reserva(), { tipo: 'CAMBIO', antes: EN_3_DIAS, nueva: HOY_20, llave: 'apartado1' }))!
    expect(aviso.title).toBe('Cambió la hora de una reserva de mesa: 4 personas, sábado 26 de diciembre a las 20:00')
    expect(aviso.message).toBe('Ana la cambió en línea. Antes era el martes 29 de diciembre a las 20:00.')
    expect(aviso.entityId).toBe('r1:CAMBIO:apartado1')
  })

  it('cancelada', async () => {
    const [aviso] = (await avisar(reserva({ status: 'CANCELLED' }), { tipo: 'CANCELADA' }))!
    expect(aviso.title).toBe('Cancelaron una reserva de mesa: 4 personas, sábado 26 de diciembre a las 20:00')
  })
})

describe('avisarMesaEnLinea · a quién y por dónde', () => {
  it('gerencia, RECEPCIÓN y caja que puedan ver y cambiar reservas', async () => {
    await avisar(reserva())
    expect(mockDestinatarios).toHaveBeenCalledWith('v1', NotificationType.RESERVATION_ONLINE_TABLE, {
      ademas: [StaffRole.HOST, StaffRole.CASHIER],
      permisos: ['reservations:read', 'reservations:update'],
    })
  })

  it('a más de 24 h, sólo la campana', async () => {
    const [aviso, para] = (await avisar(reserva({ startsAt: EN_3_DIAS })))!
    expect(aviso.priority).toBe('NORMAL')
    expect(para).toEqual([{ staffId: 's1', email: null }])
  })

  it('movida de hoy a otro día: también por correo, porque hoy se liberó esa mesa', async () => {
    const [, para] = (await avisar(reserva({ startsAt: EN_3_DIAS }), { tipo: 'CAMBIO', antes: HOY_20, nueva: EN_3_DIAS, llave: 'a' }))!
    expect(para[0].email).toBe('gerente@correo.mx')
  })
})

describe('avisarMesaEnLinea · el correo que se atrasó', () => {
  const CAMBIO: MovimientoDeMesa = { tipo: 'CAMBIO', antes: EN_3_DIAS, nueva: HOY_20, llave: 'a' }
  const SE_LIBERO_HOY: MovimientoDeMesa = { tipo: 'CAMBIO', antes: HOY_20, nueva: EN_3_DIAS, llave: 'a' }
  it.each<[string, MovimientoDeMesa, Record<string, unknown>, boolean]>([
    ['sigue igual', { tipo: 'NUEVA' }, {}, true],
    ['se liberó la mesa de hoy y luego la cancelaron: hoy sigue libre', SE_LIBERO_HOY, { status: 'CANCELLED' }, true],
    ['se liberó la mesa de hoy y la clienta la recuperó', SE_LIBERO_HOY, { startsAt: HOY_20 }, false],
    ['ya la cancelaron', { tipo: 'NUEVA' }, { status: 'CANCELLED' }, false],
    ['ya la movieron', { tipo: 'NUEVA' }, { startsAt: EN_3_DIAS }, false],
    ['ya la movieron otra vez', CAMBIO, { startsAt: EN_3_DIAS }, false],
    ['la cancelación se manda siempre', { tipo: 'CANCELADA' }, { status: 'CANCELLED' }, true],
  ])('%s', async (_caso, mov, luego, sale) => {
    const [aviso] = (await avisar(reserva(mov.tipo === 'CANCELADA' ? { status: 'CANCELLED' } : {}), mov))!
    P.reservation.findUnique.mockResolvedValue(reserva(luego) as never)
    expect(await aviso.correoSi()).toBe(sale)
  })

  it('por confirmar, y RECEPCIÓN ya la confirmó: no le pide a nadie confirmarla', async () => {
    const [aviso] = (await avisar(reserva({ status: 'PENDING' })))!
    expect(await aviso.correoSi()).toBe(true)
    P.reservation.findUnique.mockResolvedValue(reserva() as never)
    expect(await aviso.correoSi()).toBe(false)
  })
})

describe('avisarMesaEnLinea · cuándo no avisa', () => {
  it.each([
    ['es de una clase', reserva({ classSessionId: 'c1' })],
    ['no es un giro de mesas', reserva({ venue: { name: 'E', slug: 'e', timezone: null, type: VenueType.SALON } })],
    ['falta pagar su depósito', reserva({ status: 'PENDING', depositStatus: 'PENDING' })],
    ['la agendó el personal y le pidió anticipo', reserva({ depositStatus: 'PAID', depositRequestedAt: AHORA })],
    ['ya la cancelaron', reserva({ status: 'CANCELLED' })],
    ['ya no existe', null],
  ])('nueva: %s', async (_caso, fila) => {
    expect(await avisar(fila)).toBeUndefined()
  })

  it('una cita del salón (servicio que el negocio ofrece)', async () => {
    P.product.findFirst.mockResolvedValue({ id: 'p1' } as never)
    expect(await avisar(reserva({ productId: 'p1' }))).toBeUndefined()
    // Aunque ya la hayan quitado del catálogo: sigue siendo una cita (Codex r1 #5).
    expect(P.product.findFirst.mock.calls[0][0].where).not.toHaveProperty('active')
  })

  it.each(['PENDING', 'EXPIRED'])('cancelada sin haber pagado su depósito (%s): el negocio nunca supo de ella', async depositStatus => {
    expect(await avisar(reserva({ status: 'CANCELLED', depositStatus }), { tipo: 'CANCELADA' })).toBeUndefined()
  })

  it('cancelada con el depósito ya pagado sí avisa', async () => {
    expect(await avisar(reserva({ status: 'CANCELLED', depositStatus: 'REFUNDED' }), { tipo: 'CANCELADA' })).toBeDefined()
  })

  it('un cambio a la misma hora no es un cambio', async () => {
    expect(await avisar(reserva(), { tipo: 'CAMBIO', antes: HOY_20, nueva: HOY_20, llave: 'a' })).toBeUndefined()
  })
})

it('nunca lanza: una falla sólo queda en el log', async () => {
  const error = jest.spyOn(logger, 'error').mockImplementation(() => logger)
  P.reservation.findUnique.mockRejectedValue(new Error('sin base'))
  await expect(avisarMesaEnLinea('r1', { tipo: 'NUEVA' })).resolves.toBeUndefined()
  expect(error).toHaveBeenCalled()
})
