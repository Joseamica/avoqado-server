/**
 * hz:e8fc64b1:D9 — el archivo del menú dice qué grupos dejan repetir la misma opción y hasta cuántas veces. Sin eso, «elige 2 a 3» con una
 * sola opción no se podía vender en la sucursal nueva y la importación entera se rechazaba. Contra Postgres REAL, negocio nuevo por caso.
 */
import { ImportMenuSchema } from '@/schemas/dashboard/menu.schema'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SERVICIO = { type: 'SERVICE' as const, servicePrincipalId: 'REPETIR_PRUEBA' }

type Marcas = { allowRepeat?: boolean; maxQuantity?: number | null }
/** «Rellenos»: obligatorio, de 2 a 3, con una sola opción. */
const fila = (sku: string, { allowRepeat, maxQuantity }: Marcas, reglas = {}) => ({
  name: `Producto ${sku}`,
  sku,
  price: 100,
  modifierGroups: [
    {
      name: 'Rellenos',
      required: true,
      allowMultiple: true,
      minSelections: 2,
      maxSelections: 3,
      ...reglas,
      ...(allowRepeat === undefined ? {} : { allowRepeat }),
      modifiers: [{ name: 'Papa', price: 0, ...(maxQuantity === undefined ? {} : { maxQuantity }) }],
    },
  ],
})
/** Pasa por el esquema de la ruta: lo que no conoce, lo tira. */
const importarFilas = (x: Negocio, mode: 'merge' | 'replace', products: ReturnType<typeof fila>[]) => {
  const { body } = ImportMenuSchema.parse({
    params: { venueId: x.venueId },
    body: { mode, categories: [{ name: 'Comida', slug: 'comida', products }] },
  })
  return importMenu(x.venueId, body, SERVICIO)
}
const importar = (x: Negocio, mode: 'merge' | 'replace', marcas: Marcas) => importarFilas(x, mode, [fila('A', marcas)])
const guardado = async (x: Negocio) => {
  const grupo = await prisma.modifierGroup.findFirstOrThrow({ where: { venueId: x.venueId }, include: { modifiers: true } })
  return [grupo.allowRepeat, grupo.modifiers.map(m => m.maxQuantity)]
}

afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

it.each(['merge', 'replace'] as const)('🔴 en un negocio vacío (%s) entra y conserva que se puede repetir y su tope', async mode => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, mode, { allowRepeat: true, maxQuantity: 2 })
  expect(await guardado(x)).toEqual([true, [2]])
})

it('sin la marca sigue sin entrar: la caja no podría vender el producto', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  await expect(importar(x, 'merge', {})).rejects.toMatchObject({ statusCode: 400 })
  expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(0)
})

it('un archivo de antes, sin la marca, no se la quita a un grupo que ya la tiene, ni al «Reemplazar»', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, 'merge', { allowRepeat: true, maxQuantity: 2 })
  await importar(x, 'merge', {})
  await importar(x, 'replace', {})
  expect(await guardado(x)).toEqual([true, [2]])
})

it('«Reemplazar» pone la marca y el tope del archivo en el grupo que ya existía; «Combinar» no cambia sus reglas', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, 'merge', { allowRepeat: true, maxQuantity: 3 })
  await importar(x, 'merge', { allowRepeat: true, maxQuantity: 2 })
  expect(await guardado(x)).toEqual([true, [3]])
  await importar(x, 'replace', { allowRepeat: true, maxQuantity: 2 })
  expect(await guardado(x)).toEqual([true, [2]])
})

// Codex r1 #1: en la otra sucursal, dos grupos que se llaman igual son uno solo. Con reglas distintas ganaba la primera fila, callada.
it.each([
  [
    'un tope distinto',
    { allowRepeat: true, maxQuantity: 2 },
    { allowRepeat: true, maxQuantity: 3 },
    /«Papa» del grupo «Rellenos».*hasta 2 veces.*hasta 3 veces/,
  ],
  [
    'tope en uno y sin tope en el otro',
    { allowRepeat: true, maxQuantity: 2 },
    { allowRepeat: true, maxQuantity: null },
    /hasta 2 veces.*sin tope/,
  ],
  // Codex r2 #1: por la API se puede mandar el tope sin la marca.
  ['un tope distinto sin la marca', { maxQuantity: 1 }, { maxQuantity: 3 }, /«Papa» del grupo «Rellenos».*hasta 1 vez .*hasta 3 veces/],
  ['tope en uno y nada en el otro', { maxQuantity: 1 }, {}, /hasta 1 vez .*sin decir cuántas veces/],
  [
    'uno se repite y el otro no',
    { allowRepeat: true, maxQuantity: 2 },
    {},
    /«Rellenos» se puede repetir en «Producto A».*en «Producto B».*no/,
  ],
] as const)('🔴 el mismo grupo con %s en dos productos no entra, y dice cuáles', async (_, a, b, motivo) => {
  for (const mode of ['merge', 'replace'] as const) {
    const x = await nuevoNegocio({ contabilidad: false })
    const filas = [fila('A', a, { minSelections: 1 }), fila('B', b, { minSelections: 1 })]
    for (const productos of [filas, [...filas].reverse()]) {
      const e = await importarFilas(x, mode, productos).catch(e => e)
      expect(e).toMatchObject({ statusCode: 400, code: 'MENU_IMPORT_MODIFIERS_REJECTED' })
      if (productos === filas) expect(e.message).toMatch(motivo)
    }
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(0)
  }
})
