import { AreaTicketStatus } from '@prisma/client'
import { textoDelValeNoDisponible } from '../../../../src/services/mobile/areaTicketTextos'

describe('textoDelValeNoDisponible (hz:f32fb920:D1)', () => {
  it('un vale cobrado o entregado dice que ya se cobró, sin el estado en inglés', () => {
    expect(textoDelValeNoDisponible(AreaTicketStatus.DELIVERED)).toBe('Este vale ya se cobró.')
    expect(textoDelValeNoDisponible(AreaTicketStatus.PAID)).toBe('Este vale ya se cobró.')
  })

  it('cancelado, vencido y en otro cobro dicen qué pasó', () => {
    expect(textoDelValeNoDisponible(AreaTicketStatus.CANCELLED)).toBe('Este vale se canceló.')
    expect(textoDelValeNoDisponible(AreaTicketStatus.EXPIRED)).toBe('Este vale ya venció.')
    expect(textoDelValeNoDisponible(AreaTicketStatus.ISSUED, true)).toBe('Este vale ya está en otro cobro.')
  })

  it('ningún texto deja ver el nombre del estado', () => {
    for (const status of Object.values(AreaTicketStatus)) {
      expect(textoDelValeNoDisponible(status)).not.toMatch(/[A-Z]{4,}/)
    }
  })
})
