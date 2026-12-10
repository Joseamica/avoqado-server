/**
 * hz:ddfcd1d0:D5 (B): la BASE no guarda una venta nueva en una sucursal con las ventas apagadas (disparador
 * `ordenSoloEnSucursalQueVende`), contra Postgres de verdad. El candado del código (`assertVenueSalesEnabled`) se apaga aquí a
 * propósito: cada «no» de esta suite lo da el disparador, no el código. Pasan sin pelear:
 *  - la tienda normal, igual que antes;
 *  - lo que otro sistema ya vendió (delivery, POS externo);
 *  - el dinero que el banco YA aprobó en una terminal autenticada (el aprobado manda), con aviso en la bitácora;
 *  - la devolución.
 * Y el «no» llega igual que el del código: 403 VENUE_SALES_DISABLED por HTTP y REJECTED (cuarentena) en la cola sin red.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import express from 'express'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import { recordFastPayment, recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { processAngelPayWebhook } from '@/services/tpv/angelpay-webhook.service'
import { createRefund } from '@/services/mobile/refund.mobile.service'
import { payCashOrder, venderLoQueCobroLaMaquina } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { declararSinVentaNuevaEnTx } from '@/services/shared/dineroYaRecibido'
import * as dineroYaRecibido from '@/services/shared/dineroYaRecibido'
import { settleOrder } from '@/services/dashboard/order.dashboard.service'
import { createManualPayment } from '@/services/dashboard/manualPayment.service'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { globalErrorHandler } from '@/app'
import { api, startApiServer } from '../../__helpers__/apiServer'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
// El aviso se escribe con `logAction`, que la configuración de integración deja en `jest.fn()`: aquí va el de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
// La mesa del caso de la cola es de PRO: el plan no es lo que se prueba aquí.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  hasFeatureAccess: jest.fn().mockResolvedValue({ hasAccess: true, isTrialing: false, trialEndsAt: null }),
}))
// El candado del código, apagado: los rechazos de esta suite son del disparador.
jest.mock('@/services/venueSalesGuard', () => ({
  ...jest.requireActual('@/services/venueSalesGuard'),
  assertVenueSalesEnabled: jest.fn().mockResolvedValue(undefined),
}))

const candadoDelCodigo: (venueId: string) => Promise<void> = jest.requireActual('@/services/venueSalesGuard').assertVenueSalesEnabled
/** Para los casos donde el «no» lo debe dar el candado del código (cobro de una cuenta que ya existe: no inserta `Order`). */
const conCandadoDelCodigo = () =>
  (jest.requireMock('@/services/venueSalesGuard').assertVenueSalesEnabled as jest.Mock).mockImplementationOnce(candadoDelCodigo)

let f: Fixture

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('vab')
})
afterEach(async () => {
  await prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: true } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
})
afterAll(async () => {
  await prisma.table.deleteMany({ where: { venueId: f.venueId } })
  await f.destruir()
})

const ventasApagadas = () => prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
const ventasApagadasNo = () => prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: true } })
const ordenes = () => prisma.order.count({ where: { venueId: f.venueId } })
const avisos = () =>
  prisma.activityLog.findMany({ where: { venueId: f.venueId, action: 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE' }, take: 10 })
const esperarAviso = () => f.esperar(async () => (await avisos()).length > 0)
const datosDeVenta = (over: Partial<Prisma.OrderUncheckedCreateInput> = {}): Prisma.OrderUncheckedCreateInput => ({
  venueId: f.venueId,
  orderNumber: `vab-${randomUUID().slice(0, 8)}`,
  type: 'TAKEOUT',
  source: 'TPV',
  status: 'PENDING',
  paymentStatus: 'PENDING',
  subtotal: new Prisma.Decimal(100),
  taxAmount: new Prisma.Decimal(0),
  total: new Prisma.Decimal(100),
  createdById: f.staffId,
  ...over,
})
/** El rechazo es el 403 de siempre (un AppError con su código), no un error crudo de Prisma. */
const negada = async (intento: Promise<unknown>) => {
  const error = await intento.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(AppError)
  expect(error).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
}
/** Una promesa que nunca rechaza sin dueño: guarda si terminó y con qué. */
const vigilar = (p: Promise<unknown>) => {
  const estado = { termino: false, error: null as unknown }
  const hecho = p.then(
    () => {
      estado.termino = true
    },
    (e: unknown) => {
      estado.termino = true
      estado.error = e
    },
  )
  return { estado, hecho }
}
const pausa = (ms: number) => new Promise(r => setTimeout(r, ms))
const senal = () => {
  let dar!: () => void
  const llega = new Promise<void>(r => (dar = r))
  return { dar, llega }
}
const efectivo = (attemptId = randomUUID()) => ({
  ...f.registroDeLaTerminal({ attemptId }),
  method: 'CASH',
  authorizationNumber: undefined,
  merchantAccountId: undefined,
})

describe('la tienda normal (ventas prendidas) no cambia', () => {
  it('una venta nueva y un cobro rápido en efectivo se guardan como siempre', async () => {
    await f.nuevaVenta(100)
    const cobro = await recordFastPayment(f.venueId, efectivo(), f.staffId)

    expect(cobro).toMatchObject({ status: 'COMPLETED', method: 'CASH' })
    expect(await ordenes()).toBe(2)
    expect(await avisos()).toHaveLength(0)
  })
})

describe('sucursal con las ventas apagadas: la base niega la venta nueva', () => {
  it('fuera de una transacción: 403 VENUE_SALES_DISABLED y no se guarda nada', async () => {
    await ventasApagadas()
    await negada(f.nuevaVenta(100))
    expect(await ordenes()).toBe(0)
  })

  it('dentro de una transacción: 403, y la transacción entera se revierte', async () => {
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        await tx.order.create({ data: datosDeVenta() })
      }),
    )
    expect(await ordenes()).toBe(0)
  })

  it('el cobro rápido en efectivo (lo declara el sistema, no un banco): 403 y nada guardado', async () => {
    await ventasApagadas()
    await negada(recordFastPayment(f.venueId, efectivo(), f.staffId))
    expect(await ordenes()).toBe(0)
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  it('una tarjeta «aprobada» que NO viene de una terminal autenticada: 403 (nadie puede declarar dinero de banco por su cuenta)', async () => {
    await ventasApagadas()
    const registro = f.registroDeLaTerminal({ attemptId: randomUUID(), serialAutenticado: null })
    await negada(recordFastPayment(f.venueId, registro, f.staffId))
    expect(await ordenes()).toBe(0)
  })

  it('PAX 2.10.0: un «aprobado» sólo del chip (OFFLINE_APPROVED) en una terminal autenticada no es dinero: 403 (Codex r4 #1)', async () => {
    await ventasApagadas()
    const delChip = { auth: 'OFFLINE_APPROVED', ref: 'OFFLINE-1733300000000' }
    await negada(recordFastPayment(f.venueId, f.registroDeLaTerminal({ attemptId: randomUUID(), ...delChip }), f.staffId))
    expect(await ordenes()).toBe(0)

    await ventasApagadasNo()
    const venta = await f.nuevaVenta(100)
    await ventasApagadas()
    conCandadoDelCodigo()
    await negada(recordOrderPayment(f.venueId, venta.id, f.registroDeLaTerminal({ attemptId: randomUUID(), ...delChip }), f.staffId))
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
    expect(await avisos()).toHaveLength(0)
  })

  it('la declaración vale para UNA orden: la segunda en la misma transacción se niega y se revierte todo (Codex r4 #7)', async () => {
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        const id = cuid()
        await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'devolucion')
        await tx.order.create({ data: datosDeVenta({ id }) })
        await tx.order.create({ data: datosDeVenta() })
      }),
    )
    expect(await ordenes()).toBe(0)
  })

  it('la declaración vale sólo para SU orden: otra orden de la sucursal que llega antes no la gasta, se niega (Codex r5 #4)', async () => {
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        const id = cuid()
        await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'devolucion')
        await tx.order.create({ data: datosDeVenta() })
        await tx.order.create({ data: datosDeVenta({ id }) })
      }),
    )
    expect(await ordenes()).toBe(0)
  })

  it('la declaración vale sólo para SU sucursal: declarar otra no deja pasar una venta aquí (Codex r4 #7)', async () => {
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        const id = cuid()
        await declararSinVentaNuevaEnTx(tx, 'otra-sucursal', id, 'dinero-capturado')
        await tx.order.create({ data: datosDeVenta({ id }) })
      }),
    )
    expect(await ordenes()).toBe(0)
  })

  it('la declaración vale sólo para SU transacción: la siguiente venta vuelve a negarse', async () => {
    await ventasApagadas()
    await prisma.$transaction(async tx => {
      const id = cuid()
      await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'devolucion')
      await tx.order.create({ data: datosDeVenta({ id }) })
    })
    expect(await ordenes()).toBe(1)
    for (let i = 0; i < 3; i++) await negada(f.nuevaVenta(100))
    expect(await ordenes()).toBe(1)
  })

  it.each(['DELIVERY_PLATFORM', 'POS_SOFTRESTAURANT'] as const)('lo que otro sistema ya vendió (%s) se copia igual', async origen => {
    await ventasApagadas()
    await prisma.order.create({ data: datosDeVenta({ originSystem: origen }) })
    expect(await ordenes()).toBe(1)
  })
})

describe('el aprobado manda: dinero que el banco ya cobró se registra y se avisa', () => {
  it('pago rápido con tarjeta aprobada en la terminal: se registra y queda el aviso en la bitácora', async () => {
    await ventasApagadas()
    const cobro = await recordFastPayment(f.venueId, f.registroDeLaTerminal({ attemptId: randomUUID() }), f.staffId)

    expect(cobro).toMatchObject({ status: 'COMPLETED', method: 'CREDIT_CARD' })
    expect(await ordenes()).toBe(1)
    expect(await esperarAviso()).toBe(true)
    expect((await avisos())[0].data).toMatchObject({ via: 'pago-rapido', paymentId: cobro.id })
  })

  it('tarjeta aprobada sobre una cuenta que ya existía: se registra y se avisa', async () => {
    const venta = await f.nuevaVenta(100)
    await ventasApagadas()
    const cobro = await recordOrderPayment(f.venueId, venta.id, f.registroDeLaTerminal({ attemptId: randomUUID() }), f.staffId)

    expect(cobro).toMatchObject({ status: 'COMPLETED', method: 'CREDIT_CARD', orderId: venta.id })
    expect(await esperarAviso()).toBe(true)
    // Codex r4 #4: el aviso sale con el cobro ya registrado (lleva su id), nunca antes de las validaciones.
    expect((await avisos())[0].data).toMatchObject({ via: 'cobro-de-cuenta', orderId: venta.id, paymentId: cobro.id })
  })

  // hz:cf0cb7d8:D4 (Codex r5 #3 y r6 #1 de la bandeja): el aviso es de lo que vio la transacción del cobro. El doble prende las ventas
  // JUSTO antes de que el aviso decida (entre el guardado y el aviso): con lo que vio la transacción («apagadas») el aviso sale igual;
  // antes el aviso volvía a leer la sucursal, la veía prendida y no salía (ni su caso).
  it('🔴 tarjeta sobre una cuenta: si el dueño prende las ventas entre el guardado y el aviso, el aviso sale igual', async () => {
    const venta = await f.nuevaVenta(100)
    await ventasApagadas()
    const real = dineroYaRecibido.avisarDineroEnSucursalSinVentas
    const espia = jest.spyOn(dineroYaRecibido, 'avisarDineroEnSucursalSinVentas').mockImplementation(async (venueId, detalle, visto) => {
      await ventasApagadasNo()
      return real(venueId, detalle, visto)
    })
    try {
      const cobro = await recordOrderPayment(f.venueId, venta.id, f.registroDeLaTerminal({ attemptId: randomUUID() }), f.staffId)

      expect(cobro).toMatchObject({ status: 'COMPLETED', orderId: venta.id })
      expect(espia).toHaveBeenCalledWith(f.venueId, expect.objectContaining({ via: 'cobro-de-cuenta', paymentId: cobro.id }), true)
      expect(await esperarAviso()).toBe(true)
    } finally {
      espia.mockRestore()
    }
  })

  it('en una tienda normal no hay aviso', async () => {
    await recordFastPayment(f.venueId, f.registroDeLaTerminal({ attemptId: randomUUID() }), f.staffId)
    await new Promise(r => setTimeout(r, 300))
    expect(await avisos()).toHaveLength(0)
  })
})

// Codex r5 #1: el aviso FIRMADO de AngelPay que dice APROBADO es la palabra del banco, aunque no traiga `transactionId` (sin él no
// hay autorización ni referencia en el registro). Antes recibía el 403 y el conciliador lo reintentaba para siempre: cargo sin registro.
describe('el aviso firmado de AngelPay sin transactionId también es dinero ya cobrado (Codex r5 #1)', () => {
  const avisoSinTransactionId = async (orderId: string | null) => {
    const solicitud = await f.solicitud({ orderId })
    const attemptId = randomUUID()
    await prisma.terminalPaymentAttemptLink.create({
      data: { attemptId, requestId: solicitud.requestId, venueId: f.venueId, terminalId: f.llaveTerminal },
    })
    return processAngelPayWebhook({
      payload: f.eventoAngelPay(attemptId, { transactionId: undefined }),
      eventId: f.nuevoEventId(),
      merchantAccount: { id: f.merchantId, externalMerchantId: f.merchantExternalId },
      retryDelaysMs: [0],
    })
  }
  const cobros = () => prisma.payment.findMany({ where: { venueId: f.venueId, status: 'COMPLETED' }, select: { id: true } })

  it('venta rápida: se registra, nace su venta y queda el aviso', async () => {
    await ventasApagadas()
    expect(await avisoSinTransactionId(null)).toMatchObject({ action: 'CONFIRMED' })
    expect(await cobros()).toHaveLength(1)
    expect(await ordenes()).toBe(1)
    expect(await esperarAviso()).toBe(true)
  })

  it('cuenta que ya existía, con el candado del código prendido: se registra y queda el aviso', async () => {
    const venta = await f.nuevaVenta(100)
    await ventasApagadas()
    const candado = jest.requireMock('@/services/venueSalesGuard').assertVenueSalesEnabled as jest.Mock
    candado.mockImplementation(candadoDelCodigo)
    try {
      expect(await avisoSinTransactionId(venta.id)).toMatchObject({ action: 'CONFIRMED' })
    } finally {
      candado.mockResolvedValue(undefined)
    }
    expect(await cobros()).toHaveLength(1)
    expect(await esperarAviso()).toBe(true)
  })
})

// Codex r4 #5: apagar las ventas y una venta en el mismo instante. Antes la base leía la sucursal sin candado y una venta que leyó
// «prendidas» podía confirmarse después del apagado.
describe('apagar las ventas y una venta al mismo tiempo', () => {
  it('apagar espera a la venta que ya se está guardando; la siguiente se niega', async () => {
    const soltar = senal()
    const insertada = senal()
    const venta = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.order.create({ data: datosDeVenta() })
          insertada.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await insertada.llega
    const apagado = vigilar(ventasApagadas())
    await pausa(600)
    expect(apagado.estado.termino).toBe(false)

    soltar.dar()
    await venta.hecho
    await apagado.hecho
    expect(venta.estado.error).toBeNull()
    expect(apagado.estado.error).toBeNull()
    expect(await ordenes()).toBe(1)
    await negada(f.nuevaVenta(100))
  })

  it('la venta que llega mientras se apagan espera y, ya apagadas, se niega', async () => {
    const soltar = senal()
    const apagando = senal()
    const apagado = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
          apagando.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await apagando.llega
    const venta = vigilar(f.nuevaVenta(100))
    await pausa(600)
    expect(venta.estado.termino).toBe(false)

    soltar.dar()
    await apagado.hecho
    await venta.hecho
    expect(apagado.estado.error).toBeNull()
    expect(venta.estado.error).toBeInstanceOf(AppError)
    expect(venta.estado.error).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    expect(await ordenes()).toBe(0)
  })

  it('una transacción SERIALIZABLE con la foto de antes del apagado no guarda la venta: su reintento la niega', async () => {
    let intentos = 0
    await negada(
      withSerializableRetry(async tx => {
        intentos += 1
        if (intentos === 1) {
          await tx.$queryRaw`SELECT 1`
          await ventasApagadas()
        }
        await tx.order.create({ data: datosDeVenta() })
      }),
    )
    expect(intentos).toBe(2)
    expect(await ordenes()).toBe(0)
  })

  it('guardar la sucursal sin apagar las ventas no espera a las ventas en curso', async () => {
    const soltar = senal()
    const insertada = senal()
    const venta = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.order.create({ data: datosDeVenta() })
          insertada.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await insertada.llega
    const edicion = vigilar(prisma.venue.update({ where: { id: f.venueId }, data: { salesEnabled: true } }))
    await pausa(600)
    expect(edicion.estado.termino).toBe(true)
    soltar.dar()
    await venta.hecho
    expect(venta.estado.error).toBeNull()
  })

  // Codex r5 #2: en REPEATABLE READ/SERIALIZABLE la venta leía «Venue» FOR SHARE y esperaba a quien bloqueaba esa fila sin apagar
  // nada (archivar extras, guardar ajustes). Ahora lee la copia del interruptor en su propia fila: sólo la espera el apagado.
  it('una venta SERIALIZABLE no espera a quien bloquea la sucursal sin apagar las ventas (archivar extras)', async () => {
    const soltar = senal()
    const bloqueada = senal()
    const archivo = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT 1 FROM "Venue" WHERE id = ${f.venueId} FOR NO KEY UPDATE`
          bloqueada.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await bloqueada.llega
    const venta = vigilar(withSerializableRetry(tx => tx.order.create({ data: datosDeVenta() })))
    await pausa(600)
    const termino = venta.estado.termino
    soltar.dar()
    await archivo.hecho
    await venta.hecho
    expect(termino).toBe(true)
    expect(venta.estado.error).toBeNull()
    expect(await ordenes()).toBe(1)
  })

  it('apagar espera a la venta SERIALIZABLE que ya se está guardando; la siguiente se niega', async () => {
    const soltar = senal()
    const insertada = senal()
    const venta = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.order.create({ data: datosDeVenta() })
          insertada.dar()
          await soltar.llega
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 20_000 },
      ),
    )
    await insertada.llega
    const apagado = vigilar(ventasApagadas())
    await pausa(600)
    expect(apagado.estado.termino).toBe(false)

    soltar.dar()
    await venta.hecho
    await apagado.hecho
    expect(venta.estado.error).toBeNull()
    expect(apagado.estado.error).toBeNull()
    expect(await ordenes()).toBe(1)
    await negada(withSerializableRetry(tx => tx.order.create({ data: datosDeVenta() })))
  })

  it('la copia del interruptor nace con la sucursal y sigue cada cambio real', async () => {
    const copia = () => prisma.venueSalesSwitch.findUnique({ where: { venueId: f.venueId } })
    expect(await copia()).toMatchObject({ salesEnabled: true })
    await ventasApagadas()
    expect(await copia()).toMatchObject({ salesEnabled: false })
    await ventasApagadasNo()
    expect(await copia()).toMatchObject({ salesEnabled: true })
  })
})

// Codex r5 #5: el pedido de Rappi con repartidor propio entra «por cobrar» (lo vendió otro sistema). Su efectivo ya está en la mano.
describe('el efectivo de un pedido que vendió otro sistema se registra en el POS con las ventas apagadas', () => {
  it('pedido de delivery: con el candado del código prendido, se registra y queda el aviso', async () => {
    const pedido = await prisma.order.create({
      data: datosDeVenta({ originSystem: 'DELIVERY_PLATFORM', remainingBalance: new Prisma.Decimal(100) }),
    })
    await ventasApagadas()
    conCandadoDelCodigo()
    await payCashOrder(f.venueId, pedido.id, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID() })
    expect(await prisma.payment.count({ where: { venueId: f.venueId, orderId: pedido.id } })).toBe(1)
    expect(await esperarAviso()).toBe(true)
  })

  it('una cuenta de Avoqado sigue sin cobrarse en el POS (Codex r3 #1)', async () => {
    const cuenta = await f.nuevaVenta(100)
    await ventasApagadas()
    conCandadoDelCodigo()
    await negada(payCashOrder(f.venueId, cuenta.id, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID() }))
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  // Codex r7 #5: la revisión de afuera puede ser de antes del apagado (aquí, el candado del código apagado la deja pasar). El cobro
  // vuelve a leer dentro de su transacción, bajo el candado de las ventas.
  it('la revisión de afuera leyó «vende»: el cobro vuelve a leer bajo el candado y se niega (Codex r7 #5)', async () => {
    const cuenta = await f.nuevaVenta(100)
    await ventasApagadas()
    await negada(payCashOrder(f.venueId, cuenta.id, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID() }))
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  it('el efectivo de una cuenta que llega mientras se apagan las ventas espera y, ya apagadas, se niega (Codex r7 #5)', async () => {
    const cuenta = await f.nuevaVenta(100)
    const soltar = senal()
    const apagando = senal()
    const apagado = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.venue.update({ where: { id: f.venueId }, data: { salesEnabled: false } })
          apagando.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await apagando.llega
    const cobro = vigilar(payCashOrder(f.venueId, cuenta.id, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID() }))
    await pausa(600)
    expect(cobro.estado.termino).toBe(false)

    soltar.dar()
    await apagado.hecho
    await cobro.hecho
    expect(apagado.estado.error).toBeNull()
    expect(cobro.estado.error).toMatchObject({ statusCode: 403, code: 'VENUE_SALES_DISABLED' })
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  // Codex r7 #2: el panel tampoco cobra una cuenta de una sucursal sin ventas (como el efectivo del POS).
  it('«Liquidar Orden» del panel: 403 y ningún pago (Codex r7 #2)', async () => {
    // Una cuenta fiada con saldo: sin saldo, «Liquidar» sale antes con «no hay saldo» y no prueba nada.
    const cuenta = await prisma.order.create({ data: datosDeVenta({ remainingBalance: new Prisma.Decimal(100) }) })
    await ventasApagadas()
    await negada(settleOrder(f.venueId, cuenta.id, undefined, f.staffId))
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  it('pago manual sobre una cuenta: 403 y ningún pago (Codex r7 #2)', async () => {
    const cuenta = await f.nuevaVenta(100)
    await ventasApagadas()
    await negada(
      createManualPayment(f.venueId, f.staffId, {
        orderId: cuenta.id,
        amount: '100.00',
        tipAmount: '0',
        method: 'CASH',
        source: 'OTHER',
      } as any),
    )
    expect(await prisma.payment.count({ where: { venueId: f.venueId } })).toBe(0)
  })

  it('con las ventas prendidas, el efectivo de una cuenta se registra como siempre', async () => {
    const cuenta = await f.nuevaVenta(100)
    await payCashOrder(f.venueId, cuenta.id, { amount: 10000, tip: 0, staffId: f.staffId, idempotencyKey: randomUUID() })
    expect(await prisma.payment.count({ where: { venueId: f.venueId, orderId: cuenta.id } })).toBe(1)
  })
})

// Codex r6 #1: la máquina de efectivo del POS de WINDOWS ya recibió los billetes cuando sube su cierre (sin red cobra con el importe local).
describe('la máquina de efectivo ya recibió los billetes: se registra con las ventas apagadas', () => {
  it('con el candado del código prendido: nace su venta pagada y queda el aviso', async () => {
    await ventasApagadas()
    const guardia = jest.requireMock('@/services/venueSalesGuard').assertVenueSalesEnabled as jest.Mock
    guardia.mockImplementation(candadoDelCodigo)
    try {
      const cobro = await venderLoQueCobroLaMaquina(f.venueId, {
        venta: {
          items: [{ name: 'Venta', quantity: 1, unitPrice: 10000 }],
          orderType: 'TAKEOUT',
          source: 'AVOQADO_ANDROID',
          staffId: f.staffId,
        } as never,
        referenceCC: `AQ${randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`,
        saleCents: 10000,
        tipCents: 0,
        procesadoPor: f.staffId,
        horaDelCierre: null,
        turno: { shiftIdDeLaVenta: null, porConciliar: true },
        cerrarEnTx: async (_tx, c) => c,
      })
      expect(await prisma.order.findUnique({ where: { id: cobro.orderId }, select: { paymentStatus: true } })).toMatchObject({
        paymentStatus: 'PAID',
      })
      expect(await prisma.payment.count({ where: { venueId: f.venueId, orderId: cobro.orderId } })).toBe(1)
      expect(await esperarAviso()).toBe(true)
    } finally {
      guardia.mockResolvedValue(undefined)
    }
  })
})

describe('la devolución siempre pasa', () => {
  it('devolución sin venta en efectivo en una sucursal con las ventas apagadas', async () => {
    await ventasApagadas()
    await createRefund({ venueId: f.venueId, amount: 5000, reason: 'prueba', method: 'CASH', staffId: f.staffId })
    expect(await ordenes()).toBe(1)
    expect(await prisma.payment.count({ where: { venueId: f.venueId, type: 'REFUND' } })).toBe(1)
  })
})

describe('el «no» de la base llega como el del código', () => {
  const app = express()
  beforeAll(() => {
    app.get('/codigo', async (_req, res, next) => {
      try {
        await candadoDelCodigo(f.venueId)
        res.json({ ok: true })
      } catch (e) {
        next(e)
      }
    })
    app.get('/base', async (_req, res, next) => {
      try {
        await prisma.order.create({ data: datosDeVenta() })
        res.json({ ok: true })
      } catch (e) {
        next(e)
      }
    })
    app.use(globalErrorHandler)
  })
  startApiServer(() => app)

  it('HTTP: el mismo 403 con el mismo código y la misma forma de cuerpo', async () => {
    await ventasApagadas()
    const delCodigo = await api().get('/codigo')
    const deLaBase = await api().get('/base')

    expect(delCodigo.status).toBe(403)
    expect(deLaBase.status).toBe(403)
    expect(deLaBase.body.code).toBe('VENUE_SALES_DISABLED')
    expect(deLaBase.body.code).toBe(delCodigo.body.code)
    expect(Object.keys(deLaBase.body).sort()).toEqual(Object.keys(delCodigo.body).sort())
    expect(deLaBase.body.message).toMatch(/no está habilitada para registrar ventas/)
  })

  it('cola sin red: abrir mesa en una sucursal con las ventas apagadas queda REJECTED (cuarentena), nunca RETRY', async () => {
    await ventasApagadas()
    const mesa = await prisma.table.create({
      data: { venueId: f.venueId, number: `M-${randomUUID().slice(0, 6)}`, capacity: 4, qrCode: randomUUID() },
    })
    const acks = await processIntents({
      venueId: f.venueId,
      staffId: f.staffId,
      deviceId: `aparato-${randomUUID().slice(0, 8)}`,
      authorizeIntent: () => true,
      intents: [
        { id: randomUUID(), seq: 1, type: 'OPEN_TABLE', payload: { tableId: mesa.id, covers: 2, localOrderId: `local-${randomUUID()}` } },
      ],
    })

    expect(acks).toHaveLength(1)
    expect(acks[0]).toMatchObject({ status: 'REJECTED', errorCode: 'VENUE_SALES_DISABLED' })
    expect(await ordenes()).toBe(0)
  })
})

// hz:ddfcd1d0:D5 (B del cobro, 8-dic): la base también niega un COBRO nuevo (`Payment`), venga del camino que venga, igual que la orden.
// Cada «no» de aquí lo da el disparador `cobroSoloEnSucursalQueVende`: se escribe el cobro directo, sin ningún candado del código.
describe('B del cobro: la base niega un cobro nuevo en una sucursal con las ventas apagadas', () => {
  /** Una cuenta que ya existía (nació con las ventas prendidas). */
  const cuentaQueYaExistia = (over: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({ data: datosDeVenta(over), select: { id: true } })
  const datosDeCobro = (orderId: string, over: Partial<Prisma.PaymentUncheckedCreateInput> = {}): Prisma.PaymentUncheckedCreateInput => ({
    venueId: f.venueId,
    orderId,
    amount: new Prisma.Decimal(100),
    tipAmount: new Prisma.Decimal(0),
    method: 'CASH',
    source: 'POS',
    status: 'COMPLETED',
    feePercentage: new Prisma.Decimal(0),
    feeAmount: new Prisma.Decimal(0),
    netAmount: new Prisma.Decimal(100),
    ...over,
  })
  const cobros = () => prisma.payment.count({ where: { venueId: f.venueId } })

  it('un cobro directo sobre una cuenta de Avoqado: 403 VENUE_SALES_DISABLED y ningún pago', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(prisma.payment.create({ data: datosDeCobro(id) }))
    expect(await cobros()).toBe(0)
  })

  it('dentro de una transacción: 403 y se revierte todo lo de la transacción', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        await tx.order.update({ where: { id }, data: { paymentStatus: 'PAID' } })
        await tx.payment.create({ data: datosDeCobro(id) })
      }),
    )
    expect(await cobros()).toBe(0)
    expect(await prisma.order.findUnique({ where: { id }, select: { paymentStatus: true } })).toMatchObject({ paymentStatus: 'PENDING' })
  })

  it('SERIALIZABLE (pago manual, folios): también se niega', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(withSerializableRetry(tx => tx.payment.create({ data: datosDeCobro(id) })))
    expect(await cobros()).toBe(0)
  })

  it('la devolución pasa (tipo REFUND y monto negativo)', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await prisma.payment.create({
      data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(-100), netAmount: new Prisma.Decimal(-100) }),
    })
    expect(await cobros()).toBe(1)
  })

  it('la devolución sólo de propina (monto 0, tipo REFUND) también pasa', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await prisma.payment.create({
      data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(0), tipAmount: new Prisma.Decimal(-10) }),
    })
    expect(await cobros()).toBe(1)
  })

  it('sólo es devolución lo que no mete dinero: un REFUND positivo o un cobro normal con monto negativo y propina se niegan (Codex b-plan #7)', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(prisma.payment.create({ data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(50) }) }))
    await negada(
      prisma.payment.create({
        data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(-10), tipAmount: new Prisma.Decimal(30) }),
      }),
    )
    await negada(prisma.payment.create({ data: datosDeCobro(id, { amount: new Prisma.Decimal(-10), tipAmount: new Prisma.Decimal(30) }) }))
    expect(await cobros()).toBe(0)
  })

  it('lo que cobró otro sistema (POS externo) se copia igual', async () => {
    const { id } = await cuentaQueYaExistia({ originSystem: 'POS_SOFTRESTAURANT' })
    await ventasApagadas()
    await prisma.payment.create({ data: datosDeCobro(id, { originSystem: 'POS_SOFTRESTAURANT' }) })
    expect(await cobros()).toBe(1)
  })

  it('el efectivo de un pedido que vendió otro sistema (delivery) se registra aunque el cobro sea de Avoqado', async () => {
    const { id } = await cuentaQueYaExistia({ originSystem: 'DELIVERY_PLATFORM' })
    await ventasApagadas()
    await prisma.payment.create({ data: datosDeCobro(id) })
    expect(await cobros()).toBe(1)
  })

  it('la cuenta declarada (dinero que el banco ya cobró) recibe su cobro', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await prisma.$transaction(async tx => {
      await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'dinero-capturado')
      await tx.payment.create({ data: datosDeCobro(id, { method: 'CREDIT_CARD' }) })
    })
    expect(await cobros()).toBe(1)
  })

  it('la declaración de OTRA cuenta no deja pasar un cobro de ésta', async () => {
    const otra = await cuentaQueYaExistia()
    const esta = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        await declararSinVentaNuevaEnTx(tx, f.venueId, otra.id, 'dinero-capturado')
        await tx.payment.create({ data: datosDeCobro(esta.id) })
      }),
    )
    expect(await cobros()).toBe(0)
  })

  it('la declaración de una devolución no deja pasar un cobro de la misma cuenta (Codex r9 #2)', async () => {
    const { id } = await cuentaQueYaExistia()
    await ventasApagadas()
    await negada(
      prisma.$transaction(async tx => {
        await declararSinVentaNuevaEnTx(tx, f.venueId, id, 'devolucion')
        await tx.payment.create({
          data: datosDeCobro(id, { type: 'REFUND', amount: new Prisma.Decimal(-100), netAmount: new Prisma.Decimal(-100) }),
        })
        await tx.payment.create({ data: datosDeCobro(id) })
      }),
    )
    expect(await cobros()).toBe(0)
  })

  it('con las ventas prendidas, un cobro directo se guarda como siempre', async () => {
    const { id } = await cuentaQueYaExistia()
    await prisma.payment.create({ data: datosDeCobro(id) })
    expect(await cobros()).toBe(1)
  })

  it('apagar espera al cobro que ya se está guardando; el siguiente se niega', async () => {
    const { id } = await cuentaQueYaExistia()
    const soltar = senal()
    const insertado = senal()
    const cobro = vigilar(
      prisma.$transaction(
        async tx => {
          await tx.payment.create({ data: datosDeCobro(id) })
          insertado.dar()
          await soltar.llega
        },
        { timeout: 20_000 },
      ),
    )
    await insertado.llega
    const apagado = vigilar(ventasApagadas())
    await pausa(600)
    expect(apagado.estado.termino).toBe(false)

    soltar.dar()
    await cobro.hecho
    await apagado.hecho
    expect(cobro.estado.error).toBeNull()
    expect(apagado.estado.error).toBeNull()
    expect(await cobros()).toBe(1)
    await negada(prisma.payment.create({ data: datosDeCobro(id) }))
  })
})
