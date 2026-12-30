import { Prisma } from '@prisma/client'
import { taparContacto } from '@/lib/contactoDelCliente'

/** «Ver teléfono y correo del cliente» (hz:e255fb63:D1): qué se tapa de una respuesta, y qué nunca se toca. */
const ana = { id: 'c1', firstName: 'Ana', lastName: 'López', phone: '+525512345678', email: 'ana@x.mx', totalSpent: new Prisma.Decimal(10) }
const anaTapada = { ...ana, phone: null, email: null, contactoOculto: { telefono: true, correo: true } }

describe('taparContacto', () => {
  it('tapa al cliente de una venta, solo o entre varios, y conserva lo demás', () => {
    const cuerpo = { data: { id: 'o1', total: ana.totalSpent, customer: ana, orderCustomers: [{ isPrimary: true, customer: ana }] } }
    const tapado = taparContacto(cuerpo)
    expect(tapado).toEqual({ data: { ...cuerpo.data, customer: anaTapada, orderCustomers: [{ isPrimary: true, customer: anaTapada }] } })
    expect(tapado.data.total).toBe(ana.totalSpent)
    expect(cuerpo.data.customer).toBe(ana) // no cambia lo que otro pueda estar usando
  })

  it('dice sólo lo que de verdad ocultó: a quien no tiene correo no le inventa uno', () => {
    expect(taparContacto({ customer: { ...ana, email: null } }).customer).toMatchObject({
      phone: null,
      email: null,
      contactoOculto: { telefono: true, correo: false },
    })
  })

  it('tapa los datos sueltos de una venta, un recibo o una liga', () => {
    expect(taparContacto({ customerPhone: '5512345678', customerEmail: null, total: 5 })).toEqual({
      customerPhone: null,
      customerEmail: null,
      total: 5,
      contactoOculto: { telefono: true, correo: false },
    })
    expect(taparContacto([{ recipientEmail: 'ana@x.mx' }])).toEqual([
      { recipientEmail: null, contactoOculto: { telefono: false, correo: true } },
    ])
  })

  it('quien compró una tarjeta de regalo dejó un correo o un teléfono en el mismo campo', () => {
    expect(taparContacto({ purchaserContact: 'ana@x.mx' }).purchaserContact).toBeNull()
    expect(taparContacto({ purchaserContact: '5512345678' })).toMatchObject({ contactoOculto: { telefono: true, correo: false } })
  })

  it('en las rutas de clientes, la raíz y sus renglones SON clientes', () => {
    expect(taparContacto({ data: [ana], meta: { totalCount: 1 } }, { raizEsCliente: true })).toEqual({
      data: [anaTapada],
      meta: { totalCount: 1 },
    })
    expect(taparContacto(ana, { raizEsCliente: true })).toEqual(anaTapada)
  })

  it('un nombre que ES el teléfono o el correo también se tapa; uno que sólo trae números, no', () => {
    expect(taparContacto({ customerName: '55 1234 5678' }).customerName).toBe('Cliente')
    expect(taparContacto({ customer: { firstName: 'ana@x.mx', lastName: null } }).customer.firstName).toBe('Cliente')
    const mesa = { customerName: 'Mesa 12' }
    expect(taparContacto(mesa)).toBe(mesa)
  })

  it('no toca al personal, a la sucursal ni al proveedor, tampoco dentro de un cliente', () => {
    const contacto = { phone: '5500000000', email: 'equipo@x.mx' }
    const cuerpo = { venue: contacto, staff: contacto, supplier: contacto, phone: '55', changes: { phone: { antes: '1', despues: '2' } } }
    expect(taparContacto(cuerpo)).toBe(cuerpo)
    const conVenue = taparContacto({ customer: { ...ana, venue: contacto, approvalDecidedBy: contacto } }).customer
    expect(conVenue.venue).toBe(contacto)
    expect(conVenue.approvalDecidedBy).toBe(contacto)
  })

  it('sin nada que tapar devuelve el MISMO cuerpo, sin copiarlo', () => {
    const cuerpo = {
      data: [{ id: 'p1', name: 'Café', price: new Prisma.Decimal(45), createdAt: new Date() }],
      customer: { ...ana, phone: null, email: '' },
    }
    expect(taparContacto(cuerpo)).toBe(cuerpo)
    for (const suelto of [null, undefined, 'hola', 5, true]) expect(taparContacto(suelto)).toBe(suelto)
  })

  it('la bitácora de un cliente tapa lo que cambió, en cualquier forma', () => {
    const fila = { entity: 'Customer', data: { phone: '5512345678', changes: { email: { old: 'a@x.mx', new: 'b@x.mx' } } } }
    expect(JSON.stringify(taparContacto({ logs: [fila] }))).not.toMatch(/5512345678|x\.mx/)
    const juntada = {
      entity: 'Customer',
      data: {
        cambios: ['Teléfono: 55 1234 5678 → 3312345678'],
        quedaId: 'cmy9842gc000egtfgibmp9cv5',
        foto: { notes: 'Se juntó el 2026-12-29. Escribir a ana@x.mx, mesa 12.' },
      },
    }
    expect(taparContacto(juntada).data).toEqual({
      cambios: ['Teléfono: ••• → •••'],
      quedaId: 'cmy9842gc000egtfgibmp9cv5',
      foto: { notes: 'Se juntó el 2026-12-29. Escribir a •••, mesa 12.' },
    })
    const sucursal = { entity: 'Venue', data: { changes: { phone: { old: '55', new: '56' } } } }
    expect(taparContacto(sucursal)).toBe(sucursal)
  })

  it('una respuesta muy anidada o que se apunta a sí misma no lo cuelga', () => {
    const ciclo: Record<string, unknown> = { customer: { ...ana } }
    ciclo.yo = ciclo
    expect(() => taparContacto(ciclo)).not.toThrow()
  })
})
