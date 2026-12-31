process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-api-key-for-unit-tests'

import { ORDER_ITEM_TABLE, ORDER_TABLE } from '@/config/chatbot/tables/order.table'
import { STAFF_TABLE } from '@/config/chatbot/tables/staff.table'
import { SqlAstParserService } from '@/services/dashboard/sql-ast-parser.service'
import asistente from '@/services/dashboard/text-to-sql-assistant.service'

/** Con estos ejemplos escribe el modelo su consulta: si uno suma como venta lo abonado a un encargo, el asistente también. */
describe('asistente libre: los ejemplos con que aprende a sumar ventas', () => {
  const venueId = 'cmybxnucm000lgthsbh5cff3c'
  const { RULES_AND_PATTERNS, MODEL_ANNOTATIONS } = asistente.constructor as unknown as {
    RULES_AND_PATTERNS: string
    MODEL_ANNOTATIONS: Record<string, { usageHints?: string[] }>
  }
  const enSusTextos = [...RULES_AND_PATTERNS.split('\n'), ...Object.values(MODEL_ANNOTATIONS).flatMap(m => m.usageHints ?? [])].flatMap(
    t => t.match(/(?:SELECT|WITH) .*FROM "(?:Order|Payment|OrderItem)".*$/) ?? [],
  )
  const enSusTablas = [ORDER_TABLE, ORDER_ITEM_TABLE, STAFF_TABLE].flatMap(t => t.commonQueries ?? [])
  // Una cuenta «COMPLETED» de un encargo ya quedó pagada.
  const sumaVentas = (sql: string) =>
    /SUM\((?:\w+\.)?"(?:amount|total|subtotal)"\)/.test(sql) && !/FROM "Order" WHERE .*'COMPLETED'/.test(sql)

  const YA_ES_VENTA = `AND CASE WHEN o."workOrderId" IS NULL THEN 'PAID' ELSE o."paymentStatus" END = 'PAID'`

  it('los que suman ventas dejan fuera al encargo que todavía no se paga completo', () => {
    const ventas = [...enSusTextos, ...enSusTablas].filter(sumaVentas)
    expect(ventas).toHaveLength(7)
    for (const sql of ventas) expect(sql).toContain(YA_ES_VENTA)
  })

  // Con el JOIN, `"createdAt"` y `"venueId"` a secas son de dos tablas y Postgres no corre la consulta.
  it('dicen que con JOIN cada columna lleva su alias, y sin JOIN ninguno', () => {
    expect(RULES_AND_PATTERNS).toMatch(/^\d+\. .*With a JOIN, write the table alias on EVERY column \(p\."venueId", p\."createdAt"\)/m)
    expect(RULES_AND_PATTERNS).toContain('use the alias of the table you filter, or no alias if the query has none')
  })

  // El revisor rechaza cualquier OR, como si quisiera saltarse la sucursal: escrita como `sqlYaEsVenta`, no correría ninguna consulta de ventas.
  it('la regla lo dice en un renglón, y sus ejemplos pasan el revisor que corre antes de la base', () => {
    expect(RULES_AND_PATTERNS.split('\n').filter(r => /^\d+\. /.test(r) && r.includes(YA_ES_VENTA))).toHaveLength(1)
    const revisor = new SqlAstParserService()
    for (const sql of enSusTextos.filter(sumaVentas).map(q => q.replace(/\{venueId\}/g, venueId)))
      expect([sql, revisor.validateQuery(sql, { requiredVenueId: venueId, strictMode: true }).errors]).toEqual([sql, []])
  })
})
