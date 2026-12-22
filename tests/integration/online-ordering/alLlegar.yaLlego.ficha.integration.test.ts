// tests/integration/online-ordering/alLlegar.yaLlego.ficha.integration.test.ts
/**
 * Integration (REAL DB) — pedir sin caja prendida, pieza 4c2: «Ya llegó» y la ficha de la clienta (`FICHA_INACTIVA`). La ficha se
 * revisa con candado (`FOR SHARE`) dentro de la transacción que convierte, después del canje (el orden del escritor de hoy: descuento →
 * ficha), nunca al principio. Lo que los simulacros no prueban: la baja de la ficha cruzada con la conversión (gana una u otra, nunca un
 * canje con la ficha ya inactiva), que una ficha inactiva no canjea nada aunque el motor haya escrito antes, y que «Ya llegó» no se
 * traba con la cancelación de otro folio de la misma clienta que devuelve la misma promoción y sus puntos.
 * El negocio de prueba y los ayudantes, compartidos con los demás archivos de «Ya llegó»: `alLlegar.mundo.ts`.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import * as motorDeDescuentos from '@/services/dashboard/discountEngine.service'
import { deleteCustomer } from '@/services/dashboard/customer.dashboard.service'
import { clearPublicMenuCache } from '@/services/online-ordering/menu.service'
import { cancelOnlineOrderByStaff } from '@/services/online-ordering/transitions.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { mundoYaLlego } from './alLlegar.mundo'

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
// La bitácora sin `tx` (la baja de la ficha, cancelar) se escribe sin esperarla: aquí no se cuenta y no debe llegar tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// «Ya llegó» pide el plan antes de convertir; aquí pasa salvo en las pruebas que lo quitan. El negocio operativo es el real.
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  assertOrderingPlan: jest.fn(async () => undefined),
}))

jest.setTimeout(120_000)

describe('pedir sin caja prendida · 4c2: «Ya llegó» y la ficha de la clienta (integration, real DB)', () => {
  const m = mundoYaLlego({ clave: 'ficha' })
  const { guardado, convertir, llegadas, cuentaDe, sinEscribir, cruce, clienta, cupon, automatico, puntosDe, usosDe } = m

  it('baja de la ficha con barrera después de leerla, gana la conversión: la baja espera la ficha tomada y se frena por la cuenta nueva', async () => {
    const c = await clienta()
    const cc = await cupon()
    // $200 − $20 (10 %) = $180. Crear la cuenta y su canje toman la ficha con FOR KEY SHARE (llave foránea); la revisión, con FOR
    // SHARE. La baja (hz:575c6f3a:D1) toma la ficha con FOR NO KEY UPDATE antes de revisar sus frenos: ahí espera.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo }, total: '180.00' })

    const [r, baja] = await cruce(
      () => convertir(g.id),
      () => deleteCustomer(m.venueId, c.id).catch((e: unknown) => e),
      /FROM "Customer"[\s\S]*FOR NO KEY UPDATE/,
    )

    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: c.id, total: new Prisma.Decimal('180.00') })
    expect(await prisma.orderDiscount.count({ where: { orderId: r.orderId!, couponCodeId: cc.couponCodeId } })).toBe(1)
    // La baja entró después del commit de la conversión y ya ve la cuenta por cobrar: se frena y la ficha sigue (hz:575c6f3a:D1).
    expect(baja).toMatchObject({ statusCode: 409, code: 'CUSTOMER_HAS_PENDING' })
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: c.id } })).active).toBe(true)
  })

  it('baja de la ficha con barrera, gana la baja: «Ya llegó» espera la ficha, la encuentra dada de baja y no canjea nada', async () => {
    const c = await clienta()
    const cc = await cupon()
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { cupon: cc.codigo }, total: '180.00' })

    const [, r] = await cruce(
      () => deleteCustomer(m.venueId, c.id),
      () => convertir(g.id),
      // La baja suelta teléfono y correo (columnas de índice único): su candado choca ya con el FOR KEY SHARE de la cuenta nueva, así
      // que «Ya llegó» espera al crearla y no al revisar la ficha (hz:575c6f3a:D1). Al seguir, la revisión la ve dada de baja.
      /INSERT INTO "public"\."Order"|FROM "Customer"[\s\S]*FOR SHARE/,
    )

    expect(r).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '180.00',
      ahora: '200.00',
      quitar: ['CUPON'],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await prisma.orderDiscount.count({ where: { couponCodeId: cc.couponCodeId } })).toBe(0)

    // La caja confirma: nace sin ficha, sin el cupón y al total sin beneficios.
    const confirmado = await convertir(g.id, { totalAceptado: '200.00', quitarBeneficios: ['CUPON'] })
    expect(confirmado).toMatchObject({ outcome: 'OK', folio: g.folio, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(confirmado.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await prisma.orderDiscount.count({ where: { couponCodeId: cc.couponCodeId } })).toBe(0)
  })

  it('«Ya llegó» de una clienta y cancelación de otro folio suyo con la misma promoción y puntos, con barrera tras tomar el descuento: sin bloqueo cruzado', async () => {
    const c = await clienta({ puntos: 1000, grupo: true })
    const promo = await automatico(c.grupoId!, 10, 100)
    // Cada folio: $200 − $10 (promoción) − $5 (500 puntos a $0.01) = $185.
    const g1 = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })
    const r1 = await convertir(g1.id)
    expect(r1).toMatchObject({ outcome: 'OK' })
    expect(await puntosDe(c.id)).toBe(500)
    expect(await usosDe(promo.id)).toBe(1)
    const g2 = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })

    // La cancelación del folio 1 se detiene justo después de tomar la promoción (antes de devolver los puntos a la ficha).
    const original = motorDeDescuentos.bloquearDescuentosEnOrdenEnTx
    let avisar: (pid: number) => void = () => undefined
    const pid = new Promise<number>(r => (avisar = r))
    let soltar: () => void = () => undefined
    const puedeSeguir = new Promise<void>(r => (soltar = r))
    const espia = jest.spyOn(motorDeDescuentos, 'bloquearDescuentosEnOrdenEnTx').mockImplementationOnce(async (tx, venue, ids) => {
      const filas = await original(tx, venue, ids)
      const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puedeSeguir
      return filas
    })
    const avisos = jest.spyOn(logger, 'warn')
    const corriendo: Promise<unknown>[] = []
    let bloqueado: unknown = null
    let cancelando!: ReturnType<typeof cancelOnlineOrderByStaff>
    let llegando!: ReturnType<typeof convertir>
    try {
      cancelando = cancelOnlineOrderByStaff({ venueId: m.venueId, orderId: r1.orderId!, staffId: m.cajeraA })
      corriendo.push(cancelando)
      const deLaCancelacion = await aTiempo(pid, 15_000, 'la cancelación no llegó a tomar la promoción')
      llegando = convertir(g2.id)
      corriendo.push(llegando)
      // «Ya llegó» espera la promoción ANTES de tocar la ficha: el mismo orden que la cancelación (descuento → ficha).
      bloqueado = await esperarBloqueado(prisma, { bloqueadoPor: [deLaCancelacion], consulta: /"Discount"/ })
    } finally {
      soltar()
      await Promise.allSettled(corriendo)
      espia.mockRestore()
    }
    expect(bloqueado).not.toBeNull()
    expect(await cancelando).toMatchObject({ outcome: 'OK' })
    expect(await llegando).toMatchObject({ outcome: 'OK', folio: g2.folio })
    // Ningún interbloqueo (40P01): ninguna de las dos se repitió.
    expect(avisos.mock.calls.filter(([m]) => String(m).includes('interbloqueo'))).toEqual([])
    avisos.mockRestore()
    // 1000 − 500 (folio 1) + 500 (devueltos al cancelarlo) − 500 (folio 2); la promoción: +1 − 1 + 1.
    expect(await puntosDe(c.id)).toBe(500)
    expect(await usosDe(promo.id)).toBe(1)
  })

  // ── la ficha inactiva no canjea nada ─────────────────────────────────────────────────────────────────────────────────────────────

  it('ficha dada de baja entre guardar y llegar: nunca canjea sus puntos; CAMBIO_DE_TOTAL con FICHA_INACTIVA y, confirmado, nace sin ficha', async () => {
    const c = await clienta({ puntos: 500 })
    // $200 − $5 (500 puntos a $0.01) = $195.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '195.00' })
    await deleteCustomer(m.venueId, c.id)

    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '195.00',
      ahora: '200.00',
      quitar: ['PUNTOS'],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)

    const r = await convertir(g.id, { totalAceptado: '200.00', quitarBeneficios: ['PUNTOS'] })
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)
    expect(await llegadas(g.id)).toBe(1)
  })

  it('ficha inactiva y precio que baja lo suficiente: CAMBIO_DE_TOTAL con FICHA_INACTIVA y el primer toque no escribió nada', async () => {
    const c = await clienta({ puntos: 500, grupo: true })
    const promo = await automatico(c.grupoId!, 10)
    // $200 − $10 (promoción) − $5 (puntos) = $185. Con P a $90: con ficha $165 (R2 pasa) y sin ficha $180, menos que lo guardado:
    // igual pregunta, porque pierde sus puntos.
    const g = await guardado({ customerId: c.id, telefono: c.phone, beneficios: { puntos: 500 }, total: '185.00' })
    await deleteCustomer(m.venueId, c.id)
    await prisma.product.update({ where: { id: m.productoP }, data: { price: 90 } })
    clearPublicMenuCache()
    try {
      expect(await convertir(g.id)).toEqual({
        outcome: 'CAMBIO_DE_TOTAL',
        folio: g.folio,
        antes: '185.00',
        ahora: '180.00',
        quitar: ['PUNTOS'],
        motivo: 'FICHA_INACTIVA',
      })
    } finally {
      await prisma.product.update({ where: { id: m.productoP }, data: { price: 100 } })
      clearPublicMenuCache()
    }
    // El motor (la promoción) y los puntos escribieron antes de la revisión de la ficha: todo se deshizo.
    await sinEscribir(g)
    expect(await puntosDe(c.id)).toBe(500)
    expect(await prisma.loyaltyTransaction.count({ where: { customerId: c.id } })).toBe(0)
    expect(await usosDe(promo.id)).toBe(0)
    expect(await prisma.orderDiscount.count({ where: { discountId: promo.id } })).toBe(0)
  })

  it('ficha inactiva sin beneficios elegidos: nace sin ficha (customerId null) si R2 pasa; también si su teléfono ya es otro', async () => {
    const c = await clienta()
    const g = await guardado({ customerId: c.id, telefono: c.phone })
    await deleteCustomer(m.venueId, c.id)

    const r = await convertir(g.id)
    expect(r).toEqual({ outcome: 'OK', orderId: expect.any(String), folio: g.folio, pagado: false, estadoFolio: 'POR_PAGAR' })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await llegadas(g.id)).toBe(1)

    // Activa, pero ya no es de este teléfono: tampoco es de esta cuenta.
    const otra = await clienta()
    const g2 = await guardado({ customerId: otra.id, telefono: otra.phone })
    await prisma.customer.update({ where: { id: otra.id }, data: { phone: `+5259${m.SELLO}99` } })
    const r2 = await convertir(g2.id)
    expect(r2).toMatchObject({ outcome: 'OK', folio: g2.folio })
    expect(await cuentaDe(r2.orderId!)).toMatchObject({ customerId: null })
  })

  it('ficha inactiva sin beneficios elegidos que sin ficha sale más caro (perdió su promoción): CAMBIO_DE_TOTAL con FICHA_INACTIVA', async () => {
    const c = await clienta({ grupo: true })
    const promo = await automatico(c.grupoId!, 10)
    // $200 − $10 (promoción de su grupo) = $190; sin ficha no hay promoción: $200.
    const g = await guardado({ customerId: c.id, telefono: c.phone, total: '190.00' })
    await deleteCustomer(m.venueId, c.id)

    expect(await convertir(g.id)).toEqual({
      outcome: 'CAMBIO_DE_TOTAL',
      folio: g.folio,
      antes: '190.00',
      ahora: '200.00',
      quitar: [],
      motivo: 'FICHA_INACTIVA',
    })
    await sinEscribir(g)
    expect(await usosDe(promo.id)).toBe(0)

    const r = await convertir(g.id, { totalAceptado: '200.00' })
    expect(r).toMatchObject({ outcome: 'OK', folio: g.folio })
    expect(await cuentaDe(r.orderId!)).toMatchObject({ customerId: null, total: new Prisma.Decimal('200.00') })
    expect(await usosDe(promo.id)).toBe(0)
  })
})
