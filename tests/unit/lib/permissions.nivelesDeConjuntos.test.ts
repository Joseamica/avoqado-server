import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  INDIVIDUAL_PERMISSIONS_BY_RESOURCE,
  PERMISSION_DEPENDENCIES,
  expandWildcards,
  getEffectiveRolePermissions,
  hasPermission,
  permissionListGrants,
  ungrantablePermissions,
} from '@/lib/permissions'

/**
 * «Crear Conjunto» de permisos: los tres niveles del panel se pueden guardar (hz:e255fb63:D8).
 *
 * Los niveles del panel son la fábrica de CAJERO («Estándar»), GERENTE («Mejorado») y ADMINISTRADOR («Completo»). El
 * candado de conjuntos (`ungrantablePermissions`) compara cada permiso contra la fábrica de quien crea, y los comodines al
 * pie de la letra. Dos huecos de fábrica tumbaban los tres niveles con un 403:
 *   · `tpv-payments:pay-later` lo traían mesero, cajero y gerente, pero no ADMIN ni OWNER;
 *   · `serialized-inventory:*` lo traía ADMIN como comodín y OWNER como sus piezas sueltas.
 * Se cerraron los huecos de fábrica con comodines (`tpv-payments:*` en los dos, `serialized-inventory:*` en OWNER); el
 * candado y el evaluador no se tocaron.
 */
const PAGAR_DESPUES = 'tpv-payments:pay-later'
const COBROS_TPV = 'tpv-payments:*'
const SERIALIZADO = 'serialized-inventory:*'
const ARRIBA = [StaffRole.ADMIN, StaffRole.OWNER] as const

// Lo que el generador del panel deja fuera a propósito (veto de la vertical a la medida):
// `avoqado-web-dashboard/scripts/regenerar-permisos-de-fabrica.mjs`, RECURSOS_EXCLUIDOS y PERMISOS_EXCLUIDOS.
const RECURSOS_EXCLUIDOS = new Set(['sim-custody', 'tpv-sim-custody'])
const PERMISOS_EXCLUIDOS = new Set(['serialized-inventory:change-category'])
const nivelDelPanel = (rol: StaffRole) =>
  DEFAULT_PERMISSIONS[rol].filter(p => !RECURSOS_EXCLUIDOS.has(p.split(':')[0]) && !PERMISOS_EXCLUIDOS.has(p))

const NIVELES = [
  ['Estándar', StaffRole.CASHIER],
  ['Mejorado', StaffRole.MANAGER],
  ['Completo', StaffRole.ADMIN],
] as const

// Todo nombre concreto que el servidor conoce: con esto se mide «qué concede» una lista, comodines incluidos.
const CATALOGO = Array.from(
  new Set([
    ...Object.keys(PERMISSION_DEPENDENCIES),
    ...Object.values(PERMISSION_DEPENDENCIES).flat(),
    ...Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE).flat(),
    ...Object.values(DEFAULT_PERMISSIONS).flat(),
  ]),
)
  .filter(p => !p.includes('*'))
  .sort()
const concede = (lista: string[]) => {
  const conjunto = new Set(lista)
  return CATALOGO.filter(p => permissionListGrants(conjunto, p))
}
const menos = (a: string[], b: string[]) => a.filter(p => !b.includes(p)).sort()

// La fábrica de ANTES del arreglo: la de hoy sin los dos comodines que se agregaron. Sólo para comparar.
const HOY = { admin: DEFAULT_PERMISSIONS[StaffRole.ADMIN], owner: DEFAULT_PERMISSIONS[StaffRole.OWNER] }
const ANTES = { admin: HOY.admin.filter(p => p !== COBROS_TPV), owner: HOY.owner.filter(p => p !== COBROS_TPV && p !== SERIALIZADO) }
function conLaFabricaDeAntes<T>(medir: () => T): T {
  DEFAULT_PERMISSIONS[StaffRole.ADMIN] = ANTES.admin
  DEFAULT_PERMISSIONS[StaffRole.OWNER] = ANTES.owner
  try {
    return medir()
  } finally {
    DEFAULT_PERMISSIONS[StaffRole.ADMIN] = HOY.admin
    DEFAULT_PERMISSIONS[StaffRole.OWNER] = HOY.owner
  }
}

/**
 * La regla de la migración `*_pagar_despues_no_revive`: quien ya tenía quitada una pieza de `tpv-payments` queda sin «pagar
 * después», salvo que su negocio ya se lo hubiera dado a mano (`dados` = lo que la fila agrega).
 */
const YA_LO_DABA = [PAGAR_DESPUES, COBROS_TPV, '*:*']
function migrar(quitados: string[], dados: string[] = []): string[] {
  const abreElComodin = quitados.some(p => p.startsWith('tpv-payments:'))
  const seRespeta = quitados.includes(PAGAR_DESPUES) || dados.some(p => YA_LO_DABA.includes(p))
  return abreElComodin && !seRespeta ? [...quitados, PAGAR_DESPUES] : quitados
}

describe('«Crear Conjunto»: el candado deja guardar los tres niveles del panel', () => {
  describe.each(ARRIBA)('quien crea es %s', rol => {
    it.each(NIVELES)('🔴 «%s» (la fábrica de %s, como la arma el panel) no trae nada que no pueda otorgar', (_nivel, base) => {
      expect(ungrantablePermissions(rol, nivelDelPanel(base))).toEqual([])
    })
  })

  it('la fábrica escribe los dos recursos igual en ADMIN y OWNER: con comodín, y nadie pierde sus piezas sueltas', () => {
    for (const rol of ARRIBA) {
      expect(DEFAULT_PERMISSIONS[rol]).toEqual(expect.arrayContaining([COBROS_TPV, SERIALIZADO, 'tpv-payments:send-receipt']))
    }
    expect(DEFAULT_PERMISSIONS[StaffRole.OWNER]).toEqual(
      expect.arrayContaining(['serialized-inventory:sell', 'serialized-inventory:create', 'serialized-inventory:change-category']),
    )
  })
})

describe('ADMIN y OWNER no ganan ninguna capacidad: lo efectivo antes y después', () => {
  describe.each(ARRIBA)('%s', rol => {
    const despues = getEffectiveRolePermissions(rol, null)
    const antes = conLaFabricaDeAntes(() => getEffectiveRolePermissions(rol, null))

    it('🔴 lo que CONCEDE sólo cambia en `tpv-payments:pay-later`, y no pierde nada', () => {
      expect(menos(concede(despues), concede(antes))).toEqual([PAGAR_DESPUES])
      expect(menos(concede(antes), concede(despues))).toEqual([])
    })

    it('la lista sólo gana los comodines, que no abren nada más que «pagar después»', () => {
      expect(menos(despues, antes)).toEqual(rol === StaffRole.OWNER ? [SERIALIZADO, COBROS_TPV] : [COBROS_TPV])
      expect(menos(antes, despues)).toEqual([])
      // Ni las piezas de `serialized-inventory` (el dueño ya las tenía todas) ni `send-receipt` son nuevas.
      const piezas = expandWildcards([SERIALIZADO, COBROS_TPV]).filter(p => p !== PAGAR_DESPUES)
      expect(piezas).toEqual(expect.arrayContaining(['serialized-inventory:sell', 'tpv-payments:send-receipt']))
      for (const pieza of piezas) expect(permissionListGrants(antes, pieza)).toBe(true)
    })

    it('lo que `pay-later` implica ya lo tenía: por eso el permiso no le abre nada', () => {
      const implicados = PERMISSION_DEPENDENCIES[PAGAR_DESPUES].filter(p => p !== PAGAR_DESPUES).sort()
      expect(implicados).toEqual(['customers:read', 'orders:create', 'orders:read', 'payments:create'])
      for (const p of implicados) expect(permissionListGrants(antes, p)).toBe(true)
    })
  })
})

/**
 * 🔴 Lo que un negocio le QUITÓ a su Administrador o Dueño no revive, y lo que conservaba no se pierde.
 *
 * Por qué comodín y no el nombre: `tpv-payments:pay-later` escrito tal cual mete a la lista resuelta lo que implica
 * (`orders:create`, `payments:create`), y `orders:create` implica a su vez «Cotizar» (`estimates:create`): al rol que lo
 * tenía quitado le revivía, y ninguna migración lo evitaba. Un comodín no arrastra dependencias. Sólo se abre si el negocio
 * quita una pieza de `tpv-payments`; ahí la migración le deja quitado también «pagar después».
 *
 * Los patrones: cada permiso solo, cada módulo entero, cada pieza de `tpv-payments` con cada otro permiso, y los pares de
 * la familia de «pagar después» (lo que implica y lo que implican ésos).
 */
describe('con permisos quitados por el negocio, lo efectivo es el de antes (salvo «pagar después»)', () => {
  const FAMILIA = [
    'orders:read',
    'orders:create',
    'customers:read',
    'payments:create',
    'estimates:create',
    'products:read',
    'menu:read',
    'inventory:read',
    'payments:read',
  ]
  const PATRONES: string[][] = [
    ...CATALOGO.map(p => [p]),
    ...Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE),
    ...INDIVIDUAL_PERMISSIONS_BY_RESOURCE['tpv-payments'].flatMap(pieza => CATALOGO.filter(p => p !== pieza).map(p => [pieza, p])),
    ...FAMILIA.flatMap((a, i) => FAMILIA.slice(i + 1).map(b => [a, b])),
  ]

  it('los patrones cubren lo que abre el comodín nuevo', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['tpv-payments'].sort()).toEqual([PAGAR_DESPUES, 'tpv-payments:send-receipt'])
    expect(PATRONES.length).toBeGreaterThan(900)
  })

  it.each(ARRIBA)(
    '🔴 %s: nada revive y nada se pierde en ningún patrón',
    rol => {
      const cambian: string[] = []
      for (const quitados of PATRONES) {
        const antes = conLaFabricaDeAntes(() => concede(getEffectiveRolePermissions(rol, null, quitados)))
        const migrados = migrar(quitados)
        const despues = concede(getEffectiveRolePermissions(rol, null, migrados))
        const esperado = migrados.includes(PAGAR_DESPUES) ? antes : [...antes, PAGAR_DESPUES].sort()
        const revive = menos(despues, esperado)
        const pierde = menos(esperado, despues)
        if (revive.length || pierde.length) cambian.push(`quitar [${quitados}] ⇒ revive [${revive}] · pierde [${pierde}]`)
      }
      expect(cambian).toEqual([])
      // ~2,000 evaluaciones: un par de segundos, pero con la máquina cargada se acercaba al tope general de 30 s.
    },
    120000,
  )

  it.each(ARRIBA)('🔴 %s con `send-receipt` y `payments:create` quitados: tras la migración `payments:create` sigue quitado', rol => {
    const fila = ['tpv-payments:send-receipt', 'payments:create']
    expect(conLaFabricaDeAntes(() => hasPermission(rol, null, 'payments:create', fila))).toBe(false)
    expect(migrar(fila)).toEqual([...fila, PAGAR_DESPUES])
    expect(hasPermission(rol, null, 'payments:create', migrar(fila))).toBe(false)
    // Sin la migración habría revivido: al abrirse el comodín entra «pagar después», que implica cobrar. Por eso existe.
    expect(hasPermission(rol, null, 'payments:create', fila)).toBe(true)
  })

  it.each(ARRIBA)('%s al que su negocio ya le había dado «pagar después» a mano: la fila no se toca y concede lo mismo', rol => {
    const fila = ['tpv-payments:send-receipt', 'payments:create']
    for (const dados of YA_LO_DABA.map(p => [p])) {
      expect(migrar(fila, dados)).toEqual(fila)
      const antes = conLaFabricaDeAntes(() => concede(getEffectiveRolePermissions(rol, dados, fila)))
      expect(concede(getEffectiveRolePermissions(rol, dados, fila))).toEqual(antes)
    }
  })

  it.each(ARRIBA)('%s con sólo `payments:create` quitado: el comodín no se abre y sigue quitado sin migrar nada', rol => {
    expect(migrar(['payments:create'])).toEqual(['payments:create'])
    expect(hasPermission(rol, null, 'payments:create', ['payments:create'])).toBe(false)
    expect(hasPermission(rol, null, 'estimates:create', ['estimates:create'])).toBe(false)
  })
})

describe('regresión: el candado sigue rechazando lo de siempre', () => {
  it('un ADMIN no otorga `*:*`, ni lo que sólo es del dueño, ni un permiso que no existe', () => {
    const deMas = ['*:*', 'commissions:payout', 'tpv-factory-reset:execute', 'venue-crypto:manage', 'nonexistent:superpower']
    expect(ungrantablePermissions(StaffRole.ADMIN, [...nivelDelPanel(StaffRole.ADMIN), ...deMas])).toEqual(deMas)
  })

  it('un OWNER no otorga `*:*` ni lo que sólo es de SUPERADMIN', () => {
    const deMas = ['*:*', 'delivery-channels:connect', 'system:manage']
    expect(ungrantablePermissions(StaffRole.OWNER, [...nivelDelPanel(StaffRole.ADMIN), ...deMas])).toEqual(deMas)
  })

  it('un comodín que su rol no trae escrito sigue sin poder otorgarse (se compara al pie de la letra)', () => {
    expect(ungrantablePermissions(StaffRole.MANAGER, [COBROS_TPV, SERIALIZADO])).toEqual([COBROS_TPV, SERIALIZADO])
    expect(ungrantablePermissions(StaffRole.ADMIN, ['commissions:*'])).toEqual(['commissions:*'])
  })

  it('gerente y cajero no pueden otorgar el nivel de arriba', () => {
    expect(ungrantablePermissions(StaffRole.MANAGER, nivelDelPanel(StaffRole.ADMIN)).length).toBeGreaterThan(0)
    expect(ungrantablePermissions(StaffRole.CASHIER, nivelDelPanel(StaffRole.MANAGER)).length).toBeGreaterThan(0)
  })

  it('los roles de abajo conservan «pagar después» con su nombre, como estaba', () => {
    for (const rol of [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.MANAGER]) {
      expect(DEFAULT_PERMISSIONS[rol]).toContain(PAGAR_DESPUES)
      expect(DEFAULT_PERMISSIONS[rol]).not.toContain(COBROS_TPV)
    }
  })
})
