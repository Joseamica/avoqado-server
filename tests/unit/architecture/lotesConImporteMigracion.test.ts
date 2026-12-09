/**
 * 🔴 La migración de «lotes con importe» (hz:77bc0e80:D41, F1, T2) sólo AGREGA: seis columnas todas NULL y la tabla del interruptor
 * `ValuationSwitch`, sin cargar ningún dato. Con el interruptor apagado el servidor tiene que responder exactamente lo de hoy, así que:
 *  - ninguna columna nueva lleva `NOT NULL` ni `DEFAULT` (un default reescribiría o llenaría filas de tablas grandes de inventario);
 *  - la migración no trae `UPDATE`: la carga del importe es de la tarea de encendido (T11), no de la migración;
 *  - la única fila que inserta es la del interruptor `'lotes'`, con sus tres fechas nulas;
 *  - las tres fechas del interruptor son `TIMESTAMPTZ(3)` (la carga las escribe con el reloj de la base, también desde `psql`: una
 *    columna sin zona dependería de la zona de la sesión);
 *  - el `omit` global de Prisma (`serverOnlyOmit`) esconde las seis columnas, para que ninguna consulta de hoy las devuelva.
 *
 * Y va en CINCO carpetas, una tabla por archivo (mismo porqué que `inventoryWasteMigrationLockSafety.test.ts`): Prisma manda cada
 * `migration.sql` como un lote y Postgres lo envuelve en una transacción implícita, así que cada `ALTER TABLE … ADD COLUMN` toma
 * ACCESS EXCLUSIVE y lo suelta hasta el COMMIT. Una venta toma `FOR UPDATE` sobre `StockBatch` y luego inserta en `RawMaterialMovement`:
 * una migración que alterara las dos en un mismo lote se cruzaría con ella. Por eso cada archivo altera UNA tabla, y abre con
 * `SET LOCAL lock_timeout = '5s'` para no formar a las ventas detrás de un lector largo. Y la lista blanca de abajo hace que cualquier
 * otra sentencia (un `UPDATE`, `WITH … UPDATE`, `DO $$`, un índice, un `DROP`…) rompa la prueba.
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../..')
const MIGRACIONES = path.join(ROOT, 'prisma/migrations')
const SCHEMA = fs.readFileSync(path.join(ROOT, 'prisma/schema.prisma'), 'utf8')
const PRISMA_CLIENT = fs.readFileSync(path.join(ROOT, 'src/utils/prismaClient.ts'), 'utf8')

/** Las cinco carpetas de esta fase, en el orden en que corren: la tabla nueva y luego una tabla existente por archivo. */
const INTERRUPTOR = '20261209180000_lotes_con_importe'
const TABLA_POR_CARPETA = {
  '20261209180100_lotes_con_importe_renglon_de_compra': 'PurchaseOrderItem',
  '20261209180200_lotes_con_importe_movimiento': 'RawMaterialMovement',
  '20261209180300_lotes_con_importe_lote': 'StockBatch',
  '20261209180400_lotes_con_importe_traslado': 'InterVenueTransferAllocation',
} as const
const CARPETAS = [INTERRUPTOR, ...Object.keys(TABLA_POR_CARPETA)]

/** El SQL de una carpeta; vacío si no existe (la prueba «sólo estas cinco carpetas» es la que lo dice). */
const leer = (carpeta: string) => {
  const archivo = path.join(MIGRACIONES, carpeta, 'migration.sql')
  return fs.existsSync(archivo) ? fs.readFileSync(archivo, 'utf8') : ''
}

/** Las sentencias ejecutables: sin comentarios de línea, partidas por `;`, con el espacio en blanco colapsado. */
const statements = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map(statement => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

const POR_CARPETA: Record<string, string[]> = Object.fromEntries(CARPETAS.map(carpeta => [carpeta, statements(leer(carpeta))]))
const SENTENCIAS = CARPETAS.flatMap(carpeta => POR_CARPETA[carpeta])

const LOCK_TIMEOUT = `SET LOCAL lock_timeout = '5s'`
const CREATE_INTERRUPTOR =
  'CREATE TABLE "ValuationSwitch" ( "id" TEXT NOT NULL, "loadedAt" TIMESTAMPTZ(3), "boletoHasta" TIMESTAMPTZ(3), "rescateEn" TIMESTAMPTZ(3), ' +
  'CONSTRAINT "ValuationSwitch_pkey" PRIMARY KEY ("id") )'
const INSERT_INTERRUPTOR = `INSERT INTO "ValuationSwitch" ("id") VALUES ('lotes') ON CONFLICT DO NOTHING`
const COLUMNA_SIMPLE = '"[^"]+" [A-Z]+(?:\\(\\d+,\\d+\\))?'
/** Lo único que un `ALTER TABLE` de esta fase puede hacer: agregar columnas de un tipo, sin `NOT NULL` ni `DEFAULT`. */
const ALTER_PERMITIDO = new RegExp(
  `^ALTER TABLE "(?:${Object.values(TABLA_POR_CARPETA).join('|')})" ADD COLUMN ${COLUMNA_SIMPLE}(?:, ADD COLUMN ${COLUMNA_SIMPLE})*$`,
)
const tablasAlteradas = (sentencias: string[]) =>
  sentencias.flatMap(sentencia => {
    const alter = /^ALTER TABLE "([^"]+)"/.exec(sentencia)
    return alter ? [alter[1]] : []
  })

/** Las seis columnas: tabla, columna, tipo SQL exacto (sin `NOT NULL` ni `DEFAULT`) y su línea en `schema.prisma`. */
const COLUMNAS = [
  ['StockBatch', 'remainingValue', 'DECIMAL(18,2)', 'Decimal? @db.Decimal(18, 2)'],
  ['InterVenueTransferAllocation', 'valueDispatched', 'DECIMAL(18,2)', 'Decimal? @db.Decimal(18, 2)'],
  ['RawMaterialMovement', 'cogsCredit', 'DECIMAL(18,2)', 'Decimal? @db.Decimal(18, 2)'],
  ['RawMaterialMovement', 'cogsCreditQuantity', 'DECIMAL(12,3)', 'Decimal? @db.Decimal(12, 3)'],
  ['RawMaterialMovement', 'cogsCreditAfterReversal', 'BOOLEAN', 'Boolean?'],
  ['PurchaseOrderItem', 'valuedAtLineRate', 'BOOLEAN', 'Boolean?'],
] as const

/** `tabla.columna → definición` de cada `ADD COLUMN` de la migración (Prisma junta las de una misma tabla en una sentencia). */
function columnasAgregadas(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const sentencia of SENTENCIAS) {
    const alter = /^ALTER TABLE "([^"]+)" (.*)$/.exec(sentencia)
    if (!alter) continue
    for (const clausula of alter[2].split(/,\s*(?=ADD COLUMN)/)) {
      const add = /^ADD COLUMN "([^"]+)" (.*)$/.exec(clausula)
      if (add) out[`${alter[1]}.${add[1]}`] = add[2]
    }
  }
  return out
}

const modelo = (nombre: string) => new RegExp(`^model ${nombre} \\{([\\s\\S]*?)^\\}`, 'm').exec(SCHEMA)?.[1] ?? ''

describe('migración de lotes con importe (T2): sólo agrega, sin carga, una tabla por archivo', () => {
  it('no hay más carpetas de esta fase que las cinco', () => {
    const halladas = fs
      .readdirSync(MIGRACIONES)
      .filter(nombre => nombre.startsWith('2026120918') && nombre.includes('lotes_con_importe'))
      .sort()
    expect(halladas).toEqual(CARPETAS)
  })

  it('(a) agrega exactamente las seis columnas, todas NULL y sin DEFAULT', () => {
    const agregadas = columnasAgregadas()
    expect(agregadas).toEqual(Object.fromEntries(COLUMNAS.map(([tabla, columna, tipo]) => [`${tabla}.${columna}`, tipo])))
    // por si el formato cambia: ninguna sentencia de la migración trae NOT NULL ni DEFAULT en una columna agregada
    for (const sentencia of SENTENCIAS.filter(s => s.startsWith('ALTER TABLE'))) {
      expect(sentencia).not.toMatch(/NOT NULL|DEFAULT/i)
    }
  })

  it('(b) no trae ningún UPDATE ni DELETE, y la única fila que inserta es la del interruptor «lotes» con sus fechas nulas', () => {
    expect(SENTENCIAS.filter(s => /^(UPDATE|DELETE)\b/i.test(s))).toEqual([])
    expect(SENTENCIAS.filter(s => /^INSERT\b/i.test(s))).toEqual([INSERT_INTERRUPTOR])
    // la fila `deuda` no es de esta fase (llega en F4)
    expect(CARPETAS.map(leer).join('\n')).not.toMatch(/'deuda'/)
  })

  it('lista blanca: toda sentencia ejecutable es el lock_timeout, un ADD COLUMN sin más, el CREATE TABLE del interruptor o su INSERT', () => {
    expect(SENTENCIAS.length).toBeGreaterThan(0)
    const fuera = SENTENCIAS.filter(
      s => s !== LOCK_TIMEOUT && s !== CREATE_INTERRUPTOR && s !== INSERT_INTERRUPTOR && !ALTER_PERMITIDO.test(s),
    )
    expect(fuera).toEqual([])
  })

  it('una tabla por archivo: cada ALTER TABLE va solo en su carpeta, tras SET LOCAL lock_timeout; la del interruptor no altera nada', () => {
    expect(Object.fromEntries(CARPETAS.map(carpeta => [carpeta, tablasAlteradas(POR_CARPETA[carpeta])]))).toEqual({
      [INTERRUPTOR]: [],
      ...Object.fromEntries(Object.entries(TABLA_POR_CARPETA).map(([carpeta, tabla]) => [carpeta, [tabla]])),
    })
    for (const carpeta of Object.keys(TABLA_POR_CARPETA)) {
      expect(POR_CARPETA[carpeta][0]).toBe(LOCK_TIMEOUT)
      expect(POR_CARPETA[carpeta].filter(s => s.startsWith('SET '))).toEqual([LOCK_TIMEOUT])
    }
    // la tabla nueva y su fila, solas: sin candados sobre el kardex y sin nada más
    expect(POR_CARPETA[INTERRUPTOR]).toEqual([CREATE_INTERRUPTOR, INSERT_INTERRUPTOR])
  })

  it('(c) crea ValuationSwitch con las tres fechas TIMESTAMPTZ(3) nulas, sin createdAt ni updatedAt', () => {
    const crea = SENTENCIAS.filter(s => s.startsWith('CREATE TABLE "ValuationSwitch"'))
    expect(crea).toHaveLength(1)
    expect(crea[0]).toContain('"id" TEXT NOT NULL')
    for (const fecha of ['loadedAt', 'boletoHasta', 'rescateEn']) {
      expect(crea[0]).toContain(`"${fecha}" TIMESTAMPTZ(3),`)
    }
    expect(crea[0]).toContain('CONSTRAINT "ValuationSwitch_pkey" PRIMARY KEY ("id")')
    expect(crea[0]).not.toMatch(/createdAt|updatedAt|DEFAULT/)
    expect(crea[0]).not.toMatch(/TIMESTAMP\(/)
  })

  it('schema.prisma lleva las seis columnas opcionales y ValuationSwitch con timestamptz(3), id de texto y sin createdAt/updatedAt', () => {
    for (const [tabla, columna, , linea] of COLUMNAS) {
      expect(modelo(tabla)).toMatch(new RegExp(`^\\s*${columna}\\s+${linea.replace(/[()?.]/g, '\\$&').replace(/ /g, '\\s+')}`, 'm'))
      expect(modelo(tabla)).toMatch(new RegExp(`hz:77bc0e80:D41`))
    }
    const sw = modelo('ValuationSwitch')
    expect(sw).toMatch(/^\s*id\s+String\s+@id\s*$/m)
    expect(sw).not.toMatch(/@default|createdAt|updatedAt/)
    for (const fecha of ['loadedAt', 'boletoHasta', 'rescateEn']) {
      expect(sw).toMatch(new RegExp(`^\\s*${fecha}\\s+DateTime\\?\\s+@db\\.Timestamptz\\(3\\)`, 'm'))
    }
  })

  it('(d) serverOnlyOmit de prismaClient.ts nombra las seis columnas', () => {
    const omit = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(PRISMA_CLIENT)?.[1] ?? ''
    expect(omit).not.toBe('')
    for (const [tabla, columna] of COLUMNAS) {
      const llave = tabla.charAt(0).toLowerCase() + tabla.slice(1)
      const bloque = new RegExp(`\\b${llave}:\\s*\\{([^}]*)\\}`).exec(omit)?.[1] ?? ''
      expect(bloque).toMatch(new RegExp(`\\b${columna}:\\s*true\\b`))
    }
  })
})
