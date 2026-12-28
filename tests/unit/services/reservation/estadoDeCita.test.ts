/**
 * hz:fa9494ad:D12: los rechazos por estado de una cita (o de la lista de espera) dicen el estado en español, nunca el enum crudo
 * («…con estado CANCELLED»). Lo lee RECEPCIÓN en el POS, el panel y el MCP.
 */
import { laCitaEsta, laEntradaEsta } from '@/services/reservation/estadoDeCita'

describe('estadoDeCita', () => {
  it('cada estado de una cita en español, sin el enum', () => {
    expect(laCitaEsta('PENDING')).toBe('la cita está pendiente')
    expect(laCitaEsta('CONFIRMED')).toBe('la cita está confirmada')
    expect(laCitaEsta('CHECKED_IN')).toBe('la cita ya está marcada como «Llegó»')
    expect(laCitaEsta('COMPLETED')).toBe('la cita ya está completada')
    expect(laCitaEsta('CANCELLED')).toBe('la cita ya está cancelada')
    expect(laCitaEsta('NO_SHOW')).toBe('la cita está marcada como «No se presentó»')
    expect(laCitaEsta('ALGO_NUEVO')).toBe('la cita cambió de estado')
  })

  it('cada estado de la lista de espera en español, sin el enum', () => {
    expect(laEntradaEsta('WAITING')).toBe('sigue en espera')
    expect(laEntradaEsta('NOTIFIED')).toBe('ya se le avisó')
    expect(laEntradaEsta('PROMOTED')).toBe('ya se convirtió en cita')
    expect(laEntradaEsta('EXPIRED')).toBe('ya venció')
    expect(laEntradaEsta('CANCELLED')).toBe('ya está cancelada')
    expect(laEntradaEsta('ALGO_NUEVO')).toBe('cambió de estado')
  })

  it('ningún mensaje de rechazo por estado de reservas pone el enum crudo', () => {
    const fs = require('fs') as typeof import('fs')
    const archivos = [
      'src/services/dashboard/reservation.dashboard.service.ts',
      'src/services/dashboard/reservationWaitlist.service.ts',
      'src/services/reservation/checkIn.service.ts',
      'src/services/reservation/kioskCheckInCode.service.ts',
      'src/services/reservation/undoNoShow.service.ts',
    ]
    for (const a of archivos) {
      const texto = fs.readFileSync(a, 'utf8')
      expect({ a, crudo: /(con|en) estado \$\{/.test(texto) }).toEqual({ a, crudo: false })
    }
  })
})
