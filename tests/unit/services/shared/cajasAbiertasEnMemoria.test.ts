import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { SingleFlightCache } from '@/services/customer-display/pollWork'
import { leerVersionDeCajas } from '@/services/shared/versionDeCajas'
import {
  cajasAbiertas,
  cajasDeLaSucursal,
  fotoDeHoy,
  fotoDeLaCaja,
  leerFotoSinTransaccion,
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
  prismaMock.terminal.findMany.mockReset().mockResolvedValue([
    { id: 't-princ', cashRegisterId: null, sinCaja: false },
    { id: 't-barra', cashRegisterId: 'barra', sinCaja: false },
    { id: 't-sin', cashRegisterId: null, sinCaja: true },
  ])
  ;(leerVersionDeCajas as jest.Mock).mockReset().mockResolvedValue(BigInt(7))
  ;(prismaMock.$transaction as jest.Mock).mockClear()
})

describe('la foto de la sucursal (hz:de3ca3e4:D1, salida A, S2)', () => {
  it('trae el número y la caja de cada aparato, de UNA transacción REPEATABLE READ', async () => {
    const foto = await cajasDeLaSucursal(VENUE)
    expect(foto.version).toBe(BigInt(7))
    expect(foto.terminales.get('t-barra')).toEqual({ cashRegisterId: 'barra', sinCaja: false })
    expect(foto.terminales.get('t-sin')).toEqual({ cashRegisterId: null, sinCaja: true })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    })
    expect(leerVersionDeCajas).toHaveBeenCalledWith(prismaMock, VENUE)
  })

  it('los aparatos son los de la sucursal y con tope', async () => {
    await cajasDeLaSucursal(VENUE)
    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: VENUE },
        select: { id: true, cashRegisterId: true, sinCaja: true },
        take: expect.any(Number),
      }),
    )
  })
})

// Codex a-codigo r2 #1: cuando la transacción de /current falla, la foto se lee suelta entre dos lecturas del número.
describe('la foto sin transacción', () => {
  it('si el número no se movió entre las dos lecturas, trae la foto con ese número', async () => {
    const foto = await leerFotoSinTransaccion(prismaMock as any, VENUE)
    expect(foto?.version).toBe(BigInt(7))
    expect(foto?.abiertas.get('PRINCIPAL')?.sesionId).toBe('s-princ')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('si alguien guardó un cambio en medio (el número se movió), no hay foto', async () => {
    ;(leerVersionDeCajas as jest.Mock).mockReset().mockResolvedValueOnce(BigInt(7)).mockResolvedValueOnce(BigInt(8))
    expect(await leerFotoSinTransaccion(prismaMock as any, VENUE)).toBeNull()
  })
})

describe('la foto de HOY tras un cambio (S3)', () => {
  it('olvida lo guardado y lee de nuevo: trae lo que se acaba de guardar, con su número en texto', async () => {
    await cajasDeLaSucursal(VENUE) // guardada: principal y Barra abiertas, número 7
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([abierta('s-princ', null)]) // alguien cerró Barra
    ;(leerVersionDeCajas as jest.Mock).mockResolvedValue(BigInt(8))
    expect(await fotoDeHoy(VENUE, { tipo: 'EXTRA', id: 'barra' })).toEqual({
      id: 'barra',
      nombre: 'Barra',
      ninguna: false,
      abierta: null,
      version: '8',
    })
  })

  it('nunca lanza: si no se puede leer, null (la operación ya guardada responde igual)', async () => {
    prismaMock.terminal.findMany.mockRejectedValueOnce(new Error('se cayó la base'))
    await expect(fotoDeHoy(VENUE, { tipo: 'PRINCIPAL' })).resolves.toBeNull()
    await expect(fotoDeHoy(VENUE, { tipo: 'EXTRA', id: 'ajena' })).resolves.toBeNull() // caja que no es de la sucursal
  })

  it('«Ninguna» lleva el número', async () => {
    expect(fotoDeLaCaja({ tipo: 'NINGUNA' }, await cajasDeLaSucursal(VENUE))).toEqual({
      id: null,
      nombre: 'Ninguna',
      ninguna: true,
      abierta: null,
      version: '7',
    })
  })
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
    await new Promise(r => setImmediate(r)) // la lectura ya pidió las gavetas (antes lee el número)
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
