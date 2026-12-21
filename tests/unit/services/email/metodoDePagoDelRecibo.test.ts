/** D3 (hz:abdd85a0:D3): el recibo por correo nunca le enseña al CLIENTE un código en inglés ni sin acentos. */
import { PaymentMethod } from '@prisma/client'
import { METODOS_DE_PAGO_DEL_RECIBO, metodoDePagoDelRecibo } from '@/services/email.service'

describe('método de pago del recibo por correo', () => {
  it('cada método del schema tiene su nombre en español', () => {
    for (const m of Object.values(PaymentMethod)) expect(METODOS_DE_PAGO_DEL_RECIBO[m]).toBeTruthy()
  })

  it('los que antes salían crudos', () => {
    expect(metodoDePagoDelRecibo('DIGITAL_WALLET')).toBe('Cartera digital')
    expect(metodoDePagoDelRecibo('BANK_TRANSFER')).toBe('Transferencia')
    expect(metodoDePagoDelRecibo('CRYPTOCURRENCY')).toBe('Cripto')
    expect(metodoDePagoDelRecibo('OTHER')).toBe('Otro método')
  })

  it('con sus acentos', () => {
    expect(metodoDePagoDelRecibo('CREDIT_CARD')).toBe('Tarjeta de crédito')
    expect(metodoDePagoDelRecibo('DEBIT_CARD')).toBe('Tarjeta de débito')
  })

  it('un valor nuevo sin traducir no sale en inglés', () => {
    expect(metodoDePagoDelRecibo('ALGO_NUEVO')).toBe('Otro método')
  })

  it('🔴 hz:86fd7984:D1: un cobro OTHER con nombre sale con su nombre; sin nombre, «Otro método»', () => {
    expect(metodoDePagoDelRecibo('OTHER', 'Tarjeta de regalo')).toBe('Tarjeta de regalo')
    expect(metodoDePagoDelRecibo('OTHER', undefined)).toBe('Otro método')
    expect(metodoDePagoDelRecibo('CASH', 'Efectivo · máquina')).toBe('Efectivo')
  })

  it('regresión: los de siempre', () => {
    expect(metodoDePagoDelRecibo('CASH')).toBe('Efectivo')
    expect(metodoDePagoDelRecibo(undefined)).toBe('N/A')
  })
})
