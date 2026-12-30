// tests/integration/commission/metaYCategorias.integration.test.ts
/**
 * Dos reglas de comisión que pagaban de más (hz:15ec4b14:D10 y D21), contra Postgres REAL y por la RUTA real (app + token).
 *
 * - D10: «Filtrar por categorías» prendido y ninguna elegida se guardaba, y al calcular contaba como regla general: comisión de TODO.
 * - D21: la meta que decide la tasa alta era la primera activa de la persona, sin mirar si era diaria o por piezas, y se comparaba
 *   contra los pesos del mes: una meta de 50 piezas se «superaba» con $50.
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  orden,
  planear,
  procesarEfectos,
} from './_mundoComisiones'

jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasCommissionsAccess: jest.fn(async () => true),
}))

let m: MundoComisiones
let server: Server
beforeAll(async () => {
  asegurarBaseDePrueba()
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
})
beforeEach(async () => {
  m = await crearMundoComisiones('meta-y-categorias')
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  if (!mundo) return
  await prisma.commissionCalculation.deleteMany({ where: { venueId: mundo.venueId } })
  await prisma.commissionConfig.deleteMany({ where: { orgId: mundo.orgId, venueId: null } })
  await prisma.organizationSalesGoalConfig.deleteMany({ where: { organizationId: mundo.orgId } })
  await borrarMundoComisiones(mundo)
})

const token = () =>
  jwt.sign({ sub: m.owner, orgId: m.orgId, venueId: m.venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
const ruta = (r: string) => `/api/v1/dashboard/commissions/venues/${m.venueId}${r}`
const conToken = (t: request.Test) => t.set('Authorization', `Bearer ${token()}`)
const post = (r: string, cuerpo: object) => conToken(request(server).post(ruta(r))).send(cuerpo)
const put = (r: string, cuerpo: object) => conToken(request(server).put(ruta(r))).send(cuerpo)

const esquema = (extra: object = {}) => ({
  name: 'Regla',
  recipient: 'PROCESSOR',
  calcType: 'PERCENTAGE',
  defaultRate: 0.1,
  includeTax: true,
  effectiveFrom: '2020-01-01T00:00:00.000Z',
  ...extra,
})

/** Ana cobra una venta (de hoy, si no se dice) por el camino de la terminal; devuelve la tasa con que se le calculó. */
async function tasaDeLaSiguienteVenta(monto: number, createdAt = new Date()): Promise<number> {
  const pago = await cobro(m, await orden(m, { subtotal: monto }), monto, { createdAt })
  await planear(pago)
  await procesarEfectos(m)
  const fila = await prisma.commissionCalculation.findFirstOrThrow({ where: { paymentId: pago }, select: { effectiveRate: true } })
  return Number(fila.effectiveRate)
}

describe('D10 · «sólo unas categorías» sin ninguna elegida no se guarda', () => {
  const FALTA = 'Elige al menos una categoría, o aplica el esquema a todas.'

  it('🔴 crear, en la sede y en la organización: 400 y no queda ningún esquema', async () => {
    for (const r of ['/configs', '/org-configs']) {
      for (const categoryIds of [[], [''], null, undefined]) {
        const res = await post(r, esquema({ filterByCategories: true, categoryIds }))
        expect({ r, categoryIds, status: res.status, message: res.body.message }).toEqual({ r, categoryIds, status: 400, message: FALTA })
      }
    }
    expect(await prisma.commissionConfig.count({ where: { OR: [{ venueId: m.venueId }, { orgId: m.orgId }] } })).toBe(1) // el del mundo
  })

  it('🔴 editar, en la sede y en la organización: ni prender el filtro sin categorías ni quitarle la última', async () => {
    const cat = await categoria(m)
    for (const [r, id] of [
      ['/configs', (await post('/configs', esquema())).body.id],
      ['/org-configs', (await post('/org-configs', esquema())).body.data.id],
    ]) {
      const prender = await put(`${r}/${id}`, { filterByCategories: true })
      expect([r, prender.status, prender.body.message]).toEqual([r, 400, FALTA])
      expect((await put(`${r}/${id}`, { filterByCategories: true, categoryIds: [cat] })).status).toBe(200)
      const quitar = await put(`${r}/${id}`, { categoryIds: [] })
      expect([r, quitar.status, quitar.body.message]).toEqual([r, 400, FALTA])
      expect((await put(`${r}/${id}`, { filterByCategories: false, categoryIds: [] })).status).toBe(200)
    }
  })

  it('🔴 «Duplicar con cambios» tampoco: 400 y el original sigue activo', async () => {
    const res = await post(`/configs/${m.configId}/copy`, { replace: true, filterByCategories: true, categoryIds: [] })
    expect([res.status, res.body.message]).toEqual([400, FALTA])
    expect((await prisma.commissionConfig.findUniqueOrThrow({ where: { id: m.configId } })).active).toBe(true)
  })

  it('🔴 dos ediciones a la vez, cada una con la mitad, no la dejan sin categorías: lo impide la base', async () => {
    const cat = await categoria(m)
    for (let vuelta = 0; vuelta < 5; vuelta++) {
      expect((await put(`/configs/${m.configId}`, { filterByCategories: false, categoryIds: [cat] })).status).toBe(200)
      const vacias = vuelta % 2 ? [] : ['']
      await Promise.all([
        put(`/configs/${m.configId}`, { filterByCategories: true }),
        put(`/configs/${m.configId}`, { categoryIds: vacias }),
      ])
      const quedo = await prisma.commissionConfig.findUniqueOrThrow({ where: { id: m.configId } })
      expect(quedo.filterByCategories && !quedo.categoryIds.some(Boolean)).toBe(false)
    }
    for (const categoryIds of [[], ['']]) {
      await expect(
        prisma.commissionConfig.update({ where: { id: m.configId }, data: { filterByCategories: true, categoryIds } }),
      ).rejects.toThrow('CommissionConfig_filtro_con_categorias')
    }
  })
})

describe('D15 · 0 % es una tasa, no «sin tasa»', () => {
  it('🔴 la excepción de 0 % se guarda y esa persona no cobra comisión', async () => {
    const res = await post(`/configs/${m.configId}/overrides`, { staffId: m.ana, customRate: 0, effectiveFrom: '2020-01-01T00:00:00.000Z' })
    expect([res.status, res.body.message]).toEqual([201, undefined])
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0)
    const vacia = await post(`/configs/${m.configId}/overrides`, { staffId: m.bea, customRate: null })
    expect([vacia.status, vacia.body.message]).toEqual([400, 'Escribe el porcentaje de esta persona o exclúyela de la comisión.'])
  })

  it('🔴 la regla nace con sus excepciones: el primer cobro ya las respeta, y si una está mal no se crea nada', async () => {
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    const antes = await prisma.commissionConfig.count({ where: { venueId: m.venueId } })
    for (const [overrides, message] of [
      [[{ staffId: m.ana }], 'Escribe el porcentaje de esta persona o exclúyela de la comisión.'],
      [[{ staffId: 'de-otro-negocio', customRate: 0 }], 'Una de las personas elegidas no es del equipo de este negocio.'],
      [[{ customRate: 0 }], 'Cada excepción debe decir de qué persona es.'],
      [
        [
          { staffId: m.ana, customRate: 0 },
          { staffId: m.ana, excludeFromCommissions: true },
        ],
        'Hay una persona repetida en las excepciones.',
      ],
    ] as const) {
      const res = await post('/configs', esquema({ overrides }))
      expect([res.status, res.body.message]).toEqual([400, message])
    }
    expect(await prisma.commissionConfig.count({ where: { venueId: m.venueId } })).toBe(antes)

    const res = await post(
      '/configs',
      esquema({
        overrides: [
          { staffId: m.ana, customRate: 0 },
          { staffId: m.bea, customRate: null, excludeFromCommissions: true },
        ],
      }),
    )
    expect([res.status, res.body.message]).toEqual([201, undefined])
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0)
    const guardadas = await prisma.commissionOverride.findMany({
      where: { configId: res.body.id },
      orderBy: { excludeFromCommissions: 'asc' },
    })
    expect(guardadas.map(e => [e.staffId, Number(e.customRate), e.excludeFromCommissions])).toEqual([
      [m.ana, 0, false],
      [m.bea, 0, true],
    ])
  })

  it('🔴 quitarle «Excluir» pide su porcentaje; no se queda en el 0 con que se guardó', async () => {
    const { id } = (await post(`/configs/${m.configId}/overrides`, { staffId: m.ana, excludeFromCommissions: true })).body
    for (const cuerpo of [{ excludeFromCommissions: false }, { excludeFromCommissions: false, customRate: null }]) {
      expect(await put(`/overrides/${id}`, cuerpo)).toMatchObject({
        status: 400,
        body: { message: 'Escribe el porcentaje de esta persona o exclúyela de la comisión.' },
      })
    }
    expect((await put(`/overrides/${id}`, { excludeFromCommissions: false, customRate: 0.05 })).status).toBe(200)
    expect(await prisma.commissionOverride.findUnique({ where: { id } })).toMatchObject({ excludeFromCommissions: false })
  })

  it('🔴 la excepción que nace con la regla conserva su vigencia y sus notas', async () => {
    const [desde, hasta] = ['2026-01-01T06:00:00.000Z', '2026-02-01T05:59:59.999Z']
    const alReves = { staffId: m.ana, customRate: 0.12, effectiveFrom: hasta, effectiveTo: desde }
    expect((await post('/configs', esquema({ overrides: [alReves] }))).status).toBe(400)
    const { body } = await post(
      '/configs',
      esquema({ overrides: [{ staffId: m.ana, customRate: 0.12, effectiveFrom: desde, effectiveTo: hasta, notes: 'Sólo enero' }] }),
    )
    expect(await prisma.commissionOverride.findFirst({ where: { configId: body.id } })).toMatchObject({
      effectiveFrom: new Date(desde),
      effectiveTo: new Date(hasta),
      notes: 'Sólo enero',
    })
  })

  it('🔴 editar una excepción: se borran el fin y las notas, no acepta fechas al revés ni choca con otra que no se cruza', async () => {
    const r = `/configs/${m.configId}/overrides`
    const enero = { effectiveFrom: '2026-01-01T06:00:00.000Z', effectiveTo: '2026-02-01T05:59:59.999Z' }
    const { id } = (await post(r, { staffId: m.ana, customRate: 0.12, notes: 'x', ...enero })).body
    expect((await put(`/overrides/${id}`, { effectiveTo: '2025-12-01T06:00:00.000Z' })).body.message).toBe(
      'En una excepción, «Vigente hasta» no puede ser antes que «Vigente desde».',
    )
    const febrero = await post(r, { staffId: m.ana, customRate: 0.05, effectiveFrom: '2026-02-01T06:00:00.000Z' })
    expect(febrero.status).toBe(201)
    expect((await put(`/overrides/${id}`, enero)).status).toBe(200)
    const cruzada = await put(`/overrides/${id}`, { effectiveTo: null })
    expect([cruzada.status, cruzada.body.message]).toEqual([
      400,
      'Esta persona ya tiene una excepción en esas fechas. Edita la que ya tiene o cambia la vigencia.',
    ])
    await prisma.commissionOverride.delete({ where: { id: febrero.body.id } })
    expect((await put(`/overrides/${id}`, { effectiveTo: null, notes: null })).status).toBe(200)
    expect(await prisma.commissionOverride.findUnique({ where: { id } })).toMatchObject({ effectiveTo: null, notes: null })
  })

  it('🔴 dos altas a la vez para la misma persona dejan una sola excepción', async () => {
    const alta = () => post(`/configs/${m.configId}/overrides`, { staffId: m.ana, customRate: 0.12 })
    expect((await Promise.all([alta(), alta(), alta()])).map(x => x.status).sort()).toEqual([201, 400, 400])
  })

  it('🔴 excluir en bloque: de hoy en adelante, sin otra excepción encima, también si alguien agrega una a la vez', async () => {
    const enDias = (d: number) => new Date(Date.now() + d * 864e5).toISOString()
    for (let vuelta = 0; vuelta < 4; vuelta++) {
      await prisma.commissionOverride.deleteMany({ where: { configId: m.configId } })
      const excluir = () => post(`/configs/${m.configId}/bulk-exclude`, { staffIds: [m.ana] })
      const agregar = () => post(`/configs/${m.configId}/overrides`, { staffId: m.ana, customRate: 0.12, effectiveFrom: enDias(1) })
      if (vuelta < 3) await Promise.all([excluir(), agregar()])
      else await agregar(), await excluir()
      const quedan = await prisma.commissionOverride.findMany({ where: { configId: m.configId, staffId: m.ana, active: true } })
      expect(quedan.map(o => [o.excludeFromCommissions, o.effectiveFrom <= new Date(), o.effectiveTo])).toEqual([[true, true, null]])
    }
  })

  it('🔴 un puesto en 0 % no cobra la tasa general', async () => {
    const { role } = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.ana } })
    expect((await put(`/configs/${m.configId}`, { defaultRate: 0.1, roleRates: { [role]: 0 } })).status).toBe(200)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0)
  })
})

describe('D21 · la tasa alta sólo sale con la meta que mide lo mismo', () => {
  const metaComoEscalon = () =>
    prisma.commissionConfig.update({
      where: { id: m.configId },
      data: { calcType: 'TIERED', useGoalAsTier: true, goalBonusRate: new Prisma.Decimal(0.2) },
    })
  const nivelesHastaLaMeta = (tierPeriod: 'WEEKLY' | 'BIWEEKLY' | 'MONTHLY') =>
    prisma.commissionConfig.update({
      where: { id: m.configId },
      data: {
        calcType: 'TIERED',
        tiers: {
          create: [
            {
              tierLevel: 1,
              tierName: 'Bajo',
              tierType: 'BY_AMOUNT',
              minThreshold: 0,
              maxThreshold: 0,
              maxThresholdType: 'STAFF_GOAL',
              rate: 0.1,
              tierPeriod,
            },
            {
              tierLevel: 2,
              tierName: 'Alto',
              tierType: 'BY_AMOUNT',
              minThreshold: 0,
              minThresholdType: 'STAFF_GOAL',
              maxThreshold: null,
              rate: 0.2,
              tierPeriod,
            },
          ],
        },
      },
    })
  const meta = async (staffId: string | null, goal: number, period: string, goalType?: string) =>
    expect((await post('/goals', { staffId, goal, period, goalType })).status).toBe(201)

  it.each([
    ['diaria', 50, 'DAILY', 'AMOUNT'],
    ['semanal', 50, 'WEEKLY', 'AMOUNT'],
    ['mensual por piezas', 50, 'MONTHLY', 'QUANTITY'],
  ])('🔴 «Meta como escalón»: una meta %s de la persona no sube la tasa', async (_n, goal, period, goalType) => {
    await metaComoEscalon()
    await meta(m.ana, goal, period, goalType)
    await tasaDeLaSiguienteVenta(100) // el mes ya lleva $100, más que la meta de 50
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
  })

  it('🔴 «Meta como escalón»: con una diaria antes que la mensual, manda la mensual', async () => {
    await metaComoEscalon()
    await meta(m.ana, 50, 'DAILY')
    await meta(m.ana, 200, 'MONTHLY')
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1) // van $100 de $200
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.2) // ya van $200
  })

  it('🔴 «Meta como escalón»: la meta por piezas de la sucursal o de la organización tampoco cuenta; la de pesos, sí', async () => {
    await metaComoEscalon()
    const deLaOrg = await prisma.organizationSalesGoalConfig.create({
      data: { organizationId: m.orgId, goal: 50, goalType: 'QUANTITY', period: 'MONTHLY' },
    })
    await tasaDeLaSiguienteVenta(100)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
    await prisma.organizationSalesGoalConfig.update({ where: { id: deLaOrg.id }, data: { goalType: 'AMOUNT' } })
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.2)
    await meta(null, 50, 'MONTHLY', 'QUANTITY') // la sucursal ya tiene la suya, y es por piezas
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
  })

  it('🔴 niveles con «Meta del empleado»: sólo la del mismo periodo que los niveles', async () => {
    await nivelesHastaLaMeta('MONTHLY')
    await meta(m.ana, 50, 'WEEKLY')
    await tasaDeLaSiguienteVenta(100)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
    await meta(m.ana, 200, 'MONTHLY')
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.2) // van $200
  })

  it('niveles semanales con meta semanal: siguen subiendo al llegar', async () => {
    await nivelesHastaLaMeta('WEEKLY')
    await meta(m.ana, 100, 'WEEKLY')
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.2)
  })

  it('🔴 todos los niveles se miden igual: el periodo de uno llega a los demás, y la copia conserva «Meta del empleado»', async () => {
    await nivelesHastaLaMeta('MONTHLY')
    const niveles = (configId: string) =>
      prisma.commissionTier.findMany({
        where: { configId },
        orderBy: { tierLevel: 'asc' },
        select: { tierPeriod: true, tierType: true, minThresholdType: true, maxThresholdType: true },
      })
    const alto = await prisma.commissionTier.findFirstOrThrow({ where: { configId: m.configId, tierLevel: 2 } })
    expect((await put(`/tiers/${alto.id}`, { period: 'WEEKLY' })).status).toBe(200)
    const semanales = [
      { tierPeriod: 'WEEKLY', tierType: 'BY_AMOUNT', minThresholdType: 'FIXED', maxThresholdType: 'STAFF_GOAL' },
      { tierPeriod: 'WEEKLY', tierType: 'BY_AMOUNT', minThresholdType: 'STAFF_GOAL', maxThresholdType: 'FIXED' },
    ]
    expect(await niveles(m.configId)).toEqual(semanales)

    const copia = await post(`/configs/${m.configId}/copy`, { name: 'Copia' })
    expect(copia.status).toBe(201)
    expect(await niveles(copia.body.id ?? copia.body.data.id)).toEqual(semanales)
  })

  it('🔴 ninguna alta deja niveles que se miden distinto; en lote, sin decirlo, toman los de la regla', async () => {
    const DISTINTOS = 'Todos los niveles se miden igual: usa el mismo tipo y el mismo periodo en cada uno.'
    const nivel = (tierLevel: number, extra: object = {}) => ({
      tierLevel,
      name: `N${tierLevel}`,
      minThreshold: (tierLevel - 1) * 100,
      maxThreshold: tierLevel * 100,
      rate: 0.1,
      ...extra,
    })
    for (const distinto of [{ period: 'WEEKLY' }, { tierType: 'BY_QUANTITY' }]) {
      const tiers = [nivel(1), nivel(2, distinto)]
      const alta = await post('/configs', esquema({ calcType: 'TIERED', tiers }))
      const deLaOrg = await post('/org-configs', esquema({ calcType: 'TIERED', tiers }))
      const reemplazo = await post(`/configs/${m.configId}/copy`, { replace: true, calcType: 'TIERED', tiers })
      for (const res of [alta, deLaOrg, reemplazo]) expect([res.status, res.body.message]).toEqual([400, DISTINTOS])
    }
    const { body } = await post('/configs', esquema({ calcType: 'TIERED', tiers: [nivel(1, { period: 'WEEKLY' })] }))
    const mezclado = await post(`/configs/${body.id}/tiers/batch`, { tiers: [nivel(2), nivel(3, { period: 'DAILY' })] })
    expect([mezclado.status, mezclado.body.message]).toEqual([400, DISTINTOS])
    expect((await post(`/configs/${body.id}/tiers/batch`, { tiers: [nivel(2), nivel(3)] })).status).toBe(201)
    expect((await post(`/configs/${body.id}/tiers`, nivel(4))).status).toBe(201)
    const periodos = await prisma.commissionTier.findMany({ where: { configId: body.id }, select: { tierPeriod: true } })
    expect(periodos.map(t => t.tierPeriod)).toEqual(['WEEKLY', 'WEEKLY', 'WEEKLY', 'WEEKLY'])
  })

  it('🔴 agregar un nivel mientras otro cambia el periodo: todos quedan con el nuevo', async () => {
    await nivelesHastaLaMeta('MONTHLY')
    const [bajo, alto] = await prisma.commissionTier.findMany({ where: { configId: m.configId }, orderBy: { tierLevel: 'asc' } })
    await prisma.commissionTier.update({ where: { id: bajo.id }, data: { maxThreshold: 500 } })
    await prisma.commissionTier.update({ where: { id: alto.id }, data: { minThreshold: 500, maxThreshold: 1000 } })
    for (let nivel = 3; nivel < 8; nivel++) {
      const period = nivel % 2 ? 'WEEKLY' : 'MONTHLY'
      const [agrega, cambia] = await Promise.all([
        post(`/configs/${m.configId}/tiers`, {
          tierLevel: nivel,
          name: `N${nivel}`,
          minThreshold: nivel * 1000,
          maxThreshold: nivel * 1000 + 999,
          rate: 0.3,
        }),
        put(`/tiers/${bajo.id}`, { period }),
      ])
      expect([agrega.status, cambia.status]).toEqual([201, 200])
      const distintos = await prisma.commissionTier.count({ where: { configId: m.configId, tierPeriod: { not: period } } })
      expect(distintos).toBe(0)
    }
  })

  it('🔴 con la meta por debajo del importe del nivel de al lado, manda el nivel más alto que ya alcanzó', async () => {
    await nivelesHastaLaMeta('MONTHLY')
    await prisma.commissionTier.updateMany({
      where: { configId: m.configId, tierLevel: 1 },
      data: { maxThreshold: 10_000, maxThresholdType: 'FIXED' },
    })
    await meta(m.ana, 200, 'MONTHLY')
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1)
    await tasaDeLaSiguienteVenta(100)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.2) // van $200: los dos niveles la cubren
  })

  it('🔴 dos niveles vecinos que se ensanchan a la vez no quedan encimados; ni uno nuevo o en lote encima de los que hay', async () => {
    const nivel = (tierLevel: number, minThreshold: number, maxThreshold: number) => ({
      tierLevel,
      name: `N${tierLevel}`,
      minThreshold,
      maxThreshold,
      rate: 0.1,
    })
    const { body } = await post('/configs', esquema({ calcType: 'TIERED', tiers: [nivel(1, 0, 100), nivel(2, 200, 300)] }))
    const [bajo, alto] = await prisma.commissionTier.findMany({ where: { configId: body.id }, orderBy: { tierLevel: 'asc' } })
    const res = await Promise.all([put(`/tiers/${bajo.id}`, { maxThreshold: 175 }), put(`/tiers/${alto.id}`, { minThreshold: 150 })])
    expect(res.map(x => x.status).sort()).toEqual([200, 400])
    expect((await post(`/configs/${body.id}/tiers`, nivel(3, 250, 400))).status).toBe(400)
    expect((await post(`/configs/${body.id}/tiers/batch`, { tiers: [nivel(3, 50, 90)] })).status).toBe(400)
    // Uno apagado no se ve en la lista: su número se puede volver a usar.
    expect((await put(`/tiers/${alto.id}`, { active: false })).status).toBe(200)
    expect((await post(`/configs/${body.id}/tiers`, nivel(2, 200, 300))).status).toBe(201)
  })

  it('🔴 tres niveles con la meta entre los dos primeros: quien no la tiene, o no la alcanza, no salta del primero al último', async () => {
    const tiers = [
      { tierLevel: 1, name: 'Bronce', minThreshold: 0, maxThreshold: 100, maxThresholdType: 'STAFF_GOAL', rate: 0.02 },
      { tierLevel: 2, name: 'Plata', minThreshold: 100, minThresholdType: 'STAFF_GOAL', maxThreshold: 250, rate: 0.03 },
      { tierLevel: 3, name: 'Oro', minThreshold: 250, rate: 0.04 },
    ]
    const { body } = await post('/configs', esquema({ name: 'Tres', calcType: 'TIERED', tiers }))
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    await tasaDeLaSiguienteVenta(260) // ya pasó el mínimo de Oro
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.02)
    const metaDeAna = (await post('/goals', { staffId: m.ana, goal: 300, period: 'MONTHLY' })).body
    const cambiarMeta = async (goal: number) =>
      expect((await conToken(request(server).patch(ruta(`/goals/${metaDeAna.id ?? metaDeAna.data.id}`))).send({ goal })).status).toBe(200)
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.02)
    await cambiarMeta(50)
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.04)
    // Si a Bronce le quedó un tope en pesos y Plata empieza en la meta, sigue en Bronce hasta llegar a ella.
    await prisma.commissionTier.updateMany({ where: { configId: body.id, tierLevel: 1 }, data: { maxThresholdType: 'FIXED' } })
    await cambiarMeta(300)
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.02)
  })

  it('🔴 dos niveles que se unen en la meta se pueden guardar: el importe que quedó detrás no cuenta como encimado', async () => {
    const { body } = await post(
      '/configs',
      esquema({ calcType: 'TIERED', tiers: [{ tierLevel: 1, name: 'Bronce', minThreshold: 0, rate: 0.02 }] }),
    )
    const bronce = await prisma.commissionTier.findFirstOrThrow({ where: { configId: body.id } })
    expect((await put(`/tiers/${bronce.id}`, { maxThresholdType: 'STAFF_GOAL' })).status).toBe(200)
    const plata = await post(`/configs/${body.id}/tiers`, {
      tierLevel: 2,
      name: 'Plata',
      minThreshold: 0,
      minThresholdType: 'STAFF_GOAL',
      rate: 0.03,
    })
    expect([plata.status, plata.body.message]).toEqual([201, undefined])
    expect(
      (await post(`/configs/${body.id}/tiers`, { tierLevel: 3, name: 'Oro', minThreshold: 0, maxThreshold: 10, rate: 0.04 })).status,
    ).toBe(400)
  })

  it('🔴 un lote con un nivel al revés no entra', async () => {
    const { body } = await post(
      '/configs',
      esquema({ calcType: 'TIERED', tiers: [{ tierLevel: 1, name: 'N1', minThreshold: 0, maxThreshold: 100, rate: 0.02 }] }),
    )
    const tiers = [
      { tierLevel: 2, name: 'N2', minThreshold: 100, maxThreshold: 200, rate: 0.03 },
      { tierLevel: 3, name: 'N3', minThreshold: 200, maxThreshold: 150, rate: 0.04 },
      { tierLevel: 4, name: 'N4', minThreshold: 150, rate: 0.05 },
    ]
    expect((await post(`/configs/${body.id}/tiers/batch`, { tiers })).status).toBe(400)
    expect(await prisma.commissionTier.count({ where: { configId: body.id } })).toBe(1)
  })

  it.each(['meta como escalón', 'niveles hasta la meta'])(
    '🔴 %s: una venta de fin de mes que se calcula al mes siguiente cuenta en SU mes',
    async caso => {
      if (caso === 'meta como escalón') await metaComoEscalon()
      else await nivelesHastaLaMeta('MONTHLY')
      await meta(m.ana, 200, 'MONTHLY')
      const hoy = new Date()
      const finDelMesPasado = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), 0, 18)) // mediodía del último día
      expect(await tasaDeLaSiguienteVenta(100, finDelMesPasado)).toBe(0.1)
      await tasaDeLaSiguienteVenta(100, finDelMesPasado)
      expect(await tasaDeLaSiguienteVenta(100, finDelMesPasado)).toBe(0.2) // van $200 de ESE mes
      expect(await tasaDeLaSiguienteVenta(100)).toBe(0.1) // el mes nuevo empieza en cero
    },
  )
})

describe('Dos personas con la misma ventana abierta (Codex r4)', () => {
  const visto = async (tabla: 'overrides' | 'tiers', id: string) =>
    (tabla === 'tiers'
      ? await prisma.commissionTier.findUniqueOrThrow({ where: { id } })
      : await prisma.commissionOverride.findUniqueOrThrow({ where: { id } })
    ).updatedAt.toISOString()

  it('🔴 lo que cambió mientras lo tenías abierto no se guarda encima; agregar otro nivel no cuenta como cambio', async () => {
    const excepcion = (await post(`/configs/${m.configId}/overrides`, { staffId: m.ana, customRate: 0, excludeFromCommissions: true })).body
      .id
    const { body } = await post(
      '/configs',
      esquema({ calcType: 'TIERED', tiers: [{ tierLevel: 1, name: 'Plata', minThreshold: 100, maxThreshold: 200, rate: 0.03 }] }),
    )
    const nivel = (await prisma.commissionTier.findFirstOrThrow({ where: { configId: body.id } })).id
    for (const [tabla, id, unCambio, otroCambio] of [
      ['overrides', excepcion, { excludeFromCommissions: false, customRate: 0.12 }, { customRate: 0.25, notes: 'x' }],
      ['tiers', nivel, { minThresholdType: 'STAFF_GOAL' }, { minThreshold: 150, rate: 0.08 }],
    ] as const) {
      const expectedUpdatedAt = await visto(tabla, id)
      if (tabla === 'tiers') {
        expect((await post(`/configs/${body.id}/tiers`, { tierLevel: 2, name: 'Oro', minThreshold: 200, rate: 0.04 })).status).toBe(201)
      }
      expect((await put(`/${tabla}/${id}`, { ...unCambio, expectedUpdatedAt })).status).toBe(200)
      const tarde = await put(`/${tabla}/${id}`, { ...otroCambio, expectedUpdatedAt })
      expect([tabla, tarde.status, tarde.body.code]).toEqual([tabla, 409, 'CAMBIO_MIENTRAS_EDITABAS'])
      // Si se pierde la respuesta, el panel repite el mismo guardado con su llave: contesta lo que ya guardó, no «cambió».
      const cuerpo = { ...otroCambio, expectedUpdatedAt: await visto(tabla, id) }
      for (let vez = 0; vez < 2; vez++) {
        expect((await put(`/${tabla}/${id}`, cuerpo).set('Idempotency-Key', `repite-${id}`)).status).toBe(200)
      }
    }
  })

  it('🔴 si la regla ya la reemplazó otra, lo que se guarda en la vieja se rechaza; en una sólo apagada, no', async () => {
    const excepcion = (await post(`/configs/${m.configId}/overrides`, { staffId: m.ana, customRate: 0.12 })).body.id
    await put(`/configs/${m.configId}`, { active: false })
    expect((await put(`/overrides/${excepcion}`, { notes: 'apagada' })).status).toBe(200)
    await put(`/configs/${m.configId}`, { active: true })

    expect((await post(`/configs/${m.configId}/copy`, { replace: true, defaultRate: 0.2 })).status).toBe(201)
    const editar = await put(`/overrides/${excepcion}`, { excludeFromCommissions: true })
    const agregar = await post(`/configs/${m.configId}/overrides`, { staffId: m.bea, customRate: 0.3 })
    for (const res of [editar, agregar]) expect([res.status, res.body.code]).toEqual([409, 'ESQUEMA_YA_INACTIVO'])
  })
})
