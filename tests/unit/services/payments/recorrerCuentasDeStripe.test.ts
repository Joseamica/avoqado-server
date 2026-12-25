import prisma from '@/utils/prismaClient'
import { PlazoAgotado } from '@/utils/conPlazo'
import { recorrerCuentasDeStripe } from '@/services/payments/recorrerCuentasDeStripe'

// hz:0e9fdf20:D7: el recorrido por cuentas de Stripe que comparten los reclamos (D7, D5) y las devoluciones hechas por fuera (D6).
const buscar = prisma.ecommerceMerchant.findMany as jest.Mock
const cuentas = (n: number, desde = 0) =>
  Array.from({ length: n }, (_, i) => ({
    id: `c${String(desde + i).padStart(4, '0')}`,
    venueId: 'v1',
    provider: { code: 'STRIPE_CONNECT' },
  }))

describe('recorrerCuentasDeStripe', () => {
  beforeEach(() => buscar.mockReset())
  afterEach(() => jest.useRealTimers())

  it('suma a las cuentas de quien llama: de Stripe Connect y conectadas; las apagadas también', async () => {
    buscar.mockResolvedValue([])
    const where = { venue: { slug: 'x' } }
    expect(await recorrerCuentasDeStripe({ where, porCuenta: jest.fn() })).toEqual({ leidas: [], fallidas: [] })
    const pedido = buscar.mock.calls[0][0]
    expect(pedido.where.AND).toEqual(expect.arrayContaining([where]))
    expect(JSON.stringify(pedido.where)).toContain('"code":"STRIPE_CONNECT"')
    expect(pedido.where.AND[1].providerMerchantId).toEqual({ not: null })
    expect(JSON.stringify(pedido.where)).not.toContain('active')
  })

  it('más de una página: las recorre todas, sin repetir, y nunca más de 3 a la vez', async () => {
    buscar.mockResolvedValueOnce(cuentas(200)).mockResolvedValueOnce(cuentas(5, 200))
    let ahora = 0
    let maximo = 0
    const vistas: string[] = []
    const r = await recorrerCuentasDeStripe({
      where: {},
      porCuenta: async c => {
        maximo = Math.max(maximo, ++ahora)
        await new Promise(s => setImmediate(s))
        vistas.push(c.id)
        ahora--
      },
    })
    expect(new Set(vistas).size).toBe(205)
    expect(vistas).toHaveLength(205)
    expect(maximo).toBe(3)
    expect(r.leidas).toHaveLength(205)
    expect(buscar.mock.calls[1][0].where.AND[1].id).toEqual({ gt: 'c0199' })
  })

  it('una cuenta que truena sale en «fallidas» con su error y las demás se leen', async () => {
    buscar.mockResolvedValue(cuentas(3))
    const error = new Error('account_invalid')
    const r = await recorrerCuentasDeStripe({
      where: {},
      porCuenta: async c => {
        if (c.id === 'c0001') throw error
      },
    })
    expect(r.leidas.sort()).toEqual(['c0000', 'c0002'])
    expect(r.fallidas).toEqual([{ comercio: expect.objectContaining({ id: 'c0001' }), error }])
  })

  it('una cuenta que nunca contesta se deja a los 60 s y no detiene a las demás', async () => {
    jest.useFakeTimers()
    buscar.mockResolvedValue(cuentas(5))
    const recorrido = recorrerCuentasDeStripe({ where: {}, porCuenta: c => (c.id === 'c0000' ? new Promise(() => {}) : Promise.resolve()) })
    await jest.advanceTimersByTimeAsync(60_000)
    const r = await recorrido
    expect(r.leidas).toHaveLength(4)
    expect(r.fallidas[0].error).toBeInstanceOf(PlazoAgotado)
  })

  it('si la base no contesta, el error sale: no es «sin cuentas»', async () => {
    buscar.mockRejectedValue(new Error('P1001'))
    await expect(recorrerCuentasDeStripe({ where: {}, porCuenta: jest.fn() })).rejects.toThrow('P1001')
  })
})
