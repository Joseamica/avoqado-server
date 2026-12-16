import fs from 'node:fs'
import path from 'node:path'

/**
 * Modo Autoservicio 0.d — la migración de paquetes por renglón no puede frenar las ventas (Codex, código r1 #4).
 *
 * `ALTER TABLE "OrderItem" ADD COLUMN` deja el candado de OrderItem tomado hasta el COMMIT: cualquier FK que se VALIDE en
 * el mismo archivo recorre su tabla con las ventas formadas detrás. Por eso toda FK nace NOT VALID y se valida en la
 * migración siguiente, que no frena escrituras.
 */
const dir = path.resolve(__dirname, '../../../prisma/migrations')
const leer = (nombre: string) => fs.readFileSync(path.join(dir, nombre, 'migration.sql'), 'utf8')

function sentencias(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

describe('migración credit_pack_por_renglon: candados', () => {
  const crea = sentencias(leer('20261028100000_credit_pack_por_renglon'))
  const valida = sentencias(leer('20261028100010_credit_pack_por_renglon_fk_validar'))

  it('pone el lock_timeout antes que nada', () => {
    expect(crea[0]).toBe("SET LOCAL lock_timeout = '5s'")
  })

  // Codex, código r2 #3: el primer ALTER de OrderItem deja su candado tomado hasta el COMMIT; nada que RECORRA una tabla
  // (crear el índice único) puede ir después.
  it('lo que recorre una tabla va ANTES de tocar OrderItem; después sólo cambios instantáneos', () => {
    const primerOrderItem = crea.findIndex(s => s.startsWith('ALTER TABLE "OrderItem"'))
    const indice = crea.findIndex(s => s.startsWith('CREATE UNIQUE INDEX'))
    expect(indice).toBeGreaterThan(0)
    expect(primerOrderItem).toBeGreaterThan(indice)
    for (const s of crea.slice(primerOrderItem)) expect(s).toMatch(/ADD COLUMN|NOT VALID$/)
  })

  it('toda FK nace NOT VALID', () => {
    const fks = crea.filter(s => /ADD CONSTRAINT .* FOREIGN KEY/.test(s))
    expect(fks.length).toBe(2)
    for (const fk of fks) expect(fk).toMatch(/NOT VALID$/)
  })

  it('la migración siguiente valida cada FK, y nada más', () => {
    expect(valida).toEqual([
      'ALTER TABLE "OrderItem" VALIDATE CONSTRAINT "OrderItem_creditPackId_fkey"',
      'ALTER TABLE "CreditPackPurchase" VALIDATE CONSTRAINT "CreditPackPurchase_orderItemId_fkey"',
    ])
  })
})

// hz:433063d4:D18 (Codex, código r1c #7): las llaves foráneas de las tablas nuevas dejan "Order" y "Venue" tomadas hasta el COMMIT, así que
// ningún relleno corre en esa transacción: va en la migración siguiente, que no toca la estructura.
describe('migración paquete_en_el_folio: el relleno va aparte', () => {
  const crea = sentencias(leer('20261214223800_paquete_en_el_folio'))
  const rellena = sentencias(leer('20261214223900_folio_de_los_retenidos'))

  it('la que toma los candados no mueve filas', () => {
    expect(crea[0]).toBe("SET LOCAL lock_timeout = '5s'")
    expect(crea.some(s => s.includes('REFERENCES "Order"'))).toBe(true)
    expect(crea.filter(s => !/^(SET LOCAL|ALTER TABLE|CREATE (TABLE|(UNIQUE )?INDEX)) /.test(s))).toEqual([])
  })

  it('el relleno sólo escribe los casos', () => {
    expect(rellena[0]).toBe("SET LOCAL lock_timeout = '5s'")
    expect(rellena.slice(1)).toHaveLength(2)
    for (const s of rellena.slice(1)) expect(s).toMatch(/^UPDATE "MoneyAnomaly" /)
  })
})
