import { redeemCreditsForReservation } from '@/controllers/public/reservation.public.controller'

/**
 * Fase 0.B — los créditos se canjean SÓLO de la cuenta que habla.
 *
 * Antes (reservation.public.controller.ts:2482) el canje buscaba al customer por el
 * `guestEmail/guestPhone` del body. Con sesión, un email ajeno en el body podía gastar
 * créditos de otra cuenta (si además se conocía un balanceId suyo). Ahora, con
 * `customerId` de sesión, el email/teléfono se ignoran para resolver al dueño.
 */
function mkTx(opts: { customerByContact?: any; customerById?: any; purchaseCustomerId: string }) {
  const tx: any = {
    customer: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.id) return opts.customerById ?? null
        return opts.customerByContact ?? null
      }),
    },
    // D679: el canje toma primero la reserva (viva) y luego el saldo.
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
      sql.join('').includes('"Reservation"')
        ? [{ status: 'CONFIRMED', startsAt: new Date(), partySize: 1, classSessionId: null }]
        : [{ id: 'bal-1', remainingQuantity: 5, creditPackPurchaseId: 'pur-1', productId: 'prod-1', unlimited: false }],
    ),
    creditPackPurchase: {
      findUnique: jest.fn(async () => ({ status: 'ACTIVE', expiresAt: null, customerId: opts.purchaseCustomerId })),
      update: jest.fn(async () => ({})),
    },
    creditItemBalance: {
      update: jest.fn(async () => ({})),
      findUnique: jest.fn(async () => ({
        remainingQuantity: 4,
        originalQuantity: 5,
        unlimited: false,
        creditPackPurchase: { expiresAt: null, creditPack: { name: 'Paquete' } },
      })),
      findFirst: jest.fn(async () => ({ id: 'bal-2', remainingQuantity: 4 })), // queda saldo: no se cierra la compra
    },
    creditTransaction: { create: jest.fn(async () => ({})) },
    // updateMany: el canje reabre la marca del sello de una llegada (hz:ca384958:D4).
    reservation: { update: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 0 })) },
  }
  return tx
}

const base = {
  venueId: 'v1',
  reservationId: 'res-1',
  confirmationCode: 'RES-ABC123',
  balanceIds: ['bal-1'],
  creditsPerBalance: 1,
  expectedProductIds: ['prod-1'],
}

describe('redeemCreditsForReservation — identidad', () => {
  it('con customerId de sesión: resuelve por id, IGNORA customerEmail del body', async () => {
    const tx = mkTx({
      customerById: { id: 'c_sesion', venueId: 'v1' },
      customerByContact: { id: 'c_ajeno', venueId: 'v1' },
      purchaseCustomerId: 'c_sesion',
    })

    const r = await redeemCreditsForReservation(tx, { ...base, customerId: 'c_sesion', customerEmail: 'ajeno@x.com' })

    expect(r.redeemed).toBe(true)
    expect(r.balances).toEqual([{ balanceId: 'bal-1', packName: 'Paquete', remaining: 4, original: 5, unlimited: false, expiresAt: null }])
    expect(tx.customer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'c_sesion', venueId: 'v1' }) }),
    )
    // nunca buscó por el email del body
    const contactLookups = tx.customer.findFirst.mock.calls.filter((c: any) => c[0].where.OR)
    expect(contactLookups).toHaveLength(0)
  })

  it('🔴 regresión: con sesión, un balance de OTRA cuenta no se canjea aunque el email del body sea el del dueño', async () => {
    const tx = mkTx({
      customerById: { id: 'c_sesion', venueId: 'v1' },
      customerByContact: { id: 'c_dueno', venueId: 'v1' },
      purchaseCustomerId: 'c_dueno', // la compra es del dueño, no de la sesión
    })

    await expect(redeemCreditsForReservation(tx, { ...base, customerId: 'c_sesion', customerEmail: 'dueno@x.com' })).rejects.toThrow(
      /no valido para este cliente/i,
    )
    expect(tx.creditItemBalance.update).not.toHaveBeenCalled()
  })

  it('🔴 sin sesión (invitado) con balanceId → 401 CUSTOMER_AUTH_REQUIRED; nunca resuelve por email/teléfono (auditoría 2)', async () => {
    // Antes: el invitado "probaba" que el balance era suyo con el email del body. Con el
    // balance público por contacto, cualquiera que supiera tu email gastaba tus créditos.
    const tx = mkTx({ customerByContact: { id: 'c_inv', venueId: 'v1' }, purchaseCustomerId: 'c_inv' })

    await expect(redeemCreditsForReservation(tx, { ...base, customerEmail: 'inv@x.com' })).rejects.toMatchObject({
      statusCode: 401,
      code: 'CUSTOMER_AUTH_REQUIRED',
    })
    expect(tx.customer.findFirst).not.toHaveBeenCalled()
    expect(tx.creditItemBalance.update).not.toHaveBeenCalled()
    expect(tx.creditTransaction.create).not.toHaveBeenCalled()
  })

  it('con sesión pero el customer ya no existe en el venue → 400, sin tocar saldos', async () => {
    const tx = mkTx({ customerById: null, purchaseCustomerId: 'c_x' })

    await expect(redeemCreditsForReservation(tx, { ...base, customerId: 'c_borrado' })).rejects.toMatchObject({ statusCode: 400 })
    expect(tx.creditItemBalance.update).not.toHaveBeenCalled()
  })
})
