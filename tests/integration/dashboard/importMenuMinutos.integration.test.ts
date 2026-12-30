/**
 * hz:15ec4b14:D16 — el archivo del menú dice cuántos minutos suma cada extra a la cita. Sin eso, en la sucursal nueva «Largo extra» llegaba
 * sin sus 15 minutos y la cita se agendaba más corta, sin aviso. Contra Postgres REAL, negocio nuevo por caso.
 */
import { ImportMenuSchema } from '@/schemas/dashboard/menu.schema'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SERVICIO = { type: 'SERVICE' as const, servicePrincipalId: 'MINUTOS_PRUEBA' }

const fila = (sku: string, durationMin?: number) => ({
  name: `Servicio ${sku}`,
  sku,
  price: 300,
  type: 'APPOINTMENTS_SERVICE',
  duration: 45,
  modifierGroups: [
    {
      name: 'Largo',
      required: false,
      allowMultiple: false,
      minSelections: 0,
      maxSelections: 1,
      modifiers: [{ name: 'Largo extra', price: 50, ...(durationMin === undefined ? {} : { durationMin }) }],
    },
  ],
})
/** Pasa por el esquema de la ruta: lo que no conoce, lo tira. */
const importar = (x: Negocio, mode: 'merge' | 'replace', ...products: ReturnType<typeof fila>[]) => {
  const { body } = ImportMenuSchema.parse({
    params: { venueId: x.venueId },
    body: { mode, categories: [{ name: 'Uñas', slug: 'unas', products }] },
  })
  return importMenu(x.venueId, body, SERVICIO)
}
const minutos = async (x: Negocio) =>
  (await prisma.modifier.findMany({ where: { group: { venueId: x.venueId }, active: true } })).map(m => m.durationMin)

afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

it.each(['merge', 'replace'] as const)('🔴 en una sucursal vacía (%s) el extra llega con sus minutos', async mode => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, mode, fila('A', 15))
  expect(await minutos(x)).toEqual([15])
})

it('un archivo de antes, sin minutos, no se los quita a un extra que ya los tiene, ni al «Reemplazar»', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, 'merge', fila('A', 15))
  await importar(x, 'merge', fila('A'))
  await importar(x, 'replace', fila('A'))
  expect(await minutos(x)).toEqual([15])
})

it('«Reemplazar» pone los minutos del archivo; «Combinar» no le cambia a un extra los que ya tiene, y sí se los pone si no tenía', async () => {
  const x = await nuevoNegocio({ contabilidad: false })
  await importar(x, 'merge', fila('A'))
  expect(await minutos(x)).toEqual([null])
  await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { durationMin: 0 } }) // cero suma lo mismo que nada
  await importar(x, 'merge', fila('A', 15))
  expect(await minutos(x)).toEqual([15])
  await importar(x, 'merge', fila('A', 30))
  expect(await minutos(x)).toEqual([15])
  await importar(x, 'replace', fila('A', 30))
  expect(await minutos(x)).toEqual([30])
})

it.each([
  ['dos minutos distintos', 15, 30, /«Largo extra» del grupo «Largo» suma 15 minutos en .*suma 30 minutos en /],
  ['minutos en uno y nada en el otro', 15, undefined, /«Largo extra» del grupo «Largo» suma 15 minutos en .*no dice cuántos minutos en /],
] as const)('🔴 el mismo extra con %s no entra, y dice en cuáles', async (_, a, b, motivo) => {
  for (const mode of ['merge', 'replace'] as const) {
    const x = await nuevoNegocio({ contabilidad: false })
    const filas = [fila('A', a), fila('B', b)]
    const e = await importar(x, mode, ...filas).catch(e => e)
    expect(e).toMatchObject({ statusCode: 400, code: 'MENU_IMPORT_MODIFIERS_REJECTED' })
    expect(e.message).toMatch(motivo)
    await expect(importar(x, mode, ...filas.reverse())).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(0)
  }
})
