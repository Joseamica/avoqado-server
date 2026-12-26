import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

// «Ver el historial de ventas de todo el equipo (POS y terminal)». Como Square: viene prendido para todo rol que hoy lee
// cuentas, así que ningún negocio cambia al publicar; el dueño lo apaga por rol y esa persona ve sólo su historial.
const NUEVO = 'orders:read-all'

describe("permiso 'orders:read-all'", () => {
  it.each([
    StaffRole.VIEWER,
    StaffRole.HOST,
    StaffRole.KITCHEN,
    StaffRole.WAITER,
    StaffRole.CASHIER,
    StaffRole.MANAGER,
    StaffRole.ADMIN,
    StaffRole.OWNER,
  ])('%s lo trae de fábrica (nadie pierde nada al publicar)', role => {
    expect(fabricaConcede(role, NUEVO)).toBe(true)
  })

  it('está en el catálogo del recurso orders (asignable desde el editor de roles)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.orders).toContain(NUEVO)
  })

  it('apagarlo al MESERO lo quita y le deja orders:read (sigue trabajando)', () => {
    expect(filaConcede(StaffRole.WAITER, listaExacta(StaffRole.WAITER, [], [NUEVO]), NUEVO)).toBe(false)
    expect(filaConcede(StaffRole.WAITER, listaExacta(StaffRole.WAITER, [], [NUEVO]), 'orders:read')).toBe(true)
  })

  it('apagarlo al ADMIN muerde aunque lo traiga por el comodín orders:*', () => {
    expect(filaConcede(StaffRole.ADMIN, listaExacta(StaffRole.ADMIN, [], [NUEVO]), NUEVO)).toBe(false)
    expect(filaConcede(StaffRole.ADMIN, listaExacta(StaffRole.ADMIN, [], [NUEVO]), 'orders:read')).toBe(true)
  })
})
