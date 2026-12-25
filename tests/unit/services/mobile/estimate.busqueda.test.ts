/** hz:0ee8cafa:D4: «Buscar» de Presupuestos en el POS también encuentra por importe, escrito como sale en la pantalla. */
import { listEstimates, rangoDelImporte } from '@/services/mobile/estimate.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

describe('rangoDelImporte', () => {
  it.each(['1500', '1,500', '$1,500', '$ 1,500'])('«%s» son los de $1,500 y sus centavos', texto => {
    expect(rangoDelImporte(texto)).toEqual({ gte: 1500, lt: 1501 })
  })

  it('con centavos es ese importe', () => {
    expect(rangoDelImporte('$1,500.50')).toEqual({ gte: 1500.5, lt: 1500.51 })
  })

  it.each(['EST-20261224-001', 'Lupita', '1,50', '12.345', '-5', '9'.repeat(30)])('«%s» no es un importe', texto => {
    expect(rangoDelImporte(texto)).toBeNull()
  })
})

describe('listEstimates — sin nada que buscar', () => {
  it.each([undefined, '', '   ', '\u0000'])('%j es la lista completa del negocio', async search => {
    ;(prismaMock as any).estimate = { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) }
    prismaMock.$queryRaw.mockClear()
    await listEstimates('venue-1', 1, 50, { search })
    expect((prismaMock as any).estimate.findMany.mock.calls[0][0].where).toEqual({ venueId: 'venue-1' })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})
