/**
 * Planes editables F2 (Task 9): con qué versión de la oferta entró la suscripción de Stripe de un plan.
 *
 * La metadata la escribe Avoqado al crear o al cambiar el plan (`planFeaturesVersion` + `planFeaturesTier`); el ligado de la fila
 * la copia a `VenueFeature.planOfferVersionNumber` en cada aviso. `null` en la columna = 1.
 */
import { cambioDeEntradaSinTraslado, entradaDeLaFila, metadataDeFunciones, versionDeLaMetadata } from '@/services/access/versionDeEntrada'
import { funcionesClasicas, REPARTO_V1, versionEn, type Repartos } from '@/services/access/repartoDePlanes'

describe('metadataDeFunciones', () => {
  it('escribe las dos claves nuevas, nunca planOfferVersion', () => {
    expect(metadataDeFunciones(3, 'PREMIUM')).toEqual({ planFeaturesVersion: '3', planFeaturesTier: 'PREMIUM' })
  })

  it.each([0, -1, 1.5, NaN])('una versión que no es entero ≥ 1 (%p) es un error de programación', v => {
    expect(() => metadataDeFunciones(v, 'PRO')).toThrow()
  })
})

describe('versionDeLaMetadata: entero ≥ 1 o null, nunca NaN', () => {
  it.each([
    [{ planFeaturesVersion: '3' }, 3],
    [{ planFeaturesVersion: '12' }, 12],
    [{}, null],
    [null, null],
    [undefined, null],
    [{ planFeaturesVersion: '' }, null],
    [{ planFeaturesVersion: 'abc' }, null],
    [{ planFeaturesVersion: '0' }, null],
    [{ planFeaturesVersion: '-2' }, null],
    [{ planFeaturesVersion: '1.5' }, null],
    [{ planFeaturesVersion: ' 3' }, null],
    [{ planFeaturesVersion: '99999999999999999999' }, null],
  ])('%p → %p', (metadata, esperado) => {
    const v = versionDeLaMetadata(metadata as never)
    expect(v).toBe(esperado)
    expect(Number.isNaN(v)).toBe(false)
  })
})

describe('entradaDeLaFila', () => {
  const de = (tier: string, version: string) => ({ planFeaturesTier: tier, planFeaturesVersion: version })

  it.each(['NUEVA', 'TRASLADO', 'MISMA'] as const)('metadata del tier de la fila (%s) → su versión', llegada => {
    expect(entradaDeLaFila('PREMIUM', llegada, de('PREMIUM', '3'))).toEqual({ tipo: 'ESCRIBIR', version: 3 })
  })

  it('metadata del tier de la fila con una versión rota → null (= 1)', () => {
    expect(entradaDeLaFila('PRO', 'NUEVA', de('PRO', 'basura'))).toEqual({ tipo: 'ESCRIBIR', version: null })
  })

  it('misma suscripción en el mismo plan, con la metadata de otro tier o sin ella → no la toca', () => {
    expect(entradaDeLaFila('PREMIUM', 'MISMA', de('PRO', '1'))).toEqual({ tipo: 'CONSERVAR' })
    expect(entradaDeLaFila('PRO', 'MISMA', {})).toEqual({ tipo: 'CONSERVAR' })
    expect(entradaDeLaFila('PRO', 'MISMA', null)).toEqual({ tipo: 'CONSERVAR' })
  })

  it('suscripción nueva sin ninguna de las dos claves → null (= 1); también la vieja del editor que sólo trae planOfferVersion', () => {
    expect(entradaDeLaFila('PRO', 'NUEVA', {})).toEqual({ tipo: 'ESCRIBIR', version: null })
    expect(entradaDeLaFila('PRO', 'NUEVA', undefined)).toEqual({ tipo: 'ESCRIBIR', version: null })
    expect(entradaDeLaFila('PRO', 'NUEVA', { planOfferVersion: '2' })).toEqual({ tipo: 'ESCRIBIR', version: null })
  })

  it('traslado sin las claves, o con la metadata de otro tier → cambio hecho fuera de Avoqado', () => {
    expect(entradaDeLaFila('PREMIUM', 'TRASLADO', {})).toEqual({ tipo: 'FUERA_DE_AVOQADO' })
    expect(entradaDeLaFila('PREMIUM', 'TRASLADO', de('PRO', '1'))).toEqual({ tipo: 'FUERA_DE_AVOQADO' })
    expect(entradaDeLaFila('PREMIUM', 'NUEVA', de('PRO', '1'))).toEqual({ tipo: 'FUERA_DE_AVOQADO' })
  })
})

describe('cambioDeEntradaSinTraslado (renovar, recuperar un impago, reactivar, un aviso repetido)', () => {
  it('la misma versión → no escribe nada', () => {
    expect(cambioDeEntradaSinTraslado('PRO', 2, { planFeaturesTier: 'PRO', planFeaturesVersion: '2' })).toEqual({})
  })

  it('sin las claves o con la metadata de otro tier → no escribe nada', () => {
    expect(cambioDeEntradaSinTraslado('PRO', null, {})).toEqual({})
    expect(cambioDeEntradaSinTraslado('PREMIUM', 3, { planFeaturesTier: 'PRO', planFeaturesVersion: '1' })).toEqual({})
  })

  it('la metadata de su tier con otra versión (hubo una reentrada) → la reemplaza', () => {
    expect(cambioDeEntradaSinTraslado('PRO', 1, { planFeaturesTier: 'PRO', planFeaturesVersion: '4' })).toEqual({
      planOfferVersionNumber: 4,
    })
  })
})

describe('versionEn: la versión que regía en una fecha', () => {
  const r: Repartos = {
    vigente: 3,
    versiones: [
      { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
      { numero: 2, publicadaEn: new Date('2026-10-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
      { numero: 3, publicadaEn: new Date('2026-11-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
    ],
  }

  it('la de mayor número publicada en o antes de la fecha', () => {
    expect(versionEn(r, new Date('2026-11-15T00:00:00Z'))).toBe(3)
    expect(versionEn(r, new Date('2026-11-01T00:00:00Z'))).toBe(3)
    expect(versionEn(r, new Date('2026-10-20T00:00:00Z'))).toBe(2)
  })

  it('antes de cualquier publicación con fecha → 1', () => {
    expect(versionEn(r, new Date('2026-01-01T00:00:00Z'))).toBe(1)
  })
})
