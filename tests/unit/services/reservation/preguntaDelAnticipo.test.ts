import type { Prisma } from '@prisma/client'
import { palabraDelDeposito, pagoTodoAlReservar } from '@/services/reservation/preguntaDelAnticipo'

const cobro = (hoy: string, enLaCita: string, precioVariable = false) =>
  ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable }) as Prisma.JsonObject

describe('de quién es el depósito y si dejó algo pendiente (hz:0e9fdf20:D4)', () => {
  it.each<[string, Date | null, Prisma.JsonObject | null, boolean]>([
    ['dejó $300 de $800', null, cobro('300.00', '500.00'), false],
    ['pagó los $800', null, cobro('800.00', '0.00'), true],
    ['pagó todo, con un servicio de precio variable', null, cobro('800.00', '0.00', true), false],
    ['sin nada guardado', null, null, false],
    ['el personal le pidió el total', new Date(), cobro('800.00', '0.00'), false],
  ])('pagoTodoAlReservar: %s', (_caso, depositRequestedAt, cobroAceptado, es) =>
    expect(pagoTodoAlReservar({ depositRequestedAt, cobroAceptado })).toBe(es),
  )

  it('la palabra sale de quién lo pidió', () => {
    expect(palabraDelDeposito({ depositRequestedAt: null })).toBe('depósito')
    expect(palabraDelDeposito({ depositRequestedAt: new Date() })).toBe('anticipo')
  })
})
