/**
 * hz:720bed89:D4 — En «Equipo» de la organización el SERVIDOR dice, por persona y sucursal, si quien mira puede cambiar el puesto,
 * desactivar o activar, con las MISMAS reglas que el guardado (PATCH /venues/:venueId/team/:teamMemberId). Antes el panel lo
 * adivinaba con el puesto de la sucursal activa y se equivocaba en los cuatro casos de abajo.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { OrgRole, StaffRole } from '@prisma/client'
import {
  accionesSobreMiembro,
  esDuenoProtegido,
  rolesConPermisoEnSucursales,
  rolesParaCambiarAlEquipo,
  type AccionesSobreMiembro,
} from '@/services/access/accionesSobreMiembro'

const NADA: AccionesSobreMiembro = { puedeCambiarPuesto: false, puedeDesactivar: false, puedeActivar: false, puestosAsignables: [] }
const BAJO_EL_DUENO = [
  StaffRole.OWNER,
  StaffRole.ADMIN,
  StaffRole.MANAGER,
  StaffRole.CASHIER,
  StaffRole.WAITER,
  StaffRole.KITCHEN,
  StaffRole.HOST,
  StaffRole.VIEWER,
]

const MESERO = {
  rolDelMiembro: StaffRole.WAITER,
  rolLocal: StaffRole.WAITER,
  activo: true,
  duenoDeLaOrg: false,
  otrosAdministradoresActivos: 1,
}

describe('accionesSobreMiembro (regla pura que comparten el GET del equipo y el PATCH)', () => {
  it('caso normal: el DUEÑO con permiso puede todo sobre un mesero', () => {
    expect(accionesSobreMiembro({ ...MESERO, quienPide: StaffRole.OWNER })).toEqual({
      puedeCambiarPuesto: true,
      puedeDesactivar: true,
      puedeActivar: false,
      puestosAsignables: BAJO_EL_DUENO,
    })
  })

  it('sin acceso o sin `teams:update` en esa sucursal (quienPide = null): nada (casos 1 y 4)', () => {
    expect(accionesSobreMiembro({ ...MESERO, quienPide: null })).toEqual(NADA)
  })

  it('un GERENTE con permiso sí puede con un mesero, y sólo asigna hasta GERENTE (caso 4b)', () => {
    const r = accionesSobreMiembro({ ...MESERO, quienPide: StaffRole.MANAGER })
    expect(r.puedeCambiarPuesto).toBe(true)
    expect(r.puedeDesactivar).toBe(true)
    expect(r.puestosAsignables).toEqual(BAJO_EL_DUENO.slice(2))
  })

  it('nadie toca a alguien de rango mayor (GERENTE sobre ADMIN)', () => {
    expect(
      accionesSobreMiembro({ ...MESERO, rolDelMiembro: StaffRole.ADMIN, rolLocal: StaffRole.ADMIN, quienPide: StaffRole.MANAGER }),
    ).toEqual(NADA)
  })

  it('el propietario de la organización no se desactiva ni baja de DUEÑO por sucursal (caso 3)', () => {
    const conFichaMenor = accionesSobreMiembro({
      ...MESERO,
      rolDelMiembro: StaffRole.OWNER,
      rolLocal: StaffRole.MANAGER,
      duenoDeLaOrg: true,
      quienPide: StaffRole.OWNER,
    })
    // Lo único que el guardado acepta es ponerle DUEÑO en esa sucursal.
    expect(conFichaMenor).toEqual({
      puedeCambiarPuesto: true,
      puedeDesactivar: false,
      puedeActivar: false,
      puestosAsignables: [StaffRole.OWNER],
    })
    const yaDueno = accionesSobreMiembro({
      ...MESERO,
      rolDelMiembro: StaffRole.OWNER,
      rolLocal: StaffRole.OWNER,
      duenoDeLaOrg: true,
      quienPide: StaffRole.OWNER,
    })
    expect(yaDueno).toEqual(NADA)
  })

  it('sin otro puesto que darle (quien pide sólo asigna el que ya tiene) no hay selector', () => {
    const r = accionesSobreMiembro({ ...MESERO, rolDelMiembro: StaffRole.VIEWER, rolLocal: StaffRole.VIEWER, quienPide: StaffRole.VIEWER })
    expect(r.puedeCambiarPuesto).toBe(false)
    expect(r.puedeDesactivar).toBe(true)
  })

  it('el propietario de la organización inactivo en una sucursal sí se puede activar', () => {
    const r = accionesSobreMiembro({
      ...MESERO,
      rolDelMiembro: StaffRole.OWNER,
      rolLocal: StaffRole.OWNER,
      activo: false,
      duenoDeLaOrg: true,
      quienPide: StaffRole.OWNER,
    })
    expect(r.puedeActivar).toBe(true)
    expect(r.puedeDesactivar).toBe(false)
    expect(r.puedeCambiarPuesto).toBe(false)
  })

  it('no se desactiva al último administrador de la sucursal', () => {
    const r = accionesSobreMiembro({
      ...MESERO,
      rolDelMiembro: StaffRole.ADMIN,
      rolLocal: StaffRole.ADMIN,
      otrosAdministradoresActivos: 0,
      quienPide: StaffRole.OWNER,
    })
    expect(r.puedeDesactivar).toBe(false)
    expect(r.puedeCambiarPuesto).toBe(true)
  })

  it('a alguien inactivo se le ofrece Activar, no Desactivar', () => {
    const r = accionesSobreMiembro({ ...MESERO, activo: false, quienPide: StaffRole.OWNER })
    expect(r.puedeActivar).toBe(true)
    expect(r.puedeDesactivar).toBe(false)
  })

  it('el SUPERADMIN puede todo, pero nunca asigna SUPERADMIN', () => {
    const r = accionesSobreMiembro({ ...MESERO, quienPide: StaffRole.SUPERADMIN })
    expect(r.puedeCambiarPuesto).toBe(true)
    expect(r.puestosAsignables).toEqual(BAJO_EL_DUENO)
  })

  it('esDuenoProtegido: sólo la membresía OWNER activa', () => {
    expect(esDuenoProtegido({ role: OrgRole.OWNER, isActive: true })).toBe(true)
    expect(esDuenoProtegido({ role: OrgRole.OWNER, isActive: false })).toBe(false)
    expect(esDuenoProtegido({ role: OrgRole.ADMIN, isActive: true })).toBe(false)
    expect(esDuenoProtegido(null)).toBe(false)
  })
})

describe('rolesParaCambiarAlEquipo (quien mira, una vez por sucursal, con la cadena de checkPermission)', () => {
  const ORG = 'corg00000000000000000000a'
  const A = 'cvenuea000000000000000000'
  const B = 'cvenueb000000000000000000'
  const YO = 'cstyo00000000000000000000'
  const filaDeYo = (venueId: string, role: StaffRole, extra: Record<string, unknown> = {}) => ({
    venueId,
    role,
    active: true,
    permissionSetId: null,
    permissionSet: null,
    ...extra,
  })

  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null) // no es superadmin
    prismaMock.staff.findUnique.mockResolvedValue({ active: true } as any)
    prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([])
  })

  it('dueño de UNA sucursal: en la otra, donde no tiene ficha, no puede (caso 1)', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A, B])
    expect(roles.get(A)).toBe(StaffRole.OWNER)
    expect(roles.get(B)).toBeNull()
  })

  it('dueño de la ORGANIZACIÓN con ficha de GERENTE en una sucursal cuenta como DUEÑO, también donde no tiene ficha (caso 2)', async () => {
    prismaMock.staffOrganization.findUnique.mockResolvedValue({ role: OrgRole.OWNER, isActive: true } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER)] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A, B])
    expect(roles.get(A)).toBe(StaffRole.OWNER)
    expect(roles.get(B)).toBe(StaffRole.OWNER)
  })

  it('a quien le quitaron `teams:update` en una sucursal: null ahí; un GERENTE con el permiso de fábrica sí (caso 4)', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER), filaDeYo(B, StaffRole.MANAGER)] as any)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      {
        venueId: A,
        role: StaffRole.MANAGER,
        permissions: [],
        deniedPermissions: ['teams:update'],
        exactPermissions: [],
        exactSince: null,
      },
    ] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A, B])
    expect(roles.get(A)).toBeNull()
    expect(roles.get(B)).toBe(StaffRole.MANAGER)
  })

  it('con conjunto de permisos propio manda el conjunto', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([
      filaDeYo(A, StaffRole.MANAGER, { permissionSetId: 'cps', permissionSet: { permissions: ['teams:read'] } }),
      filaDeYo(B, StaffRole.CASHIER, { permissionSetId: 'cps2', permissionSet: { permissions: ['teams:update'] } }),
    ] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A, B])
    expect(roles.get(A)).toBeNull()
    expect(roles.get(B)).toBe(StaffRole.CASHIER)
  })

  it('persona dada de baja: null en todas', async () => {
    prismaMock.staff.findUnique.mockResolvedValue({ active: false } as any)
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A])
    expect(roles.get(A)).toBeNull()
  })

  // hz:025bca09:D2: la misma cadena con otro permiso (la lista de sucursales pide `venues:read` en cada una).
  it('con otro permiso: un GERENTE al que le dieron «Ver configuración» en A lo tiene en A y no en B', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.MANAGER), filaDeYo(B, StaffRole.CASHIER)] as any)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      { venueId: A, role: StaffRole.MANAGER, permissions: ['venues:read'], deniedPermissions: [], exactPermissions: [], exactSince: null },
    ] as any)
    const roles = await rolesConPermisoEnSucursales({ userId: YO }, ORG, [A, B], 'venues:read')
    expect(roles.get(A)).toBe(StaffRole.MANAGER)
    expect(roles.get(B)).toBeNull()
  })

  it('«Ver como» no puede cambiar al equipo (regresión del envoltorio)', async () => {
    const roles = await rolesParaCambiarAlEquipo({ userId: YO, isImpersonating: true }, ORG, [A])
    expect(roles.get(A)).toBeNull()
    expect(prismaMock.staffVenue.findMany).not.toHaveBeenCalled()
  })

  it('SUPERADMIN real: SUPERADMIN en todas, con una sola consulta', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'x' } as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO }, ORG, [A, B])
    expect(roles.get(A)).toBe(StaffRole.SUPERADMIN)
    expect(roles.get(B)).toBe(StaffRole.SUPERADMIN)
    expect(prismaMock.staffVenue.findMany).not.toHaveBeenCalled()
  })

  it('en «Ver como» (sólo lectura) nada se puede guardar: null en todas', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValue([filaDeYo(A, StaffRole.OWNER)] as any)
    const roles = await rolesParaCambiarAlEquipo({ userId: YO, isImpersonating: true }, ORG, [A])
    expect(roles.get(A)).toBeNull()
  })

  it('las consultas no crecen con el número de sucursales', async () => {
    const muchas = Array.from({ length: 40 }, (_, i) => `cvenue${String(i).padStart(19, '0')}`)
    prismaMock.staffVenue.findMany.mockResolvedValue(muchas.map(v => filaDeYo(v, StaffRole.MANAGER)) as any)
    await rolesParaCambiarAlEquipo({ userId: YO }, ORG, muchas)
    expect(prismaMock.staffVenue.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.venueRolePermission.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.staffOrganization.findUnique).toHaveBeenCalledTimes(1)
  })
})
