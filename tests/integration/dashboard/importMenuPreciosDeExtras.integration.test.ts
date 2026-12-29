/**
 * hz:2cf27d4c:D2 — el precio de un extra que trae el archivo se guarda, o se dice. En «combinar» se ignoraba y contaba como importado, y
 * dos productos con el mismo grupo y precios distintos se quedaban con el del primero. Contra Postgres REAL, negocio nuevo por caso.
 */
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SERVICIO = { type: 'SERVICE' as const, servicePrincipalId: 'EXTRAS_PRUEBA' }
const usados: Negocio[] = []
type Extra = { name: string; price: number; expected?: Array<{ id: string; price: number }> }

async function negocio() {
  const x = await nuevoNegocio({ contabilidad: false })
  usados.push(x)
  return x
}

const producto = (sku: string, extras: Extra[], grupo = 'Tamaño') => ({
  name: `Producto ${sku}`,
  sku,
  price: 100,
  modifierGroups: [{ name: grupo, required: false, allowMultiple: false, minSelections: 0, maxSelections: 1, modifiers: extras }],
})
const archivo = (mode: 'merge' | 'replace', ...products: ReturnType<typeof producto>[]) => ({
  mode,
  categories: [{ name: 'Comida', slug: 'comida', products }],
})
const precios = async (x: Negocio) =>
  Object.fromEntries(
    (await prisma.modifier.findMany({ where: { group: { venueId: x.venueId }, active: true }, orderBy: { id: 'asc' } })).map(m => [
      m.name,
      Number(m.price),
    ]),
  )

const extrasDe = (x: Negocio) => prisma.modifier.findMany({ where: { group: { venueId: x.venueId } }, orderBy: { id: 'asc' } })

afterAll(async () => {
  await limpiarNegocios(usados)
  await prisma.$disconnect()
})

describe('importar el menú: el precio de los extras', () => {
  it('🔴 combinar guarda el precio del archivo si sigue siendo el que se enseñó, y conserva el extra', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    const antes = await prisma.modifier.findFirstOrThrow({ where: { group: { venueId: x.venueId } } })

    // Dos productos con el mismo grupo: el segundo ya lo encuentra con el precio nuevo y no cuenta dos veces.
    const cambio = [{ name: 'Mediano', price: 20, expected: [{ id: antes.id, price: 15 }] }]
    const r = await importMenu(x.venueId, archivo('merge', producto('A', cambio), producto('B', cambio)), SERVICIO)

    expect(await prisma.modifier.findUniqueOrThrow({ where: { id: antes.id } })).toMatchObject({ active: true })
    expect(await precios(x)).toEqual({ Mediano: 20 })
    expect(r.stats).toMatchObject({ preciosDeExtrasCambiados: 1, extrasConOtroPrecio: { total: 0, ejemplos: [] } })
  })

  it('🔴 si alguien lo cambió después de la vista previa no lo pisa, y lo dice', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { price: 18 } })

    const cambio = [{ name: 'Mediano', price: 20, expected: [{ id: (await extrasDe(x))[0].id, price: 15 }] }]
    const r = await importMenu(x.venueId, archivo('merge', producto('A', cambio), producto('B', cambio)), SERVICIO)

    expect(await precios(x)).toEqual({ Mediano: 18 })
    expect(r.stats).toMatchObject({
      preciosDeExtrasCambiados: 0,
      extrasConOtroPrecio: { total: 1, ejemplos: [{ grupo: 'Tamaño', extra: 'Mediano', precio: 18, precioDelArchivo: 20 }] },
    })
  })

  it('🔴 con dos grupos «Tamaño», sólo cambia el extra que se vio, aunque el otro cueste lo mismo (Codex r1 #3)', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    const [visto] = await extrasDe(x)
    // Después de la vista previa, alguien toca el otro grupo «Tamaño»: ahora es el más reciente y el que escoge la importación.
    const otro = await prisma.modifierGroup.create({
      data: { venueId: x.venueId, name: 'Tamaño', modifiers: { create: { name: 'Mediano', price: 15 } } },
      include: { modifiers: true },
    })

    const cambio = [{ name: 'Mediano', price: 20, expected: [{ id: visto.id, price: 15 }] }]
    const r = await importMenu(x.venueId, archivo('merge', producto('A', cambio)), SERVICIO)

    expect(Number((await prisma.modifier.findUniqueOrThrow({ where: { id: otro.modifiers[0].id } })).price)).toBe(15)
    expect(r.stats).toMatchObject({ preciosDeExtrasCambiados: 0, extrasConOtroPrecio: { total: 1 } })
  })

  it('🔴 dos opciones vivas con el mismo nombre: las dos quedan con el precio del archivo, o se dice cuál no (Codex r1 #7)', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    const [uno] = await extrasDe(x)
    const dos = await prisma.modifier.create({ data: { groupId: uno.groupId, name: 'Mediano', price: 20 } })

    const sinVer = await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 20 }])), SERVICIO)
    expect(sinVer.stats.extrasConOtroPrecio).toMatchObject({ total: 1, ejemplos: [{ precio: 15, precioDelArchivo: 20 }] })

    const expected = [
      { id: uno.id, price: 15 },
      { id: dos.id, price: 20 },
    ]
    const r = await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 25, expected }])), SERVICIO)
    expect((await extrasDe(x)).map(e => Number(e.price))).toEqual([25, 25])
    expect(r.stats).toMatchObject({ preciosDeExtrasCambiados: 2, extrasConOtroPrecio: { total: 0 } })
  })

  it('🔴 un panel viejo no manda el precio que vio: no cambia nada, y ya no lo calla', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    const r = await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 20 }])), SERVICIO)
    expect(await precios(x)).toEqual({ Mediano: 15 })
    expect(r.stats.extrasConOtroPrecio.total).toBe(1)
  })

  it.each(['merge', 'replace'] as const)('🔴 el mismo extra con dos precios no entra, y no se guarda nada (%s)', async mode => {
    const x = await negocio()
    await expect(
      importMenu(
        x.venueId,
        archivo(mode, producto('A', [{ name: 'Mediano', price: 20 }]), producto('B', [{ name: 'Mediano', price: 15 }])),
        SERVICIO,
      ),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Mediano» del grupo «Tamaño»') })
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(0)
  })

  it('con otro nombre de grupo, cada producto lleva su precio', async () => {
    const x = await negocio()
    await importMenu(
      x.venueId,
      archivo(
        'merge',
        producto('A', [{ name: 'Mediano', price: 20 }], 'Tamaño hamburguesa'),
        producto('B', [{ name: 'Mediano', price: 15 }], 'Tamaño papas'),
      ),
      SERVICIO,
    )
    const extras = await prisma.modifier.findMany({ where: { group: { venueId: x.venueId } }, orderBy: { price: 'asc' } })
    expect(extras.map(e => Number(e.price))).toEqual([15, 20])
  })
})
