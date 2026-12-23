/**
 * hz:58b9ff48:D1: «Enviar comandos masivos», «Programar comandos» y «Gestionar geovallas» no daban acceso. Las casillas guardan
 * `tpv:command:bulk/schedule/geofence`, pero sus rutas pedían `tpv-commands:bulk/schedule/geofence/read`, nombres sin casilla que
 * un conjunto no puede guardar (403 con la casilla marcada; «Completo» salía «Personalizado: le faltan 3»). Regla 1 de
 * `permissions-policy.md`: la ruta pide el nombre de su casilla. Se lee del router REAL de Express, sin mocks ni DB.
 * Medido en producción el 18-dic: 0 filas con `tpv-commands:*` (puestos y conjuntos) y 0 usos de las tres funciones; nadie pierde acceso.
 */
import { StaffRole } from '@prisma/client'
import dashboardRouter from '@/routes/dashboard.routes'
import { getAllIndividualPermissions, hasPermission } from '@/lib/permissions'
import { DEPENDENCIAS_DEL_EDITOR, loQueNecesita } from '@/lib/dependenciasDelEditor'
import { filaConcede, PERMISOS_FUERA_DEL_CATALOGO, type FilaDeRol } from '@/lib/permisosDelRol'

function permisosDeLaRuta(method: string, routePath: string): string[] {
  for (const layer of (dashboardRouter as any).stack ?? []) {
    if (!layer.route || layer.route.path !== routePath) continue
    const capas: any[] = layer.route.stack ?? []
    if (!capas.some(c => c.method === method)) continue
    return capas.flatMap(c => {
      const h = c.handle as any
      return typeof h?.requiredPermission === 'string'
        ? [h.requiredPermission]
        : Array.isArray(h?.requiredPermissions)
          ? h.requiredPermissions
          : []
    })
  }
  throw new Error(`No existe la ruta ${method.toUpperCase()} ${routePath}`)
}

const exacta = (lista: string[]): FilaDeRol => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: new Date() })
const base = '/venues/:venueId/tpv-commands'

const RUTAS: Array<[string, string, string]> = [
  ['post', `${base}/bulk`, 'tpv:command:bulk'],
  ['get', `${base}/bulk-operations`, 'tpv:command:bulk'],
  ['get', `${base}/bulk-operations/:operationId`, 'tpv:command:bulk'],
  ['post', `${base}/scheduled`, 'tpv:command:schedule'],
  ['get', `${base}/scheduled`, 'tpv:command:schedule'],
  ['get', `${base}/scheduled/:scheduleId`, 'tpv:command:schedule'],
  ['put', `${base}/scheduled/:scheduleId`, 'tpv:command:schedule'],
  ['delete', `${base}/scheduled/:scheduleId`, 'tpv:command:schedule'],
  ['post', `${base}/geofence`, 'tpv:command:geofence'],
  ['get', `${base}/geofence`, 'tpv:command:geofence'],
  ['get', `${base}/geofence/:ruleId`, 'tpv:command:geofence'],
  ['put', `${base}/geofence/:ruleId`, 'tpv:command:geofence'],
  ['delete', `${base}/geofence/:ruleId`, 'tpv:command:geofence'],
]

describe('Comandos masivos, programados y geovallas piden el nombre de su casilla (hz:58b9ff48:D1)', () => {
  // Y también «Enviar comandos remotos» (tpv:command): en lote, programado o por geovalla nunca se manda más que con un comando suelto.
  it.each(RUTAS)('🔴 %s %s pide %s y tpv:command, en un solo guardia', (method, ruta, casilla) => {
    expect(permisosDeLaRuta(method, ruta)).toEqual([casilla, 'tpv:command'])
  })

  it('«Enviar comandos masivos» es casilla del editor (la puede guardar un puesto y un conjunto)', () => {
    expect(getAllIndividualPermissions()).toContain('tpv:command:bulk')
  })

  // hz:30cef9bc:D1 (18-dic-2026): programar y geovallas no tienen pantalla ni nada que ejecute sus reglas. Sin casilla hasta que
  // existan: el dueño no ve una opción que no hace nada. Sus nombres siguen conocidos (regla 5) y sólo llegan por comodín.
  it.each(['tpv:command:schedule', 'tpv:command:geofence'])('«%s» ya no es casilla, sigue conocido y sin dependencias del editor', p => {
    expect(getAllIndividualPermissions()).not.toContain(p)
    expect(PERMISOS_FUERA_DEL_CATALOGO).toContain(p)
    expect(DEPENDENCIAS_DEL_EDITOR[p]).toBeUndefined()
  })

  it.each(['tpv:command:bulk'])('marcar «%s» arrastra en el editor lo que su ruta pide; con eso pasa, sin la casilla no', casilla => {
    expect(loQueNecesita(casilla).sort()).toEqual(['tpv:command', 'tpv:read'])
    const lista = [casilla, ...loQueNecesita(casilla)]
    expect([casilla, 'tpv:command'].every(p => filaConcede(StaffRole.MANAGER, exacta(lista), p))).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, exacta(['tpv:read', 'tpv:command']), casilla)).toBe(false)
  })

  it('de fábrica: el ADMIN (tpv:*) las tiene y el GERENTE no, como dice el catálogo («ADMIN+»)', () => {
    for (const p of ['tpv:command:bulk', 'tpv:command:schedule', 'tpv:command:geofence']) {
      expect(hasPermission(StaffRole.ADMIN, null, p)).toBe(true)
      expect(hasPermission(StaffRole.MANAGER, null, p)).toBe(false)
    }
  })
})

describe('las listas no las tapa «ver un comando» (hz:58b9ff48:D1)', () => {
  // Express usa la primera ruta que casa: si GET /tpv-commands/:commandId va antes, `scheduled` y `geofence` se leen como el id
  // de un comando y sus listas contestan «Command scheduled not found».
  const posicion = (ruta: string) =>
    ((dashboardRouter as any).stack as any[]).findIndex(l => l.route?.path === ruta && l.route.stack.some((c: any) => c.method === 'get'))

  it.each([`${base}/bulk-operations`, `${base}/scheduled`, `${base}/geofence`, `${base}/history`])(
    'GET %s se registra antes que GET /tpv-commands/:commandId',
    ruta => {
      expect(posicion(ruta)).toBeGreaterThanOrEqual(0)
      expect(posicion(ruta)).toBeLessThan(posicion(`${base}/:commandId`))
    },
  )
})

describe('mapa del editor: una casilla sólo necesita casillas', () => {
  // Lo que no es casilla no se ve en el editor ni lo guarda un conjunto: la casilla que lo necesita no puede quedar completa.
  it('🔴 ninguna dependencia apunta a un permiso sin casilla', () => {
    const casillas = new Set(getAllIndividualPermissions())
    const sinCasilla = Object.entries(DEPENDENCIAS_DEL_EDITOR).flatMap(([de, a]) =>
      a.filter(p => !casillas.has(p)).map(p => `${de} → ${p}`),
    )
    expect(sinCasilla).toEqual([])
  })
})
