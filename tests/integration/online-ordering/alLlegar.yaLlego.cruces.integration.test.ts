// tests/integration/online-ordering/alLlegar.yaLlego.cruces.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, piezas 4b y 4c1: «Ya llegó» y sus cruces. Los candados reales (llave `guardado:<id>`
 * → admisión → `FOR UPDATE`) cruzados de verdad (dos cajas a la vez, contra cancelar, un desenlace de error contra una conversión), la
 * transacción que se revierte, y el `CAMBIO_DE_TOTAL` cuando otra caja gasta un beneficio o convierte entre el intento real y la prueba,
 * vuelta por vuelta. Rumbo A: «cóbralo como venta nueva» cierra el guardado bajo su candado y quien llegue después (otra caja que cotizó
 * antes, o la misma que repite) oye lo escrito, nunca crea la cuenta. Los espías de `$transaction` esperan antes a que no quede trabajo en segundo plano (`postingsQuietos`), así que no
 * dependen del orden de las pruebas ni del reloj. El negocio de prueba y los ayudantes: `alLlegar.mundo.ts`.
 */
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { cancelarGuardado } from '@/services/online-ordering/alLlegar/cancelar.service'
import { yaLlego } from '@/services/online-ordering/alLlegar/yaLlego.service'
import * as orderService from '@/services/online-ordering/order.service'
import prisma from '@/utils/prismaClient'
import { mundoYaLlego, planPerdido } from './alLlegar.mundo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/tpv/digitalReceipt.tpv.service', () => ({ generateDigitalReceipt: jest.fn().mockResolvedValue(null) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })),
  reintentarAvisosDeTarjeta: jest.fn().mockResolvedValue({ avisados: 0, fallidos: 0, ocupados: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  ...jest.requireActual('@/services/online-ordering/notifications.service'),
  notifyOrderEvent: jest.fn(async () => undefined),
}))
// La comanda se arma después del commit sin esperarla: aquí se cuenta la llamada y se arma a mano (`comandas`).
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  ...jest.requireActual('@/services/kds/kitchenTicketAuthoring.service'),
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn(async () => 1600),
}))
// «Ya llegó» pide el plan antes de convertir; aquí pasa salvo en las pruebas que lo quitan. El negocio operativo es el real.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('pedir sin caja prendida · «Ya llegó»: cruces y transacciones (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'cruces' })
  const {
    guardado,
    convertir,
    llegadas,
    totalDe,
    sinEscribir,
    cerradoSinConvertir,
    cancelar,
    cruce,
    postingsQuietos,
    clienta,
    cupon,
    agotarCupon,
    usarPremio,
    gastarPuntos,
    entreElIntentoYLaPrueba,
  } = m

  it('dos toques a la vez: uno convierte; el otro espera la llave y contesta YA_LLEGO con la misma cuenta; una sola bitácora', async () => {
    const g = await guardado()
    const [ra, rb] = await cruce(
      () => convertir(g.id),
      () => convertir(g.id, { staffId: m.cajeraB }),
      /pg_advisory_xact_lock/,
    )
    expect(ra).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(rb).toEqual({ outcome: 'YA_LLEGO', orderId: ra.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
    expect(await prisma.order.count({ where: { venueId: m.venueId, externalId: `guardado:${g.id}` } })).toBe(1)
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true },
      take: 5,
    })
    expect(bitacora).toEqual([{ staffId: m.cajeraA }])
  })

  it('un desenlace de error contra una conversión: si otra caja ya lo convirtió, gana YA_LLEGO y no se cierra nada', async () => {
    const g = await guardado()
    // B leyó el guardado vivo (A aún no confirma) y su plan ya no está: bajo el candado ve que ya llegó y no lo cierra.
    const [ra, rb] = await cruce(
      () => convertir(g.id),
      () => convertir(g.id, { staffId: m.cajeraB }),
      /pg_advisory_xact_lock/,
      () => jest.mocked(assertOrderingPlan).mockRejectedValueOnce(planPerdido()),
    )
    expect(ra).toMatchObject({ outcome: 'OK' })
    expect(rb).toEqual({ outcome: 'YA_LLEGO', orderId: ra.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status: 'LLEGO',
      desenlaceDeCierre: null,
    })
    expect(
      await prisma.activityLog.count({ where: { venueId: m.venueId, entityId: g.id, action: 'ONLINE_ORDER_CLOSED_NOT_CONVERTIBLE' } }),
    ).toBe(0)
  })

  it('ya llegó contra cancelar, cancelar primero: «Ya llegó» espera la fila y contesta CANCELADO sin escribir nada', async () => {
    const g = await guardado()
    const [cancelado, r] = await cruce(
      () => cancelar(g.id),
      () => convertir(g.id),
      /"OnlineOrderGuardado".*FOR UPDATE/,
    )
    expect(cancelado.count).toBe(1)
    expect(r).toEqual({ outcome: 'CANCELADO', folio: g.folio })
    await sinEscribir(g, 'CANCELADO')
  })

  it('ya llegó contra cancelar, «Ya llegó» primero: cancelar espera la fila y ya no la encuentra esperando', async () => {
    const g = await guardado()
    const [r, cancelado] = await cruce(
      () => convertir(g.id),
      () => cancelar(g.id),
      /"OnlineOrderGuardado".*FOR UPDATE/,
    )
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
    expect(cancelado.count).toBe(0)
    expect(await prisma.onlineOrderGuardado.findUniqueOrThrow({ where: { id: g.id } })).toMatchObject({
      status: 'LLEGO',
      cerradoAt: null,
      orderId: r.orderId,
    })
  })

  it('bitácora: sin renglón si la transacción se revierte; con el staffId de quien ganó; sin duplicar al repetir', async () => {
    const g = await guardado()
    await postingsQuietos() // la transacción espiada tiene que ser la de «Ya llegó», no un vale en segundo plano
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce(((
      cuerpo: (tx: unknown) => Promise<unknown>,
      opciones?: unknown,
    ) =>
      original(async (tx: unknown) => {
        await cuerpo(tx)
        throw new Error('falla después de escribir')
      }, opciones)) as never)
    try {
      await expect(convertir(g.id)).rejects.toThrow('falla después de escribir')
    } finally {
      espia.mockRestore()
    }
    await sinEscribir(g)

    const r = await convertir(g.id)
    expect(r).toMatchObject({ outcome: 'OK' })
    expect(await convertir(g.id, { staffId: m.cajeraB })).toMatchObject({ outcome: 'YA_LLEGO', orderId: r.orderId })
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: m.venueId, action: 'ONLINE_ORDER_ARRIVED', entityId: g.id },
      select: { staffId: true, entity: true, data: true },
      take: 5,
    })
    expect(bitacora).toEqual([
      { staffId: m.cajeraA, entity: 'OnlineOrderGuardado', data: { folio: g.folio, orderId: r.orderId, total: '200.00' } },
    ])
  })

  it('otra cajera convierte entre el rechazo por precio y la prueba: la prueba relee el guardado y contesta YA_LLEGO, no un aviso de precio', async () => {
    const g = await guardado()
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 110 } })
    // Con `as`: TypeScript no ve la asignación dentro del callback y, sin él, daría `deB` por `undefined` para siempre.
    let deB = undefined as Awaited<ReturnType<typeof yaLlego>> | undefined
    const espia = await entreElIntentoYLaPrueba(async () => {
      deB = await convertir(g.id, { staffId: m.cajeraB, totalAceptado: '220.00' })
    })
    try {
      const ra = await convertir(g.id)
      expect(deB).toMatchObject({ outcome: 'OK', folio: g.folio })
      expect(ra).toEqual({ outcome: 'YA_LLEGO', orderId: deB!.orderId, folio: g.folio, estadoFolio: 'POR_PAGAR' })
    } finally {
      espia.mockRestore()
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
    expect(await totalDe(deB!.orderId!)).toBe('220.00')
    expect(await llegadas(g.id)).toBe(1)
  })

  it('cupón y puntos gastados en otra compra: un solo CAMBIO_DE_TOTAL que quita los dos; cada vuelta es su transacción y no choca con la anterior', async () => {
    const c = await clienta({ premio: 10, puntos: 500 })
    const cc = await cupon(1)
    // $200 − $20 (10 %) − $5 (500 puntos a $0.01) = $175.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo, puntos: 500 }, total: '175.00' })
    await agotarCupon(cc.couponCodeId)
    await gastarPuntos(c.id)
    await postingsQuietos() // el espía cuenta todas las transacciones: sólo las de «Ya llegó»
    const espia = jest.spyOn(prisma, '$transaction')
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '175.00',
        ahora: '200.00',
        quitar: ['CUPON', 'PUNTOS'],
      })
      // El intento real (falta el cupón), la vuelta que ya no encuentra los puntos y la que mide: cada una toma los candados que la
      // anterior soltó al revertirse.
      expect(espia).toHaveBeenCalledTimes(3)
    } finally {
      espia.mockRestore()
    }
    await sinEscribir(g)
  })

  it('los tres beneficios gastados por otra caja entre el intento real y la prueba: quita los tres y mide en la cuarta vuelta', async () => {
    const c = await clienta({ premio: 10, puntos: 500 })
    const cc = await cupon(1)
    // $200 − $20 (10 %) − $10 (premio) − $5 (500 puntos) = $165. Con el precio nuevo serían $183: R2 revierte el intento real.
    const g = await guardado({
      customerId: c.id,
      telefono: c.phone,
      beneficios: { cupon: cc.codigo, premioId: c.premioId, puntos: 500 },
      total: '165.00',
    })
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 110 } })
    const espia = await entreElIntentoYLaPrueba(async () => {
      await agotarCupon(cc.couponCodeId)
      await usarPremio(c.premioId)
      await gastarPuntos(c.id)
    })
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '165.00',
        ahora: '220.00',
        quitar: ['CUPON', 'PREMIO', 'PUNTOS'],
      })
      // El intento real y cuatro vueltas: tres que encuentran un beneficio gastado y la que mide.
      expect(espia).toHaveBeenCalledTimes(5)
    } finally {
      espia.mockRestore()
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
    }
    await sinEscribir(g)
  })

  // Rumbo A: el primero que toma el candado decide y lo que decide queda escrito.
  const retirar = (availableOnline: boolean) => prisma.product.update({ where: { id: m.productoP }, data: { availableOnline } })
  const retirado = { outcome: 'PRODUCTO_NO_DISPONIBLE', productos: ['Flautas'] }

  it('producto retirado: PRODUCTO_NO_DISPONIBLE y el guardado queda cerrado con lo que contestó; repetir contesta lo mismo y cancelar lo ve cancelado', async () => {
    const g = await guardado()
    await retirar(false)
    try {
      expect(await convertir(g.id)).toEqual({ ...retirado, folio: g.folio })
      await cerradoSinConvertir(g, retirado)
      // Otra caja (o la misma, tras perder la respuesta) oye lo mismo, sin otra bitácora.
      expect(await convertir(g.id, { staffId: m.cajeraB })).toEqual({ ...retirado, folio: g.folio })
    } finally {
      await retirar(true)
    }
    // Con el producto de vuelta tampoco nace la cuenta: manda lo escrito.
    expect(await convertir(g.id)).toEqual({ ...retirado, folio: g.folio })
    await cerradoSinConvertir(g, retirado)
    expect(await cancelarGuardado({ venueId: m.venueId, guardadoId: g.id, por: 'CAJA', staffId: m.cajeraA })).toEqual({
      outcome: 'CANCELADO',
    })
    expect(
      await prisma.activityLog.count({ where: { venueId: m.venueId, entityId: g.id, action: 'ONLINE_ORDER_CANCELLED_BY_STAFF' } }),
    ).toBe(0)
  })

  it('cruce real (Codex #2): B cierra primero sin plan y se queda con el candado; A, que pasó el plan, espera la llave y contesta lo de B sin crear la cuenta', async () => {
    const g = await guardado()
    const sinPlan = { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' }
    const revisiones = jest.mocked(assertOrderingPlan).mock.calls.length
    // La primera revisión del plan es la de B; la de A pasa.
    jest.mocked(assertOrderingPlan).mockRejectedValueOnce(planPerdido())
    const [rb, ra] = await cruce(
      () => convertir(g.id, { staffId: m.cajeraB }),
      () => convertir(g.id),
      /pg_advisory_xact_lock/,
    )
    expect(rb).toEqual({ ...sinPlan, folio: g.folio })
    expect(ra).toEqual({ ...sinPlan, folio: g.folio })
    // Cada una revisó el plan UNA vez, afuera: A no lo vuelve a revisar bajo el candado.
    expect(jest.mocked(assertOrderingPlan).mock.calls.length - revisiones).toBe(2)
    await cerradoSinConvertir(g, sinPlan, m.cajeraB)
  })

  it('cotización vieja (Codex #1): A cotizó con el producto; el dueño lo retira y B lo cierra antes de que A tome el candado → A contesta lo de B, sin cuenta', async () => {
    const g = await guardado()
    let deB = undefined as Awaited<ReturnType<typeof yaLlego>> | undefined
    await postingsQuietos() // la transacción interceptada tiene que ser la de A
    const cotizar = jest.spyOn(orderService, 'prepararPedido')
    const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    // La transacción de A arranca cuando A ya cotizó: justo antes, el dueño retira el producto y B toca «Ya llegó».
    const espia = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (cuerpo: unknown, opciones?: unknown) => {
      await retirar(false)
      deB = await convertir(g.id, { staffId: m.cajeraB })
      return original(cuerpo, opciones)
    }) as never)
    try {
      const ra = await convertir(g.id)
      expect(deB).toEqual({ ...retirado, folio: g.folio })
      expect(ra).toEqual({ ...retirado, folio: g.folio })
      // A cotizó bien (antes del retiro) y B ya no: A llegó al candado con la cotización vieja.
      const cotizaciones = await Promise.allSettled(cotizar.mock.results.map(r => r.value))
      expect(cotizaciones.map(c => c.status)).toEqual(['fulfilled', 'rejected'])
    } finally {
      espia.mockRestore()
      cotizar.mockRestore()
      await retirar(true)
    }
    await cerradoSinConvertir(g, retirado, m.cajeraB)
  })
})
