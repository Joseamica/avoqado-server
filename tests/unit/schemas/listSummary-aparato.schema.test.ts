/**
 * Filtro «Aparato» de Pagos (30-nov-2026): el validador de la ruta REEMPLAZA `req.query` con lo que parsea, así que un
 * filtro que el esquema no declara se pierde antes del controlador y la pantalla enseña todos los aparatos con el filtro
 * «puesto» (Codex r1 #1). Esta prueba lo fija para la lista y para el resumen.
 */
import { PaymentsListQuerySchema, PaymentsSummaryQuerySchema } from '@/schemas/dashboard/listSummary.schema'

describe('esquemas de Pagos: el filtro «Aparato» llega al controlador', () => {
  it.each([
    ['lista', PaymentsListQuerySchema],
    ['resumen', PaymentsSummaryQuerySchema],
  ])('%s conserva deviceIds', (_n, schema) => {
    const r = schema.safeParse({ query: { deviceIds: 'cterm1,none' } })
    expect(r.success).toBe(true)
    expect((r as any).data.query.deviceIds).toBeDefined()
  })
})
