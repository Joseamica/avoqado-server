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
  it('🔴 la «ñ» escrita como «n» + tilde aparte se guarda compuesta: las dos formas son la misma marca (Codex D18 r2)', () => {
    const separada = 'Pen\u0303afiel'
    expect(separada).not.toBe('Peñafiel')
    expect(limpiarMarca(separada)).toBe('Peñafiel')
  })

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
  it('cada fila queda con la forma GUARDADA del negocio (resuelta por clave en la base) o la de una fila anterior; vacía = no se toca', () => {
    const filas: Array<{ sku: string; brand?: string }> = [
      { sku: 'A', brand: 'sabritas' },
      { sku: 'B', brand: '  Bimbo ' },
      { sku: 'C', brand: 'BIMBO' },
      { sku: 'D', brand: '' },
      { sku: 'E' },
    ]
    // La base devolvió, por cada marca pedida (ya limpia), la forma que guarda el negocio con esa clave.
    marcasDeLaImportacion(filas, new Map([['sabritas', 'Sabritas']]))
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
  it('🔴 junta las formas EN LA BASE (una fila por clave) y el tope cuenta marcas, no formas ni archivados (Codex D18 #5)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { name: 'Sabritas', products: 5 },
      { name: 'Bimbo', products: 0 },
      { name: 'Peñafiel', products: 2 },
    ] as never)

    expect(await marcasDelNegocio('venue-1')).toEqual([
      { name: 'Bimbo', products: 0 },
      { name: 'Peñafiel', products: 2 },
      { name: 'Sabritas', products: 5 },
    ])
    expect(prismaMock.product.groupBy).not.toHaveBeenCalled()
    const sql = (prismaMock.$queryRaw as jest.Mock).mock.calls[0][0] as { sql: string; values: unknown[] }
    expect(sql.sql).toMatch(/GROUP BY k/)
    expect(sql.values).toContain('venue-1')
  })

  it('un negocio sin marcas recibe la lista vacía', async () => {
    prismaMock.$queryRaw.mockResolvedValue([] as never)
    expect(await marcasDelNegocio('venue-1')).toEqual([])
  })
})
