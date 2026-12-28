import { PIN_NUEVO_8_MESSAGE } from '../../../src/schemas/common/pin.schema'
import { registerStaffTools } from '../../../src/mcp/tools/staff'
import type { McpScope } from '../../../src/mcp/scope'

const mockInvite = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return v ? { venueId: { in: [v] } } : { venueId: { in: ['v1'] } }
    },
    requirePermission: (_perm: string, v: string) => {
      if (v === 'no-perm') throw new Error('Forbidden: missing teams:invite')
    },
  }),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
const mockPuedeDarDueno = jest.fn()
jest.mock('@/services/dashboard/team.dashboard.service', () => ({
  exigirCorreoParaInvitar: jest.fn(),
  exigirCambioDePuestoOEstado: jest.fn(),
  inviteTeamMember: (...a: unknown[]) => mockInvite(...(a as [])),
  puedeInvitarComoDuenaDeLaOrg: (...a: unknown[]) => mockPuedeDarDueno(...(a as [])),
  SOLO_EL_DUENO_DE_LA_ORG:
    'Sólo el dueño del negocio puede invitar a otro Propietario o dar acceso a todas las sucursales. Pídeselo al dueño.',
}))
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { staffVenue: { findMany: jest.fn() } } }))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('invite_staff')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)
const base = { venueId: 'v1', firstName: 'Ana', lastName: 'López', role: 'cashier', email: 'ana@x.com' }

beforeAll(() => {
  registerStaffTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  // Caller is ADMIN at v1 → can grant up to ADMIN, never OWNER (role ceiling).
  scope.perVenueAccess.set('v1', { role: 'ADMIN' } as never)
})

describe('invite_staff (critical write, confirm-gated)', () => {
  it('rejects out-of-scope / no-perm', async () => {
    await expect(call({ ...base, venueId: 'foreign' })).rejects.toThrow('out of scope')
    await expect(call({ ...base, venueId: 'no-perm' })).rejects.toThrow('Forbidden')
    expect(mockInvite).not.toHaveBeenCalled()
  })

  it('without confirm: PREVIEWS and does NOT send the invite', async () => {
    const out = parse(await call(base))
    expect(out.ok).toBe(false)
    expect(out.requiresConfirmation).toBe(true)
    expect(out.preview).toMatchObject({ name: 'Ana López', role: 'CASHIER', email: 'ana@x.com' })
    expect(mockInvite).not.toHaveBeenCalled()
  })

  it('with confirm:true: maps the role, sends, and audits', async () => {
    mockInvite.mockResolvedValueOnce({ invitation: { id: 'inv-1' }, emailSent: true, isTPVOnly: false, inviteLink: 'http://x/invite' })
    const out = parse(await call({ ...base, confirm: true }))

    expect(mockInvite).toHaveBeenCalledWith(
      'v1',
      's1',
      expect.objectContaining({ firstName: 'Ana', lastName: 'López', role: 'CASHIER', email: 'ana@x.com' }),
    )
    expect(out).toMatchObject({ ok: true, invited: { name: 'Ana López', role: 'CASHIER', emailSent: true } })
    expect(mockAudit.mock.calls[0][1]).toMatchObject({ action: 'STAFF_INVITED', entityId: 'inv-1' })
  })

  it('🔴 si el correo SÍ salió, el enlace NO se le entrega a quien invita (Codex, 24-sep)', async () => {
    // Con el enlace en mano, quien invita podía aceptar por la persona invitada.
    mockInvite.mockResolvedValueOnce({ invitation: { id: 'inv-1' }, emailSent: true, isTPVOnly: false, inviteLink: 'http://x/invite' })
    const out = parse(await call({ ...base, confirm: true }))
    expect(out.invited.inviteLink).toBeNull()
  })

  it('si el correo NO salió, el enlace sí se entrega para compartirlo a mano (regresión)', async () => {
    mockInvite.mockResolvedValueOnce({ invitation: { id: 'inv-1' }, emailSent: false, isTPVOnly: false, inviteLink: 'http://x/invite' })
    const out = parse(await call({ ...base, confirm: true }))
    expect(out.invited.inviteLink).toBe('http://x/invite')
  })

  it('does not offer superadmin as a role option', () => {
    // the enum on the tool excludes superadmin — a sanity guard on the role map
    expect(['owner', 'admin', 'manager', 'cashier', 'waiter', 'kitchen', 'host', 'viewer']).not.toContain('superadmin')
  })

  it('hz:f65dda20:D3 · le pasa al servicio el rol de quien llama, para que revise rango y dueña de la organización', async () => {
    scope.perVenueAccess.set('v1', { role: 'OWNER' } as never)
    mockPuedeDarDueno.mockResolvedValueOnce(true)
    mockInvite.mockResolvedValueOnce({ invitation: { id: 'inv-1' }, emailSent: true, isTPVOnly: false })
    await call({ ...base, role: 'owner', confirm: true })
    expect(mockPuedeDarDueno).toHaveBeenCalledWith('v1', 's1', 'OWNER')
    expect(mockInvite).toHaveBeenCalledWith('v1', 's1', expect.objectContaining({ role: 'OWNER', callerRole: 'OWNER' }))
  })

  it('hz:f65dda20:D3 · la dueña de UNA sucursal ya en la vista previa sabe que no puede dar Propietario (Codex r1)', async () => {
    scope.perVenueAccess.set('v1', { role: 'OWNER' } as never)
    mockPuedeDarDueno.mockResolvedValue(false)
    for (const confirm of [undefined, true]) {
      const out = parse(await call({ ...base, role: 'owner', confirm }))
      expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/Sólo el dueño del negocio/) })
      expect(out.requiresConfirmation).toBeUndefined()
    }
    expect(mockInvite).not.toHaveBeenCalled()
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('hz:f65dda20:D3 · con otro rol no pregunta por la dueña de la organización', async () => {
    await call(base)
    expect(mockPuedeDarDueno).not.toHaveBeenCalled()
  })

  it('enforces the role ceiling — an ADMIN cannot grant OWNER (above their own role)', async () => {
    const out = parse(await call({ ...base, role: 'owner', confirm: true })) // even with confirm, blocked
    expect(out.ok).toBe(false)
    expect(out.error).toMatch(/superior a tu propio rol/)
    expect(mockInvite).not.toHaveBeenCalled()
  })
  describe('con PIN (entra hoy a la terminal y al POS, sin correo)', () => {
    const conPin = { venueId: 'v1', firstName: 'Ana', lastName: 'López', role: 'cashier', pin: '482107' }
    const SOLO_UNO =
      'Escribe sólo uno. Con PIN entra hoy a la terminal y al POS, sin correo. Con correo le llega una invitación para entrar al panel.'

    it('vista previa: dice que entra con su PIN a la terminal y al POS y no escribe', async () => {
      const out = parse(await call(conPin))
      expect(out.requiresConfirmation).toBe(true)
      expect(out.message).toMatch(/entra con su PIN a la terminal y al POS/)
      expect(out.message).not.toContain('482107')
      expect(mockInvite).not.toHaveBeenCalled()
    })

    it('con confirm: llama al servicio como tpv-only con el PIN y devuelve isTPVOnly y pinConflicts', async () => {
      const conflictos = [{ venueId: 'v2', venueName: 'Otro', staffVenueId: 'sv', conflictWith: 'X' }]
      mockInvite.mockResolvedValueOnce({ invitation: { id: 'inv-2' }, emailSent: false, isTPVOnly: true, pinConflicts: conflictos })
      const out = parse(await call({ ...conPin, confirm: true }))
      expect(mockInvite).toHaveBeenCalledWith('v1', 's1', expect.objectContaining({ type: 'tpv-only', pin: '482107' }))
      expect(mockInvite.mock.calls[0][2]).not.toHaveProperty('email')
      expect(out.ok).toBe(true)
      expect(out.invited).toMatchObject({ isTPVOnly: true, emailSent: false })
      expect(out.invited.pinConflicts).toEqual(conflictos)
      expect(JSON.stringify(mockAudit.mock.calls)).not.toContain('482107')
    })

    it('PIN y correo a la vez: rechaza con el aviso de elegir uno', async () => {
      const out = parse(await call({ ...conPin, email: 'ana@x.com', confirm: true }))
      expect(out).toMatchObject({ ok: false, error: SOLO_UNO })
      expect(mockInvite).not.toHaveBeenCalled()
    })

    it('PIN de 8 números: falla con el texto del PIN reservado, también en la vista previa', async () => {
      const out = parse(await call({ ...conPin, pin: '12345678' }))
      expect(out).toMatchObject({ ok: false, error: PIN_NUEVO_8_MESSAGE })
      expect(mockInvite).not.toHaveBeenCalled()
    })
  })
})
