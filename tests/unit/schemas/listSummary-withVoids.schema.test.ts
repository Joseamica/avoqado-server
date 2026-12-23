/**
 * Filtro «Con productos anulados» (`withVoids`) de Órdenes (hz:e9a77248:A): el validador de la ruta REEMPLAZA `req.query` con lo que
 * parsea, así que un filtro que el esquema no declara se pierde antes del controlador y la pantalla enseña todas las cuentas con el
 * filtro «puesto». Esta prueba fija que el listado y el resumen lo conservan, y que un valor raro se ignora (no rompe la petición).
 */
import { OrdersListQuerySchema, OrdersSummaryQuerySchema } from '@/schemas/dashboard/listSummary.schema'

describe('esquemas de Órdenes: el filtro «Con productos anulados» llega al controlador', () => {
  it.each([
    ['lista', OrdersListQuerySchema],
    ['resumen', OrdersSummaryQuerySchema],
  ])('%s conserva withVoids=1 y withVoids=true', (_n, schema) => {
    for (const v of ['1', 'true']) {
      const r = schema.safeParse({ query: { withVoids: v } })
      expect(r.success).toBe(true)
      expect((r as any).data.query.withVoids).toBe(v)
    }
  })

  it.each([
    ['lista', OrdersListQuerySchema],
    ['resumen', OrdersSummaryQuerySchema],
  ])('%s ignora un valor raro (no rechaza la petición)', (_n, schema) => {
    const r = schema.safeParse({ query: { withVoids: 'x' } })
    expect(r.success).toBe(true)
    expect((r as any).data.query.withVoids).toBeUndefined()
  })

  it.each([
    ['lista', OrdersListQuerySchema],
    ['resumen', OrdersSummaryQuerySchema],
  ])('%s sin el parámetro: sigue sin filtro', (_n, schema) => {
    const r = schema.safeParse({ query: {} })
    expect(r.success).toBe(true)
    expect((r as any).data.query.withVoids).toBeUndefined()
  })
})
