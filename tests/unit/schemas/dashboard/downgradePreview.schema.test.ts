/** Planes libres B2-S2: GET …/plan/downgrade-preview acepta sin query (Gratis, como hoy) o con el plan que compraría. */
import { downgradePreviewSchema } from '@/schemas/dashboard/venue.schema'

const con = (query: Record<string, unknown>) => downgradePreviewSchema.safeParse({ params: { venueId: 'v1' }, query })

it('sin query: la bajada a Gratis de hoy', () => {
  expect(con({}).success).toBe(true)
})

it('con planId (y su intervalo): pasa, sin espacios', () => {
  const r = con({ planId: ' PRO ', intervalo: 'YEARLY' })
  expect(r.success && r.data.query).toEqual({ planId: 'PRO', intervalo: 'YEARLY' })
})

it('rechaza un intervalo sin plan, uno inventado y un plan vacío o larguísimo', () => {
  expect(con({ intervalo: 'MONTHLY' }).success).toBe(false)
  expect(con({ planId: 'PRO', intervalo: 'WEEKLY' }).success).toBe(false)
  expect(con({ planId: '  ' }).success).toBe(false)
  expect(con({ planId: 'X'.repeat(25) }).success).toBe(false)
})
