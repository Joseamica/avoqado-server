/**
 * S9 v5 (B4, U7): la cocina «en duda, manda». En un folio «Nadie» sellado (vencido, cancelado o rechazado alguna vez), el armado se
 * suprime SÓLO si ningún renglón se creó ni se modificó desde T − 5 s (T = la menor de sus fechas de cierre); si alguien tocó algo, se
 * arma exactamente como sin sello. Aquí sólo la forma (qué se pregunta bajo el candado y qué se arma); los casos de punta a punta van en
 * `tests/integration/online-ordering/folios.integration.test.ts` (K1–K11).
 */
jest.mock('@/services/kds/kitchenDisplayStations', () => ({
  __esModule: true,
  estacionesDelNegocio: jest.fn(async () => ({
    routing: { defaultStationId: 'cstation00000000000000001', activeStationIds: new Set(['cstation00000000000000001']) },
    screens: [{ id: 'cstation00000000000000001', since: new Date(0) }],
  })),
  cocinaEnPantalla: jest.fn(async () => true),
}))
jest.mock('@/services/kds/kitchenTicketPlanning', () => ({ __esModule: true, planKitchenTickets: jest.fn(() => []) }))

import { prismaMock } from '@tests/__helpers__/setup'
import { authorKitchenTickets, type KitchenTrigger } from '@/services/kds/kitchenTicketAuthoring.service'
import { planKitchenTickets } from '@/services/kds/kitchenTicketPlanning'

const VENUE = 'cvenue000000000000000001a'
const ORDER = 'corder000000000000000001a'
const T = new Date('2026-11-10T12:00:00.000Z')
const RENGLON = {
  id: 'citem000000000000000001aa',
  productId: 'cprod000000000000000001aa',
  productName: 'Flautas',
  quantity: 1,
  notes: null,
  externalId: null,
  sentToKitchenAt: null,
  createdAt: new Date('2026-11-10T11:00:00.000Z'),
  serviceCourse: null,
  orderPromotionId: null,
  areaTicketLineId: null,
  releasedAreaTicketLineId: null,
  giftCardId: null,
  weightQuantity: null,
  weightUnit: null,
  product: { name: 'Flautas', categoryId: null, printStationId: null, category: null },
  modifiers: [],
}

type Folio = {
  status?: string
  requiresAcceptance: boolean
  salidaDeReservaId?: string | null
  arrivedAt?: Date | null
  createdAt?: Date
  expiredAt?: Date | null
  cancelledAt?: Date | null
  cancelledBy?: string | null
  rejectedAt?: Date | null
} | null
function base(o: { folio?: Folio; status?: string; tocado?: boolean; horaDelCobro?: Date | null; tardios?: number } = {}) {
  const folio = o.folio === undefined ? { requiresAcceptance: false, expiredAt: T } : o.folio
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
  ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async () => [{ id: ORDER }])
  prismaMock.order.findFirst.mockImplementation((async ({ select }: any) =>
    select?.onlineOrder
      ? {
          status: o.status ?? 'COMPLETED',
          ...(o.horaDelCobro !== undefined ? { loyaltySaleAt: o.horaDelCobro } : {}),
          onlineOrder: folio
            ? {
                createdAt: new Date('2026-11-10T11:30:00.000Z'),
                expiredAt: null,
                cancelledAt: null,
                cancelledBy: null,
                rejectedAt: null,
                ...folio,
              }
            : null,
        }
      : {
          id: ORDER,
          orderNumber: 'F-1',
          externalId: null,
          tableId: null,
          type: 'PICKUP',
          source: 'WEB',
          status: o.status ?? 'COMPLETED',
        }) as any)
  prismaMock.orderItem.findFirst.mockImplementation((async ({ where }: any) =>
    where.OR ? (o.tocado ? { id: RENGLON.id } : null) : null) as any)
  prismaMock.orderItem.findMany.mockResolvedValueOnce([RENGLON] as any).mockResolvedValue([])
  prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
  // hz:dcc49fe5:D1: la cobertura se lee como unidades ya mandadas por renglón (Σ por `groupBy`).
  prismaMock.kdsOrderItem.groupBy.mockResolvedValue([] as any)
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.payment.count.mockResolvedValue(o.tardios ?? 1) // regla C: los cobros que llegaron desde el cierre
}
const tocadoLeido = () => prismaMock.orderItem.findFirst.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.where.OR)

beforeEach(() => {
  ;(planKitchenTickets as jest.Mock).mockClear()
})

describe('authorKitchenTickets · folio sellado (S9 v5, U7)', () => {
  it('sin sello (un folio que nunca se anuló, «Mi equipo» o una cuenta sin folio): arma como hoy, sin preguntar nada más', async () => {
    for (const folio of [{ requiresAcceptance: false }, { requiresAcceptance: true, expiredAt: T }, null]) {
      prismaMock.orderItem.findFirst.mockReset()
      base({ folio })
      await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'PAID' })
      expect(planKitchenTickets).toHaveBeenCalled()
      expect(tocadoLeido()).toBeUndefined()
      ;(planKitchenTickets as jest.Mock).mockClear()
    }
  })

  it.each<KitchenTrigger>(['PAID', 'ROUND', 'SWEEP', 'LEGACY_POST'])(
    'sellado y NADA tocado desde T − 5 s (%s): 0 comandas y la marca se limpia con la guarda <= startedAt',
    async trigger => {
      prismaMock.orderItem.findFirst.mockReset()
      base()
      await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger })).resolves.toEqual({ ticketIds: [] })
      expect(planKitchenTickets).not.toHaveBeenCalled()
      expect(prismaMock.kdsOrderItem.createMany).not.toHaveBeenCalled()
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER, venueId: VENUE, kitchenPendingAt: { lte: expect.any(Date) } },
        data: { kitchenPendingAt: null },
      })
    },
  )

  // hz:be9ff982:D1: `arrivedAt` lo escriben sólo «aceptar» (uno de salida) y «Ya llegó» (uno pagado con tarjeta): en los dos, un cierre de
  // antes de soltarlo ya no cuenta, y el de después suprime como en cualquier folio.
  it.each([
    ['antes de que llegara: se arma', '2026-11-10T12:10:00.000Z', true],
    ['después de que llegó: la supresión sigue', '2026-11-10T11:50:00.000Z', false],
  ])('pagado con tarjeta que esperó su llegada y se cerró %s', async (_caso, arrivedAt, arma) => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ folio: { requiresAcceptance: false, expiredAt: T, arrivedAt: new Date(arrivedAt) } })
    await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'ROUND' })
    expect((planKitchenTickets as jest.Mock).mock.calls.length > 0).toBe(arma)
  })

  const DE_SALIDA = { requiresAcceptance: false, salidaDeReservaId: 'creserva0000000000000001a' }
  // Shake al salir (hz:a5bfc2b4:D1): sólo lo suelta «aceptar». Pagado y sin soltar no se arma, sea cual sea la hora de su clase.
  it.each<[string, Date | null]>([
    ['PENDING_ACCEPTANCE', null],
    ['AWAITING_ARRIVAL', null],
    ['EXPIRED', T],
    ['CANCELLED_BY_CUSTOMER', T],
    ['CANCELLED_BY_STAFF', T],
    ['REJECTED', T],
  ])(
    'uno de salida que nadie ha soltado (%s): 0 comandas aunque se haya cobrado a tiempo, la marca se limpia y no se lee nada más',
    async (status, expiredAt) => {
      prismaMock.orderItem.findFirst.mockReset()
      base({ folio: { ...DE_SALIDA, status, expiredAt, arrivedAt: null }, horaDelCobro: new Date('2026-11-10T11:55:00.000Z') })
      await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'PAID' })).resolves.toEqual({ ticketIds: [] })
      expect(planKitchenTickets).not.toHaveBeenCalled()
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER, venueId: VENUE, kitchenPendingAt: { lte: expect.any(Date) } },
        data: { kitchenPendingAt: null },
      })
      expect(tocadoLeido()).toBeUndefined()
      expect(JSON.stringify((prismaMock.$queryRaw as jest.Mock).mock.calls)).not.toContain('cadena') // su clase
    },
  )

  // El cierre de antes de soltarlo ya se resolvió ahí; el de después cuenta como en cualquier folio.
  const minutos = (n: number) => new Date(T.getTime() + n * 60_000)
  it.each<[string, Omit<NonNullable<Folio>, 'requiresAcceptance'>, Date | null]>([
    ['un minuto antes de soltarlo', { cancelledAt: T, arrivedAt: minutos(1) }, null],
    ['en el mismo instante en que lo soltó', { cancelledAt: T, arrivedAt: T }, null],
    ['un minuto después de soltarlo', { cancelledAt: T, arrivedAt: minutos(-1) }, T],
    ['antes y otra vez después: sólo cuenta el segundo', { expiredAt: minutos(-9), arrivedAt: minutos(-1), cancelledAt: T }, T],
  ])('uno de salida que «aceptar» soltó y que se cerró %s', async (_caso, folio, cuenta) => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ folio: { ...DE_SALIDA, status: 'CANCELLED_BY_STAFF', ...folio } })
    await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'ROUND' })
    expect((planKitchenTickets as jest.Mock).mock.calls.length > 0).toBe(!cuenta)
    expect(tocadoLeido()?.where.OR[0].createdAt.gte).toEqual(cuenta ? new Date(cuenta.getTime() - 5_000) : undefined)
  })

  it('sellado y un renglón creado o tocado desde T − 5 s: arma exactamente como sin sello', async () => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ tocado: true })
    await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'PAID' })
    expect(planKitchenTickets).toHaveBeenCalled()
  })

  it('T es la MENOR de las fechas de cierre, con 5 s de holgura y comparación inclusiva sobre createdAt y updatedAt', async () => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ folio: { requiresAcceptance: false, expiredAt: T, cancelledAt: new Date('2026-11-10T11:00:00.000Z') } })
    await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'SWEEP' })
    const desde = new Date('2026-11-10T10:59:55.000Z')
    expect(tocadoLeido()).toEqual({
      where: { orderId: ORDER, OR: [{ createdAt: { gte: desde } }, { updatedAt: { gte: desde } }] },
      select: { id: true },
    })
  })

  it.each<KitchenTrigger>(['PAID', 'ROUND', 'SWEEP', 'LEGACY_POST'])(
    'regla C (founder, 10-nov): sellado y nada tocado, pero cobrado en la caja ANTES de T (%s) ⇒ arma como sin sello, sin preguntar por renglones',
    async trigger => {
      prismaMock.orderItem.findFirst.mockReset()
      base({ horaDelCobro: new Date('2026-11-10T11:55:00.000Z') }) // folio de las 11:30, cobrado a las 11:55, venció a las 12:00
      await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger })
      expect(planKitchenTickets).toHaveBeenCalled()
      expect(tocadoLeido()).toBeUndefined()
    },
  )

  it.each([
    ['después de T', new Date('2026-11-10T12:15:00.000Z'), undefined],
    ['justo en T', T, undefined],
    ['sin hora', null, undefined],
    ['antes de que existiera el folio (reloj sin hora)', new Date('2026-11-10T11:00:00.000Z'), undefined],
    // La fecha del sello (la conciliación la pone al llegar el dinero) y la de «cancelado por otra vía» se escriben DESPUÉS de anular.
    ['antes del sello sin quién (no es fecha exacta)', new Date('2026-11-10T11:55:00.000Z'), { cancelledAt: T, cancelledBy: null }],
    [
      'antes de «cancelado por otra vía» (no es fecha exacta)',
      new Date('2026-11-10T11:55:00.000Z'),
      { cancelledAt: T, cancelledBy: 'ORDER_CANCELLED_ELSEWHERE' },
    ],
  ])('regla C: cobrado %s ⇒ la supresión de B4 sigue (0 comandas, la marca se limpia)', async (_c, hora, cierre) => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ horaDelCobro: hora as Date | null, ...(cierre ? { folio: { requiresAcceptance: false, ...cierre } } : {}) })
    await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'ROUND' })).resolves.toEqual({ ticketIds: [] })
    expect(planKitchenTickets).not.toHaveBeenCalled()
    expect(tocadoLeido()).toBeDefined()
  })

  it('regla C (Codex r1 #2): cobrado antes de T, pero DOS cobros llegaron desde el cierre ⇒ la supresión de B4 sigue', async () => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ horaDelCobro: new Date('2026-11-10T11:55:00.000Z'), tardios: 2 })
    await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'SWEEP' })).resolves.toEqual({ ticketIds: [] })
    expect(planKitchenTickets).not.toHaveBeenCalled()
    expect(prismaMock.payment.count).toHaveBeenCalledWith({
      where: {
        venueId: VENUE,
        orderId: ORDER,
        status: 'COMPLETED',
        amount: { gt: 0 },
        OR: [{ createdAt: { gte: T } }, { updatedAt: { gte: T } }],
      },
    })
  })

  it('la relectura bajo el candado trae la hora del cobro y la creación del folio (una consulta, sin otra lectura)', async () => {
    prismaMock.orderItem.findFirst.mockReset()
    base()
    await authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'SWEEP' })
    const relectura = prismaMock.order.findFirst.mock.calls.map((c: any[]) => c[0]).find((a: any) => a.select?.onlineOrder)
    expect(relectura.select).toEqual({
      table: { select: { number: true } },
      kitchenPendingAt: true,
      status: true,
      loyaltySaleAt: true,
      onlineOrder: {
        select: {
          // hz:a5bfc2b4:D1: uno de salida que «aceptar» todavía no suelta no se arma; al que soltó no le toca lo del dinero tardío.
          id: true,
          status: true,
          salidaDeReservaId: true,
          arrivedAt: true,
          // hz:be9ff982:D1: con esto se reconoce al pagado con tarjeta que nunca llegó.
          pickupDeadlineAt: true,
          requiresAcceptance: true,
          createdAt: true,
          expiredAt: true,
          cancelledAt: true,
          cancelledBy: true,
          rejectedAt: true,
          // D661 (Task 5): la devolución reservada o hecha frena el armado nuevo.
          refundRequestedAt: true,
          refundedAt: true,
        },
      },
    })
  })

  it('D661 (Task 5): con la devolución reservada o hecha no se arma comanda NUEVA; la marca se limpia (si la devolución falla, su retiro la vuelve a poner)', async () => {
    for (const marca of ['refundRequestedAt', 'refundedAt']) {
      prismaMock.orderItem.findFirst.mockReset()
      prismaMock.order.updateMany.mockClear()
      prismaMock.kdsOrderItem.createMany.mockClear()
      ;(planKitchenTickets as jest.Mock).mockClear()
      // Un pedido con tarjeta de «Nadie» cobrado y por entregar (nunca anulado), con la comanda de pantalla sin armar.
      base({ folio: { requiresAcceptance: false, [marca]: T } as Folio, status: 'CONFIRMED' })
      await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'SWEEP' })).resolves.toEqual({ ticketIds: [] })
      expect(planKitchenTickets).not.toHaveBeenCalled()
      expect(prismaMock.kdsOrderItem.createMany).not.toHaveBeenCalled()
      expect(tocadoLeido()).toBeUndefined()
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER, venueId: VENUE, kitchenPendingAt: { lte: expect.any(Date) } },
        data: { kitchenPendingAt: null },
      })
    }
  })

  it('cuenta cancelada: como hoy (nada que cocinar, sin preguntar por renglones)', async () => {
    prismaMock.orderItem.findFirst.mockReset()
    base({ status: 'CANCELLED' })
    await expect(authorKitchenTickets({ venueId: VENUE, orderId: ORDER, trigger: 'SWEEP' })).resolves.toEqual({ ticketIds: [] })
    expect(tocadoLeido()).toBeUndefined()
    expect(planKitchenTickets).not.toHaveBeenCalled()
  })
})
