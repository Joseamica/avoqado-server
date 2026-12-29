/**
 * hz:e255fb63:D1 (founder, 28-dic: «a»): «Abrir el cajón sin una venta». Hoy cualquiera lo abre; desde aquí, de fábrica, cajera,
 * gerente, administrador y dueño. Fija que la fábrica y las listas ya guardadas digan lo mismo, medido con el evaluador real.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE } from '@/lib/permissions'
import { filaConcede, permisosConocidos } from '@/lib/permisosDelRol'

const CASILLA = 'cash-drawer:open-no-sale'
const PUESTOS = ['ADMIN', 'CASHIER', 'MANAGER', 'OWNER', 'SUPERADMIN']
const SQL = readFileSync(join(__dirname, '../../../prisma/migrations/20261228200000_permiso_abrir_cajon_sin_venta/migration.sql'), 'utf8')

const listas = (re: RegExp): string[][] => [...SQL.matchAll(re)].map(m => m[1].split(',').map(x => x.trim().replace(/'/g, '')))
/** Lo que, en una lista exacta de un solo permiso, ya concede la casilla. */
const loQueLaCubre = [...new Set([...permisosConocidos(), '*:*', '*:open-no-sale', 'cash-drawer:*'])]
  .filter(p => filaConcede(StaffRole.MANAGER, { exactPermissions: [p] } as any, CASILLA))
  .sort()

describe('casilla «Abrir el cajón sin una venta»', () => {
  it('está en el editor, bajo «cash-drawer»', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['cash-drawer']).toContain(CASILLA)
  })

  it('de fábrica: cajera, gerente, administrador y dueño; el mesero no', () => {
    const conLaCasilla = Object.values(StaffRole).filter(r => filaConcede(r, null, CASILLA))
    expect([...conLaCasilla].sort()).toEqual(PUESTOS)
  })

  it('las listas guardadas de esos puestos la reciben, y ninguna otra', () => {
    const puestos = listas(/role IN \(([^)]+)\)/g)
    expect(puestos).toHaveLength(2) // la fila del puesto y los conjuntos
    for (const p of puestos) expect([...p].sort()).toEqual(PUESTOS)
  })

  it('no la repite en lo que ya la cubre, medido con el evaluador real', () => {
    const cubiertas = listas(/NOT \((?:"exactPermissions"|ps\.permissions) && ARRAY\[([^\]]+)\]::TEXT\[\]\)/g)
    expect(cubiertas).toHaveLength(2)
    for (const c of cubiertas) expect([...c].sort()).toEqual(loQueLaCubre)
  })

  it('un conjunto la recibe sólo si TODAS las personas activas que lo usan son de esos puestos', () => {
    expect(SQL).toContain('bool_and(sv.role IN (')
    expect(SQL).toMatch(/JOIN "Staff" s ON s\.id = sv\."staffId" AND s\.active/)
    expect(SQL).toContain('sv."permissionSetId" IS NOT NULL AND sv.active')
  })

  it('aparta las dos tablas, en una sola transacción', () => {
    expect(SQL).toMatch(/BEGIN;\nLOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;\nLOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;/)
    expect(SQL.trim().endsWith('COMMIT;')).toBe(true)
  })
})
