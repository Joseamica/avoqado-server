import { OrdersListQuerySchema } from '@/schemas/dashboard/listSummary.schema'

const pedir = (despuesDe: unknown) => OrdersListQuerySchema.safeParse({ query: { page: '2', despuesDe } })

describe('GET /orders · `despuesDe` (hz:15ec4b14:D2)', () => {
  it.each(['2026-12-01T18:00:00.000Z_cmabcdefghijklmnopqrstuvw', '2026-12-01T18:00:00.000Z_mindf_hh_001'])(
    'acepta lo que él mismo dio: %s',
    v => expect(pedir(v).success).toBe(true),
  )
  it.each(['cmabc', '2026-13-45T18:00:00.000Z_cmabc', '2026-12-01T18:00:00.000Z_', ''])(
    'lo que no dio él es un 400 en español: «%s»',
    v => {
      const r = pedir(v)
      expect(r.success).toBe(false)
      expect(r.error?.issues[0]?.message).toMatch(/^No se pudo leer/)
    },
  )
  it('sin él, como siempre', () => expect(pedir(undefined).success).toBe(true))
})
