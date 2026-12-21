import {
  centavosDeLaVenta,
  llaveDeCancelarVentaDeTarjetas,
  llaveDeLiberarCancelacionDeTarjetas,
  llaveDeVenderTarjetas,
} from '@/lib/llavesDeTarjetas'
import { liberarCancelacionConAutorizacionSchema, operationKeyOnOrderConAutorizacionSchema } from '@/schemas/common/giftCard.common.schema'
import { createGiftCardOrderSchema } from '@/schemas/mobile/giftCard.mobile.schema'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'
import { AutorizacionNoSirveError } from '@/services/mobile/permission-override.mobile.service'

const ORDEN = 'c' + 'a'.repeat(24)
const OP = '3f1c2a4e-9b7d-4c1e-8a2b-1d2e3f4a5b6c'
const UUID = '7d9a1c52-3b4e-4f60-9a1b-2c3d4e5f6a7b'
const PARAMS = { venueId: 'c' + 'v'.repeat(24), orderId: ORDEN }

describe('llaves de tarjetas de regalo (Permisos 4e-3)', () => {
  it('arma las tres llaves', () => {
    expect(llaveDeVenderTarjetas(OP, 150000)).toBe(`tarjetas:vender:${OP}:150000`)
    expect(llaveDeCancelarVentaDeTarjetas(ORDEN, OP)).toBe(`tarjetas:cancelar-venta:${ORDEN}:${OP}`)
    expect(llaveDeLiberarCancelacionDeTarjetas(ORDEN, OP)).toBe(`tarjetas:liberar-cancelacion:${ORDEN}:${OP}`)
  })

  it('los centavos de la venta son exactos', () => {
    expect(centavosDeLaVenta([{ amount: 0.1 }, { amount: 0.2 }, { amount: 1499.7 }])).toBe(150000)
  })

  it('el emisor del PIN acepta las llaves de tarjetas y rechaza otras formas', () => {
    const pide = (operationKey: string) =>
      createPermissionOverrideSchema.safeParse({
        params: { venueId: 'c' + 'v'.repeat(24) },
        body: { pin: '1234', permission: 'giftCards:sell', operationKey },
      }).success
    expect(pide(`tarjetas:vender:${OP}:150000`)).toBe(true)
    expect(pide(`tarjetas:cancelar-venta:${ORDEN}:${OP}`)).toBe(true)
    expect(pide(`tarjetas:liberar-cancelacion:${ORDEN}:${OP}`)).toBe(true)
    expect(pide(`tarjetas:vender:${OP}`)).toBe(false)
    expect(pide(`tarjetas:cancelar-venta:${ORDEN}`)).toBe(false)
    expect(pide(`tarjetas:cancelar-venta:${ORDEN}:a:b:c:d:e`)).toBe(false)
    expect(pide(`tarjetas:regalar:${ORDEN}:${OP}`)).toBe(false)
    expect(pide(`cuenta:cancelar:${ORDEN}`)).toBe(true) // regresión 4e-2
  })

  it('los topes de las llaves: venta de 11 dígitos y la llave más larga (119)', () => {
    const pide = (operationKey: string) =>
      createPermissionOverrideSchema.safeParse({
        params: { venueId: 'c' + 'v'.repeat(24) },
        body: { pin: '1234', permission: 'giftCards:sell', operationKey },
      }).success
    const llave64 = 'x'.repeat(64)
    expect(pide(llaveDeVenderTarjetas(OP, 99_999_999_999))).toBe(true) // 11 dígitos: 20 sobres de $9,999,999.99 = 19,999,999,800 centavos
    expect(pide(llaveDeVenderTarjetas(OP, 999_999_999_999))).toBe(true) // 12 dígitos, el tope
    expect(pide(llaveDeVenderTarjetas(OP, 9_999_999_999_999))).toBe(false)
    const masLarga = llaveDeLiberarCancelacionDeTarjetas(ORDEN, llave64)
    expect(masLarga).toHaveLength(119)
    expect(pide(masLarga)).toBe(true)
    expect(pide(llaveDeCancelarVentaDeTarjetas(ORDEN, 'x'.repeat(65)))).toBe(false)
    expect(pide(llaveDeCancelarVentaDeTarjetas(ORDEN, 'x'.repeat(7)))).toBe(false)
    expect(pide(llaveDeVenderTarjetas('x'.repeat(65), 1000))).toBe(false)
  })

  it('el texto de una llave de tarjetas que ya no sirve', () => {
    expect(new AutorizacionNoSirveError('NO_SIRVE', `tarjetas:vender:${OP}:1`).message).toBe(
      'La autorización ya no sirve para esta venta de tarjetas de regalo. Pide el PIN otra vez.',
    )
  })

  it('con autorizacion, la operationKey no lleva dos puntos; sin ella, la de hoy', () => {
    const s = (body: object) => operationKeyOnOrderConAutorizacionSchema.safeParse({ params: PARAMS, body }).success
    expect(s({ operationKey: 'mcp:a:b:c' })).toBe(true)
    expect(s({ operationKey: 'mcp:a:b:c', autorizacion: UUID })).toBe(false)
    expect(s({ operationKey: OP, autorizacion: 'no-uuid' })).toBe(false)
    expect(s({ operationKey: OP, autorizacion: UUID })).toBe(true)
    expect(s({ operationKey: OP, autorizacion: null })).toBe(true)
  })

  it('con autorizacion, la operationKey es de 8 a 64 sin dos puntos y dice «Clave de operación inválida»', () => {
    for (const schema of [operationKeyOnOrderConAutorizacionSchema, liberarCancelacionConAutorizacionSchema]) {
      const r = (operationKey: string, extra: object = {}) =>
        schema.safeParse({ params: PARAMS, body: { operationKey, confirmacionNoDevuelto: true, autorizacion: UUID, ...extra } })
      expect(r('x'.repeat(64)).success).toBe(true)
      expect(r('x'.repeat(8)).success).toBe(true)
      for (const mala of ['x'.repeat(65), 'x'.repeat(7), 'mcp:a:b:c']) {
        const falla = r(mala)
        expect(falla.success).toBe(false)
        if (!falla.success) expect(falla.error.issues.map(i => i.message)).toContain('Clave de operación inválida')
      }
      // sin autorizacion, la de hoy: con dos puntos y hasta 128
      expect(r('mcp:' + 'x'.repeat(100), { autorizacion: undefined }).success).toBe(true)
    }
  })

  it('liberar: lo de hoy + autorizacion + cancelacionDesde', () => {
    const s = (body: object) => liberarCancelacionConAutorizacionSchema.safeParse({ params: PARAMS, body }).success
    const base = { operationKey: OP, confirmacionNoDevuelto: true }
    expect(s(base)).toBe(true)
    expect(s({ ...base, confirmacionNoDevuelto: false })).toBe(false)
    expect(s({ ...base, autorizacion: UUID })).toBe(true)
    expect(s({ ...base, operationKey: 'mcp:a:b:c', autorizacion: UUID })).toBe(false)
    expect(s({ ...base, cancelacionDesde: '2026-12-21T10:00:00.000Z' })).toBe(true)
    expect(s({ ...base, cancelacionDesde: '2026-12-21T10:00:00-06:00' })).toBe(true)
    expect(s({ ...base, cancelacionDesde: 'ayer' })).toBe(false)
  })

  it('vender: createGiftCardOrderSchema acepta autorizacion opcional', () => {
    const body = {
      idempotencyKey: OP,
      sobres: [{ amount: 100, deliveryChannel: 'HANDED_TO_BUYER' }],
    }
    const s = (extra: object) => createGiftCardOrderSchema.safeParse({ params: { venueId: PARAMS.venueId }, body: { ...body, ...extra } })
    expect(s({}).success).toBe(true)
    expect(s({ autorizacion: UUID }).success).toBe(true)
    expect(s({ autorizacion: null }).success).toBe(true)
    expect(s({ autorizacion: 'no-uuid' }).success).toBe(false)
  })
})
