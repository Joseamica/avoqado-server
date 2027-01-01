/**
 * Encargos: la forma de crear, guardar y quitar el borrador. Lo que no cabe en la base se rechaza aquí, en español, sin redondearlo.
 * Correr también con `TZ=UTC` y con `TZ=America/Tijuana`: un día de calendario es el mismo en las dos.
 */
import {
  aprobarSchema,
  cancelarSchema,
  crearEncargoSchema,
  encargoSchema,
  guardarBorradorSchema,
  moverFechaSchema,
  soloVersionSchema,
} from '@/schemas/dashboard/workOrder.schema'
import { motivosDeZod } from '@/utils/zodEnEspanol'
import type { z } from 'zod'

const LLAVE = '11111111-1111-4111-8111-111111111111'
const renglon = (cambios = {}) => ({ concept: 'Trabajo', quantity: 1, unitPrice: 100, ...cambios })
const costo = (cambios = {}) => ({ concept: 'Material', quantity: 1, unit: 'g', unitCost: 10, extraPercent: 0, ...cambios })
const dato = (cambios = {}) => ({ key: 'medidas', label: 'Medidas', value: '60', visibleToCustomer: false, ...cambios })
const pieza = (cambios = {}) => ({ title: 'Pieza', fields: [], lines: [renglon()], ...cambios })
const borrador = (cambios = {}) => ({
  ivaTratamiento: 'IVA_16',
  pieces: [pieza()],
  depositAmount: 0,
  validUntil: '2026-12-31',
  promisedOn: null,
  promisedTime: null,
  terms: null,
  ...cambios,
})
const alta = (cambios = {}) => ({ altaKey: LLAVE, customerId: 'c1', draft: borrador(), ...cambios })

const crear = (body: unknown) => crearEncargoSchema.safeParse({ params: { venueId: 'v1' }, body })
const leido = (cambios: object) => crear(alta({ draft: borrador(cambios) }))
const motivo = (r: { success: boolean; error?: any }) => (r.success ? null : motivosDeZod(r.error.issues))
const veces = <T>(n: number, cosa: T) => Array.from({ length: n }, () => cosa)

describe('Encargos: forma del borrador', () => {
  it('lo normal pasa igual que llegó', () => {
    const body = alta({
      sellerStaffId: 's1',
      draft: borrador({
        pieces: [
          pieza({
            itemId: 'i1',
            photoIds: ['f1'],
            fields: [dato()],
            costs: { markupPercent: 30, lines: [costo()] },
            lines: [renglon({ satProductKey: '01010101', satUnitKey: 'ACT' })],
          }),
        ],
        promisedOn: '2026-12-31',
        promisedTime: '09:30',
        terms: 'Se recoge aquí',
      }),
    })
    const r = crear(body)
    expect(motivo(r)).toBeNull()
    expect(r.data!.body).toEqual(body)
  })

  it('las dos claves del SAT de un renglón, o ninguna: el mismo aviso que en Ajustes', () => {
    const con = (cambios: object) => motivo(leido({ pieces: [pieza({ lines: [renglon(cambios)] })] }))
    const JUNTAS = 'Pon la clave de producto y la clave de unidad del SAT, o deja las dos vacías.'
    for (const una of [
      { satProductKey: '01010101' },
      { satUnitKey: 'ACT' },
      { satProductKey: '01010101', satUnitKey: null },
      { satProductKey: '', satUnitKey: 'ACT' },
    ])
      expect([una, con(una)]).toEqual([una, JUNTAS])
    for (const bien of [{}, { satProductKey: null, satUnitKey: null }, { satProductKey: '01010101', satUnitKey: 'ACT' }])
      expect([bien, con(bien)]).toEqual([bien, null])
  })

  it.each([
    ['cantidad', (v: unknown) => ({ pieces: [pieza({ lines: [renglon({ quantity: v })] })] }), [0.0001, 1.2345, 99_999_999.9999], 4],
    ['precio', (v: unknown) => ({ pieces: [pieza({ lines: [renglon({ unitPrice: v })] })] }), [0, 0.01, 99_999_999.99], 2],
    ['anticipo', (v: unknown) => ({ depositAmount: v }), [0, 0.01, 99_999_999.99], 2],
    [
      'costo',
      (v: unknown) => ({ pieces: [pieza({ costs: { markupPercent: 0, lines: [costo({ unitCost: v })] } })] }),
      [0, 0.01, 99_999_999.99],
      2,
    ],
    [
      'cantidad de un costo',
      (v: unknown) => ({ pieces: [pieza({ costs: { markupPercent: 0, lines: [costo({ quantity: v })] } })] }),
      [0.0001, 1.2345],
      4,
    ],
  ])('%s: acepta lo que cabe y rechaza negativo, texto, NaN, infinito, de más y decimales de más', (que, con, caben, decimales) => {
    for (const v of caben) expect([que, v, motivo(leido(con(v)))]).toEqual([que, v, null])
    const deMas = Number(`1.${'1'.repeat(decimales + 1)}`)
    for (const v of [-0.01, '5', '', null, undefined, NaN, Infinity, -Infinity, 100_000_000, 1e21, 1e-7, deMas]) {
      const m = motivo(leido(con(v)))
      expect([que, v, typeof m]).toEqual([que, v, 'string'])
      expect(m).not.toMatch(/expected|received|invalid|required|number/i)
    }
  })

  it('una cantidad de 0 no es un renglón', () => {
    expect(motivo(leido({ pieces: [pieza({ lines: [renglon({ quantity: 0 })] })] }))).toContain('La cantidad debe ser mayor a 0')
  })

  it('ganancia y % extra van de 0 a 1000, con 2 decimales', () => {
    const con = (markupPercent: unknown, extraPercent: unknown = 0) =>
      motivo(leido({ pieces: [pieza({ costs: { markupPercent, lines: [costo({ extraPercent })] } })] }))
    for (const v of [0, 12.34, 1000]) expect([con(v), con(0, v)]).toEqual([null, null])
    for (const v of [-1, 1000.01, 1.234, NaN, '30', null]) expect([typeof con(v), typeof con(0, v)]).toEqual(['string', 'string'])
  })

  it.each(['2026-02-28', '2028-02-29', '2026-12-31', '2020-01-01'])('%s es un día', dia => {
    const r = leido({ validUntil: dia, promisedOn: dia })
    expect(motivo(r)).toBeNull()
    expect(r.data!.body.draft).toMatchObject({ validUntil: dia, promisedOn: dia })
  })
  it.each([
    '2026-02-30',
    '2027-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-1-5',
    '31/12/2026',
    '2026-12-31T00:00:00Z',
    '0000-01-01',
    20261231,
  ])('%s no es un día', dia => {
    expect(motivo(leido({ validUntil: dia }))).toContain('La vigencia no es una fecha válida')
    expect(motivo(leido({ promisedOn: dia }))).toContain('La fecha de entrega no es una fecha válida')
  })

  it('la hora de entrega es HH:mm y sólo va con su día', () => {
    const con = (promisedTime: unknown, promisedOn: unknown = '2026-12-31') => motivo(leido({ promisedOn, promisedTime }))
    for (const hora of ['00:00', '09:30', '23:59', null]) expect([hora, con(hora)]).toEqual([hora, null])
    for (const hora of ['24:00', '9:30', '09:60', '09:30:00', 930]) expect([hora, typeof con(hora)]).toEqual([hora, 'string'])
    expect(con('09:30', null)).toContain('Elige también el día de entrega')
  })

  it('sin ningún costo también pasa: así se quitan', () => {
    const costs = { markupPercent: 30, lines: [] }
    const r = leido({ pieces: [pieza({ costs })] })
    expect(motivo(r)).toBeNull()
    expect(r.data!.body.draft.pieces[0].costs).toEqual(costs)
  })

  it.each<[string, object, object]>([
    ['1 a 20 piezas', { pieces: veces(20, pieza()) }, { pieces: veces(21, pieza()) }],
    ['1 a 30 renglones', { pieces: [pieza({ lines: veces(30, renglon()) })] }, { pieces: [pieza({ lines: veces(31, renglon()) })] }],
    ['al menos una pieza', {}, { pieces: [] }],
    ['al menos un renglón', {}, { pieces: [pieza({ lines: [] })] }],
    [
      'hasta 40 costos',
      { pieces: [pieza({ costs: { markupPercent: 0, lines: veces(40, costo()) } })] },
      { pieces: [pieza({ costs: { markupPercent: 0, lines: veces(41, costo()) } })] },
    ],
    ['hasta 12 datos', { pieces: [pieza({ fields: veces(12, dato()) })] }, { pieces: [pieza({ fields: veces(13, dato()) })] }],
    ['hasta 6 fotos', { pieces: [pieza({ photoIds: veces(6, 'f') })] }, { pieces: [pieza({ photoIds: veces(7, 'f') })] }],
    ['título de 120', { pieces: [pieza({ title: 'x'.repeat(120) })] }, { pieces: [pieza({ title: 'x'.repeat(121) })] }],
    ['título con algo', {}, { pieces: [pieza({ title: '  ' })] }],
    [
      'concepto de 160',
      { pieces: [pieza({ lines: [renglon({ concept: 'x'.repeat(160) })] })] },
      { pieces: [pieza({ lines: [renglon({ concept: 'x'.repeat(161) })] })] },
    ],
    [
      'dato de 200',
      { pieces: [pieza({ fields: [dato({ value: 'x'.repeat(200) })] })] },
      { pieces: [pieza({ fields: [dato({ value: 'x'.repeat(201) })] })] },
    ],
    ['condiciones de 3,000', { terms: 'x'.repeat(3000) }, { terms: 'x'.repeat(3001) }],
    ['una tasa conocida', { ivaTratamiento: 'EXENTO' }, { ivaTratamiento: 'IVA_4' }],
    ['ningún campo de más', {}, { total: 1 }],
    ['ningún campo de más en la pieza', {}, { pieces: [pieza({ total: 1 })] }],
    ['clave del SAT de 8 dígitos', {}, { pieces: [pieza({ lines: [renglon({ satProductKey: '123' })] })] }],
  ])('%s', (_que, cabe, noCabe) => {
    expect(motivo(leido(cabe))).toBeNull()
    expect(typeof motivo(leido(noCabe))).toBe('string')
  })

  it('un dato en blanco no viaja, y las condiciones en blanco se guardan vacías', () => {
    const r = leido({ terms: '  ', pieces: [pieza({ fields: [dato({ value: ' ' }), dato({ key: 'color', value: ' Azul ' })] })] })
    expect(r.data!.body.draft).toMatchObject({ terms: null, pieces: [{ fields: [{ key: 'color', value: 'Azul' }] }] })
    expect(r.data!.body.draft.pieces[0].fields).toHaveLength(1)
  })

  it('los datos en blanco no cuentan para el tope de 12', () => {
    const r = leido({ pieces: [pieza({ fields: [...veces(12, dato({ value: ' ' })), dato({ key: 'color', value: 'Azul' })] })] })
    expect(motivo(r)).toBeNull()
    expect(r.data!.body.draft.pieces[0].fields).toMatchObject([{ key: 'color', value: 'Azul' }])
  })

  // Sin esto la base los rechaza a medio guardar y la persona ve un 500.
  it.each(['nulo\u0000', 'medio emoji \ud83d'])('un texto con algo que la base no guarda (%j) se rechaza, venga donde venga', malo => {
    const cancelar = cancelarSchema.safeParse({ params: { venueId: 'v1', id: 'e1' }, body: { expectedVersion: 3, reason: malo } })
    const abrir = encargoSchema.safeParse({ params: { venueId: 'v1', id: malo } })
    const intentos = [
      cancelar,
      abrir,
      crear(alta({ customerId: malo })),
      leido({ terms: malo }),
      leido({ pieces: [pieza({ title: malo })] }),
      leido({ pieces: [pieza({ photoIds: [malo] })] }),
      leido({ pieces: [pieza({ lines: [renglon({ concept: malo })] })] }),
      leido({ pieces: [pieza({ costs: { markupPercent: 0, lines: [costo({ unit: malo })] } })] }),
      ...['key', 'label', 'value'].map(llave => leido({ pieces: [pieza({ fields: [dato({ [llave]: malo })] })] })),
    ]
    for (const r of intentos) expect(motivo(r)).toContain('Hay un carácter que no se puede guardar')
    // Un salto de línea y un emoji completo sí se guardan.
    expect(leido({ terms: 'Uno\nDos 💍' }).data!.body.draft.terms).toBe('Uno\nDos 💍')
  })

  it('la llave del alta es un uuid y el cliente es obligatorio', () => {
    expect(motivo(crear(alta({ altaKey: 'abc' })))).toContain('La llave del encargo no es válida')
    expect(motivo(crear(alta({ customerId: undefined })))).toContain('Elige un cliente')
    expect(motivo(crear(alta({ customerId: '' })))).toContain('Elige un cliente')
    expect(motivo(crear(alta({ sellerStaffId: null })))).toBeNull()
  })

  const params = { venueId: 'v1', id: 'e1' }
  it.each<[string, z.ZodTypeAny, object]>([
    ['guardar', guardarBorradorSchema, { draft: borrador() }],
    ['quitar, mandar y otra liga', soloVersionSchema, {}],
    ['aprobar', aprobarSchema, { quoteNumber: 1 }],
    ['mover la fecha', moverFechaSchema, { promisedOn: '2026-12-31', promisedTime: null }],
    ['cancelar', cancelarSchema, { reason: 'Ya no' }],
  ])('%s: pide la versión que se estaba viendo y ningún campo de más', (_que, forma, cuerpo) => {
    expect(motivo(forma.safeParse({ params, body: { expectedVersion: 3, ...cuerpo } }))).toBeNull()
    expect(motivo(forma.safeParse({ params, body: { expectedVersion: 3, ...cuerpo, otro: 1 } }))).toContain(
      'Hay un campo que no se esperaba',
    )
    for (const expectedVersion of [undefined, null, '3', 1.5, -1])
      expect(forma.safeParse({ params, body: { expectedVersion, ...cuerpo } }).success).toBe(false)
  })

  it('aprobar dice qué versión de la cotización', () => {
    for (const quoteNumber of [undefined, null, 0, -1, 1.5, '1'])
      expect(aprobarSchema.safeParse({ params, body: { expectedVersion: 3, quoteNumber } }).success).toBe(false)
  })

  it('mover la fecha: un día que existe o ninguno, y la hora sólo con su día', () => {
    const mover = (promisedOn: unknown, promisedTime: unknown) =>
      moverFechaSchema.safeParse({ params, body: { expectedVersion: 3, promisedOn, promisedTime } })
    expect(mover('2028-02-29', '09:30').data!.body).toMatchObject({ promisedOn: '2028-02-29', promisedTime: '09:30' })
    expect(mover('', '').data!.body).toMatchObject({ promisedOn: null, promisedTime: null })
    expect(motivo(mover('2027-02-29', null))).toContain('La fecha de entrega no es una fecha válida')
    expect(motivo(mover('2028-02-29', '24:00'))).toContain('La hora de entrega va como 09:30')
    expect(motivo(mover(null, '09:30'))).toContain('Elige también el día de entrega')
    expect(mover(undefined, null).success).toBe(false)
  })

  it('cancelar pide un motivo de 1 a 500 caracteres', () => {
    const cancelar = (reason: unknown) => cancelarSchema.safeParse({ params, body: { expectedVersion: 3, reason } })
    expect(cancelar(` ${'x'.repeat(500)} `).data!.body.reason).toBe('x'.repeat(500))
    for (const reason of [undefined, null, '', '  ']) expect(motivo(cancelar(reason))).toContain('Escribe por qué se cancela')
    expect(motivo(cancelar('x'.repeat(501)))).toContain('Usa hasta 500 caracteres')
  })
})
