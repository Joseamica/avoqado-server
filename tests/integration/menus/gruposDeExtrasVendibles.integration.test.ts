/**
 * hz:5fad4f26:D10: lo que queda GUARDADO cuando el SERVIDOR revisa si un grupo de extras se puede vender (Codex r1 #2 y #9).
 *
 * Desde D10 las hojas del DASHBOARD y de ANDROID ya no cuentan filas al quitar opciones: decide el SERVIDOR. Aquí, contra base real,
 * los casos que antes cubrían las pruebas de ANDROID (mínimo guardado, última opción, otro aparato a la vez), ligar un grupo que no
 * se puede vender a otro producto (suelto o familia) y que la conversión de un demo rechazada no borra nada.
 *
 * Contra base real. Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci \
 *   --runTestsByPath tests/integration/menus/gruposDeExtrasVendibles.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
import {
  assignModifierGroupToProduct,
  deleteModifier,
  updateModifier,
  updateModifierGroup,
} from '@/services/dashboard/menu.dashboard.service'
import * as basePlan from '@/services/access/basePlan.service'
import { createProductWithVariants, updateProductGroup } from '@/services/product-variants/productGroup.service'
import { cleanDemoData } from '@/services/onboarding/demoCleanup.service'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

type Regla = { required?: boolean; allowMultiple?: boolean; allowRepeat?: boolean; minSelections?: number; maxSelections?: number | null }
type Opcion = { name: string; isDemo?: boolean; active?: boolean }

let n: NegocioDePrueba
let demo: NegocioDePrueba
beforeAll(async () => {
  n = await crearNegocio('grupos-d10')
  demo = await crearNegocio('grupos-d10-demo')
  await prisma.venue.update({ where: { id: demo.venueId }, data: { status: 'TRIAL' } })
})
afterAll(async () => {
  await n?.limpiar()
  await demo?.limpiar()
})

/** Un grupo como lo dejaron datos de antes (sin pasar por la revisión): la base lo acepta tal cual. */
async function grupo(venueId: string, name: string, regla: Regla, opciones: Opcion[], isDemo = false) {
  return prisma.modifierGroup.create({
    data: {
      venueId,
      name,
      isDemo,
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 1,
      maxSelections: null,
      ...regla,
      modifiers: { create: opciones.map(o => ({ price: 0, ...o })) },
    },
    include: { modifiers: true },
  })
}
const idDe = (g: { modifiers: Array<{ id: string; name: string }> }, nombre: string) => g.modifiers.find(m => m.name === nombre)!.id
const prendidas = async (groupId: string) =>
  (await prisma.modifier.findMany({ where: { groupId, active: true }, select: { name: true }, orderBy: { name: 'asc' }, take: 50 })).map(
    m => m.name,
  )
const producto = (venueId: string, categoryId: string, name: string, isDemo = false) =>
  prisma.product.create({ data: { venueId, categoryId, name, sku: `${name}-${Date.now()}-${Math.random()}`, price: 50, isDemo } as any })

describe('D10 · quitar opciones: lo que queda guardado', () => {
  it('la última opción de un grupo obligatorio sin mínimo: 400 y sigue prendida', async () => {
    const g = await grupo(n.venueId, 'Leches', { minSelections: 0 }, [{ name: 'Entera' }])

    await expect(deleteModifier(n.venueId, g.id, idDe(g, 'Entera'))).rejects.toMatchObject({ statusCode: 400 })
    expect(await prendidas(g.id)).toEqual(['Entera'])
  })

  it('el mínimo GUARDADO manda aunque la hoja no lo mande: pide 2, quitar «Roja» deja 1 → 400 y las dos siguen', async () => {
    const g = await grupo(n.venueId, 'Salsas guardadas', { minSelections: 2 }, [{ name: 'Verde' }, { name: 'Roja' }])

    await expect(deleteModifier(n.venueId, g.id, idDe(g, 'Roja'))).rejects.toMatchObject({ statusCode: 400 })
    expect(await prendidas(g.id)).toEqual(['Roja', 'Verde'])
  })

  it('con «Verde» repetible, quitar «Roja» de un grupo que pide 2 sí se guarda', async () => {
    const g = await grupo(n.venueId, 'Salsas repetibles', { minSelections: 2, allowRepeat: true }, [{ name: 'Verde' }, { name: 'Roja' }])

    await deleteModifier(n.venueId, g.id, idDe(g, 'Roja'))
    expect(await prendidas(g.id)).toEqual(['Verde'])
  })

  it('dos aparatos quitan a la vez las dos opciones de un grupo que pide 1: entra una, la otra 400, y queda una prendida', async () => {
    const g = await grupo(n.venueId, 'Tortillas', { minSelections: 1 }, [{ name: 'Maíz' }, { name: 'Harina' }])

    const r = await Promise.allSettled([
      deleteModifier(n.venueId, g.id, idDe(g, 'Maíz')),
      deleteModifier(n.venueId, g.id, idDe(g, 'Harina')),
    ])

    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(r.find(x => x.status === 'rejected')).toMatchObject({ reason: { statusCode: 400 } })
    expect(await prendidas(g.id)).toHaveLength(1)
  })
})

describe('D10 · ligar un grupo que no se puede vender a otro producto', () => {
  it('🔴 producto suelto: 400, no se liga; renombrar el grupo heredado sí se puede', async () => {
    const roto = await grupo(n.venueId, 'Salsas rotas', { minSelections: 4, maxSelections: 2 }, [{ name: 'Verde' }])
    const tacos = await producto(n.venueId, n.categoryId, 'Tacos')

    await expect(assignModifierGroupToProduct(n.venueId, tacos.id, { modifierGroupId: roto.id } as any)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('«Salsas rotas»'),
    })
    expect(await prisma.productModifierGroup.count({ where: { productId: tacos.id } })).toBe(0)

    await updateModifierGroup(n.venueId, roto.id, { name: 'Salsas de la casa' } as any)
    expect((await prisma.modifierGroup.findUnique({ where: { id: roto.id } }))?.name).toBe('Salsas de la casa')
  })

  it('🔴 familia nueva con ese grupo: 400 y no se crea nada', async () => {
    const roto = await grupo(n.venueId, 'Salsas rotas 2', { minSelections: 4, maxSelections: 2 }, [{ name: 'Verde' }])

    await expect(
      createProductWithVariants(
        n.venueId,
        {
          name: 'Gorditas',
          categoryId: n.categoryId,
          options: [{ name: 'Tamaño', values: ['Chica', 'Grande'] }],
          variants: [
            { values: ['Chica'], price: 30 },
            { values: ['Grande'], price: 45 },
          ],
          modifierGroupIds: [roto.id],
        } as any,
        n.actor,
      ),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.product.count({ where: { venueId: n.venueId, name: { startsWith: 'Gorditas' } } })).toBe(0)
  })

  it('🔴 familia existente: agregarle ese grupo da 400; conservar un grupo que ya tenía (aunque ya no alcance) se guarda', async () => {
    const vendible = await grupo(n.venueId, 'Quesos', { minSelections: 1 }, [{ name: 'Oaxaca' }, { name: 'Panela' }])
    const fam = await createProductWithVariants(
      n.venueId,
      {
        name: 'Quesadillas',
        categoryId: n.categoryId,
        options: [{ name: 'Tortilla', values: ['Maíz', 'Harina'] }],
        variants: [
          { values: ['Maíz'], price: 30 },
          { values: ['Harina'], price: 35 },
        ],
        modifierGroupIds: [vendible.id],
      } as any,
      n.actor,
    )
    // Datos de antes: el grupo que la familia ya tenía quedó pidiendo más de lo que deja elegir.
    await prisma.modifierGroup.update({ where: { id: vendible.id }, data: { minSelections: 3 } })
    const roto = await grupo(n.venueId, 'Salsas rotas 3', { minSelections: 4, maxSelections: 2 }, [{ name: 'Verde' }])

    await expect(
      updateProductGroup(n.venueId, fam.groupId, { modifierGroupIds: [vendible.id, roto.id] } as any, n.actor),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Salsas rotas 3»') })
    await expect(
      updateProductGroup(n.venueId, fam.groupId, { name: 'Quesadillas de comal', modifierGroupIds: [vendible.id] } as any, n.actor),
    ).resolves.toBeDefined()
  })
})

describe('D10 · activar la cuenta de un demo que dejaría un grupo sin vender', () => {
  it('400 y NO se borra nada: las opciones de ejemplo y el producto demo siguen; con «Verde» repetible se limpia', async () => {
    // «Combinar» adoptó el grupo (ya no es demo) y trajo «Verde»; «Roja» y «Habanero» siguen siendo de ejemplo.
    const g = await grupo(demo.venueId, 'Salsas adoptadas', { minSelections: 2 }, [
      { name: 'Verde' },
      { name: 'Roja', isDemo: true },
      { name: 'Habanero', isDemo: true },
    ])
    const ejemplo = await producto(demo.venueId, demo.categoryId, 'Ejemplo', true)

    await expect(cleanDemoData(demo.venueId)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('«Roja»') })
    expect(await prendidas(g.id)).toEqual(['Habanero', 'Roja', 'Verde'])
    expect(await prisma.product.count({ where: { id: ejemplo.id } })).toBe(1)

    await prisma.modifierGroup.update({ where: { id: g.id }, data: { allowRepeat: true } })
    await expect(cleanDemoData(demo.venueId)).resolves.toMatchObject({ deletedModifiers: 2 })
    expect(await prendidas(g.id)).toEqual(['Verde'])
  })
})

describe('D10 · activar la cuenta mientras un GERENTE guarda un extra ligado (Codex r2 #2)', () => {
  /** Hasta que alguna sesión esté esperando un candado (o 3 s): así sabemos que la edición ya se formó detrás de la conversión. */
  async function hastaQueAlguienEspere() {
    for (let i = 0; i < 30; i++) {
      const [{ n: esperando }] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`
      if (esperando > 0) return
      await new Promise(r => setTimeout(r, 100))
    }
  }

  it('la edición espera a la conversión entera (no se esperan uno al otro) y, si el platillo ya no existe, 404 sin escribir', async () => {
    const plan = jest.spyOn(basePlan, 'venueHasFeatureAccess').mockResolvedValue(true)
    try {
      const g = await grupo(n.venueId, 'Guarniciones', { required: false, minSelections: 0 }, [{ name: 'Papas' }, { name: 'Aros' }])
      const ejemplo = await producto(n.venueId, n.categoryId, 'Papas de ejemplo', true)

      // La conversión, como `cleanDemoData`: primero la fila del negocio; luego (ya borrado el platillo de ejemplo) el grupo.
      let candadoTomado!: () => void
      const tomado = new Promise<void>(r => (candadoTomado = r))
      let seguir!: () => void
      const puedeSeguir = new Promise<void>(r => (seguir = r))
      const conversion = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${n.venueId} FOR UPDATE`
          candadoTomado()
          await puedeSeguir
          await tx.product.delete({ where: { id: ejemplo.id } })
          // NOWAIT: si la edición ya tuviera el grupo, aquí se esperarían uno al otro (falla en vez de colgarse).
          await tx.$queryRaw`SELECT id FROM "ModifierGroup" WHERE id = ${g.id} FOR UPDATE NOWAIT`
        },
        { timeout: 20_000 },
      )
      await tomado
      const edicion = updateModifier(n.venueId, g.id, idDe(g, 'Papas'), { linkedProductId: ejemplo.id, active: true } as any).then(
        () => 'guardó',
        (e: any) => e,
      )
      await hastaQueAlguienEspere()
      seguir()

      await expect(conversion).resolves.toBeUndefined()
      expect(await edicion).toMatchObject({ statusCode: 404, code: 'MODIFIER_LINK_PRODUCT_NOT_FOUND' })
      expect((await prisma.modifier.findUnique({ where: { id: idDe(g, 'Papas') } }))?.linkedProductId).toBeNull()
    } finally {
      plan.mockRestore()
    }
  })
})
