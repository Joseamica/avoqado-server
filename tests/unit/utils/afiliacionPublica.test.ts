/**
 * hz:9ec1f8a5:D5 — la afiliación que sale al panel: sin credenciales del procesador ni la llave de los avisos de AngelPay,
 * y con la CLABE del negocio como ****1234 para el personal que sólo consulta cobros o el Resumen de ventas.
 */
import { afiliacionPublica, cobroConAfiliacionPublica, configConAfiliacionesPublicas, enmascararClabe } from '@/utils/afiliacionPublica'

const AFILIACION = {
  id: 'ma-1',
  displayName: 'Cuenta principal',
  externalMerchantId: 'EXT-1',
  bankName: 'BBVA',
  accountHolder: 'Un negocio SA',
  clabeNumber: '012180001234567891',
  blumonSerialNumber: '2841548417',
  credentialsEncrypted: { iv: 'x', data: 'y' },
  angelpayWebhookSecret: 'llave-de-firma',
  angelpayWebhookEndpointId: 'ep-1',
  provider: { id: 'p', code: 'ANGELPAY', name: 'AngelPay' },
}

describe('afiliación pública', () => {
  it('🔴 quita las credenciales y la llave de los avisos de AngelPay', () => {
    const r = afiliacionPublica(AFILIACION) as Record<string, unknown>
    expect(r).not.toHaveProperty('credentialsEncrypted')
    expect(r).not.toHaveProperty('angelpayWebhookSecret')
    expect(r).not.toHaveProperty('angelpayWebhookEndpointId')
  })

  it('🔴 la CLABE sale como ****7891', () => {
    expect(afiliacionPublica(AFILIACION).clabeNumber).toBe('****7891')
    expect(enmascararClabe('012180001234567891 ')).toBe('****7891') // Codex r1: espacio al final
    expect(enmascararClabe('0121 8000 1234 5678 91')).toBe('****7891')
    expect(enmascararClabe(null)).toBeNull()
    expect(enmascararClabe(undefined)).toBeUndefined()
  })

  it('regresión: conserva lo que el DASHBOARD enseña (nombre, banco, titular, serial, proveedor) y no muta el original', () => {
    expect(afiliacionPublica(AFILIACION)).toMatchObject({
      id: 'ma-1',
      displayName: 'Cuenta principal',
      bankName: 'BBVA',
      accountHolder: 'Un negocio SA',
      blumonSerialNumber: '2841548417',
      provider: { code: 'ANGELPAY' },
    })
    expect(AFILIACION.angelpayWebhookSecret).toBe('llave-de-firma')
  })

  it('un cobro sin afiliación (efectivo) queda igual', () => {
    expect(cobroConAfiliacionPublica({ id: 'pay-1', merchantAccount: null })).toEqual({ id: 'pay-1', merchantAccount: null })
    expect(cobroConAfiliacionPublica({ id: 'pay-2' })).toEqual({ id: 'pay-2' })
  })

  it('🔴 lo que Avoqado paga y gana en el cobro sólo sale al superadmin; lo que se le cobra al negocio se queda (hz:20bf198f:D10)', () => {
    const suyo = { amount: '200', transactionType: 'DEBIT', venueRate: '0.025', venueChargeAmount: '5', venueFixedFee: '0' }
    const nuestro = {
      ...{ providerRate: '0.02', providerCostAmount: '4', providerFixedFee: '0.5', providerCostStructureId: 'pcs' },
      ...{ grossProfit: '1', profitMargin: '0.2' },
    }
    const cobro = { id: 'pay-3', transactionCost: { ...suyo, ...nuestro } }
    expect(cobroConAfiliacionPublica(cobro)).toEqual({ id: 'pay-3', transactionCost: suyo })
    expect(cobroConAfiliacionPublica(cobro, true)).toEqual(cobro)
    expect(cobroConAfiliacionPublica({ id: 'efectivo', transactionCost: null })).toEqual({ id: 'efectivo', transactionCost: null })
    expect(cobro.transactionCost.grossProfit).toBe('1')
  })

  it('la config de pagos: sin secretos en sus tres afiliaciones, con la CLABE completa (es para quien configura pagos)', () => {
    const r = configConAfiliacionesPublicas({ id: 'c', primaryAccount: AFILIACION, secondaryAccount: null }) as any
    expect(r.primaryAccount).not.toHaveProperty('angelpayWebhookSecret')
    expect(r.primaryAccount).not.toHaveProperty('credentialsEncrypted')
    expect(r.primaryAccount.clabeNumber).toBe('012180001234567891')
    expect(r.secondaryAccount).toBeNull()
  })
})
