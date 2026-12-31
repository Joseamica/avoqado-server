/**
 * 🔴 El LECTOR ÚNICO de `VenueRolePermission` (tarjeta hz:e255fb63:D3).
 *
 * Cada puesto tiene UNA lista: la de su fila o, sin fila, la de fábrica. Nadie lee la tabla ni su lista por fuera de `src/lib/permisosDelRol.ts`: se lee con `SELECT_FILA_DE_ROL` y se evalúa
 * con `efectivosDeFila`/`filaConcede`. Esta prueba falla si alguien se lo salta.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { PERMISOS_FUERA_DEL_CATALOGO, esPermisoConocido } from '@/lib/permisosDelRol'
import { getAllIndividualPermissions, getAllValidPermissions } from '@/lib/permissions'

const RAIZ = join(__dirname, '../../..')

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' ? [] : archivos(ruta)
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}
const FUENTES = [...archivos('src'), ...archivos('scripts')].map(f => ({ f, texto: readFileSync(join(RAIZ, f), 'utf8') }))
/** El texto sin comentarios (los comentarios pueden nombrar las columnas para explicarlas). */
const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Quienes escriben la tabla o la copian entera: pueden ver sus columnas. */
const ESCRITORES = new Set([
  'src/lib/permisosDelRol.ts',
  'src/lib/permissions.ts',
  'src/services/dashboard/rolePermission.service.ts',
  'src/controllers/dashboard/rolePermission.controller.ts',
  'src/services/organization-dashboard/venueDuplication.service.ts',
  // borra las filas al borrar la sucursal (nadie más escribe una sucursal que se está borrando)
  'src/services/dashboard/venue.dashboard.service.ts',
])

/** Una migración que cambia los permisos de un rol sin decir qué pasa con las listas exactas (sólo cuenta el SQL, no los comentarios). */
function olvidaLaListaExacta(sql: string): boolean {
  // Un `SET DEFAULT` no toca ninguna fila.
  const limpio = sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '')
    .replace(/ALTER COLUMN "\w+" SET DEFAULT [^,;]+/g, '')
  return (
    /VenueRolePermission/.test(limpio) &&
    (/"(deniedPermissions|permissions)"/.test(limpio) || /\b(deniedPermissions|permissions)\s*=/.test(limpio)) &&
    !/"?exactPermissions"?/.test(limpio)
  )
}
function migracionesQueOlvidanLaListaExacta(): string[] {
  const dir = join(RAIZ, 'prisma/migrations')
  return readdirSync(dir)
    .filter(m => m > '20261202120000')
    .filter(m => {
      try {
        return olvidaLaListaExacta(readFileSync(join(dir, m, 'migration.sql'), 'utf8'))
      } catch {
        return false
      }
    })
}

/** Regla 2 de permissions-policy.md: lo que pide un candado tiene casilla en el editor o está declarado «fuera del catálogo». */
const CASILLAS = new Set(getAllIndividualPermissions())
const enCasillaOFuera = (p: string) => CASILLAS.has(p) || (PERMISOS_FUERA_DEL_CATALOGO as readonly string[]).includes(p)

/** Constantes del archivo que recibe un candado (`checkPermission(PERMISO)`) y cuyo valor no tiene casilla ni está «fuera». */
function constantesDeCandadosSinCasilla(texto: string): string[] {
  const constantes = new Map(
    [...texto.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*(?::\s*[\w<>[\]|' ]+)?=\s*'([^']+)'/g)].map(m => [m[1], m[2]] as const),
  )
  return [
    ...texto.matchAll(
      /\b(?:checkPermission|checkAnyPermission|checkAllPermissions|checkTodosLosPermisos|requirePermission|gate)\s*\(\s*([A-Za-z_$][\w$]*)\s*[,)]/g,
    ),
  ]
    .map(m => [m[1], constantes.get(m[1])] as const)
    .filter(([, valor]) => valor !== undefined && !enCasillaOFuera(valor))
    .map(([nombre, valor]) => `${nombre} = '${valor}'`)
}

describe('lector único de VenueRolePermission', () => {
  it('toda lectura de la tabla pide SELECT_FILA_DE_ROL, también por desestructuración', () => {
    const malas = FUENTES.filter(({ f }) => !ESCRITORES.has(f)).flatMap(({ f, texto }) => {
      const limpio = sinComentarios(texto)
      return [...limpio.matchAll(/venueRolePermission\.(findUnique|findFirst|findMany|findUniqueOrThrow|findFirstOrThrow)\(/g)]
        .filter(m => !limpio.slice(m.index!, m.index! + 400).includes('SELECT_FILA_DE_ROL'))
        .map(m => `${f}: ${m[0]}`)
    })
    expect(malas).toEqual([])
  })

  it('nadie fuera del lector y de quienes escriben menciona `exactPermissions`', () => {
    const malas = FUENTES.filter(({ f, texto }) => !ESCRITORES.has(f) && /\bexactPermissions\b/.test(sinComentarios(texto))).map(
      ({ f }) => f,
    )
    expect(malas).toEqual([])
  })

  // Fase 6, paso 1 (hz:a3cf9914:D29): el paso 2 borra las columnas viejas. Mientras alguien las nombre, borrarlas tumba a la versión
  // que sigue corriendo durante el despliegue.
  it('🔴 nadie nombra las columnas viejas, salvo los dos campos que el panel sigue leyendo en la respuesta', () => {
    const RESPUESTA_DEL_PANEL = new Set([
      'src/services/dashboard/rolePermission.service.ts',
      'src/controllers/dashboard/rolePermission.controller.ts',
    ])
    const nombran = FUENTES.filter(({ texto }) => /\b(deniedPermissions|exactSince)\b/.test(sinComentarios(texto))).map(({ f }) => f)
    expect(nombran.filter(f => !RESPUESTA_DEL_PANEL.has(f))).toEqual([])
    const servicio = sinComentarios(FUENTES.find(({ f }) => f === 'src/services/dashboard/rolePermission.service.ts')!.texto)
    // En el servicio sólo salen con un valor propio: nunca se leen de la fila ni se escriben en la tabla.
    expect([...new Set(servicio.match(/\b(deniedPermissions|exactSince)\b[^,]*/g))]).toEqual([
      'deniedPermissions: [] as string[]',
      'exactSince: fila.updatedAt',
    ])
    expect(/\.(deniedPermissions|exactSince)\b/.test(servicio)).toBe(false)
  })

  it('🔴 el esquema no se las da a Prisma (`@ignore`) y la base las llena sola (`@default`)', () => {
    const esquema = readFileSync(join(RAIZ, 'prisma/schema.prisma'), 'utf8')
    const modelo = esquema.match(/^model VenueRolePermission \{[\s\S]*?^\}/m)![0]
    for (const columna of ['permissions', 'deniedPermissions', 'exactSince']) {
      const linea = modelo.split('\n').find(l => new RegExp(`^\\s+${columna}\\s`).test(l))
      expect(linea).toMatch(/@default\(.*\).*@ignore/)
    }
  })

  it('🔴 no vuelve un segundo cálculo de permisos', () => {
    const BORRADOS =
      /\b(PERMISSION_DEPENDENCIES|IMPLICADOS_TAMBIEN_POR_COMODIN|resolvePermissions|getEffectiveRolePermissions|concedeConDependencias|esListaExacta|filaComoListaExacta|concedeElAsistente)\b/
    expect(FUENTES.filter(({ texto }) => BORRADOS.test(sinComentarios(texto))).map(({ f }) => f)).toEqual([])
  })

  it('quien lee la fila no usa sus líneas a mano (salvo el permiso de un Conjunto)', () => {
    const malas = FUENTES.filter(({ f, texto }) => !ESCRITORES.has(f) && texto.includes('SELECT_FILA_DE_ROL')).flatMap(({ f, texto }) =>
      texto
        .split('\n')
        .filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .filter(l => /\.permissions\b/.test(l) && !/[pP]ermissionSet/.test(l))
        .map(l => `${f}: ${l.trim()}`),
    )
    expect(malas).toEqual([])
  })

  it('no hay SQL crudo sobre la tabla (salvo apartarla en el candado de los escritores)', () => {
    // `candadosDePuestos` la aparta en ROW EXCLUSIVE para no cruzarse con una migración de permisos: no lee ni escribe filas.
    const APARTAR = 'tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN ROW EXCLUSIVE MODE`'
    const malas = FUENTES.filter(({ f, texto }) =>
      /\$(queryRaw|executeRaw)(Unsafe)?[\s\S]{0,400}VenueRolePermission/.test(
        f === 'src/lib/permisosDelRol.ts' ? sinComentarios(texto).replace(APARTAR, '') : texto,
      ),
    ).map(({ f }) => f)
    expect(malas).toEqual([])
  })

  it('todo permiso que usa el código es conocido (si no, abrir un comodín para quitar una pieza lo perdería)', () => {
    const guardia =
      /\b(?:checkPermission|checkAnyPermission|checkAllPermissions|checkTodosLosPermisos|requirePermission|hasPermission|filaConcede|permissionListGrants|evaluatePermissionList)\s*\(([^)]*)\)/g
    const forma = /'([a-z][a-zA-Z0-9-]*:[a-z][a-zA-Z0-9_-]*(?::[a-z][a-zA-Z0-9_-]*)?)'/g
    const recursos = new Set([...getAllIndividualPermissions(), ...getAllValidPermissions()].map(p => p.split(':')[0]))
    const desconocidos = new Set<string>()
    for (const { f, texto } of FUENTES) {
      // un candado que recibe una CONSTANTE del mismo archivo (`checkPermission(PERMISO_SHOPIFY)`): se revisa su valor
      for (const c of constantesDeCandadosSinCasilla(texto)) desconocidos.add(`${f}: ${c}`)
      // dentro de un candado, cualquier nombre (también `financialConnections:manage`)
      for (const m of texto.matchAll(guardia))
        for (const l of m[1].matchAll(forma)) if (!enCasillaOFuera(l[1])) desconocidos.add(`${f}: ${l[1]}`)
      // fuera de un candado (constantes, mapeos), en `src/`, los de un recurso de permisos conocido; los eventos de sockets no
      // son permisos
      if (!f.startsWith('src/') || f.startsWith('src/communication/sockets/')) continue
      for (const l of texto.matchAll(forma)) {
        if (recursos.has(l[1].split(':')[0]) && !esPermisoConocido(l[1])) desconocidos.add(`${f}: ${l[1]}`)
      }
    }
    // Preparado y apagado (hz:e255fb63:D1, etapa A): conocerlo ya lo guardaría en los puestos al abrir `customers:*`. Lo conoce la etapa C.
    for (const f of ['contactoDelCliente', 'permissions']) desconocidos.delete(`src/lib/${f}.ts: customers:view-contact`)
    for (const f of ['costosOcultos', 'permissions']) desconocidos.delete(`src/lib/${f}.ts: inventory:view-costs`)
    expect([...desconocidos]).toEqual([])
  })

  it('todo escritor de la tabla toma el candado del puesto (salvo borrar una sucursal)', () => {
    const SIN_CANDADO = new Set([
      'src/lib/permisosDelRol.ts',
      'src/lib/permissions.ts',
      'src/controllers/dashboard/rolePermission.controller.ts',
      'src/services/dashboard/venue.dashboard.service.ts',
    ])
    const malas = FUENTES.filter(({ f }) => ESCRITORES.has(f) && !SIN_CANDADO.has(f))
      .filter(({ texto }) =>
        /venueRolePermission\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\(/.test(
          sinComentarios(texto),
        ),
      )
      .filter(({ texto }) => !/candadoDelPuesto|candadosDePuestos/.test(texto))
      .map(({ f }) => f)
    expect(malas).toEqual([])
  })

  // «Permisos como Square», fase 3 (hz:e255fb63:D3): el corte en un solo paso.
  it('duplicar una sucursal aparta la tabla ANTES de leer los permisos de la modelo', () => {
    const texto = sinComentarios(FUENTES.find(({ f }) => f === 'src/services/organization-dashboard/venueDuplication.service.ts')!.texto)
    const candado = texto.indexOf('candadosDePuestos(')
    expect(candado).toBeGreaterThan(-1)
    expect(candado).toBeLessThan(texto.indexOf('venueRolePermission.findMany('))
  })

  it('nadie fuera de los escritores escribe la tabla', () => {
    const malas = FUENTES.filter(({ f }) => !ESCRITORES.has(f)).flatMap(({ f, texto }) =>
      [
        ...sinComentarios(texto).matchAll(
          /venueRolePermission\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\(/g,
        ),
      ].map(m => `${f}: ${m[0]}`),
    )
    expect(malas).toEqual([])
  })

  it('una migración nueva que toca los permisos de un rol también decide qué pasa con las listas exactas', () => {
    expect(migracionesQueOlvidanLaListaExacta()).toEqual([])
  })

  it('control: la regla de migraciones ignora los comentarios SQL, de línea y de bloque', () => {
    const sentencia = 'UPDATE "VenueRolePermission" SET "deniedPermissions" = array_append("deniedPermissions", \'x:y\');'
    expect(olvidaLaListaExacta(`-- también "exactPermissions"\n${sentencia}`)).toBe(true)
    expect(olvidaLaListaExacta(`/* también "exactPermissions" */\n${sentencia}`)).toBe(true)
    expect(olvidaLaListaExacta(`${sentencia}\nUPDATE "VenueRolePermission" SET "exactPermissions" = "exactPermissions";`)).toBe(false)
    // las dos columnas a la vez
    expect(
      olvidaLaListaExacta('UPDATE "VenueRolePermission" SET ("permissions", "deniedPermissions") = (ARRAY[]::text[], ARRAY[]::text[]);'),
    ).toBe(true)
    // sin comillas, como la migración 20260816001826
    expect(olvidaLaListaExacta('UPDATE "VenueRolePermission" SET permissions = array_append(permissions, \'x:y\');')).toBe(true)
  })

  it('control: un candado que recibe una constante sin casilla se detecta', () => {
    const texto = "const PERMISO_RARO = 'shopify-nuevo:conectar'\nrouter.get('/x', checkPermission(PERMISO_RARO), h)"
    expect(constantesDeCandadosSinCasilla(texto)).toEqual(["PERMISO_RARO = 'shopify-nuevo:conectar'"])
    expect(constantesDeCandadosSinCasilla("const P = 'menu:read'\nrouter.get('/x', checkPermission(P), h)")).toEqual([])
    expect(constantesDeCandadosSinCasilla("const ADJUST = 'shopify-nuevo:ajustar'\nrouter.post('/x', gate(ADJUST), h)")).toEqual([
      "ADJUST = 'shopify-nuevo:ajustar'",
    ])
  })

  it('control: la regla sí ve un lector por fuera', () => {
    const texto = 'await prisma.venueRolePermission.findUnique({ where, select: { permissions: true } })'
    expect([...sinComentarios(texto).matchAll(/venueRolePermission\.findUnique\(/g)].length).toBe(1)
    expect(texto.includes('SELECT_FILA_DE_ROL')).toBe(false)
    expect(relative(RAIZ, join(RAIZ, 'src/lib/permisosDelRol.ts'))).toBe('src/lib/permisosDelRol.ts')
  })
})
