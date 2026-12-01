/**
 * El lector único de `VenueRolePermission` y la LISTA EXACTA del editor (tarjeta hz:e255fb63:D3, founder 1-dic:
 * «lo que se ve es lo que se guarda»).
 */
import { StaffRole } from '@prisma/client'
import {
  SIN_PERMISOS,
  selloDeLista,
  esListaExacta,
  cierre,
  efectivosDeFila,
  fabricaAbierta,
  filaConcede,
  listaExacta,
  type CambiosDeCasillas,
  type FilaDeRol,
} from '@/lib/permisosDelRol'
import { getAllIndividualPermissions, getEffectiveRolePermissions, PERMISSION_DEPENDENCIES, permissionListGrants } from '@/lib/permissions'

const CATALOGO = getAllIndividualPermissions()
const ROLES = Object.values(StaffRole).filter(r => r !== StaffRole.SUPERADMIN)
const heredada = (permissions: string[], deniedPermissions: string[] = []): FilaDeRol => ({
  permissions,
  deniedPermissions,
  exactListSeal: null,
  decidedPermissions: [],
})
/** Lo que el editor enseña marcado: las casillas del catálogo que la fila concede. */
const marcadas = (rol: StaffRole, fila: FilaDeRol | null) => CATALOGO.filter(p => filaConcede(rol, fila, p))
function guardar(rol: StaffRole, fila: FilaDeRol | null, cambios: CambiosDeCasillas): FilaDeRol {
  const r = listaExacta(rol, fila, cambios)
  if (!r.cambio) throw new Error(`sin cambio: ${JSON.stringify(r)}`)
  return {
    permissions: r.permissions,
    deniedPermissions: r.deniedPermissions,
    exactListSeal: r.exactListSeal,
    decidedPermissions: r.decidedPermissions,
  }
}

describe('publicar no cambia a nadie: una fila heredada se evalúa como antes', () => {
  const filas: [StaffRole, FilaDeRol | null][] = [
    [StaffRole.MANAGER, null],
    [StaffRole.MANAGER, heredada([], ['sale-verifications:approve'])],
    [StaffRole.OWNER, heredada(['*:*'])],
    [StaffRole.ADMIN, heredada([], ['payments:create', 'area-tickets:issue'])],
    [StaffRole.WAITER, heredada(['tpv-orders:comp'])],
    [StaffRole.MANAGER, heredada(['creditPacks:*'], ['customer-display:*', 'tpv-products:write'])],
  ]
  it.each(filas)('%s', (rol, fila) => {
    expect(efectivosDeFila(rol, fila)).toEqual(getEffectiveRolePermissions(rol, fila?.permissions ?? null, fila?.deniedPermissions ?? null))
  })

  it('SUPERADMIN siempre todo, aunque su fila fuera exacta', () => {
    expect(
      efectivosDeFila(StaffRole.SUPERADMIN, {
        permissions: [],
        deniedPermissions: [],
        exactListSeal: selloDeLista([], []),
        decidedPermissions: [],
      }),
    ).toEqual(['*:*'])
  })
})

describe('lista exacta: lo efectivo es lo marcado', () => {
  it('🔴 caso 1: ADMIN con `payments:create` quitado; desmarcar otra casilla no lo revive', () => {
    const antes = heredada([], ['payments:create'])
    expect(filaConcede(StaffRole.ADMIN, antes, 'payments:create')).toBe(false)
    const despues = guardar(StaffRole.ADMIN, antes, { marcar: [], desmarcar: ['orders:merge'] })
    expect(filaConcede(StaffRole.ADMIN, despues, 'payments:create')).toBe(false)
    expect(filaConcede(StaffRole.ADMIN, despues, 'orders:merge')).toBe(false)
    expect(marcadas(StaffRole.ADMIN, despues)).toEqual(marcadas(StaffRole.ADMIN, antes).filter(p => p !== 'orders:merge'))
  })

  it('🔴 caso 2: VIEWER con lista completa, «Fusionar cuentas» concedido e «Ver inventario» quitado', () => {
    const lineas = getEffectiveRolePermissions(StaffRole.VIEWER, ['orders:merge'], null).filter(
      p => p !== 'orders:update' && p !== 'inventory:read',
    )
    const antes = heredada(lineas, ['inventory:read'])
    expect(filaConcede(StaffRole.VIEWER, antes, 'inventory:read')).toBe(false)
    const despues = guardar(StaffRole.VIEWER, antes, { marcar: [], desmarcar: ['reviews:read'] })
    expect(filaConcede(StaffRole.VIEWER, despues, 'inventory:read')).toBe(false)
    expect(marcadas(StaffRole.VIEWER, despues)).toEqual(marcadas(StaffRole.VIEWER, antes).filter(p => p !== 'reviews:read'))
  })

  it('🔴 caso 3: ADMIN con `*:*`: sin cambios no se escribe; quitar UNA casilla conserva `system:manage`', () => {
    const antes = heredada(['*:*'])
    expect(listaExacta(StaffRole.ADMIN, antes, { marcar: ['orders:merge'], desmarcar: [] })).toEqual({ cambio: false })
    const despues = guardar(StaffRole.ADMIN, antes, { marcar: [], desmarcar: ['orders:merge'] })
    expect(filaConcede(StaffRole.ADMIN, despues, 'orders:merge')).toBe(false)
    expect(filaConcede(StaffRole.ADMIN, despues, 'system:manage')).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, despues, 'orders:comp')).toBe(true)
  })

  it('🔴 (r3 #1) quitar «Configurar básculas» deja «Usar báscula», que seguía marcada', () => {
    const antes = heredada(['scale:configure'], ['scale:use'])
    expect(filaConcede(StaffRole.WAITER, antes, 'scale:use')).toBe(true)
    const despues = guardar(StaffRole.WAITER, antes, { marcar: [], desmarcar: ['scale:configure'] })
    expect(filaConcede(StaffRole.WAITER, despues, 'scale:configure')).toBe(false)
    expect(filaConcede(StaffRole.WAITER, despues, 'scale:use')).toBe(true)
  })

  it('🔴 (r3 #2) quitar «Fusionar cuentas» conserva lo que seguía marcado y no da «Ver inventario»', () => {
    const antes = heredada(['orders:merge'])
    expect(filaConcede(StaffRole.VIEWER, antes, 'inventory:read')).toBe(false)
    const despues = guardar(StaffRole.VIEWER, antes, { marcar: [], desmarcar: ['orders:merge'] })
    expect(filaConcede(StaffRole.VIEWER, despues, 'orders:merge')).toBe(false)
    expect(filaConcede(StaffRole.VIEWER, despues, 'orders:update')).toBe(true)
    expect(filaConcede(StaffRole.VIEWER, despues, 'inventory:read')).toBe(false)
  })

  it('🔴 (r3 #3) marcar «Gestionar suscripciones» marca lo que necesita, en cadena, aunque estuviera quitado', () => {
    const antes = heredada([], ['features:read'])
    const despues = guardar(StaffRole.VIEWER, antes, { marcar: ['billing:subscriptions:manage'], desmarcar: [] })
    for (const p of cierre('billing:subscriptions:manage')) expect([p, filaConcede(StaffRole.VIEWER, despues, p)]).toEqual([p, true])
  })

  it('quitar algo que una casilla marcada necesita se rechaza diciendo cuál', () => {
    const fila = guardar(StaffRole.VIEWER, null, { marcar: ['orders:merge'], desmarcar: [] })
    expect(listaExacta(StaffRole.VIEWER, fila, { marcar: [], desmarcar: ['orders:update'] })).toEqual({
      cambio: false,
      incluidos: [{ permiso: 'orders:update', incluidoEn: 'orders:merge' }],
    })
    // quitarlas juntas sí
    const sinFusion = guardar(StaffRole.VIEWER, fila, { marcar: [], desmarcar: ['orders:merge', 'orders:update'] })
    expect(filaConcede(StaffRole.VIEWER, sinFusion, 'orders:update')).toBe(false)
  })

  it('un permiso de fábrica NUEVO llega solo a una fila exacta; uno que el dueño quitó no vuelve', () => {
    const rol = StaffRole.MANAGER
    // Algo que el MANAGER trae, que se puede quitar solo, y que otro permiso «necesita».
    const quitado = marcadas(rol, null).find(
      q =>
        listaExacta(rol, null, { marcar: [], desmarcar: [q] }).cambio &&
        Object.keys(PERMISSION_DEPENDENCIES).some(x => x !== q && PERMISSION_DEPENDENCIES[x].includes(q)),
    )!
    const fila = guardar(rol, null, { marcar: [], desmarcar: [quitado] })
    const nuevo = fabricaAbierta(rol).find(p => p !== quitado && !p.includes('*'))!
    // Simula que el día que se guardó la fábrica no traía `nuevo`.
    const conNuevo: FilaDeRol = {
      ...fila,
      permissions: fila.permissions.filter(p => p !== nuevo),
      decidedPermissions: fila.decidedPermissions.filter(p => p !== nuevo),
      exactListSeal: selloDeLista(
        fila.permissions.filter(p => p !== nuevo),
        fila.deniedPermissions,
      ),
    }
    expect(filaConcede(rol, conNuevo, nuevo)).toBe(true)
    expect(filaConcede(rol, conNuevo, quitado)).toBe(false)
    // …y no vuelve aunque otro permiso «lo necesite»: la lista exacta no resuelve dependencias.
    const quien = Object.keys(PERMISSION_DEPENDENCIES).find(x => x !== quitado && PERMISSION_DEPENDENCIES[x].includes(quitado))!
    const conQuien = [...fila.permissions, quien]
    expect(
      filaConcede(rol, { ...fila, permissions: conQuien, exactListSeal: selloDeLista(conQuien, fila.deniedPermissions) }, quitado),
    ).toBe(false)
  })
})

describe('lista exacta: lo que Codex v4-r1 encontró en el diseño', () => {
  it('🔴 (#3) abrir `orders:*` para quitar UNA pieza no se lleva lo que sólo da el comodín (`orders:delete`)', () => {
    expect(filaConcede(StaffRole.ADMIN, null, 'orders:delete')).toBe(true)
    const despues = guardar(StaffRole.ADMIN, null, { marcar: [], desmarcar: ['orders:merge'] })
    expect(filaConcede(StaffRole.ADMIN, despues, 'orders:delete')).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, despues, 'orders:merge')).toBe(false)
  })

  it('(#4) un comodín por acción (`*:export`) se abre al quitar la casilla que cubría', () => {
    const antes = heredada(['*:export', 'analytics:export'])
    expect(filaConcede(StaffRole.VIEWER, antes, 'analytics:export')).toBe(true)
    const despues = guardar(StaffRole.VIEWER, antes, { marcar: [], desmarcar: ['analytics:export'] })
    expect(filaConcede(StaffRole.VIEWER, despues, 'analytics:export')).toBe(false)
    expect(filaConcede(StaffRole.VIEWER, despues, 'reports:export')).toBe(true)
  })

  it('(#5) dos permisos que se necesitan entre sí son una casilla: quitar uno quita los dos', () => {
    const fila = guardar(StaffRole.VIEWER, null, { marcar: ['shifts:close'], desmarcar: [] })
    expect(filaConcede(StaffRole.VIEWER, fila, 'tpv-shifts:close')).toBe(true)
    const sin = guardar(StaffRole.VIEWER, fila, { marcar: [], desmarcar: ['shifts:close'] })
    expect(filaConcede(StaffRole.VIEWER, sin, 'shifts:close')).toBe(false)
    expect(filaConcede(StaffRole.VIEWER, sin, 'tpv-shifts:close')).toBe(false)
  })

  it('🔴 (#7) algo personalizado que el dueño quitó no vuelve si mañana entra a la fábrica', () => {
    const conInventario = guardar(StaffRole.VIEWER, null, { marcar: ['inventory:read'], desmarcar: [] })
    const sin = guardar(StaffRole.VIEWER, conInventario, { marcar: [], desmarcar: ['inventory:read'] })
    // Simula una fábrica de mañana que ya trae `inventory:read`: no está en lo decidido de un guardado viejo… salvo que se quitó.
    expect(sin.decidedPermissions).toContain('inventory:read')
    expect(filaConcede(StaffRole.VIEWER, sin, 'inventory:read')).toBe(false)
  })

  it('🔴 (#9) una lista exacta vacía viaja con un valor que ningún candado concede, nunca como []', () => {
    const vacia: FilaDeRol = {
      permissions: [],
      deniedPermissions: [],
      exactListSeal: selloDeLista([], []),
      decidedPermissions: fabricaAbierta(StaffRole.VIEWER),
    }
    expect(efectivosDeFila(StaffRole.VIEWER, vacia)).toEqual([SIN_PERMISOS])
    expect(CATALOGO.some(p => filaConcede(StaffRole.VIEWER, vacia, p))).toBe(false)
  })

  it('🔴 (#10) una versión anterior del servidor (regla heredada) no le devuelve al rol lo quitado: la sombra lo niega', () => {
    for (const [rol, antes, y] of [
      [StaffRole.ADMIN, heredada([], ['payments:create']), 'orders:merge'],
      [StaffRole.MANAGER, heredada([], ['sale-verifications:approve']), 'reviews:respond'],
      [StaffRole.VIEWER, heredada(['orders:merge']), 'orders:merge'],
    ] as [StaffRole, FilaDeRol, string][]) {
      const nueva = guardar(rol, antes, { marcar: [], desmarcar: [y] })
      const vieja = getEffectiveRolePermissions(rol, nueva.permissions, nueva.deniedPermissions)
      expect([rol, y, permissionListGrants(vieja, y)]).toEqual([rol, y, false])
      for (const q of antes.deniedPermissions) expect([rol, q, permissionListGrants(vieja, q)]).toEqual([rol, q, false])
    }
  })
})

describe('lista exacta: lo que Codex v4-r2 encontró en el código', () => {
  it('🔴 (#2) quitar una casilla a `*:*` deja completos los demás recursos y, del suyo, lo conocido menos ella', () => {
    const despues = guardar(StaffRole.VIEWER, heredada(['*:*']), { marcar: [], desmarcar: ['home:read'] })
    expect(filaConcede(StaffRole.VIEWER, despues, 'home:read')).toBe(false)
    expect(filaConcede(StaffRole.VIEWER, despues, 'financialConnections:manage')).toBe(true)
    expect(filaConcede(StaffRole.VIEWER, despues, 'system:manage')).toBe(true)
    expect(filaConcede(StaffRole.VIEWER, despues, 'menu:algo-del-futuro')).toBe(true)
  })

  it('🔴 (#8, v4-r3 #1) si una versión anterior o un script reescribe una lista exacta, el sello no cuadra y se lee como la escribieron', () => {
    const exacta = guardar(StaffRole.MANAGER, null, { marcar: [], desmarcar: ['reviews:respond'] })
    expect(esListaExacta(exacta)).toBe(true)
    // un script viejo agrega una negación
    const conNegacionVieja = { ...exacta, deniedPermissions: [...exacta.deniedPermissions, 'sale-verifications:approve'] }
    expect(esListaExacta(conNegacionVieja)).toBe(false)
    expect(filaConcede(StaffRole.MANAGER, conNegacionVieja, 'sale-verifications:approve')).toBe(false)
    // un panel viejo reescribe las líneas: se lee con la regla heredada, igual que la versión anterior la leía
    const reescrita = { ...exacta, permissions: ['orders:read'], deniedPermissions: [] }
    expect(efectivosDeFila(StaffRole.MANAGER, reescrita)).toEqual(getEffectiveRolePermissions(StaffRole.MANAGER, ['orders:read'], []))
  })

  it('🔴 (v4-r3 #2) la sombra no bloquea un permiso que la fábrica agregue después', () => {
    const exacta = guardar(StaffRole.MANAGER, null, { marcar: [], desmarcar: ['reviews:respond'] })
    const sombra = exacta.deniedPermissions.find(p => !exacta.decidedPermissions.includes(p))
    if (!sombra) return // nada en la sombra que pueda llegar de fábrica: no hay caso
    expect(filaConcede(StaffRole.MANAGER, exacta, sombra)).toBe(false)
  })
})

describe('lista exacta: lo que Codex v4-r3 encontró', () => {
  it('🔴 (#3) la fábrica abierta no trae comodines: uno que la fábrica agregue mañana no revive una pieza quitada', () => {
    for (const rol of ROLES) expect([rol, fabricaAbierta(rol).filter(p => p.includes('*'))]).toEqual([rol, []])
  })

  it('🔴 (v4-r4 #6) la fábrica abierta trae lo que sólo da su comodín (`orders:delete` del ADMIN)', () => {
    expect(fabricaAbierta(StaffRole.ADMIN)).toContain('orders:delete')
  })

  it('🔴 (#5) apagar «Todos los permisos» deja sólo lo que el editor dejó marcado', () => {
    const despues = guardar(StaffRole.VIEWER, heredada(['*:*']), { marcar: ['orders:read'], desmarcar: ['*:*'] })
    expect(filaConcede(StaffRole.VIEWER, despues, 'orders:read')).toBe(true)
    expect(filaConcede(StaffRole.VIEWER, despues, 'system:manage')).toBe(false)
    expect(filaConcede(StaffRole.VIEWER, despues, 'menu:read')).toBe(false)
  })

  it('🔴 (#4) quitar una casilla quita también su otro nombre (`features:update` ↔ `features:write`)', () => {
    const rol = StaffRole.MANAGER
    expect(filaConcede(rol, null, 'features:write')).toBe(true)
    const despues = guardar(rol, null, { marcar: [], desmarcar: ['features:update'] })
    expect(filaConcede(rol, despues, 'features:update')).toBe(false)
    expect(filaConcede(rol, despues, 'features:write')).toBe(false)
  })
})

/** Generador determinista (mulberry32) para las secuencias de casillas. */
function azar(semilla: number) {
  let a = semilla
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('propiedad: cualquier secuencia de casillas deja lo efectivo == lo marcado', () => {
  it.each(ROLES)('%s', rol => {
    for (let semilla = 1; semilla <= 4; semilla++) {
      const r = azar(semilla * 97 + rol.length)
      let fila: FilaDeRol | null = null
      for (let paso = 0; paso < 40; paso++) {
        const vistas = marcadas(rol, fila)
        const p = CATALOGO[Math.floor(r() * CATALOGO.length)]
        if (vistas.includes(p)) {
          const res = listaExacta(rol, fila, { marcar: [], desmarcar: [p] })
          if ('incluidos' in res) {
            const { permiso, incluidoEn } = res.incluidos[0]
            expect(PERMISSION_DEPENDENCIES[incluidoEn]).toContain(permiso)
            expect(filaConcede(rol, fila, incluidoEn)).toBe(true)
            continue
          }
          if (!res.cambio) throw new Error('desmarcar algo marcado tiene que cambiar algo')
          fila = {
            permissions: res.permissions,
            deniedPermissions: res.deniedPermissions,
            decidedPermissions: res.decidedPermissions,
            exactListSeal: res.exactListSeal,
          }
          // desmarcar UNA casilla sólo cambia ésa (y su otro nombre, si se necesitan entre sí)
          const juntos = [p, ...(PERMISSION_DEPENDENCIES[p] ?? []).filter(q => q !== p && (PERMISSION_DEPENDENCIES[q] ?? []).includes(p))]
          expect([rol, p, marcadas(rol, fila)]).toEqual([rol, p, vistas.filter(q => !juntos.includes(q))])
        } else {
          fila = guardar(rol, fila, { marcar: [p], desmarcar: [] })
          const esperadas = new Set([...vistas, ...cierre(p).filter(q => CATALOGO.includes(q))])
          expect([rol, p, marcadas(rol, fila)]).toEqual([rol, p, CATALOGO.filter(q => esperadas.has(q))])
        }
      }
    }
  })
})
