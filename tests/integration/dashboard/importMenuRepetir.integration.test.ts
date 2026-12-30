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

type Marcas = { allowRepeat?: boolean; maxQuantity?: number }
/** «Rellenos»: obligatorio, de 2 a 3, con una sola opción. Pasa por el esquema de la ruta: lo que no conoce, lo tira. */
const importar = (x: Negocio, mode: 'merge' | 'replace', { allowRepeat, maxQuantity }: Marcas) => {
  const { body } = ImportMenuSchema.parse({
    params: { venueId: x.venueId },
    body: {
      mode,
      categories: [
        {
          name: 'Comida',
          slug: 'comida',
          products: [
            {
              name: 'Orden de flautas',
              sku: 'FLA',
              price: 100,
              modifierGroups: [
                {
                  name: 'Rellenos',
                  required: true,
                  allowMultiple: true,
                  minSelections: 2,
                  maxSelections: 3,
                  ...(allowRepeat === undefined ? {} : { allowRepeat }),
                  modifiers: [{ name: 'Papa', price: 0, ...(maxQuantity === undefined ? {} : { maxQuantity }) }],
                },
              ],
            },
          ],
        },
      ],
    },
  })
  return importMenu(x.venueId, body, SERVICIO)
}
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
