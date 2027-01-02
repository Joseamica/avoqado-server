/**
 * H1 (Codex gpt-6-astra, 2ª pasada): los candados de ORGANIZACIÓN le creían al token cuando decía
 * SUPERADMIN, y aceptaban filas (o personas) desactivadas. Un exsuperadmin con token vigente podía,
 * entre otras cosas, llegar al reset de contraseñas de cualquier organización.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { checkOrgAccess, requireOrgOwner as ownerDashboard } from '@/routes/dashboard/organizationDashboard.routes'
import { requireOrgOwner as ownerConfig, soloSupervisorOMasDeLaOrg } from '@/routes/dashboard/organizationConfig.routes'

function correr(mw: any, authContext: Record<string, unknown>) {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  const next = jest.fn()
  return Promise.resolve(mw({ authContext, params: { orgId: 'org-1' } }, res, next)).then(() => ({ res, next }))
}
const pasa = (r: { next: jest.Mock }) => r.next.mock.calls.length === 1 && r.next.mock.calls[0].length === 0

const superadminFalso = { userId: 'u', orgId: 'org-X', role: 'SUPERADMIN' }

beforeEach(() => jest.clearAllMocks())

describe.each([
  ['checkOrgAccess', checkOrgAccess],
  ['requireOrgOwner (dashboard)', ownerDashboard],
  ['requireOrgOwner (config)', ownerConfig],
  ['soloSupervisorOMasDeLaOrg', soloSupervisorOMasDeLaOrg],
])('%s', (_nombre, mw) => {
  it('🔴 un token que DICE superadmin sin fila activa de superadmin NO pasa', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null as any)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as any)
    expect(pasa(await correr(mw, superadminFalso))).toBe(false)
  })

  it('un superadmin real pasa (regresión)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ id: 'sv-sa' } as any)
    expect(pasa(await correr(mw, superadminFalso))).toBe(true)
  })
})

it('🔴 checkOrgAccess: un token de ESTA organización cuya membresía ya no está activa NO pasa', async () => {
  prismaMock.staffOrganization.findFirst.mockResolvedValueOnce(null as any)
  expect(pasa(await correr(checkOrgAccess, { userId: 'u', orgId: 'org-1', role: 'MANAGER' }))).toBe(false)
})

it('checkOrgAccess: miembro activo de esta organización pasa (regresión)', async () => {
  prismaMock.staffOrganization.findFirst.mockResolvedValueOnce({ id: 'so' } as any)
  expect(pasa(await correr(checkOrgAccess, { userId: 'u', orgId: 'org-1', role: 'MANAGER' }))).toBe(true)
})

it('🔴 las consultas de dueño/personal exigen fila y persona ACTIVAS', async () => {
  prismaMock.staffOrganization.findFirst.mockResolvedValueOnce({ id: 'so' } as any)
  await correr(ownerDashboard, { userId: 'u', orgId: 'org-1', role: 'OWNER' })
  expect(prismaMock.staffOrganization.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ isActive: true, staff: { active: true } }) }),
  )
  // Las dos puertas preguntan lo mismo: la membresía vigente, nunca una ficha OWNER (hz:0817eb11:D2).
  prismaMock.staffOrganization.findFirst.mockClear()
  await correr(ownerConfig, { userId: 'u', orgId: 'org-1', role: 'OWNER' })
  expect(prismaMock.staffOrganization.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ role: 'OWNER', isActive: true, leftAt: null, staff: { active: true } }) }),
  )
})

// Codex ronda 3, G1: H1 dejó fuera a quien antes pasaba legítimamente.
describe('checkOrgAccess · sin regresiones de H1 (Codex G1)', () => {
  const rolImpersonado = {
    userId: 'sa-real',
    orgId: 'org-1',
    role: 'MANAGER',
    isImpersonating: true,
    realUserId: 'sa-real',
    impersonation: { mode: 'role', impersonatedUserId: null, impersonatedRole: 'MANAGER' },
  }

  it('🔴 un superadmin REAL impersonando un rol en esta organización pasa', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ id: 'sv-sa' } as any)
    expect(pasa(await correr(checkOrgAccess, rolImpersonado))).toBe(true)
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: 'sa-real', role: 'SUPERADMIN', active: true }) }),
    )
  })

  it('🔴 la impersonación de rol de un exsuperadmin NO pasa', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null as any)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as any)
    expect(pasa(await correr(checkOrgAccess, rolImpersonado))).toBe(false)
  })

  it('la impersonación de rol NO sirve para OTRA organización', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-sa' } as any)
    prismaMock.staffOrganization.findFirst.mockResolvedValue(null as any)
    expect(pasa(await correr(checkOrgAccess, { ...rolImpersonado, orgId: 'org-OTRA' }))).toBe(false)
  })

  it('🔴 quien trabaja ACTIVO en una sucursal de la organización pasa aunque no tenga fila de organización', async () => {
    prismaMock.staffOrganization.findFirst.mockResolvedValueOnce(null as any)
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ id: 'sv' } as any)
    expect(pasa(await correr(checkOrgAccess, { userId: 'u', orgId: 'org-1', role: 'MANAGER' }))).toBe(true)
    expect(prismaMock.staffVenue.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ staffId: 'u', active: true, staff: { active: true }, venue: { organizationId: 'org-1' } }),
      }),
    )
  })
})

// Codex ronda 3, S3 y hermanos: más candados que le creían a `role === 'SUPERADMIN'` del token.
import { requireOrgStockRole } from '@/routes/dashboard/organizationStockControl.routes'

describe('requireOrgStockRole (exportación de inventario de la organización) · Codex S3', () => {
  it('🔴 un token que DICE superadmin sin fila activa NO pasa', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null as any)
    expect(pasa(await correr(requireOrgStockRole, superadminFalso))).toBe(false)
  })

  it('un superadmin real pasa (regresión)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({ id: 'sv-sa' } as any)
    expect(pasa(await correr(requireOrgStockRole, superadminFalso))).toBe(true)
  })
})

// Con la sesión en su negocio A, el dueño de A y B recibía 403 en todas las pantallas de organización de B.
describe('checkOrgAccess · dueño de otro negocio', () => {
  const A = 'org-A'
  const B = 'org-1' // la que pide `correr`
  const sesionEnA = { userId: 'u', orgId: A, venueId: 'suc-A', role: 'OWNER' }

  // La base en miniatura: cada consulta filtra con SUS condiciones, así que perder una (persona, organización, activa) se nota.
  const base = (filas: {
    persona?: boolean
    organizaciones: { organizationId: string; role: string; isActive: boolean }[]
    sucursales?: { organizationId: string; role: string; active?: boolean }[]
  }) => {
    prismaMock.staff.findUnique.mockImplementation(async ({ where }: any) => (where.id === 'u' ? { active: filas.persona ?? true } : null))
    prismaMock.staffOrganization.findFirst.mockImplementation(async ({ where }: any) => {
      const fila = filas.organizaciones.find(
        f =>
          f.organizationId === where.organizationId &&
          (where.role === undefined || f.role === where.role) &&
          (where.isActive === undefined || f.isActive === where.isActive),
      )
      return where.staffId === 'u' && fila && (!where.staff?.active || (filas.persona ?? true)) ? { id: 'so' } : null
    })
    prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) => {
      const cumple = (filas.sucursales ?? []).some(
        ({ active = true, ...f }) =>
          f.role === where.role &&
          f.organizationId === where.venue?.organizationId &&
          (where.active === undefined || active === where.active),
      )
      return where.staffId === 'u' && cumple ? { id: 'sv' } : null
    })
  }
  const duenoDeLosDos = {
    organizaciones: [
      { organizationId: A, role: 'OWNER', isActive: true },
      { organizationId: B, role: 'OWNER', isActive: true },
    ],
  }

  const esperaPasar = async (sesion: Record<string, unknown>) => expect(pasa(await correr(checkOrgAccess, sesion))).toBe(true)
  const espera403 = async (sesion: Record<string, unknown>) => {
    const { res, next } = await correr(checkOrgAccess, sesion)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(403)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'access_denied' }))
  }

  it('dueño de B con la sesión en A: pasa a B', async () => {
    base(duenoDeLosDos)
    await esperaPasar(sesionEnA)
  })

  it('mesero en A y dueño de B: pasa a B', async () => {
    base({
      organizaciones: [
        { organizationId: A, role: 'MEMBER', isActive: true },
        { organizationId: B, role: 'OWNER', isActive: true },
      ],
      sucursales: [{ organizationId: A, role: 'WAITER' }],
    })
    await esperaPasar({ ...sesionEnA, role: 'WAITER' })
  })

  it('miembro de B con ficha OWNER en UNA de sus sucursales: 403 (hz:0817eb11:D2)', async () => {
    base({
      organizaciones: [{ organizationId: B, role: 'MEMBER', isActive: true }],
      sucursales: [{ organizationId: B, role: 'OWNER' }],
    })
    await espera403(sesionEnA)
  })

  it('miembro de B cuya ficha OWNER ya se dio de baja: 403', async () => {
    base({
      organizaciones: [{ organizationId: B, role: 'MEMBER', isActive: true }],
      sucursales: [{ organizationId: B, role: 'OWNER', active: false }],
    })
    await espera403(sesionEnA)
  })

  it('ADMIN en A, sin puesto en B: 403', async () => {
    base({
      organizaciones: [{ organizationId: A, role: 'ADMIN', isActive: true }],
      sucursales: [{ organizationId: A, role: 'ADMIN' }],
    })
    await espera403({ ...sesionEnA, role: 'ADMIN' })
  })

  it('ADMIN en B (no dueño) con la sesión en A: 403, como hoy', async () => {
    // Es dueño, pero de A: serlo en otro negocio no abre éste.
    base({
      organizaciones: [
        { organizationId: A, role: 'OWNER', isActive: true },
        { organizationId: B, role: 'ADMIN', isActive: true },
      ],
      sucursales: [
        { organizationId: A, role: 'OWNER' },
        { organizationId: B, role: 'ADMIN' },
      ],
    })
    await espera403(sesionEnA)
  })

  it('dueño de B dado de baja en B: 403', async () => {
    base({
      organizaciones: [{ organizationId: B, role: 'OWNER', isActive: false }],
      sucursales: [{ organizationId: B, role: 'OWNER' }],
    })
    await espera403(sesionEnA)
  })

  it('dueño de B cuya persona está desactivada (Staff.active = false), con token vivo: 403', async () => {
    base({ ...duenoDeLosDos, persona: false })
    await espera403(sesionEnA)
  })

  it.each([
    ['una sesión de POS', { origen: 'POS' }],
    ['una sesión de terminal', { terminalSerialNumber: 'SERIE-1' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
  ])('dueño de B desde %s: 403', async (_nombre, extra) => {
    base(duenoDeLosDos)
    await espera403({ ...sesionEnA, ...extra })
  })

  it('dueño de B en «Ver como»: 403, como hoy', async () => {
    base(duenoDeLosDos)
    await espera403({
      ...sesionEnA,
      isImpersonating: true,
      realUserId: 'sa-real',
      impersonation: { mode: 'user', impersonatedUserId: 'u', impersonatedRole: 'OWNER' },
    })
  })
})
