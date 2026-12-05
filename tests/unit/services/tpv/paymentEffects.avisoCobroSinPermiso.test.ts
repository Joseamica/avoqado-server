/**
 * D8 (hz:1d10e3f9:D8): el barrido cumple `AVISO_COBRO_SIN_PERMISO` con su escritor, y si falla lo reintenta SIN llegar nunca a
 * DEAD_LETTER (Codex r2 #4: el cobro ya quedó; abandonar el aviso dejaría al dueño sin saberlo).
 */
import {
  failClaimedPaymentEffect,
  runClaimedPaymentEffect,
  type PaymentEffectClaim,
} from '@/services/tpv/paymentEffects.service'
import { escribirAvisoDeCobroSinPermiso } from '@/services/tpv/avisoDeCobroSinPermiso'

jest.mock('@/services/tpv/avisoDeCobroSinPermiso', () => ({ escribirAvisoDeCobroSinPermiso: jest.fn() }))

const escribir = escribirAvisoDeCobroSinPermiso as jest.Mock
const MARCA = { staffId: 'cajera', rol: 'CASHIER', permiso: 'payments:create', terminalSerial: 'SERIAL-1' }
const claim = (attempts = 1): PaymentEffectClaim =>
  ({
    id: 'e1',
    venueId: 'v1',
    paymentId: 'p1',
    orderId: 'o1',
    kind: 'AVISO_COBRO_SIN_PERMISO',
    payload: MARCA,
    dedupeKey: 'aviso-cobro-sin-permiso:p1',
    claimToken: 'token1',
    leaseUntil: new Date(Date.now() + 120000),
    attempts,
  }) as PaymentEffectClaim

function consumer(attempts = 1) {
  const row: any = { ...claim(attempts), status: 'PROCESSING', lastError: null }
  const db = {
    paymentEffect: {
      findFirst: jest.fn(async (a: any) =>
        a.where.claimToken === row.claimToken && a.where.status === row.status && (!a.where.kind || a.where.kind.in.includes(row.kind))
          ? row
          : null,
      ),
      updateMany: jest.fn(async (a: any) => {
        if (a.where.claimToken !== row.claimToken || a.where.status !== row.status) return { count: 0 }
        Object.assign(row, a.data)
        return { count: 1 }
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn({ $queryRaw: jest.fn().mockResolvedValue([]) })),
  }
  return { db, row }
}

beforeEach(() => {
  jest.clearAllMocks()
  escribir.mockResolvedValue(undefined)
})

describe('efecto AVISO_COBRO_SIN_PERMISO', () => {
  it('lo cumple el escritor con la sucursal, el cobro y la marca, y queda DONE', async () => {
    const { db, row } = consumer()
    expect(await runClaimedPaymentEffect(claim(), db as never)).toBe(true)
    expect(escribir).toHaveBeenCalledWith('v1', 'p1', MARCA)
    expect(row).toMatchObject({ status: 'DONE', claimToken: null })
  })

  it('si el escritor lanza, propaga; a los 6 intentos vuelve a PENDING con el contador en 0, nunca DEAD_LETTER', async () => {
    const error = new Error('base caída')
    escribir.mockRejectedValue(error)
    for (const attempts of [1, 6, 9]) {
      const { db, row } = consumer(attempts)
      await expect(runClaimedPaymentEffect(claim(attempts), db as never)).rejects.toBe(error)
      await failClaimedPaymentEffect(claim(attempts), new Date(), error, db as never)
      expect(row).toMatchObject({ status: 'PENDING', attempts: 0, lastError: 'PAYMENT_EFFECT_EXECUTION_FAILED' })
    }
  })
})
