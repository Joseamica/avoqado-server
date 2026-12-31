/**
 * «Ver costos y márgenes» (hz:e255fb63:D1, etapa A): apagado, ni conocido ni de fábrica. La marca `fabricaConCostos` es OTRA lista de fábrica, aparte
 * de `fabricaConContacto`: un negocio creado entre los dos estrenos conserva los costos, pero nunca tuvo el contacto ni el panel aparte.
 */
import { StaffRole } from '@prisma/client'
import { PERMISO_VER_COSTOS } from '@/lib/costosOcultos'
import {
  DEFAULT_PERMISSIONS,
  getAllIndividualPermissions,
  isValidPermission,
  permisosDeFabrica,
  permissionListGrants,
  CON_VENTAS,
} from '@/lib/permissions'
import { efectivosDeFila, esDeFabrica, permisosConocidos, SELECT_FILA_DE_ROL, YA_NO_ES_DE_FABRICA } from '@/lib/permisosDelRol'
import { versionDeFabrica, versionDelPuesto } from '@/services/dashboard/rolePermission.service'

const { WAITER } = StaffRole
const CONTACTO_Y_PANEL = ['customers:view-contact', 'panel:access']
const fila = (marcas: { fabricaConContacto?: boolean; fabricaConCostos?: boolean; fabricaConVentas?: boolean }) => ({
  exactPermissions: ['menu:read'],
  ...marcas,
})

it('apagado: se acepta en una lista que ya lo traiga, pero no es casilla, ni conocido, ni de fábrica', () => {
  expect(isValidPermission(PERMISO_VER_COSTOS)).toBe(true)
  expect(getAllIndividualPermissions()).not.toContain(PERMISO_VER_COSTOS)
  expect(permisosConocidos()).not.toContain(PERMISO_VER_COSTOS)
  expect(Object.values(DEFAULT_PERMISSIONS).flat()).not.toContain(PERMISO_VER_COSTOS)
})

it('quien tiene «todo inventario» ya lo cubre; quien sólo lee inventario, no', () => {
  expect(permissionListGrants(['inventory:*'], PERMISO_VER_COSTOS)).toBe(true)
  expect(permissionListGrants(['inventory:read', 'inventory:update'], PERMISO_VER_COSTOS)).toBe(false)
})

it('🔴 cada marca da SÓLO lo suyo, y juntas dan las dos (Codex plan r1 #7)', () => {
  expect(SELECT_FILA_DE_ROL).toMatchObject({ fabricaConContacto: true, fabricaConCostos: true })
  const fabrica = permisosDeFabrica(WAITER)
  expect(efectivosDeFila(WAITER, fila({ fabricaConContacto: true }))).toEqual([...fabrica, ...CONTACTO_Y_PANEL])
  expect(efectivosDeFila(WAITER, fila({ fabricaConCostos: true }))).toEqual([...fabrica, PERMISO_VER_COSTOS])
  expect(efectivosDeFila(WAITER, fila({ fabricaConContacto: true, fabricaConCostos: true }))).toEqual([
    ...fabrica,
    ...CONTACTO_Y_PANEL,
    PERMISO_VER_COSTOS,
  ])
  expect(efectivosDeFila(WAITER, fila({}))).toEqual(['menu:read'])
})

it('con cualquiera de las tres marcas el puesto no está personalizado, y su versión lleva la huella de la fábrica', () => {
  expect(esDeFabrica(null)).toBe(false)
  expect(esDeFabrica(fila({}))).toBe(false)
  const updatedAt = new Date('2026-12-30T10:00:00Z')
  for (const marcas of [{ fabricaConContacto: true }, { fabricaConCostos: true }, { fabricaConVentas: true }]) {
    expect(esDeFabrica(fila(marcas))).toBe(true)
    expect(versionDelPuesto({ updatedAt, ...marcas }, WAITER)).toBe(`${updatedAt.toISOString()}|${versionDeFabrica(WAITER)}`)
  }
})

it('la marca de ventas conserva `analytics:read` aunque la fábrica lo deje de traer, y guardar el puesto la apaga', () => {
  expect(CON_VENTAS).toEqual(['analytics:read'])
  expect(efectivosDeFila(WAITER, fila({ fabricaConVentas: true }))).toContain('analytics:read')
  expect(SELECT_FILA_DE_ROL).toMatchObject({ fabricaConVentas: true })
  expect(YA_NO_ES_DE_FABRICA).toEqual({ fabricaConContacto: false, fabricaConCostos: false, fabricaConVentas: false })
})
