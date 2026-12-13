import { esSesionDelPanel } from '@/services/access/duenoDeEstaOrganizacion'

// hz:f65dda20:D4 (Codex r7 #1): la sesión de quien todavía no acepta su invitación no es «su panel»: una membresía de dueña
// que Soporte dejó lista antes de la aceptación no abre nada de la organización desde esa sesión.
describe('esSesionDelPanel', () => {
  it('su panel normal: sí', () => {
    expect(esSesionDelPanel({ userId: 's1', venueId: 'v1' })).toBe(true)
  })
  it('la sesión de una invitación pendiente: no', () => {
    expect(esSesionDelPanel({ userId: 's1', venueId: 'pending-invitation' })).toBe(false)
  })
  it('ayuda por WhatsApp, aparato por PIN y «Ver como»: no, como antes', () => {
    expect(esSesionDelPanel({ userId: 's1', venueId: 'support-personal' })).toBe(false)
    expect(esSesionDelPanel({ userId: 's1', venueId: 'v1', origen: 'POS' })).toBe(false)
    expect(esSesionDelPanel({ userId: 's1', venueId: 'v1', terminalSerialNumber: 'AVQD-1' })).toBe(false)
    expect(esSesionDelPanel({ userId: 's1', venueId: 'v1', isImpersonating: true })).toBe(false)
  })
})
