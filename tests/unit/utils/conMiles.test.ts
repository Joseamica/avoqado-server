import { conMiles } from '@/utils/conMiles'

describe('conMiles (hz:7b93121d:D8)', () => {
  it.each([
    ['0.00', '0.00'],
    ['999.99', '999.99'],
    ['1000.00', '1,000.00'],
    ['12345.5', '12,345.5'],
    ['1234567.89', '1,234,567.89'],
    ['123456789.00', '123,456,789.00'],
    ['1000', '1,000'],
    ['-1500.25', '-1,500.25'],
  ])('«%s» → «%s»', (entrada, esperado) => {
    expect(conMiles(entrada)).toBe(esperado)
  })

  it('no toca los decimales largos del precio unitario del correo', () => {
    expect(conMiles('10000.0151')).toBe('10,000.0151')
    expect(conMiles('0.00012345')).toBe('0.00012345')
  })
})
