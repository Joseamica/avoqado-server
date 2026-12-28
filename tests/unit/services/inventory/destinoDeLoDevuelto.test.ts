/**
 * hz:a66e7173:D2 — adónde va lo que regresa a un lote (cancelar una venta o recibir el resto de un traslado).
 */
import { BatchStatus } from '@prisma/client'

import { destinoDeLoDevuelto } from '@/services/inventory/destinoDeLoDevuelto'

const AHORA = new Date('2026-12-03T12:00:00Z')
const AYER = new Date('2026-12-02T12:00:00Z')
const MANANA = new Date('2026-12-04T12:00:00Z')

describe('destinoDeLoDevuelto', () => {
  it('🔴 un lote RETENIDO no revive: lo devuelto se queda fuera de la venta', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.QUARANTINED, expirationDate: null }, AHORA)).toBe('SE_QUEDA_FUERA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.QUARANTINED, expirationDate: MANANA }, AHORA)).toBe('SE_QUEDA_FUERA')
  })

  it('🔴 un lote CADUCADO no revive', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.EXPIRED, expirationDate: AYER }, AHORA)).toBe('SE_QUEDA_FUERA')
  })

  it('🔴 un lote AGOTADO cuya fecha ya pasó queda caducado (el cron no mira los agotados)', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: AYER }, AHORA)).toBe('CADUCA_AHORA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: AHORA }, AHORA)).toBe('CADUCA_AHORA')
  })

  // Con el día en vez de la hora, cancelar dos pedidos del último kilo de un lote que caduca hoy dejaba 1 kg a la venta sin fecha.
  it('🔴 sin reloj mira la HORA, no el día: el agotado que venció hace un minuto queda caducado', () => {
    jest.useFakeTimers({ now: AHORA })
    try {
      const haceUnMinuto = new Date(AHORA.getTime() - 60_000)
      expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: haceUnMinuto })).toBe('CADUCA_AHORA')
    } finally {
      jest.useRealTimers()
    }
  })

  it('regresión: un lote AGOTADO vigente o sin fecha revive como siempre', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: MANANA }, AHORA)).toBe('A_LA_VENTA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.DEPLETED, expirationDate: null }, AHORA)).toBe('A_LA_VENTA')
  })

  it('regresión: un lote ACTIVE revive aunque su fecha haya pasado (el cron lo caduca entero después)', () => {
    expect(destinoDeLoDevuelto({ status: BatchStatus.ACTIVE, expirationDate: null }, AHORA)).toBe('A_LA_VENTA')
    expect(destinoDeLoDevuelto({ status: BatchStatus.ACTIVE, expirationDate: AYER }, AHORA)).toBe('A_LA_VENTA')
  })
})
