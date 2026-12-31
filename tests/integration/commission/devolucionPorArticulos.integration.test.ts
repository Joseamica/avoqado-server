// tests/integration/commission/devolucionPorArticulos.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y por el camino de siempre (efecto durable + worker, `issueRefund`):
 *
 * - hz:4df666f1:D1 · devolver un ARTÍCULO le quita la comisión sólo al esquema de su categoría. Antes el reverso usaba la fracción
 *   devuelta del cobro entero: de café $20 + postre $100, devolver el postre dejaba la comisión del café en $0.33 en vez de $2.00.
 * - hz:4df666f1:D2 · un abono cobrado cuando la cuenta todavía no tenía nada de una categoría no se llevó parte de ella: lo que se
 *   agrega después comisiona completo. Antes un pan de $100 agregado tras un abono comisionaba $75.
 *
 * Las dos leen lo que cada cobro GUARDÓ de cada renglón al comisionar (founder «b», 15-dic): editar, vencer, apagar o renombrar un esquema o
 * una categoría después de la venta no cambia nada.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/devolucionPorArticulos.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { listPaymentEffects } from '@/services/tpv/paymentEffectsRead.service'
import { createSplitCommissionForPayment } from '@/services/dashboard/commission/commission-calculation.service'
import { COMISION_POR_RENGLON } from '@/services/dashboard/commission/repartoPorCobro'
import { reemplazarEsquema } from '@/services/dashboard/commission/reemplazarEsquema'
import {
  agregarRenglon,
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  despues,
  devolver,
  esquemaPorCategorias,
  MundoComisiones,
  netoVivo,
  orden,
  otroEsquema,
  planear,
  procesarEfectos,
  type VentaDePrueba,
} from './_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones
/** Los dos esquemas por categoría de casi todas las pruebas: el del mundo (café) y otro (postre). */
let cafe: string
let postre: string
let delPostre: string

beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

async function mundoCafeYPostre(nombre: string, cambios: Parameters<typeof otroEsquema>[2] = {}) {
  m = await crearMundoComisiones(nombre, cambios)
  ;[cafe, postre] = [await categoria(m), await categoria(m)]
  await esquemaPorCategorias(m, [cafe])
  delPostre = await otroEsquema(m, [postre], cambios)
}

async function cobrar(orderId: string, monto: number, o: Parameters<typeof cobro>[3] = {}) {
  const pago = await cobro(m, orderId, monto, o)
  await planear(pago)
  await procesarEfectos(m)
  return pago
}
const idsDe = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })).map(i => i.id)
/** Lo que le queda de comisión a cada esquema en toda la venta. */
const queda = (orderId: string, ...configs: string[]) =>
  Promise.all(configs.map(configId => netoVivo({ venueId: m.venueId, orderId, configId })))
/** GERENTE devuelve artículos por el servicio real (el del panel y el POS). */
async function devolverArticulos(pago: string, items: Array<{ orderItemId: string; quantity?: number }>) {
  const r = await issueRefund({ venueId: m.venueId, paymentId: pago, items, reason: 'RETURNED_GOODS', staffId: m.owner })
  await procesarEfectos(m)
  return r.refundId
}
async function devolverImporte(pago: string, monto: number) {
  await issueRefund({ venueId: m.venueId, paymentId: pago, amount: Math.round(monto * 100), reason: 'RETURNED_GOODS', staffId: m.owner })
  await procesarEfectos(m)
}
const baseDe = async (paymentId: string, configId: string) =>
  (await prisma.commissionCalculation.findFirst({ where: { venueId: m.venueId, paymentId, configId } }))?.baseAmount.toFixed(2) ?? null

/** DUEÑO mueve el producto de un renglón a otra categoría del catálogo. */
async function moverDeCategoria(orderItemId: string, categoryId: string) {
  const { productId } = await prisma.orderItem.findUniqueOrThrow({ where: { id: orderItemId } })
  await prisma.product.update({ where: { id: productId! }, data: { categoryId } })
}

const CAFE_Y_POSTRE = (): VentaDePrueba => ({
  subtotal: 120,
  renglones: [
    { categoryId: cafe, precio: 20 },
    { categoryId: postre, precio: 100 },
  ],
})

describe('D1 · devolver por artículos revierte la comisión de SU categoría (hz:4df666f1:D1)', () => {
  it('🔴 café $20 + postre $100, se devuelve el postre: el café conserva $2.00 y el postre queda en $0', async () => {
    await mundoCafeYPostre('d1-postre')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '10.00'])
    const [, idPostre] = await idsDe(orderId)
    const devolucion = await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
    // El café ni siquiera deja una fila de reverso.
    expect([await baseDe(devolucion, m.configId), await baseDe(devolucion, delPostre)]).toEqual([null, '-100.00'])
  })

  it('🔴 al revés: devolver sólo el café no le quita nada al postre', async () => {
    await mundoCafeYPostre('d1-cafe')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '10.00'])
  })

  it('🔴 con un descuento dirigido al café ($100 − $80), devolver el postre deja la comisión de los $20 que cobró (la ficha)', async () => {
    await mundoCafeYPostre('d1-dirigido')
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 80,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [{ monto: 80, renglon: 0 }],
    })
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
  })

  it('🔴 1 de 3 piezas: revierte un tercio de SU esquema y, al devolver las otras dos, queda en $0 exacto', async () => {
    await mundoCafeYPostre('d1-piezas')
    const orderId = await orden(m, {
      subtotal: 110,
      renglones: [
        { categoryId: cafe, precio: 20, cantidad: 3 },
        { categoryId: postre, precio: 50 },
      ],
    })
    const pago = await cobrar(orderId, 110)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['4.00', '5.00'])
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 2 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '5.00'])
  })

  it('🔴 el sobrante también: devolver un artículo sin esquema propio sólo baja al general', async () => {
    m = await crearMundoComisiones('d1-sobrante')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const general = await otroEsquema(m, [])
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, general)).toEqual(['2.00', '0.00'])
  })

  it('🔴 «sin IVA» con tasas mezcladas en la MISMA categoría: devolver el artículo al 0 % le quita sus $100, no su parte por dinero', async () => {
    await mundoCafeYPostre('d1-iva', { includeTax: false })
    const orderId = await orden(m, {
      subtotal: 332,
      renglones: [
        { categoryId: cafe, precio: 116 },
        { categoryId: cafe, precio: 100, tratamiento: 'IVA_0' },
        { categoryId: postre, precio: 116 },
      ],
    })
    const pago = await cobrar(orderId, 332)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['20.00', '10.00'])
    const [, alCero] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: alCero }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '10.00'])
  })

  it('🔴 un artículo y luego un importe: el importe sale de lo que queda, y devolver todo deja $0', async () => {
    await mundoCafeYPostre('d1-mezcla')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    await devolverImporte(pago, 10)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.00', '0.00'])
    await devolverImporte(pago, 10)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '0.00'])
  })

  it('🔴 un importe y luego un artículo: nunca se revierte más de lo que se comisionó', async () => {
    await mundoCafeYPostre('d1-mezcla-2')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [idCafe] = await idsDe(orderId)
    await devolverImporte(pago, 60) // la mitad de todo
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.00', '5.00'])
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    // El café completo; los $60 sueltos, sobre los $100 del postre.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '4.00'])
  })

  it('por importe sigue igual: la mitad devuelta revierte la mitad de cada esquema', async () => {
    await mundoCafeYPostre('d1-importe')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    await devolverImporte(pago, 60)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.00', '5.00'])
  })

  it('🔴 el dueño reemplazó el esquema DESPUÉS de la venta: la devolución sigue al esquema que la calculó', async () => {
    await mundoCafeYPostre('d1-reemplazo')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    // Mismo día: el nuevo empieza antes de la venta, y gana las categorías de hoy.
    await reemplazarEsquema(m.venueId, delPostre, { name: 'Postres nuevo', effectiveFrom: '2026-01-01T00:00:00Z' }, m.owner)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
  })

  it('🔴 el producto cambió de categoría después de la venta: baja el esquema que lo comisionó ese día', async () => {
    await mundoCafeYPostre('d1-movido')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [idCafe, idPostre] = await idsDe(orderId)
    await moverDeCategoria(idCafe, postre)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
  })

  it('🔴 dos productos del mismo precio intercambian de categoría y de nombre tras la venta (Codex r1 #1, r3 #5)', async () => {
    await mundoCafeYPostre('d1-intercambio')
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const pago = await cobrar(orderId, 200)
    const [idCafe, idPostre] = await idsDe(orderId)
    await moverDeCategoria(idCafe, postre)
    await moverDeCategoria(idPostre, cafe)
    // Y las categorías intercambian su nombre: cada renglón vuelve a decir el de su venta.
    const [c, p] = await Promise.all([cafe, postre].map(id => prisma.menuCategory.findUniqueOrThrow({ where: { id } })))
    await prisma.menuCategory.update({ where: { id: cafe }, data: { name: p.name } })
    await prisma.menuCategory.update({ where: { id: postre }, data: { name: c.name } })
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '10.00'])
  })

  it('renombrar la categoría con la mesa abierta no cambia nada (Codex r3 #5)', async () => {
    await mundoCafeYPostre('d1-renombre')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    await prisma.menuCategory.update({ where: { id: postre }, data: { name: 'Postres de la casa' } })
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
  })

  it.each([
    ['sigue activo', true],
    ['y luego lo desactiva', false],
  ])(
    '🔴 el dueño EDITA las categorías del esquema tras la venta (%s): manda lo que comisionó ese día (Codex r2 #2, r3 #4)',
    async (_, active) => {
      await mundoCafeYPostre('d1-editado')
      const otra = await categoria(m)
      const orderId = await orden(m, {
        subtotal: 250,
        renglones: [
          { categoryId: cafe, precio: 100 },
          { categoryId: postre, precio: 50 },
          { categoryId: otra, precio: 60 },
          { categoryId: otra, precio: 40 },
        ],
      })
      const pago = await cobrar(orderId, 250)
      await prisma.commissionConfig.update({ where: { id: m.configId }, data: { categoryIds: [otra], active } })
      const [idCafe, , id60] = await idsDe(orderId)
      // Nadie comisionó ese artículo: devolverlo no le quita nada a nadie.
      await devolverArticulos(pago, [{ orderItemId: id60 }])
      expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '5.00'])
      await devolverArticulos(pago, [{ orderItemId: idCafe }])
      expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '5.00'])
    },
  )

  it('🔴 el dueño edita un esquema ENTRE dos devoluciones: la segunda sigue con la misma regla (Codex r3 #3)', async () => {
    await mundoCafeYPostre('d1-entre-dos')
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const pago = await cobrar(orderId, 200)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    await prisma.commissionConfig.update({ where: { id: delPostre }, data: { categoryIds: [postre, cafe] } })
    await devolverImporte(pago, 20)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '8.00'])
  })

  it('🔴 un cobro de ANTES de publicar, sin lo guardado por renglón, sigue con la fracción de siempre en todas sus devoluciones', async () => {
    await mundoCafeYPostre('d1-viejo')
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const pago = await cobrar(orderId, 200)
    await prisma.paymentEffect.deleteMany({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON } })
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['5.00', '5.00'])
    await devolverImporte(pago, 20)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['4.00', '4.00'])
  })

  it('🔴 un artículo sin esquema se devuelve sin quitarle nada al café', async () => {
    m = await crearMundoComisiones('d1-sin-esquema')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId)).toEqual(['2.00'])
  })

  it('🔴 una liga repartida entre dos personas: devolver un artículo de otra categoría no les quita nada', async () => {
    m = await crearMundoComisiones('d1-liga')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobro(m, orderId, 120)
    await createSplitCommissionForPayment(pago, [m.ana, m.bea])
    const deCadaUna = () => Promise.all([m.ana, m.bea].map(staffId => netoVivo({ venueId: m.venueId, orderId, staffId })))
    expect(await deCadaUna()).toEqual(['1.00', '1.00'])
    const [idCafe, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    expect(await deCadaUna()).toEqual(['1.00', '1.00'])
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    expect(await deCadaUna()).toEqual(['0.00', '0.00'])
  })

  it('🔴 sin IVA, una de seis piezas: el medio centavo se quita hacia arriba ($1.005 ⇒ $1.01)', async () => {
    await mundoCafeYPostre('d1-sexto', { includeTax: false })
    const orderId = await orden(m, { subtotal: 69.9, renglones: [{ categoryId: cafe, precio: 11.65, cantidad: 6 }] })
    const pago = await cobrar(orderId, 69.9)
    expect(await queda(orderId, m.configId)).toEqual(['6.03'])
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId)).toEqual(['5.02'])
  })

  it('🔴 sin IVA, una de dos piezas iguales de $20.12: la mitad de la comisión, al centavo (Codex r3 #7)', async () => {
    await mundoCafeYPostre('d1-centavo-iva', { includeTax: false })
    const orderId = await orden(m, { subtotal: 40.24, renglones: [{ categoryId: cafe, precio: 20.12, cantidad: 2 }] })
    const pago = await cobrar(orderId, 40.24)
    expect(await queda(orderId, m.configId)).toEqual(['3.47'])
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId)).toEqual(['1.73']) // se quita $1.74, la mitad hacia arriba
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
  })

  it('unos artículos que no suman lo devuelto (registro en bruto de la app de reparto) cuentan como importe', async () => {
    await mundoCafeYPostre('d1-bruto')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolver(m, pago, 60, 0, despues(), [{ orderItemId: idPostre, quantity: 1, amountCents: 10_000 }])
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.00', '5.00'])
  })

  it('🔴 la diferencia de un cambio cuenta como importe, sin importar a qué renglón la cargó el reparto (Codex r3 #6)', async () => {
    await mundoCafeYPostre('d1-cambio')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolver(m, pago, 30, 0, despues(), [{ orderItemId: idPostre, quantity: 1, amountCents: 3_000 }], {
      exchange: { role: 'DIFFERENCE' },
    })
    await procesarEfectos(m)
    // Un cuarto de cada uno: ninguna prenda regresó por esos $30, lo demás de las dos se fue a la venta nueva.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.50', '7.50'])
  })

  it('🔴 «precio de lista»: devolver el artículo gratis junto con uno pagado también le quita su comisión (Codex r1 #3)', async () => {
    await mundoCafeYPostre('d1-gratis', { includeDiscount: true })
    const pan = await categoria(m)
    const delPan = await otroEsquema(m, [pan], { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 300,
      discountAmount: 100,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
        { categoryId: pan, precio: 100 },
      ],
      dirigidos: [{ monto: 100, renglon: 0 }], // el café salió gratis
    })
    const pago = await cobrar(orderId, 200)
    expect(await queda(orderId, m.configId, delPostre, delPan)).toEqual(['10.00', '10.00', '10.00'])
    const [idCafe, idPostre] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe }, { orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre, delPan)).toEqual(['0.00', '0.00', '10.00'])
  })

  it('🔴 venta de $0 con propina: se revierte sólo lo del artículo devuelto, aunque regrese parte de la propina (Codex r1 #3, r2 #4)', async () => {
    await mundoCafeYPostre('d1-solo-propina', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [
        { monto: 100, renglon: 0 },
        { monto: 100, renglon: 1 },
      ],
    })
    const pago = await cobrar(orderId, 0, { propina: 20 })
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '10.00'])
    const [idCafe, idPostre] = await idsDe(orderId)
    await devolver(m, pago, 0, 10, despues(), [{ orderItemId: idCafe, quantity: 1, amountCents: 0 }])
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '10.00'])
    await devolver(m, pago, 0, 10, despues(), [{ orderItemId: idPostre, quantity: 1, amountCents: 0 }])
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '0.00'])
  })

  it('🔴 el centavo que sobra al partir un renglón no le quita comisión a otra pieza (Codex r2 #5)', async () => {
    await mundoCafeYPostre('d1-centavo', { includeDiscount: true, defaultRate: 0.5 })
    const orderId = await orden(m, {
      subtotal: 600,
      discountAmount: 400,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 3 },
        { categoryId: postre, precio: 300 },
      ],
      dirigidos: [
        { monto: 200, renglon: 0 },
        { monto: 200, renglon: 1 },
      ],
    })
    const pago = await cobrar(orderId, 200)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }]) // $33.34 de los $100 que cobró el renglón
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['100.00', '150.00'])
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 2 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '150.00'])
  })

  it.each([
    ['el gratis primero', true],
    ['el pagado primero', false],
  ])(
    '🔴 la diferencia de un cambio quita lo mismo con el artículo gratis en cualquier orden (%s; Codex r2 #3)',
    async (_, gratisPrimero) => {
      await mundoCafeYPostre('d1-cambio-gratis', { includeDiscount: true })
      const orderId = await orden(m, {
        subtotal: 200,
        discountAmount: 100,
        renglones: [
          { categoryId: cafe, precio: 100 },
          { categoryId: postre, precio: 100 },
        ],
        dirigidos: [{ monto: 100, renglon: 0 }], // el café salió gratis
      })
      const pago = await cobrar(orderId, 100)
      const [idCafe, idPostre] = await idsDe(orderId)
      // Los $25 de diferencia; la pieza gratis cae en esta fila sólo si iba primero (`splitItemsAcrossRefundRows`).
      const pagado = { orderItemId: idPostre, quantity: 1, amountCents: 2_500 }
      const items = gratisPrimero ? [{ orderItemId: idCafe, quantity: 1, amountCents: 0 }, pagado] : [pagado]
      await devolver(m, pago, 25, 0, despues(), items, { exchange: { role: 'DIFFERENCE' } })
      await procesarEfectos(m)
      expect(await queda(orderId, m.configId, delPostre)).toEqual(['7.50', '7.50'])
    },
  )

  it('🔴 una venta en dos cobros iguales: el café devuelto pierde TODO lo que comisionó en ese cobro, y devolver los dos deja $0', async () => {
    await mundoCafeYPostre('d1-dos-cobros')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const p1 = await cobrar(orderId, 60) // $10 de café y $50 de postre
    const p2 = await cobrar(orderId, 60)
    const [idCafe] = await idsDe(orderId)
    // $20: los $10 de café que pagó este cobro, y $10 sueltos sobre sus $50 de postre. El total que se quita es el de siempre ($2.00).
    await devolverArticulos(p1, [{ orderItemId: idCafe }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.00', '9.00'])
    await devolverImporte(p1, 40)
    await devolverImporte(p2, 60)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '0.00'])
  })

  it('🔴 una de dos piezas en una cuenta de dos cobros: las piezas que pagó ese cobro se devuelven exactas', async () => {
    await mundoCafeYPostre('d1-dos-cobros-piezas')
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 50, cantidad: 2 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const p1 = await cobrar(orderId, 100) // una pieza de café y medio postre
    await cobrar(orderId, 100)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p1, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['5.00', '10.00'])
  })

  it('🔴 el postre agregado tras un abono, devuelto desde el cobro que lo pagó entero, queda en $0 y el café intacto (Codex r3 #2)', async () => {
    await mundoCafeYPostre('d1-tras-abono')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 50)
    const idPostre = await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 150)
    await devolverArticulos(p2, [{ orderItemId: idPostre }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '0.00'])
  })

  it('🔴 el artículo subió de precio (se quitó un descuento) después del cobro: de lo devuelto sólo cuenta lo que ese cobro puso (Codex r6 #1)', async () => {
    await mundoCafeYPostre('d1-sube')
    const orderId = await orden(m, {
      subtotal: 300,
      discountAmount: 150,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 200 },
      ],
      dirigidos: [
        { monto: 50, renglon: 0 },
        { monto: 100, renglon: 1 },
      ],
    })
    const p1 = await cobrar(orderId, 120) // $40 de café y $80 de postre
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 300 } })
    await cobrar(orderId, 180)
    const [idCafe] = await idsDe(orderId)
    const devolucion = await devolverArticulos(p1, [{ orderItemId: idCafe }]) // $100
    // Los $40 de café que puso este cobro, y los otros $60 sobre sus $80 de postre.
    expect([await baseDe(devolucion, m.configId), await baseDe(devolucion, delPostre)]).toEqual(['-40.00', '-60.00'])
  })

  it('🔴 100 piezas de $1 que subieron 20 centavos entre todas: lo que no puso ese cobro no se confunde con redondeo (Codex r7 #2)', async () => {
    await mundoCafeYPostre('d1-cien')
    const orderId = await orden(m, {
      subtotal: 200.2,
      discountAmount: 0.2,
      renglones: [
        { categoryId: cafe, precio: 1, cantidad: 100 },
        { categoryId: postre, precio: 100.2 },
      ],
      dirigidos: [{ monto: 0.2, renglon: 0 }],
    })
    const p1 = await cobrar(orderId, 199) // $99.30 de las piezas y $99.70 del postre
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 200.2 } })
    await cobrar(orderId, 1.2)
    const [idCafe] = await idsDe(orderId)
    const devolucion = await devolverArticulos(p1, [{ orderItemId: idCafe }]) // $100.00
    expect([await baseDe(devolucion, m.configId), await baseDe(devolucion, delPostre)]).toEqual(['-99.30', '-0.70'])
  })

  describe('100 bolsas de $1 con 50 centavos menos entre todas, en dos cobros y devueltas desde los dos (Codex r8)', () => {
    /** Las primeras 50 regresan en $50.00 y las otras 50 en $49.50: el centavo que sobra por bolsa se va con las primeras. */
    const bolsas = () =>
      orden(m, {
        subtotal: 200.5,
        discountAmount: 0.5,
        renglones: [
          { categoryId: cafe, precio: 1, cantidad: 100 },
          { categoryId: postre, precio: 100.5 },
        ],
        dirigidos: [{ monto: 0.5, renglon: 0 }],
      })

    it('🔴 el importe suelto de $10 cuenta completo', async () => {
      await mundoCafeYPostre('d1-bolsas')
      const orderId = await bolsas()
      const p1 = await cobrar(orderId, 99.98) // $49.74 de bolsas y $50.24 de lo otro
      const p2 = await cobrar(orderId, 100.02)
      const [idBolsas] = await idsDe(orderId)
      await devolverArticulos(p2, [{ orderItemId: idBolsas, quantity: 50 }])
      await devolverArticulos(p1, [{ orderItemId: idBolsas, quantity: 50 }]) // $49.50
      await devolverImporte(p1, 10)
      const devoluciones = await prisma.payment.findMany({
        where: { orderId, type: 'REFUND', processorData: { path: ['originalPaymentId'], equals: p1 } },
        select: { id: true },
        take: 5,
      })
      const quitado = async (configId: string) =>
        (
          await prisma.commissionCalculation.aggregate({
            where: { configId, paymentId: { in: devoluciones.map(d => d.id) } },
            _sum: { baseAmount: true },
          })
        )._sum.baseAmount?.toFixed(2)
      // Los $49.50 de bolsas, y los $10 sobre lo que queda (24 centavos de bolsas y lo otro). En total, los $59.50 que regresaron.
      expect([await quitado(m.configId), await quitado(delPostre)]).toEqual(['-49.55', '-9.95'])
    })

    it('🔴 si subieron después del cobro, lo que no puso es importe, aunque sean las últimas 50', async () => {
      await mundoCafeYPostre('d1-bolsas-suben')
      const orderId = await bolsas()
      const p1 = await cobrar(orderId, 100) // $49.75 de bolsas y $50.25 de lo otro
      await prisma.orderDiscount.deleteMany({ where: { orderId } })
      await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 200.5 } })
      const p2 = await cobrar(orderId, 100.5)
      const [idBolsas] = await idsDe(orderId)
      await devolverArticulos(p2, [{ orderItemId: idBolsas, quantity: 50 }])
      const devolucion = await devolverArticulos(p1, [{ orderItemId: idBolsas, quantity: 50 }]) // $50.00
      expect([await baseDe(devolucion, m.configId), await baseDe(devolucion, delPostre)]).toEqual(['-49.75', '-0.25'])
    })

    it('🔴 51 bolsas desde un cobro que puso $49.75: lo demás es importe, aunque a ésas les toque el centavo que sobra (Codex r9 #1)', async () => {
      await mundoCafeYPostre('d1-bolsas-51')
      const orderId = await bolsas()
      const p1 = await cobrar(orderId, 100)
      await cobrar(orderId, 100)
      const [idBolsas] = await idsDe(orderId)
      const devolucion = await devolverArticulos(p1, [{ orderItemId: idBolsas, quantity: 51 }]) // $50.99
      expect([await baseDe(devolucion, m.configId), await baseDe(devolucion, delPostre)]).toEqual(['-49.75', '-1.24'])
    })
  })

  it('🔴 «precio de lista» con un descuento enorme: una de tres piezas quita un tercio, no el 34 % de su centavo de más (Codex r10 #1)', async () => {
    await mundoCafeYPostre('d1-lista-tercio', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 400,
      discountAmount: 299,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 3 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [{ monto: 299, renglon: 0 }], // $1 por las tres: $0.34, $0.33 y $0.33
    })
    const pago = await cobrar(orderId, 101)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['30.00', '10.00'])
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['20.00', '10.00'])
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 2 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '10.00'])
  })

  it('🔴 «precio de lista» y el descuento se quitó entre dos cobros: la pieza se lleva lo suyo y lo demás es importe (Codex r11 #1)', async () => {
    await mundoCafeYPostre('d1-lista-sube', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 400,
      discountAmount: 200,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 2 },
        { categoryId: postre, precio: 200 },
      ],
      dirigidos: [
        { monto: 100, renglon: 0 },
        { monto: 100, renglon: 1 },
      ],
    })
    const p1 = await cobrar(orderId, 150) // una pieza y media de café ($75) y tres cuartos del postre ($75)
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 400 } })
    await cobrar(orderId, 250)
    const [idCafe] = await idsDe(orderId)
    const devolucion = await devolverArticulos(p1, [{ orderItemId: idCafe, quantity: 1 }]) // $100: la pieza costaba $50 en ese cobro
    const neto = (configId: string) => netoVivo({ venueId: m.venueId, configId, paymentId: { in: [p1, devolucion] } })
    expect([await neto(m.configId), await neto(delPostre)]).toEqual(['2.50', '7.50'])
  })

  it.each([
    ['las tres juntas', [3]],
    ['una y luego dos', [1, 2]],
    ['de una en una', [1, 1, 1]],
  ])('🔴 «precio de lista»: devolver %s le deja lo mismo al otro producto (Astra, Codex r12 #2)', async (_, partes) => {
    await mundoCafeYPostre('d1-lista-partes', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 400,
      discountAmount: 398,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 3 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [
        { monto: 299, renglon: 0 },
        { monto: 99, renglon: 1 },
      ],
    })
    const pago = await cobrar(orderId, 2)
    const [idCafe] = await idsDe(orderId)
    for (const quantity of partes) await devolverArticulos(pago, [{ orderItemId: idCafe, quantity }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '10.00'])
  })

  it('🔴 «precio de lista» con un descuento normal: la mitad de 100 piezas quita la mitad, y nada del otro producto (Astra)', async () => {
    await mundoCafeYPostre('d1-lista-cien', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 0.5,
      renglones: [
        { categoryId: cafe, precio: 1, cantidad: 100 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [{ monto: 0.5, renglon: 0 }], // $99.50: 50 piezas de $1.00 y 50 de $0.99
    })
    const pago = await cobrar(orderId, 199.5)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: idCafe, quantity: 50 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['5.00', '10.00'])
  })

  it.each([
    ['la cara primero', [100, 60]],
    ['la barata primero', [60, 100]],
  ])('🔴 «precio de lista»: dos piezas devueltas a precios distintos dejan lo mismo, %s (Codex r14)', async (_, importes) => {
    await mundoCafeYPostre('d1-lista-orden', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 400,
      discountAmount: 80,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 2 },
        { categoryId: postre, precio: 200 },
      ],
      dirigidos: [
        { monto: 40, renglon: 0 },
        { monto: 40, renglon: 1 },
      ],
    })
    const p1 = await cobrar(orderId, 304) // cada pieza costaba $80; después cambió de precio dos veces
    const [idCafe] = await idsDe(orderId)
    for (const pesos of importes) {
      const renglon = { lineChargedCents: pesos * 200, lineQuantity: 2 } // a cuánto estaba al devolver, como lo guarda `issueRefund`
      await devolver(m, p1, pesos, 0, despues(), [{ orderItemId: idCafe, quantity: 1, amountCents: pesos * 100, ...renglon }])
    }
    await procesarEfectos(m)
    // $80 + $60 de las piezas, y $20 de importe sobre los $164 que le quedan al cobro.
    expect((await queda(orderId, m.configId, delPostre))[1]).toBe('16.68')
  })

  it('🔴 «precio de lista» y el precio bajó entre dos cobros: una pieza devuelta quita la comisión de una pieza', async () => {
    await mundoCafeYPostre('d1-lista-baja', { includeDiscount: true })
    const orderId = await orden(m, { subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    const p1 = await cobrar(orderId, 150) // pieza y media
    // El descuento de un artículo no toca el `total` de su renglón: sólo una pieza de combo lo guarda ya descontado.
    await prisma.orderItem.updateMany({ where: { orderId }, data: { discountAmount: 20 } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 20, total: 180 } })
    await cobrar(orderId, 30)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p1, [{ orderItemId: idCafe, quantity: 1 }]) // $90: la pieza costaba $100 en ese cobro
    expect((await queda(orderId, m.configId, delPostre))[0]).toBe('10.00')
  })

  it.each([
    ['juntas', [75]],
    ['50 y luego 25', [50, 25]],
    ['25 y luego 50', [25, 50]],
  ])('🔴 «precio de lista» y el precio subió entre dos cobros: 75 piezas devueltas %s dejan lo mismo (Codex r13)', async (_, partes) => {
    await mundoCafeYPostre('d1-lista-corrida', { includeDiscount: true, defaultRate: 0.5 })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 1,
      renglones: [
        { categoryId: cafe, precio: 1, cantidad: 100 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [
        { monto: 0.5, renglon: 0 },
        { monto: 0.5, renglon: 1 },
      ],
    })
    const p1 = await cobrar(orderId, 159.2)
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 200 } })
    await cobrar(orderId, 40.8)
    const [idCafe] = await idsDe(orderId)
    for (const quantity of partes) await devolverArticulos(p1, [{ orderItemId: idCafe, quantity }])
    // Se devuelven $75.00 de piezas de $1.00 que en ese cobro costaban $0.995: los otros $0.375 son importe.
    expect((await queda(orderId, m.configId, delPostre))[1]).toBe('49.82')
  })

  it('🔴 «precio de lista» en dos cobros: una de tres piezas no quita más que lo de una pieza (Codex r12 #1)', async () => {
    await mundoCafeYPostre('d1-lista-abonos', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 399,
      discountAmount: 299,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 3 },
        { categoryId: postre, precio: 99 },
      ],
      dirigidos: [{ monto: 299, renglon: 0 }],
    })
    const p1 = await cobrar(orderId, 34.49)
    await cobrar(orderId, 65.51)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p1, [{ orderItemId: idCafe, quantity: 1 }])
    expect((await queda(orderId, m.configId, delPostre))[0]).toBe('20.00')
  })

  it.each([
    ['«lo cobrado»', false],
    ['«precio de lista»', true],
  ])(
    '🔴 un paquete devuelto en dos partes junto a un café: sólo baja lo del paquete, por su dinero (%s; hz:433063d4:D18)',
    async (_, includeDiscount) => {
      m = await crearMundoComisiones('d1-paquete', { includeDiscount })
      cafe = await categoria(m)
      await esquemaPorCategorias(m, [cafe])
      const general = await otroEsquema(m, [], { includeDiscount })
      const orderId = await orden(m, {
        subtotal: 520,
        renglones: [
          { categoryId: cafe, precio: 20 },
          { categoryId: cafe, precio: 500, sinProducto: true }, // el renglón del paquete no trae producto
        ],
      })
      const pago = await cobrar(orderId, 520)
      const [, idPaquete] = await idsDe(orderId)
      // «Devolver paquete» por una parte lleva cantidad 1; «Devolver más», cantidad 0: la unidad cuenta una sola vez en los reportes.
      const parte = async (pesos: number, quantity: number) => {
        const marca = { dePaquete: 'PUERTA' } // la pone `writeRefundInTx`: sin ella sería una pieza entera
        await devolver(m, pago, pesos, 0, despues(), [{ orderItemId: idPaquete, quantity, amountCents: pesos * 100 }], marca)
        await procesarEfectos(m)
        return queda(orderId, m.configId, general)
      }
      expect(await parte(200, 1)).toEqual(['2.00', '30.00'])
      expect(await parte(300, 0)).toEqual(['2.00', '0.00'])
      // «Ya se devolvió por fuera» asienta lo demás de la venta como importe.
      await devolverImporte(pago, 20)
      expect(await queda(orderId, m.configId, general)).toEqual(['0.00', '0.00'])
    },
  )

  it('🔴 quitar un descuento después de devolver no cambia cómo contó esa devolución (Codex r9 #2)', async () => {
    await mundoCafeYPostre('d1-quitar-despues')
    const orderId = await orden(m, {
      subtotal: 240,
      discountAmount: 120,
      renglones: [
        { categoryId: cafe, precio: 80, cantidad: 2 },
        { categoryId: postre, precio: 80 },
      ],
      dirigidos: [
        { monto: 80, renglon: 0 },
        { monto: 40, renglon: 1 },
      ],
    })
    const p1 = await cobrar(orderId, 90) // $60 de los dos cafés y $30 del postre
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p1, [{ orderItemId: idCafe, quantity: 1 }]) // $40
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 240 } })
    await devolverImporte(p1, 10)
    // Los $40 del café, y los $10 entre los $20 de café y $30 de postre que quedaban: $4.40 y $0.60 de los $6.00 y $3.00.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.60', '2.40'])
  })

  it('🔴 devolver desde un cobro un artículo que ese cobro no pagó cuenta como importe', async () => {
    await mundoCafeYPostre('d1-otro-cobro')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 100)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 200 })
    const p2 = await cobrar(orderId, 200)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p2, [{ orderItemId: idCafe }])
    // El café lo pagó (y lo comisionó) el otro cobro: los $100 que salen de éste son la mitad de lo suyo.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '10.00'])
  })
})

describe('D2 · lo que se agrega después de un abono comisiona completo (hz:4df666f1:D2)', () => {
  it('🔴 café $100, abono de $50, se agrega un postre de $100 y se cobran $150: el postre comisiona $100 (antes $75)', async () => {
    await mundoCafeYPostre('d2-ronda')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const p1 = await cobrar(orderId, 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 150)
    expect([await baseDe(p1, m.configId), await baseDe(p1, delPostre)]).toEqual(['50.00', null])
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '100.00'])
  })

  it('🔴 igual para el sobrante: lo agregado sin esquema propio comisiona completo con el general', async () => {
    m = await crearMundoComisiones('d2-sobrante')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const general = await otroEsquema(m, [])
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 150)
    expect([await baseDe(p2, m.configId), await baseDe(p2, general)]).toEqual(['50.00', '100.00'])
  })

  it('🔴 el postre del abono era gratis (premio): el que se agrega después comisiona sus $100 (Codex r2 #1 de hz:ab1ad31d)', async () => {
    await mundoCafeYPostre('d2-premio')
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 100,
      renglones: [
        { categoryId: postre, precio: 100 },
        { categoryId: cafe, precio: 100 },
      ],
      dirigidos: [{ monto: 100, renglon: 0 }],
    })
    await cobrar(orderId, 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 150)
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '100.00'])
  })

  it('tres cobros: el que se hizo antes del postre no le quita nada; las bases suman lo cobrado', async () => {
    await mundoCafeYPostre('d2-tres')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 100)
    const p3 = await cobrar(orderId, 50)
    // Faltaban $50 de café y $100 de postre: $100 y $50 de ellos, en esa proporción.
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['33.33', '66.67'])
    expect([await baseDe(p3, m.configId), await baseDe(p3, delPostre)]).toEqual(['16.67', '33.33'])
  })

  it('🔴 un café casi pagado y un postre agregado: cada cobro comisiona lo que cobró, no se lo deja al último (Codex r5 #1)', async () => {
    await mundoCafeYPostre('d2-casi-pagado')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const p1 = await cobrar(orderId, 90)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 50, { staffId: m.bea })
    const p3 = await cobrar(orderId, 60, { staffId: m.owner })
    const bases = async (pago: string) => [await baseDe(pago, m.configId), await baseDe(pago, delPostre)]
    // Faltaban $10 de café y $100 de postre. Antes el segundo comisionaba sobre $35 y el tercero sobre $75.
    expect([await bases(p1), await bases(p2), await bases(p3)]).toEqual([
      ['90.00', null],
      ['4.55', '45.45'],
      ['5.45', '54.55'],
    ])
  })

  it('🔴 la cuenta cambió: todos los esquemas se reparten con la misma regla y ni un centavo cambia de persona (Codex r6 #2)', async () => {
    await mundoCafeYPostre('d2-centavo')
    const pan = await categoria(m)
    const delPan = await otroEsquema(m, [pan])
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 5)
    await agregarRenglon(m, orderId, { categoryId: pan, precio: 1 })
    const p2 = await cobrar(orderId, 129, { staffId: m.bea })
    const p3 = await cobrar(orderId, 67, { staffId: m.owner })
    const bases = async (pago: string) =>
      (await Promise.all([m.configId, delPostre, delPan].map(c => baseDe(pago, c)))).reduce((s, b) => s + Math.round(Number(b) * 100), 0)
    expect([await bases(p2), await bases(p3)]).toEqual([12_900, 6_700])
  })

  it('si el postre YA estaba en la cuenta y ese abono no comisionó por la persona, su parte no pasa a nadie más', async () => {
    await mundoCafeYPostre('d2-excluida')
    await prisma.commissionOverride.create({
      data: {
        configId: delPostre,
        venueId: m.venueId,
        staffId: m.ana,
        customRate: 0,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        excludeFromCommissions: true,
        createdById: m.owner,
      },
    })
    const orderId = await orden(m, CAFE_Y_POSTRE())
    // La hora del abono puede quedar ANTES que la del postre aunque ya lo haya visto (Codex r1 #5): manda lo que se calculó, no el reloj.
    const p1 = await cobrar(orderId, 60, { createdAt: new Date('2026-09-01T12:00:00Z') }) // Ana: excluida del postre
    const p2 = await cobrar(orderId, 60, { staffId: m.bea })
    expect([await baseDe(p1, delPostre), await baseDe(p2, delPostre)]).toEqual([null, '50.00'])
  })

  it('🔴 «Quitar» el descuento después del abono no cambia lo que ese abono se llevó (Codex r1 #4)', async () => {
    await mundoCafeYPostre('d2-quitar')
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 100,
      renglones: [
        { categoryId: postre, precio: 100 },
        { categoryId: cafe, precio: 100 },
      ],
      dirigidos: [{ monto: 100, renglon: 0 }], // el primer postre, gratis
    })
    await cobrar(orderId, 50)
    await prisma.orderDiscount.deleteMany({ where: { orderId } })
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 0, total: 200 } })
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 250)
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '200.00'])
  })

  it('🔴 una cuenta ya pagada a la que se le agrega algo: lo nuevo comisiona completo', async () => {
    await mundoCafeYPostre('d2-pagada')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 100)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 100)
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual([null, '100.00'])
  })

  it('🔴 si entre dos abonos un producto pasa a otro esquema, no se paga dos veces (Codex r2 #1)', async () => {
    await mundoCafeYPostre('d2-movido')
    const pan = await categoria(m)
    const delPan = await otroEsquema(m, [pan])
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 100)
    const [, idPostre] = await idsDe(orderId)
    await moverDeCategoria(idPostre, pan)
    await cobrar(orderId, 100)
    // $20 de $200, como hoy: el postre ya había comisionado $5 con su esquema.
    expect(await queda(orderId, m.configId, delPostre, delPan)).toEqual(['10.00', '5.00', '5.00'])
  })

  it('🔴 si entre dos abonos el dueño edita los esquemas, tampoco paga dos veces', async () => {
    await mundoCafeYPostre('d2-editado')
    const pan = await categoria(m)
    const delPan = await otroEsquema(m, [pan])
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 100)
    await prisma.commissionConfig.update({ where: { id: delPostre }, data: { categoryIds: [await categoria(m)] } })
    await prisma.commissionConfig.update({ where: { id: delPan }, data: { categoryIds: [pan, postre] } })
    await cobrar(orderId, 100)
    expect(await netoVivo({ venueId: m.venueId, orderId })).toBe('20.00')
  })

  it('🔴 un esquema VENCE entre dos abonos y otro toma su categoría: nadie comisiona dos veces (Codex r3 #1)', async () => {
    await mundoCafeYPostre('d2-vence')
    const pan = await categoria(m)
    const respaldo = await otroEsquema(m, [pan, postre], { priority: -1 })
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 100)
    // La «Fecha de fin» que puso el DUEÑO llega sola: nadie edita nada.
    await prisma.$executeRaw`UPDATE "CommissionConfig" SET "effectiveTo" = ${new Date('2026-10-01T15:00:00Z').toISOString()}::timestamp WHERE id = ${delPostre}`
    await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId, delPostre, respaldo)).toEqual(['10.00', '5.00', '5.00'])
  })

  it('🔴 el que toma la categoría comisiona sin IVA y el que venció era con IVA: cada uno su mitad, en sus términos', async () => {
    await mundoCafeYPostre('d2-vence-iva')
    const respaldo = await otroEsquema(m, [postre], { priority: -1, includeTax: false })
    const orderId = await orden(m, { subtotal: 232, renglones: [{ categoryId: postre, precio: 232 }] })
    const p1 = await cobrar(orderId, 116)
    await prisma.commissionConfig.update({ where: { id: delPostre }, data: { active: false } })
    const p2 = await cobrar(orderId, 116)
    expect([await baseDe(p1, delPostre), await baseDe(p2, respaldo)]).toEqual(['116.00', '100.00'])
  })

  it('🔴 el dueño le quita el IVA a un esquema entre dos abonos: lo ya comisionado se descuenta en los términos de hoy', async () => {
    await mundoCafeYPostre('d2-edita-iva')
    const orderId = await orden(m, { subtotal: 232, renglones: [{ categoryId: cafe, precio: 232 }] })
    const p1 = await cobrar(orderId, 116)
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { includeTax: false } })
    const p2 = await cobrar(orderId, 116)
    expect([await baseDe(p1, m.configId), await baseDe(p2, m.configId)]).toEqual(['116.00', '100.00'])
  })

  it('🔴 el esquema pasa a «precio de lista» entre dos abonos: del artículo regalado sólo comisiona la parte de este cobro (Codex r4 #3)', async () => {
    await mundoCafeYPostre('d2-pasa-a-lista')
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 100,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
      dirigidos: [{ monto: 100, renglon: 1 }], // el postre, regalado
    })
    await cobrar(orderId, 50)
    await prisma.commissionConfig.update({ where: { id: delPostre }, data: { includeDiscount: true } })
    const p2 = await cobrar(orderId, 50)
    // El abono valía $0 para ese esquema, pero cubrió la mitad de la cuenta: queda la otra mitad del postre.
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '50.00'])
  })

  it('🔴 un producto sale de un esquema que sigue cobrando otra cosa: su otra mitad no se pierde', async () => {
    m = await crearMundoComisiones('d2-sale')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe, postre])
    const pan = await categoria(m)
    const delPan = await otroEsquema(m, [pan])
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 100)
    const [, idPostre] = await idsDe(orderId)
    await moverDeCategoria(idPostre, pan)
    await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId, delPan)).toEqual(['15.00', '5.00'])
  })

  it('quitar de la cuenta algo que el abono ya comisionó: el mismo esquema no pasa de lo vendido', async () => {
    m = await crearMundoComisiones('d2-quitado')
    ;[cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe, postre])
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 100)
    const [idCafe] = await idsDe(orderId)
    await prisma.orderItem.delete({ where: { id: idCafe } })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: 100, total: 100 } })
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 50 })
    await cobrar(orderId, 50)
    expect(await queda(orderId, m.configId)).toEqual(['15.00'])
  })

  it('subir la cantidad de un renglón ya pagado: lo nuevo comisiona completo', async () => {
    await mundoCafeYPostre('d2-cantidad')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 100)
    const [idCafe] = await idsDe(orderId)
    await prisma.orderItem.update({ where: { id: idCafe }, data: { quantity: 2, total: 200 } })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: 200, total: 200 } })
    const p2 = await cobrar(orderId, 100)
    expect(await baseDe(p2, m.configId)).toBe('100.00')
    // Y la pieza que se devuelve desde ese segundo cobro es la que él pagó.
    await devolverArticulos(p2, [{ orderItemId: idCafe, quantity: 1 }])
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('un abono de ANTES de publicar (sin lo guardado) se cuenta con su parte proporcional, como siempre', async () => {
    await mundoCafeYPostre('d2-viejo')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 50)
    await prisma.paymentEffect.deleteMany({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON } })
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 150)
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '75.00'])
  })

  it('lo guardado nace terminado, una fila por cobro, y no es una comisión ni un trabajo para el worker', async () => {
    await mundoCafeYPostre('d2-constancia')
    const otra = await categoria(m)
    const orderId = await orden(m, {
      subtotal: 130,
      renglones: [
        { categoryId: cafe, precio: 50, cantidad: 2 },
        { categoryId: otra, precio: 30 },
      ],
    })
    const p1 = await cobrar(orderId, 65)
    const [idCafe, idOtra] = await idsDe(orderId)
    const marca = await prisma.paymentEffect.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: p1, kind: COMISION_POR_RENGLON } })
    const opciones = { includeTax: true, includeDiscount: false }
    expect([marca.status, marca.payload]).toEqual([
      'DONE',
      {
        esquemas: [
          { configId: delPostre, ...opciones, renglones: {} },
          { configId: m.configId, ...opciones, renglones: { [idCafe]: [5_000, 10_000] } },
          // Sin esquema: lo que pagó el cobro de eso, para que devolverlo no le quite nada a los demás.
          { configId: null, ...opciones, renglones: { [idOtra]: [1_500, 3_000] } },
        ],
        dinero: { [idCafe]: [5_000, 10_000, 2], [idOtra]: [1_500, 3_000, 1] },
      },
    ])
    expect(await prisma.commissionCalculation.count({ where: { venueId: m.venueId, paymentId: p1 } })).toBe(1)
    // Ni aparece en la lista de trabajos del cobro que consulta el MCP (Codex r2 #6).
    const trabajos = await listPaymentEffects({ venueId: m.venueId, paymentId: p1, status: 'DONE' })
    expect(trabajos.items.map(t => t.kind)).toEqual(['COMMISSION'])
  })

  it('sin esquemas por categoría no se guarda nada', async () => {
    m = await crearMundoComisiones('d2-general')
    cafe = await categoria(m)
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 100)
    expect(await prisma.paymentEffect.count({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON } })).toBe(0)
  })
})
