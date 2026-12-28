import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'
import { huellaDelCambio } from '../../../src/services/reservation/classBooking.service'

// hz:ea4f509b:D2: change_reservation_class = el «Cambiar a otra clase» del panel, en dos pasos (vista previa y confirmación).
const mockChange = jest.fn()
const mockCancel = jest.fn()
const mockCambiada = jest.fn()
const mockFindFirst = jest.fn()
const mockClassFindFirst = jest.fn()
const mockAudit = jest.fn()
const mockProvenance = jest.fn()

jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  exigirQueCambieDeClase: jest.fn(),
  rescheduleClassReservation: (...a: unknown[]) => mockChange(...a),
  cancelReservation: (...a: unknown[]) => mockCancel(...a),
  clasesAlCancelar: async () => [],
  reservaCambiada: (...a: unknown[]) => mockCambiada(...a),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
    classSession: { findFirst: (...a: unknown[]) => mockClassFindFirst(...a) },
  },
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({
  auditMcpWrite: (...a: unknown[]) => mockAudit(...a),
  mcpProvenance: (...a: unknown[]) => mockProvenance(...a),
}))
jest.mock('@/mcp/confirmation', () => ({
  CONFIRMATION_TTL: 600,
  issueConfirmation: (_s: unknown, tool: string, args: unknown) => `${tool}:${JSON.stringify(args)}`,
  validConfirmation: (token: unknown, _s: unknown, tool: string, args: unknown) => token === `${tool}:${JSON.stringify(args)}`,
}))

const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const llamar = async (args: Record<string, unknown>) =>
  JSON.parse((await handlers.get('change_reservation_class')!({ venueId: 'v1', confirmationCode: 'RES-1', ...args }, {})).content[0].text)

beforeAll(() => {
  const srv = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) }
  registerReservationTools(srv as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockProvenance.mockResolvedValue({ source: 'customer-mcp', mcpClientId: 'app-1' })
  // Ninguna reserva trae todavía la llave de un sí (B#10): ése sólo lo encuentra la prueba del sí ya guardado.
  mockFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
    where?.changeRequestKey
      ? null
      : { id: 'r1', venueId: 'v1', classSessionId: 'old', startsAt: new Date('2026-12-10T15:00:00Z'), spotIds: ['0-0'] },
  )
  mockClassFindFirst.mockResolvedValue({ startsAt: new Date('2026-12-10T19:00:00Z'), product: { name: 'Reformer' } })
  mockChange.mockResolvedValue({
    id: 'r2',
    confirmationCode: 'RES-2',
    classSessionId: 'new',
    startsAt: new Date('2026-12-10T19:00:00Z'),
    endsAt: new Date('2026-12-10T20:00:00Z'),
    status: 'CONFIRMED',
    partySize: 1,
    spotIds: ['1-1'],
  })
})

describe('change_reservation_class', () => {
  it('sin confirmationToken no escribe nada y devuelve la vista previa con su token', async () => {
    const r = await llamar({ classSessionId: 'new', spotIds: ['1-1'] })
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true, preview: { className: 'Reformer', spotIds: ['1-1'] } })
    expect(r.confirmationToken).toBeTruthy()
    expect(mockChange).not.toHaveBeenCalled()
  })

  it('con el token de la vista previa cambia la reserva a nombre de quien conectó; la bitácora del servicio lleva que vino del MCP', async () => {
    const vista = await llamar({ classSessionId: 'new', spotIds: ['1-1'] })
    const r = await llamar({ classSessionId: 'new', spotIds: ['1-1'], confirmationToken: vista.confirmationToken })
    expect(mockChange).toHaveBeenCalledWith({
      venueId: 'v1',
      reservationId: 'r1',
      newClassSessionId: 'new',
      newSpotIds: ['1-1'],
      rescheduledBy: 's1',
      audiencia: 'PERSONAL',
      procedencia: { source: 'customer-mcp', mcpClientId: 'app-1' },
      // Codex r4 #5: la hora que vio el operador; si la clase se mueve antes del candado, el servicio no cambia nada.
      startsAtEsperado: new Date('2026-12-10T19:00:00Z'),
      // hz:ea4f509b:D2 (dirección B): la llave del cambio sale de la confirmación (repetir el sí manda la misma).
      llaveDelCambio: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(r).toMatchObject({
      ok: true,
      previousConfirmationCode: 'RES-1',
      reservation: { confirmationCode: 'RES-2', classSessionId: 'new' },
    })
    // Codex r3 #8: una sola entrada (la del servicio); repetir el sí no escribe otra.
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('🔴 la llave del cambio sale de la confirmación: repetir el sí manda la MISMA', async () => {
    const vista = await llamar({ classSessionId: 'new', spotIds: ['1-1'] })
    await llamar({ classSessionId: 'new', spotIds: ['1-1'], confirmationToken: vista.confirmationToken })
    await llamar({ classSessionId: 'new', spotIds: ['1-1'], confirmationToken: vista.confirmationToken })
    const esperada = require('crypto').createHash('sha256').update(vista.confirmationToken).digest('hex')
    expect(mockChange.mock.calls.map(c => (c[0] as { llaveDelCambio: string }).llaveDelCambio)).toEqual([esperada, esperada])
  })

  // Codex r3 #7: si alguien mueve la clase entre la vista previa y el sí, el sí ya no vale.
  it('un token de la misma clase a OTRA hora no sirve', async () => {
    const vista = await llamar({ classSessionId: 'new' })
    mockClassFindFirst.mockResolvedValue({ startsAt: new Date('2026-12-10T21:00:00Z'), product: { name: 'Reformer' } })
    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'CLASS_CHANGE_CONFIRMATION_INVALID' })
    expect(mockChange).not.toHaveBeenCalled()
  })

  // Codex r8 B#10: el sí ya se guardó y se perdió la respuesta; después gerencia movió la clase. Repetir el MISMO sí debe llegar al
  // servicio con la hora que se vio (la de la huella guardada) y contestar «listo», no «la confirmación venció».
  const yaGuardadoCon = (llave: string, huella: string) =>
    mockFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where?.changeRequestKey === llave
        ? { id: 'r2', changeRequestFingerprint: huella }
        : { id: 'r1', venueId: 'v1', classSessionId: 'old', startsAt: new Date(), spotIds: [], changedToReservationId: 'r2' },
    )

  it('🔴 repetir el sí ya guardado aunque la clase cambió de hora después → llega al servicio con la hora que se vio', async () => {
    const vista = await llamar({ classSessionId: 'new' })
    const llave = require('crypto').createHash('sha256').update(vista.confirmationToken).digest('hex')
    const vio = new Date('2026-12-10T19:00:00Z')
    mockClassFindFirst.mockResolvedValue({ startsAt: new Date('2026-12-10T21:00:00Z'), product: { name: 'Reformer' } })
    yaGuardadoCon(llave, huellaDelCambio({ reservationId: 'r1', classSessionId: 'new', startsAt: vio, spotIds: [] }))

    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })

    expect(mockChange).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'r1', newClassSessionId: 'new', llaveDelCambio: llave, startsAtEsperado: vio }),
    )
    expect(r).toMatchObject({ ok: true, reservation: { confirmationCode: 'RES-2' } })
  })

  // Codex r9 #6: el asistente reenvía el sí ya guardado (lugar 1) pidiendo el lugar 2. Antes contestaba ok con el lugar 1.
  it.each([
    ['otro lugar', { classSessionId: 'new', spotIds: ['0-1'] }],
    ['otra clase', { classSessionId: 'otra', spotIds: ['0-0'] }],
  ])('🔴 repetir el sí ya guardado con %s → CHANGE_KEY_REUSED, sin llamar al servicio', async (_caso, pedido) => {
    const vista = await llamar({ classSessionId: 'new', spotIds: ['0-0'] })
    const llave = require('crypto').createHash('sha256').update(vista.confirmationToken).digest('hex')
    yaGuardadoCon(
      llave,
      huellaDelCambio({ reservationId: 'r1', classSessionId: 'new', startsAt: new Date('2026-12-10T19:00:00Z'), spotIds: ['0-0'] }),
    )

    const r = await llamar({ ...pedido, confirmationToken: vista.confirmationToken })

    expect(r).toMatchObject({ ok: false, code: 'CHANGE_KEY_REUSED' })
    expect(mockChange).not.toHaveBeenCalled()
  })

  it('un token de OTRA clase no sirve', async () => {
    const vista = await llamar({ classSessionId: 'new' })
    const r = await llamar({ classSessionId: 'otra', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'CLASS_CHANGE_CONFIRMATION_INVALID' })
    expect(mockChange).not.toHaveBeenCalled()
  })

  it('una cita no se cambia aquí', async () => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: null, startsAt: new Date(), spotIds: [] })
    const r = await llamar({ classSessionId: 'new' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/reschedule_reservation/)
  })

  it('el error del servicio llega con su código (sin cupo, nada cambió)', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    mockChange.mockRejectedValue(
      new ConflictError('No hay cupo en la nueva clase. Disponibles: 0, necesitas: 1', 'CLASS_FULL', { available: 0 }),
    )
    const vista = await llamar({ classSessionId: 'new' })
    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'CLASS_FULL', details: { available: 0 } })
  })

  // Codex r17: un error inesperado al guardar (p. ej. Prisma vence el plazo en el COMMIT) no dice si quedó. El texto de Prisma («A
  // commit cannot be executed…») afirma que no se guardó; el MCP dice que no se sabe y que se revise antes de repetir.
  it('🔴 un error inesperado al guardar dice que no se sabe si quedó, nunca el texto interno', async () => {
    mockChange.mockRejectedValue(Object.assign(new Error('A commit cannot be executed on an expired transaction.'), { code: 'P2028' }))
    const vista = await llamar({ classSessionId: 'new' })
    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'OUTCOME_UNKNOWN' })
    expect(r.error).toBe('No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa la reserva antes de repetirlo.')
  })

  // Codex r18: si falla una lectura ANTES de guardar, no se intentó nada: no se dice que hay duda.
  it('un error inesperado antes de guardar no dice que hay duda', async () => {
    const vista = await llamar({ classSessionId: 'new' })
    mockFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      if (where?.changeRequestKey) throw new Error('Connection reset')
      return { id: 'r1', venueId: 'v1', classSessionId: 'old', startsAt: new Date('2026-12-10T15:00:00Z'), spotIds: ['0-0'] }
    })
    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })
    expect(mockChange).not.toHaveBeenCalled()
    expect(r).toMatchObject({ ok: false, error: 'Connection reset' })
    expect(r.code).toBeUndefined()
  })
})

// hz:ea4f509b:D2 (Codex r4 #1): el operador pide cancelar con el código de la reserva de ANTES de un cambio de clase.
describe('cancel_reservation de una reserva que se cambió de clase', () => {
  const COMPLETA = {
    startsAt: new Date('2099-01-01T18:00:00Z'),
    partySize: 1,
    guestName: 'Ana',
    venue: { timezone: 'America/Mexico_City' },
  }
  const cancelar = async (args: Record<string, unknown>) =>
    JSON.parse((await handlers.get('cancel_reservation')!({ venueId: 'v1', confirmationCode: 'RES-1', ...args }, {})).content[0].text)

  it('→ RESERVATION_CHANGED con la de hoy, ni vista previa ni cancelación', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CANCELLED', changedToReservationId: 'r2' })
    mockCambiada.mockResolvedValue(
      new ConflictError(
        'La reserva cambió: ahora es Reformer jue 10 de dic, 13:00 (RES-2). Revisa y vuelve a intentarlo.',
        'RESERVATION_CHANGED',
        {
          reservationId: 'r2',
          confirmationCode: 'RES-2',
        },
      ),
    )

    for (const confirm of [undefined, true]) {
      const r = await cancelar({ confirm })
      expect(r).toMatchObject({ ok: false, code: 'RESERVATION_CHANGED', details: { confirmationCode: 'RES-2' } })
    }
    expect(mockCambiada).toHaveBeenCalledWith('v1', 'r1')
    expect(mockCancel).not.toHaveBeenCalled()
  })

  // Codex r5 #4 (founder 7-dic, «como D1»): repetir la cancelación tras perder la respuesta es «listo», no un error.
  it('🔴 ya estaba cancelada (sin cambio) → ok con «ya estaba cancelada», sin cancelar otra vez', async () => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CANCELLED', changedToReservationId: null })
    for (const confirm of [undefined, true]) {
      const r = await cancelar({ confirm })
      expect(r).toMatchObject({ ok: true, alreadyCancelled: true })
      expect(r.message).toContain('ya estaba cancelada')
    }
    expect(mockCancel).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  // hz:ea4f509b:D2 (dirección A): repetir no devuelve otra vez, y dice en qué va la devolución del depósito.
  it.each([
    [{ depositStatus: 'PAID', refundStatus: 'PENDING' }, 'sigue en proceso'],
    [{ depositStatus: 'PAID', refundStatus: 'FAILED' }, 'falló'],
    [{ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }, 'ya se devolvió'],
    // hz:0e9fdf20:D5: lo reclamó a su banco, y su banco se lo regresó. El negocio no le devolvió nada.
    [{ depositStatus: 'DISPUTED', refundStatus: null }, 'El cliente reclamó este pago a su banco.'],
    [{ depositStatus: 'REFUNDED', refundStatus: null }, 'El banco le regresó su depósito al cliente.'],
  ])('ya cancelada con depósito %o → «%s», sin cancelar otra vez', async (deposito, texto) => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CANCELLED', changedToReservationId: null, ...deposito })
    const r = await cancelar({ confirm: true })
    expect(r).toMatchObject({ ok: true, alreadyCancelled: true, ...deposito })
    expect(r.message).toContain(texto)
    expect(r.message).not.toContain('no se devolvió nada')
    if (!deposito.refundStatus) expect(r.message).not.toContain('ya se devolvió')
    expect(Object.keys(r)).toEqual(['ok', 'alreadyCancelled', 'confirmationCode', 'depositStatus', 'refundStatus', 'message'])
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('la cancela con su pago reclamado: lo dice, sin prometer una devolución', async () => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CONFIRMED', changedToReservationId: null, ...COMPLETA })
    mockCancel.mockResolvedValue({ id: 'r1', status: 'CANCELLED', depositStatus: 'DISPUTED', refundStatus: null, yaEstabaCancelada: false })
    expect(await cancelar({ confirm: true })).toMatchObject({
      ok: true,
      message:
        'La reserva RES-1 de Ana quedó cancelada. El cliente reclamó este pago a su banco. No se le avisó: no dejó correo ni teléfono.',
    })
  })

  it('🔴 la cancela otro mientras tanto (el servicio dice que ya estaba) → ok con «ya estaba cancelada», sin registrar otra', async () => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CONFIRMED', changedToReservationId: null, ...COMPLETA })
    mockCancel.mockResolvedValue({ id: 'r1', confirmationCode: 'RES-1', status: 'CANCELLED', creditsRefunded: 0, yaEstabaCancelada: true })
    const r = await cancelar({ confirm: true })
    expect(r).toMatchObject({ ok: true, alreadyCancelled: true })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('el error del servicio llega con su código', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CONFIRMED', changedToReservationId: null, ...COMPLETA })
    mockCancel.mockRejectedValue(new ConflictError('La reserva cambió: ahora está cancelada.', 'RESERVATION_CHANGED'))
    expect(await cancelar({ confirm: true })).toMatchObject({ ok: false, code: 'RESERVATION_CHANGED' })
  })
})
