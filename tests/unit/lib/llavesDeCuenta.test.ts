import { llaveDeCancelarCuenta, llaveDeRegresarSaldo } from '@/lib/llavesDeCuenta'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'

const ORDEN = 'c' + 'a'.repeat(24)

describe('llaves de cuenta (Permisos 4e-2)', () => {
  it('arma las dos llaves de cuenta', () => {
    expect(llaveDeCancelarCuenta(ORDEN)).toBe(`cuenta:cancelar:${ORDEN}`)
    expect(llaveDeRegresarSaldo(ORDEN, 15000)).toBe(`cuenta:regresar-saldo-y-cancelar:${ORDEN}:15000`)
  })

  it('el emisor del PIN acepta las llaves de cuenta y rechaza otras formas', () => {
    const pide = (operationKey: string) =>
      createPermissionOverrideSchema.safeParse({
        params: { venueId: 'c' + 'v'.repeat(24) },
        body: { pin: '1234', permission: 'orders:cancel-unpaid', operationKey },
      }).success
    expect(pide(`cuenta:cancelar:${ORDEN}`)).toBe(true)
    expect(pide(`cuenta:regresar-saldo-y-cancelar:${ORDEN}:15000`)).toBe(true)
    expect(pide(`cuenta:regresar-saldo-y-cancelar:${ORDEN}`)).toBe(false)
    expect(pide(`cuenta:cancelar:${ORDEN}:15000`)).toBe(false)
    expect(pide(`cuenta:borrar:${ORDEN}`)).toBe(false)
    expect(pide('cuenta:cancelar:abc')).toBe(false)
    expect(pide(`pedido-en-linea:listo:${ORDEN}`)).toBe(true) // regresión 4e-1
  })
})
