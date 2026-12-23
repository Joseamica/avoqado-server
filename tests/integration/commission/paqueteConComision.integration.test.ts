// tests/integration/commission/paqueteConComision.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL: un paquete vendido en un folio de la tienda (hz:433063d4:D18) junto a un producto, con comisión por categoría
 * (hz:4df666f1:D1). Se devuelve por SU puerta («Devolver paquete», «Devolver más», «Ya se devolvió por fuera»), en partes: baja sólo la comisión
 * del paquete y por el dinero que regresó. La primera parte lleva cantidad 1: si la comisión la leyera como una pieza, a «precio de lista»
 * quitaría todo el paquete.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { registrarDevolucionPorFuera } from '@/services/creditPacks/devolucionPorFuera'
import { devolverPaquete, estadoDelPaqueteEnElFolio } from '@/services/creditPacks/puertaDelPaquete'
import { sembrarTienda, type Folio, type Tienda } from '../credit-packs/sembrarFolioConPaquete'
import { asegurarBaseDePrueba, categoria, type MundoComisiones, netoVivo, otroEsquema, planear, procesarEfectos } from './_mundoComisiones'

jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.setTimeout(120_000)

let t: Tienda
let m: MundoComisiones

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  t = await sembrarTienda('comision-paquete')
  m = { venueId: t.venueId, owner: t.staffId, key: t.venueId } as MundoComisiones
})
afterEach(async () => {
  await prisma.commissionCalculation.deleteMany({ where: { venueId: t.venueId } })
  await prisma.commissionConfig.deleteMany({ where: { venueId: t.venueId } })
  await t.limpiar()
})

/** Paquete de $1,000 + shake de $100, cobrados; 10 % por el shake (su categoría) y 10 % por lo demás (el paquete no trae producto). */
async function vender(includeDiscount: boolean, cobros?: Parameters<Tienda['folio']>[0]) {
  const bebidas = await categoria(m)
  const delShake = await otroEsquema(m, [bebidas], { includeDiscount })
  const general = await otroEsquema(m, [], { includeDiscount })
  const f = await t.folio({ shake: true, ...cobros })
  const shake = await prisma.product.create({
    data: { venueId: t.venueId, sku: randomUUID(), name: 'Shake', categoryId: bebidas, price: 100 },
  })
  await prisma.orderItem.updateMany({ where: { orderId: f.orderId, productName: 'Shake' }, data: { productId: shake.id } })
  for (const p of f.pagos) await planear(p.id)
  await procesarEfectos(m)
  const quedan = async () => [
    await netoVivo({ venueId: t.venueId, configId: delShake }),
    await netoVivo({ venueId: t.venueId, configId: general }),
  ]
  return { f, quedan }
}
const puede = () => true
async function hoja(f: Folio) {
  const estado = await estadoDelPaqueteEnElFolio({ venueId: t.venueId, orderId: f.orderId, puede })
  const paquete = estado.paquetes.find(p => p.orderItemId === f.linea)!
  return {
    devolucionesDelFolioVistas: estado.devolucionesDelFolio.map(d => d.refundPaymentId),
    clasesVistas: (paquete.compra?.clases ?? []).map(c => ({ productId: c.productId, restantes: c.restantes })),
    movimientosVistos: paquete.compra?.movimientos ?? 0,
  }
}
const deQuien = (f: Folio, cobro = 0) => ({
  venueId: t.venueId,
  orderId: f.orderId,
  staffId: t.staffId,
  idempotencyKey: randomUUID(),
  paymentId: f.pagos[cobro].id,
})
async function devolver(f: Folio, pesos: number, cobro = 0) {
  await devolverPaquete({
    ...deQuien(f, cobro),
    ...(await hoja(f)),
    orderItemId: f.linea,
    amountCents: pesos * 100,
    destino: 'MISMO_MEDIO',
    puede,
  })
  await procesarEfectos(m)
}

describe.each([
  ['«lo cobrado»', false],
  ['«precio de lista»', true],
])('comisión a %s', (_, includeDiscount) => {
  it('«Devolver paquete» por una parte y luego «Devolver más»: baja lo del paquete por su dinero, el shake no se toca', async () => {
    const { f, quedan } = await vender(includeDiscount)
    expect(await quedan()).toEqual(['10.00', '100.00'])
    await devolver(f, 400)
    expect(await quedan()).toEqual(['10.00', '60.00'])
    await devolver(f, 600)
    expect(await quedan()).toEqual(['10.00', '0.00'])
  })

  it('en dos cobros: devolver el paquete entero desde cada uno quita lo que ESE cobro puso por él', async () => {
    const { f, quedan } = await vender(includeDiscount, { cobros: [{ pesos: 550 }, { pesos: 550 }] })
    expect(await quedan()).toEqual(['10.00', '100.00'])
    await devolver(f, 500, 0) // ese cobro puso $500 por el paquete y $50 por el shake
    expect(await quedan()).toEqual(['10.00', '50.00'])
    await devolver(f, 500, 1)
    expect(await quedan()).toEqual(['10.00', '0.00'])
  })

  it('«Ya se devolvió por fuera»: el paquete por su renglón y lo demás por importe', async () => {
    const { f, quedan } = await vender(includeDiscount, { cobros: [{ pesos: 1100, ...t.TARJETA_TPV }] })
    const { devolucionesDelFolioVistas, ...compra } = await hoja(f)
    await registrarDevolucionPorFuera({
      ...deQuien(f),
      devolucionesDelFolioVistas,
      receiptNumber: 'R123',
      description: null,
      paquetes: [{ orderItemId: f.linea, amountCents: 70000, ...compra }],
      loDemasCents: 4000,
      propinaCents: 0,
    })
    await procesarEfectos(m)
    // Quedan $300 del paquete y $100 del shake; los $40 sueltos se reparten sobre esos $400: $30 y $10.
    expect(await quedan()).toEqual(['9.00', '27.00'])
  })
})
