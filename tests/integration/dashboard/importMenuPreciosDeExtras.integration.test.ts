/**
 * hz:2cf27d4c:D2 — el precio de un extra que trae el archivo se guarda, o se dice. En «combinar» se ignoraba y contaba como importado, y
 * dos productos con el mismo grupo y precios distintos se quedaban con el del primero. Dirección A (29-dic): quién dice qué precios van a
 * cambiar es el SERVIDOR; sin el «sí» de la persona no se guarda nada. Contra Postgres REAL, negocio nuevo por caso.
 */
import { logAction } from '@/services/dashboard/activity-log.service'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SERVICIO = { type: 'SERVICE' as const, servicePrincipalId: 'EXTRAS_PRUEBA' }
const usados: Negocio[] = []
type Extra = { name: string; price: number }
type Visto = { id: string; from: number; to: number; products: number }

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
/** Lo que manda el panel nuevo: el archivo y los precios que la persona ya vio y aceptó (la primera vez, ninguno). */
const importar = (x: Negocio, vistos: Visto[], ...products: ReturnType<typeof producto>[]) =>
  importMenu(x.venueId, { ...archivo('merge', ...products), modifierPrices: vistos }, SERVICIO)
/** Lo que el SERVIDOR pide revisar. */
const porConfirmar = (x: Negocio, vistos: Visto[], ...products: ReturnType<typeof producto>[]) =>
  importar(x, vistos, ...products).then(
    () => {
      throw new Error('no preguntó')
    },
    e => {
      expect(e).toMatchObject({ statusCode: 409, code: 'MENU_IMPORT_PRICES_TO_CONFIRM' })
      return e.details.precios as Array<{
        id: string
        grupo: string
        extra: string
        precio: number
        precioDelArchivo: number
        productos: number
      }>
    },
  )
const vistos = (precios: Awaited<ReturnType<typeof porConfirmar>>): Visto[] =>
  precios.map(p => ({ id: p.id, from: p.precio, to: p.precioDelArchivo, products: p.productos }))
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
  it('🔴 antes de cambiar un precio pregunta, con el de hoy, el del archivo y cuántos productos lo usan; y no guarda nada', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]), producto('C', [{ name: 'Mediano', price: 15 }]))
    const [antes] = await extrasDe(x)

    const nuevo = { ...producto('B', [{ name: 'Mediano', price: 20 }]), name: 'Nuevo' }
    const lista = await porConfirmar(x, [], producto('A', [{ name: 'Mediano', price: 20 }]), nuevo)

    expect(lista).toEqual([{ id: antes.id, grupo: 'Tamaño', extra: 'Mediano', precio: 15, precioDelArchivo: 20, productos: 3 }])
    expect(await precios(x)).toEqual({ Mediano: 15 })
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it('🔴 con el «sí», queda el del archivo en el mismo extra, y su cambio en la bitácora', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const [antes] = await extrasDe(x)
    const cambio = [producto('A', [{ name: 'Mediano', price: 20 }]), producto('B', [{ name: 'Mediano', price: 20 }])]

    const r = await importar(x, vistos(await porConfirmar(x, [], ...cambio)), ...cambio)

    expect((await extrasDe(x)).map(e => [e.id, Number(e.price), e.active])).toEqual([[antes.id, 20, true]])
    expect(r.stats.preciosDeExtrasCambiados).toBe(1)
    // `logAction` está simulado en integración: se revisa la llamada.
    const cambios = (logAction as jest.Mock).mock.calls
      .map(([c]) => c)
      .filter(c => c.action === 'MODIFIER_UPDATED' && c.venueId === x.venueId)
    expect(cambios).toMatchObject([{ entityId: antes.id, data: { price: { from: 15, to: 20 } } }])
  })

  it('🔴 si alguien lo cambió mientras la persona revisaba, vuelve a preguntar con el de ahora', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const visto = vistos(await porConfirmar(x, [], cambio))
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { price: 18 } })

    const otraVez = await porConfirmar(x, visto, cambio)
    expect(otraVez).toMatchObject([{ precio: 18, precioDelArchivo: 20 }])
    expect(await precios(x)).toEqual({ Mediano: 18 })
    await importar(x, vistos(otraVez), cambio)
    expect(await precios(x)).toEqual({ Mediano: 20 })
  })

  it('🔴 con dos precios y uno cambiado a media revisión, vuelve la lista COMPLETA: con ella termina, no pregunta sin fin (Codex r3 #2)', async () => {
    const x = await negocio()
    const extras = (a: number, b: number) => [
      { name: 'Mediano', price: a },
      { name: 'Grande', price: b },
    ]
    await importar(x, [], producto('A', extras(15, 25)))
    const cambio = producto('A', extras(20, 30))
    const visto = vistos(await porConfirmar(x, [], cambio))
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId }, name: 'Grande' }, data: { price: 26 } })

    const otraVez = await porConfirmar(x, visto, cambio)
    expect(otraVez.map(p => [p.extra, p.precio, p.precioDelArchivo])).toEqual([
      ['Mediano', 15, 20],
      ['Grande', 26, 30],
    ])
    await importar(x, vistos(otraVez), cambio)
    expect(await precios(x)).toEqual({ Mediano: 20, Grande: 30 })
  })

  it('🔴 si ahora lo usa otro producto, no es lo que la persona aceptó: pregunta otra vez (Codex r3 #3)', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const visto = vistos(await porConfirmar(x, [], cambio))
    const [{ groupId }] = await extrasDe(x)
    const { categoryId } = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId } })
    await prisma.product.create({
      data: { venueId: x.venueId, name: 'Z', sku: 'Z', price: 1, categoryId, modifierGroups: { create: { groupId } } },
    })

    const otraVez = await porConfirmar(x, visto, cambio)
    expect(otraVez).toMatchObject([{ precio: 15, precioDelArchivo: 20, productos: 2 }])
    expect(await precios(x)).toEqual({ Mediano: 15 })
    await importar(x, vistos(otraVez), cambio)
    expect(await precios(x)).toEqual({ Mediano: 20 })
  })

  it('si alguien ya le puso el del archivo, no hay nada que preguntar', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const visto = vistos(await porConfirmar(x, [], cambio))
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { price: 20 } })
    expect((await importar(x, visto, cambio)).stats.preciosDeExtrasCambiados).toBe(0)
  })

  describe('dos grupos «Tamaño» en el mismo negocio (Codex r1 #3, r2 #2)', () => {
    async function dosGrupos() {
      const x = await negocio()
      await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
      const [deA] = await extrasDe(x)
      // El más reciente: el que escogía la importación para todos.
      const otro = await prisma.modifierGroup.create({
        data: { venueId: x.venueId, name: 'Tamaño', modifiers: { create: { name: 'Mediano', price: 25 } } },
        include: { modifiers: true },
      })
      const p = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId } })
      const b = await prisma.product.create({
        data: {
          venueId: x.venueId,
          name: 'B',
          sku: 'B',
          price: 1,
          categoryId: p.categoryId,
          modifierGroups: { create: { groupId: otro.id } },
        },
      })
      return { x, deA, deB: otro.modifiers[0], b, otro }
    }
    const grupoDe = async (x: Negocio, sku: string) =>
      (await prisma.productModifierGroup.findMany({ where: { product: { venueId: x.venueId, sku } } })).map(v => v.groupId)

    it('🔴 cada producto conserva el suyo: volver a subir el menú exportado no mueve grupos ni precios', async () => {
      const { x, deA, deB, otro } = await dosGrupos()
      const r = await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]), producto('B', [{ name: 'Mediano', price: 25 }]))
      expect(await grupoDe(x, 'A')).toEqual([deA.groupId])
      expect(await grupoDe(x, 'B')).toEqual([otro.id])
      expect((await extrasDe(x)).map(e => Number(e.price)).sort()).toEqual([15, 25])
      expect(r.stats).toMatchObject({ preciosDeExtrasCambiados: 0, modifiers: 0, modifierGroups: 0 })
      expect(deB.active).toBe(true)
    })

    it('🔴 «reemplazar» tampoco los mezcla: cada producto se queda con su grupo, sus opciones y sus precios (Codex r3 #4)', async () => {
      const { x, deA, otro } = await dosGrupos()
      await prisma.modifier.create({ data: { groupId: otro.id, name: 'Litro', price: 40 } })
      const deB = [
        { name: 'Mediano', price: 25 },
        { name: 'Litro', price: 40 },
      ]
      await importMenu(x.venueId, archivo('replace', producto('A', [{ name: 'Mediano', price: 16 }]), producto('B', deB)), SERVICIO)
      expect(await grupoDe(x, 'A')).toEqual([deA.groupId])
      expect(await grupoDe(x, 'B')).toEqual([otro.id])
      expect((await extrasDe(x)).map(e => [e.groupId, e.name, Number(e.price), e.active])).toEqual([
        [deA.groupId, 'Mediano', 16, true],
        [otro.id, 'Mediano', 25, true],
        [otro.id, 'Litro', 40, true],
      ])
    })

    it('🔴 con «Tamaño » y «Tamaño», un producto nuevo toma el que se llama igual, no el más reciente (Codex r3 #4)', async () => {
      const { x, deA, otro } = await dosGrupos()
      await prisma.modifierGroup.update({ where: { id: otro.id }, data: { name: 'Tamaño ' } })
      await importar(x, [], producto('C', [{ name: 'Mediano', price: 15 }]))
      expect(await grupoDe(x, 'C')).toEqual([deA.groupId])
    })

    it('🔴 cambia sólo el del producto que lo trae', async () => {
      const { x, deA } = await dosGrupos()
      const lista = await porConfirmar(x, [], producto('A', [{ name: 'Mediano', price: 16 }]))
      expect(lista).toMatchObject([{ id: deA.id, precio: 15, productos: 1 }])
    })
  })

  it('🔴 dos opciones vivas con el mismo nombre se preguntan y se cambian las dos (Codex r1 #7)', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const [uno] = await extrasDe(x)
    await prisma.modifier.create({ data: { groupId: uno.groupId, name: 'Mediano', price: 20 } })

    const cambio = producto('A', [{ name: 'Mediano', price: 25 }])
    const lista = await porConfirmar(x, [], cambio)
    expect(lista.map(p => p.precio).sort()).toEqual([15, 20])
    await importar(x, vistos(lista), cambio)
    expect((await extrasDe(x)).map(e => Number(e.price))).toEqual([25, 25])
  })

  it('🔴 más de 50 opciones con el mismo nombre: ninguna se queda atrás callada (Codex r2 #8)', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    const [{ groupId }] = await extrasDe(x)
    await prisma.modifier.createMany({ data: Array.from({ length: 60 }, () => ({ groupId, name: 'Mediano', price: 15 })) })
    expect(await porConfirmar(x, [], producto('A', [{ name: 'Mediano', price: 20 }]))).toHaveLength(61)
  })

  // El segundo, con los espacios raros que quita `trim()` en el panel: U+202F y U+3000 (Codex r3 #6).
  it.each([
    ['Tamaño ', ' Mediano '],
    ['Tamaño\u202f', '\u3000Mediano\u202f'],
  ])('🔴 un nombre guardado con un espacio de más es el mismo: no se crea otro (%j, %j) (Codex r2 #3)', async (grupo, extra) => {
    const x = await negocio()
    const g = await prisma.modifierGroup.create({
      data: { venueId: x.venueId, name: grupo, modifiers: { create: { name: extra, price: 15 } } },
    })
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const lista = await porConfirmar(x, [], cambio)
    expect(lista).toMatchObject([{ precio: 15, precioDelArchivo: 20 }])
    await importar(x, vistos(lista), cambio)
    expect((await extrasDe(x)).map(e => [e.groupId, Number(e.price)])).toEqual([[g.id, 20]])
    expect(await prisma.modifierGroup.count({ where: { venueId: x.venueId } })).toBe(1)
  })

  it('un panel viejo no sabe contestar: como siempre, no cambia el precio y lo demás sí entra', async () => {
    const x = await negocio()
    await importMenu(x.venueId, archivo('merge', producto('A', [{ name: 'Mediano', price: 15 }])), SERVICIO)
    await importMenu(
      x.venueId,
      archivo('merge', producto('A', [{ name: 'Mediano', price: 20 }]), producto('B', [{ name: 'Mediano', price: 20 }])),
      SERVICIO,
    )
    expect(await precios(x)).toEqual({ Mediano: 15 })
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it('«reemplazar» no pregunta: el archivo manda', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    await importMenu(x.venueId, archivo('replace', producto('A', [{ name: 'Mediano', price: 20 }])), SERVICIO)
    expect(await precios(x)).toEqual({ Mediano: 20 })
  })

  it.each(['merge', 'replace'] as const)(
    '🔴 un extra con dos precios no entra, dice todos los que hay y no guarda nada (%s)',
    async mode => {
      const x = await negocio()
      const extras = (a: number, b: number) => [
        { name: 'Mediano', price: a },
        { name: 'Grande', price: b },
      ]
      await expect(
        importMenu(x.venueId, archivo(mode, producto('A', extras(20, 30)), producto('B', extras(15, 25))), SERVICIO),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'MENU_IMPORT_MODIFIERS_REJECTED',
        message: expect.stringContaining(
          '«Mediano» del grupo «Tamaño» cuesta $20.00 en «Producto A» (SKU A) y $15.00 en «Producto B» (SKU B)',
        ),
        details: {
          modificadoresRechazados: { total: 2, ejemplos: [expect.stringContaining('«Mediano»'), expect.stringContaining('«Grande»')] },
        },
      })
      expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(0)
    },
  )

  it('🔴 «reemplazar» con un grupo sin ningún modificador no apaga los que tiene: lo dice (Codex r2 #4)', async () => {
    const x = await negocio()
    await importar(x, [], producto('A', [{ name: 'Mediano', price: 15 }]))
    await expect(importMenu(x.venueId, archivo('replace', producto('A', [])), SERVICIO)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('El grupo «Tamaño» de «Producto A» (SKU A) no trae ningún modificador'),
    })
    expect(await precios(x)).toEqual({ Mediano: 15 })
  })

  it('con otro nombre de grupo, cada producto lleva su precio', async () => {
    const x = await negocio()
    await importar(
      x,
      [],
      producto('A', [{ name: 'Mediano', price: 20 }], 'Tamaño hamburguesa'),
      producto('B', [{ name: 'Mediano', price: 15 }], 'Tamaño papas'),
    )
    expect((await extrasDe(x)).map(e => Number(e.price)).sort()).toEqual([15, 20])
  })
})
