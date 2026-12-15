// tests/integration/commission/devolucionPorArticulos.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y por el camino de siempre (efecto durable + worker, `issueRefund`):
 *
 * - hz:4df666f1:D1 · devolver un ARTÍCULO le quita la comisión sólo al esquema de su categoría. Antes el reverso usaba la fracción
 *   devuelta del cobro entero: de café $20 + postre $100, devolver el postre dejaba la comisión del café en $0.33 en vez de $2.00.
 * - hz:4df666f1:D2 · un abono cobrado cuando la cuenta todavía no tenía nada de una categoría no se llevó parte de ella: lo que se
 *   agrega después comisiona completo. Antes un pan de $100 agregado tras un abono comisionaba $75.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/devolucionPorArticulos.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { listPaymentEffects } from '@/services/tpv/paymentEffectsRead.service'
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

  it('si la venta de hoy ya no explica la comisión (el producto cambió de categoría), la fracción de siempre', async () => {
    await mundoCafeYPostre('d1-movido')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [idCafe, idPostre] = await idsDe(orderId)
    await moverDeCategoria(idCafe, postre)
    await devolverArticulos(pago, [{ orderItemId: idPostre }])
    // 100 de 120: $2.00 y $10.00 por un sexto.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.33', '1.67'])
  })

  it('🔴 dos productos del mismo precio intercambian de categoría tras la venta: la fracción de siempre (Codex r1 #1)', async () => {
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
    await devolverArticulos(pago, [{ orderItemId: idCafe }])
    // Cuadra al centavo, pero ya no es la venta que se comisionó: mitad y mitad, no el esquema equivocado en $0.
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['5.00', '5.00'])
  })

  it('🔴 el dueño EDITA las categorías del esquema tras la venta y las cuentas cuadran por casualidad: la fracción de siempre (Codex r2 #2)', async () => {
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
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { categoryIds: [otra] } })
    const [, , id60] = await idsDe(orderId)
    await devolverArticulos(pago, [{ orderItemId: id60 }])
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['7.60', '3.80'])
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

  it('la diferencia de un cambio (parte de una pieza) baja sólo a su categoría', async () => {
    await mundoCafeYPostre('d1-cambio')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await devolver(m, pago, 25, 0, despues(), [{ orderItemId: idPostre, quantity: 1, amountCents: 2_500 }], {
      exchange: { role: 'DIFFERENCE' },
    })
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '7.50'])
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
  })

  it.each([
    ['el gratis primero', true],
    ['el pagado primero', false],
  ])(
    '🔴 la diferencia de un cambio no le quita comisión al artículo gratis, en cualquier orden (%s; Codex r2 #3)',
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
      expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '7.50'])
    },
  )

  it('una venta en dos cobros conserva la fracción de siempre, y devolver los dos deja $0', async () => {
    await mundoCafeYPostre('d1-dos-cobros')
    const orderId = await orden(m, CAFE_Y_POSTRE())
    const p1 = await cobrar(orderId, 60)
    const p2 = await cobrar(orderId, 60)
    const [idCafe] = await idsDe(orderId)
    await devolverArticulos(p1, [{ orderItemId: idCafe }]) // $20 de $60: un tercio de las dos filas de ese cobro
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['1.67', '8.33'])
    await devolverImporte(p1, 40)
    await devolverImporte(p2, 60)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['0.00', '0.00'])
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

  it('tres cobros: sólo el que se hizo antes del postre cuenta como $0; las bases suman lo cobrado', async () => {
    await mundoCafeYPostre('d2-tres')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await cobrar(orderId, 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 100 })
    const p2 = await cobrar(orderId, 100)
    const p3 = await cobrar(orderId, 50)
    expect([await baseDe(p2, m.configId), await baseDe(p2, delPostre)]).toEqual(['50.00', '50.00'])
    expect([await baseDe(p3, m.configId), await baseDe(p3, delPostre)]).toEqual([null, '50.00'])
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

  it('🔴 si entre dos abonos un producto pasa a otro esquema, la constancia de $0 no paga dos veces (Codex r2 #1)', async () => {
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
    await prisma.commissionConfig.update({ where: { id: delPostre }, data: { categoryIds: [] } })
    await prisma.commissionConfig.update({ where: { id: delPan }, data: { categoryIds: [pan, postre] } })
    await cobrar(orderId, 100)
    expect(await netoVivo({ venueId: m.venueId, orderId })).toBe('20.00')
  })

  it('la constancia de $0 nace terminada y no es una comisión: ni fila de $0 ni trabajo para el worker', async () => {
    await mundoCafeYPostre('d2-constancia')
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const p1 = await cobrar(orderId, 100)
    const marca = await prisma.paymentEffect.findFirstOrThrow({
      where: { venueId: m.venueId, paymentId: p1, kind: 'COMMISSION_BASE_CERO' },
    })
    expect([marca.status, marca.payload]).toEqual(['DONE', { configIds: [delPostre] }])
    expect(await prisma.commissionCalculation.count({ where: { venueId: m.venueId, paymentId: p1 } })).toBe(1)
    // Ni aparece en la lista de trabajos del cobro que consulta el MCP (Codex r2 #6).
    const trabajos = await listPaymentEffects({ venueId: m.venueId, paymentId: p1, status: 'DONE' })
    expect(trabajos.items.map(t => t.kind)).toEqual(['COMMISSION'])
  })
})
