/**
 * hz:2cf27d4c:D2 — el precio de un extra que trae el archivo se guarda, o se dice. En «combinar» se ignoraba y contaba como importado, y
 * dos productos con el mismo grupo y precios distintos se quedaban con el del primero. Dirección A (29-dic): quién dice qué precios van a
 * cambiar es el SERVIDOR; sin el «sí» de la persona no se guarda nada. Contra Postgres REAL, negocio nuevo por caso.
 */
import { logAction } from '@/services/dashboard/activity-log.service'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import { createProductWithVariants } from '@/services/product-variants/productGroup.service'
import prisma from '@/utils/prismaClient'

import { limpiarNegocios, nuevoNegocio, type Negocio } from '../fiscal/exclusionContable.fixtures'

jest.setTimeout(120_000)

const SERVICIO = { type: 'SERVICE' as const, servicePrincipalId: 'EXTRAS_PRUEBA' }
type Extra = { name: string; price: number }

const negocio = () => nuevoNegocio({ contabilidad: false })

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
/** Lo que manda el panel nuevo: el archivo y la marca de la lista que la persona ya vio y aceptó (la primera vez, ninguna). */
const importar = (x: Negocio, vista: string, ...products: ReturnType<typeof producto>[]) =>
  importMenu(x.venueId, { ...archivo('merge', ...products), modifierPricesSeen: vista }, SERVICIO)
/** Lo que el SERVIDOR pide revisar. */
const porConfirmar = (x: Negocio, vista: string, ...products: ReturnType<typeof producto>[]) =>
  importar(x, vista, ...products).then(
    () => {
      throw new Error('no preguntó')
    },
    e => {
      expect(e).toMatchObject({ statusCode: 409, code: 'MENU_IMPORT_PRICES_TO_CONFIRM' })
      return e.details as {
        vista: string
        precios: Array<{ id: string; grupo: string; extra: string; precio: number; precioDelArchivo: number; productos: number }>
      }
    },
  )
const precios = async (x: Negocio) =>
  Object.fromEntries(
    (await prisma.modifier.findMany({ where: { group: { venueId: x.venueId }, active: true }, orderBy: { id: 'asc' } })).map(m => [
      m.name,
      Number(m.price),
    ]),
  )

const extrasDe = (x: Negocio) => prisma.modifier.findMany({ where: { group: { venueId: x.venueId } }, orderBy: { id: 'asc' } })

afterAll(async () => {
  await limpiarNegocios()
  await prisma.$disconnect()
})

describe('importar el menú: el precio de los extras', () => {
  it('🔴 antes de cambiar un precio pregunta, con el de hoy, el del archivo y cuántos productos lo usan; y no guarda nada', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]), producto('C', [{ name: 'Mediano', price: 15 }]))
    const [antes] = await extrasDe(x)

    const nuevo = { ...producto('B', [{ name: 'Mediano', price: 20 }]), name: 'Nuevo' }
    const lista = await porConfirmar(x, '', producto('A', [{ name: 'Mediano', price: 20 }]), nuevo)

    expect(lista.precios).toEqual([{ id: antes.id, grupo: 'Tamaño', extra: 'Mediano', precio: 15, precioDelArchivo: 20, productos: 3 }])
    expect(await precios(x)).toEqual({ Mediano: 15 })
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it('🔴 con el «sí», queda el del archivo en el mismo extra, y su cambio en la bitácora', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const [antes] = await extrasDe(x)
    const cambio = [producto('A', [{ name: 'Mediano', price: 20 }]), producto('B', [{ name: 'Mediano', price: 20 }])]

    const r = await importar(x, (await porConfirmar(x, '', ...cambio)).vista, ...cambio)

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
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const { vista } = await porConfirmar(x, '', cambio)
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { price: 18 } })

    const otraVez = await porConfirmar(x, vista, cambio)
    expect(otraVez.precios).toMatchObject([{ precio: 18, precioDelArchivo: 20 }])
    expect(await precios(x)).toEqual({ Mediano: 18 })
    await importar(x, otraVez.vista, cambio)
    expect(await precios(x)).toEqual({ Mediano: 20 })
  })

  it('🔴 con dos precios y uno cambiado a media revisión, vuelve la lista COMPLETA: con ella termina, no pregunta sin fin (Codex r3 #2)', async () => {
    const x = await negocio()
    const extras = (a: number, b: number) => [
      { name: 'Mediano', price: a },
      { name: 'Grande', price: b },
    ]
    await importar(x, '', producto('A', extras(15, 25)))
    const cambio = producto('A', extras(20, 30))
    const { vista } = await porConfirmar(x, '', cambio)
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId }, name: 'Grande' }, data: { price: 26 } })

    const otraVez = await porConfirmar(x, vista, cambio)
    expect(otraVez.precios.map(p => [p.extra, p.precio, p.precioDelArchivo])).toEqual([
      ['Mediano', 15, 20],
      ['Grande', 26, 30],
    ])
    await importar(x, otraVez.vista, cambio)
    expect(await precios(x)).toEqual({ Mediano: 20, Grande: 30 })
  })

  it('🔴 si ahora lo usa otro producto, no es lo que la persona aceptó: pregunta otra vez (Codex r3 #3)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const { vista } = await porConfirmar(x, '', cambio)
    const [{ groupId }] = await extrasDe(x)
    const { categoryId } = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId } })
    await prisma.product.create({
      data: { venueId: x.venueId, name: 'Z', sku: 'Z', price: 1, categoryId, modifierGroups: { create: { groupId } } },
    })

    const otraVez = await porConfirmar(x, vista, cambio)
    expect(otraVez.precios).toMatchObject([{ precio: 15, precioDelArchivo: 20, productos: 2 }])
    expect(await precios(x)).toEqual({ Mediano: 15 })
    await importar(x, otraVez.vista, cambio)
    expect(await precios(x)).toEqual({ Mediano: 20 })
  })

  it('🔴 si son los mismos dos pero ya no los mismos productos, pregunta otra vez (Codex r4 #1)', async () => {
    const x = await negocio()
    const extras = (price: number) => [{ name: 'Mediano', price }]
    await importar(x, '', producto('A', extras(15)), producto('B', extras(15)), producto('C', extras(9), 'Otro'))
    const { vista } = await porConfirmar(x, '', producto('A', extras(20)))
    const deB = await prisma.productModifierGroup.findFirstOrThrow({ where: { product: { venueId: x.venueId, sku: 'B' } } })
    const c = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId, sku: 'C' } })
    await prisma.productModifierGroup.update({ where: { id: deB.id }, data: { productId: c.id } })

    const otraVez = await porConfirmar(x, vista, producto('A', extras(20)))
    expect(otraVez.precios).toMatchObject([{ precio: 15, precioDelArchivo: 20, productos: 2 }])
    await importar(x, otraVez.vista, producto('A', extras(20)))
  })

  it('🔴 si un cambio aceptado ya no se haría, tampoco es lo que aceptó: lo dice, y luego termina (Codex r4 #2)', async () => {
    const x = await negocio()
    const [mediano, bacon] = [(price: number) => [{ name: 'Mediano', price }], (price: number) => [{ name: 'Tocino', price }]]
    await importar(x, '', producto('A', mediano(15)), producto('B', mediano(15)), producto('C', bacon(8), 'Extras'))
    const cambio = [producto('A', mediano(20)), producto('C', bacon(10), 'Extras')]
    const { vista } = await porConfirmar(x, '', ...cambio)
    // Otra persona pasa A a otro «Tamaño» que ya cuesta $20: el de B se quedaría en $15 sin decirlo.
    const otro = await prisma.modifierGroup.create({
      data: { venueId: x.venueId, name: 'Tamaño', modifiers: { create: { name: 'Mediano', price: 20 } } },
    })
    await prisma.productModifierGroup.updateMany({ where: { product: { venueId: x.venueId, sku: 'A' } }, data: { groupId: otro.id } })

    const quedaUno = await porConfirmar(x, vista, ...cambio)
    expect(quedaUno.precios).toMatchObject([{ extra: 'Tocino', precio: 8, precioDelArchivo: 10 }])
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId }, name: 'Tocino' }, data: { price: 10 } })
    const ninguno = await porConfirmar(x, quedaUno.vista, ...cambio)
    expect(ninguno).toEqual({ precios: [], vista: '' })
    expect((await importar(x, ninguno.vista, ...cambio)).stats.preciosDeExtrasCambiados).toBe(0)
  })

  it('tres decimales por la API no preguntan sin fin: el extra que este mismo archivo creó no se vuelve a mirar (Codex r4 #6)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 10.005 }]), producto('B', [{ name: 'Mediano', price: 10.005 }]))
    expect(await prisma.product.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it('si alguien ya le puso el del archivo, lo dice una vez y termina', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = producto('A', [{ name: 'Mediano', price: 20 }])
    const { vista } = await porConfirmar(x, '', cambio)
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId } }, data: { price: 20 } })
    const { precios: ya, vista: ahora } = await porConfirmar(x, vista, cambio)
    expect(ya).toEqual([])
    expect((await importar(x, ahora, cambio)).stats.preciosDeExtrasCambiados).toBe(0)
  })

  it('🔴 volver a subir el menú no le quita al producto un grupo que el archivo no puede traer: el que tiene todo archivado (Codex r4 #4)', async () => {
    const x = await negocio()
    const taza = producto('A', [{ name: 'Mate', price: 5 }], 'Acabado')
    const rojo = { name: 'Rojo', price: 1 }
    await importar(x, '', { ...taza, modifierGroups: [...producto('A', [rojo], 'Color').modifierGroups, ...taza.modifierGroups] })
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId }, name: 'Rojo' }, data: { active: false } })
    const grupos = async () =>
      (
        await prisma.productModifierGroup.findMany({
          where: { product: { venueId: x.venueId } },
          include: { group: true },
          orderBy: { group: { name: 'asc' } },
        })
      ).map(v => v.group.name)

    await importar(x, '', taza)
    expect(await grupos()).toEqual(['Acabado', 'Color'])
    // Tampoco si el producto estaba archivado y el archivo lo regresa (Codex r7 #2).
    await prisma.product.updateMany({ where: { venueId: x.venueId }, data: { deletedAt: new Date(), active: false } })
    await importar(x, '', taza)
    expect(await grupos()).toEqual(['Acabado', 'Color'])
    // Si el archivo sí lo trae, con opciones nuevas, es el mismo grupo.
    await importar(x, '', { ...taza, modifierGroups: producto('A', [{ name: 'Azul', price: 1 }], 'Color').modifierGroups })
    expect(await grupos()).toEqual(['Color'])
    expect(await prisma.modifierGroup.count({ where: { venueId: x.venueId } })).toBe(2)
  })

  it.each([
    ['primero', 0],
    ['después', 1],
  ])(
    '🔴 si otra fila le pone opciones a ese grupo vacío, %s: ni el orden ni subirlo otra vez cambian nada (Codex r5 #1, r6 #3)',
    async (_orden, lugar) => {
      const x = await negocio()
      const taza = producto('A', [{ name: 'Mate', price: 5 }], 'Acabado')
      const rojo = producto('A', [{ name: 'Rojo', price: 1 }], 'Color')
      await importar(x, '', { ...taza, modifierGroups: [...rojo.modifierGroups, ...taza.modifierGroups] })
      await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId }, name: 'Rojo' }, data: { active: false } })

      const filas = [producto('B', [{ name: 'Azul', price: 5 }], 'Color')]
      filas.splice(lugar, 0, taza)
      // El archivo dice qué lleva cada uno: la taza no trae «Color», que ya no está vacío.
      for (let vez = 0; vez < 2; vez++) {
        await importar(x, '', ...filas)
        const deA = await prisma.productModifierGroup.findMany({
          where: { product: { venueId: x.venueId, sku: 'A' } },
          include: { group: true },
        })
        expect(deA.map(v => v.group.name)).toEqual(['Acabado'])
      }
    },
  )

  it('🔴 si otro producto se quedó con el SKU de uno de los dos, no son los mismos: pregunta otra vez (Codex r5 #2)', async () => {
    const x = await negocio()
    const extras = (price: number) => [{ name: 'Mediano', price }]
    await importar(x, '', producto('A', extras(15)), producto('B', extras(15)), producto('C', extras(9), 'Otro'))
    const { vista } = await porConfirmar(x, '', producto('A', extras(20)))
    const [b, c] = await Promise.all(
      ['B', 'C'].map(sku => prisma.product.findFirstOrThrow({ where: { venueId: x.venueId, sku }, include: { modifierGroups: true } })),
    )
    await prisma.product.update({ where: { id: b.id }, data: { sku: 'B-VIEJO' } })
    await prisma.product.update({ where: { id: c.id }, data: { sku: 'B' } })
    await prisma.productModifierGroup.update({ where: { id: b.modifierGroups[0].id }, data: { productId: c.id } })

    const otraVez = await porConfirmar(x, vista, producto('A', extras(20)))
    await importar(x, otraVez.vista, producto('A', extras(20)))
  })

  it('🔴 un producto nuevo cuyo SKU es el id del que salió no se confunde con él: pregunta otra vez (Codex r6 #4)', async () => {
    const x = await negocio()
    const extras = (price: number) => [{ name: 'Mediano', price }]
    await importar(x, '', producto('A', extras(15)), producto('B', extras(15)))
    const { vista } = await porConfirmar(x, '', producto('A', extras(20)))
    const b = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId, sku: 'B' } })
    await prisma.productModifierGroup.deleteMany({ where: { productId: b.id } })
    await porConfirmar(x, vista, producto('A', extras(20)), producto(b.id, extras(20)))
  })

  /** La importación empieza mientras otra persona le cambia el nombre a «Mediano» por «Grande», y espera a que termine. */
  async function importarMientrasLoRenombran(x: Negocio, vista: string, extras: Extra[]) {
    const [mediano] = await extrasDe(x)
    let soltar = () => {}
    const otraPersona = prisma.$transaction(
      async tx => {
        await tx.modifier.update({ where: { id: mediano.id }, data: { name: 'Grande' } })
        await new Promise<void>(listo => (soltar = listo))
      },
      { timeout: 20_000 },
    )
    while (
      !(await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks WHERE relation = '"Modifier"'::regclass AND mode = 'RowExclusiveLock'`)
        .length
    )
      await new Promise(r => setTimeout(r, 20))
    const importacion = importar(x, vista, producto('A', extras)).then(
      () => null,
      e => e,
    )
    await new Promise(r => setTimeout(r, 1500))
    soltar()
    await otraPersona
    return importacion
  }

  it('🔴 si le cambian el nombre a la opción mientras se importa, no le pone el precio a la otra (Codex r6 #5)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const cambio = [{ name: 'Mediano', price: 20 }]
    const { vista } = await porConfirmar(x, '', producto('A', cambio))
    // Ya no cambia ningún precio: no es lo que aceptó, y se lo dice.
    expect(await importarMientrasLoRenombran(x, vista, cambio)).toMatchObject({
      code: 'MENU_IMPORT_PRICES_TO_CONFIRM',
      details: { precios: [] },
    })
    expect((await extrasDe(x)).map(e => [e.name, Number(e.price)])).toEqual([['Grande', 15]])
  })

  it('🔴 y si el archivo trae los dos nombres al mismo precio, quedan las dos opciones (Codex r7 #3)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const dos = [
      { name: 'Mediano', price: 15 },
      { name: 'Grande', price: 15 },
    ]
    expect(await importarMientrasLoRenombran(x, '', dos)).toBeNull()
    expect(await precios(x)).toEqual({ Grande: 15, Mediano: 15 })
  })

  it('🔴 un producto con dos «Tamaño», uno vacío: el archivo habla del que tiene opciones, y pregunta por su precio (Codex r5 #3)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const [mediano] = await extrasDe(x)
    const a = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId, sku: 'A' } })
    const vacio = await prisma.modifierGroup.create({
      data: { venueId: x.venueId, name: 'Tamaño', products: { create: { productId: a.id } } },
    })

    const cambio = [producto('A', [{ name: 'Mediano', price: 20 }])]
    const { precios: lista, vista } = await porConfirmar(x, '', ...cambio)
    expect(lista).toMatchObject([{ id: mediano.id, precio: 15, precioDelArchivo: 20, productos: 1 }])
    await importar(x, vista, ...cambio)

    expect((await extrasDe(x)).map(e => [e.id, Number(e.price)])).toEqual([[mediano.id, 20]])
    expect(await prisma.productModifierGroup.count({ where: { groupId: vacio.id } })).toBe(1)
  })

  describe('dos grupos «Tamaño» en el mismo negocio (Codex r1 #3, r2 #2)', () => {
    async function dosGrupos() {
      const x = await negocio()
      await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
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
      const r = await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]), producto('B', [{ name: 'Mediano', price: 25 }]))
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

    // Antes se elegía uno por desempates mientras se guardaba: cobraba distinto según el orden de las filas (Codex r6 #1 y #2).
    it.each([
      ['merge', 'en medio', 'Tamaño'],
      ['replace', 'en medio', 'Tamaño'],
      ['replace', 'al final', 'Tamaño'],
      ['replace', 'al final', 'Tamaño '],
    ] as const)(
      '🔴 no se adivina cuál lleva un producto que no usa ninguno: lo dice y no guarda nada (%s, %s, «%s»)',
      async (mode, lugar, nombre) => {
        const { x, otro } = await dosGrupos()
        await prisma.modifierGroup.update({ where: { id: otro.id }, data: { name: nombre } })
        const foto = async () => [
          await extrasDe(x),
          await prisma.productModifierGroup.findMany({ where: { product: { venueId: x.venueId } } }),
        ]
        const antes = await foto()
        const nuevo = producto('C', [{ name: 'Grande', price: 15 }])
        const filas = [producto('A', [{ name: 'Mediano', price: 15 }]), producto('B', [{ name: 'Mediano', price: 25 }])]
        filas.splice(lugar === 'en medio' ? 1 : 2, 0, nuevo)

        await expect(importMenu(x.venueId, archivo(mode, ...filas), SERVICIO)).rejects.toMatchObject({
          statusCode: 400,
          code: 'MENU_IMPORT_MODIFIERS_REJECTED',
          message: expect.stringMatching(/Tienes 2 grupos de modificadores que se llaman «Tamaño».*«Producto C» \(SKU C\)/),
          details: { modificadoresRechazados: { total: 1 } },
        })
        expect(await foto()).toEqual(antes)
      },
    )

    it('🔴 cambia sólo el del producto que lo trae', async () => {
      const { x, deA } = await dosGrupos()
      const lista = await porConfirmar(x, '', producto('A', [{ name: 'Mediano', price: 16 }]))
      expect(lista.precios).toMatchObject([{ id: deA.id, precio: 15, productos: 1 }])
    })
  })

  it('🔴 dos opciones vivas con el mismo nombre se preguntan y se cambian las dos (Codex r1 #7)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const [uno] = await extrasDe(x)
    await prisma.modifier.create({ data: { groupId: uno.groupId, name: 'Mediano', price: 20 } })

    const cambio = producto('A', [{ name: 'Mediano', price: 25 }])
    const lista = await porConfirmar(x, '', cambio)
    expect(lista.precios.map(p => p.precio).sort()).toEqual([15, 20])
    await importar(x, lista.vista, cambio)
    expect((await extrasDe(x)).map(e => Number(e.price))).toEqual([25, 25])
  })

  it('🔴 más de 50 opciones con el mismo nombre: ninguna se queda atrás callada (Codex r2 #8)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
    const [{ groupId }] = await extrasDe(x)
    await prisma.modifier.createMany({ data: Array.from({ length: 60 }, () => ({ groupId, name: 'Mediano', price: 15 })) })
    expect((await porConfirmar(x, '', producto('A', [{ name: 'Mediano', price: 20 }]))).precios).toHaveLength(61)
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
    const lista = await porConfirmar(x, '', cambio)
    expect(lista.precios).toMatchObject([{ precio: 15, precioDelArchivo: 20 }])
    await importar(x, lista.vista, cambio)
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

  it('🔴 y si el archivo trae dos veces la misma opción, no deja la de antes junto a otra con el precio nuevo (Codex r11 #2)', async () => {
    const x = await negocio()
    const mate = (price: number, veces: number) => archivo('merge', producto('A', Array(veces).fill({ name: 'Mate', price })))
    await importMenu(x.venueId, mate(5, 1), SERVICIO)
    await importMenu(x.venueId, mate(10, 2), SERVICIO)
    expect((await extrasDe(x)).map(m => Number(m.price))).toEqual([5])
  })

  it('«reemplazar» no pregunta: el archivo manda', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 15 }]))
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

  it('🔴 «reemplazar» conserva tantas opciones con el mismo nombre como traiga el archivo (Codex r7 #1)', async () => {
    const x = await negocio()
    const mediano = { name: 'Mediano', price: 15 }
    await importar(x, '', producto('A', [mediano]))
    const [{ groupId }] = await extrasDe(x)
    await prisma.modifier.createMany({ data: [mediano, mediano].map(m => ({ ...m, groupId })) })
    const vivas = () => prisma.modifier.count({ where: { groupId, active: true } })

    await importMenu(x.venueId, archivo('replace', producto('A', [mediano, mediano, mediano])), SERVICIO)
    expect(await vivas()).toBe(3)
    // Si la persona borra una del archivo, ésa sí se apaga.
    await importMenu(x.venueId, archivo('replace', producto('A', [mediano, mediano])), SERVICIO)
    expect(await vivas()).toBe(2)
  })

  const mediano = { name: 'Mediano', price: 15 }
  /** Un negocio con un producto y dos «Mediano» prendidos en su grupo; la segunda, a `otroPrecio`. */
  async function conDosMedianos(otroPrecio = 15) {
    const x = await negocio()
    await importar(x, '', producto('A', [mediano]))
    const [{ groupId }] = await extrasDe(x)
    await prisma.modifier.create({ data: { ...mediano, price: otroPrecio, groupId } })
    return x
  }

  it.each([
    ['primero la que trae una', [[mediano], [mediano, mediano]]],
    ['primero la que trae dos', [[mediano, mediano], [mediano]]],
  ])('🔴 cuántas quedan no depende del orden de las filas: %s (Codex r8 #1)', async (_orden, [deA, deB]) => {
    const x = await conDosMedianos()
    await importMenu(x.venueId, archivo('replace', producto('A', deA), producto('B', deB)), SERVICIO)
    expect((await extrasDe(x)).map(e => e.active)).toEqual([true, true])
  })

  it.each(['merge', 'replace'] as const)(
    '🔴 dos opciones iguales en el archivo son dos, y subirlo otra vez no agrega más (%s, Codex r8 #2)',
    async mode => {
      const x = await negocio()
      const taza = producto('A', [mediano, mediano])
      // Exige elegir dos: con una sola, no entraba nada.
      Object.assign(taza.modifierGroups[0], { required: true, allowMultiple: true, minSelections: 2, maxSelections: 2 })
      for (let vez = 0; vez < 2; vez++) {
        await importMenu(x.venueId, archivo(mode, taza), SERVICIO)
        expect((await extrasDe(x)).map(e => [e.name, Number(e.price), e.active])).toEqual([
          ['Mediano', 15, true],
          ['Mediano', 15, true],
        ])
      }
    },
  )

  it('🔴 si la persona borra del archivo la de $25, se queda la de $15, no la otra con su precio (Codex r8 #7)', async () => {
    const x = await conDosMedianos(25)
    const [deQuince] = await extrasDe(x)
    await importMenu(x.venueId, archivo('replace', producto('A', [mediano])), SERVICIO)
    expect((await extrasDe(x)).map(e => [e.id === deQuince.id, Number(e.price), e.active])).toEqual([
      [true, 15, true],
      [false, 25, false], // apagada, con el precio que tenía
    ])
  })

  it('🔴 «reemplazar» tampoco le quita al producto un grupo sin opciones que usa una familia (Codex r8 #3)', async () => {
    const x = await negocio()
    const taza = producto('A', [{ name: 'Mate', price: 5 }], 'Acabado')
    await importar(x, '', {
      ...taza,
      modifierGroups: [...producto('A', [{ name: 'Rojo', price: 1 }], 'Color').modifierGroups, ...taza.modifierGroups],
    })
    const color = await prisma.modifierGroup.findFirstOrThrow({ where: { venueId: x.venueId, name: 'Color' } })
    const { categoryId } = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId } })
    const familia = await createProductWithVariants(
      x.venueId,
      {
        name: 'Playera',
        categoryId,
        modifierGroupIds: [color.id],
        options: [{ name: 'Talla', values: ['Chica'] }],
        variants: [{ values: ['Chica'], price: 30 }],
      },
      SERVICIO as never,
    )
    await prisma.modifier.updateMany({ where: { groupId: color.id }, data: { active: false } })
    const suyos = async () =>
      (
        await prisma.productModifierGroup.findMany({
          where: { product: { venueId: x.venueId, sku: 'A' } },
          include: { group: true },
          orderBy: { group: { name: 'asc' } },
        })
      ).map(v => v.group.name)

    await importMenu(x.venueId, archivo('replace', taza), SERVICIO)
    expect(await suyos()).toEqual(['Acabado', 'Color'])
    // Igual si la taza estaba archivada y el archivo la regresa (Codex r10 #3).
    await prisma.product.updateMany({ where: { venueId: x.venueId, sku: 'A' }, data: { deletedAt: new Date(), active: false } })
    await importMenu(x.venueId, archivo('replace', taza), SERVICIO)
    expect(await suyos()).toEqual(['Acabado', 'Color'])
    // Con opciones otra vez, la falta de «Color» en la fila de la taza sí lo quita; y una fila sin grupos, los deja sin ninguno.
    await importMenu(
      x.venueId,
      archivo('replace', { ...taza, modifierGroups: undefined! }, producto('B', [{ name: 'Azul', price: 1 }], 'Color')),
      SERVICIO,
    )
    expect(await suyos()).toEqual([])
    // El producto que el archivo no trae se archiva sin ese grupo desde la primera vez: subir el archivo dos veces deja lo mismo (Codex r9 #1).
    await prisma.modifier.updateMany({ where: { group: { venueId: x.venueId, name: 'Color' } }, data: { active: false } })
    const { id: productId } = await prisma.product.findFirstOrThrow({ where: { venueId: x.venueId, sku: taza.sku } })
    const { id: groupId } = await prisma.modifierGroup.findFirstOrThrow({ where: { venueId: x.venueId, name: 'Color' } })
    await prisma.productModifierGroup.create({ data: { productId, groupId } })
    await importMenu(x.venueId, archivo('replace', producto('C', [mediano])), SERVICIO)
    expect(await prisma.productModifierGroup.count({ where: { productId } })).toBe(0)
    // limpiarNegocios no conoce familias (ProductGroup → categoría es RESTRICT)
    await prisma.product.deleteMany({ where: { productGroupId: familia.groupId } })
    await prisma.productGroup.delete({ where: { id: familia.groupId } })
  })

  it('🔴 si otra persona crea la opción y le cambia el nombre mientras se importa, quedan las dos del archivo (Codex r8 #4)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Chico', price: 10 }]), producto('B', [{ name: 'Chico', price: 10 }]))
    const [{ groupId }] = await extrasDe(x)
    /** Detiene la importación al llegar a ese producto. */
    const detenerEn = (sku: string) => {
      let soltar = () => {}
      const listo = new Promise<void>(yaLoTiene => {
        void prisma
          .$transaction(
            async tx => {
              await tx.product.updateMany({ where: { venueId: x.venueId, sku }, data: { displayOrder: 7 } })
              yaLoTiene()
              await new Promise<void>(r => (soltar = r))
            },
            { timeout: 30_000 },
          )
          .catch(() => {})
      })
      return listo.then(() => () => soltar())
    }
    const esperando = async () => {
      for (let i = 0; i < 200; i++) {
        const filas = await prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
          WHERE NOT l.granted AND a.datname = current_database()`
        if (filas.length) return
        await new Promise(r => setTimeout(r, 50))
      }
      throw new Error('la importación no se detuvo')
    }
    const [soltarA, soltarB] = [await detenerEn('A'), await detenerEn('B')]
    const importacion = importar(x, '', producto('A', [mediano]), producto('B', [{ name: 'Grande', price: 15 }]))
    await esperando()
    const { id } = await prisma.modifier.create({ data: { ...mediano, groupId } })
    soltarA()
    await new Promise(r => setTimeout(r, 1000)) // ya pasó por A y espera a B
    await esperando()
    await prisma.modifier.update({ where: { id }, data: { name: 'Grande' } })
    soltarB()
    await importacion
    expect(new Set((await extrasDe(x)).map(e => e.name))).toEqual(new Set(['Chico', 'Mediano', 'Grande']))
  })

  it.each(['merge', 'replace'] as const)(
    '🔴 con el mismo SKU en dos filas no se importa nada y lo dice, como el panel (%s, Codex r7 #4, r8 #6, r9 #2 y #4)',
    async mode => {
      const x = await negocio()
      const taza = producto('A', [{ name: 'Mate', price: 5 }], 'Acabado')
      await importar(x, '', taza)
      const filas = [taza, { ...taza, modifierGroups: undefined! }, producto('B', [{ name: 'Brillo', price: 10 }], 'Acabado')]
      await expect(importMenu(x.venueId, archivo(mode, ...filas), SERVICIO)).rejects.toMatchObject({
        statusCode: 400,
        message: 'El SKU «A» está en dos productos de tu archivo: cada producto lleva el suyo. No se guardó nada.',
      })
      expect(await precios(x)).toEqual({ Mate: 5 })
    },
  )

  it('en «combinar», una lista de grupos vacía no dice nada: el panel viejo la mandaba así', async () => {
    const x = await negocio()
    const taza = producto('A', [{ name: 'Mate', price: 5 }], 'Acabado')
    await importar(x, '', taza)
    await importMenu(x.venueId, archivo('merge', { ...taza, modifierGroups: [] }), SERVICIO)
    expect(await prisma.productModifierGroup.count({ where: { product: { venueId: x.venueId } } })).toBe(1)
  })

  it('🔴 un precio con tres decimales (sólo por la API) se guarda redondeado y no vuelve a preguntar por él (Codex r9 #6)', async () => {
    const x = await negocio()
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 10.005 }]))
    expect(await precios(x)).toEqual({ Mediano: 10.01 })
    await importar(x, '', producto('A', [{ name: 'Mediano', price: 10.005 }]))
  })

  it.each(['merge', 'replace'] as const)(
    '🔴 un grupo sin ningún modificador en la fila no entra y lo dice (%s: un panel viejo sí lo deja pasar; Codex r2 #4, r10 #2)',
    async mode => {
      const x = await negocio()
      const [conTamano] = producto('A', [{ name: 'Mediano', price: 15 }]).modifierGroups
      await importar(x, '', {
        ...producto('A', [{ name: 'Azul', price: 1 }], 'Color'),
        modifierGroups: [conTamano, ...producto('A', [{ name: 'Azul', price: 1 }], 'Color').modifierGroups],
      })
      await expect(importMenu(x.venueId, archivo(mode, producto('A', [])), SERVICIO)).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('El grupo «Tamaño» de «Producto A» (SKU A) no trae ningún modificador'),
      })
      expect(await precios(x)).toEqual({ Mediano: 15, Azul: 1 })
      expect(await prisma.productModifierGroup.count({ where: { product: { venueId: x.venueId } } })).toBe(2)
    },
  )

  it('con otro nombre de grupo, cada producto lleva su precio', async () => {
    const x = await negocio()
    await importar(
      x,
      '',
      producto('A', [{ name: 'Mediano', price: 20 }], 'Tamaño hamburguesa'),
      producto('B', [{ name: 'Mediano', price: 15 }], 'Tamaño papas'),
    )
    expect((await extrasDe(x)).map(e => Number(e.price)).sort()).toEqual([15, 20])
  })
})
