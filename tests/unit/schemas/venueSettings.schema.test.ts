import { Request, Response } from 'express'
import { UpdateVenueSettingsSchema } from '../../../src/schemas/dashboard/venueSettings.schema'
import { validateRequest } from '../../../src/middlewares/validation'
import { BadRequestError } from '../../../src/errors/AppError'

const parseBody = (body: unknown) => UpdateVenueSettingsSchema.safeParse({ params: { venueId: 'v1' }, body })

describe('UpdateVenueSettingsSchema googleReviewLink', () => {
  it('accepts a valid Place ID', () => {
    const r = parseBody({ googleReviewLink: 'ChIJ12345abc' })
    expect(r.success).toBe(true)
  })
  it('coerces empty string to null (clearing)', () => {
    const r = parseBody({ googleReviewLink: '' })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.googleReviewLink).toBeNull()
  })
  it('accepts explicit null', () => {
    const r = parseBody({ googleReviewLink: null })
    expect(r.success).toBe(true)
  })
  it('rejects a non-Google URL', () => {
    const r = parseBody({ googleReviewLink: 'https://facebook.com/x' })
    expect(r.success).toBe(false)
  })
  it('still accepts a body without the field (optional)', () => {
    const r = parseBody({ notifyBadReviews: false })
    expect(r.success).toBe(true)
  })
})

describe('UpdateVenueSettingsSchema cash reconciliation opt-in', () => {
  it.each([true, false])('accepts and preserves cashReconciliationEnabled=%s', value => {
    const result = parseBody({ cashReconciliationEnabled: value })

    expect(result.success).toBe(true)
    if (result.success) expect(result.data.body.cashReconciliationEnabled).toBe(value)
  })

  it('rejects non-boolean activation values', () => {
    expect(parseBody({ cashReconciliationEnabled: 'true' }).success).toBe(false)
  })
})

// La hora de corte de la «salida olvidada» por sucursal (founder 26-nov: «A»).
describe('UpdateVenueSettingsSchema salidaOlvidadaCorte', () => {
  it.each(['22:00', '04:00', '00:00', '23:59'])('acepta %s', v => {
    const r = parseBody({ salidaOlvidadaCorte: v })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.salidaOlvidadaCorte).toBe(v)
  })
  it('null regresa a la de fábrica', () => {
    const r = parseBody({ salidaOlvidadaCorte: null })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.salidaOlvidadaCorte).toBeNull()
  })
  it.each(['24:00', '22:60', '7:00', '22', 'diez', ''])('rechaza %s con mensaje en español', v => {
    const r = parseBody({ salidaOlvidadaCorte: v })
    expect(r.success).toBe(false)
    if (!r.success) expect(r.error.issues[0].message).toBe('La hora de corte debe ir de 00:00 a 23:59, como 22:00')
  })
})

describe('UpdateVenueSettingsSchema cashRoundingMode (redondeo de efectivo)', () => {
  it.each(['OFF', 'DOWN', 'NEAREST', 'UP'])('acepta y conserva %s', cashRoundingMode => {
    const r = parseBody({ cashRoundingMode })
    expect(r.success && r.data.body).toEqual({ cashRoundingMode })
  })

  it('es opcional: un PUT que no lo trae no lo inventa', () => {
    const r = parseBody({ enableShifts: false })
    expect(r.success && r.data.body).toEqual({ enableShifts: false })
  })

  it.each(['ARRIBA', 'up', null, 50])('el PUT con %j responde 400 en español', async cashRoundingMode => {
    const next = jest.fn()
    await validateRequest(UpdateVenueSettingsSchema)(
      { body: { cashRoundingMode }, query: {}, params: { venueId: 'v1' } } as unknown as Request,
      {} as Response,
      next,
    )
    const err = next.mock.calls[0][0]
    expect(err).toBeInstanceOf(BadRequestError)
    expect(err.statusCode).toBe(400)
    expect(err.message).toContain('El redondeo de efectivo debe ser')
  })
})

describe('UpdateVenueSettingsSchema reviewQuestion', () => {
  it.each([
    ['  ¿Qué tal\n  tu corte?  ', '¿Qué tal tu corte?'],
    ['   ', null],
    [null, null],
  ])('%j se guarda como %j', (entra, sale) => {
    const r = parseBody({ reviewQuestion: entra })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.reviewQuestion).toBe(sale)
  })
  it('60 caracteres sí, 61 no', () => {
    expect(parseBody({ reviewQuestion: 'a'.repeat(60) }).success).toBe(true)
    expect(parseBody({ reviewQuestion: 'a'.repeat(61) }).success).toBe(false)
  })
})

describe('UpdateVenueSettingsSchema reviewExtraQuestions', () => {
  it('se guardan limpias, sin vacías ni repetidas', () => {
    const r = parseBody({ reviewExtraQuestions: ['  ¿La \n comida? ', '', '¿LA COMIDA?'] })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.body.reviewExtraQuestions).toEqual(['¿La comida?'])
  })
  it('hasta 2, de 60 caracteres', () => {
    expect(parseBody({ reviewExtraQuestions: ['a'.repeat(60), 'b'] }).success).toBe(true)
    expect(parseBody({ reviewExtraQuestions: ['a'.repeat(61)] }).success).toBe(false)
    expect(parseBody({ reviewExtraQuestions: ['a', 'b', 'c'] }).success).toBe(false)
  })
})
