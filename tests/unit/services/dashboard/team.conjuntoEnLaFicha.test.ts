/**
 * hz:30cef9bc:D5 — En la página de un empleado (GET /team/:id) el selector «Conjunto de Permisos» salía vacío aunque tuviera uno,
 * y al elegir «Usar permisos del rol» el botón «Guardar Cambios» no se prendía: la respuesta del detalle no traía el conjunto
 * (la de la lista sí). El detalle debe traer `permissionSetId` y `permissionSetName` igual que la lista.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { getTeamMember } from '@/services/dashboard/team.dashboard.service'

const VENUE = 'cvenue000000000000000000a'
const MIEMBRO = 'csvmiembro000000000000000'
const CONJUNTO = { id: 'cpermset00000000000000000', name: 'Caja' }

function membresia(permissionSet: { id: string; name: string } | null) {
  return {
    id: MIEMBRO,
    staffId: `st-${MIEMBRO}`,
    venueId: VENUE,
    role: StaffRole.CASHIER,
    active: true,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    pin: null,
    permissionSetId: permissionSet?.id ?? null,
    permissionSet,
    staff: { id: `st-${MIEMBRO}`, firstName: 'Ana', lastName: 'Prueba', email: 'a@x.mx', active: true },
    venue: { name: 'Sede', organization: { name: 'Org' }, timezone: 'America/Mexico_City', organizationId: 'org-1' },
    plantillaDactilar: null,
  }
}

beforeEach(() => {
  prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 }, _count: 0 } as any)
  prismaMock.payment.aggregate.mockResolvedValue({ _sum: { tipAmount: 0 } } as any)
  prismaMock.review.aggregate.mockResolvedValue({ _avg: { overallRating: null } } as any)
  prismaMock.staffAssignment.findMany.mockResolvedValue([])
})

describe('detalle de un empleado (GET /team/:id) trae su conjunto de permisos', () => {
  it('con conjunto: trae su id y su nombre, como la lista', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(CONJUNTO) as any)
    const r = await getTeamMember(VENUE, MIEMBRO)
    expect(r.permissionSetId).toBe(CONJUNTO.id)
    expect(r.permissionSetName).toBe(CONJUNTO.name)
  })

  it('sin conjunto: los dos en null (no undefined), para que el panel compare bien', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(null) as any)
    const r = await getTeamMember(VENUE, MIEMBRO)
    expect(r.permissionSetId).toBeNull()
    expect(r.permissionSetName).toBeNull()
  })

  it('pide el conjunto a la base sólo con id y nombre, y de la misma sucursal', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(CONJUNTO) as any)
    await getTeamMember(VENUE, MIEMBRO)
    const args = prismaMock.staffVenue.findFirst.mock.calls[0][0] as any
    expect(args.where).toEqual({ id: MIEMBRO, venueId: VENUE })
    expect(args.include.permissionSet).toEqual({ select: { id: true, name: true } })
  })

  // Regresión: lo que ya traía el detalle no cambia.
  it('sigue trayendo lo de antes (nombre, rol, sucursal, huella)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(membresia(CONJUNTO) as any)
    const r = await getTeamMember(VENUE, MIEMBRO)
    expect(r).toMatchObject({ id: MIEMBRO, firstName: 'Ana', role: StaffRole.CASHIER, venue: { name: 'Sede' }, huellaDactilar: null })
  })
})
