/**
 * «Ventas por artículo → Mostrar por: Canal» (hz:5fad4f26:D21) contra Postgres REAL. Antes el SQL leía `o.channel`, una columna que
 * no existe, y el reporte contestaba 500: un mock de `$queryRaw` nunca lo habría visto. Aquí cada canal sale con la MISMA regla del
 * Resumen de ventas (`canalDeLaCuenta`) y el total cuadra al centavo con «Ninguno».
 *
 * TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/dashboard/salesByItem.canal.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { canalDeLaCuenta } from '@/services/dashboard/salesSummaryCanales'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

// 18:00 UTC = 12:00 en Ciudad de México: el mismo día local con TZ=UTC (producción) o TZ=America/Mexico_City.
const DAY = new Date('2025-03-11T18:00:00.000Z')
const FROM_ISO = '2025-03-09T00:00:00.000Z'
const TO_ISO = '2025-03-12T23:59:59.999Z'
const cents = (n: number): number => Math.round(n * 100)

describe('ventas por canal (Postgres real)', () => {
  let n: NegocioDePrueba
  /** `enLinea`: `undefined` sin pedido en línea; si lo hay, su `channel` tal cual (`null` incluido). */
  const pedidos: Array<{ id: string; source: string; mesa: boolean; enLinea: string | null | undefined }> = []

  beforeAll(async () => {
    n = await crearNegocio('rpt-canal')
    const s = Date.now()
    const mesa = await prisma.table.create({ data: { venueId: n.venueId, number: `C-${s}`, capacity: 4, qrCode: `qr-canal-${s}` } as any })

    const pedido = async (
      num: string,
      source: string,
      precio: number,
      opts: { mesa?: boolean; enLinea?: 'QR' | 'LINK' | '' | null; descuento?: number; kilos?: number } = {},
    ) => {
      const descuento = opts.descuento ?? 0
      const total = Math.round((precio * (opts.kilos ?? 1) - descuento) * 100) / 100
      const o = await prisma.order.create({
        data: {
          venueId: n.venueId,
          orderNumber: `CAN-${num}-${s}`,
          createdAt: DAY,
          source: source as any,
          tableId: opts.mesa ? mesa.id : null,
          subtotal: total,
          taxAmount: 0,
          total,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          items: {
            create: [
              {
                productName: `Artículo ${num}`,
                quantity: 1,
                unitPrice: precio,
                discountAmount: descuento,
                taxAmount: 0,
                total,
                ...(opts.kilos !== undefined ? { weightQuantity: opts.kilos } : {}),
              },
            ],
          },
        },
      })
      if (opts.enLinea !== undefined) {
        await prisma.onlineOrder.create({
          data: {
            orderId: o.id,
            venueId: n.venueId,
            paymentMode: 'PAY_AT_PICKUP',
            trackingToken: `trk-${num}-${s}`,
            acceptDeadlineAt: DAY,
            channel: opts.enLinea,
          } as any,
        })
      }
      pedidos.push({ id: o.id, source, mesa: !!opts.mesa, enLinea: opts.enLinea })
    }

    await pedido('mesa', 'TPV', 100, { mesa: true })
    await pedido('mostrador', 'TPV', 50, { descuento: 0.01 })
    await pedido('android', 'AVOQADO_ANDROID', 20)
    await pedido('rappi', 'RAPPI', 80)
    await pedido('delivery', 'DELIVERY_PLATFORM', 30)
    await pedido('checkout', 'WEB', 40)
    await pedido('tienda', 'WEB', 60, { enLinea: 'LINK' })
    await pedido('qr-tienda', 'WEB', 25, { enLinea: 'QR' })
    await pedido('telefono', 'PHONE', 15)
    // Codex D21 r1 #2: un pedido en línea sin canal (null) es de la tienda; con canal vacío ('') cuenta como sin canal.
    await pedido('tienda-sin-canal', 'WEB', 7, { enLinea: null })
    await pedido('canal-vacio', 'WEB', 3, { enLinea: '' })
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.onlineOrder.deleteMany({ where: { venueId: n.venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await prisma.table.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it('🔴 ya no truena: un renglón por canal con la regla del Resumen de ventas', async () => {
    const r = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'channel' })
    expect(r.items.map(i => [i.channelKey, i.productName, i.itemsSold, cents(i.netSales)])).toEqual([
      ['TABLES', 'Mesas', 1, 10000],
      ['RAPPI', 'Rappi', 1, 8000],
      ['COUNTER', 'Mostrador', 2, 6999],
      ['ONLINE_STORE', 'Tienda en línea', 2, 6700],
      ['WEB_CHECKOUT', 'Pagos en línea', 2, 4300],
      ['OTHER_DELIVERY', 'Otras apps de delivery', 1, 3000],
      ['QR', 'QR del cliente', 1, 2500],
      ['PHONE', 'Teléfono', 1, 1500],
    ])
  })

  it('el SQL clasifica cada cuenta igual que canalDeLaCuenta (la función del Resumen de ventas)', async () => {
    const r = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'channel' })
    const esperado = new Map<string, number>()
    for (const p of pedidos) {
      // Como lo arma el Resumen de ventas: COALESCE(oo.channel, 'TIENDA') cuando hay pedido en línea.
      const canal = canalDeLaCuenta(p.source, p.mesa, p.enLinea === undefined ? null : (p.enLinea ?? 'TIENDA'))
      esperado.set(canal, (esperado.get(canal) ?? 0) + 1)
    }
    expect(new Map(r.items.map(i => [i.channelKey as string, i.itemsSold]))).toEqual(esperado)
  })

  it('el total por canal cuadra al centavo con «Ninguno»', async () => {
    const canal = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'channel' })
    const ninguno = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO })
    expect([cents(canal.totals.grossSales), cents(canal.totals.discounts), cents(canal.totals.netSales), canal.totals.itemsSold]).toEqual([
      cents(ninguno.totals.grossSales),
      cents(ninguno.totals.discounts),
      cents(ninguno.totals.netSales),
      ninguno.totals.itemsSold,
    ])
    expect(ninguno.items.every(i => i.channelKey === undefined)).toBe(true)
  })
})

/**
 * Codex D21 r1 #1: el mismo artículo por peso, $10.05/kg, 155 g en mesa y 145 g en mostrador. En «Ninguno» el SQL suma 3.015 ($3.02);
 * por canal son dos renglones (1.55775 y 1.45725) y sumarlos como flotantes daba 3.0149999999999997 ($3.01). El total se suma en
 * decimal sobre lo que devolvió el SQL (el arreglo de D18), así que las dos vistas enseñan lo mismo.
 */
describe('ventas por canal: el total por peso no pierde el centavo (Postgres real)', () => {
  let n: NegocioDePrueba
  const pesos = (x: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(x)

  beforeAll(async () => {
    n = await crearNegocio('rpt-canal-peso')
    const s = Date.now()
    const mesa = await prisma.table.create({ data: { venueId: n.venueId, number: `P-${s}`, capacity: 2, qrCode: `qr-peso-${s}` } as any })
    for (const [num, kilos, tableId] of [
      ['mesa', 0.155, mesa.id],
      ['mostrador', 0.145, null],
    ] as const) {
      const total = Math.round(10.05 * kilos * 100) / 100
      await prisma.order.create({
        data: {
          venueId: n.venueId,
          orderNumber: `PESO-${num}-${s}`,
          createdAt: DAY,
          source: 'TPV',
          tableId,
          subtotal: total,
          taxAmount: 0,
          total,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          items: {
            create: [
              {
                productName: 'Queso a granel',
                quantity: 1,
                weightQuantity: kilos,
                unitPrice: 10.05,
                discountAmount: 0,
                taxAmount: 0,
                total,
              },
            ],
          },
        } as any,
      })
    }
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await prisma.table.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it('«Canal» y «Ninguno» enseñan el mismo total: $3.02', async () => {
    const canal = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO, groupBy: 'channel' })
    const ninguno = await getSalesByItem(n.venueId, { startDate: FROM_ISO, endDate: TO_ISO })
    expect(canal.items.map(i => i.channelKey)).toEqual(['TABLES', 'COUNTER'])
    expect(pesos(ninguno.totals.grossSales)).toBe('$3.02')
    expect(pesos(canal.totals.grossSales)).toBe(pesos(ninguno.totals.grossSales))
    expect(pesos(canal.totals.netSales)).toBe(pesos(ninguno.totals.netSales))
  })
})
