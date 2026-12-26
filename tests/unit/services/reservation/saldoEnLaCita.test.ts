import { Prisma } from '@prisma/client'
import { enLaCitaAceptado } from '@/services/reservation/saldoEnLaCita'

// hz:0e9fdf20:D4: lo que el CLIENTE todavía paga en la cita, según lo que aceptó al reservar en línea y lo que pasó con su depósito.
describe('enLaCitaAceptado: el depósito que se pagó al reservar en línea (total $800)', () => {
  const cobro = (hoy: string, enLaCita: string) => ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable: false })
  const DEJO_300 = cobro('300.00', '500.00')
  const PAGO_TODO = cobro('800.00', '0.00')

  it.each<[string, ReturnType<typeof cobro>, Record<string, unknown>, number | null]>([
    ['PAID, dejó 300', DEJO_300, { depositAmount: 300 }, 500],
    ['devuelto, dejó 300', DEJO_300, { depositAmount: 300, depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }, 800],
    ['devolución fallida', DEJO_300, { depositAmount: 300, refundStatus: 'FAILED' }, 800],
    ['en disputa', DEJO_300, { depositAmount: 300, depositStatus: 'DISPUTED' }, 800],
    ['pagó todo y se le devolvió', PAGO_TODO, { depositAmount: 800, refundStatus: 'PENDING' }, 800],
    ['pagó todo', PAGO_TODO, { depositAmount: 800 }, null],
    ['todavía no lo paga', DEJO_300, { depositAmount: 300, depositStatus: 'PENDING', depositPaidAt: null }, 500],
  ])('falta pagar: %s', (_caso, aceptado, { depositAmount, ...extra }, esperado) => {
    const deposito = {
      depositRequestedAt: null,
      depositStatus: 'PAID' as const,
      depositPaidAt: new Date(),
      refundStatus: null,
      depositAmount: new Prisma.Decimal(depositAmount as number),
      ...extra,
    }
    expect(enLaCitaAceptado(aceptado, 'CONFIRMED', deposito)).toBe(esperado)
  })
})
