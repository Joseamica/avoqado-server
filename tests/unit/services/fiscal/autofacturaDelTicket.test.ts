/**
 * hz:b0c28cec:D3 (Codex r1 #3, r2 #2 y #3): la regla única de lo que cierra el QR del ticket (la leen el GET y el POST públicos,
 * el «…y factura» del ticket y los recibos, y el MCP).
 */
import {
  csdExpiresAtSinComercio,
  fueraDelMesEnCurso,
  motivosQueCierranElQr,
  motivosQueCierranElQrSinComercio,
  MOTIVO_QR_CSD_NO_ACTIVO,
  MOTIVO_QR_CSD_VENCIDO,
  MOTIVO_QR_FUERA_DEL_MES,
} from '@/services/fiscal/autofacturaDelTicket'

const AHORA = new Date('2026-07-01T18:00:00Z') // 1-jul 12:00 en México

describe('autofacturaDelTicket', () => {
  it('el mes se mide en hora de México: 30-jun 22:00 MX (1-jul en UTC) es del mes pasado', () => {
    expect(fueraDelMesEnCurso(new Date('2026-07-01T04:00:00Z'), AHORA)).toBe(true)
    expect(fueraDelMesEnCurso(new Date('2026-07-01T07:00:00Z'), AHORA)).toBe(false)
  })

  it('mismo mes de otro año ⇒ fuera', () => {
    expect(fueraDelMesEnCurso(new Date('2025-07-15T18:00:00Z'), AHORA)).toBe(true)
  })

  it('CSD activo, sin vencimiento y cuenta del mes ⇒ nada lo cierra', () => {
    expect(motivosQueCierranElQr({ csdStatus: 'ACTIVE', csdExpiresAt: null }, new Date('2026-07-01T07:00:00Z'), AHORA)).toEqual([])
  })

  it.each(['NONE', 'UPLOADED', 'EXPIRED', 'RESTRICTED', undefined])('CSD %s ⇒ cerrado', csdStatus => {
    expect(motivosQueCierranElQr({ csdStatus }, null, AHORA)).toEqual([MOTIVO_QR_CSD_NO_ACTIVO])
  })

  it('sin emisor ⇒ cerrado', () => {
    expect(motivosQueCierranElQr(null, null, AHORA)).toEqual([MOTIVO_QR_CSD_NO_ACTIVO])
  })

  it('🔴 r2 #3: «activo» con la fecha de vencimiento ya pasada ⇒ cerrado', () => {
    expect(motivosQueCierranElQr({ csdStatus: 'ACTIVE', csdExpiresAt: new Date('2026-06-30T00:00:00Z') }, null, AHORA)).toEqual([
      MOTIVO_QR_CSD_VENCIDO,
    ])
  })

  it('«activo» con vencimiento futuro ⇒ abierto', () => {
    expect(motivosQueCierranElQr({ csdStatus: 'ACTIVE', csdExpiresAt: new Date('2027-01-01T00:00:00Z') }, null, AHORA)).toEqual([])
  })

  it('sin fecha de la cuenta no aplica la regla del mes (bundles armados a mano)', () => {
    expect(motivosQueCierranElQr({ csdStatus: 'ACTIVE' }, undefined, AHORA)).toEqual([])
  })

  it('otro mes y CSD sin activar ⇒ los dos motivos', () => {
    expect(motivosQueCierranElQr({ csdStatus: 'NONE' }, new Date('2026-06-15T18:00:00Z'), AHORA)).toEqual([
      MOTIVO_QR_FUERA_DEL_MES,
      MOTIVO_QR_CSD_NO_ACTIVO,
    ])
  })
})

// hz:b0c28cec:D3 (founder: «arregla sin romper lo que ya tenemos»): la regla sólo cierra el QR de un RFC sin comercio.
describe('sólo un RFC sin comercio', () => {
  const ahora = new Date('2026-07-01T18:00:00Z')
  const malo = {
    emisor: { csdStatus: 'ACTIVE', csdExpiresAt: new Date('2026-06-01T00:00:00Z') },
    orderCreatedAt: new Date('2026-06-15T18:00:00Z'),
  }

  it('RFC sin comercio ⇒ aplica (otro mes y CSD vencido por fecha)', () => {
    expect(motivosQueCierranElQrSinComercio({ ...malo, rfcSinComercio: true }, ahora)).toEqual([
      MOTIVO_QR_FUERA_DEL_MES,
      MOTIVO_QR_CSD_VENCIDO,
    ])
    expect(csdExpiresAtSinComercio({ ...malo, rfcSinComercio: true })).toEqual(malo.emisor.csdExpiresAt)
  })

  it('control — venta con comercio ⇒ no aplica (como antes)', () => {
    expect(motivosQueCierranElQrSinComercio(malo, ahora)).toEqual([])
    expect(motivosQueCierranElQrSinComercio({ emisor: { csdStatus: 'EXPIRED' } }, ahora)).toEqual([])
    expect(csdExpiresAtSinComercio(malo)).toBeUndefined()
  })
})
