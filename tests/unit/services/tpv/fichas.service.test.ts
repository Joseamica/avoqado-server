/** Fichas de barra (isTabSlot): reabasto y numeración. */
import { prismaMock } from '../../../__helpers__/setup'
import { asegurarFichasLibres, siguienteNumeroDeFicha, liberarNumeroDeFicha } from '@/services/tpv/fichas.service'

const VENUE = 'venue-1'
let existentes: string[] = []
let fichasTotal = 0
let fichasLibres = 0

beforeEach(() => {
  jest.clearAllMocks()
  existentes = []
  fichasTotal = 0
  fichasLibres = 0
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.table.count.mockImplementation(async (args: any) => (args.where.orders ? fichasLibres : fichasTotal))
  prismaMock.table.findMany.mockImplementation(async () => existentes.map(number => ({ number })) as any)
  prismaMock.table.createMany.mockImplementation(async (args: any) => ({ count: args.data.length }))
})

const creados = () => prismaMock.table.createMany.mock.calls.flatMap((c: any) => c[0].data)

describe('asegurarFichasLibres', () => {
  it('sin fichas crea 30 «Barra 1…30», invisibles y con su QR', async () => {
    const r = await asegurarFichasLibres(VENUE)
    expect(r).toEqual({ creadas: 30, libres: 30 })
    const filas = creados()
    expect(filas.map((f: any) => f.number)).toEqual(Array.from({ length: 30 }, (_, i) => `Barra ${i + 1}`))
    expect(filas[0]).toMatchObject({ venueId: VENUE, isTabSlot: true, capacity: 1, positionX: null, positionY: null, areaId: null })
    expect(filas[0].id).toMatch(/^c[a-z0-9]{24}$/)
    expect(filas[0].qrCode).toBe(`table-${VENUE}-ficha-${filas[0].id}`)
  })

  it('con 9 libres crea 1', async () => {
    fichasTotal = 30
    fichasLibres = 9
    existentes = Array.from({ length: 30 }, (_, i) => `Barra ${i + 1}`)
    expect(await asegurarFichasLibres(VENUE)).toEqual({ creadas: 1, libres: 10 })
    expect(creados().map((f: any) => f.number)).toEqual(['Barra 31'])
  })

  it('con 12 libres no crea nada', async () => {
    fichasTotal = 30
    fichasLibres = 12
    expect(await asegurarFichasLibres(VENUE)).toEqual({ creadas: 0, libres: 12 })
    expect(prismaMock.table.createMany).not.toHaveBeenCalled()
  })

  it('toma el candado consultivo del negocio antes de contar', async () => {
    fichasTotal = 30
    fichasLibres = 12
    await asegurarFichasLibres(VENUE)
    const [q, ...vals] = prismaMock.$queryRaw.mock.calls[0]
    expect(q.join('?')).toContain('pg_advisory_xact_lock')
    expect(vals[0]).toBe(7_310_116)
  })

  it('«libre» = sin cuenta viva y no RESERVED (el conteo lo filtra así)', async () => {
    fichasTotal = 30
    fichasLibres = 12
    await asegurarFichasLibres(VENUE)
    const libres = prismaMock.table.count.mock.calls.map((c: any) => c[0].where).find((w: any) => w.orders)
    expect(libres).toMatchObject({
      venueId: VENUE,
      isTabSlot: true,
      status: { not: 'RESERVED' },
      orders: { none: { status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] } } },
    })
  })
})

describe('asegurarFichasLibres — carreras', () => {
  it('ante P2002 rehace la transacción completa y recalcula los números', async () => {
    fichasTotal = 30
    fichasLibres = 9
    existentes = Array.from({ length: 30 }, (_, i) => `Barra ${i + 1}`)
    prismaMock.table.createMany.mockRejectedValueOnce({ code: 'P2002' })
    expect(await asegurarFichasLibres(VENUE)).toEqual({ creadas: 1, libres: 10 })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    expect(prismaMock.table.createMany).toHaveBeenCalledTimes(2)
  })

  it('tras 3 P2002 seguidos propaga el error; otro error no se reintenta', async () => {
    fichasTotal = 30
    fichasLibres = 9
    prismaMock.table.createMany.mockRejectedValue({ code: 'P2002' })
    await expect(asegurarFichasLibres(VENUE)).rejects.toMatchObject({ code: 'P2002' })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.table.count.mockImplementation(async (a: any) => (a.where.orders ? 9 : 30))
    prismaMock.table.findMany.mockResolvedValue([] as any)
    prismaMock.table.createMany.mockRejectedValue(new Error('boom'))
    await expect(asegurarFichasLibres(VENUE)).rejects.toThrow('boom')
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('con fichas (total>0) y <10 libres, salta números tomados por el plano', async () => {
    fichasTotal = 12
    fichasLibres = 8
    existentes = ['Barra 1', 'Barra 2', 'Barra 13', 'Barra 14']
    await asegurarFichasLibres(VENUE)
    expect(creados().map((f: any) => f.number)).toEqual(['Barra 3', 'Barra 4'])
  })
})

describe('siguienteNumeroDeFicha', () => {
  it('se salta «Barra 3» del plano (o archivada) y cualquier hueco ocupado', async () => {
    existentes = ['Barra 1', 'Barra 2', 'Barra 3', 'Barra 5']
    expect(await siguienteNumeroDeFicha(prismaMock, VENUE)).toBe('Barra 4')
    existentes = ['Barra 1', 'Barra 2', 'Barra 3', 'Barra 4', 'Barra 5']
    expect(await siguienteNumeroDeFicha(prismaMock, VENUE)).toBe('Barra 6')
  })

  it('al reabastecer, las nuevas se saltan lo que ya existe en el plano', async () => {
    existentes = ['Barra 3']
    await asegurarFichasLibres(VENUE)
    const nums = creados().map((f: any) => f.number)
    expect(nums).not.toContain('Barra 3')
    expect(nums).toContain('Barra 31')
    expect(nums).toHaveLength(30)
  })
})

describe('liberarNumeroDeFicha', () => {
  it('ningún ficha lo tiene → libre', async () => {
    prismaMock.table.findFirst.mockResolvedValue(null)
    expect(await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')).toBe('libre')
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('ficha libre → se renombra a la siguiente y devuelve movida', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f3', status: 'AVAILABLE' } as any)
    prismaMock.order.count.mockResolvedValue(0)
    existentes = ['Barra 1', 'Barra 2', 'Barra 3']
    expect(await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')).toBe('movida')
    expect(prismaMock.table.update).toHaveBeenCalledWith({ where: { id: 'f3' }, data: { number: 'Barra 4' } })
  })

  it('ficha con cuenta viva → ocupada, sin tocar nada', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f3', status: 'OCCUPIED' } as any)
    prismaMock.order.count.mockResolvedValue(1)
    expect(await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')).toBe('ocupada')
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('toma el candado y bloquea la fila de la ficha ANTES de contar sus cuentas', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation(async (q: any) => {
      orden.push(q.join('?').includes('pg_advisory_xact_lock') ? 'candado' : 'fila')
      return []
    })
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f3', status: 'AVAILABLE' } as any)
    prismaMock.order.count.mockImplementation(async () => {
      orden.push('count')
      return 0
    })
    await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')
    expect(orden).toEqual(['candado', 'fila', 'count'])
  })

  it('decide con el status releído bajo el bloqueo de fila', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f3', status: 'AVAILABLE' } as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'f3', status: 'RESERVED' }])
    prismaMock.order.count.mockResolvedValue(0)
    expect(await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')).toBe('ocupada')
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('ficha RESERVED → ocupada', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f3', status: 'RESERVED' } as any)
    prismaMock.order.count.mockResolvedValue(0)
    expect(await liberarNumeroDeFicha(prismaMock, VENUE, 'Barra 3')).toBe('ocupada')
  })
})
