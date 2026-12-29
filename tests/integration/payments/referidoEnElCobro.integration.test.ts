/**
 * hz:f0195707:D2 (Codex r2 #2, #4 y #7): un puro importe no crea una orden antes de cobrarse; el código de quien recomendó viaja en el
 * cobro. En efectivo viene en el cuerpo de `/fast`; con tarjeta en la terminal, en la solicitud del POS (la terminal no lo conoce). Se
 * registra al confirmar el pago y, si algo falla en ese instante, lo termina el efecto durable que nació con el dinero.
 */
import { randomUUID } from 'crypto'

import prisma from '@/utils/prismaClient'
import * as captura from '@/services/referrals/referralCapture.service'
import { activateReferralProgram } from '@/services/referrals/referralProgram.service'
import { datosDelCobroDeLaSolicitud, SOLICITUD_PARA_REGISTRAR } from '@/services/tpv/cobroDeLaSolicitud'
import { recordFastPayment } from '@/services/tpv/payment.tpv.service'
import { PaymentEffectClaim, runClaimedPaymentEffect } from '@/services/tpv/paymentEffects.service'
import { cleanupReferralFixtureData } from '../../__helpers__/referral-fixture-cleanup'
import { crearFixture, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  default: {
    getServer: jest.fn(() => null),
    emitDurableTerminalPaymentResult: jest.fn(),
    broadcastToVenue: jest.fn(),
  },
}))
jest.setTimeout(60000)

const CODIGO = 'TESTSMOKE-ENELCOBRO'
let f: Fixture
let recomienda: string
let clienta: string

beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('refcobro')
  // Un negocio demo está exento del plan; el mesero trae `referral:read` de fábrica.
  await prisma.venue.update({ where: { id: f.venueId }, data: { status: 'LIVE_DEMO' } })
  await prisma.staffVenue.updateMany({ where: { venueId: f.venueId, staffId: f.staffId }, data: { role: 'WAITER' } })
})
beforeEach(async () => {
  await activateReferralProgram({
    venueId: f.venueId,
    newCustomerDiscountPercent: 10,
    tier1ReferralsRequired: 5,
    tier2ReferralsRequired: 6,
    tier3ReferralsRequired: 7,
    tiers: [1, 2, 3].map(n => ({ tierLevel: n as 1 | 2 | 3, rewardType: 'PERCENT_COUPON' as const, rewardPercent: 10 + n })),
    rewardCouponExpiryDays: 90,
    codePrefix: 'TESTSMOKE',
  })
  const alta = (firstName: string, phone: string, referralCode?: string) =>
    prisma.customer.create({ data: { venueId: f.venueId, firstName, lastName: 'Prueba', phone, referralCode } })
  recomienda = (await alta('Ana', '5599999301', CODIGO)).id
  clienta = (await alta('Eva', '5599999302')).id
})
afterEach(async () => {
  jest.restoreAllMocks()
  await prisma.referral.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiar()
  await cleanupReferralFixtureData(prisma, f.venueId)
})
afterAll(() => f.destruir())

const efectivo = (extra: Record<string, unknown> = {}) =>
  recordFastPayment(
    f.venueId,
    {
      venueId: f.venueId,
      amount: 9000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      source: 'AVOQADO_ANDROID',
      splitType: 'FULLPAYMENT',
      staffId: f.staffId,
      idempotencyKey: randomUUID(),
      customerId: clienta,
      referralCode: CODIGO,
      ...extra,
    } as any,
    f.staffId,
  )

const referidos = () => prisma.referral.findMany({ where: { venueId: f.venueId }, orderBy: { createdAt: 'asc' } })
const sumados = async () => (await prisma.customer.findUniqueOrThrow({ where: { id: recomienda } })).referralCount

/** El registro al momento no se espera: se le da un respiro. */
async function hastaQueCuente() {
  for (let i = 0; i < 100 && (await sumados()) === 0; i++) await new Promise(r => setTimeout(r, 50))
}

/** Cobra en efectivo y la base falla en el registro al momento: queda sólo el efecto durable. */
async function efectivoSinRegistrar() {
  const guardar = jest.spyOn(captura, 'captureReferral').mockRejectedValueOnce(new Error('connection reset'))
  const pago = await efectivo()
  for (let i = 0; i < 100 && guardar.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 50))
  expect(await referidos()).toEqual([])
  return pago
}

/** Lo que hace el barrido con el efecto `REFERRAL` de ese pago. */
async function correrElEfecto(paymentId: string) {
  const claimToken = randomUUID()
  const leaseUntil = new Date(Date.now() + 60_000)
  const { id } = await prisma.paymentEffect.findFirstOrThrow({ where: { paymentId, kind: 'REFERRAL' } })
  const fila = await prisma.paymentEffect.update({ where: { id }, data: { status: 'PROCESSING', claimToken, leaseUntil } })
  return runClaimedPaymentEffect(fila as unknown as PaymentEffectClaim)
}

/** Soporte lo registra a mano sobre esa venta (`POST /referrals/capture`). */
const registrarAMano = (intendedOrderId: string) =>
  captura.captureReferral({
    venueId: f.venueId,
    referralCode: CODIGO,
    newCustomerId: clienta,
    capturedByStaffVenueId: f.staffId,
    intendedOrderId,
  })

describe('el código de quien recomendó viaja en el cobro de un puro importe', () => {
  it('efectivo: cuenta una vez, y ni el efecto durable ni repetir el cobro lo cuentan otra vez', async () => {
    const idempotencyKey = randomUUID()
    const pago = await efectivo({ idempotencyKey })
    await hastaQueCuente()
    await correrElEfecto(pago.id)
    await efectivo({ idempotencyKey })

    expect(await referidos()).toMatchObject([
      { status: 'QUALIFIED', referrerCustomerId: recomienda, referredCustomerId: clienta, qualifyingOrderId: pago.orderId },
    ])
    expect(await sumados()).toBe(1)
  })

  it('tarjeta en la terminal: el código sale de la solicitud del POS, sin orden previa', async () => {
    const solicitud = await f.solicitud({ customerId: clienta, referralCode: CODIGO, requestedById: f.staffId })
    const pago = await recordFastPayment(
      f.venueId,
      f.registroDeLaTerminal({ attemptId: randomUUID(), requestId: solicitud.requestId }),
      f.staffId,
    )
    await hastaQueCuente()

    expect(await referidos()).toMatchObject([{ status: 'QUALIFIED', referredCustomerId: clienta, qualifyingOrderId: pago.orderId }])
    expect(await sumados()).toBe(1)
  })

  // Codex r3 #1: el aviso del banco ya leyó la solicitud; si falla la segunda lectura, el código sigue la suerte de la clienta y del monto.
  it('tarjeta registrada por el aviso del banco, sin poder releer la solicitud: cuenta igual', async () => {
    const { requestId } = await f.solicitud({ customerId: clienta, referralCode: CODIGO, requestedById: f.staffId })
    const fila = await prisma.terminalPaymentRequest.findUniqueOrThrow({ where: { requestId }, select: SOLICITUD_PARA_REGISTRAR })
    const cobro = { attemptId: randomUUID(), merchantAccountId: f.merchantId, referenceNumber: `REF-${randomUUID().slice(0, 8)}` }
    const datos = await datosDelCobroDeLaSolicitud({ venueId: f.venueId, terminalId: f.llaveTerminal }, fila, cobro)
    jest.spyOn(prisma.terminalPaymentRequest, 'findFirst').mockRejectedValueOnce(new Error('connection reset'))
    const pago = await recordFastPayment(f.venueId, datos as any)
    await hastaQueCuente()

    expect(await referidos()).toMatchObject([{ status: 'QUALIFIED', referredCustomerId: clienta, qualifyingOrderId: pago.orderId }])
  })

  // Codex r3 #2: la ficha no se pudo leer al cobrar y la venta quedó sin cliente. El código se validó para Eva: es de ella o de nadie.
  it.each([
    ['sigue sin cliente', false, 1],
    ['le pusieron a otra persona', true, 0],
  ])('la venta quedó sin su clienta y %s: el código nunca pasa a otra persona', async (_caso, conOtra, cuenta) => {
    jest.spyOn(prisma.customer, 'findUnique').mockRejectedValueOnce(new Error('connection reset'))
    const pago = await efectivoSinRegistrar()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: pago.orderId } })).customerId).toBeNull()
    if (conOtra) {
      const otra = await prisma.customer.create({ data: { venueId: f.venueId, firstName: 'Luz', phone: '5599999303' } })
      await prisma.order.update({ where: { id: pago.orderId }, data: { customerId: otra.id } })
    }

    expect(await correrElEfecto(pago.id)).toBe(true)
    expect(await sumados()).toBe(cuenta)
    expect((await referidos()).map(r => r.referredCustomerId)).toEqual(conOtra ? [] : [clienta])
  })

  // Codex r3 #5 y r5 #1: «cliente nuevo» = no tenía una compra pagada cuando pagó ÉSTA. Las que pagó después no le quitan su primera.
  it('dos cajas cobran a la vez a la misma clienta y las dos ventas ya están pagadas al registrar: cuenta la primera, una vez', async () => {
    const primera = await efectivoSinRegistrar()
    const segunda = await efectivoSinRegistrar()

    await Promise.all([correrElEfecto(segunda.id), correrElEfecto(primera.id)])
    expect(await referidos()).toMatchObject([{ status: 'QUALIFIED', qualifyingOrderId: primera.orderId }])
    expect(await sumados()).toBe(1)
  })

  it('soporte registra tarde la primera compra aunque ya haya vuelto a comprar; con la segunda no se puede (Codex r5 #2)', async () => {
    const primera = await efectivoSinRegistrar()
    const segunda = await efectivo({ referralCode: undefined })
    await expect(registrarAMano(segunda.orderId!)).rejects.toThrow('EXISTING_CUSTOMER')
    await registrarAMano(primera.orderId!)
    expect(await referidos()).toMatchObject([{ status: 'QUALIFIED', qualifyingOrderId: primera.orderId }])

    // Si se guardó y faltó contarlo, repetirlo a mano lo cuenta, aunque conteste que esa venta ya lo tiene.
    await prisma.referral.updateMany({ where: { venueId: f.venueId }, data: { status: 'PENDING', qualifiedAt: null } })
    await prisma.customer.update({ where: { id: recomienda }, data: { referralCount: 0 } })
    await expect(registrarAMano(primera.orderId!)).rejects.toMatchObject({ code: 'P2002' })
    expect(await sumados()).toBe(1)
  })

  // Codex r4 #2 y r6 #2: ni la fecha en que se CREÓ la cuenta ni un abono de antes dan por nueva a quien ya había comprado.
  it.each([
    ['sin abono', false],
    ['con un abono de antes', true],
  ])(
    'un código puesto en una cuenta abierta antes (%s), cuando ya pagó otra, no cuenta: ni debiendo ni ya pagada',
    async (_caso, conAbono) => {
      const abierta = await prisma.order.create({
        data: { venueId: f.venueId, orderNumber: `ABIERTA-${randomUUID()}`, customerId: clienta, subtotal: 50, taxAmount: 0, total: 50 },
      })
      const pagar = (amount: number, paymentStatus: 'PARTIAL' | 'PAID') =>
        prisma.$transaction([
          prisma.payment.create({
            data: {
              venueId: f.venueId,
              orderId: abierta.id,
              amount,
              method: 'CASH',
              status: 'COMPLETED',
              feePercentage: 0,
              feeAmount: 0,
              netAmount: amount,
            },
          }),
          prisma.order.update({ where: { id: abierta.id }, data: { paymentStatus } }),
        ])
      if (conAbono) await pagar(20, 'PARTIAL')
      await efectivo({ referralCode: undefined })

      await expect(registrarAMano(abierta.id)).rejects.toThrow('EXISTING_CUSTOMER')
      await pagar(conAbono ? 30 : 50, 'PAID')
      await expect(registrarAMano(abierta.id)).rejects.toThrow('EXISTING_CUSTOMER')
    },
  )

  it('por equivocación se usa el ticket de una venta sin cliente: quien ya compró sigue sin contar como nueva (Codex r6 #3)', async () => {
    const anonima = await efectivo({ customerId: undefined, referralCode: undefined })
    await efectivo({ referralCode: undefined })
    await expect(registrarAMano(anonima.orderId!)).rejects.toThrow('EXISTING_CUSTOMER')
  })

  it('una clienta que ya había comprado sigue sin contar como nueva', async () => {
    await efectivo({ referralCode: undefined })
    const segunda = await efectivo()
    expect(await correrElEfecto(segunda.id)).toBe(true)
    expect(await referidos()).toEqual([])
  })

  it('la base falla justo después de cobrar: el cobro queda y el efecto durable registra el referido', async () => {
    const pago = await efectivoSinRegistrar()
    expect(pago.status).toBe('COMPLETED')

    expect(await correrElEfecto(pago.id)).toBe(true)
    expect(await sumados()).toBe(1)
  })

  it.each([
    ['sin código', { referralCode: undefined }],
    ['código vacío', { referralCode: '' }],
    ['código que no existe', { referralCode: 'TESTSMOKE-NADIE' }],
    ['sin clienta', { customerId: undefined }],
  ])('%s: se cobra igual, nadie suma y el efecto termina', async (_caso, extra) => {
    const pago = await efectivo(extra)
    expect(pago.status).toBe('COMPLETED')
    expect(await correrElEfecto(pago.id)).toBe(true)
    expect(await referidos()).toEqual([])
  })

  it('ni quien cobró ni quien vendió puede ver referidos: se cobra igual y nadie suma', async () => {
    const puesto = (role: 'KITCHEN' | 'WAITER') =>
      prisma.staffVenue.updateMany({ where: { venueId: f.venueId, staffId: f.staffId }, data: { role } })
    await puesto('KITCHEN')
    try {
      const pago = await efectivo()
      expect(pago.status).toBe('COMPLETED')
      expect(await correrElEfecto(pago.id)).toBe(true)
      expect(await referidos()).toEqual([])
    } finally {
      await puesto('WAITER')
    }
  })
})
