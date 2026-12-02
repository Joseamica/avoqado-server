/**
 * Planes editables F2, Task 8: una versión publicada de la oferta no cambia su definición ni su número, contra Postgres REAL.
 *
 * El acceso de cada negocio lee el reparto de cada versión publicada (`repartosPublicados`). Si alguien editara una ya
 * publicada, cambiaría en silencio lo que se vendió con ella: el trigger lo rechaza, también por SQL a mano. Los escritores
 * legítimos (el publicador) sólo tocan versiones en preparación y mueven el estado; eso sigue pasando.
 *
 * La suite es dueña de la oferta, como las demás de `plan-offer.*`: empieza y termina sin puntero ni versiones.
 */
import prisma from '@/utils/prismaClient'
import { olvidarRepartos, repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { REPARTO_V1, ultimaQueLoTrae } from '@/services/access/repartoDePlanes'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

const INMUTABLE = /cannot change their definition or number/
let editorId = ''
let preparada = false

async function version(number: number | null, status: 'PREPARING' | 'PUBLISHED' | 'SUPERSEDED', definition: object = definicionDePrueba()) {
  return prisma.planOfferVersion.create({
    data: {
      number,
      status,
      definition,
      createdById: editorId,
      ...(status === 'PREPARING' ? {} : { publishedById: editorId, publishedAt: new Date() }),
    },
    select: { id: true },
  })
}

async function limpiar() {
  // Primero el puntero: su llave impide borrar la versión a la que apunta.
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
}

describe('Versiones de la oferta que no se editan (Postgres)', () => {
  beforeAll(async () => {
    if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
    preparada = true
    await limpiar()
    editorId = (
      await prisma.staff.create({ data: { email: `editor-inmutable-${Date.now()}@test.mx`, firstName: 'Beto', lastName: 'Editor' } })
    ).id
  })

  afterEach(async () => {
    if (preparada) await limpiar()
  })

  afterAll(async () => {
    if (!preparada) return
    await prisma.staff.deleteMany({ where: { id: editorId } })
  })

  it('cambiar la definición de una versión publicada → error de Postgres (por Prisma y por SQL a mano)', async () => {
    const { id } = await version(1, 'PUBLISHED')
    const otra = definicionDePrueba({ netos: { 'PRO:monthly': 79900 } })
    await expect(prisma.planOfferVersion.update({ where: { id }, data: { definition: otra } })).rejects.toThrow(INMUTABLE)
    await expect(
      prisma.$executeRaw`UPDATE "PlanOfferVersion" SET "definition" = jsonb_set("definition", '{PRO,features}', '[]'::jsonb) WHERE "id" = ${id}`,
    ).rejects.toThrow(INMUTABLE)
    const leida = await prisma.planOfferVersion.findUniqueOrThrow({ where: { id }, select: { definition: true } })
    expect(leida.definition).toEqual(definicionDePrueba())
  })

  it('cambiar el número de una versión SUPERSEDED → error de Postgres', async () => {
    const { id } = await version(1, 'SUPERSEDED')
    await expect(prisma.planOfferVersion.update({ where: { id }, data: { number: 7 } })).rejects.toThrow(INMUTABLE)
  })

  it('los escritores legítimos siguen: preparar, publicar con número y pasar a SUPERSEDED', async () => {
    const { id } = await version(null, 'PREPARING')
    // Lo que hace `guardarPrecio`: tocar la definición mientras se prepara.
    await prisma.$executeRaw`UPDATE "PlanOfferVersion" SET "definition" = jsonb_set("definition", '{PRO,monthly,stripePriceId}', to_jsonb(${'price_x'}::text)) WHERE "id" = ${id} AND "status" = 'PREPARING'`
    // Lo que hace `moverPunterosEnUnaTransaccion`: publicar con su número y después reemplazarla.
    await prisma.planOfferVersion.updateMany({
      where: { id, status: 'PREPARING' },
      data: { status: 'PUBLISHED', number: 1, publishedAt: new Date(), publishedById: editorId },
    })
    await prisma.planOfferVersion.updateMany({ where: { id, status: 'PUBLISHED' }, data: { status: 'SUPERSEDED' } })
    const fila = await prisma.planOfferVersion.findUniqueOrThrow({
      where: { id },
      select: { status: true, number: true, definition: true },
    })
    expect(fila).toMatchObject({ status: 'SUPERSEDED', number: 1 })
    expect((fila.definition as any).PRO.monthly.stripePriceId).toBe('price_x')
  })

  it('el acceso lee los repartos publicados de la base: v1 sin listas y v2 con Pro sin PROMOTIONS', async () => {
    await version(1, 'SUPERSEDED')
    const d = definicionDePrueba()
    const v2 = await version(2, 'PUBLISHED', {
      ...d,
      PRO: { ...d.PRO, features: REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS') },
    })
    await version(null, 'PREPARING')
    await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: v2.id, revision: 2 } })
    olvidarRepartos()
    const r = await repartosPublicados({ sinCache: true, estricto: true })
    expect(r.vigente).toBe(2)
    expect(r.versiones.map(v => v.numero)).toEqual([1, 2])
    expect(ultimaQueLoTrae(r, 'PRO', 'PROMOTIONS')).toBe(1)
  })
})
