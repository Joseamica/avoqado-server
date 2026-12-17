import { CreateCustomerSchema, MobileUpdateCustomerSchema, UpdateCustomerSchema } from '@/schemas/dashboard/customer.schema'

// hz:95925cb6:D17 — un teléfono pegado con espacios («55 1234 5678») se rechazaba con «debe tener de 10 a 15 dígitos».
const id = 'c'.padEnd(25, '1')
const alta = (phone: unknown) => CreateCustomerSchema.safeParse({ params: { venueId: id }, body: { phone } })
const edicion = (phone: unknown) => UpdateCustomerSchema.safeParse({ params: { venueId: id, customerId: id }, body: { phone } })
const pos = (phone: unknown) => MobileUpdateCustomerSchema.safeParse({ params: { venueId: id, customerId: id }, body: { phone } })

describe('Teléfono del cliente: separadores', () => {
  it.each([
    ['55 1234 5678', '5512345678'],
    ['(55) 1234-5678', '5512345678'],
    ['+52 55 1234 5678', '+525512345678'],
    ['55.1234.5678', '5512345678'],
  ])('«%s» entra y se guarda limpio como %s (alta, edición y POS)', (entrada, limpio) => {
    for (const r of [alta(entrada), edicion(entrada), pos(entrada)]) {
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.body.phone).toBe(limpio)
    }
  })

  it.each(['55 1234 567', '55abc12345678', '52+5512345678'])('«%s» sigue saliendo como teléfono inválido', entrada => {
    for (const r of [alta(entrada), edicion(entrada), pos(entrada)]) {
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues.map(i => i.message).join(' | ')).toMatch(/10 a 15 dígitos/)
    }
  })

  it('regresión: sin teléfono en el alta sigue igual, y "" en la edición sigue pasando', () => {
    expect(CreateCustomerSchema.safeParse({ params: { venueId: id }, body: { email: 'a@b.mx', phone: '' } }).success).toBe(true)
    const r = edicion('')
    expect(r.success && r.data.body.phone).toBe('')
  })
})
