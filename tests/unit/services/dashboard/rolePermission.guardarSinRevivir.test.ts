/**
 * Guardar un rol sin revivir permisos quitados (tarjeta hz:e255fb63:D3).
 *
 * El editor de «Roles y permisos» manda ahora SÓLO los cambios de casillas (`cambios: { marcar, desmarcar }`) y el
 * SERVIDOR los aplica sobre lo guardado con el MISMO evaluador con el que autoriza (`aplicarCambiosDeCasillas`). Además:
 * - mide los 4 permisos críticos del rol propio sobre lo EFECTIVO (de fábrica + líneas − negaciones), no sobre la lista
 *   enviada: ya no se reenvía lo que viene de fábrica;
 * - no «vuelve a los de fábrica» (borrando la fila) cuando hay negaciones: se perderían;
 * - una línea que el rol YA tenía guardada (un `*:*` que puso soporte) no cuenta como otorgada al reenviarla.
 */
import { aplicarCambiosDeCasillas, guardarCambiosDeCasillas, updateRolePermissions } from '@/services/dashboard/rolePermission.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  expandWildcards,
  getAllIndividualPermissions,
  getEffectiveRolePermissions,
  permissionListGrants,
} from '@/lib/permissions'

const VENUE_ID = 'venue-1'
const concede = (rol: StaffRole, lineas: string[], negadas: string[], permiso: string) =>
  permissionListGrants(getEffectiveRolePermissions(rol, lineas, negadas), permiso)

beforeEach(() => {
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'admin-1' } as any)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
  prismaMock.venueRolePermission.deleteMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.venueRolePermission.upsert.mockImplementation(
    async (args: any) => ({ role: args.create.role, permissions: args.create.permissions, modifier: null, updatedAt: new Date() }) as any,
  )
})

describe('updateRolePermissions — rol propio: los 4 críticos se miden sobre lo efectivo', () => {
  it('🔴 el ADMIN guarda su propio rol mandando sólo lo que cambió (los críticos le vienen de fábrica)', async () => {
    await updateRolePermissions(VENUE_ID, StaffRole.ADMIN, [], 'admin-1', StaffRole.ADMIN, ['orders:comp'])
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })

  it('negarse `settings:manage` en el rol propio se sigue rechazando', async () => {
    await expect(updateRolePermissions(VENUE_ID, StaffRole.ADMIN, [], 'admin-1', StaffRole.ADMIN, ['settings:manage'])).rejects.toThrow(
      /Cannot remove critical permissions from your own role: settings:manage/,
    )
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('una línea crítica escrita pero negada no cuenta: manda lo efectivo', async () => {
    await expect(
      updateRolePermissions(VENUE_ID, StaffRole.ADMIN, ['teams:update'], 'admin-1', StaffRole.ADMIN, ['teams:update']),
    ).rejects.toThrow(/teams:update/)
  })

  it('control: la pestaña vieja que manda la lista completa sin negaciones sigue guardando', async () => {
    const completa = expandWildcards(getEffectiveRolePermissions(StaffRole.ADMIN, null, null)) // lo que pintaba y reenviaba
    await updateRolePermissions(VENUE_ID, StaffRole.ADMIN, completa, 'admin-1', StaffRole.ADMIN, [])
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })
})

describe('updateRolePermissions — «volver a los de fábrica» no borra negaciones', () => {
  it('🔴 líneas iguales a las de fábrica CON negaciones: se guarda la fila, no se borra', async () => {
    const deFabrica = [...DEFAULT_PERMISSIONS[StaffRole.VIEWER]]
    await updateRolePermissions(VENUE_ID, StaffRole.VIEWER, deFabrica, 'owner-1', StaffRole.OWNER, ['reviews:read'])
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ deniedPermissions: ['reviews:read'] }) }),
    )
  })

  it('control: líneas iguales a las de fábrica SIN negaciones siguen volviendo a los de fábrica', async () => {
    const deFabrica = [...DEFAULT_PERMISSIONS[StaffRole.VIEWER]]
    const r = await updateRolePermissions(VENUE_ID, StaffRole.VIEWER, deFabrica, 'owner-1', StaffRole.OWNER, [])
    expect(r.isCustom).toBe(false)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })
})

/** Lo que el rol puede hacer, sobre las casillas del editor. */
const casillas = (rol: StaffRole, lineas: string[], negadas: string[]) =>
  getAllIndividualPermissions().filter(p => concede(rol, lineas, negadas, p))
const guardado = (rol: StaffRole, lineas: string[], negadas: string[], marcar: string[], desmarcar: string[]) => {
  const r = aplicarCambiosDeCasillas(rol, lineas, negadas, { marcar, desmarcar })
  return { ...r, puede: (p: string) => concede(rol, r.permissions, r.deniedPermissions, p) }
}

describe('aplicarCambiosDeCasillas — sólo los cambios, medidos con el evaluador real', () => {
  it('🔴 caso 1: ADMIN con `payments:create` quitado, el dueño desmarca otra casilla → no lo revive', () => {
    expect(concede(StaffRole.ADMIN, [], ['payments:create'], 'payments:create')).toBe(false)
    const r = guardado(StaffRole.ADMIN, [], ['payments:create'], [], ['orders:merge'])
    expect(r.permissions).toEqual([])
    expect(r.deniedPermissions.sort()).toEqual(['orders:merge', 'payments:create'])
    expect(r.puede('payments:create')).toBe(false)
    expect(r.puede('orders:merge')).toBe(false)
    // control: `area-tickets:checkout` escrito como línea (lo que hacía el editor viejo) lo revivía
    expect(concede(StaffRole.ADMIN, ['area-tickets:checkout'], ['payments:create', 'orders:merge'], 'payments:create')).toBe(true)
  })

  it('🔴 caso 2: VIEWER con lista completa, `orders:merge` concedido e `inventory:read` quitado → no escribe `orders:update`', () => {
    const lineas = getEffectiveRolePermissions(StaffRole.VIEWER, ['orders:merge'], null).filter(
      p => p !== 'orders:update' && p !== 'inventory:read',
    )
    expect(concede(StaffRole.VIEWER, lineas, ['inventory:read'], 'inventory:read')).toBe(false)
    const r = guardado(StaffRole.VIEWER, lineas, ['inventory:read'], [], ['reviews:read'])
    expect(r.permissions).not.toContain('orders:update')
    expect(r.puede('inventory:read')).toBe(false)
    expect(r.puede('reviews:read')).toBe(false)
    expect(r.puede('orders:update')).toBe(true)
    // control: `orders:update` escrito como línea lo revivía
    expect(concede(StaffRole.VIEWER, [...lineas, 'orders:update'], ['inventory:read', 'reviews:read'], 'inventory:read')).toBe(true)
  })

  it('🔴 caso 3: ADMIN con `*:*` guardado → una casilla real conserva el `*:*` y sólo niega esa', () => {
    const r = guardado(StaffRole.ADMIN, ['*:*'], [], [], ['orders:merge'])
    expect(r.permissions).toEqual(['*:*'])
    expect(r.deniedPermissions).toEqual(['orders:merge'])
    expect(r.puede('orders:merge')).toBe(false)
    const antes = casillas(StaffRole.ADMIN, ['*:*'], [])
    expect(casillas(StaffRole.ADMIN, r.permissions, r.deniedPermissions)).toEqual(antes.filter(p => p !== 'orders:merge'))
  })

  it('quitar una línea concedida conserva lo que venía incluido y sigue marcado (no se pierde «Actualizar pedidos»)', () => {
    const r = guardado(StaffRole.VIEWER, ['orders:merge'], [], [], ['orders:merge'])
    expect(r.puede('orders:merge')).toBe(false)
    expect(r.puede('orders:update')).toBe(true)
    expect(r.puede('tables:read')).toBe(true)
  })

  it('… pero si conservarlo reviviría algo quitado que nadie volvió a marcar, no se conserva', () => {
    const r = guardado(StaffRole.VIEWER, ['orders:merge'], ['inventory:read'], [], ['orders:merge'])
    expect(r.puede('inventory:read')).toBe(false)
    expect(r.puede('tables:read')).toBe(true)
  })

  it('🔴 HOST: desmarcar «Editar reservaciones» conserva el check-in del kiosco, que sigue marcado', () => {
    expect(concede(StaffRole.HOST, [], [], 'self-service:check-in')).toBe(true)
    const r = guardado(StaffRole.HOST, [], [], [], ['reservations:update'])
    expect(r.puede('reservations:update')).toBe(false)
    expect(r.puede('self-service:check-in')).toBe(true)
  })

  it('🔴 si una negación nueva abre un comodín cuyas piezas reviven algo quitado, se avisa (`revividos`)', () => {
    // OWNER sin `orders:create`; negar `tpv:read` abre `tpv:*` y una pieza lo incluye (regla del 18-ago).
    expect(concede(StaffRole.OWNER, [], ['orders:create'], 'orders:create')).toBe(false)
    expect(concede(StaffRole.OWNER, [], ['orders:create', 'tpv:read'], 'orders:create')).toBe(true)
    expect(guardado(StaffRole.OWNER, [], ['orders:create'], [], ['tpv:read']).revividos).toEqual(['orders:create'])
  })

  it('marcar algo que necesita un permiso quitado sí lo trae (lo pidió el dueño): no cuenta como revivido', () => {
    const r = guardado(StaffRole.VIEWER, [], ['inventory:read'], ['inventory:adjust'], [])
    expect(r.puede('inventory:adjust')).toBe(true)
    expect(r.revividos).toEqual([])
  })

  it('🔴 (r3 #1) quitar «Configurar básculas» no se lleva «Usar báscula», que seguía marcada aunque tuviera una negación vieja', () => {
    expect(concede(StaffRole.WAITER, ['scale:configure'], ['scale:use'], 'scale:use')).toBe(true)
    const r = guardado(StaffRole.WAITER, ['scale:configure'], ['scale:use'], [], ['scale:configure'])
    expect(r.puede('scale:configure')).toBe(false)
    expect(r.puede('scale:use')).toBe(true)
    expect(r.revividos).toEqual([])
  })

  it('🔴 (r3 #3) marcar «Gestionar suscripciones» trae lo que incluye en cadena (`features:update` → `features:read`): no cuenta como revivido', () => {
    expect(concede(StaffRole.VIEWER, [], ['features:read'], 'features:read')).toBe(false)
    const r = guardado(StaffRole.VIEWER, [], ['features:read'], ['billing:subscriptions:manage'], [])
    expect(r.puede('billing:subscriptions:manage')).toBe(true)
    expect(r.revividos).toEqual([])
  })

  it('volver a marcar algo de fábrica que estaba quitado sólo quita la negación', () => {
    const r = guardado(StaffRole.ADMIN, [], ['payments:create', 'zzz:desconocido'], ['payments:create'], [])
    expect(r.permissions).toEqual([])
    expect(r.deniedPermissions).toEqual(['zzz:desconocido'])
    expect(r.puede('payments:create')).toBe(true)
  })

  it('marcar algo que el rol nunca tuvo lo escribe como línea; desmarcarlo después quita la línea sin negarlo', () => {
    const r = guardado(StaffRole.VIEWER, [], [], ['orders:merge'], [])
    expect(r.permissions).toEqual(['orders:merge'])
    expect(guardado(StaffRole.VIEWER, r.permissions, [], [], ['orders:merge'])).toMatchObject({ deniedPermissions: [] })
  })

  it('sin cambios, nada cambia en ningún rol (ni con filas viejas llenas de comodines negados)', () => {
    for (const rol of Object.values(StaffRole)) {
      const viejas = DEFAULT_PERMISSIONS[rol].filter(p => p.endsWith(':*'))
      for (const [lineas, negadas] of [
        [[], []],
        [['orders:merge'], ['inventory:read']],
        [['*:*'], ['orders:merge']],
        [[], viejas],
      ] as [string[], string[]][]) {
        const r = guardado(rol, lineas, negadas, [], [])
        expect([rol, r.permissions.sort(), r.deniedPermissions.sort(), r.revividos]).toEqual([
          rol,
          [...lineas].sort(),
          [...negadas].sort(),
          [],
        ])
      }
    }
  })

  it('para cada rol de fábrica, desmarcar UNA casilla sólo cambia esa casilla', () => {
    for (const rol of Object.values(StaffRole).filter(r => r !== StaffRole.SUPERADMIN)) {
      const antes = casillas(rol, [], [])
      for (const p of antes) {
        const r = guardado(rol, [], [], [], [p])
        const despues = casillas(rol, r.permissions, r.deniedPermissions)
        const incluidoPorOtro = despues.includes(p) // lo repone otro que el rol conserva (regla del 18-ago)
        expect([rol, p, despues]).toEqual([rol, p, incluidoPorOtro ? antes : antes.filter(q => q !== p)])
      }
    }
  })
})

describe('guardarCambiosDeCasillas — validaciones', () => {
  it('🔴 un `*:*` que ya estaba guardado no cuenta como otorgado: el ADMIN guarda su propio rol', async () => {
    prismaMock.venueRolePermission.findUnique.mockImplementation(
      async (args: any) =>
        (args.where.venueId_role.role === StaffRole.ADMIN ? { permissions: ['*:*'], deniedPermissions: ['orders:comp'] } : null) as any,
    )
    await guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:void'] }, 'admin-1', StaffRole.OWNER)
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ permissions: ['*:*'], deniedPermissions: ['orders:comp', 'orders:void'] }),
      }),
    )
  })

  it('🔴 rechaza el guardado que reviviría algo quitado, sin escribir', async () => {
    prismaMock.venueRolePermission.findUnique.mockImplementation(
      async (args: any) =>
        (args.where.venueId_role.role === StaffRole.OWNER ? { permissions: [], deniedPermissions: ['orders:create'] } : null) as any,
    )
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.OWNER, { marcar: [], desmarcar: ['tpv:read'] }, 'owner-1', StaffRole.OWNER),
    ).rejects.toThrow(/devolvería al rol permisos que quitaste \(orders:create\)/)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('🔴 quitarle su última negación a un `*:*` guardado le devuelve el sistema: sólo quien lo tiene puede', async () => {
    prismaMock.venueRolePermission.findUnique.mockImplementation(
      async (args: any) =>
        (args.where.venueId_role.role === StaffRole.ADMIN ? { permissions: ['*:*'], deniedPermissions: ['orders:merge'] } : null) as any,
    )
    expect(concede(StaffRole.ADMIN, ['*:*'], ['orders:merge'], 'system:manage')).toBe(false)
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: ['orders:merge'], desmarcar: [] }, 'admin-1', StaffRole.ADMIN),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: \*:\*, system:manage, system:config, system:test/)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('🔴 (r3 #4) agregar `*:*` por primera vez pide tenerlo, aunque una negación vieja deje el sistema apagado', async () => {
    prismaMock.venueRolePermission.findUnique.mockImplementation(
      async (args: any) =>
        (args.where.venueId_role.role === StaffRole.WAITER
          ? { permissions: ['scale:configure'], deniedPermissions: ['scale:use'] }
          : null) as any,
    )
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.WAITER, { marcar: ['orders:merge', '*:*'], desmarcar: [] }, 'owner-1', StaffRole.OWNER),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: \*:\*/)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('prender «Acceso total» sigue pidiendo tenerlo', async () => {
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.MANAGER, { marcar: ['*:*'], desmarcar: [] }, 'owner-1', StaffRole.OWNER),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: \*:\*/)
  })

  it('el ADMIN guarda su propio rol desmarcando algo que no es crítico', async () => {
    await guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:comp'] }, 'admin-1', StaffRole.ADMIN)
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })

  it('el ADMIN no puede desmarcarse un permiso crítico', async () => {
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['teams:update'] }, 'admin-1', StaffRole.ADMIN),
    ).rejects.toThrow(/teams:update/)
  })
})
