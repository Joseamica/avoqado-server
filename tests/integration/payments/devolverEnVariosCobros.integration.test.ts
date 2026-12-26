// tests/integration/payments/devolverEnVariosCobros.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL · hz:801a9cf9:D2: un producto que se pagó entre varios cobros se devuelve en UNA devolución. El servidor
 * dice de qué cobro sale cada peso (`previewRefund`), la pantalla lo enseña y al confirmar se escribe eso mismo, todo o nada.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/payments/devolverEnVariosCobros.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { issueRefund as issueRefundDelPanel } from '@/controllers/dashboard/refund.dashboard.controller'
import { logAction } from '@/services/dashboard/activity-log.service'
import { previewRefund, refundPayment } from '@/services/dashboard/reembolsoEnVariosCobros.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import { postCashRefundToDrawer } from '@/services/shared/cashDrawerPosting'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  orden,
} from '../commission/_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(() => jest.clearAllMocks())
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

type Pago = { monto: number; propina?: number } & Prisma.PaymentUncheckedUpdateInput
/** Una cuenta pagada con estos cobros (efectivo, salvo que digan otra cosa). */
async function cuenta(productos: Array<{ precio: number; cantidad?: number }>, cobros: Pago[], servicio = 0) {
  const general = await categoria(m)
  const subtotal = productos.reduce((s, p) => s + p.precio * (p.cantidad ?? 1), 0)
  const orderId = await orden(m, { subtotal, cargo: servicio, renglones: productos.map(p => ({ ...p, categoryId: general })) })
  if (servicio)
    await prisma.orderServiceCharge.create({
      data: { orderId, name: 'Servicio', type: 'PERCENTAGE', value: (servicio / subtotal) * 100, amount: servicio, taxable: true },
    })
  const pagos: string[] = []
  for (const { monto, propina, ...otro } of cobros) {
    const id = await cobro(m, orderId, monto, { propina })
    if (Object.keys(otro).length) await prisma.payment.update({ where: { id }, data: otro })
    pagos.push(id)
  }
  const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })
  return { orderId, pagos, ids: items.map(i => i.id) }
}
const TRANSFERENCIA = { method: 'BANK_TRANSFER' as const }
const TERMINAL = { method: 'CREDIT_CARD' as const, source: 'TPV' as const }

const ver = (paymentId: string, orderItemId: string, o: { quantity?: number; includeTip?: boolean } = {}) =>
  previewRefund({ venueId: m.venueId, paymentId, items: [{ orderItemId, quantity: o.quantity }], includeTip: o.includeTip })
type Partes = NonNullable<Awaited<ReturnType<typeof previewRefund>>['parts']>
const confirmar = (
  paymentId: string,
  orderItemId: string,
  parts: Partes,
  o: { llave?: string; quantity?: number; staffId?: string } = {},
) =>
  refundPayment({
    venueId: m.venueId,
    paymentId,
    items: [{ orderItemId, quantity: o.quantity }],
    parts: parts.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents })),
    idempotencyKey: o.llave ?? 'llave-de-prueba-0001',
    reason: 'RETURNED_GOODS',
    staffId: o.staffId ?? m.owner,
  })
const devoluciones = (orderId: string) =>
  prisma.payment.findMany({ where: { orderId, type: 'REFUND' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20 })
const datos = (p: { processorData: Prisma.JsonValue }) => p.processorData as any

describe('un producto pagado en dos cobros se devuelve en una sola devolución', () => {
  it('🔴 $800 en efectivo $300 + transferencia $500: enseña las dos partes, escribe eso y el producto queda devuelto UNA vez', async () => {
    m = await crearMundoComisiones('grupo-basico')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500, ...TRANSFERENCIA }])

    const vista = await ver(pagos[0], ids[0])
    expect(vista).toMatchObject({
      totalCents: 80000,
      parts: [
        { paymentId: pagos[0], method: 'CASH', saleCents: 30000, tipCents: 0 },
        { paymentId: pagos[1], method: 'BANK_TRANSFER', saleCents: 50000, tipCents: 0 },
      ],
    })

    const r = await confirmar(pagos[0], ids[0], vista.parts!)
    expect(r).toMatchObject({ originalPaymentId: pagos[0], amount: 800, remainingRefundable: 0, status: 'COMPLETED' })

    const filas = await devoluciones(orderId)
    expect(filas.map(f => [datos(f).originalPaymentId, f.method, Number(f.amount)]).sort()).toEqual(
      [
        [pagos[0], 'CASH', -300],
        [pagos[1], 'BANK_TRANSFER', -500],
      ].sort(),
    )
    const renglones = filas.flatMap(f => datos(f).refundedItems)
    expect(renglones.reduce((s: number, i: any) => s + i.quantity, 0)).toBe(1)
    expect(renglones.reduce((s: number, i: any) => s + i.amountCents, 0)).toBe(80000)
    for (const f of filas) expect(datos(f).refundGroup).toMatchObject({ routePaymentId: pagos[0], totalCents: 80000 })

    for (const pago of pagos) {
      const detalle = await getTransactionDetail(m.venueId, pago)
      expect(detalle).toMatchObject({ remainingRefundable: 0 })
      expect(detalle.items[0]).toMatchObject({ refundedQty: 1, refundedAmount: 800, remainingQty: 0 })
    }
    // A la caja le toca cada fila con SU medio: sólo la de efectivo la mueve.
    expect((postCashRefundToDrawer as jest.Mock).mock.calls.map(([c]) => [c.method, c.amount]).sort()).toEqual([
      ['BANK_TRANSFER', 500],
      ['CASH', 300],
    ])
  })

  it('🔴 el reenvío con la misma llave contesta el MISMO grupo y no escribe otra vez', async () => {
    m = await crearMundoComisiones('grupo-reenvio')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500, ...TRANSFERENCIA }])
    const { parts } = await ver(pagos[0], ids[0])
    const primero = await confirmar(pagos[0], ids[0], parts!)
    const repetido = await confirmar(pagos[0], ids[0], parts!)

    expect(repetido).toEqual(primero)
    expect(await devoluciones(orderId)).toHaveLength(2)
    await expect(confirmar(pagos[0], ids[0], [{ ...parts![0], saleCents: 1 }, parts![1]])).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    })
  })

  it('🔴 se perdió la respuesta y la confirma OTRA persona con la misma llave: el mismo reembolso, a nombre de quien lo pidió', async () => {
    m = await crearMundoComisiones('grupo-otra-persona')
    // Repartido entre dos cobros.
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500, ...TRANSFERENCIA }])
    const { parts } = await ver(pagos[0], ids[0])
    const primero = await confirmar(pagos[0], ids[0], parts!, { staffId: m.ana })
    expect(await confirmar(pagos[0], ids[0], parts!, { staffId: m.bea })).toEqual(primero)
    const filas = await devoluciones(orderId)
    expect(filas).toHaveLength(2)
    expect(filas.map(f => f.processedById)).toEqual([m.ana, m.ana])

    // De un solo cobro y por importe: aquí nada más lo frenaba, porque todavía queda qué devolver.
    const otra = await cuenta([{ precio: 800 }], [{ monto: 800 }])
    const porImporte = (staffId: string) =>
      refundPayment({
        venueId: m.venueId,
        paymentId: otra.pagos[0],
        amount: 30000,
        idempotencyKey: 'llave-por-importe-1',
        reason: 'OTHER',
        staffId,
      })
    const uno = await porImporte(m.ana)
    expect(uno).toMatchObject({ amount: 300, remainingRefundable: 500 })
    expect(await porImporte(m.bea)).toMatchObject({ refundId: uno.refundId, amount: 300, remainingRefundable: 500 })
    expect(await devoluciones(otra.orderId)).toHaveLength(1)
  })

  it('🔴 dos cajas a la vez, desde cobros distintos: una gana y la otra no escribe nada', async () => {
    m = await crearMundoComisiones('grupo-dos-cajas')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500 }])
    const [a, b] = [await ver(pagos[0], ids[0]), await ver(pagos[1], ids[0])]
    const r = await Promise.allSettled([
      confirmar(pagos[0], ids[0], a.parts!, { llave: 'caja-uno-0001' }),
      confirmar(pagos[1], ids[0], b.parts!, { llave: 'caja-dos-0001' }),
    ])
    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    const filas = await devoluciones(orderId)
    expect(filas).toHaveLength(2)
    expect(filas.reduce((s, f) => s + Number(f.amount), 0)).toBe(-800)
  })

  it('🔴 el reparto cambió entre verlo y confirmarlo: 409 y no escribe nada', async () => {
    m = await crearMundoComisiones('grupo-cambio')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }, { precio: 200 }], [{ monto: 300 }, { monto: 700 }])
    const { parts } = await ver(pagos[0], ids[0])
    await refundPayment({ venueId: m.venueId, paymentId: pagos[0], amount: 10000, reason: 'OTHER', staffId: m.owner })

    await expect(confirmar(pagos[0], ids[0], parts!)).rejects.toMatchObject({ statusCode: 409, code: 'REFUND_SPLIT_CHANGED' })
    expect(await devoluciones(orderId)).toHaveLength(1)
    expect((await ver(pagos[0], ids[0])).parts!.map(p => p.saleCents)).toEqual([20000, 60000])
  })

  // Codex, desde la herramienta de la IA (hz:39ee10e9:D7): a la transferencia le quedan $800 y las partes salen idénticas.
  it.each([
    ['otra caja la anotó por importe', TRANSFERENCIA],
    ['la terminal la devolvió', TERMINAL],
  ])('🔴 con la ventana del panel abierta %s y el reparto no cambia: 409, no se paga dos veces', async (_caso, otroMedio) => {
    m = await crearMundoComisiones('grupo-misma-parte')
    const { orderId, pagos, ids } = await cuenta(
      [{ precio: 700 }, { precio: 1300 }],
      [{ monto: 600 }, { monto: 900, ...TRANSFERENCIA }, { monto: 500, ...otroMedio }],
    )
    const desdeElPanel = async (llave: string, vistas?: string[]) => {
      const vista = await ver(pagos[0], ids[0])
      return async () => {
        const [json, next] = [jest.fn(), jest.fn()]
        await issueRefundDelPanel(
          {
            params: { venueId: m.venueId, paymentId: pagos[0] },
            authContext: { userId: m.owner },
            body: {
              reason: 'RETURNED_GOODS',
              items: [{ orderItemId: ids[0] }],
              parts: vista.parts!.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents })),
              devolucionesDelFolioVistas: vistas ?? vista.devolucionesDelFolio,
              idempotencyKey: llave,
            },
          } as never,
          { status: () => ({ json }) } as never,
          next,
        )
        return next.mock.calls[0]?.[0] ?? json.mock.calls[0][0].data
      }
    }
    const antes = await ver(pagos[0], ids[0])
    const confirmarLoDeAntes = await desdeElPanel('panel-abierto-0001')
    if (otroMedio === TERMINAL)
      await recordRefund(
        m.venueId,
        {
          venueId: m.venueId,
          originalPaymentId: pagos[2],
          amount: 50000,
          reason: 'CUSTOMER_REQUEST',
          isPartialRefund: false,
          currency: 'MXN',
          idempotencyKey: `${m.key}-terminal`,
        } as never,
        m.owner,
      )
    else await refundPayment({ venueId: m.venueId, paymentId: pagos[1], amount: 10000, reason: 'OTHER', staffId: m.owner })
    expect((await ver(pagos[0], ids[0])).parts).toEqual(antes.parts)

    expect(await confirmarLoDeAntes()).toMatchObject({ statusCode: 409, code: 'PACK_NEW_REFUND' })
    expect(await devoluciones(orderId)).toHaveLength(1)

    // Ya vista, se decide otra vez; y el reenvío con su misma lista contesta lo hecho aunque ahora haya más devoluciones.
    const confirmarLoNuevo = await desdeElPanel('panel-abierto-0002')
    const hecho = await confirmarLoNuevo()
    expect(hecho).toMatchObject({ amount: 700 })
    expect(await confirmarLoNuevo()).toEqual(hecho)
    expect(await devoluciones(orderId)).toHaveLength(3)
  })

  it('si una parte falla al escribirse, no queda ninguna', async () => {
    m = await crearMundoComisiones('grupo-todo-o-nada')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500 }])
    const { parts } = await ver(pagos[0], ids[0])
    // Con la primera fila ya escrita, la segunda parte rechaza.
    await expect(
      refundPayment({
        venueId: m.venueId,
        paymentId: pagos[0],
        items: [{ orderItemId: ids[0] }],
        parts: parts!.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents })),
        idempotencyKey: 'llave-todo-o-nada',
        reason: 'RETURNED_GOODS',
        staffId: m.owner,
        reglasBajoCandado: async (_tx, c) => {
          if (c.original.id === pagos[1]) throw new Error('falla de prueba')
        },
      }),
    ).rejects.toThrow('falla de prueba')
    expect(await devoluciones(orderId)).toHaveLength(0)
  })

  it('«Incluir propina» regresa la de los cobros tocados, y arranca marcada sólo si se devuelve toda la venta', async () => {
    m = await crearMundoComisiones('grupo-propina')
    const { orderId, pagos, ids } = await cuenta(
      [{ precio: 800 }],
      [
        { monto: 300, propina: 30 },
        { monto: 500, propina: 50 },
      ],
    )
    expect(await ver(pagos[0], ids[0])).toMatchObject({ totalCents: 80000, tipAvailableCents: 8000, tipDefault: true })
    const con = await ver(pagos[0], ids[0], { includeTip: true })
    expect(con).toMatchObject({ totalCents: 88000 })
    expect(await confirmar(pagos[0], ids[0], con.parts!)).toMatchObject({ amount: 880 })
    expect((await devoluciones(orderId)).map(f => Number(f.tipAmount)).sort()).toEqual([-30, -50])
  })

  it('una pieza de tres en una cuenta de dos cobros que cabe en el abierto: una sola parte', async () => {
    m = await crearMundoComisiones('grupo-cabe')
    const { pagos, ids } = await cuenta([{ precio: 100, cantidad: 3 }], [{ monto: 150 }, { monto: 150 }])
    expect((await ver(pagos[0], ids[0], { quantity: 1 })).parts).toHaveLength(1)
    const dos = await ver(pagos[0], ids[0], { quantity: 2 })
    expect(dos.parts!.map(p => p.saleCents)).toEqual([15000, 5000])
    await confirmar(pagos[0], ids[0], dos.parts!, { quantity: 2 })
    expect((await getTransactionDetail(m.venueId, pagos[1])).items[0]).toMatchObject({ refundedQty: 2, remainingQty: 1 })
  })

  it('🔴 con servicio en %: regresa también el que el cobro abierto no alcanzaba', async () => {
    m = await crearMundoComisiones('grupo-servicio')
    const { pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 850 }, { monto: 30 }], 80)
    const vista = await ver(pagos[0], ids[0])
    expect(vista).toMatchObject({ totalCents: 88000 })
    expect(vista.parts!.map(p => p.saleCents)).toEqual([85000, 3000])
    expect(await confirmar(pagos[0], ids[0], vista.parts!)).toMatchObject({ amount: 880 })
  })

  it('el cobro abierto ya no tiene venta (sólo propina): sale del otro, y el reenvío se reconoce', async () => {
    m = await crearMundoComisiones('grupo-abierto-vacio')
    const { orderId, pagos, ids } = await cuenta([{ precio: 500 }, { precio: 300 }], [{ monto: 300, propina: 30 }, { monto: 500 }])
    await refundPayment({ venueId: m.venueId, paymentId: pagos[0], items: [{ orderItemId: ids[1] }], reason: 'OTHER', staffId: m.owner })
    const vista = await ver(pagos[0], ids[0])
    expect(vista.parts).toMatchObject([{ paymentId: pagos[1], saleCents: 50000 }])
    const primero = await confirmar(pagos[0], ids[0], vista.parts!)
    expect(await confirmar(pagos[0], ids[0], vista.parts!)).toEqual(primero)
    expect(await devoluciones(orderId)).toHaveLength(2)
  })
})

describe('lo que no entra en el grupo', () => {
  it('🔴 un cobro con tarjeta de NUESTRA terminal no aporta: dice por qué y nadie puede forzarlo', async () => {
    m = await crearMundoComisiones('grupo-terminal')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500, ...TERMINAL }])
    expect(await ver(pagos[0], ids[0])).toMatchObject({ parts: null, reason: 'NEEDS_TERMINAL', missingCents: 50000 })
    expect(await ver(pagos[1], ids[0])).toMatchObject({ parts: null, reason: 'NEEDS_TERMINAL' })
    const forzadas = [
      { paymentId: pagos[0], saleCents: 30000, tipCents: 0 },
      { paymentId: pagos[1], saleCents: 50000, tipCents: 0 },
    ] as Partes
    await expect(confirmar(pagos[0], ids[0], forzadas)).rejects.toMatchObject({ statusCode: 409 })
    expect(await devoluciones(orderId)).toHaveLength(0)
  })

  it('🔴 lo cobrado con una liga (en línea) no aporta: su dinero sale por el procesador, desde ese cobro', async () => {
    m = await crearMundoComisiones('grupo-liga')
    const LIGA = { method: 'CREDIT_CARD' as const, source: 'WEB' as const }
    const { pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500, ...LIGA }])
    expect(await ver(pagos[0], ids[0])).toMatchObject({ parts: null, reason: 'NOT_ENOUGH', missingCents: 50000 })
  })

  it('un cobro viejo sin `type` también es de la cuenta, y la bitácora cuenta todos los productos devueltos', async () => {
    m = await crearMundoComisiones('grupo-viejo')
    const c = await cuenta([{ precio: 300 }, { precio: 500 }], [{ monto: 300 }, { monto: 500, ...TRANSFERENCIA }])
    await prisma.payment.updateMany({ where: { id: { in: c.pagos } }, data: { type: null } })
    const items = c.ids.map(orderItemId => ({ orderItemId, quantity: 1 }))
    const v = await previewRefund({ venueId: m.venueId, paymentId: c.pagos[0], items })
    expect(v.parts?.map(p => p.saleCents)).toEqual([30000, 50000])
    await refundPayment({
      venueId: m.venueId,
      paymentId: c.pagos[0],
      items,
      parts: v.parts!.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents })),
      idempotencyKey: `viejo-${m.venueId}`,
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'REFUND_CREATED', data: expect.objectContaining({ amount: 800, refundedItemCount: 2 }) }),
    )
  })

  it('una cuenta que todavía debe no se devuelve en grupo', async () => {
    m = await crearMundoComisiones('grupo-debe')
    const { orderId, pagos, ids } = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 200 }])
    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'CONFIRMED', paymentStatus: 'PARTIAL', paidAmount: 500, remainingBalance: 300 },
    })
    expect(await ver(pagos[0], ids[0])).toMatchObject({ parts: null, reason: 'NOT_PAID' })
  })

  it('un cobro de otra cuenta o de otra sucursal nunca entra', async () => {
    m = await crearMundoComisiones('grupo-ajeno')
    const una = await cuenta([{ precio: 800 }], [{ monto: 300 }, { monto: 500 }])
    const otra = await cuenta([{ precio: 500 }], [{ monto: 500 }])
    const partes = [
      { paymentId: una.pagos[0], saleCents: 30000, tipCents: 0 },
      { paymentId: otra.pagos[0], saleCents: 50000, tipCents: 0 },
    ] as Partes
    await expect(confirmar(una.pagos[0], una.ids[0], partes)).rejects.toMatchObject({ code: 'REFUND_SPLIT_CHANGED' })
    await expect(
      previewRefund({ venueId: 'cxxxxxxxxxxxxxxxxxxxxxxxx', paymentId: una.pagos[0], items: [{ orderItemId: una.ids[0] }] }),
    ).rejects.toMatchObject({
      statusCode: 404,
    })
  })
})
