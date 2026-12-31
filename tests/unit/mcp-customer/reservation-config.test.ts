/**
 * reservation_settings (read) + configure_reservations (write) MCP tools (2026-06-18):
 * expose the whole reservation-engine config so an operator can tell their AI "configura
 * mis reservaciones así" — Claude reads the current settings, asks, then writes only the
 * changed fields. PRO feature (RESERVATIONS), same gate as every other reservation tool;
 * write also needs reservations:configure + is confirm-gated + audited.
 *
 * Tests: the PRO gate fires, the read returns the config, the write only forwards the
 * fields the operator set (undefined omitted, null kept), confirm-gating, and the audit.
 */
import { z } from 'zod'
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'

const mockGet = jest.fn()
const mockUpdate = jest.fn()
const mockAudit = jest.fn()
const mockPlanGate = jest.fn()

jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  // La regla «¿prende un cobro?» es la REAL: la comparten el panel y la MCP (D18).
  prendeCobroEnLinea: jest.requireActual('@/services/dashboard/reservationSettings.service').prendeCobroEnLinea,
  // Y «¿queda un depósito que no cobra nada?» también (hz:0ce0cab8:D14).
  dejaDepositoSinMonto: jest.requireActual('@/services/dashboard/reservationSettings.service').dejaDepositoSinMonto,
  MENSAJE_DEPOSITO_SIN_MONTO: jest.requireActual('@/services/dashboard/reservationSettings.service').MENSAJE_DEPOSITO_SIN_MONTO,
  exigirCuentaParaAprobar: jest.requireActual('@/services/dashboard/reservationSettings.service').exigirCuentaParaAprobar,
  getReservationSettings: (...a: unknown[]) => mockGet(...(a as [])),
  updateReservationSettings: (...a: unknown[]) => mockUpdate(...(a as [])),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  exigirQueCambieDeClase: jest.fn(),
  createReservation: jest.fn(),
  rescheduleAppointmentReservation: jest.fn(),
  cancelReservation: jest.fn(),
  confirmReservation: jest.fn(),
  checkInReservation: jest.fn(),
  completeReservation: jest.fn(),
  markNoShow: jest.fn(),
  updateReservation: jest.fn(),
}))
const mockCalendario = jest.fn()
jest.mock('@/services/reservation/calendarioEnLaCaja', () => ({ calendarioEnLaCaja: (...a: unknown[]) => mockCalendario(...(a as [])) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
const mockCanCharge = jest.fn()
jest.mock('@/services/payments/ecommerceCapability', () => ({
  canVenueChargeOnline: (...a: unknown[]) => mockCanCharge(...(a as [])),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v && v !== 'v1') throw new Error('out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (perm: string) => {
      if (perm === 'reservations:configure' && !global.__canUpdate) throw new Error('Forbidden: missing reservations:configure')
    },
  }),
}))
const mockSettingsFindUnique = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: jest.fn(), findMany: jest.fn() },
    reservationSettings: { findUnique: (...a: unknown[]) => mockSettingsFindUnique(...(a as [])) },
  },
}))

declare global {
  // eslint-disable-next-line no-var
  var __canUpdate: boolean
}

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
/** Lo que cada herramienta acepta, como lo recibe el asistente. */
const entradas = new Map<string, z.ZodTypeAny>()
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
const fakeConfig = {
  operatingHours: {},
  scheduling: { slotIntervalMin: 30, capacityMode: 'per_staff' },
  deposits: { mode: 'none' },
  waitlist: { enabled: true },
  publicBooking: { showStaffPicker: true },
}

beforeAll(() => {
  registerReservationTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        entradas.set(a[0] as string, z.object(a[2] as z.ZodRawShape))
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  global.__canUpdate = true
  mockPlanGate.mockResolvedValue(null) // entitled (PRO) by default
  mockGet.mockResolvedValue(fakeConfig)
  mockUpdate.mockResolvedValue({ id: 'rs1' })
  mockSettingsFindUnique.mockResolvedValue({ slotIntervalMin: 30, waitlistEnabled: false, pacingMaxPerSlot: 4 }) // current row for the preview
  mockCanCharge.mockResolvedValue(true) // venue can charge online by default
})

describe('reservation_settings (read)', () => {
  it('returns the full config when entitled', async () => {
    const out = parse(await call('reservation_settings', { venueId: 'v1' }))
    expect(out.settings).toEqual({ ...fakeConfig, calendarInPos: false })
    expect(mockGet).toHaveBeenCalledWith('v1')
  })

  it('dice si el Calendario sale en la caja, también cuando nadie lo decidió (hz:d3f49dab:D1)', async () => {
    mockCalendario.mockResolvedValue(true)
    expect(parse(await call('reservation_settings', { venueId: 'v1' })).settings.calendarInPos).toBe(true)
  })

  it('PRO-gated: not entitled → planRequired, no read', async () => {
    mockPlanGate.mockResolvedValue('Las reservaciones requieren el plan PRO.')
    const out = parse(await call('reservation_settings', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('throws on out-of-scope venue', async () => {
    await expect(call('reservation_settings', { venueId: 'other' })).rejects.toThrow()
  })
})

describe('configure_reservations (write)', () => {
  it('la duración de la mesa: la vista previa dice qué es «null», y sólo acepta de 15 a 480 minutos (hz:dfe25992:D22)', async () => {
    mockSettingsFindUnique.mockResolvedValue({ tableDurationMin: null })
    const out = parse(await call('configure_reservations', { venueId: 'v1', tableDurationMin: 90 }))
    expect(out.message).toContain('• Duración de la mesa en línea (min; null = automática, según el grupo): null → 90')
    const acepta = (tableDurationMin: unknown) =>
      entradas.get('configure_reservations')!.safeParse({ venueId: 'v1', tableDurationMin }).success
    expect([null, 15, 480, 14, 481].map(acepta)).toEqual([true, true, true, false, false])
  })

  it('previews the staff-aware fields with human-readable labels', async () => {
    mockSettingsFindUnique.mockResolvedValue({ capacityMode: 'pacing', showStaffPicker: false })

    const out = parse(
      await call('configure_reservations', {
        venueId: 'v1',
        capacityMode: 'per_staff',
        showStaffPicker: true,
      }),
    )

    expect(out.changes).toEqual([
      { field: 'capacityMode', label: 'Modo de capacidad', from: 'pacing', to: 'per_staff' },
      { field: 'showStaffPicker', label: 'Mostrar selector de profesionista', from: false, to: true },
    ])
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('forwards both staff-aware fields through the transactional settings service on confirm', async () => {
    await call('configure_reservations', {
      venueId: 'v1',
      capacityMode: 'per_staff',
      showStaffPicker: true,
      confirm: true,
    })

    expect(mockUpdate).toHaveBeenCalledWith('v1', { capacityMode: 'per_staff', showStaffPicker: true })
  })

  it('la duración y el intervalo llevan los topes del panel: fuera de ellos «Crear cita» no podría guardar', () => {
    const acepta = (campo: string, v: number) => entradas.get('configure_reservations')!.safeParse({ venueId: 'v1', [campo]: v }).success
    expect([14, 15, 480, 481].map(v => acepta('defaultDurationMin', v))).toEqual([false, true, true, false])
    expect([4, 5, 120, 121].map(v => acepta('slotIntervalMin', v))).toEqual([false, true, true, false])
  })

  it('without confirm → human-readable preview (label + current→new), the service is NOT called', async () => {
    const out = parse(await call('configure_reservations', { venueId: 'v1', slotIntervalMin: 15 }))
    expect(out.requiresConfirmation).toBe(true)
    // changes is now an array of {field, label, from, to} so the operator can catch a misread
    expect(out.changes).toEqual([{ field: 'slotIntervalMin', label: 'Intervalo de slots (min)', from: 30, to: 15 }])
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('«Calendario en la caja»: el aviso dice lo que hoy ven las cajas y al confirmar sólo escribe eso (hz:d3f49dab:D1)', async () => {
    mockCalendario.mockResolvedValue(true)
    const aviso = parse(await call('configure_reservations', { venueId: 'v1', calendarInPos: false }))
    expect(aviso.changes).toEqual([
      { field: 'calendarInPos', label: 'Calendario en la caja (todas las de la sucursal)', from: true, to: false },
    ])
    const hecho = parse(await call('configure_reservations', { venueId: 'v1', calendarInPos: false, confirm: true }))
    expect(mockUpdate).toHaveBeenCalledWith('v1', { calendarInPos: false })
    expect(hecho.settings.calendarInPos).toBe(false)
  })

  it('confirm:true forwards ONLY the set fields (undefined omitted, null kept) + audits', async () => {
    await call('configure_reservations', {
      venueId: 'v1',
      slotIntervalMin: 15,
      pacingMaxPerSlot: null, // explicit clear — must be forwarded
      waitlistEnabled: true,
      confirm: true,
    })
    expect(mockUpdate).toHaveBeenCalledTimes(1)
    const [venueId, update] = mockUpdate.mock.calls[0]
    expect(venueId).toBe('v1')
    expect(update).toEqual({ slotIntervalMin: 15, pacingMaxPerSlot: null, waitlistEnabled: true })
    expect('confirm' in update).toBe(false) // control field never leaks into the update
    expect('venueId' in update).toBe(false)
    expect(mockAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'RESERVATION_SETTINGS_UPDATED', entity: 'ReservationSettings' }),
    )
  })

  it('no fields to change → clean error, no write', async () => {
    const out = parse(await call('configure_reservations', { venueId: 'v1', confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/ning[uú]n ajuste/i)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('requires reservations:configure: editar citas no alcanza (hz:0e9fdf20:D25)', async () => {
    global.__canUpdate = false
    await expect(call('configure_reservations', { venueId: 'v1', slotIntervalMin: 15, confirm: true })).rejects.toThrow('Forbidden')
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('PRO-gated: not entitled → planRequired, no write', async () => {
    mockPlanGate.mockResolvedValue('Las reservaciones requieren el plan PRO.')
    const out = parse(await call('configure_reservations', { venueId: 'v1', slotIntervalMin: 15, confirm: true }))
    expect(out.planRequired).toBe(true)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // ── Online-charging gate: can't enable cobro without an e-commerce rail ──
  it('blocks enabling a deposit mode when the venue cannot charge online — no write, even with confirm', async () => {
    mockCanCharge.mockResolvedValue(false)
    const out = parse(await call('configure_reservations', { venueId: 'v1', depositMode: 'deposit', confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/e-?commerce|Stripe|Mercado Pago/i)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // ── Regression: bug found live by /full-testing — guard must compare against
  // the CURRENT row, not just the incoming payload, or resaving an already-
  // charging legacy venue gets wrongly blocked. ──
  it('allows resaving an already-charging legacy venue (no rail) when the operator only changes an unrelated field', async () => {
    mockCanCharge.mockResolvedValue(false)
    mockSettingsFindUnique.mockResolvedValue({ slotIntervalMin: 30, depositMode: 'deposit', appointmentUpfrontDefault: 'optional' })
    const out = parse(await call('configure_reservations', { venueId: 'v1', slotIntervalMin: 15, depositMode: 'deposit', confirm: true }))
    expect(out.ok).toBe(true)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('still blocks activating cobro for the first time on a venue with no prior charging config', async () => {
    mockCanCharge.mockResolvedValue(false)
    mockSettingsFindUnique.mockResolvedValue({ slotIntervalMin: 30 }) // no depositMode/upfront saved yet
    const out = parse(await call('configure_reservations', { venueId: 'v1', depositMode: 'deposit', confirm: true }))
    expect(out.ok).toBe(false)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('blocks enabling upfront=required when the venue cannot charge — at PREVIEW time (no confirm)', async () => {
    mockCanCharge.mockResolvedValue(false)
    mockSettingsFindUnique.mockResolvedValue({ slotIntervalMin: 30, classUpfrontDefault: 'at_venue' })
    const out = parse(await call('configure_reservations', { venueId: 'v1', classUpfrontDefault: 'required' }))
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBeUndefined()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  // hz:0adff0ce:D2: 'optional' prometía que la clienta elige y la página de reservas lo trata como «paga en el local».
  it.each(['appointmentUpfrontDefault', 'classUpfrontDefault'])('no ofrece «optional» en %s', campo => {
    const acepta = (valor: string) => entradas.get('configure_reservations')!.safeParse({ venueId: 'v1', [campo]: valor }).success
    expect(acepta('optional')).toBe(false)
    expect(acepta('at_venue')).toBe(true)
    expect(acepta('required')).toBe(true)
  })

  it('D18: a venue with no row and no rail can save while resending the class default it already runs on', async () => {
    mockCanCharge.mockResolvedValue(false)
    mockSettingsFindUnique.mockResolvedValue(null) // nunca guardó ajustes: rige classUpfrontDefault='required'
    const out = parse(
      await call('configure_reservations', { venueId: 'v1', publicBookingEnabled: true, classUpfrontDefault: 'required', confirm: true }),
    )
    expect(out.ok).toBe(true)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('D18: appointments still need a rail on a venue with no row (their default is at_venue)', async () => {
    mockCanCharge.mockResolvedValue(false)
    mockSettingsFindUnique.mockResolvedValue(null)
    const out = parse(await call('configure_reservations', { venueId: 'v1', appointmentUpfrontDefault: 'required', confirm: true }))
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/Stripe/)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('allows enabling cobro when the venue CAN charge (proceeds to the normal preview)', async () => {
    mockCanCharge.mockResolvedValue(true)
    const out = parse(await call('configure_reservations', { venueId: 'v1', depositMode: 'deposit', depositPercentage: 30 }))
    expect(out.requiresConfirmation).toBe(true)
    expect(mockUpdate).not.toHaveBeenCalled() // preview only
  })

  it('does NOT check charging capability when only non-cobro fields change', async () => {
    mockCanCharge.mockResolvedValue(false) // even a venue that cannot charge...
    await call('configure_reservations', { venueId: 'v1', slotIntervalMin: 15, confirm: true }) // ...can still tweak scheduling
    expect(mockCanCharge).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })
})

describe('configure_reservations — un depósito sin monto (hz:0ce0cab8:D14)', () => {
  it('lo dice desde la vista previa y no guarda', async () => {
    const out = parse(await call('configure_reservations', { venueId: 'v1', depositMode: 'prepaid' }))
    expect(out).toMatchObject({ ok: false, error: expect.stringContaining('monto fijo o un porcentaje') })
    expect(out.requiresConfirmation).toBeUndefined()
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

describe('configure_reservations — el plazo para pagar el depósito va en minutos (hz:0adff0ce:D5)', () => {
  const acepta = (depositPaymentWindow: number | null) =>
    entradas.get('configure_reservations')!.safeParse({ venueId: 'v1', depositPaymentWindow }).success

  it('24 horas son 1440; un «24» (pensado en horas) se rechaza en vez de dejar 35 minutos', () => {
    expect([1440, 35, null].map(acepta)).toEqual([true, true, true])
    expect([24, 34, 1441].map(acepta)).toEqual([false, false, false])
  })

  it('la vista previa dice la unidad', async () => {
    const out = parse(await call('configure_reservations', { venueId: 'v1', depositPaymentWindow: 1440 }))
    expect(out.message).toContain('Plazo para pagar el depósito (min): null → 1440')
  })
})
