/** hz:0ee8cafa:D4: «Buscar» de Presupuestos en el POS también encuentra por importe, escrito como sale en la pantalla. */
import { listEstimates } from '@/services/mobile/estimate.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const donde = async (search: string) => {
  await listEstimates(VENUE, 1, 50, { search })
  return (prismaMock as any).estimate.findMany.mock.calls.at(-1)[0].where
}
const importe = async (search: string) => (await donde(search)).OR.find((o: any) => o.total)?.total

beforeEach(() => {
  ;(prismaMock as any).estimate = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) }
})

describe('listEstimates — buscar', () => {
  it.each(['1500', '1,500', '$1,500', ' $ 1,500 '])('«%s» encuentra los de $1,500 y sus centavos', async texto => {
    expect(await importe(texto)).toEqual({ gte: 1500, lt: 1501 })
  })

  it('con centavos es ese importe', async () => {
    const { gte, lt } = await importe('$1,500.50')
    expect(gte).toBe(1500.5)
    expect(lt).toBeCloseTo(1500.51, 6)
  })

  it.each(['EST-20261224-001', 'Lupita', '1,50', '12.345', '-5', '9'.repeat(30)])('«%s» no es un importe', async texto => {
    expect(await importe(texto)).toBeUndefined()
  })

  it('sigue buscando por folio, cliente, correo y notas, sólo en su negocio y sin espacios de más', async () => {
    const where = await donde('  est-20261224-001 ')
    expect(where.venueId).toBe(VENUE)
    expect(where.OR).toEqual(
      ['estimateNumber', 'customerName', 'customerEmail', 'notes'].map(c => ({
        [c]: { contains: 'est-20261224-001', mode: 'insensitive' },
      })),
    )
  })

  it('sólo espacios es no buscar nada', async () => {
    expect((await donde('   ')).OR).toBeUndefined()
  })
})
