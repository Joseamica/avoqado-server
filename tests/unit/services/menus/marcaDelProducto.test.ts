/**
 * Marca del producto (hz:5fad4f26:D18): cómo se limpia, cuándo dos marcas son la misma y qué ve el selector de la ficha.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import {
  claveDeMarca,
  formaMasUsada,
  limpiarMarca,
  MARCA_MAX,
  marcaCanonica,
  marcasDeLaImportacion,
  marcasDelNegocio,
} from '@/services/menus/marcaDelProducto'

describe('limpiarMarca', () => {
  it('recorta y junta espacios; vacía, null o sin mandar = sin marca', () => {
    expect(limpiarMarca('  Coca   Cola ')).toBe('Coca Cola')
    expect(limpiarMarca('')).toBeNull()
    expect(limpiarMarca('   ')).toBeNull()
    expect(limpiarMarca(null)).toBeNull()
    expect(limpiarMarca(undefined)).toBeNull()
  })

  it('respeta mayúsculas y acentos tal como se escribieron', () => {
    expect(limpiarMarca('Peñafiel')).toBe('Peñafiel')
  })

  it(`acota a ${MARCA_MAX} caracteres lo que llegue por otros caminos`, () => {
    expect(limpiarMarca('x'.repeat(MARCA_MAX + 10))).toHaveLength(MARCA_MAX)
  })
})

describe('claveDeMarca / marcaCanonica', () => {
  it('«coca-cola», «Coca-Cola» y «COCA-COLA » son la misma; «Penafiel» y «Peñafiel» también', () => {
    expect(claveDeMarca('coca-cola')).toBe(claveDeMarca('COCA-COLA '))
    expect(claveDeMarca('Penafiel')).toBe(claveDeMarca('Peñafiel'))
    expect(claveDeMarca('Coca-Cola')).not.toBe(claveDeMarca('Pepsi'))
  })

  it('reusa la que ya existe tal como está escrita; si no hay, la pedida ya limpia', () => {
    expect(marcaCanonica('sabritas ', ['Peñafiel', 'Sabritas'])).toBe('Sabritas')
    expect(marcaCanonica('  Bimbo', ['Sabritas'])).toBe('Bimbo')
    expect(marcaCanonica('', ['Sabritas'])).toBeNull()
  })
})

describe('formaMasUsada', () => {
  it('gana la de mayor cuenta y al empate la primera en orden alfabético', () => {
    expect(
      formaMasUsada(
        new Map([
          ['coca-cola', 1],
          ['Coca-Cola', 5],
        ]),
      ),
    ).toBe('Coca-Cola')
    expect(
      formaMasUsada(
        new Map([
          ['b', 2],
          ['a', 2],
        ]),
      ),
    ).toBe('a')
  })
})

describe('marcasDeLaImportacion', () => {
  it('cada fila queda con la forma del negocio o la de una fila anterior; vacía = sin marca (no se toca)', () => {
    const filas: Array<{ sku: string; brand?: string }> = [
      { sku: 'A', brand: 'sabritas' },
      { sku: 'B', brand: '  Bimbo ' },
      { sku: 'C', brand: 'BIMBO' },
      { sku: 'D', brand: '' },
      { sku: 'E' },
    ]
    marcasDeLaImportacion(filas, ['Sabritas'])
    expect(filas).toEqual([
      { sku: 'A', brand: 'Sabritas' },
      { sku: 'B', brand: 'Bimbo' },
      { sku: 'C', brand: 'Bimbo' },
      { sku: 'D' },
      { sku: 'E' },
    ])
  })
})

describe('marcasDelNegocio (selector de la ficha)', () => {
  it('una por marca, con la forma que más productos usan y cuántos productos vivos la llevan, en orden alfabético', async () => {
    prismaMock.product.groupBy.mockResolvedValue([
      { brand: 'Sabritas', deletedAt: null, _count: { _all: 4 } },
      { brand: 'sabritas', deletedAt: null, _count: { _all: 1 } },
      { brand: 'Sabritas', deletedAt: new Date('2026-11-01'), _count: { _all: 2 } },
      { brand: 'Bimbo', deletedAt: new Date('2026-11-01'), _count: { _all: 1 } },
      { brand: 'Peñafiel', deletedAt: null, _count: { _all: 2 } },
    ] as never)

    expect(await marcasDelNegocio('venue-1')).toEqual([
      { name: 'Bimbo', products: 0 },
      { name: 'Peñafiel', products: 2 },
      { name: 'Sabritas', products: 5 },
    ])
    expect((prismaMock.product.groupBy as jest.Mock).mock.calls[0][0].where).toEqual({ venueId: 'venue-1', brand: { not: null } })
  })

  it('un negocio sin marcas recibe la lista vacía', async () => {
    prismaMock.product.groupBy.mockResolvedValue([] as never)
    expect(await marcasDelNegocio('venue-1')).toEqual([])
  })
})
