import { motivoPinNuevoInvalido, pinNuevoSchema, optionalClearablePinNuevoSchema, PIN_ERROR_MESSAGE, PIN_NUEVO_8_MESSAGE } from '../../../src/schemas/common/pin.schema'
import { grantVenueAccessSchema } from '../../../src/routes/superadmin/venue-access.schemas'
import { switchUserSchema } from '../../../src/schemas/mobile/switchUser.mobile.schema'
import { pinLoginSchema } from '../../../src/schemas/tpv.schema'

describe('PIN nuevo: 4-10 dígitos y nunca 8', () => {
  it.each(['1234', '1234567', '123456789', '1234567890'])('%s sirve', pin => {
    expect(motivoPinNuevoInvalido(pin)).toBeNull()
  })
  it('8 dígitos se rechaza con su copy', () => {
    expect(motivoPinNuevoInvalido('12345678')).toBe(PIN_NUEVO_8_MESSAGE)
  })
  it.each(['123', '12a4', '12345678901', ''])('%s no cumple el formato', pin => {
    expect(motivoPinNuevoInvalido(pin)).toBe(PIN_ERROR_MESSAGE)
  })
  it('pinNuevoSchema rechaza 8 y acepta 7', () => {
    expect(pinNuevoSchema.safeParse('12345678').success).toBe(false)
    expect(pinNuevoSchema.safeParse('1234567').success).toBe(true)
  })
  it('la versión que se puede vaciar acepta vacío y null, rechaza 8', () => {
    expect(optionalClearablePinNuevoSchema.safeParse('').success).toBe(true)
    expect(optionalClearablePinNuevoSchema.safeParse(null).success).toBe(true)
    expect(optionalClearablePinNuevoSchema.safeParse(undefined).success).toBe(true)
    expect(optionalClearablePinNuevoSchema.safeParse('12345678').success).toBe(false)
  })
  it('el acceso por sucursal acepta 7 (antes 4-6) y rechaza 8', () => {
    const body = (pin: string) => ({ params: { venueId: 'v1' }, body: { grants: [{ staffId: 's1', role: 'WAITER', pin }] } })
    expect(grantVenueAccessSchema.safeParse(body('1234567')).success).toBe(true)
    expect(grantVenueAccessSchema.safeParse(body('12345678')).success).toBe(false)
  })
})

describe('los LECTORES siguen aceptando PINs históricos de 8', () => {
  it('cambio de usuario acepta 12345678', () => {
    expect(switchUserSchema.safeParse({ params: { venueId: 'v1' }, body: { pin: '12345678' } }).success).toBe(true)
  })
  it('login de la TPV acepta 12345678', () => {
    expect(pinLoginSchema.safeParse({ params: { venueId: 'cjld2cjxh0000qzrmn831i7rn' }, body: { pin: '12345678', serialNumber: 'AB-12' } }).success).toBe(true)
  })
})
