/**
 * hz:15ec4b14:D11 · La CAJERA manda $100 a la terminal, la caja se queda sin saber si pasó, le sale «Revisa la terminal», toca «Cobrar de
 * todas formas» y cobra en efectivo el mismo carrito (otra venta). Si la tarjeta sí había pasado: UN caso de dinero y UN aviso por GERENTE
 * o DUEÑO, sin importar cuál de los dos cobros llegó primero. Contra Postgres real, por los controladores de `/pay` y `/fast`.
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern "ventaCobradaDosVeces" --ci
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { payCash } from '@/controllers/mobile/order.mobile.controller'
import { recordFastPayment as fast } from '@/controllers/mobile/payment.mobile.controller'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import * as avisoDeCobroTardio from '@/services/tpv/avisoDeCobroTardio'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { abrirCasosPorDetectores } from '@/services/moneyCases/casosDelVigilante'
import { abrirCasosDeVentasCobradasDosVeces } from '@/services/moneyCases/ventaCobradaDosVeces'
import { crearFixture, exigirBaseDesechable, type Fixture } from '../payments/webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/resend.service', () => ({ sendNotificationEmail: jest.fn(async () => true) }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.setTimeout(120_000)

const TITULO = 'Una venta se cobró dos veces'
let f: Fixture
let gerente: string

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('dosveces')
  const staff = await prisma.staff.create({
    data: { email: `${f.fixture}-gerente@example.test`, firstName: 'Gerente', lastName: 'Prueba', active: true },
  })
  gerente = staff.id
  await prisma.staffVenue.create({ data: { staffId: gerente, venueId: f.venueId, role: 'MANAGER', active: true } })
})
afterEach(async () => {
  await prisma.notification.deleteMany({ where: { venueId: f.venueId } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
  await prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
})
afterAll(async () => {
  await f.destruir()
  await prisma.staff.deleteMany({ where: { id: gerente } })
  await prisma.$disconnect()
})

/** El POS manda el cobro; contesta el JSON o truena con lo que el controlador pasó a `next`. */
async function llamar(controlador: (q: Request, s: Response, n: NextFunction) => unknown, params: object, body: object) {
  let respuesta: any
  let error: unknown
  const res = {
    set: () => res,
    status: () => res,
    json: (cuerpo: unknown) => ((respuesta = cuerpo), res),
    locals: {},
  } as unknown as Response
  const req = {
    params: { venueId: f.venueId, ...params },
    body,
    headers: {},
    authContext: { userId: f.staffId, orgId: f.fixture, venueId: f.venueId, role: 'CASHIER' },
  } as unknown as Request
  await controlador(req, res, (e => (error = e)) as NextFunction)
  if (error) throw error
  return respuesta
}
const efectivo = async (orderId: string, over: object = {}) =>
  (await llamar(payCash, { orderId }, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID(), ...over })).payment
    .paymentId as string

/** La terminal registró lo que aprobó el banco. */
async function pasaLaTarjeta(orderId: string, requestId: string) {
  const attemptId = randomUUID()
  return recordOrderPayment(f.venueId, orderId, f.registroDeLaTerminal({ attemptId, requestId }), f.staffId)
}
const casos = () => prisma.moneyAnomaly.findMany({ where: { venueId: f.venueId }, take: 10 })
const avisos = () => prisma.notification.findMany({ where: { venueId: f.venueId, title: TITULO }, take: 10 })
const tiempo = (ms = 500) => new Promise(r => setTimeout(r, ms))

async function tarjetaMandada() {
  const cuenta = await f.nuevaVenta(100)
  const solicitud = await f.solicitud({ orderId: cuenta.id })
  return { cuenta, solicitud }
}

it('🔴 la tarjeta pasó y la caja, sin saberlo, cobra en efectivo: un caso y un aviso al gerente que dice cuál reembolsar', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  const otra = await f.nuevaVenta(100)

  const pagoId = await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId, isOfflineReplay: true })

  expect(await f.esperar(async () => (await avisos()).length > 0)).toBe(true)
  const [caso, ...mas] = await casos()
  expect(mas).toHaveLength(0)
  expect(caso).toMatchObject({
    category: 'CARD_APPROVED_LATE',
    stripeEventId: `cobro-tras-liberar:${solicitud.id}`,
    owner: 'Avoqado',
    resolvedAt: null,
    observedState: { otroPago: pagoId, otroMonto: '100.00', otroForma: 'Efectivo', tarjetaMonto: '100.00' },
  })
  expect(caso.amount?.toFixed(2)).toBe('100.00')
  const [aviso, ...otros] = await avisos()
  expect(otros).toHaveLength(0) // al gerente, no al cajero
  expect(aviso.recipientId).toBe(gerente)
  expect(aviso.message).toBe(
    `La tarjeta de $100.00 (folio ${cuenta.orderNumber}) sí pasó, y la misma venta se cobró otra vez: $100.00 en Efectivo ` +
      `(folio ${otra.orderNumber}). Si el cliente pagó las dos veces, reembolsa $100.00 de la segunda.`,
  )

  // El mismo cobro llega otra vez, y el vigilante pasa después: ni otro caso ni otro aviso.
  await abrirCasosDeVentasCobradasDosVeces({ otro: pagoId })
  expect(await abrirCasosPorDetectores(undefined)).toHaveProperty('ventasCobradasDosVeces')
  expect(await casos()).toHaveLength(1)
  expect(await avisos()).toHaveLength(1)
})

it('el efectivo llegó primero y la tarjeta después: lo encuentra el vigilante', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  const otra = await f.nuevaVenta(100)
  await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  expect(await casos()).toHaveLength(0) // nadie sabe todavía si la tarjeta pasó

  await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  // El vigilante y el reenvío de la caja lo ven en el mismo instante: avisa sólo quien lo abrió.
  const abiertos = await Promise.all([1, 2, 3, 4].map(() => abrirCasosDeVentasCobradasDosVeces()))

  expect(abiertos.reduce((a, b) => a + b)).toBe(1)
  expect(await casos()).toHaveLength(1)
  expect(await avisos()).toHaveLength(1)
})

it('la tarjeta se aprobó TARDE: al gerente le llega un solo aviso, el que dice cuál reembolsar; sin el otro cobro, el de siempre', async () => {
  const tarde = async (conEfectivo: boolean) => {
    const { cuenta, solicitud } = await tarjetaMandada()
    if (conEfectivo) await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId })
    const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
    await avisoDeCobroTardio.avisarAprobadoTardioDeLaSolicitud({
      requestId: solicitud.requestId,
      venueId: f.venueId,
      paymentId: pago.id,
      orderId: cuenta.id,
      desde: new Date(),
    })
    const titulos = (await prisma.notification.findMany({ where: { venueId: f.venueId }, take: 10 })).map(n => n.title)
    await prisma.notification.deleteMany({ where: { venueId: f.venueId } })
    return titulos
  }
  expect(await tarde(true)).toEqual([TITULO])
  await abrirCasosPorDetectores(undefined) // y el vigilante no lo repite
  expect(await avisos()).toHaveLength(0)
  expect(await tarde(false)).toEqual(['El banco aprobó tarde un cobro'])
})

it('la venta de puro importe (`/fast`) también lo dice, y su reenvío no lo repite', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  const cobro = {
    amount: 10000,
    tip: 0,
    status: 'COMPLETED',
    method: 'CASH',
    source: 'APP',
    splitType: 'FULLPAYMENT',
    staffId: f.staffId,
    paidProductsId: [],
    currency: 'MXN',
    isInternational: false,
    idempotencyKey: randomUUID(),
    tarjetaPorConfirmar: solicitud.requestId,
  }

  await llamar(fast, {}, cobro)
  expect(await f.esperar(async () => (await avisos()).length > 0)).toBe(true)
  await llamar(fast, {}, { ...cobro, isOfflineReplay: true })
  await tiempo()

  expect(await casos()).toHaveLength(1)
  expect(await avisos()).toHaveLength(1)
})

it('no abre nada: la tarjeta no pasó, es la misma cuenta, ya devolvieron una, o el dato no se entiende', async () => {
  // La tarjeta no pasó.
  const uno = await tarjetaMandada()
  await prisma.terminalPaymentRequest.update({ where: { id: uno.solicitud.id }, data: { status: 'FAILED' } })
  await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: uno.solicitud.requestId })

  // La otra parte de la MISMA cuenta.
  const dos = await tarjetaMandada()
  await prisma.order.update({ where: { id: dos.cuenta.id }, data: { subtotal: 200, total: 200 } })
  await pasaLaTarjeta(dos.cuenta.id, dos.solicitud.requestId)
  await efectivo(dos.cuenta.id, { tarjetaPorConfirmar: dos.solicitud.requestId })

  // Ya devolvieron la segunda antes de que pasara el vigilante.
  const tres = await tarjetaMandada()
  const otra = await f.nuevaVenta(100)
  const pagoId = await efectivo(otra.id, { tarjetaPorConfirmar: tres.solicitud.requestId })
  await tiempo()
  await pasaLaTarjeta(tres.cuenta.id, tres.solicitud.requestId)
  await prisma.payment.create({
    data: {
      venueId: f.venueId,
      orderId: otra.id,
      amount: -100,
      tipAmount: 0,
      netAmount: -100,
      feeAmount: 0,
      feePercentage: 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REFUND',
      processorData: { originalPaymentId: pagoId },
    },
  })

  // Lo que no se entiende se ignora y el cobro entra igual.
  for (const raro of [42, { id: 'x' }, '', "x'; DROP TABLE", 'a'.repeat(200)]) {
    const id = await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: raro })
    expect(JSON.stringify((await prisma.payment.findUniqueOrThrow({ where: { id } })).processorData)).not.toContain('tarjetaPorConfirmar')
  }

  await tiempo()
  await abrirCasosPorDetectores(undefined)
  expect((await casos()).filter(c => c.category === 'CARD_APPROVED_LATE')).toHaveLength(0)
  expect(await avisos()).toHaveLength(0)
})

const devuelve = (orderId: string, originalPaymentId: string, monto: number) =>
  prisma.payment.create({
    data: {
      venueId: f.venueId,
      orderId,
      amount: -monto,
      tipAmount: 0,
      netAmount: -monto,
      feeAmount: 0,
      feePercentage: 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: 'REFUND',
      processorData: { originalPaymentId },
    },
  })
const aprobadaTarde = (solicitud: { requestId: string }, paymentId: string, orderId: string) =>
  avisoDeCobroTardio.avisarAprobadoTardioDeLaSolicitud({
    requestId: solicitud.requestId,
    venueId: f.venueId,
    paymentId,
    orderId,
    desde: new Date(),
  })
const titulos = async () => (await prisma.notification.findMany({ where: { venueId: f.venueId }, take: 10 })).map(n => n.title)

it('🔴 nace con el cobro: junto a la copia del ticket, y un reintento con otra tarjeta no la cambia (Codex código r1 #6 y #7)', async () => {
  const { solicitud } = await tarjetaMandada()
  const otra = await f.nuevaVenta(200)
  const idempotencyKey = randomUUID()
  const renglon = { nombre: 'Café', cantidad: 1, unitarioCents: 10000, totalCents: 10000 }
  const lineasDelTicket = { lineas: [renglon], subtotalCents: 10000, descuentoCents: 0 }
  const id = await efectivo(otra.id, { idempotencyKey, lineasDelTicket, tarjetaPorConfirmar: solicitud.requestId })
  expect(await efectivo(otra.id, { idempotencyKey, tarjetaPorConfirmar: 'otra-solicitud-0001', isOfflineReplay: true })).toBe(id)
  const { processorData } = await prisma.payment.findUniqueOrThrow({ where: { id } })
  expect(processorData).toEqual({ lineasDelTicket, tarjetaPorConfirmar: solicitud.requestId })
})

it('🔴 si la caja ya abrió el caso, el aprobado tardío no manda además el aviso general (Codex código r1 #4 A)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId })
  expect(await f.esperar(async () => (await avisos()).length > 0)).toBe(true)
  await aprobadaTarde(solicitud, pago.id, cuenta.id)
  expect(await titulos()).toEqual([TITULO])
})

it('🔴 el caso general ya existía cuando llegó el efectivo de la caja sin red: se completa y se avisa (Codex código r1 #4 B)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  await prisma.moneyAnomaly.create({
    data: {
      category: 'CARD_APPROVED_LATE',
      stripeEventId: `cobro-tras-liberar:${solicitud.id}`,
      venueId: f.venueId,
      amount: 100,
      expectedState: { orderId: cuenta.id, motivo: 'general' },
      observedState: { solicitud: solicitud.id, registrado: true },
    },
  })
  const pagoId = await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId, isOfflineReplay: true })
  expect(await f.esperar(async () => (await avisos()).length > 0)).toBe(true)
  const todos = await casos()
  expect(todos).toHaveLength(1)
  expect(todos[0]).toMatchObject({ observedState: { registrado: true, otroPago: pagoId }, expectedState: { orderId: cuenta.id } })
  await abrirCasosDeVentasCobradasDosVeces()
  expect(await avisos()).toHaveLength(1)
})

it('🔴 el aprobado tardío, el caso general, la caja y el vigilante a la vez: un caso y un solo aviso', async () => {
  for (let vuelta = 0; vuelta < 5; vuelta++) {
    const { cuenta, solicitud } = await tarjetaMandada()
    const otro = await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId })
    await tiempo(100)
    const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
    const general = {
      category: 'CARD_APPROVED_LATE',
      key: `cobro-tras-liberar:${solicitud.id}`,
      venueId: f.venueId,
      amount: '100.00',
      expectedState: {},
      observedState: { solicitud: solicitud.id },
    }
    await Promise.all([
      aprobadaTarde(solicitud, pago.id, cuenta.id),
      prisma.$transaction(tx => abrirCasos(tx, [general])),
      abrirCasosDeVentasCobradasDosVeces({ otro }),
      abrirCasosPorDetectores(undefined),
    ])
    expect(await titulos()).toEqual([TITULO])
    expect(await casos()).toMatchObject([{ observedState: { otroPago: otro, tarjetaPago: pago.id } }])
    await prisma.notification.deleteMany({ where: { venueId: f.venueId } })
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } })
    await f.limpiar()
  }
})

it('🔴 si la campanita no se puede guardar, el caso tampoco: el vigilante lo completa y en total llega un solo aviso (Codex código r1 #5, r2 #3)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  const trampa = `trampa_${f.fixture.replace(/\W/g, '')}`
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "Notification" ADD CONSTRAINT "${trampa}" CHECK (NOT ("venueId" = '${f.venueId}' AND title = '${TITULO}')) NOT VALID`,
  )
  try {
    await aprobadaTarde(solicitud, pago.id, cuenta.id)
    expect(await casos()).toHaveLength(0)
    expect(await titulos()).toEqual([]) // el general diría «devuélvele $100» de una venta que ya se sabe cobrada dos veces
  } finally {
    await prisma.$executeRawUnsafe(`ALTER TABLE "Notification" DROP CONSTRAINT "${trampa}"`)
  }
  expect(await abrirCasosDeVentasCobradasDosVeces()).toBe(1)
  expect(await casos()).toHaveLength(1)
  expect(await titulos()).toEqual([TITULO])
})

it('🔴 sólo cuentan las devoluciones de esos dos cobros, y se dice lo que sobra de verdad (Codex código r1 #8, r2 #4)', async () => {
  // Devolvieron otro abono de la misma cuenta: el doble sigue ahí. Y de los dos cobros ya se devolvieron $30 y $20: sobran $50, no $70.
  const { cuenta, solicitud } = await tarjetaMandada()
  await prisma.order.update({ where: { id: cuenta.id }, data: { subtotal: 300, total: 300 } })
  const abono = await efectivo(cuenta.id)
  const otra = await f.nuevaVenta(100)
  const otro = await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  await devuelve(cuenta.id, abono, 100)
  await devuelve(cuenta.id, pago.id, 30)
  await devuelve(otra.id, otro, 20)

  expect(await abrirCasosDeVentasCobradasDosVeces()).toBe(1)
  expect((await casos())[0].amount?.toFixed(2)).toBe('50.00')
  expect((await avisos())[0].message).toContain('Ya se reembolsaron $50.00: si fue por el cobro repetido, faltan $50.00 por devolver.')
})

it('🔴 si entre los dos ya se devolvió lo cobrado de más, ni caso ni «reembolsa», tampoco en el aviso del aprobado tardío (Codex código r2 #3 y #4)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  const otra = await f.nuevaVenta(100)
  const otro = await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  await devuelve(cuenta.id, pago.id, 50)
  await devuelve(otra.id, otro, 50)

  await aprobadaTarde(solicitud, pago.id, cuenta.id)

  expect(await casos()).toHaveLength(0)
  const [aviso, ...mas] = await prisma.notification.findMany({ where: { venueId: f.venueId }, take: 10 })
  expect(mas).toHaveLength(0)
  expect(aviso.title).toBe('El banco aprobó tarde un cobro')
  expect(aviso.message).toContain(
    'Esa venta se había cobrado otra vez y ya se reembolsó: no tienes que devolver nada por el cobro repetido.',
  )
  expect(aviso.message).not.toContain('devuélvele')
})

it('🔴 el reembolso que entra mientras el vigilante va avisando de otras cuenta: se vuelve a mirar al guardar (Codex código r2 #4)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  const otra = await f.nuevaVenta(100)
  const otro = await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  const original = avisoDeCobroTardio.duenosYGerentes
  const entre = jest.spyOn(avisoDeCobroTardio, 'duenosYGerentes').mockImplementationOnce(async venueId => {
    await devuelve(otra.id, otro, 100)
    return original(venueId)
  })
  try {
    expect(await abrirCasosDeVentasCobradasDosVeces()).toBe(0)
  } finally {
    entre.mockRestore()
  }
  expect(await casos()).toHaveLength(0)
  expect(await titulos()).toEqual([])
})

it('🔴 con el aviso ya guardado, otra lectura que falla no manda además «devuélvele $100» (Codex código r3 #2)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  await efectivo((await f.nuevaVenta(100)).id, { tarjetaPorConfirmar: solicitud.requestId })
  await tiempo()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)
  await devuelve(cuenta.id, pago.id, 30)
  const original = avisoDeCobroTardio.entregarAviso
  let falla: jest.SpyInstance | undefined
  const alGuardar = jest.spyOn(avisoDeCobroTardio, 'entregarAviso').mockImplementationOnce(async (...args) => {
    falla = jest.spyOn(prisma, '$queryRaw').mockRejectedValueOnce(new Error('se cortó la base'))
    return original(...args)
  })
  try {
    await aprobadaTarde(solicitud, pago.id, cuenta.id)
  } finally {
    alGuardar.mockRestore()
    falla?.mockRestore()
  }
  expect(await titulos()).toEqual([TITULO])
  expect((await avisos())[0].message).toContain('faltan $70.00 por devolver.')
})

it('🔴 la otra cuenta se cerró en $0 (cortesía): nadie cobró dos veces ni se reembolsó nada (Codex código r3 #4)', async () => {
  const { cuenta, solicitud } = await tarjetaMandada()
  const otra = await f.nuevaVenta(100)
  await prisma.order.update({ where: { id: otra.id }, data: { discountAmount: 100, total: 0 } })
  const enCero = await efectivo(otra.id, { tarjetaPorConfirmar: solicitud.requestId })
  await prisma.payment.update({ where: { id: enCero }, data: { amount: 0 } })
  await tiempo()
  const pago = await pasaLaTarjeta(cuenta.id, solicitud.requestId)

  await aprobadaTarde(solicitud, pago.id, cuenta.id)

  expect(await casos()).toHaveLength(0)
  const [aviso, ...mas] = await prisma.notification.findMany({ where: { venueId: f.venueId }, take: 10 })
  expect(mas).toHaveLength(0)
  expect(aviso.message).not.toContain('ya se reembolsó')
  expect(aviso.message).toContain('Si el cliente pagó otra vez, devuélvele $100.00.')
})
