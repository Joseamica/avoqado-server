import { esLlaveDeAbrirCuenta, llaveDeAbrirCuenta } from '@/lib/llavesDeMesa'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'
import { AutorizacionNoSirveError } from '@/services/mobile/permission-override.mobile.service'

const LOCAL = '3f1c2a4e-9b7d-4c1e-8a2b-1d2e3f4a5b6c'
const ORDEN = 'c' + 'a'.repeat(24)

describe('la llave del PIN del gerente para abrir una cuenta (Permisos 4e-5)', () => {
  it('lleva el id local de la cuenta en minúsculas', () => {
    expect(llaveDeAbrirCuenta(LOCAL)).toBe(`mesa:abrir:${LOCAL}`)
    expect(llaveDeAbrirCuenta(LOCAL.toUpperCase())).toBe(`mesa:abrir:${LOCAL}`)
  })

  it.each([undefined, null, '', 'mesa-1', 42, [LOCAL], { id: LOCAL }, ` ${LOCAL}`, `${LOCAL}\n`, `${LOCAL}:1`])(
    'sin UUID (%j) → el centinela, que el emisor del PIN rechaza',
    localOrderId => {
      const llave = llaveDeAbrirCuenta(localOrderId)
      expect(llave).toBe('mesa:abrir:sin-cuenta')
      const pedido = { params: { venueId: 'v1' }, body: { pin: '1234', permission: 'tables:update', operationKey: llave } }
      expect(createPermissionOverrideSchema.safeParse(pedido).success).toBe(false)
    },
  )

  it('reconoce sólo la llave de abrir UNA cuenta', () => {
    expect(esLlaveDeAbrirCuenta(`mesa:abrir:${LOCAL}`)).toBe(true)
    for (const otra of [
      null,
      undefined,
      '',
      'mesa:abrir:sin-cuenta',
      `mesa:abrir:${LOCAL.toUpperCase()}`,
      `mesa:abrir:${LOCAL}:1`,
      `x-mesa:abrir:${LOCAL}`,
      `cuenta:cancelar:${ORDEN}`,
    ]) {
      expect([otra, esLlaveDeAbrirCuenta(otra)]).toEqual([otra, false])
    }
  })

  it.each([
    ['NO_SIRVE', `mesa:abrir:${LOCAL}`, 'La autorización ya no sirve para abrir esta cuenta. Pide el PIN otra vez.'],
    ['NO_SIRVE', `cuenta:cobrar-ajena:${ORDEN}`, 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.'],
    ['NO_SIRVE', `cuenta:cortesia:${ORDEN}:7:45000`, 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.'],
    ['NO_SIRVE', `cuenta:cargo:${ORDEN}:${ORDEN}:45000`, 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.'],
    ['NO_SIRVE', `pedido-en-linea:listo:${ORDEN}`, 'La autorización ya no sirve para este pedido. Pide el PIN otra vez.'],
    ['CUENTA_CAMBIO', `cuenta:cortesia:${ORDEN}:7:45000`, 'La cuenta cambió mientras se autorizaba. Revísala y pide el PIN otra vez.'],
  ] as const)('el texto de %s con %s', (motivo, llave, texto) => {
    const error = new AutorizacionNoSirveError(motivo, llave)
    expect([error.message, error.code, error.statusCode]).toEqual([texto, 'AUTORIZACION_NO_SIRVE', 403])
  })
})
