/**
 * El chatbot evalúa la lista efectiva sin volver a sumar dependencias, SÓLO si viene de una fila exacta.
 * Fábrica, fila heredada y Conjunto de Permisos siguen con `evaluatePermissionList` como hoy.
 */
import { StaffRole } from '@prisma/client'

import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/access/feature-metadata.service', () => ({
  getFeatureMetadataForVenue: jest.fn(async () => ({})),
}))

import { getUserAccess } from '@/services/access/access.service'
import { ActionEngine } from '@/services/dashboard/chatbot-actions/action-engine.service'
import type { ActionContext } from '@/services/dashboard/chatbot-actions/types'
import { evaluatePermissionList } from '@/lib/permissions'
import { getAllValidPermissions } from '@/lib/permissions'

const COTIZAR = 'estimates:create'
const engine = new ActionEngine()
afterAll(() => (engine as any).cleanupTimer && clearInterval((engine as any).cleanupTimer))

const tiene = (ctx: Partial<ActionContext>, permiso: string): boolean =>
  (engine as any).hasRequiredPermission(
    { venueId: 'v', userId: 'u', role: StaffRole.CASHIER, permissionsAreEffective: true, ...ctx },
    permiso,
  )

const FECHA = new Date('2026-12-02')
let fila: any = null
let conjunto: string[] | null = null
let rolActual: StaffRole = StaffRole.CASHIER
let marcaBlanca: any = null

beforeEach(() => {
  fila = null
  conjunto = null
  marcaBlanca = null
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findUnique.mockImplementation((() =>
    Promise.resolve({
      role: rolActual,
      active: true,
      permissionSetId: conjunto ? 'ps' : null,
      permissionSet: conjunto ? { id: 'ps', permissions: conjunto } : null,
      venue: { organizationId: 'org' },
    })) as any)
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: 'org' } as any)
  prismaMock.venueModule.findFirst.mockImplementation((() => Promise.resolve(marcaBlanca)) as any)
  prismaMock.organizationModule.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findMany.mockImplementation((() => Promise.resolve(fila ? [{ role: rolActual, ...fila }] : [])) as any)
  prismaMock.staffOrganization.findMany.mockResolvedValue([])
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
})

const exacta = (lista: string[]) => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: FECHA })
const heredada = () => ({ permissions: [], deniedPermissions: [], exactPermissions: [], exactSince: null })

describe('chatbot: lista exacta', () => {
  it('con una lista exacta sin cotizaciones, el chatbot no deja crear cotizaciones aunque tenga crear pedidos', async () => {
    fila = exacta(['orders:create', 'orders:read'])
    const access = await getUserAccess('u', 'v')
    expect(access.listaExacta).toBe(true)
    const ctx = { permissions: access.corePermissions, permissionsAreExact: access.listaExacta }
    expect(tiene(ctx, 'orders:create')).toBe(true)
    expect(tiene(ctx, COTIZAR)).toBe(false)
    // Como hoy (sin la marca), la dependencia se volvía a sumar:
    expect(tiene({ permissions: access.corePermissions }, COTIZAR)).toBe(true)
  })

  // hz:58b9ff48:D2: un Conjunto también es lista exacta. Antes «Crear pedidos» le daba al asistente «Crear cotizaciones» sin que el
  // dueño lo viera marcado; ahora contesta lo mismo que el panel.
  it('🔴 un Conjunto en marca blanca con Inventario restringido: el asistente no le suma cotizaciones', async () => {
    conjunto = ['orders:create', 'orders:read']
    marcaBlanca = {
      enabled: true,
      config: { enabledFeatures: [{ code: 'INVENTORY_TRACKING', source: 'x', access: { allowedRoles: ['OWNER'], dataScope: 'venue' } }] },
    }
    fila = exacta(['orders:read']) // aunque haya fila exacta, manda el Conjunto
    const access = await getUserAccess('u', 'v')
    expect(access.listaExacta).toBe(true)
    const ctx = { permissions: access.corePermissions, permissionsAreExact: access.listaExacta }
    expect(tiene(ctx, COTIZAR)).toBe(evaluatePermissionList(access.corePermissions, COTIZAR))
    expect(tiene(ctx, COTIZAR)).toBe(false)
  })

  it('para los 9 puestos de fábrica, el resultado es el mismo que antes', async () => {
    const roles = Object.values(StaffRole)
    expect(roles).toHaveLength(9)
    const todos = getAllValidPermissions().filter(p => !p.includes('*'))
    for (const r of roles) {
      for (const f of [null, heredada()]) {
        rolActual = r
        fila = f
        const access = await getUserAccess('u', 'v')
        expect(access.listaExacta).toBe(false)
        const ctx = { role: r, permissions: access.corePermissions, permissionsAreExact: access.listaExacta }
        for (const p of todos) {
          expect(tiene(ctx, p)).toBe(r === StaffRole.SUPERADMIN || evaluatePermissionList(access.corePermissions, p))
        }
      }
    }
  })
})
