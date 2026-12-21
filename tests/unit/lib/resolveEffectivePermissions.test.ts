import { getEffectivePermissions, resolveStaffVenuePermissions } from '../../../src/lib/resolveEffectivePermissions'
import { getEffectiveRolePermissions, permissionListGrants } from '../../../src/lib/permissions'
import { filtrarPorMarcaBlanca } from '../../../src/services/access/marcaBlanca'
import { SIN_PERMISOS } from '../../../src/lib/permisosDelRol'

describe('getEffectivePermissions', () => {
  const rolePermissions = ['menu:read', 'orders:read', 'orders:create']

  // ==========================================
  // NEW FEATURE TESTS
  // ==========================================

  it('should return permission set permissions when assigned', () => {
    const staffVenue = {
      permissionSetId: 'ps-1',
      permissionSet: {
        id: 'ps-1',
        venueId: 'venue-1',
        name: 'Bar Lead',
        description: null,
        permissions: ['products:read', 'shifts:create', 'inventory:read'],
        color: null,
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    }

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual(['products:read', 'shifts:create', 'inventory:read'])
  })

  it('should return role permissions when no permission set assigned', () => {
    const staffVenue = {
      permissionSetId: null,
      permissionSet: null,
    }

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual(rolePermissions)
  })

  it('should return role permissions when permissionSetId is null', () => {
    const staffVenue = {
      permissionSetId: null,
      permissionSet: undefined,
    }

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual(rolePermissions)
  })

  it('should return role permissions when permissionSet object is null (deleted)', () => {
    // This happens when permission set was deleted (SetNull)
    const staffVenue = {
      permissionSetId: null,
      permissionSet: null,
    }

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual(rolePermissions)
  })

  it('should handle empty permission set permissions array', () => {
    const staffVenue = {
      permissionSetId: 'ps-1',
      permissionSet: {
        id: 'ps-1',
        venueId: 'venue-1',
        name: 'Empty Set',
        description: null,
        permissions: [] as string[],
        color: null,
        createdBy: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    }

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual([])
  })

  // ==========================================
  // REGRESSION TESTS
  // ==========================================

  it('should not modify the original role permissions array', () => {
    const originalPerms = ['menu:read', 'orders:read']
    const staffVenue = { permissionSetId: null, permissionSet: null }

    getEffectivePermissions(staffVenue, originalPerms)

    expect(originalPerms).toEqual(['menu:read', 'orders:read'])
  })

  it('should handle missing fields gracefully', () => {
    const staffVenue = {} as any

    const result = getEffectivePermissions(staffVenue, rolePermissions)

    expect(result).toEqual(rolePermissions)
  })
})

// hz:58b9ff48:D2: un Conjunto de Permisos es LISTA EXACTA, como un puesto desde «Permisos como Square»: la persona recibe lo que el
// dueño marcó, nada más. Antes se le sumaban las dependencias del mapa viejo y le llegaban permisos que no se veían marcados.
describe('resolveStaffVenuePermissions con Conjunto (lista exacta)', () => {
  const conjunto = (permissions: string[]) => ({
    role: 'CASHIER' as any,
    permissionSetId: 'ps-1',
    permissionSet: { id: 'ps-1', venueId: 'venue-1', name: 'Caja', description: null, permissions, color: null, createdBy: null } as any,
  })

  it('🔴 «Aplicar descuentos» no regala «Editar cuentas» ni nada que no se marcó', () => {
    expect(resolveStaffVenuePermissions(conjunto(['discounts:apply']))).toEqual(['discounts:apply'])
  })

  it('🔴 «Reservas (todo)» no regala el check-in del kiosco si no se marcó', () => {
    expect(resolveStaffVenuePermissions(conjunto(['reservations:*']))).toEqual(['reservations:*'])
  })

  it('«Todos los permisos» sigue siendo todo', () => {
    expect(resolveStaffVenuePermissions(conjunto(['*:*']))).toEqual(['*:*'])
  })

  // Codex código r2 #3: con `*:*` y otro comodín guardados juntos, la marca blanca dejaba pasar el comodín suelto (`*:read`) y concedía
  // «Ver menú» con su función apagada. El cálculo viejo los reducía a `*:*`; el lector de la lista exacta también.
  it('🔴 «Todos los permisos» junto a otros se reduce a `*:*`: la marca blanca no deja pasar un comodín suelto', () => {
    const lista = resolveStaffVenuePermissions(conjunto(['*:*', '*:read', 'orders:read']))
    expect(lista).toEqual(['*:*'])
    const marca = { whiteLabelEnabled: true, featureAccess: { AVOQADO_MENU: { allowed: false } } }
    expect(permissionListGrants(filtrarPorMarcaBlanca(lista, 'CASHIER' as any, marca), 'menu:read')).toBe(false)
  })

  it('un conjunto vacío no se lee como «el servidor no mandó permisos» (las apps caerían al puesto)', () => {
    expect(resolveStaffVenuePermissions(conjunto([]))).toEqual([SIN_PERMISOS])
  })

  it('no toca la lista guardada', () => {
    const sv = conjunto(['orders:read'])
    resolveStaffVenuePermissions(sv).push('x:y')
    expect(sv.permissionSet.permissions).toEqual(['orders:read'])
  })

  it('sin Conjunto, manda el puesto como siempre', () => {
    expect(resolveStaffVenuePermissions({ role: 'CASHIER' as any, permissionSetId: null, permissionSet: null })).toEqual(
      getEffectiveRolePermissions('CASHIER' as any, null, null),
    )
  })
})
