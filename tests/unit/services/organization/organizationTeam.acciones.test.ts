/**
 * hz:720bed89:D4 — GET /organizations/:orgId/team dice por persona y sucursal qué puede hacer QUIEN MIRA (cambiar el puesto,
 * desactivar, activar, a qué puestos), con las mismas reglas que el guardado. Los cuatro casos en que el panel se equivocaba:
 * 1) dueño de una sola sucursal en otra donde no tiene ficha; 2) dueño de la org con ficha de GERENTE; 3) propietario de la org
 * protegido; 4) permiso `teams:update` quitado en esa sucursal.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import { OrgRole, StaffRole } from '@prisma/client'
import { getOrganizationTeam } from '@/services/organization/organization.service'

const ORG = 'corg00000000000000000000a'
const A = 'cvenuea000000000000000000'
const B = 'cvenueb000000000000000000'
const YO = 'cstyo00000000000000000000'

function persona(id: string, fichas: Array<{ venueId: string; role: StaffRole; active?: boolean }>, org: OrgRole = OrgRole.MEMBER) {
  return {
    id,
    firstName: id,
    lastName: 'X',
    email: `${id}@x.mx`,
    phone: null,
    employeeCode: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    active: true,
    organizations: [{ role: org, isActive: true }],
    _count: { venues: 0 },
    venues: fichas.map(f => ({
      id: `sv-${id}-${f.venueId}`,
      venueId: f.venueId,
      role: f.role,
      active: f.active ?? true,
      venue: { name: f.venueId, slug: f.venueId },
    })),
  }
}

const filaDeYo = (venueId: string, role: StaffRole) => ({ venueId, role, active: true, permissionSetId: null, permissionSet: null })

beforeEach(() => {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null) // quien mira no es superadmin
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  prismaMock.venueRolePermission.findMany.mockResolvedValue([])
  prismaMock.staffVenue.findMany.mockResolvedValue([])
  // Cada sucursal tiene otro administrador activo además del miembro.
  prismaMock.staffVenue.groupBy.mockResolvedValue([
    { venueId: A, _count: 2 },
    { venueId: B, _count: 2 },
  ] as any)
})

const acciones = (r: any, staffId: string, venueId: string) =>
  r.find((m: any) => m.id === staffId).venues.find((v: any) => v.venueId === venueId)

describe('getOrganizationTeam · qué puede hacer quien mira', () => {
  it('caso normal: dueño de la org con ficha DUEÑO, sobre un mesero → puede todo', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([persona('mesero', [{ venueId: A, role: StaffRole.WAITER }])] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'mesero', A)).toMatchObject({
      puedeCambiarPuesto: true,
      puedeDesactivar: true,
      puedeActivar: false,
      puestosAsignables: expect.arrayContaining([StaffRole.OWNER, StaffRole.WAITER]),
    })
  })

  it('caso 1: dueño de UNA sucursal no puede en otra donde no tiene ficha', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      persona('mesero', [
        { venueId: A, role: StaffRole.WAITER },
        { venueId: B, role: StaffRole.WAITER },
      ]),
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'mesero', A).puedeCambiarPuesto).toBe(true)
    expect(acciones(r, 'mesero', B)).toMatchObject({
      puedeCambiarPuesto: false,
      puedeDesactivar: false,
      puedeActivar: false,
      puestosAsignables: [],
    })
  })

  it('caso 2: dueño de la org con ficha de GERENTE cuenta como DUEÑO', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([persona('admin', [{ venueId: A, role: StaffRole.ADMIN }])] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'admin', A)).toMatchObject({ puedeCambiarPuesto: true, puedeDesactivar: true })
    expect(acciones(r, 'admin', A).puestosAsignables).toContain(StaffRole.OWNER)
  })

  it('caso 3: sobre un propietario de la organización no hay «Desactivar» ni otro puesto que DUEÑO', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      persona(
        'otroDueno',
        [
          { venueId: A, role: StaffRole.OWNER },
          { venueId: B, role: StaffRole.MANAGER },
        ],
        OrgRole.OWNER,
      ),
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'otroDueno', A)).toMatchObject({ puedeCambiarPuesto: false, puedeDesactivar: false, puestosAsignables: [] })
    expect(acciones(r, 'otroDueno', B)).toMatchObject({
      puedeCambiarPuesto: true,
      puedeDesactivar: false,
      puestosAsignables: [StaffRole.OWNER],
    })
  })

  it('caso 4: sin `teams:update` en esa sucursal no puede; un GERENTE con el permiso de fábrica en otra sí', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER), filaDeYo(B, StaffRole.MANAGER)] as any)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      { venueId: A, role: StaffRole.MANAGER, ...listaExacta(StaffRole.MANAGER, [], ['teams:update']) },
    ] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      persona('mesero', [
        { venueId: A, role: StaffRole.WAITER },
        { venueId: B, role: StaffRole.WAITER },
      ]),
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'mesero', A).puedeCambiarPuesto).toBe(false)
    expect(acciones(r, 'mesero', B)).toMatchObject({ puedeCambiarPuesto: true, puedeDesactivar: true })
    expect(acciones(r, 'mesero', B).puestosAsignables).not.toContain(StaffRole.ADMIN)
  })

  it('a alguien de cargo de plataforma (superadmin) nadie más lo toca', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      { ...persona('soporte', [{ venueId: A, role: StaffRole.VIEWER }]), _count: { venues: 1 } },
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    // El cargo de plataforma no se le revela al dueño: lo ve como DUEÑO, igual que el rango del panel (Codex d4-r1 #4). El guardado
    // lo rechaza por el rango completo; esa excepción es a propósito.
    expect(acciones(r, 'soporte', A)).toMatchObject({ puedeCambiarPuesto: true, puedeDesactivar: true })
  })

  it('un GERENTE no ve botones sobre quien tiene ficha SUPERADMIN, aunque su cuenta esté dada de baja (Codex d4-r1 #1)', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      { ...persona('soporte', [{ venueId: A, role: StaffRole.WAITER }]), active: false, _count: { venues: 1 } },
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'soporte', A)).toMatchObject({ puedeCambiarPuesto: false, puedeDesactivar: false })
  })

  it('sobre una ficha que ya dice SUPERADMIN, el dueño no ve botones (el guardado los rechazaría)', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    prismaMock.staff.findMany.mockResolvedValue([
      { ...persona('soporte', [{ venueId: A, role: StaffRole.SUPERADMIN }], OrgRole.OWNER), _count: { venues: 1 } },
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'soporte', A)).toMatchObject({ puedeCambiarPuesto: false, puedeDesactivar: false, puestosAsignables: [] })
  })

  it('un superadmin sí ve los botones sobre otro superadmin', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-super' } as any) // esSuperadminReal
    prismaMock.staff.findMany.mockResolvedValue([
      { ...persona('soporte', [{ venueId: A, role: StaffRole.VIEWER }]), _count: { venues: 1 } },
    ] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'soporte', A)).toMatchObject({ puedeCambiarPuesto: true, puedeDesactivar: true })
  })

  it('no se ofrece desactivar al último administrador de la sucursal', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: A, _count: 1 }] as any)
    prismaMock.staff.findMany.mockResolvedValue([persona('admin', [{ venueId: A, role: StaffRole.ADMIN }])] as any)

    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(acciones(r, 'admin', A)).toMatchObject({ puedeCambiarPuesto: true, puedeDesactivar: false })
  })

  it('consultas fijas: no crecen con el número de personas', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staff.findMany.mockResolvedValue(
      Array.from({ length: 30 }, (_, i) => persona(`p${i}`, [{ venueId: A, role: StaffRole.WAITER }])) as any,
    )
    await getOrganizationTeam(ORG, { userId: YO })
    expect(prismaMock.staffVenue.groupBy).toHaveBeenCalledTimes(1)
    expect(prismaMock.staffOrganization.findUnique).toHaveBeenCalledTimes(1)
    expect(prismaMock.staffVenue.findMany).toHaveBeenCalledTimes(1)
  })

  it('dice quién es Propietario del negocio, aunque su ficha sea menor, y si su cuenta está viva (hz:4ee4657b:D1)', async () => {
    prismaMock.staff.findMany.mockResolvedValue([
      persona('duena', [{ venueId: A, role: StaffRole.MANAGER }], OrgRole.OWNER),
      persona('socia', [{ venueId: A, role: StaffRole.OWNER }]),
      { ...persona('invitada', [], OrgRole.OWNER), active: false },
    ] as any)
    const r = await getOrganizationTeam(ORG, { userId: YO })
    expect(r.map(m => [m.id, m.orgRole, m.accountActive])).toEqual([
      ['duena', OrgRole.OWNER, true],
      ['socia', OrgRole.MEMBER, true],
      ['invitada', OrgRole.OWNER, false],
    ])
  })

  it('regresión: sin quien mira (llamada interna) la respuesta no cambia ni consulta de más', async () => {
    prismaMock.staff.findMany.mockResolvedValue([persona('mesero', [{ venueId: A, role: StaffRole.WAITER }])] as any)
    const r = await getOrganizationTeam(ORG)
    expect(r[0].venues[0]).toEqual({
      venueId: A,
      venueName: A,
      venueSlug: A,
      role: StaffRole.WAITER,
      staffVenueId: `sv-mesero-${A}`,
      active: true,
    })
    expect(prismaMock.staffVenue.groupBy).not.toHaveBeenCalled()
  })
})
