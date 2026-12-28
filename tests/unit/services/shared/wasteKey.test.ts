import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'
import { AutorizacionNoSirveError } from '@/services/mobile/permission-override.mobile.service'
import { llaveDeRegistrarMerma } from '@/services/shared/wasteKey'

const FOLIO = '3f1c2a4e-9b7d-4c1e-8a2b-1d2e3f4a5b6c'

describe('la llave del PIN del gerente para registrar una merma (Permisos 4e-4)', () => {
  it('la llave lleva el folio en minúsculas', () => {
    expect(llaveDeRegistrarMerma(FOLIO.toUpperCase())).toBe(`merma:${FOLIO}`)
  })

  it('el emisor del PIN acepta la llave de merma y rechaza otras formas', () => {
    const pide = (operationKey: string) =>
      createPermissionOverrideSchema.safeParse({
        params: { venueId: 'c' + 'v'.repeat(24) },
        body: { pin: '1234', permission: 'inventory:log-waste', operationKey },
      }).success
    expect(pide(`merma:${FOLIO}`)).toBe(true)
    expect(pide('merma:')).toBe(false)
    expect(pide(`merma:${FOLIO}:2`)).toBe(false)
    expect(pide('merma:00000000-0000-0000-0000-000000000000')).toBe(false)
    // La ruta arma la llave en minúsculas: un PIN pedido con el folio en mayúsculas nunca serviría.
    expect(pide(`merma:${FOLIO.toUpperCase()}`)).toBe(false)
  })

  it('el texto de una llave de merma que ya no sirve', () => {
    expect(new AutorizacionNoSirveError('NO_SIRVE', `merma:${FOLIO}`).message).toBe(
      'La autorización ya no sirve para esta merma. Pide el PIN otra vez.',
    )
  })

  it.each([
    ['NO_SIRVE', 'cuenta:cancelar:c1', 'La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.'],
    ['NO_SIRVE', 'tarjetas:vender:a:1', 'La autorización ya no sirve para esta venta de tarjetas de regalo. Pide el PIN otra vez.'],
    ['NO_SIRVE', 'pedido-en-linea:listo:c1', 'La autorización ya no sirve para este pedido. Pide el PIN otra vez.'],
    ['NO_SIRVE', undefined, 'La autorización ya no sirve para este pedido. Pide el PIN otra vez.'],
    ['GERENTE', `merma:${FOLIO}`, 'El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.'],
    ['CIERRE', undefined, 'La autorización no sirve para cerrar esta caja. Pide el PIN otra vez.'],
  ] as const)('los demás textos siguen igual: %s con %s', (motivo, llave, texto) => {
    const error = new AutorizacionNoSirveError(motivo, llave)
    expect([error.message, error.code, error.statusCode]).toEqual([texto, 'AUTORIZACION_NO_SIRVE', 403])
  })
})
