/**
 * Planes libres (B1, Task A4): los lectores de la oferta que van directo a Postgres con una versión v2 (`schemaVersion: 2`, la lista de
 * planes), contra la base REAL:
 * - `hayVersionConFunciones` (SQL crudo sobre `definition`): una v2 publica las funciones de cada plan, así que contesta lo mismo que
 *   una v1 con sus listas;
 * - `repartosPublicados` (una sola sentencia): una v2 vigente no es 503 y trae `porPlan` con todos sus planes;
 * - «Versiones» del SUPERADMIN (`versionesConResultados`): una v1 histórica y una v2 vigente en la misma respuesta, sin 503.
 *
 * Base propia, como las demás suites de la oferta: sólo corre en una base desechable y, bajo esa guarda, es dueña de la oferta (vacía
 * el puntero y las versiones al empezar y antes de cada caso). Sus versiones se publican en 2091 (fechas fijas), lejos de los registros
 * de otras suites. Al terminar borra lo suyo por los ids que guardó.
 */
import prisma from '@/utils/prismaClient'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { hayVersionConFunciones } from '@/services/billing/planOffer'
import { versionesConResultados } from '@/services/billing/planOfferVersionsReport'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const suffix = `a4v${Date.now()}`
const DIA = 86_400_000
const BASE = Date.UTC(2091, 0, 1)
const NOW = new Date(BASE + 10 * DIA)

const versionIds: string[] = []
const staffIds: string[] = []
let editorId: string
/** `true` sólo cuando pasó la guarda de la base desechable: si no, la limpieza no toca nada. */
let preparada = false

/** La v1 de hoy SIN listas de funciones (como la sembrada). */
const v1SinListas = () => definicionDePrueba()
/** La v1 equivalente a `definicionV2DePrueba` en sus tres planes clásicos: las mismas listas (Gratis vacío, Pro y Premium de hoy). */
function v1ConListas() {
  const d = definicionDePrueba()
  return {
    ...d,
    FREE: { ...d.FREE, features: [] },
    PRO: { ...d.PRO, features: [...REPARTO_V1.PRO] },
    PREMIUM: { ...d.PREMIUM, features: [...REPARTO_V1.PREMIUM] },
  }
}

/** Deja la oferta con estas versiones (números 1, 2…, publicadas un día aparte) y la ÚLTIMA vigente. */
async function oferta(...definiciones: unknown[]) {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
  let vigenteId = ''
  for (const [i, definition] of definiciones.entries()) {
    const ultima = i === definiciones.length - 1
    const v = await prisma.planOfferVersion.create({
      data: {
        number: i + 1,
        status: ultima ? 'PUBLISHED' : 'SUPERSEDED',
        definition: definition as object,
        createdById: editorId,
        publishedById: editorId,
        publishedAt: new Date(BASE + i * DIA),
      },
    })
    versionIds.push(v.id)
    vigenteId = v.id
  }
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: vigenteId, revision: definiciones.length } })
}

describe('la oferta v2 en los lectores de SQL crudo (Postgres)', () => {
  beforeAll(async () => {
    if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
    preparada = true
    editorId = (await prisma.staff.create({ data: { email: `editor-${suffix}@test.mx`, firstName: 'Ana', lastName: 'Editora' } })).id
    staffIds.push(editorId)
  })

  afterAll(async () => {
    if (!preparada) return
    // Primero el puntero (su llave impide borrar la versión a la que apunta).
    await prisma.planOfferPointer.deleteMany({ where: { id: 'vigente', currentVersionId: { in: versionIds } } })
    if (versionIds.length) await prisma.planOfferVersion.deleteMany({ where: { id: { in: versionIds } } })
    if (staffIds.length) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  })

  describe('hayVersionConFunciones', () => {
    it('v1 sin listas: no; v1 con listas: sí; una v2 vigente (con la v1 sin listas detrás): sí, igual que su v1 equivalente', async () => {
      await oferta(v1SinListas())
      expect(await hayVersionConFunciones()).toBe(false)
      await oferta(v1ConListas())
      const conLaV1 = await hayVersionConFunciones()
      expect(conLaV1).toBe(true)
      await oferta(v1SinListas(), definicionV2DePrueba())
      expect(await hayVersionConFunciones()).toBe(conLaV1)
    })

    it('con la transacción que recibe, igual', async () => {
      await oferta(v1SinListas(), definicionV2DePrueba())
      expect(await prisma.$transaction(tx => hayVersionConFunciones(tx))).toBe(true)
    })
  })

  describe('repartosPublicados', () => {
    it('una v2 vigente no es 503: `porPlan` trae sus cuatro planes y su `reparto` es el de la v1 equivalente', async () => {
      await oferta(v1ConListas())
      const conLaV1 = await repartosPublicados({ sinCache: true, estricto: true })
      await oferta(v1SinListas(), definicionV2DePrueba())
      const r = await repartosPublicados({ sinCache: true, estricto: true })
      expect(r.vigente).toBe(2)
      const v2 = r.versiones.find(v => v.numero === 2)!
      expect(Object.keys(v2.porPlan)).toEqual(['FREE', 'BASICO_2', 'PRO', 'PREMIUM'])
      expect(v2.porPlan.BASICO_2).toEqual(['LOYALTY_PROGRAM', 'RESERVATIONS'])
      expect(v2.reparto).toEqual(conLaV1.versiones[0].reparto)
      expect(r.versiones.find(v => v.numero === 1)!.reparto).toEqual(REPARTO_V1)
    })
  })

  describe('«Versiones»', () => {
    it('una v1 histórica y una v2 vigente en la misma respuesta, sin 503; Pro y Premium de la v2 salen como los de su v1 equivalente', async () => {
      await oferta(v1ConListas())
      const conLaV1 = (await versionesConResultados({ page: 1, now: NOW })).versiones[0].oferta
      await oferta(v1SinListas(), definicionV2DePrueba())
      const { versiones, total } = await versionesConResultados({ page: 1, now: NOW })
      expect(total).toBe(2)
      expect(versiones.map(v => [v.number, v.vigente])).toEqual([
        [2, true],
        [1, false],
      ])
      const [dos, uno] = versiones
      // Gratis, Pro y Premium como los de la v1; P4 (planes libres): `planes` trae además el Básico de la v2, en su orden.
      const { planes, ...losDeSiempre } = dos.oferta!
      const { planes: planesDeLaV1, ...losDeSiempreV1 } = conLaV1!
      expect(losDeSiempre).toEqual(losDeSiempreV1)
      expect(losDeSiempre).toEqual({
        FREE: { displayName: 'Gratis' },
        PRO: { displayName: 'Pro', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 99900 },
        PREMIUM: { displayName: 'Premium', onSale: true, requiresCard: true, trialDays: 30, monthlyNetCents: 169900 },
      })
      expect(planes.map(p => [p.id, p.rango])).toEqual([
        ['FREE', 0],
        ['BASICO_2', 1],
        ['PRO', 2],
        ['PREMIUM', 3],
      ])
      expect(planesDeLaV1.map(p => p.id)).toEqual(['FREE', 'PRO', 'PREMIUM'])
      expect(uno.oferta).toEqual(conLaV1)
    })

    it('una v2 vigente dañada sigue siendo el 503 de siempre', async () => {
      const d = definicionV2DePrueba()
      await oferta(v1SinListas(), { ...d, planes: d.planes.filter(p => p.id !== 'PRO') })
      await expect(versionesConResultados({ page: 1, now: NOW })).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
    })
  })
})
