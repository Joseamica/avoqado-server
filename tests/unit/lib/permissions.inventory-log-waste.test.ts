import fs from 'fs'
import path from 'path'
import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  INDIVIDUAL_PERMISSIONS_BY_RESOURCE,
  expandWildcards,
  permisosDeFabrica,
  fabricaConcede,
} from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const P = 'inventory:log-waste'

// Lo que un rol recibe DE VERDAD, sin override: defaults + dependencias, con comodines abiertos.
const efectivos = (role: StaffRole) => expandWildcards(permisosDeFabrica(role))

describe('permiso inventory:log-waste', () => {
  it('está en el catálogo (de ahí sale el editor de roles y la expansión de inventory:*)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.inventory).toContain(P)
    expect(expandWildcards(['inventory:*'])).toContain(P)
  })

  it('🔴 de fábrica: mesero, cajero y gerente sí; cocina, host y viewer no', () => {
    for (const role of [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.MANAGER]) {
      expect({ role, trae: DEFAULT_PERMISSIONS[role].includes(P) }).toEqual({ role, trae: true })
      expect({ role, puede: fabricaConcede(role, P) }).toEqual({ role, puede: true })
    }
    for (const role of [StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]) {
      // Ni en la lista, ni de rebote por la dependencia de otro permiso que el rol sí trae.
      expect({ role, trae: expandWildcards(DEFAULT_PERMISSIONS[role]).includes(P) }).toEqual({ role, trae: false })
      expect({ role, efectivo: efectivos(role).includes(P) }).toEqual({ role, efectivo: false })
      expect({ role, puede: fabricaConcede(role, P) }).toEqual({ role, puede: false })
    }
  })

  it('ADMIN y OWNER lo heredan de inventory:*; SUPERADMIN de *:*', () => {
    for (const role of [StaffRole.ADMIN, StaffRole.OWNER]) {
      expect({ role, trae: expandWildcards(DEFAULT_PERMISSIONS[role]).includes(P) }).toEqual({ role, trae: true })
      expect({ role, puede: fabricaConcede(role, P) }).toEqual({ role, puede: true })
    }
    expect(fabricaConcede(StaffRole.SUPERADMIN, P)).toBe(true)
  })

  it('🔴 el mesero y el cajero lo traen SIN ganar inventory:adjust', () => {
    for (const role of [StaffRole.WAITER, StaffRole.CASHIER]) {
      expect({ role, ajusta: fabricaConcede(role, 'inventory:adjust') }).toEqual({ role, ajusta: false })
    }
  })

  it('el venue puede QUITÁRSELO a cualquiera de los tres con una exclusión', () => {
    for (const role of [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.MANAGER]) {
      expect({ role, puede: filaConcede(role, listaExacta(role, [], [P]), P) }).toEqual({ role, puede: false })
    }
    // …y al gerente le queda inventory:adjust, que es el otro camino para anular un folio.
    expect(filaConcede(StaffRole.MANAGER, listaExacta(StaffRole.MANAGER, [], [P]), 'inventory:adjust')).toBe(true)
  })

  it('🔴 white-label: se filtra con AVOQADO_INVENTORY (la configuración), NO con INVENTORY_TRACKING (el plan)', () => {
    // Se lee la fuente del mapa (`marcaBlanca.ts`), como deliveryWhiteLabel.test.ts.
    // El efecto real (la lista filtrada de getUserAccess) lo prueba la integración de merma.
    const fuente = fs.readFileSync(path.join(__dirname, '../../../src/services/access/marcaBlanca.ts'), 'utf8')
    expect(fuente).toMatch(/'inventory:log-waste':\s*'AVOQADO_INVENTORY'/)
  })
})
