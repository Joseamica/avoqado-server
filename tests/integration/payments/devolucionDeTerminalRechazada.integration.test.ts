/**
 * hz:ac5a6c53:D1 · Ningún rechazo DEFINITIVO del registro de un reembolso de la TERMINAL deja el dinero sin caso, contra Postgres REAL
 * y a través del controlador (que llama la capa del caso en su `catch`). La terminal ya devolvió a la tarjeta y avisa; si Avoqado lo rechaza
 * con 400/404/422 por algo que no es el saldo (cobro no encontrado, no completado, «reembolsar un reembolso», un monto ilegible), abre
 * UN caso en la bandeja de casos de dinero antes de contestar y el texto lo dice. Sin algo del banco, con la marca OFFLINE o con un
 * cobro que no es tarjeta procesada por Avoqado, el rechazo de siempre, sin caso. El rechazo por saldo conserva el suyo (uno solo).
 * Promesa: docs/audit/2026-12-14-d1-caso-reembolso-rechazado/promesa.md (workspace).
 *
 * Correr (en la nube, con su propia base; el veredicto está en el CUERPO, no en el exit):
 *   cd /Users/amieva/Documents/Programming/Avoqado && AVQ_TREE=$PWD/avoqado-server/.worktrees/d1-caso-reembolso-rechazado \
 *     ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "devolucionDeTerminalRechazada" --ci
 */
import express, { NextFunction, Request, Response } from 'express'
import request from 'supertest'
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import * as tpvController from '@/controllers/tpv/refund.tpv.controller'
import AppError from '@/errors/AppError'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(120_000)

type Seed = Awaited<ReturnType<typeof seedClothingSale>>
const fixtures: Seed[] = []

async function seed(card = true) {
  const s = await seedClothingSale({ card })
  fixtures.push(s)
  return s
}

/** La ruta real sin la autenticación ni el permiso (el actor va en `authContext`); el controlador llama la capa del caso en su `catch`. */
function app(s: Seed) {
  const a = express()
  a.use(express.json())
  a.post(
    '/venues/:venueId/refunds',
    (req: Request, _res: Response, next: NextFunction) => {
      ;(req as any).authContext = { userId: s.staffId, orgId: 'org', venueId: s.venueId }
      next()
    },
    tpvController.recordRefund,
  )
  a.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as AppError
    // La forma del manejador global (`app.ts`) para un AppError: message, code y details (Codex r2 #4).
    res.status(e.statusCode ?? 500).json({
      message: e.message,
      ...(e.code && { code: e.code }),
      ...(e.details !== undefined && { details: e.details }),
    })
  })
  return a
}

let ref = 0
const envio = (s: Seed, extra: Record<string, unknown> = {}) => ({
  venueId: s.venueId,
  originalPaymentId: s.payments[0].id,
  originalOrderId: s.order.id,
  amount: 10000,
  reason: 'CUSTOMER_REQUEST',
  merchantAccountId: s.payments[0].merchantAccountId,
  authorizationNumber: 'ANGELPAY_SDK',
  referenceNumber: `REF-${++ref}-${s.venueId.slice(-8)}`,
  isPartialRefund: true,
  currency: 'MXN',
  processor: 'angelpay',
  idempotencyKey: `${s.venueId.slice(-10)}-d1-${ref}`,
  ...extra,
})
const terminal = (s: Seed, body: Record<string, unknown>) => request(app(s)).post(`/venues/${s.venueId}/refunds`).send(body)

const casos = (s: Seed) =>
  prisma.moneyAnomaly.findMany({
    where: { venueId: s.venueId, category: 'TPV_REFUND_NOT_RECORDED' },
    orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
    take: 10,
  })
const AVISO = /Avoqado ya abrió un caso para revisarlo con tu gerente\.$/

afterAll(async () => {
  for (const s of fixtures) {
    await prisma.moneyAnomaly.deleteMany({ where: { venueId: s.venueId } })
    await prisma.transactionCost.deleteMany({ where: { payment: { venueId: s.venueId } } })
    await s.cleanup().catch(error => console.warn('devolucionDeTerminalRechazada: la limpieza no terminó', String(error)))
  }
  await prisma.$disconnect()
})

describe('hz:ac5a6c53:D1 · el rechazo definitivo de la terminal que ya devolvió abre su caso · Postgres real', () => {
  it('🔴 cobro que ya no está completado: 400 con su motivo + el aviso, UN caso con lo que mandó; el reintento no abre otro', async () => {
    const s = await seed()
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })
    const body = envio(s)

    const r = await terminal(s, body)

    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(/^No se puede reembolsar este cobro: no quedó completado \(estado FAILED\)\. /)
    expect(r.body.message).toMatch(AVISO)
    let abiertos = await casos(s)
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0]).toMatchObject({ resolvedAt: null, owner: 'Avoqado' })
    expect(abiertos[0].stripeEventId).toMatch(/^tpv-devolucion-sin-registrar:[0-9a-f]{40}$/)
    expect(abiertos[0].amount?.toFixed(2)).toBe('100.00')
    expect(abiertos[0].expectedState).toMatchObject({ orderId: s.order.id, monto: '100.00', evidencia: 'LA_TERMINAL_LO_AFIRMA' })
    expect(abiertos[0].observedState).toMatchObject({
      originalPaymentId: s.payments[0].id,
      cobroEncontrado: true,
      estadoDelCobro: 'FAILED',
      terminalRefundCents: 10000,
      rechazo: { status: 400 },
      llaveDeLaTerminal: body.idempotencyKey,
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: body.referenceNumber,
      processor: 'angelpay',
      staffId: s.staffId,
    })

    const otra = await terminal(s, body)
    expect(otra.status).toBe(400)
    expect(otra.body.message).toMatch(AVISO)
    abiertos = await casos(s)
    expect(abiertos).toHaveLength(1)
  })

  it('cobro que no existe en la sucursal: 404 en español + el aviso, caso con «cobro no encontrado»', async () => {
    const s = await seed()
    const fantasma = 'c' + randomUUID().replace(/-/g, '').slice(0, 24)

    const r = await terminal(s, envio(s, { originalPaymentId: fantasma }))

    expect(r.status).toBe(404)
    expect(r.body.message).toMatch(/^No se encontró el cobro de este reembolso en esta sucursal\. /)
    expect(r.body.message).toMatch(AVISO)
    const [caso, ...mas] = await casos(s)
    expect(mas).toHaveLength(0)
    expect(caso.observedState).toMatchObject({ originalPaymentId: fantasma, cobroEncontrado: false, rechazo: { status: 404 } })
  })

  it('reembolsar un reembolso: lo frena antes la regla del saldo (le quedan $0.00) y conserva su criterio de #1097', async () => {
    // «No se puede reembolsar un reembolso» (bajo el candado) queda detrás de la regla del saldo: a un reembolso no le queda nada por
    // devolver. Esa regla decide su caso y aquí no lo abre (más que el cobro entero); la capa nueva no la toca.
    const s = await seed()
    const primera = await terminal(s, envio(s))
    expect(primera.status).toBe(201)

    const r = await terminal(s, envio(s, { originalPaymentId: primera.body.data.id }))

    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(/sólo quedan \$0\.00 por devolver/)
    expect(r.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)
  })

  it('un monto que no es un entero de centavos: el 400 de siempre ({ success: false }) + el aviso, caso sin monto', async () => {
    const s = await seed()

    const r = await terminal(s, envio(s, { amount: 100.5 }))

    expect(r.status).toBe(400)
    expect(r.body).toEqual({
      success: false,
      message: 'amount debe ser un entero seguro positivo expresado en centavos. Avoqado ya abrió un caso para revisarlo con tu gerente.',
    })
    const [caso] = await casos(s)
    expect(caso.amount).toBeNull()
    expect(caso.observedState).toMatchObject({ terminalRefundCents: null, montoTalCualLlego: '100.5' })
  })

  it('sin autorización ni referencia del banco: el rechazo de siempre, sin aviso y sin caso', async () => {
    const s = await seed()
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })

    const r = await terminal(s, envio(s, { authorizationNumber: '', referenceNumber: '  ' }))

    expect(r.status).toBe(400)
    expect(r.body.message).toBe('No se puede reembolsar este cobro: no quedó completado (estado FAILED).')
    expect(await casos(s)).toHaveLength(0)
  })

  it('con la marca OFFLINE del chip (sin banco): sin caso', async () => {
    const s = await seed()
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })

    const r = await terminal(s, envio(s, { authorizationNumber: 'OFFLINE_APPROVED', referenceNumber: 'REF-1' }))

    expect(r.status).toBe(400)
    expect(r.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)
  })

  it('un cobro en efectivo (la terminal avisa ANTES de entregar): sin caso', async () => {
    const s = await seed(false)
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })

    const r = await terminal(s, envio(s))

    expect(r.status).toBe(400)
    expect(r.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)
  })

  it('el rechazo por saldo conserva SU caso y su texto: uno solo, sin el aviso dos veces', async () => {
    const s = await seed()
    await issueRefund({
      venueId: s.venueId,
      paymentId: s.payments[0].id,
      amount: 10000,
      reason: 'OTHER',
      staffId: s.staffId,
      idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
    })

    const r = await terminal(s, envio(s, { amount: 50000, isPartialRefund: false }))

    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(/sólo quedan \$400\.00 por reembolsar.*Avoqado ya abrió un caso/)
    expect(r.body.message.match(/abrió un caso/g)).toHaveLength(1)
    const abiertos = await casos(s)
    expect(abiertos).toHaveLength(1)
    expect(abiertos[0].expectedState).toMatchObject({ quedaban: '400.00' })
  })

  it('🔴 Codex r2 #1: el MISMO envío que primero rechazó el saldo y luego otra cosa (autorización con espacios): un solo caso', async () => {
    const s = await seed()
    await issueRefund({
      venueId: s.venueId,
      paymentId: s.payments[0].id,
      amount: 10000,
      reason: 'OTHER',
      staffId: s.staffId,
      idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
    })
    const body = envio(s, { amount: 50000, isPartialRefund: false, authorizationNumber: '  ANGELPAY_SDK ' })

    const porSaldo = await terminal(s, body)
    expect(porSaldo.status).toBe(400)
    expect(await casos(s)).toHaveLength(1)

    // Entre el envío y su reintento el cobro deja de estar completado: el motivo cambia, el caso no se repite.
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })
    const otra = await terminal(s, body)
    expect(otra.status).toBe(400)
    expect(otra.body.message).toMatch(/no quedó completado.*Avoqado ya abrió un caso/)
    expect(await casos(s)).toHaveLength(1)
  })

  it('Codex r2 #2: una tarjeta anotada a mano antes de `fundsFlow` (sin comerciante): sin caso', async () => {
    const s = await seed()
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { fundsFlow: null, merchantAccountId: null } })

    const r = await terminal(s, envio(s, { amount: 100.5 }))

    expect(r.status).toBe(400)
    expect(r.body).toEqual({ success: false, message: 'amount debe ser un entero seguro positivo expresado en centavos' })
    expect(await casos(s)).toHaveLength(0)
  })

  it('Codex r2 #3: cobro no encontrado con sólo la marca de la Nexgo (sin referencia): sin caso; con su referencia, sí', async () => {
    const s = await seed()
    const fantasma = () => 'c' + randomUUID().replace(/-/g, '').slice(0, 24)

    const sinReferencia = await terminal(s, envio(s, { originalPaymentId: fantasma(), referenceNumber: '' }))
    expect(sinReferencia.status).toBe(404)
    expect(sinReferencia.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)

    const conReferencia = await terminal(s, envio(s, { originalPaymentId: fantasma() }))
    expect(conReferencia.status).toBe(404)
    expect(conReferencia.body.message).toMatch(AVISO)
    expect(await casos(s)).toHaveLength(1)
  })

  it('Codex r3 #2: la marca de la Nexgo sola y un cobro sin autorización ni referencia: sin caso (nada con qué buscarla)', async () => {
    const s = await seed()
    await prisma.payment.update({
      where: { id: s.payments[0].id },
      data: { status: 'FAILED', authorizationNumber: null, referenceNumber: null },
    })

    const r = await terminal(s, envio(s, { referenceNumber: '' }))

    expect(r.status).toBe(400)
    expect(r.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)
  })

  it('Codex r3 #1: un monto y una autorización que llegan como objeto no tumban el caso (400 + el aviso, no un 500 eterno)', async () => {
    const s = await seed()

    const r = await terminal(s, envio(s, { amount: { toString: 1 }, authorizationNumber: { toString: 1 } }))

    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(AVISO)
    const [caso, ...mas] = await casos(s)
    expect(mas).toHaveLength(0)
    expect(caso.observedState).toMatchObject({
      authorizationNumber: '{"toString":1}',
      terminalRefundCents: null,
      montoTalCualLlego: '{"toString":1}',
    })
  })

  it('con el cobro de tarjeta de Avoqado, la marca de la Nexgo sola basta si el cobro trae su referencia (como en el saldo)', async () => {
    const s = await seed()
    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED', referenceNumber: 'REF-VENTA-1' } })

    const r = await terminal(s, envio(s, { referenceNumber: '' }))

    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(AVISO)
    expect(await casos(s)).toHaveLength(1)
    // Codex r4 #3: el caso guarda con qué buscarla (la referencia del cobro), aunque el envío no la traiga.
    const [caso] = await casos(s)
    expect(caso.observedState).toMatchObject({
      referenciaDelCobro: 'REF-VENTA-1',
      authorizationNumber: 'ANGELPAY_SDK',
      referenceNumber: '',
    })
  })

  it('🔴 Codex r4 #1: el mismo envío con la autorización como objeto, primero por saldo y luego por cobro no completado: un solo caso', async () => {
    const s = await seed()
    await issueRefund({
      venueId: s.venueId,
      paymentId: s.payments[0].id,
      amount: 10000,
      reason: 'OTHER',
      staffId: s.staffId,
      idempotencyKey: `panel-${randomUUID().slice(0, 12)}`,
    })
    const body = envio(s, { amount: 50000, isPartialRefund: false, authorizationNumber: { aut: 1 } })

    const porSaldo = await terminal(s, body)
    expect(porSaldo.status).toBe(400)
    expect(await casos(s)).toHaveLength(1)

    await prisma.payment.update({ where: { id: s.payments[0].id }, data: { status: 'FAILED' } })
    const otra = await terminal(s, body)
    expect(otra.status).toBe(400)
    expect(otra.body.message).toMatch(AVISO)
    expect(await casos(s)).toHaveLength(1)
  })

  it('Codex r4 #2: la marca de la Nexgo sola y un cobro cuyo único dato es OFFLINE: sin caso', async () => {
    const s = await seed()
    await prisma.payment.update({
      where: { id: s.payments[0].id },
      data: { status: 'FAILED', authorizationNumber: 'OFFLINE_APPROVED', referenceNumber: null },
    })

    const r = await terminal(s, envio(s, { referenceNumber: '' }))

    expect(r.status).toBe(400)
    expect(r.body.message).not.toMatch(/abrió un caso/)
    expect(await casos(s)).toHaveLength(0)
  })

  it('lo que sí se anota no abre caso', async () => {
    const s = await seed()

    const r = await terminal(s, envio(s))

    expect(r.status).toBe(201)
    expect(await casos(s)).toHaveLength(0)
  })
})
