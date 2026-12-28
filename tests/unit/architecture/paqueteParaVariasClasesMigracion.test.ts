import fs from 'node:fs'
import path from 'node:path'

/** hz:cf6cbc51:D5 — dos tablas nuevas para las clases adicionales de un renglón: la migración no frena ni cambia nada de hoy. */
const dir = path.resolve(__dirname, '../../../prisma/migrations')
const leer = (nombre: string) => fs.readFileSync(path.join(dir, nombre, 'migration.sql'), 'utf8')

function sentencias(sql: string): string[] {
  return sql
    .replace(/--.*$/gm, '')
    .split(';')
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

describe('migración paquete_para_varias_clases', () => {
  let sql: string[]
  beforeAll(() => {
    sql = sentencias(leer('20261223000000_paquete_para_varias_clases'))
  })

  it('pone el lock_timeout antes que nada', () => expect(sql[0]).toBe("SET LOCAL lock_timeout = '5s'"))

  it('sólo crea las dos tablas: no llena ni cambia nada de hoy', () => {
    expect(sql.filter(s => s.startsWith('CREATE TABLE'))).toHaveLength(2)
    expect(sql.filter(s => /^(INSERT|UPDATE|DELETE|DROP)/i.test(s))).toEqual([])
    for (const s of sql.filter(s => s.startsWith('ALTER TABLE')))
      expect(s).toMatch(/^ALTER TABLE "(CreditPackItemProduct|CreditItemBalanceProduct)" ADD CONSTRAINT/)
  })
})
