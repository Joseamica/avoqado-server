/**
 * hz:a66e7173:D2 — adónde va lo que regresa a un lote (cancelar una venta o recibir el resto de un traslado).
 */
import { BatchStatus } from '@prisma/client'

import { destinoDeLoDevuelto } from '@/services/inventory/destinoDeLoDevuelto'

// Mediodía del 3-dic en México; su día empezó a las 06:00Z.
const INICIO_DE_HOY = new Date('2026-12-03T06:00:00Z')
const AYER = new Date('2026-12-02T12:00:00Z')
const MANANA = new Date('2026-12-04T12:00:00Z')

describe('destinoDeLoDevuelto', () => {
  beforeAll(() => jest.useFakeTimers({ now: new Date('2026-12-03T18:00:00Z') }))
  afterAll(() => jest.useRealTimers())

  it('🔴 un lote RETENIDO no revive: lo devuelto se queda fuera de la venta', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.QUARANTINED, expirationDate: null })).toBe('SE_QUEDA_FUERA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.QUARANTINED, expirationDate: MANANA })).toBe('SE_QUEDA_FUERA')
  })

  it('🔴 un lote CADUCADO no revive', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.EXPIRED, expirationDate: AYER })).toBe('SE_QUEDA_FUERA')
  })

  it('🔴 un lote AGOTADO que caducó AYER o antes queda caducado (el cron no mira los agotados)', () => {
    const unMsAntesDeHoy = new Date(INICIO_DE_HOY.getTime() - 1)
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: AYER })).toBe('CADUCA_AHORA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: unMsAntesDeHoy })).toBe('CADUCA_AHORA')
  })

  it('🔴 un lote AGOTADO que caduca HOY revive aunque ya pasó su hora: se vende el resto del día, como lo del anaquel (hz:nube0000:na8087e3)', () => {
    const hoyALas10 = new Date('2026-12-03T16:00:00Z')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: INICIO_DE_HOY })).toBe('A_LA_VENTA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: hoyALas10 })).toBe('A_LA_VENTA')
  })

  it('regresión: un lote AGOTADO vigente o sin fecha revive como siempre', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: MANANA })).toBe('A_LA_VENTA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: null })).toBe('A_LA_VENTA')
  })

  it('regresión: un lote ACTIVE revive aunque su fecha haya pasado (el cron lo caduca entero después)', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.ACTIVE, expirationDate: null })).toBe('A_LA_VENTA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.ACTIVE, expirationDate: AYER })).toBe('A_LA_VENTA')
  })
})
