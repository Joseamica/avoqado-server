/**
 * 🔴 La migración de «lotes con importe» (hz:77bc0e80:D41, F1, T2) sólo AGREGA: seis columnas todas NULL y la tabla del interruptor
 * `ValuationSwitch`, sin cargar ningún dato. Con el interruptor apagado el servidor tiene que responder exactamente lo de hoy, así que:
 *  - ninguna columna nueva lleva `NOT NULL` ni `DEFAULT` (un default reescribiría o llenaría filas de tablas grandes de inventario);
 *  - la migración no trae `UPDATE`: la carga del importe es de la tarea de encendido (T11), no de la migración;
 *  - la única fila que inserta es la del interruptor `'lotes'`, con sus tres fechas nulas;
 *  - las tres fechas del interruptor son `TIMESTAMPTZ(3)` (la carga las escribe con el reloj de la base, también desde `psql`: una
 *    columna sin zona dependería de la zona de la sesión);
 *  - el `omit` global de Prisma (`serverOnlyOmit`) esconde las seis columnas, para que ninguna consulta de hoy las devuelva.
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../../..')
const MIGRATION = fs.readFileSync(path.join(ROOT, 'prisma/migrations/20261209180000_lotes_con_importe/migration.sql'), 'utf8')
const SCHEMA = fs.readFileSync(path.join(ROOT, 'prisma/schema.prisma'), 'utf8')
const PRISMA_CLIENT = fs.readFileSync(path.join(ROOT, 'src/utils/prismaClient.ts'), 'utf8')

/** Las sentencias ejecutables: sin comentarios de línea, partidas por `;`, con el espacio en blanco colapsado. */
const statements = (sql: string) =>
  sql
    .replace(/--[^\n]*/g, '')
    .split(';')
    .map(statement => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

const SENTENCIAS = statements(MIGRATION)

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

describe('migración de lotes con importe (T2): sólo agrega, sin carga', () => {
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
    expect(SENTENCIAS.filter(s => /^INSERT\b/i.test(s))).toEqual([
      `INSERT INTO "ValuationSwitch" ("id") VALUES ('lotes') ON CONFLICT DO NOTHING`,
    ])
    // la fila `deuda` no es de esta fase (llega en F4)
    expect(MIGRATION).not.toMatch(/'deuda'/)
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
