import prisma from '@/utils/prismaClient'
import { grantVenueAccessForOrg, listVenueAccessCandidatesForOrg } from '@/services/organization-dashboard/orgVenueAccess.service'
import * as venueAccess from '@/services/dashboard/venue-access.service'
import AppError from '@/errors/AppError'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findFirst: jest.fn() }, staff: { findFirst: jest.fn() } },
}))
jest.mock('@/services/dashboard/venue-access.service')
// Coherencia #10: el tope de la sucursal y cómo subirlo (el conteo y el candado no se prueban aquí).
const mockComoSubir = jest.fn(async (_cap: number): Promise<string | null> => null)
jest.mock('@/services/access/seatCap.service', () => ({
  ...jest.requireActual('@/services/access/seatCap.service'),
  lockSeatCap: jest.fn(async () => undefined),
  canAddSeat: jest.fn(async () => ({ allowed: false, cap: 2, current: 2, active: 2, pending: 0 })),
  comoSubirElTope: (cap: number) => mockComoSubir(cap),
}))

const m = prisma as unknown as { venue: { findFirst: jest.Mock }; staff: { findFirst: jest.Mock } }
const grantBatch = venueAccess.grantVenueAccessBatch as jest.Mock
const listCands = venueAccess.listVenueAccessCandidates as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  m.staff.findFirst.mockResolvedValue(null) // nadie de la lista es superadmin
})

describe('grantVenueAccessForOrg', () => {
  it('rejects when the destination venue is not in the org', async () => {
    m.venue.findFirst.mockResolvedValue(null) // venue ∉ org
    await expect(
      grantVenueAccessForOrg('org-1', 'venue-x', [{ staffId: 's1', role: 'MANAGER' as any }], { staffId: 'o' } as any),
    ).rejects.toThrow('no pertenece a este negocio')
    expect(grantBatch).not.toHaveBeenCalled()
  })

  // Regression: cross-tenant guard must throw an AppError (403) so the dashboard shows the
  // real message instead of a generic 500.
  it('throws a 403 AppError when the destination venue is not in the org', async () => {
    m.venue.findFirst.mockResolvedValue(null)
    const err = await grantVenueAccessForOrg('org-1', 'venue-x', [{ staffId: 's1', role: 'MANAGER' as any }], {
      staffId: 'o',
    } as any).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(403)
  })

  it('delegates to grantVenueAccessBatch when the venue is in the org', async () => {
    m.venue.findFirst.mockResolvedValue({ id: 'venue-1' })
    grantBatch.mockResolvedValue([{ staffId: 's1', role: 'MANAGER', pin: null }])
    await grantVenueAccessForOrg('org-1', 'venue-1', [{ staffId: 's1', role: 'MANAGER' as any }], { staffId: 'o' } as any)
    expect(grantBatch).toHaveBeenCalledWith('venue-1', [{ staffId: 's1', role: 'MANAGER' }], expect.anything(), expect.any(Function))
  })
})

// 🔴 hz:4f44541a:D1 (Codex r1 #1): el dueño no puede dar el puesto SUPERADMIN desde «Dar acceso». Una fila SUPERADMIN activa da
// acceso a TODA la plataforma (checkPermission), y la ruta del dueño aceptaba cualquier puesto: se lo podía dar a sí mismo.
describe('grantVenueAccessForOrg · nadie da un puesto mayor al suyo', () => {
  beforeEach(() => m.venue.findFirst.mockResolvedValue({ id: 'venue-1' }))

  it('🔴 un DUEÑO no da SUPERADMIN (403) y nada se guarda', async () => {
    const err = await grantVenueAccessForOrg(
      'org-1',
      'venue-1',
      [{ staffId: 'o', role: 'SUPERADMIN' as any }],
      { staffId: 'o' } as any,
      'OWNER' as any,
    ).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(403)
    expect(grantBatch).not.toHaveBeenCalled()
  })

  it('🔴 sin decir quién pide, cuenta como DUEÑO (no se puede dar SUPERADMIN)', async () => {
    await expect(
      grantVenueAccessForOrg('org-1', 'venue-1', [{ staffId: 'o', role: 'SUPERADMIN' as any }], { staffId: 'o' } as any),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(grantBatch).not.toHaveBeenCalled()
  })

  it('un DUEÑO sigue dando DUEÑO o menos', async () => {
    grantBatch.mockResolvedValue([])
    const grants = [
      { staffId: 's1', role: 'OWNER' as any },
      { staffId: 's2', role: 'WAITER' as any },
    ]
    await grantVenueAccessForOrg('org-1', 'venue-1', grants, { staffId: 'o' } as any, 'OWNER' as any)
    expect(grantBatch).toHaveBeenCalledWith('venue-1', grants, expect.anything(), expect.any(Function))
  })

  it('un SUPERADMIN de verdad sí puede dar SUPERADMIN', async () => {
    grantBatch.mockResolvedValue([])
    await grantVenueAccessForOrg(
      'org-1',
      'venue-1',
      [{ staffId: 's1', role: 'SUPERADMIN' as any }],
      { staffId: 'sa' } as any,
      'SUPERADMIN' as any,
    )
    expect(grantBatch).toHaveBeenCalled()
  })
})

// Codex r2 #1: una persona que es SUPERADMIN de verdad (en cualquier sucursal) no recibe acceso ni PIN de un dueño: su PIN la
// identificaría en una terminal con permisos de toda la plataforma.
describe('grantVenueAccessForOrg · nadie toca a un superadmin', () => {
  beforeEach(() => m.venue.findFirst.mockResolvedValue({ id: 'venue-1' }))

  it('🔴 un DUEÑO no da acceso ni PIN a un superadmin (403) y nada se guarda', async () => {
    m.staff.findFirst.mockResolvedValue({ id: 'sa' })
    const err = await grantVenueAccessForOrg(
      'org-1',
      'venue-1',
      [{ staffId: 'sa', role: 'WAITER' as any, pin: '1234' }],
      { staffId: 'o' } as any,
      'OWNER' as any,
    ).catch(e => e)
    expect(err).toBeInstanceOf(AppError)
    expect(err.statusCode).toBe(403)
    expect(grantBatch).not.toHaveBeenCalled()
    expect(m.staff.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        // Codex r3 #5: sólo entre miembros de la organización (de alguien de fuera no se revela su puesto: lo rechaza la pertenencia).
        where: expect.objectContaining({
          id: { in: ['sa'] },
          active: true,
          venues: { some: { role: 'SUPERADMIN', active: true } },
          organizations: { some: { organizationId: 'org-1', isActive: true } },
        }),
      }),
    )
  })

  it('un SUPERADMIN sí puede dárselo a otro superadmin (no se consulta)', async () => {
    grantBatch.mockResolvedValue([])
    await grantVenueAccessForOrg(
      'org-1',
      'venue-1',
      [{ staffId: 'sa', role: 'WAITER' as any }],
      { staffId: 'x' } as any,
      'SUPERADMIN' as any,
    )
    expect(m.staff.findFirst).not.toHaveBeenCalled()
    expect(grantBatch).toHaveBeenCalled()
  })
})

describe('listVenueAccessCandidatesForOrg', () => {
  it('rejects when the destination venue is not in the org', async () => {
    m.venue.findFirst.mockResolvedValue(null)
    await expect(listVenueAccessCandidatesForOrg('org-1', 'venue-x')).rejects.toThrow('no pertenece a este negocio')
    expect(listCands).not.toHaveBeenCalled()
  })

  it('rejects when the SOURCE venue is not in the org', async () => {
    // dest passes, source fails
    m.venue.findFirst.mockResolvedValueOnce({ id: 'dest' }).mockResolvedValueOnce(null)
    await expect(listVenueAccessCandidatesForOrg('org-1', 'dest', 'src-x')).rejects.toThrow('no pertenece a este negocio')
    expect(listCands).not.toHaveBeenCalled()
  })

  it('delegates when both venues are in the org', async () => {
    m.venue.findFirst.mockResolvedValue({ id: 'ok' })
    listCands.mockResolvedValue([])
    await listVenueAccessCandidatesForOrg('org-1', 'dest', 'src')
    // Codex r2 #4: la lectura va anclada a la organización que se comprobó (un traslado a media consulta no cuela otra).
    expect(listCands).toHaveBeenCalledWith('dest', 'src', { organizationId: 'org-1' })
  })
})

// Coherencia B1 r1 #10: «Dar acceso» sin lugar dice el mismo «cómo subir el tope» que invitar (`comoSubirElTope`); sin él (apagado o
// con la v1), el texto de hoy, byte por byte.
describe('grantVenueAccessForOrg · coherencia #10: el plan que sube el tope', () => {
  const darAcceso = async (personas: string[]) => {
    m.venue.findFirst.mockResolvedValue({ id: 'venue-1' })
    grantBatch.mockResolvedValue([])
    await grantVenueAccessForOrg(
      'org-1',
      'venue-1',
      personas.map(staffId => ({ staffId, role: 'WAITER' as any })),
      {
        staffId: 'o',
      } as any,
    )
    const preparar = grantBatch.mock.calls[0][3]
    const tx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([{ id: 'venue-1' }])
        .mockResolvedValueOnce(personas.map(staffId => ({ staffId }))),
      staffVenue: { findMany: jest.fn().mockResolvedValue([]) },
    }
    return (
      await preparar(
        tx,
        personas.map(staffId => ({ staffId, role: 'WAITER' })),
      ).catch((e: Error) => e)
    ).message
  }
  afterEach(() => mockComoSubir.mockReset().mockResolvedValue(null))

  it('con un plan que lo sube: su frase', async () => {
    mockComoSubir.mockResolvedValue('Mejora a Básico para tener hasta 3 usuarios.')
    expect(await darAcceso(['s1'])).toBe(
      'Llegaste al límite de 2 usuarios de tu plan en esta sucursal (incluye invitaciones pendientes). Mejora a Básico para tener hasta 3 usuarios.',
    )
    expect(mockComoSubir).toHaveBeenCalledWith(2)
  })

  it('sin él (apagado o con la v1): el texto de hoy', async () => {
    expect(await darAcceso(['s1'])).toBe(
      'Llegaste al límite de 2 usuarios de tu plan en esta sucursal (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.',
    )
  })
})
