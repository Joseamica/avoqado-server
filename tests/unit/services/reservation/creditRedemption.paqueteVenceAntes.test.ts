import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'

/**
 * hz:cc60a312:D1 (founder, «2»): con un paquete NORMAL no se reserva una clase o cita que empieza cuando el paquete ya venció
 * (antes sólo lo frenaba el Ilimitado). El cambio de clase de D11 (`esTraspaso`) no se frena: esa clase ya estaba pagada.
 */
const VENCE = new Date('2027-01-03T06:00:00.000Z') // 3 de enero, 00:00 en la Ciudad de México

function txFalsa(opts: { claseEmpieza: Date; expiresAt: Date | null; unlimited?: boolean; conClase?: boolean }) {
  const tx: any = {
    customer: { findFirst: jest.fn(async () => ({ id: 'c1' })) },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      if (sql.join('?').includes('"Reservation"'))
        return [{ status: 'CONFIRMED', startsAt: opts.claseEmpieza, partySize: 1, classSessionId: opts.conClase === false ? null : 'cs-1' }]
      return [{ id: 'bal-1', remainingQuantity: 5, creditPackPurchaseId: 'pur-1', productId: 'prod-1', unlimited: !!opts.unlimited }]
    }),
    reservation: { updateMany: jest.fn(async () => ({ count: 0 })) },
    classSession: { findUnique: jest.fn(async () => ({ startsAt: opts.claseEmpieza })) },
    venue: { findUnique: jest.fn(async () => ({ timezone: 'America/Mexico_City' })) },
    creditPackPurchase: {
      findUnique: jest.fn(async () => ({ status: 'ACTIVE', expiresAt: opts.expiresAt, customerId: 'c1' })),
      update: jest.fn(async () => ({})),
    },
    creditTransaction: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({})) },
    creditItemBalance: {
      update: jest.fn(async () => ({})),
      findFirst: jest.fn(async () => ({ id: 'bal-1' })),
      findUnique: jest.fn(async () => ({
        remainingQuantity: 4,
        originalQuantity: 5,
        unlimited: !!opts.unlimited,
        creditPackPurchase: { expiresAt: opts.expiresAt, creditPack: { name: 'Paquete' } },
      })),
    },
  }
  return tx
}

const canjear = (tx: any, extra: Record<string, unknown> = {}) =>
  redeemCreditsForReservation(tx, {
    venueId: 'v1',
    reservationId: 'res-1',
    confirmationCode: 'RES-1',
    balanceIds: ['bal-1'],
    creditsPerBalance: 1,
    customerId: 'c1',
    expectedProductIds: ['prod-1'],
    contexto: 'CLASE',
    ...extra,
  })

jest.useFakeTimers().setSystemTime(new Date('2026-12-28T18:00:00.000Z'))

describe('redeemCreditsForReservation — paquete normal que vence antes de la clase (hz:cc60a312:D1)', () => {
  it('rechaza con CREDIT_PACK_AFTER_EXPIRY y la fecha en la zona del negocio, sin descontar', async () => {
    const tx = txFalsa({ claseEmpieza: new Date('2027-01-04T15:00:00.000Z'), expiresAt: VENCE })
    await expect(canjear(tx)).rejects.toMatchObject({
      statusCode: 400,
      code: 'CREDIT_PACK_AFTER_EXPIRY',
      message: 'Tu paquete vence el 3 de enero, antes de este horario.',
    })
    expect(tx.creditItemBalance.update).not.toHaveBeenCalled()
    expect(tx.creditTransaction.create).not.toHaveBeenCalled()
  })

  it('una clase que empieza justo cuando vence también se rechaza', async () => {
    await expect(canjear(txFalsa({ claseEmpieza: VENCE, expiresAt: VENCE }))).rejects.toMatchObject({ code: 'CREDIT_PACK_AFTER_EXPIRY' })
  })

  it('cuenta la hora vigente de la CLASE (el estudio la movió), no la que guardó la reserva', async () => {
    const tx = txFalsa({ claseEmpieza: new Date('2027-01-02T15:00:00.000Z'), expiresAt: VENCE })
    tx.classSession.findUnique.mockResolvedValue({ startsAt: new Date('2027-01-05T15:00:00.000Z') })
    await expect(canjear(tx)).rejects.toMatchObject({ code: 'CREDIT_PACK_AFTER_EXPIRY' })
  })

  it('una cita (sin clase) compara su propio inicio', async () => {
    const tx = txFalsa({ claseEmpieza: new Date('2027-01-04T15:00:00.000Z'), expiresAt: VENCE, conClase: false })
    await expect(canjear(tx, { contexto: 'CITA' })).rejects.toMatchObject({ code: 'CREDIT_PACK_AFTER_EXPIRY' })
  })

  // Regresión: lo que ya funcionaba sigue igual.
  it('una clase un instante antes del vencimiento se canjea como siempre', async () => {
    const tx = txFalsa({ claseEmpieza: new Date(VENCE.getTime() - 1), expiresAt: VENCE })
    await expect(canjear(tx)).resolves.toMatchObject({ redeemed: true, creditsUsed: 1 })
  })

  it('un paquete sin vencimiento se canjea como siempre', async () => {
    await expect(canjear(txFalsa({ claseEmpieza: new Date('2030-01-01T15:00:00.000Z'), expiresAt: null }))).resolves.toMatchObject({
      redeemed: true,
    })
  })

  it('el cambio de clase de D11 (esTraspaso) no se frena aunque la clase nueva sea después del vencimiento', async () => {
    const tx = txFalsa({ claseEmpieza: new Date('2027-01-04T15:00:00.000Z'), expiresAt: VENCE })
    await expect(canjear(tx, { esTraspaso: true })).resolves.toMatchObject({ redeemed: true })
  })

  it('el Ilimitado conserva su propio código (CREDIT_UNLIMITED_AFTER_EXPIRY)', async () => {
    const tx = txFalsa({ claseEmpieza: new Date('2027-01-04T15:00:00.000Z'), expiresAt: VENCE, unlimited: true })
    await expect(canjear(tx)).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_AFTER_EXPIRY' })
  })
})

// hz:cc60a312:D1 (Codex r3 #1): una cita de varios servicios que se paga con paquete necesita un saldo para CADA servicio. Si no,
// el canje apagaba el depósito de toda la cita y dejaba el resto por cobrar al llegar.
it('regresión D11: recanjeDeUnCambio solo (otra ficha sin esTraspaso) sí se frena con la clase después del vencimiento', async () => {
  const tx = txFalsa({ claseEmpieza: new Date('2027-01-04T15:00:00.000Z'), expiresAt: VENCE })
  await expect(canjear(tx, { recanjeDeUnCambio: true })).rejects.toMatchObject({ code: 'CREDIT_PACK_AFTER_EXPIRY' })
})

describe('redeemCreditsForReservation — cita que no cubre todos sus servicios (hz:cc60a312:D1)', () => {
  const cita = { claseEmpieza: new Date('2026-12-30T15:00:00.000Z'), expiresAt: VENCE, conClase: false }
  it('un saldo para 1 de 2 servicios que se cobran se rechaza sin descontar', async () => {
    const tx = txFalsa(cita)
    await expect(
      canjear(tx, { contexto: 'CITA', expectedProductIds: ['prod-1', 'prod-2'], serviciosPorCubrir: ['prod-1', 'prod-2'] }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CREDITS_DONT_COVER_ALL_SERVICES' })
  })
  it('el servicio sin saldo es gratis (no está en serviciosPorCubrir): pasa', async () => {
    const tx = txFalsa(cita)
    await expect(
      canjear(tx, { contexto: 'CITA', expectedProductIds: ['prod-1', 'prod-2'], serviciosPorCubrir: ['prod-1'] }),
    ).resolves.toMatchObject({
      redeemed: true,
    })
  })
  it('regresión: sin la marca (otros llamadores) se comporta como hoy', async () => {
    const tx = txFalsa(cita)
    await expect(canjear(tx, { contexto: 'CITA', expectedProductIds: ['prod-1', 'prod-2'] })).resolves.toMatchObject({ redeemed: true })
  })
})
