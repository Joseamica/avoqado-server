import prisma from '@/utils/prismaClient'
import { listVenueAccessCandidates } from '@/services/dashboard/venue-access.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: jest.fn() }, staff: { findMany: jest.fn() } },
}))
const m = prisma as unknown as { venue: { findUnique: jest.Mock }; staff: { findMany: jest.Mock } }

beforeEach(() => {
  jest.clearAllMocks()
  m.venue.findUnique.mockResolvedValue({ id: 'dest', organizationId: 'org-1' })
})

describe('listVenueAccessCandidates', () => {
  it('pre-selects the source-venue role + suggests the source PIN + lists distinct roles held', async () => {
    m.staff.findMany.mockResolvedValue([
      {
        id: 's1',
        firstName: 'Braulio',
        lastName: 'Niño',
        email: 'b@x.com',
        venues: [
          { venueId: 'src', role: 'MANAGER', pin: '3987', active: true, venue: { organizationId: 'org-1' } },
          { venueId: 'other', role: 'WAITER', pin: '3987', active: true, venue: { organizationId: 'org-1' } },
        ],
      },
    ])
    const r = await listVenueAccessCandidates('dest', 'src')
    expect(r[0]).toEqual(
      expect.objectContaining({
        staffId: 's1',
        name: 'Braulio Niño',
        inSourceVenue: true,
        currentRoleAtSource: 'MANAGER',
        alreadyAtDestination: false,
        suggestedPin: '3987',
        rolesHeld: expect.arrayContaining(['MANAGER', 'WAITER']),
      }),
    )
  })

  it('flags a person who already has access at the destination', async () => {
    m.staff.findMany.mockResolvedValue([
      {
        id: 's2',
        firstName: 'Ana',
        lastName: 'Lopez',
        email: 'a@x.com',
        venues: [{ venueId: 'dest', role: 'CASHIER', pin: '1010', active: true, venue: { organizationId: 'org-1' } }],
      },
    ])
    const r = await listVenueAccessCandidates('dest', 'src')
    expect(r[0]).toEqual(
      expect.objectContaining({
        alreadyAtDestination: true,
        currentRoleAtDestination: 'CASHIER',
        inSourceVenue: false,
      }),
    )
  })

  it('ignores inactive venue assignments when computing roles/pin', async () => {
    m.staff.findMany.mockResolvedValue([
      {
        id: 's3',
        firstName: 'Luis',
        lastName: 'Diaz',
        email: 'l@x.com',
        venues: [
          { venueId: 'src', role: 'WAITER', pin: '4444', active: true },
          { venueId: 'old', role: 'ADMIN', pin: '9999', active: false },
        ],
      },
    ])
    const r = await listVenueAccessCandidates('dest', 'src')
    expect(r[0].rolesHeld).toEqual(['WAITER'])
    expect(r[0].suggestedPin).toBe('4444')
  })

  it('throws when the destination venue does not exist', async () => {
    m.venue.findUnique.mockResolvedValue(null)
    await expect(listVenueAccessCandidates('nope')).rejects.toThrow('Sucursal no encontrada')
  })
})

// hz:4f44541a:D1 — una persona que trabaja en dos organizaciones: el dueño de una no debe ver el PIN que usa en la otra.
describe('listVenueAccessCandidates · filas de otra organización', () => {
  type Fila = { venueId: string; orgId: string; role: string; pin: string | null; active: boolean }

  // Simula a Prisma aplicando el `where` de `venues`: cada fila sabe de qué organización es su sucursal.
  function personaCon(filas: Fila[]) {
    m.staff.findMany.mockImplementation(async (args: any) => {
      const where = args?.select?.venues?.where
      const pasa = (f: Fila) =>
        !where ||
        where.OR.some((c: any) => (c.venue && c.venue.organizationId === f.orgId) || (c.venueId !== undefined && c.venueId === f.venueId))
      return [
        {
          id: 's9',
          firstName: 'Persona',
          lastName: 'Prueba',
          email: 'p@x.com',
          venues: filas.filter(pasa).map(({ orgId, ...f }) => ({ ...f, venue: { organizationId: orgId } })),
        },
      ]
    })
  }

  it('no sugiere el PIN ni el rol de una sucursal de otra organización', async () => {
    personaCon([{ venueId: 'ajena', orgId: 'org-2', role: 'ADMIN', pin: '7777', active: true }])
    const r = await listVenueAccessCandidates('dest')
    expect(r[0].suggestedPin).toBeNull()
    expect(r[0].rolesHeld).toEqual([])
  })

  it('con filas en las dos organizaciones, sugiere sólo el PIN de la propia', async () => {
    personaCon([
      { venueId: 'ajena-1', orgId: 'org-2', role: 'ADMIN', pin: '7777', active: true },
      { venueId: 'ajena-2', orgId: 'org-2', role: 'ADMIN', pin: '7777', active: true },
      { venueId: 'propia', orgId: 'org-1', role: 'WAITER', pin: '1234', active: true },
    ])
    const r = await listVenueAccessCandidates('dest')
    expect(r[0].suggestedPin).toBe('1234')
    expect(r[0].rolesHeld).toEqual(['WAITER'])
  })

  // Regresión: lo de la misma organización sigue igual.
  it('sigue sugiriendo el PIN de la sucursal de origen de la misma organización', async () => {
    personaCon([
      { venueId: 'src', orgId: 'org-1', role: 'MANAGER', pin: '3987', active: true },
      { venueId: 'ajena', orgId: 'org-2', role: 'ADMIN', pin: '7777', active: true },
    ])
    const r = await listVenueAccessCandidates('dest', 'src')
    expect(r[0]).toEqual(expect.objectContaining({ inSourceVenue: true, currentRoleAtSource: 'MANAGER', suggestedPin: '3987' }))
    expect(r[0].rolesHeld).toEqual(['MANAGER'])
  })

  it('sigue marcando a quien ya tiene acceso en el destino', async () => {
    personaCon([{ venueId: 'dest', orgId: 'org-1', role: 'CASHIER', pin: '1010', active: true }])
    const r = await listVenueAccessCandidates('dest')
    expect(r[0]).toEqual(expect.objectContaining({ alreadyAtDestination: true, currentRoleAtDestination: 'CASHIER', suggestedPin: '1010' }))
  })

  // La migración de terminal del SUPERADMIN puede venir de una sucursal de otra organización: esa fila de origen se conserva
  // (la ruta del dueño exige que el origen sea de su organización, así que ahí nunca es de otra).
  // Codex r1 #2: si un superadmin traslada la sucursal destino a otra organización justo durante la consulta, su ficha ahí sigue
  // contando como «Ya tiene acceso» (la fila del destino entra siempre).
  it('🔴 la ficha del destino cuenta aunque la sucursal acabe de cambiar de organización', async () => {
    personaCon([{ venueId: 'dest', orgId: 'org-2', role: 'CASHIER', pin: '1010', active: true }])
    const r = await listVenueAccessCandidates('dest')
    // Codex r3 #1: cuenta como «Ya tiene acceso», pero su puesto de esa sucursal trasladada no se precarga.
    expect(r[0]).toEqual(expect.objectContaining({ alreadyAtDestination: true, currentRoleAtDestination: null }))
  })

  // Codex r2 #4: si trasladan el destino a otra organización a media consulta, su ficha dice «Ya tiene acceso» pero su PIN y su
  // puesto ya no se sugieren (son de otro negocio).
  it('🔴 la ficha del destino trasladado no sugiere su PIN ni su puesto', async () => {
    personaCon([{ venueId: 'dest', orgId: 'org-2', role: 'CASHIER', pin: '1010', active: true }])
    const r = await listVenueAccessCandidates('dest')
    expect(r[0].alreadyAtDestination).toBe(true)
    expect(r[0].suggestedPin).toBeNull()
    expect(r[0].rolesHeld).toEqual([])
    expect(r[0].currentRoleAtDestination).toBeNull() // Codex r3 #1: tampoco precarga «Puesto»
  })

  // Codex r3 #3: en la ruta del dueño, una cuenta que es superadmin de verdad no sale en la lista (no es personal que él maneje,
  // y si saliera preseleccionada frenaría el guardado de todo el grupo).
  it('🔴 anclado: no lista a quien es superadmin de verdad', async () => {
    personaCon([{ venueId: 'src', orgId: 'org-1', role: 'MANAGER', pin: '3987', active: true }])
    await listVenueAccessCandidates('dest', 'src', { organizationId: 'org-1' })
    const { where } = m.staff.findMany.mock.calls[0][0]
    expect(where.NOT).toEqual({ venues: { some: { role: 'SUPERADMIN', active: true } } })
  })

  it('sin ancla (migración del superadmin) no se filtra a nadie', async () => {
    personaCon([])
    await listVenueAccessCandidates('dest')
    expect(m.staff.findMany.mock.calls[0][0].where.NOT).toBeUndefined()
  })

  // La ruta del dueño ancla todo a SU organización: el destino debe seguir siendo de ella y un origen trasladado no se usa.
  it('🔴 anclado a la organización del dueño: el destino ya no es de ella → 403 y no lista a nadie', async () => {
    m.venue.findUnique.mockResolvedValue({ id: 'dest', organizationId: 'org-2' })
    m.staff.findMany.mockResolvedValue([])
    await expect(listVenueAccessCandidates('dest', undefined, { organizationId: 'org-1' })).rejects.toMatchObject({ statusCode: 403 })
    expect(m.staff.findMany).not.toHaveBeenCalled()
  })

  it('🔴 anclado: el origen trasladado a otra organización no aporta PIN ni puesto', async () => {
    personaCon([{ venueId: 'src', orgId: 'org-2', role: 'MANAGER', pin: '3987', active: true }])
    const r = await listVenueAccessCandidates('dest', 'src', { organizationId: 'org-1' })
    expect(r[0]).toEqual(expect.objectContaining({ inSourceVenue: false, currentRoleAtSource: null, suggestedPin: null }))
  })

  it('conserva la fila de la sucursal de origen pedida explícitamente aunque sea de otra organización', async () => {
    personaCon([{ venueId: 'src-ajena', orgId: 'org-2', role: 'WAITER', pin: '5555', active: true }])
    const r = await listVenueAccessCandidates('dest', 'src-ajena')
    expect(r[0]).toEqual(expect.objectContaining({ inSourceVenue: true, currentRoleAtSource: 'WAITER', suggestedPin: '5555' }))
  })
})

// hz:c2c36bfb:D1 — la dueña ya no recibe el PIN de nadie: sólo si hay uno que conservar.
describe('listVenueAccessCandidates · la dueña no recibe ningún PIN', () => {
  const org = { organizationId: 'org-1' }
  beforeEach(() => {
    const persona = (id: string, venues: unknown[]) => ({ id, firstName: id, lastName: '', email: `${id}@x.com`, venues })
    const fila = (venueId: string, pin: string | null, active = true) => ({ venueId, role: 'WAITER', pin, active, venue: org })
    m.staff.findMany.mockResolvedValue([
      persona('mismo', [fila('a', '3987'), fila('b', '3987')]),
      persona('varios', [fila('a', '3987'), fila('b', '4111')]),
      persona('sin', [fila('a', null)]),
      persona('destino', [fila('dest', '5222'), fila('a', '4111')]),
    ])
  })

  it('🔴 ningún número en la respuesta, y dice si se conserva', async () => {
    const r = await listVenueAccessCandidates('dest', undefined, org)

    expect(JSON.stringify(r)).not.toMatch(/3987|4111|5222/)
    expect(r.map(c => [c.staffId, c.suggestedPin, c.keepsPin])).toEqual([
      ['mismo', null, 'YES'],
      ['varios', null, 'SEVERAL'],
      ['sin', null, 'NO'],
      ['destino', null, 'YES'],
    ])
  })

  it('moviendo una terminal, el origen quita la duda', async () => {
    const r = await listVenueAccessCandidates('dest', 'b', org)

    expect(r.find(c => c.staffId === 'varios')).toMatchObject({ suggestedPin: null, keepsPin: 'YES' })
  })

  it('el asistente del superadmin no cambia: sigue con su sugerencia y sin el campo nuevo', async () => {
    const r = await listVenueAccessCandidates('dest', 'a')

    expect(r[0].suggestedPin).toBe('3987')
    expect(r[0]).not.toHaveProperty('keepsPin')
  })
})
