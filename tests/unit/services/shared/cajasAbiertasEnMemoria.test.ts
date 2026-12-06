import { prismaMock } from '@tests/__helpers__/setup'
import { SingleFlightCache } from '@/services/customer-display/pollWork'
import {
  cajasAbiertas,
  cajasDeLaSucursal,
  olvidarCajasAbiertas,
  peekCajasDeLaSucursal,
  resetCajasAbiertasForTests,
} from '@/services/shared/cajasAbiertasEnMemoria'

const VENUE = 'venue-a'
const abierta = (id: string, cashRegisterId: string | null, openedAt = new Date('2026-12-05T15:00:00Z')) => ({
  id,
  cashRegisterId,
  openedByName: 'Cajera',
  openedAt,
})

beforeEach(() => {
  resetCajasAbiertasForTests()
  prismaMock.cashDrawerSession.findMany.mockReset().mockResolvedValue([abierta('s-princ', null), abierta('s-barra', 'barra')])
  prismaMock.cashRegister.findMany.mockReset().mockResolvedValue([{ id: 'barra', name: 'Barra' }])
})

describe('cajasAbiertasEnMemoria — una lectura por sucursal, olvidada al abrir o cerrar', () => {
  it('reparte las abiertas por caja: la principal con su llave fija, una extra por su id', async () => {
    const m = await cajasAbiertas(VENUE)
    expect(m.get('PRINCIPAL')).toEqual({ sesionId: 's-princ', abiertaPor: 'Cajera', abiertaA: new Date('2026-12-05T15:00:00Z') })
    expect(m.get('barra')?.sesionId).toBe('s-barra')
    expect((await cajasDeLaSucursal(VENUE)).nombres.get('barra')).toBe('Barra')
  })

  it('dos lecturas seguidas de la misma sucursal → UNA consulta; tras olvidarla → otra', async () => {
    await cajasAbiertas(VENUE)
    await cajasAbiertas(VENUE)
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.cashRegister.findMany).toHaveBeenCalledTimes(1)

    olvidarCajasAbiertas(VENUE)
    expect(peekCajasDeLaSucursal(VENUE)).toBeUndefined()
    await cajasAbiertas(VENUE)
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledTimes(2)
  })

  it('la consulta es de la sucursal, sólo abiertas y con tope (sin N+1 ni findMany sin tope)', async () => {
    await cajasAbiertas(VENUE)
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE, status: 'OPEN' }, take: expect.any(Number) }),
    )
    expect(prismaMock.cashRegister.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE }, take: expect.any(Number) }),
    )
  })

  it('olvidar con una lectura en vuelo: lo que esa lectura traiga (viejo) no se guarda', async () => {
    let soltar!: (v: unknown) => void
    prismaMock.cashDrawerSession.findMany.mockImplementationOnce(() => new Promise(r => (soltar = r)))
    const vieja = cajasAbiertas(VENUE)
    olvidarCajasAbiertas(VENUE) // alguien abrió/cerró mientras se leía
    soltar([])
    expect((await vieja).size).toBe(0)
    expect(peekCajasDeLaSucursal(VENUE)).toBeUndefined()
    expect((await cajasAbiertas(VENUE)).size).toBe(2) // la siguiente vuelve a leer
  })

  it('otra sucursal no comparte lo guardado', async () => {
    await cajasAbiertas(VENUE)
    await cajasAbiertas('venue-b')
    expect(prismaMock.cashDrawerSession.findMany).toHaveBeenCalledTimes(2)
  })
})

describe('SingleFlightCache.olvidar', () => {
  it('borra lo guardado de esa llave y no las demás', async () => {
    const c = new SingleFlightCache<number>({ ttlMs: 60_000, maxEntradas: 10 })
    await c.get('a', async () => 1)
    await c.get('b', async () => 2)
    c.olvidar('a')
    expect(c.peek('a')).toBeUndefined()
    expect(c.peek('b')).toBe(2)
  })
})
