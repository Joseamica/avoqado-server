import { kioscoConCodigo, nombreCorto, pistaDelCorreo, pistaDelTelefono } from '@/services/reservation/kioskCapacidad'

const A = { 'x-device-platform': 'ANDROID' }

describe('kioscoConCodigo', () => {
  it('reconoce la app nueva sólo por el encabezado de capacidades', () => {
    expect(kioscoConCodigo({ ...A, 'x-kiosk-capabilities': 'checkin-code-v1' })).toBe(true)
    expect(kioscoConCodigo({ ...A })).toBe(false)
    expect(kioscoConCodigo({ ...A, 'x-kiosk-capabilities': 'checkin-code-v2' })).toBe(false)
    expect(kioscoConCodigo({ ...A, 'x-kiosk-capabilities': 'otra, checkin-code-v1' })).toBe(true)
    expect(kioscoConCodigo({ ...A, 'x-kiosk-capabilities': ['otra', 'checkin-code-v1'] })).toBe(true)
    expect(kioscoConCodigo({ 'x-device-platform': 'IOS', 'x-kiosk-capabilities': 'checkin-code-v1' })).toBe(false)
    expect(kioscoConCodigo({ 'x-kiosk-capabilities': 'checkin-code-v1' })).toBe(false)
  })
})

describe('nombreCorto y pistas', () => {
  it('«Ana P.» venga en uno o dos campos', () => {
    expect(nombreCorto({ customer: { firstName: 'Ana Pérez', lastName: '' } })).toBe('Ana P.')
    expect(nombreCorto({ customer: { firstName: 'Ana', lastName: 'Pérez' } })).toBe('Ana P.')
    expect(nombreCorto({ customer: null, guestName: 'Luis Pérez Gómez' })).toBe('Luis P.')
    expect(nombreCorto({})).toBe('Invitado')
    expect(nombreCorto({ customer: { firstName: '', lastName: null }, guestName: 'Rosa Díaz' })).toBe('Rosa D.')
  })
  it('pistas', () => {
    expect(pistaDelTelefono('5512345665')).toBe('65')
    expect(pistaDelTelefono('+52 55 1234 5665')).toBe('65')
    expect(pistaDelTelefono('5')).toBeNull()
    expect(pistaDelTelefono(null)).toBeNull()
    expect(pistaDelCorreo('ana@gmail.com')).toBe('an•••@gmail.com')
    expect(pistaDelCorreo('a@x.mx')).toBe('•••@x.mx')
    expect(pistaDelCorreo('ab@x.mx')).toBe('•••@x.mx')
    expect(pistaDelCorreo('sin-arroba')).toBeNull()
    expect(pistaDelCorreo(null)).toBeNull()
  })
})
