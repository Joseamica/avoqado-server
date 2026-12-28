import { fechaDeCalendario } from '@/config/envHelpers'

describe('fechaDeCalendario (CORREOS_DE_LA_PRUEBA_DESDE)', () => {
  it('acepta un día que existe', () => {
    expect(fechaDeCalendario('2027-01-15')).toBe('2027-01-15')
    expect(fechaDeCalendario(' 2028-02-29 ')).toBe('2028-02-29')
  })
  it.each(['2027-02-30', '2027-13-01', '15/01/2027', '2027-1-5', 'mañana', 'true', '2027-01-15T00:00:00Z'])('«%s» no es una fecha', v =>
    expect(fechaDeCalendario(v)).toBeNull(),
  )
})
