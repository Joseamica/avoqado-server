/** hz:39ee10e9:D9 · `change_store_credit_phone`: de quién es el saldo, con qué teléfono se gastará y que el saldo no se mueve. */
import { Prisma } from '@prisma/client'
import cuid from 'cuid'
import { hashOtpCode } from '@/lib/otp'
import { registerStoreCreditTools } from '@/mcp/tools/storeCredit'
import { abonarSaldoAFavorEnTx, prepararSobreDeSaldoAFavorEnTx } from '@/services/giftCards/giftCardLedger'
import { cambiarTelefonoDeSaldoAFavor } from '@/services/giftCards/giftCardCuenta.service'
import { PROPOSITO_TELEFONO_DE_TARJETA } from '@/services/giftCards/giftCardPhone.service'
import type { TxConReintento } from '@/utils/serializableRetry'
import prisma from '@/utils/prismaClient'
import { comprobarQueSeDetiene, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { mundoDelAsistente } from './_mundo'

const [VIEJO, NUEVO] = ['+525512340081', '+525598760082']
// Antes que el mundo: se limpia en el orden en que se escribe, y el negocio se borra al final.
afterAll(async () => {
  if (!mundo.m) return
  // La libreta del saldo sólo se escribe: en esta base desechable se quita sin sus candados, con su negocio.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.giftCardActivity.deleteMany({ where: { venueId: mundo.m.venueId } })
    await tx.giftCard.deleteMany({ where: { venueId: mundo.m.venueId } })
  })
  await prisma.otpChallenge.deleteMany({ where: { venueId: mundo.m.venueId } })
})
const mundo = mundoDelAsistente('saldo', registerStoreCreditTools)
const deVerdad = global.fetch
/** Cambiar el teléfono no le avisa a nadie: cualquier mensaje saldría por aquí. */
const salio = jest.fn(async () => {
  throw new Error('De esta prueba no sale nada')
})
beforeAll(() => {
  global.fetch = salio as unknown as typeof fetch
})
afterAll(() => {
  global.fetch = deVerdad
})

/** El saldo a favor de alguien, como nace al devolverle una compra. */
async function saldo(monto: number, datos: { recipientPhone: string | null; status?: 'BLOCKED' }) {
  const { venueId, owner } = mundo.m
  const phone = `55${String(Date.now()).slice(-8)}`
  const duena = await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'Prueba', phone } })
  const id = await prisma.$transaction(async tx => {
    const preparado = await prepararSobreDeSaldoAFavorEnTx(tx as unknown as TxConReintento, { venueId, customerId: duena.id })
    const { giftCardId } = await abonarSaldoAFavorEnTx(tx as unknown as TxConReintento, {
      preparado,
      monto: new Prisma.Decimal(monto),
      staffId: owner,
      origen: { orderId: cuid(), refundPaymentId: cuid() },
      folio: 'F-1',
      tipo: 'REEMBOLSO',
    })
    return giftCardId
  })
  return { ...(await prisma.giftCard.update({ where: { id }, data: datos })), duena }
}
const pide = (giftCardId: string) => ({ venueId: mundo.m.venueId, giftCardId, phone: NUEVO })
const quedo = (giftCardId: string) => ({
  ok: true,
  giftCardId,
  phoneLast4: '0082',
  message: 'El saldo a favor de Ana Prueba ya se gasta con el teléfono que termina en 0082.',
})
const mandado = { leer: () => salio.mock.calls, es: [] }

ensena('change_store_credit_phone', 'ya tenía otro teléfono', ['venueId', 'giftCardId', 'phone', 'expectedPhoneLast4'], async () => {
  const s = await saldo(250.5, { recipientPhone: VIEJO })
  const codigo = await prisma.otpChallenge.create({
    data: {
      venueId: mundo.m.venueId,
      destination: VIEJO,
      channel: 'WHATSAPP',
      purpose: PROPOSITO_TELEFONO_DE_TARJETA,
      codeHash: hashOtpCode('123456'),
      expiresAt: new Date(Date.now() + 10 * 60_000),
    } as never,
  })
  return {
    ...mundo,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    pedir: { ...pide(s.id), expectedPhoneLast4: '0081' },
    mensaje: [
      {
        dice: `El saldo a favor de Ana Prueba (código terminado en ${s.codeLast4}) se gastará con el teléfono que termina en 0082, ya no con el que termina en 0081.`,
        guarda: {
          tabla: 'GiftCard',
          es: { id: s.id, customerId: s.duena.id, codeLast4: s.codeLast4 },
          de: { recipientPhone: VIEJO },
          a: { recipientPhone: NUEVO },
        },
      },
      {
        dice: 'Un código que ya se haya mandado al teléfono anterior deja de servir.',
        guarda: {
          tabla: 'OtpChallenge',
          es: { id: codigo.id, destination: VIEJO },
          de: { consumedAt: null },
          a: { consumedAt: expect.any(String) },
        },
      },
      {
        dice: 'El saldo no cambia: hoy tiene $250.50. No se le manda nada.',
        sigueIgual: { tabla: 'GiftCard', es: { id: s.id, balance: 250.5, deliveryStatus: s.deliveryStatus } },
      },
    ],
    datos: {
      expectedPhoneLast4: '0081',
      preview: { giftCardId: s.id, estado: 'ACTIVE', telefonoActualUltimos4: '0081', telefonoNuevoUltimos4: '0082' },
      instruction: expect.any(String),
    },
    contesta: quedo(s.id),
    mandado,
  }
})

ensena('change_store_credit_phone', 'no tenía teléfono y está bloqueado', ['venueId', 'giftCardId', 'phone'], async () => {
  const s = await saldo(1200, { recipientPhone: null, status: 'BLOCKED' })
  return {
    ...mundo,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    pedir: pide(s.id),
    mensaje: [
      {
        dice: `El saldo a favor de Ana Prueba (código terminado en ${s.codeLast4}) se gastará con el teléfono que termina en 0082, hoy no tiene teléfono.`,
        guarda: { tabla: 'GiftCard', es: { id: s.id, customerId: s.duena.id }, de: { recipientPhone: null }, a: { recipientPhone: NUEVO } },
      },
      {
        dice: 'El saldo no cambia: hoy tiene $1,200.00 y está bloqueado. No se le manda nada.',
        sigueIgual: { tabla: 'GiftCard', es: { id: s.id, balance: 1200, status: 'BLOCKED', deliveryStatus: s.deliveryStatus } },
      },
    ],
    datos: {
      preview: { giftCardId: s.id, estado: 'BLOCKED', telefonoActualUltimos4: null, telefonoNuevoUltimos4: '0082' },
      instruction: expect.any(String),
    },
    contesta: {
      ...quedo(s.id),
      message:
        'El saldo a favor de Ana Prueba quedó con el teléfono que termina en 0082, pero sigue bloqueado: todavía no se puede gastar.',
    },
    mandado,
  }
})

it('🔴 mientras se leía, el saldo pasó a otra persona: no cambia nada y pide otra vista', async () => {
  const s = await saldo(100, { recipientPhone: VIEJO })
  await comprobarQueSeDetiene(mundo.c, 'change_store_credit_phone', {
    pedir: pide(s.id),
    entretanto: () => prisma.customer.update({ where: { id: s.duena.id }, data: { firstName: 'Beatriz' } }),
  })
})

it.each([
  ['tenía uno y ya es otro', VIEJO],
  ['no tenía y ya le pusieron uno', null],
])('🔴 mientras se leía, el teléfono cambió (%s): no lo pisa y dice cuál tiene', async (_, recipientPhone) => {
  const s = await saldo(100, { recipientPhone })
  const v = await mundo.c.call('change_store_credit_phone', pide(s.id))
  await cambiarTelefonoDeSaldoAFavor(mundo.m.venueId, s.id, { telefono: '+525500000099', staffId: mundo.m.owner })
  const r = await mundo.c.call('change_store_credit_phone', {
    ...v.confirmationArguments,
    confirm: true,
    confirmationToken: v.confirmationToken,
  })
  expect(r).toMatchObject({ ok: false, code: 'STORE_CREDIT_PHONE_OUTDATED', error: expect.stringContaining('0099') })
  expect(await prisma.giftCard.findUnique({ where: { id: s.id } })).toMatchObject({ recipientPhone: '+525500000099' })
})
