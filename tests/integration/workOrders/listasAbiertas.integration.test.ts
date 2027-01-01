import type { McpScope } from '@/mcp/scope'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerOverviewTools } from '@/mcp/tools/overview'
import assistant from '@/services/dashboard/assistant.dashboard.service'
import { juntarFichas } from '@/services/dashboard/juntarFichas.service'
import { listOpenOrdersBrief } from '@/services/dashboard/openOrders.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { listOrders, type ListOrdersInput } from '@/services/mobile/order.mobile.service'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { getOrders } from '@/services/tpv/order.tpv.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// Permisos y plan del asistente no se prueban aquí; el filtro por sucursal es el de siempre.
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: jest.fn(),
    tienePermiso: (permiso: string) => permiso === 'orders:read',
  }),
}))

/**
 * Encargos, bloque 1a-2: una cuenta con abonos y el trabajo a tiempo no es una cuenta abierta. La que está en curso no sale ni suma en
 * ninguna lista; la entregada debiendo sale donde sale cualquier fiada; la pagada, donde sale cualquier venta; y las demás, como hoy. La que
 * se mandó a la terminal (1a-3a) sigue en curso: sólo la enseña ella, en «Cuentas por cobrar».
 */
describe('Encargos: las listas de cuentas abiertas', () => {
  const { sucursal, persona, cliente, muchos, limpiar } = escenarioDeEncargos()
  afterAll(limpiar)

  /** Lo que debe cada una: distinto por tipo, para que la suma diga cuáles entraron. */
  const DEBE = { abierta: 1, fiada: 10, fiadaDeEncargo: 100, enCurso: 1000, enLaTerminal: 10_000, pagadaDeEncargo: 0 }
  type Tipo = keyof typeof DEBE
  type Cuenta = { id: string; tipo: Tipo; createdAt: Date }
  const HACE_UN_RATO = Date.now() - 60 * 60_000
  let folio = 0

  const encargoDe = async (v: string, customerId: string) => {
    const { id } = await crearEncargo(v, alta(customerId), { staffId: await persona(), verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  /** De un encargo: lo que debe más $40 ya abonados. Sin encargo: abierta en caja o en «Pagar después». */
  const crear = async (v: string, tipo: Tipo, customerId: string, cuando: Date): Promise<Cuenta> => {
    const debe = DEBE[tipo]
    const { id, createdAt } =
      tipo === 'abierta' || tipo === 'fiada'
        ? await prisma.order.create({
            data: {
              venueId: v,
              orderNumber: `N-00${++folio}`,
              subtotal: debe,
              taxAmount: 0,
              total: debe,
              remainingBalance: debe,
              status: 'CONFIRMED',
              payLater: tipo === 'fiada',
              customerName: 'Cliente Prueba',
              customerId,
              orderCustomers: { create: { customerId, isPrimary: true } },
              createdAt: cuando,
            },
          })
        : await cuentaDeEncargo(await encargoDe(v, customerId), {
            total: debe + 40,
            abonos: [{ importe: 40, cuando }],
            fiada: tipo === 'fiadaDeEncargo',
            ...(tipo === 'pagadaDeEncargo' && { pagadaEn: cuando }),
          })
    if (tipo === 'enLaTerminal') await prisma.order.update({ where: { id }, data: { terminalRequestedAt: new Date() } })
    return { id, tipo, createdAt }
  }

  describe('dos de cada tipo, salteadas', () => {
    let v = ''
    let staffId = ''
    /** De la más vieja a la más nueva. */
    const cuentas: Cuenta[] = []
    const son = (...tipos: Tipo[]) => cuentas.filter(c => tipos.includes(c.tipo)).map(c => c.id)
    const alReves = (ids: string[]) => [...ids].reverse()
    const ids = (filas: { id: string }[]) => filas.map(f => f.id)

    beforeAll(async () => {
      v = await sucursal()
      staffId = await persona(v)
      const customerId = await cliente(v)
      const tipos = Object.keys(DEBE) as Tipo[]
      for (const [i, tipo] of [...tipos, ...tipos].entries()) {
        cuentas.push(await crear(v, tipo, customerId, new Date(HACE_UN_RATO + i * 60_000)))
      }
    })

    it('soporte: el total, y las más viejas hasta su tope', async () => {
      const { total, orders } = await listOpenOrdersBrief(v, new Date(HACE_UN_RATO), 4)
      const abiertas = son('abierta', 'fiada', 'fiadaDeEncargo')
      expect(total).toBe(6)
      expect(orders.map(o => o.createdAt)).toEqual(abiertas.slice(0, 4).map(id => cuentas.find(c => c.id === id)!.createdAt))
    })

    it('el asistente: `open_orders` y el resumen del día', async () => {
      const tools = new Map<string, (a: object) => Promise<{ content: { text: string }[] }>>()
      const server = { tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never
      const scope = { staffId, activeOrg: 'o', allowedVenueIds: [v], perVenueAccess: new Map() } as unknown as McpScope
      registerOrderTools(server, scope)
      registerOverviewTools(server, scope)
      const tool = async (nombre: string, args: object = {}) =>
        JSON.parse((await tools.get(nombre)!({ venueId: v, ...args })).content[0].text)

      const abiertas = await tool('open_orders', { limit: 4 })
      expect(ids(abiertas.orders)).toEqual(son('abierta', 'fiada', 'fiadaDeEncargo').slice(0, 4))
      expect(abiertas.outstanding).toMatchObject({ openOrders: 6, totalOwed: 222, alreadyPaid: 80 })
      expect((await tool('today_overview')).openTabs).toEqual({ count: 6, owed: 222 })
    })

    it('el asistente del panel: las pendientes y las alertas', async () => {
      const { total, byStatus } = await SharedQueryService.getPendingOrders(v)
      expect([total, byStatus.confirmed]).toEqual([6, 6])
      expect(await (assistant as any).getAlertsData(v)).toMatchObject({ ordenesPendientes: 6 })
    })

    it('POS, «Cierre del día»: sólo la que nadie mandó a «Pagar después»', async () => {
      expect((await getEndOfDaySummary(v)).openChecks).toEqual({ count: 2, totalCents: 200 })
    })

    // «Cuentas abiertas» e «Historial de ventas» son la misma lista: las apps mandan `search` y `status`.
    const TODAS: Tipo[] = ['abierta', 'fiada', 'fiadaDeEncargo', 'pagadaDeEncargo']
    it.each<[filtro: string, Partial<ListOrdersInput>, Tipo[]]>([
      ['sin filtros', {}, TODAS],
      ['las abiertas', { status: 'PENDING,CONFIRMED,PREPARING,READY' }, ['abierta', 'fiada', 'fiadaDeEncargo']],
      ['las cobradas', { status: 'COMPLETED' }, ['pagadaDeEncargo']],
      ['las que deben', { paymentStatus: 'PENDING,PARTIAL' }, ['abierta', 'fiada', 'fiadaDeEncargo']],
      ['por folio con letras', { search: 'e-' }, ['fiadaDeEncargo', 'pagadaDeEncargo']],
      ['por folio con números', { search: '00' }, TODAS],
      ['abiertas, por folio', { search: '00', status: 'CONFIRMED' }, ['abierta', 'fiada', 'fiadaDeEncargo']],
      ['quien sólo ve lo suyo y lo que se debe', { alcance: { todo: false, staffId: 'otra' } }, ['abierta', 'fiada', 'fiadaDeEncargo']],
      ['lo mismo, por folio', { alcance: { todo: false, staffId: 'otra' }, search: '00' }, ['abierta', 'fiada', 'fiadaDeEncargo']],
    ])('POS, «Cuentas abiertas» e «Historial», %s: las páginas van llenas y cuadran con el total', async (_filtro, filtro, tipos) => {
      const esperadas = alReves(son(...tipos))
      const paginas = Math.ceil(esperadas.length / 3)
      for (let page = 1; page <= paginas; page++) {
        const { data, meta } = await listOrders(v, { page, pageSize: 3, ...filtro })
        expect(ids(data)).toEqual(esperadas.slice((page - 1) * 3, page * 3))
        expect(meta).toMatchObject({ total: esperadas.length, pageCount: paginas })
      }
    })

    it.each<[lista: string, Parameters<typeof getOrders>[2], Tipo[]]>([
      ['abiertas', {}, ['abierta']],
      ['por cobrar', { onlyPayLater: true }, ['fiada', 'fiadaDeEncargo']],
      ['todas', { includePayLater: true }, ['abierta', 'fiada', 'fiadaDeEncargo']],
    ])('terminal, %s', async (_lista, opciones, tipos) => {
      expect(ids(await getOrders(v, undefined, opciones))).toEqual(alReves(son(...tipos)))
    })

    it.each([
      ['sin buscar', undefined, ['fiada', 'fiadaDeEncargo', 'enLaTerminal']],
      ['por nombre', 'cliente', ['fiada', 'fiadaDeEncargo', 'enLaTerminal']],
      ['por folio con letras', 'e-', ['fiadaDeEncargo', 'enLaTerminal']],
      ['por folio con números', '00', ['fiada', 'fiadaDeEncargo', 'enLaTerminal']],
    ] as [string, string | undefined, Tipo[]][])('terminal, «Cuentas por cobrar», %s', async (_como, q, tipos) => {
      const esperadas = alReves(son(...tipos))
      const { cuentas: filas, total } = await cuentasPorCobrar(v, { q })
      expect([ids(filas), total]).toEqual([esperadas, esperadas.length])
    })
  })

  it('terminal, «Cuentas por cobrar»: 500 encargos en curso con ese nombre no esconden la que sí debe', async () => {
    const v = await sucursal()
    const { id } = await crear(v, 'fiada', await cliente(v), new Date(HACE_UN_RATO))
    // El nombre escrito en la cuenta no es el de su ficha: sólo se encuentra por la cuenta.
    await prisma.order.update({ where: { id }, data: { customerName: 'Ramona' } })
    await muchos(v, 500)
    await prisma.$executeRaw`
      INSERT INTO "Order" (id, "venueId", "workOrderId", "orderNumber", "customerName", "payLater", status, subtotal, "taxAmount", total, "createdAt", "updatedAt")
      SELECT 'c' || substr(md5(id), 1, 24), "venueId", id, 'E-' || number, 'Ramona', false, 'CONFIRMED', 100, 0, 100, now() AT TIME ZONE 'UTC', now()
      FROM "WorkOrder" WHERE "venueId" = ${v}`
    expect(await cuentasPorCobrar(v, { q: 'ramona' })).toMatchObject({ total: 1, cuentas: [{ id }] })
  })

  describe('«Juntar clientes»', () => {
    const foto = (id: string) =>
      prisma.order.findUniqueOrThrow({
        where: { id },
        select: {
          createdAt: true,
          status: true,
          paymentStatus: true,
          total: true,
          paidAmount: true,
          remainingBalance: true,
          payments: { select: { id: true, amount: true, status: true, createdAt: true } },
        },
      })
    /** La ficha que se va trae una cuenta de ese tipo. */
    const juntarCon = async (tipo: Tipo) => {
      const v = await sucursal()
      const quedaId = await cliente(v, { phone: '5550000001' })
      const seVa = await cliente(v, { phone: '+525550000001' })
      const { id } = await crear(v, tipo, seVa, new Date(HACE_UN_RATO))
      const antes = await foto(id)
      const junta = await juntarFichas({ venueId: v, quedaId, seVanIds: [seVa] }, { motivo: 'Prueba' })
      return { id, quedaId, seVa, antes, junta }
    }

    it.each<[como: string, Tipo]>([
      ['en curso', 'enCurso'],
      ['esperando en la terminal', 'enLaTerminal'],
      ['ya pagada', 'pagadaDeEncargo'],
    ])('un encargo con su cuenta %s no frena: pasa a la ficha que queda, con su fecha, sus cobros y su saldo', async (_como, tipo) => {
      const { id, quedaId, antes, junta } = await juntarCon(tipo)
      expect(junta).toMatchObject({ juntadas: true })
      expect(await foto(id)).toEqual(antes)
      const { customerId, workOrder, orderCustomers } = await prisma.order.findUniqueOrThrow({
        where: { id },
        select: {
          customerId: true,
          workOrder: { select: { customerId: true } },
          orderCustomers: { select: { customerId: true, isPrimary: true } },
        },
      })
      expect([customerId, workOrder!.customerId]).toEqual([quedaId, quedaId])
      expect(orderCustomers).toEqual([{ customerId: quedaId, isPrimary: true }])
    })

    it.each<[como: string, Tipo]>([
      ['una venta sin cobrar', 'abierta'],
      ['una deuda', 'fiada'],
      ['un encargo entregado debiendo', 'fiadaDeEncargo'],
    ])('%s sigue frenando', async (_como, tipo) => {
      const { id, seVa, antes, junta } = await juntarCon(tipo)
      expect(junta).toMatchObject({ juntadas: false, frenos: [{ motivo: 'tiene una cuenta abierta' }] })
      expect(await foto(id)).toEqual(antes)
      expect(await prisma.order.findUniqueOrThrow({ where: { id }, select: { customerId: true } })).toEqual({ customerId: seVa })
    })
  })
})
