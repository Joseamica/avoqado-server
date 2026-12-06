/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): ¿esta llegada da sello? El predicado puro sobre lo que leyó de la base.
 *
 * Sella la llegada (CHECKED_IN o COMPLETED con `checkedInAt`) que no es de un pase, cuyo lugar pagó un paquete (la MISMA regla que la
 * cuenta del check-in: el neto de créditos de la reserva por servicio) y cuyo servicio pagado está en «¿Qué da sello?» (producto,
 * categoría de hoy o la foto de la categoría). Una llegada marcada vale aunque después cancelen la clase (r4 #2).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { llegadaDaElSello, partesVivasDeLaLlegada } from '@/services/wallet/llegadaDaElSello'

const CLASE = 'clase-yoga'
const OTRA = 'clase-pilates'
const CAT = 'cat-clases'

type Mov = { type: 'REDEEM' | 'REFUND'; quantity: number; creditItemBalance: { productId: string } }
const redeem = (n: number, productId = CLASE): Mov => ({ type: 'REDEEM', quantity: -n, creditItemBalance: { productId } })
const refund = (n: number, productId = CLASE): Mov => ({ type: 'REFUND', quantity: n, creditItemBalance: { productId } })

const lista = (l: { productos?: string[]; categorias?: string[]; foto?: string[] } = {}) => ({
  stampEarnProductIds: l.productos ?? [],
  stampEarnCategoryIds: l.categorias ?? [],
  stampEarnCategoryProductIds: l.foto ?? [],
})

function reserva(
  r: Partial<{
    status: string
    checkedInAt: Date | null
    productId: string | null
    productIds: string[]
    partySize: number
    pase: boolean
  }> = {},
) {
  prismaMock.reservation.findFirst.mockResolvedValue({
    status: r.status ?? 'CHECKED_IN',
    checkedInAt: r.checkedInAt === undefined ? new Date('2026-12-03T16:00:00Z') : r.checkedInAt,
    productId: r.productId === undefined ? CLASE : r.productId,
    productIds: r.productIds ?? [],
    partySize: r.partySize ?? 1,
    aggregatorBooking: r.pase ? { id: 'pase' } : null,
  } as never)
}

function movimientos(...m: Mov[]) {
  prismaMock.creditTransaction.findMany.mockResolvedValue(m as never)
}

function categorias(c: Record<string, string | null> = { [CLASE]: CAT, [OTRA]: 'cat-otra' }) {
  prismaMock.product.findMany.mockImplementation((async (args: any) =>
    (args.where.id.in as string[]).filter(id => id in c).map(id => ({ id, categoryId: c[id] }))) as never)
}

const decidir = (config = lista({ productos: [CLASE] })) =>
  llegadaDaElSello(prismaMock as never, { venueId: 'v', reservationId: 'r', config })

beforeEach(() => categorias())

describe('llegadaDaElSello', () => {
  it('da sello: la clase la pagó el paquete (REDEEM −1) y está en «¿Qué da sello?»', async () => {
    reserva()
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: true })
  })

  it('da sello por la categoría de hoy de la clase', async () => {
    reserva()
    movimientos(redeem(1))
    expect(await decidir(lista({ categorias: [CAT] }))).toEqual({ da: true })
  })

  it('da sello por la foto de la categoría (la clase estaba en ella al guardar)', async () => {
    reserva()
    movimientos(redeem(1))
    categorias({ [CLASE]: 'cat-movida' })
    expect(await decidir(lista({ categorias: ['cat-vieja'], foto: [CLASE] }))).toEqual({ da: true })
  })

  it('Ilimitado: deja el mismo REDEEM −1 y da sello igual (nunca se leen los saldos)', async () => {
    reserva()
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: true })
    expect(JSON.stringify(prismaMock.creditTransaction.findMany.mock.calls[0][0])).not.toMatch(/remainingQuantity|unlimited/)
  })

  it('cita cambiada de A a B después de canjear A, con A en la lista → NOT_PACKAGE', async () => {
    reserva({ productId: null, productIds: [OTRA] })
    movimientos(redeem(1, CLASE))
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_PACKAGE' })
  })

  it('canje devuelto (REDEEM −1 + REFUND +1) → NOT_PACKAGE', async () => {
    reserva()
    movimientos(redeem(1), refund(1))
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_PACKAGE' })
  })

  it('sin movimientos de créditos (pagó en caja o en línea) → NOT_PACKAGE', async () => {
    reserva()
    movimientos()
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_PACKAGE' })
  })

  it('«Sí llegó» con 2 lugares y 1 re-descontado → da sello', async () => {
    reserva({ partySize: 2 })
    movimientos(redeem(2), refund(2), redeem(1))
    expect(await decidir()).toEqual({ da: true })
  })

  it('«Sí llegó» sin re-descontar nada (CREDIT_NOT_RECONSUMED total) → NOT_PACKAGE', async () => {
    reserva({ partySize: 2 })
    movimientos(redeem(2), refund(2))
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_PACKAGE' })
  })

  it('reserva de un pase (TotalPass/Wellhub) → PASS_BOOKING', async () => {
    reserva({ pase: true })
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: false, motivo: 'PASS_BOOKING' })
  })

  it.each(['NO_SHOW', 'CANCELLED', 'CONFIRMED', 'PENDING'])('%s → NOT_ARRIVED', async status => {
    reserva({ status })
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_ARRIVED' })
  })

  it('CHECKED_IN sin hora de llegada → NOT_ARRIVED', async () => {
    reserva({ checkedInAt: null })
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_ARRIVED' })
  })

  it('la reserva no existe en el negocio → NOT_ARRIVED', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(null as never)
    expect(await decidir()).toEqual({ da: false, motivo: 'NOT_ARRIVED' })
  })

  it('COMPLETED también da sello', async () => {
    reserva({ status: 'COMPLETED' })
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: true })
  })

  it('listas vacías («Todas las compras dan sello») → NOT_QUALIFYING: la llegada no sella', async () => {
    reserva()
    movimientos(redeem(1))
    expect(await decidir(lista())).toEqual({ da: false, motivo: 'NOT_QUALIFYING' })
  })

  it('la clase pagada no está en la lista → NOT_QUALIFYING', async () => {
    reserva()
    movimientos(redeem(1))
    expect(await decidir(lista({ productos: [OTRA] }))).toEqual({ da: false, motivo: 'NOT_QUALIFYING' })
  })

  it('r4 #2: clase cancelada DESPUÉS de una llegada ya marcada (también con el toque adelantado 60 s) → da sello; ni se lee la clase', async () => {
    reserva({ checkedInAt: new Date('2026-12-03T15:59:00Z') })
    movimientos(redeem(1))
    expect(await decidir()).toEqual({ da: true })
    expect(prismaMock.classSession.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.classSession.findUnique).not.toHaveBeenCalled()
  })

  it('lee la reserva y las categorías SÓLO del negocio, con tope', async () => {
    reserva({ productId: null, productIds: [CLASE, OTRA] })
    movimientos(redeem(1, CLASE), redeem(1, OTRA))
    await decidir(lista({ categorias: ['nada'] }))
    expect((prismaMock.reservation.findFirst.mock.calls[0][0] as any).where).toEqual({ id: 'r', venueId: 'v' })
    const productos = prismaMock.product.findMany.mock.calls[0][0] as any
    expect(productos.where).toEqual({ id: { in: [CLASE, OTRA] }, venueId: 'v' })
    expect(productos.take).toBe(2)
  })
})

describe('partesVivasDeLaLlegada', () => {
  it('las vivas las filtra la base (NOT EXISTS de la REVERSAL de su misma parte), sin tope de lectura (código r1 #4)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ part: 100, stampCardId: 'c2' }] as never)
    expect(await partesVivasDeLaLlegada(prismaMock as never, { venueId: 'v', reservationId: 'r' })).toEqual([
      { part: 100, stampCardId: 'c2' },
    ])
    const [plantilla, ...valores] = prismaMock.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]]
    const sql = plantilla.join('?')
    expect(sql).toMatch(/type = 'EARN'/)
    expect(sql).toMatch(/NOT EXISTS/)
    expect(sql).toMatch(/r\.type = 'REVERSAL' AND r\.part = e\.part/)
    expect(valores).toEqual(['v', 'r'])
    expect(prismaMock.stampEvent.findMany).not.toHaveBeenCalled()
  })

  it('sin asientos → ninguna', async () => {
    prismaMock.$queryRaw.mockResolvedValue([] as never)
    expect(await partesVivasDeLaLlegada(prismaMock as never, { venueId: 'v', reservationId: 'r' })).toEqual([])
  })
})
