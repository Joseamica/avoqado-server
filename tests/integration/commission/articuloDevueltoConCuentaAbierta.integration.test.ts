// tests/integration/commission/articuloDevueltoConCuentaAbierta.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y por el camino de siempre (`issueRefund` + efecto durable + worker) · hz:e0a0a18d:D1.
 *
 * Café $100 + postre $50, abono de $100, se devuelve el postre y se cobran los $50 que faltan. Devolver un ARTÍCULO no vuelve a deberse
 * (12-nov), así que el reparto no lo veía: ese último cobro le volvía a dar $16.67 al postre devuelto. El siguiente cobro se reparte sobre lo
 * que falta de lo que SIGUE en la cuenta.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/articuloDevueltoConCuentaAbierta.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { COMISION_POR_RENGLON } from '@/services/dashboard/commission/repartoPorCobro'
import {
  agregarRenglon,
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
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
let [cafe, postre, pan] = ['', '', '']
let [delPostre, delPan] = ['', '']

beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

/** Un esquema del 10 % por categoría: café (el del mundo), postre y pan. */
async function mundoDeTres(nombre: string, cambios: Parameters<typeof otroEsquema>[2] = {}) {
  m = await crearMundoComisiones(nombre, cambios)
  ;[cafe, postre, pan] = [await categoria(m), await categoria(m), await categoria(m)]
  await esquemaPorCategorias(m, [cafe])
  delPostre = await otroEsquema(m, [postre], cambios)
  delPan = await otroEsquema(m, [pan], cambios)
}
/** Una cuenta abierta: todavía no le cobran nada. */
async function cuentaAbierta(v: VentaDePrueba): Promise<string> {
  const id = await orden(m, v)
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id }, select: { total: true } })
  await prisma.order.update({
    where: { id },
    data: { paidAmount: 0, remainingBalance: total, status: 'CONFIRMED', paymentStatus: 'PENDING' },
  })
  return id
}
const idsDe = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })).map(i => i.id)
async function cobrar(orderId: string, monto: number, o: Parameters<typeof cobro>[3] = {}, productos: string[] = []) {
  const pago = await cobro(m, orderId, monto, o)
  for (const orderItemId of productos)
    await prisma.paymentAllocation.create({ data: { paymentId: pago, orderId, orderItemId, amount: monto } })
  await planear(pago)
  await procesarEfectos(m)
  return pago
}
/** GERENTE devuelve por importe (en pesos) o por artículos, por el servicio real. Devuelve cuánto volvió a deberse. */
async function regresar(pago: string, que: number | Array<{ orderItemId: string; quantity?: number }>, procesar = true) {
  const { refundId } = await issueRefund({
    venueId: m.venueId,
    paymentId: pago,
    ...(typeof que === 'number' ? { amount: Math.round(que * 100) } : { items: que }),
    reason: 'RETURNED_GOODS',
    staffId: m.owner,
  })
  if (procesar) await procesarEfectos(m)
  const fila = await prisma.payment.findUniqueOrThrow({ where: { id: refundId }, select: { reopenedAmount: true } })
  return Number(fila.reopenedAmount ?? 0)
}
/** Lo que le queda de base viva a cada esquema (café, postre, pan) en toda la cuenta, sin propina. */
const quedan = (orderId: string) =>
  Promise.all(
    [m.configId, delPostre, delPan].map(async configId => {
      const { _sum } = await prisma.commissionCalculation.aggregate({
        where: { venueId: m.venueId, orderId, configId, voidedAt: null },
        _sum: { baseAmount: true, tipAmount: true },
      })
      return _sum.baseAmount ? _sum.baseAmount.minus(_sum.tipAmount!).toFixed(2) : null
    }),
  )
const CAFE_Y_POSTRE = (mas: Partial<VentaDePrueba> = {}): VentaDePrueba => ({
  subtotal: 150,
  renglones: [
    { categoryId: cafe, precio: 100 },
    { categoryId: postre, precio: 50 },
  ],
  ...mas,
})

describe('hz:e0a0a18d:D1 · un artículo devuelto con la cuenta abierta ya no se lleva nada del siguiente cobro', () => {
  it.each([0, 20])(
    '🔴 la ficha, con $%d de propina en el último cobro: el postre devuelto queda en $0 y el café completo',
    async propina => {
      await mundoDeTres(`dev-ficha-${propina}`, { includeTips: true })
      const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
      const [, idPostre] = await idsDe(orderId)
      const abono = await cobrar(orderId, 100)
      expect(await quedan(orderId)).toEqual(['66.67', '33.33', null])
      expect(await regresar(abono, [{ orderItemId: idPostre }])).toBe(0) // por artículo no vuelve a deberse
      const ultimo = await cobrar(orderId, 50, { propina })
      expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
      // Tampoco le paga la propina a un esquema del que la cuenta ya no tiene nada (hz:97eaf58b:D1).
      expect(await netoVivo({ venueId: m.venueId, paymentId: ultimo, configId: delPostre })).toBe('0.00')
      expect(await netoVivo({ venueId: m.venueId, paymentId: ultimo, configId: m.configId })).toBe(propina ? '7.00' : '5.00')
    },
  )

  it('🔴 lo que falta se paga en dos cobros: ninguno le pone nada al postre', async () => {
    await mundoDeTres('dev-dos-cobros')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 100), [{ orderItemId: idPostre }])
    await cobrar(orderId, 20)
    expect(await quedan(orderId)).toEqual(['70.00', '0.00', null])
    await cobrar(orderId, 30)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
  })

  it('🔴 el reverso todavía está en cola cuando entra el siguiente cobro: mismo resultado', async () => {
    await mundoDeTres('dev-cola')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 100), [{ orderItemId: idPostre }], false)
    await cobrar(orderId, 50)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
  })

  it('🔴 con un descuento fijo de la cuenta y un pan agregado después: el descuento se vuelve a repartir, pero no revive el postre (Codex diseño r2 #1)', async () => {
    await mundoDeTres('dev-descuento')
    const orderId = await cuentaAbierta({
      subtotal: 200,
      discountAmount: 60,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 100), [{ orderItemId: idPostre }])
    await agregarRenglon(m, orderId, { categoryId: pan, precio: 100 })
    await cobrar(orderId, 140)
    // $240 cobrados − $70 devueltos = $170 de café y pan, iguales.
    expect(await quedan(orderId)).toEqual(['85.00', '0.00', '85.00'])
  })

  it('🔴 con cargo por servicio: el café termina comisionando sus $100 exactos (Codex diseño r2 #2)', async () => {
    await mundoDeTres('dev-cargo')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE({ cargo: 30 }))
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 120), [{ orderItemId: idPostre }])
    await cobrar(orderId, 60)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
  })

  it.each([
    ['«lo cobrado»', false],
    ['«precio de lista»', true],
  ])(
    '🔴 una pieza de tres, %s: las otras dos comisionan, y devolver otra desde el segundo cobro quita una pieza',
    async (_, includeDiscount) => {
      await mundoDeTres(`dev-pieza-${includeDiscount}`, { includeDiscount })
      const orderId = await cuentaAbierta({
        subtotal: 300,
        renglones: [
          { categoryId: cafe, precio: 150 },
          { categoryId: postre, precio: 50, cantidad: 3 },
        ],
      })
      const [, idPostre] = await idsDe(orderId)
      // El abono sólo había puesto $30 en el postre: los otros $20 de la pieza salen de lo demás de ese cobro.
      await regresar(await cobrar(orderId, 60), [{ orderItemId: idPostre, quantity: 1 }])
      expect(await quedan(orderId)).toEqual(['10.00', '0.00', null])
      const segundo = await cobrar(orderId, 240)
      expect(await quedan(orderId)).toEqual(['150.00', '100.00', null])
      // Lo guardado sigue en los números de la CUENTA (3 piezas, $150): de ahí saca este reverso cuánto vale una.
      await regresar(segundo, [{ orderItemId: idPostre, quantity: 1 }])
      expect(await quedan(orderId)).toEqual(['150.00', '50.00', null])
    },
  )

  it('🔴 dos artículos devueltos del mismo abono: todo lo demás es del café', async () => {
    await mundoDeTres('dev-dos-articulos')
    const orderId = await cuentaAbierta({
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 50 },
        { categoryId: pan, precio: 50 },
      ],
    })
    const [, idPostre, idPan] = await idsDe(orderId)
    const abono = await cobrar(orderId, 150)
    await regresar(abono, [{ orderItemId: idPostre }])
    await regresar(abono, [{ orderItemId: idPan }])
    await cobrar(orderId, 50)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', '0.00'])
  })

  it.each([
    ['el artículo y luego el importe', true],
    ['el importe y luego el artículo', false],
  ])('🔴 %s, que vuelve a deberse: el café completo y el postre en $0', async (_, articuloPrimero) => {
    await mundoDeTres(`dev-mixta-${articuloPrimero}`)
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    const abono = await cobrar(orderId, 100)
    if (articuloPrimero) await regresar(abono, [{ orderItemId: idPostre }])
    expect(await regresar(abono, 20)).toBe(20)
    if (!articuloPrimero) await regresar(abono, [{ orderItemId: idPostre }])
    await cobrar(orderId, 70)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
  })

  it('🔴 un regalo devuelto a «precio de lista» tampoco vuelve a comisionar', async () => {
    await mundoDeTres('dev-regalo', { includeDiscount: true })
    const orderId = await cuentaAbierta({
      subtotal: 200,
      discountAmount: 50,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 50, descuento: 50 },
        { categoryId: pan, precio: 50 },
      ],
    })
    const [, idPostre, idPan] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 75), [{ orderItemId: idPostre }, { orderItemId: idPan }])
    await cobrar(orderId, 75)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', '0.00'])
  })

  it('🔴 «precio de lista» con descuento en el postre devuelto: el café comisiona completo', async () => {
    await mundoDeTres('dev-lista', { includeDiscount: true })
    const orderId = await cuentaAbierta({
      subtotal: 200,
      discountAmount: 50,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100, descuento: 50 },
      ],
    })
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 75), [{ orderItemId: idPostre }])
    await cobrar(orderId, 75)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', null])
  })

  it('🔴 el postre que se cobró «Por producto» y se devolvió: lo demás se paga sin tocarlo, con un pan agregado', async () => {
    await mundoDeTres('dev-por-producto')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    await regresar(await cobrar(orderId, 50, {}, [idPostre]), [{ orderItemId: idPostre }])
    expect(await quedan(orderId)).toEqual([null, '0.00', null])
    const idPan = await agregarRenglon(m, orderId, { categoryId: pan, precio: 40 })
    await cobrar(orderId, 40, {}, [idPan])
    await cobrar(orderId, 100)
    expect(await quedan(orderId)).toEqual(['100.00', '0.00', '40.00'])
  })

  it('un importe que NO vuelve a deberse (la cuenta ya estaba pagada) y después un pan: igual que siempre', async () => {
    await mundoDeTres('dev-no-reabre')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const pago = await cobrar(orderId, 150)
    await prisma.order.update({
      where: { id: orderId },
      data: { paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: 150, remainingBalance: 0 },
    })
    expect(await regresar(pago, 30)).toBe(0)
    await agregarRenglon(m, orderId, { categoryId: pan, precio: 50 })
    await cobrar(orderId, 50)
    expect(await quedan(orderId)).toEqual(['80.00', '40.00', '50.00'])
  })

  it('la diferencia de un cambio no es un artículo devuelto: el siguiente cobro se reparte igual que siempre', async () => {
    await mundoDeTres('dev-cambio')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    const abono = await cobrar(orderId, 100)
    await devolver(
      m,
      abono,
      30,
      0,
      undefined,
      [{ orderItemId: idPostre, quantity: 1, amountCents: 3000, lineChargedCents: 5000, lineQuantity: 1 }],
      {
        exchange: { role: 'PRICE_DIFFERENCE' },
      },
    )
    await procesarEfectos(m)
    await cobrar(orderId, 50)
    // El abono quedó en $46.67 y $23.33; lo que faltaba de cada uno: $33.33 y $16.67.
    expect(await quedan(orderId)).toEqual(['80.00', '40.00', null])
  })

  it('con un abono de ANTES de publicar (sin lo guardado) la cuenta sigue con la regla de siempre', async () => {
    await mundoDeTres('dev-viejo')
    const orderId = await cuentaAbierta(CAFE_Y_POSTRE())
    const [, idPostre] = await idsDe(orderId)
    const abono = await cobrar(orderId, 100)
    await prisma.paymentEffect.deleteMany({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON, paymentId: abono } })
    await regresar(abono, [{ orderItemId: idPostre }])
    expect(await quedan(orderId)).toEqual(['33.33', '16.66', null])
    await cobrar(orderId, 50)
    expect(await quedan(orderId)).toEqual(['66.66', '33.33', null])
  })
})
