/**
 * hz:d46b99a0 — el código de llegada: UNO por reserva y clase, derivado (nunca se guarda), en 2 dígitos con cero a la izquierda.
 */
import { codigoDeLaReserva } from '@/services/reservation/kioskCheckInCode.service'

const PEPPER_ANTES = process.env.OTP_PEPPER

beforeAll(() => {
  process.env.OTP_PEPPER = 'pepper-fijo-de-prueba-kiosco'
})
afterAll(() => {
  process.env.OTP_PEPPER = PEPPER_ANTES
})

describe('codigoDeLaReserva', () => {
  it('son 2 dígitos, como texto', () => {
    expect(codigoDeLaReserva('r1', 's1')).toMatch(/^\d{2}$/)
  })

  it('es el mismo cada vez (por eso «Reenviar» manda el mismo)', () => {
    expect(codigoDeLaReserva('r1', 's1')).toBe(codigoDeLaReserva('r1', 's1'))
  })

  it('cambia con la clase (con este pepper fijo)', () => {
    expect(codigoDeLaReserva('r1', 's1')).not.toBe(codigoDeLaReserva('r1', 's2'))
  })

  it('cubre los 100 valores, del «00» al «99» (el cero a la izquierda cuenta)', () => {
    const vistos = new Set(Array.from({ length: 2000 }, (_, i) => codigoDeLaReserva(`r${i}`, 's1')))
    expect(vistos.size).toBe(100)
    expect(vistos.has('07')).toBe(true)
  })

  it('sin OTP_PEPPER (o vacío) lanza, como lib/otp.ts: nunca un código con secreto vacío', () => {
    for (const valor of [undefined, '']) {
      if (valor === undefined) delete process.env.OTP_PEPPER
      else process.env.OTP_PEPPER = valor
      expect(() => codigoDeLaReserva('r1', 's1')).toThrow('OTP_PEPPER no está configurado')
    }
    process.env.OTP_PEPPER = 'pepper-fijo-de-prueba-kiosco'
  })

  it('depende del pepper: sin el secreto no se adivina', () => {
    const conUno = codigoDeLaReserva('r1', 's1')
    process.env.OTP_PEPPER = 'otro-pepper-de-prueba-kiosco'
    const valores = Array.from({ length: 50 }, (_, i) => codigoDeLaReserva(`r${i}`, 's1'))
    process.env.OTP_PEPPER = 'pepper-fijo-de-prueba-kiosco'
    expect(codigoDeLaReserva('r1', 's1')).toBe(conUno)
    expect(valores).not.toEqual(Array.from({ length: 50 }, (_, i) => codigoDeLaReserva(`r${i}`, 's1')))
  })
})
