/**
 * hz:cf6cbc51:D5 · qué clases paga un renglón o un saldo, y con qué forma lo recibe cada pantalla. Lo que decide la base (`where`) se prueba
 * en `paqueteEnTotal.cobertura.integration.test.ts`.
 */
import {
  clasesCompradas,
  clasesDe,
  comoSeOfrece,
  conNombreJunto,
  conTodasSusClases,
  cubreElProducto,
  listaDeNombres,
  nombreJunto,
  nombresQueCubre,
  otrasClases,
} from '@/services/credits/coberturaDelSaldo'
import { aceptaPaquetes, clasesQueNoAceptanPaquetes, seVendeEnLinea } from '@/services/credits/paqueteVendible'

const P = (id: string, name: string, x = {}) => ({
  id,
  name,
  type: 'CLASS' as const,
  allowCreditRedemption: true,
  active: true,
  deletedAt: null as Date | null,
  ...x,
})
const clase = (id: string, name: string) => ({ id, name, type: 'CLASS' })
const saldo = {
  id: 's',
  productId: 'y',
  product: P('y', 'Yin'),
  alsoCovers: [
    { productId: 'v', product: P('v', 'Vinyasa') },
    { productId: 'h', product: P('h', 'Hatha', { active: false }) },
  ],
}

describe('D5 · un renglón o un saldo para varias clases', () => {
  it('una clase sale idéntica a hoy en las tres', () => {
    const uno = { id: 's', productId: 'h', product: { id: 'h', name: 'Hatha', type: 'CLASS' as const, price: 100 } }
    expect(conNombreJunto({ ...uno, alsoCovers: [] })).toEqual(uno)
    expect(conNombreJunto(uno as any)).toEqual(uno) // datos simulados de antes
    expect(conTodasSusClases({ ...uno, alsoCovers: [] })).toEqual(uno)
    expect(
      comoSeOfrece({ ...uno, product: { ...P('h', 'Hatha', { active: false }), price: 100 }, alsoCovers: [] }, seVendeEnLinea),
    ).toEqual({ ...uno, product: { ...clase('h', 'Hatha'), price: 100 } })
  })

  it('una clase conserva el orden de sus llaves: la respuesta sale byte por byte como hoy', () => {
    const { id, name, type, ...banderas } = P('h', 'Hatha')
    const hoy = { id: 's', product: { id, name, type, price: 100 }, quantity: 8 }
    const leido = { id: 's', alsoCovers: [], product: { id, name, ...banderas, type, price: 100 }, quantity: 8 }
    expect(JSON.stringify(comoSeOfrece(leido, seVendeEnLinea))).toBe(JSON.stringify(hoy))
    expect(JSON.stringify(conTodasSusClases({ ...hoy, alsoCovers: [] }))).toBe(JSON.stringify(hoy))
  })

  it('lo comprado: sólo cambia el nombre, con todas', () =>
    expect(
      conNombreJunto({
        id: 's',
        product: { id: 'y', name: 'Yin' },
        alsoCovers: [{ product: { name: 'Vinyasa' } }, { product: { name: 'Hatha' } }],
      }),
    ).toEqual({ id: 's', product: { id: 'y', name: 'Hatha, Vinyasa o Yin' } }))

  it('lo comprado, clase por clase: todas y por nombre', () => {
    expect(clasesCompradas(saldo)).toEqual([
      { id: 'h', name: 'Hatha', type: 'CLASS' },
      { id: 'v', name: 'Vinyasa', type: 'CLASS' },
      { id: 'y', name: 'Yin', type: 'CLASS' },
    ])
    expect(clasesCompradas({ productId: 'h', product: { name: 'Hatha' } } as any)).toEqual([{ id: 'h', name: 'Hatha' }]) // datos simulados de antes
  })

  it('de los servicios de una cita, sólo los que cubre el saldo que la pagó', () => {
    expect(nombresQueCubre(saldo, ['h', 'otro', 'y'])).toEqual(['Yin', 'Hatha'])
    expect(nombresQueCubre(saldo, ['otro'])).toEqual([])
    expect(nombresQueCubre({ productId: 'h', product: { name: 'Hatha' } } as any, ['h'])).toEqual(['Hatha']) // datos simulados de antes
  })

  it('a la ALUMNA, sólo las usables; la foto conserva todas', () => {
    const r = comoSeOfrece(saldo, seVendeEnLinea)
    expect(r).toMatchObject({ productId: 'y', alsoProductIds: ['h', 'v'], product: { name: 'Vinyasa o Yin' } })
    expect(r.covers).toEqual([clase('v', 'Vinyasa'), clase('y', 'Yin')])
    expect(r.product).not.toHaveProperty('allowCreditRedemption')
    expect(r).not.toHaveProperty('alsoCovers')
  })

  it('puede faltar la primera', () =>
    expect(comoSeOfrece({ ...saldo, product: P('y', 'Yin', { deletedAt: new Date() }) }, seVendeEnLinea).product.name).toBe('Vinyasa'))

  it('si ninguna se puede usar, van todas', () => {
    const r = comoSeOfrece(saldo, () => false)
    expect(r.product.name).toBe('Hatha, Vinyasa o Yin')
    expect(r.covers).toHaveLength(3)
  })

  it('si ninguna se puede usar, la que la DUEÑA apagó no reaparece mientras otra acepte paquetes', () => {
    const hatha = P('h', 'Hatha', { allowCreditRedemption: false })
    const yin = P('y', 'Yin', { deletedAt: new Date() })
    const r = comoSeOfrece({ id: 's', productId: 'h', product: hatha, alsoCovers: [{ productId: 'y', product: yin }] }, seVendeEnLinea)
    expect([r.product.name, r.covers]).toEqual(['Yin', [clase('y', 'Yin')]])
  })

  it('al panel, todas con sus banderas y el nombre de las que hoy aceptan paquetes', () => {
    const r = conTodasSusClases({ ...saldo, product: P('y', 'Yin', { allowCreditRedemption: false }) }, aceptaPaquetes)
    expect(r.product.name).toBe('Hatha o Vinyasa')
    expect(r.covers!.map(c => [c.name, c.allowCreditRedemption])).toEqual([
      ['Hatha', true],
      ['Vinyasa', true],
      ['Yin', false],
    ])
  })

  it('al panel sin `sirve` (crear y editar): el nombre y las clases de todas, sin banderas', () => {
    const r = conTodasSusClases(saldo)
    expect(r).toMatchObject({ alsoProductIds: ['h', 'v'], product: { name: 'Hatha, Vinyasa o Yin' } })
    expect(r.covers).toEqual([clase('h', 'Hatha'), clase('v', 'Vinyasa'), clase('y', 'Yin')])
    expect(r).not.toHaveProperty('alsoCovers')
  })

  it('qué clases cubre: la primera y luego las demás por id; sin `alsoCovers` (datos simulados de antes), sólo la primera', () => {
    expect(otrasClases(saldo)).toEqual(['h', 'v'])
    expect(clasesDe(saldo)).toEqual(['y', 'h', 'v'])
    expect(['y', 'h', 'x'].map(id => cubreElProducto(saldo, id))).toEqual([true, true, false])
    expect(clasesDe({ productId: 'y' } as any)).toEqual(['y'])
  })

  it('un renglón impide vender el paquete sólo si NINGUNA de sus clases sirve', () => {
    const no = { allowCreditRedemption: false }
    const yinApagada = { ...saldo, product: P('y', 'Yin', no) }
    expect(clasesQueNoAceptanPaquetes([conTodasSusClases(yinApagada, aceptaPaquetes)])).toEqual([])
    const ninguna = { ...yinApagada, alsoCovers: [{ productId: 'h', product: P('h', 'Hatha', { deletedAt: new Date() }) }] }
    expect(clasesQueNoAceptanPaquetes([conTodasSusClases(ninguna, aceptaPaquetes)])).toEqual(['Hatha o Yin'])
    // Una sola clase, como hoy: sólo cuenta lo que el dato afirma.
    expect(clasesQueNoAceptanPaquetes([{ product: { name: 'Hatha', ...no } }, { product: { name: 'Yin' } }, { product: null }])).toEqual([
      'Hatha',
    ])
  })

  it.each([
    [['Hatha'], 'Hatha'],
    [['Hatha', 'Yin'], 'Hatha o Yin'],
    [['Hatha', 'Ola'], 'Hatha u Ola'],
    [['Yin', 'Hatha', 'Vinyasa', 'Ashtanga'], 'Ashtanga, Hatha y 2 más'],
    [['Yin', 'Hatha', 'Vinyasa', 'Ashtanga', 'Prenatal', 'Restaurativo'], 'Ashtanga, Hatha y 4 más'],
    // Dos clases con el mismo nombre: se dice una vez, y «y N más» cuenta las distintas.
    [['Yoga', 'Yoga'], 'Yoga'],
    [['Yoga', 'Yin', 'Hatha', 'Yoga', 'Vinyasa'], 'Hatha, Vinyasa y 2 más'],
  ])('nombreJunto(%j)', (n, s) => expect(nombreJunto(n)).toBe(s))

  it('listaDeNombres ordena, pone «e» y no repite', () => {
    expect(listaDeNombres(['Yin', 'Ánanda', 'Hatha'])).toBe('Ánanda, Hatha y Yin')
    expect(listaDeNombres(['Iyengar', 'Hatha'])).toBe('Hatha e Iyengar')
    expect(listaDeNombres(['Yoga', 'Hatha', 'Yoga'])).toBe('Hatha y Yoga')
    // Con «o», completa: `nombreJunto` la cortaría en «Hatha, Ola y 2 más».
    expect(listaDeNombres(['Yin', 'Vinyasa', 'Ola', 'Hatha'], 'disjunction')).toBe('Hatha, Ola, Vinyasa o Yin')
  })
})
