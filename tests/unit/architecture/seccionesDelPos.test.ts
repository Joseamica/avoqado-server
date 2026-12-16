/**
 * hz:a3cf9914:D28 (bloque 4c): las casillas de navegación «Entrar a Inventario / Transacciones / Caja en el POS».
 *
 * Dirección A del founder (14-dic): casillas nuevas, prendidas SÓLO a quien hoy entra. Hoy el POS decide por puesto
 * (`RoleManager.kt`: Inventario = MANAGER+, Transacciones y Caja = CASHIER+). Esta prueba fija que la fábrica y la migración de
 * las listas guardadas den cada casilla exactamente a esos puestos, y que lo que ya la cubre (su comodín, `*:*`) se mida con el
 * evaluador real y no a ojo.
 */
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, permissionListGrants, resolvePermissions } from '@/lib/permissions'
import { filaConcede, permisosConocidos } from '@/lib/permisosDelRol'
import { DEPENDENCIAS_DEL_EDITOR } from '@/lib/dependenciasDelEditor'

const { MANAGER, ADMIN, OWNER, SUPERADMIN, CASHIER } = StaffRole

/** Quién entra HOY a cada sección del POS (el puesto que pide `RoleManager.kt` en `develop` del 15-dic). */
const QUIEN_ENTRA_HOY: Record<string, StaffRole[]> = {
  'inventory:pos-section': [MANAGER, ADMIN, OWNER, SUPERADMIN],
  'payments:pos-section': [CASHIER, MANAGER, ADMIN, OWNER, SUPERADMIN],
  'cash-drawer:pos-section': [CASHIER, MANAGER, ADMIN, OWNER, SUPERADMIN],
}
const CASILLAS = Object.keys(QUIEN_ENTRA_HOY)

/**
 * Lo que la sección necesita para servir (dependencia visible en el editor, regla 4): leer lo que enseña y, en «Caja», abrir,
 * cerrar y contar la caja (`payments:create`; sin eso la tablet la abría en el aparato y el SERVIDOR la rechazaba, Codex r2 #1).
 */
const REQUIERE: Record<string, string[]> = {
  'inventory:pos-section': ['inventory:read'],
  'payments:pos-section': ['payments:read'],
  'cash-drawer:pos-section': ['payments:read', 'payments:create'],
}

const SQL = readFileSync(join(__dirname, '../../../prisma/migrations/20261215180000_casillas_de_secciones_del_pos/migration.sql'), 'utf8')
const exacta = (lista: string[]) => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: new Date() })
const COMODINES = ['*:*', '*:pos-section', 'inventory:*', 'payments:*', 'cash-drawer:*', '*:read', '*:create']
/** Lo que el evaluador real dice que concede `objetivo` en una lista exacta de un solo permiso. */
const loQueConcede = (objetivo: string) =>
  [...new Set([...permisosConocidos(), ...COMODINES, objetivo])].filter(p => filaConcede(MANAGER, exacta([p]) as any, objetivo)).sort()

/**
 * Lo mismo en un CONJUNTO, como lo recibe el POS: el SERVIDOR le manda `resolvePermissions(conjunto)` (UNA vuelta de dependencias,
 * `resolveStaffVenuePermissions`) y el POS compara nombres y comodines tal cual (`RoleManager.hasVenuePermission`, igual que
 * `permissionListGrants`). Así un conjunto con `inventory:update` ya lee el inventario (Codex r3 #6), pero no se cuenta una
 * segunda vuelta que el POS nunca ve (Codex r4 #3: `evaluatePermissionList` sobre la lista ya resuelta expandía dos veces).
 */
const loQueConcedeEnConjunto = (objetivo: string) =>
  [...new Set([...permisosConocidos(), ...COMODINES, objetivo])]
    .filter(p => permissionListGrants([...resolvePermissions([p])], objetivo))
    .sort()

/** La sentencia de los conjuntos: de `-- conjuntos` al COMMIT. */
const conjuntos = (): string => SQL.slice(SQL.indexOf('-- conjuntos'), SQL.lastIndexOf('COMMIT;'))
/** El CASE de una casilla dentro de la sentencia de los conjuntos. */
const casoDelConjunto = (casilla: string): string => {
  const casos = conjuntos().split('CASE WHEN').slice(1)
  const caso = casos.find(c => c.includes(`THEN '${casilla}' END`))
  if (!caso) throw new Error(`la sentencia de los conjuntos no trae el caso de ${casilla}`)
  return caso
}
/** El bloque de la migración de una casilla: lo que va entre `-- casilla: <nombre>` y la siguiente marca (o el COMMIT). */
const bloque = (casilla: string): string => {
  const desde = SQL.indexOf(`-- casilla: ${casilla}\n`)
  if (desde < 0) throw new Error(`la migración no trae el bloque de ${casilla}`)
  const resto = SQL.slice(desde + 1)
  const hasta = resto.search(/\n-- casilla: |\n-- version: |\n-- conjuntos|\nCOMMIT;/)
  return resto.slice(0, hasta)
}
const listaDe = (texto: string, re: RegExp): string[][] =>
  [...texto.matchAll(re)].map(m => m[1].split(',').map(x => x.trim().replace(/'/g, '')))

describe('casillas de secciones del POS (4c)', () => {
  it.each(CASILLAS)('%s está en el catálogo, bajo su recurso', casilla => {
    const recurso = casilla.split(':')[0]
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE[recurso]).toContain(casilla)
  })

  it.each(CASILLAS)('%s: de fábrica la trae exactamente quien hoy entra', casilla => {
    const conLaCasilla = Object.values(StaffRole).filter(r => filaConcede(r, null, casilla))
    expect([...conLaCasilla].sort()).toEqual([...QUIEN_ENTRA_HOY[casilla]].sort())
  })

  it.each(CASILLAS)('%s: en el editor necesita lo que la sección usa, a la vista', casilla => {
    expect(DEPENDENCIAS_DEL_EDITOR[casilla]).toEqual(REQUIERE[casilla])
  })

  it.each(CASILLAS)('%s: quien hoy entra de fábrica ya lo trae (la dependencia no le quita nada)', casilla => {
    for (const r of QUIEN_ENTRA_HOY[casilla]) for (const d of REQUIERE[casilla]) expect(filaConcede(r, null, d)).toBe(true)
  })

  /**
   * Codex 4c r4 #5 y r5 #3: una guía del bot cuyo PASO lleva a Ventas, Inventario o Caja del POS (ANDROID y WINDOWS) pide la casilla
   * de esa sección, o el paso dice «si tu puesto tiene «<sección>»»; si no, a quien se la quitaron le da pasos a una pantalla que ya
   * no le sale. Cuenta cualquier paso que nombre la pantalla, no sólo el que empieza con ella. «En el panel» es el DASHBOARD: no cuenta.
   */
  describe('guías del bot que llevan a una sección', () => {
    const MANUAL = join(__dirname, '../../../src/assets/mcp-support-manual')
    const SECCION: Record<string, string> = {
      'payments:pos-section': 'Ventas',
      'inventory:pos-section': 'Inventario',
      'cash-drawer:pos-section': 'Caja',
    }
    // Lo que en el texto lleva a la pantalla de cada sección (Codex r6: «corte de caja» y *Cierre del día* son Caja).
    const PANTALLAS: Record<string, string[]> = {
      Ventas: ['*ventas*'],
      Inventario: ['*inventario*'],
      Caja: ['*caja*', 'corte de caja', '*cierre del día*'],
    }
    const guias = ['android', 'windows'].flatMap(app =>
      (readdirSync(join(MANUAL, app), { recursive: true }) as string[]).filter(f => f.endsWith('.md')).map(f => join(MANUAL, app, f)),
    )
    // Cualquier renglón (paso, problema frecuente o sin internet) que lleve a la pantalla nombra la casilla entre comillas
    // («si tu puesto tiene «Caja»», o su nombre completo) en ese mismo renglón (Codex r6).
    const pasosSinAviso = (texto: string, seccion: string) =>
      texto
        .split('\n')
        .filter(l => PANTALLAS[seccion].some(p => l.toLowerCase().includes(p)))
        .filter(l => !l.includes(`«${seccion}»`) && !l.includes('en el panel'))

    it('hay guías que revisar', () => expect(guias.length).toBeGreaterThan(50))

    it.each(Object.keys(SECCION))('%s: toda guía que lleva a la sección la pide o avisa en ese renglón', casilla => {
      const sinCasilla = guias.filter(g => {
        const texto = readFileSync(g, 'utf8')
        const cabecera = texto.slice(0, texto.indexOf('\n---', 4))
        return pasosSinAviso(texto, SECCION[casilla]).length > 0 && !cabecera.includes(`- ${casilla}`)
      })
      expect(sinCasilla.map(g => g.slice(MANUAL.length + 1))).toEqual([])
    })

    it('regresión: la prueba ve un paso que nombra la pantalla a media línea (Codex r5 #3)', () => {
      expect(pasosSinAviso('2. Para contar, entra a *Inventario*: ahí todo funciona.', 'Inventario')).toHaveLength(1)
      expect(pasosSinAviso('2. Si tu puesto tiene «Inventario», entra a *Inventario*.', 'Inventario')).toHaveLength(0)
      expect(pasosSinAviso('4. Avísale a un gerente: lo resuelve en el panel, en *Ventas*.', 'Ventas')).toHaveLength(0)
    })

    it('regresión: también los renglones que no son pasos, y el corte de caja cuenta como Caja (Codex r6)', () => {
      expect(pasosSinAviso('- Si no lo ves, sal a otra pestaña (por ejemplo *Ventas*).', 'Ventas')).toHaveLength(1)
      expect(pasosSinAviso('4. En el corte de caja salen *Ventas en efectivo*.', 'Caja')).toHaveLength(1)
      expect(pasosSinAviso('4. Si tu puesto tiene «Caja», en el corte de caja salen *Ventas en efectivo*.', 'Caja')).toHaveLength(0)
      expect(pasosSinAviso('- *Ventas* sale a quien su puesto le da «Entrar a «Ventas» en el punto de venta».', 'Ventas')).toHaveLength(0)
    })
  })

  describe('migración de las listas guardadas', () => {
    it('aparta las dos tablas y es una sola transacción', () => {
      expect(SQL).toMatch(/BEGIN;\nLOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE;\nLOCK TABLE "PermissionSet" IN EXCLUSIVE MODE;/)
      expect(SQL.trim().endsWith('COMMIT;')).toBe(true)
    })

    it.each(CASILLAS)('%s: a las filas de los puestos que hoy entran, y a nadie más', casilla => {
      const b = bloque(casilla)
      const puestos = listaDe(b, /role IN \(([^)]+)\)/g)
      expect(puestos).toHaveLength(1)
      expect([...puestos[0]].sort()).toEqual([...QUIEN_ENTRA_HOY[casilla]].sort())
      expect(b).toContain(`array_append("exactPermissions", '${casilla}')`)
    })

    it.each(CASILLAS)('%s: lo que ya la cubre es exactamente lo que el evaluador real dice que la concede', casilla => {
      const esperado = loQueConcede(casilla)
      const deLaFila = listaDe(bloque(casilla), /NOT \("exactPermissions" && ARRAY\[([^\]]+)\]::TEXT\[\]\)/g)
      const delConjunto = listaDe(casoDelConjunto(casilla), /NOT \(ps\.permissions && ARRAY\[([^\]]+)\]::TEXT\[\]\)/g)
      expect(deLaFila).toHaveLength(1)
      expect(delConjunto).toHaveLength(1)
      for (const e of [...deLaFila, ...delConjunto]) expect([...e].sort()).toEqual(esperado)
      // Y en un conjunto (lista con dependencias) lo mismo: ninguna dependencia regala la casilla.
      expect(loQueConcedeEnConjunto(casilla)).toEqual(esperado)
    })

    it.each(CASILLAS)('%s: sólo a la lista que ya trae lo que la sección necesita (Codex r2 #1, r3 #6)', casilla => {
      const deLaFila = listaDe(bloque(casilla), /AND "exactPermissions" && ARRAY\[([^\]]+)\]::TEXT\[\]/g)
      expect(deLaFila.map(e => [...e].sort())).toEqual(REQUIERE[casilla].map(loQueConcede))
      // Un conjunto ya concede lo que sus permisos implican: con `inventory:update` lee el inventario (Codex r3 #6).
      const delConjunto = listaDe(casoDelConjunto(casilla), /AND ps\.permissions && ARRAY\[([^\]]+)\]::TEXT\[\]/g)
      expect(delConjunto.map(e => [...e].sort())).toEqual(REQUIERE[casilla].map(loQueConcedeEnConjunto))
    })

    it('Codex r3 #6: un conjunto con «cambiar inventario» y «procesar pagos» ya lee los dos, y la migración lo cuenta', () => {
      const conjunto = [...resolvePermissions(['inventory:update', 'payments:create'])]
      expect(permissionListGrants(conjunto, 'inventory:read')).toBe(true)
      expect(permissionListGrants(conjunto, 'payments:read')).toBe(true)
      expect(loQueConcedeEnConjunto('inventory:read')).toContain('inventory:update')
      expect(loQueConcedeEnConjunto('payments:read')).toContain('payments:create')
    })

    it('Codex r4 #3: lo que la migración cuenta como «ya lo trae» es lo que el POS ve, sin una segunda vuelta de dependencias', () => {
      for (const casilla of CASILLAS)
        for (const req of REQUIERE[casilla])
          for (const p of loQueConcedeEnConjunto(req)) expect(permissionListGrants([...resolvePermissions([p])], req)).toBe(true)
      // «Cancelar vales» sin «Procesar pagos»: el POS no recibe `payments:create`, así que la migración no le marca «Caja».
      expect(loQueConcedeEnConjunto('payments:create')).not.toContain('area-tickets:cancel')
    })

    it('conjuntos: una sola sentencia para las tres casillas, sólo con personas activas y sólo si TODAS entran hoy', () => {
      const c = conjuntos()
      // Codex r2 #7: una sentencia = una foto de quién usa cada conjunto; las tres casillas no pueden leer miembros distintos.
      expect(c.match(/UPDATE "PermissionSet"/g)).toHaveLength(1)
      expect(SQL.match(/UPDATE "PermissionSet"/g)).toHaveLength(1)
      // Codex r2 #6: una baja no cuenta.
      expect(c).toContain('WHERE sv."permissionSetId" IS NOT NULL AND sv.active')
      // Codex r3 #5: una cuenta apagada en toda la plataforma (`Staff.active`) tampoco cuenta, aunque su sucursal siga activa.
      expect(c).toMatch(/JOIN "Staff" s ON s\.id = sv\."staffId" AND s\.active/)
      // Codex r1 #11: un conjunto REEMPLAZA la lista del puesto: sólo lo recibe si todos los que lo usan entran hoy.
      const grupos = listaDe(c, /bool_and\(sv\.role IN \(([^)]+)\)\) AS/g)
      expect(grupos.map(g => [...g].sort())).toEqual([
        [...QUIEN_ENTRA_HOY['inventory:pos-section']].sort(),
        [...QUIEN_ENTRA_HOY['payments:pos-section']].sort(),
      ])
      expect(casoDelConjunto('inventory:pos-section')).toMatch(/^\s*m\.gerentes\n/)
      expect(casoDelConjunto('payments:pos-section')).toMatch(/^\s*m\.cajeros\n/)
      expect(casoDelConjunto('cash-drawer:pos-section')).toMatch(/^\s*m\.cajeros\n/)
      expect(c).toContain('cardinality(n.agregar) > 0')
    })

    it('la hora de la escritura es la real, no la del inicio de la transacción (Codex r2 #7)', () => {
      expect(SQL).not.toMatch(/\bNOW\(\)/)
      expect(SQL.match(/"updatedAt" = \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)/g)).toHaveLength(5)
    })

    it('sólo toca listas exactas (la base ya no admite heredadas desde la fase 3c)', () => {
      const updates = SQL.match(/UPDATE "VenueRolePermission"[\s\S]*?;/g) ?? []
      expect(updates).toHaveLength(4)
      for (const u of updates) expect(u).toContain('"exactSince" IS NOT NULL')
    })

    it('Codex r4 #1: los puestos que un comodín ya cubre también cambian de fecha, así un editor abierto antes recibe el 409', () => {
      const desde = SQL.indexOf('-- version: ')
      const v = SQL.slice(desde, SQL.indexOf('-- conjuntos', desde))
      expect(v).toMatch(/UPDATE "VenueRolePermission"\nSET "updatedAt" = \(clock_timestamp\(\) AT TIME ZONE 'UTC'\)\nWHERE/)
      expect(v).not.toContain('exactPermissions" = ')
      // Cubre todo lo que la migración NO toca por estar cubierto por un comodín de la casilla.
      const comodines = listaDe(v, /"exactPermissions" && ARRAY\[([^\]]+)\]::TEXT\[\]/g)[0]
      for (const casilla of CASILLAS)
        for (const p of loQueConcede(casilla).filter(x => x.includes('*') && x !== '*:read' && x !== '*:create'))
          expect(comodines).toContain(p)
    })
  })
})
