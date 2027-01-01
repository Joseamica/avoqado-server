// tests/integration/commission/metaYCategorias.integration.test.ts
/**
 * Dos reglas de comisión que pagaban de más (hz:15ec4b14:D10 y D21), contra Postgres REAL y por la RUTA real (app + token).
 *
 * - D10: «Filtrar por categorías» prendido y ninguna elegida se guardaba, y al calcular contaba como regla general: comisión de TODO.
 * - D21: la meta que decide la tasa alta era la primera activa de la persona, sin mirar si era diaria o por piezas, y se comparaba
 *   contra los pesos del mes: una meta de 50 piezas se «superaba» con $50.
 *
 * Y una que pagaba de menos (hz:99f43982:D1): con la regla por niveles de TODA la organización nadie subía de nivel.
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { getApplicableTierRate } from '@/services/dashboard/commission/commission-tier.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  devolver,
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
      else {
        await agregar()
        await excluir()
      }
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

  it('«Meta como escalón»: con sólo una meta semanal se paga igual que sin meta: la tasa de su puesto y, si no tiene, la general', async () => {
    const { role } = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.ana } })
    await metaComoEscalon()
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { roleRates: { [role]: 0.15 } } })
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.15)
    await meta(m.ana, 50_000, 'WEEKLY')
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.15)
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

  it('🔴 niveles «Quincenal»: empiezan de cero el 1 y el 16, a la hora del negocio (hz:6f171c72:D1)', async () => {
    const nivel = { tierType: 'BY_AMOUNT', tierPeriod: 'BIWEEKLY' } as const
    await prisma.commissionConfig.update({
      where: { id: m.configId },
      data: {
        calcType: 'TIERED',
        tiers: {
          create: [
            { ...nivel, tierLevel: 1, tierName: 'Bajo', minThreshold: 0, maxThreshold: 100, rate: 0.1 },
            { ...nivel, tierLevel: 2, tierName: 'Alto', minThreshold: 100, maxThreshold: null, rate: 0.2 },
          ],
        },
      },
    })
    const tasas: Array<[string, number]> = []
    for (const [dia, instante] of [
      ['5-oct', '2026-10-05T18:00:00Z'],
      ['15-oct 11:30 p. m.', '2026-10-16T05:30:00Z'],
      ['16-oct 12:30 a. m.', '2026-10-16T06:30:00Z'],
      ['31-oct 11:30 p. m.', '2026-11-01T05:30:00Z'],
      ['1-nov 12:30 a. m.', '2026-11-01T06:30:00Z'],
    ])
      tasas.push([dia, await tasaDeLaSiguienteVenta(100, new Date(instante))])
    expect(tasas).toEqual([
      ['5-oct', 0.1],
      ['15-oct 11:30 p. m.', 0.2],
      ['16-oct 12:30 a. m.', 0.1],
      ['31-oct 11:30 p. m.', 0.2],
      ['1-nov 12:30 a. m.', 0.1],
    ])
  })

  it('🔴 la copia de una regla conserva «Meta del empleado»', async () => {
    await nivelesHastaLaMeta('MONTHLY')
    const { body } = await post(`/configs/${m.configId}/copy`, { name: 'Copia' })
    const copia = await prisma.commissionTier.findMany({
      where: { configId: body.id ?? body.data.id },
      orderBy: { tierLevel: 'asc' },
      select: { minThresholdType: true, maxThresholdType: true },
    })
    expect(copia).toEqual([
      { minThresholdType: 'FIXED', maxThresholdType: 'STAFF_GOAL' },
      { minThresholdType: 'STAFF_GOAL', maxThresholdType: 'FIXED' },
    ])
  })

  it('🔴 tres niveles con la meta entre los dos primeros: quien no la tiene, o no la alcanza, no salta del primero al último', async () => {
    const tiers = [
      { tierLevel: 1, name: 'Bronce', minThreshold: 0, maxThreshold: 100, maxThresholdType: 'STAFF_GOAL', rate: 0.02 },
      { tierLevel: 2, name: 'Plata', minThreshold: 100, minThresholdType: 'STAFF_GOAL', maxThreshold: 250, rate: 0.03 },
      { tierLevel: 3, name: 'Oro', minThreshold: 250, rate: 0.04 },
    ]
    await post('/configs', esquema({ name: 'Tres', calcType: 'TIERED', tiers }))
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    await tasaDeLaSiguienteVenta(260) // ya pasó el mínimo de Oro
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.02)
    const metaDeAna = (await post('/goals', { staffId: m.ana, goal: 300, period: 'MONTHLY' })).body
    const cambiarMeta = async (goal: number) =>
      expect((await conToken(request(server).patch(ruta(`/goals/${metaDeAna.id ?? metaDeAna.data.id}`))).send({ goal })).status).toBe(200)
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.02)
    await cambiarMeta(50)
    expect(await tasaDeLaSiguienteVenta(1)).toBe(0.04)
  })

  it.each(['meta como escalón', 'niveles hasta la meta'])(
    '🔴 %s: una venta de fin de mes que se calcula al mes siguiente cuenta en SU mes',
    async caso => {
      if (caso === 'meta como escalón') await metaComoEscalon()
      else await nivelesHastaLaMeta('MONTHLY')
      await meta(m.ana, 200, 'MONTHLY')
      const hoy = new Date(Date.now() - 6 * 3_600_000) // el día en México: la última tarde del mes, en UTC ya es el mes siguiente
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

  it('🔴 dos ventanas no dejan un nivel semanal y otro mensual, en ningún orden; lo que no toca la medida sí se guarda', async () => {
    const conBronce = async () => {
      const { body } = await post(
        '/configs',
        esquema({ calcType: 'TIERED', tiers: [{ tierLevel: 1, name: 'Bronce', minThreshold: 0, maxThreshold: 100, rate: 0.02 }] }),
      )
      const bronce = (await prisma.commissionTier.findFirstOrThrow({ where: { configId: body.id } })).id
      return { configId: body.id, bronce, expectedUpdatedAt: await visto('tiers', bronce) }
    }
    const plata = { tierLevel: 2, name: 'Plata', minThreshold: 100, rate: 0.03, tierType: 'BY_AMOUNT', period: 'MONTHLY' }
    const resultado = (res: { status: number; body: { code?: string } }) => [res.status, res.body.code]
    const rechazo = [409, 'CAMBIO_MIENTRAS_EDITABAS']

    const a = await conBronce() // Bronce abierto como único; otra persona agrega Plata
    expect((await post(`/configs/${a.configId}/tiers`, plata)).status).toBe(201)
    expect(resultado(await put(`/tiers/${a.bronce}`, { period: 'WEEKLY', expectedUpdatedAt: a.expectedUpdatedAt }))).toEqual(rechazo)
    expect((await put(`/tiers/${a.bronce}`, { rate: 0.025, expectedUpdatedAt: a.expectedUpdatedAt })).status).toBe(200)

    const b = await conBronce() // «Agregar nivel» abierto; otra persona pasa Bronce a semanal
    expect((await put(`/tiers/${b.bronce}`, { period: 'WEEKLY', expectedUpdatedAt: b.expectedUpdatedAt })).status).toBe(200)
    expect(resultado(await post(`/configs/${b.configId}/tiers`, plata))).toEqual(rechazo)
    expect((await post(`/configs/${b.configId}/tiers`, { ...plata, period: 'WEEKLY' })).status).toBe(201)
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

describe('hz:99f43982:D1 · la regla por niveles de TODA la organización', () => {
  const niveles = [
    { tierLevel: 1, name: 'Bronce', minThreshold: 0, maxThreshold: 100, rate: 0.02 },
    { tierLevel: 2, name: 'Oro', minThreshold: 100, maxThreshold: null, rate: 0.04 },
  ]
  /** El dueño la crea en la organización, y esta sucursal no tiene una propia. Tasa base 1 %, distinta de los dos niveles. */
  const reglaDeLaOrganizacion = async (tiers: object[] = niveles, extra: object = {}): Promise<string> => {
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    const res = await post('/org-configs', esquema({ calcType: 'TIERED', defaultRate: 0.01, tiers, ...extra }))
    expect(res.status).toBe(201)
    return res.body.data.id
  }
  const avance = (configId: string) =>
    conToken(
      request(server)
        .get(ruta(`/staff/${m.ana}/tier-progress`))
        .query({ configId }),
    ).then(r => r.body.data)

  it('🔴 la persona cobra la tasa de su nivel y sube al pasar el mínimo; el panel dice el mismo nivel', async () => {
    const configId = await reglaDeLaOrganizacion()
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.02)
    expect(await avance(configId)).toMatchObject({ currentTier: 2, currentValue: 100 })
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.04)
  })

  it('🔴 el avance cuenta también la venta que se acaba de cobrar y todavía no se procesa, como el cobro', async () => {
    const configId = await reglaDeLaOrganizacion()
    await planear(await cobro(m, await orden(m, { subtotal: 100 }), 100, { createdAt: new Date() }))
    expect(await avance(configId)).toMatchObject({ currentTier: 2, currentValue: 100 })
  })

  it('🔴 un bono o un descuento a mano no es una venta: no sube de nivel', async () => {
    const configId = await reglaDeLaOrganizacion()
    expect(await tasaDeLaSiguienteVenta(80)).toBe(0.02)
    for (const amount of [30, -30]) {
      expect((await post('/calculations/manual', { staffId: m.ana, amount, reason: 'Ajuste' })).status).toBe(201)
    }
    expect(await avance(configId)).toMatchObject({ currentTier: 1, currentValue: 80 })
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.02)
  })

  it('🔴 en los niveles por número de ventas, una devolución no cuenta como otra venta', async () => {
    const porCantidad = niveles.map(n => ({
      ...n,
      tierType: 'BY_QUANTITY',
      minThreshold: n.minThreshold && 2,
      maxThreshold: n.maxThreshold && 2,
    }))
    const configId = await reglaDeLaOrganizacion(porCantidad)
    const pago = await cobro(m, await orden(m, { subtotal: 100 }), 100, { createdAt: new Date() })
    await planear(pago)
    await procesarEfectos(m)
    await devolver(m, pago, 40, 0, new Date())
    await procesarEfectos(m)
    expect(await prisma.commissionCalculation.count({ where: { venueId: m.venueId } })).toBe(2) // la venta y su devolución
    expect(await avance(configId)).toMatchObject({ currentTier: 1, currentValue: 1 })
  })

  it('🔴 una regla no queda con niveles que se miden distinto, ni en la sucursal ni en la organización', async () => {
    const MEDIDA = 'Todos los niveles se miden igual: mismo tipo y mismo periodo.'
    for (const r of ['/configs', '/org-configs']) {
      for (const distinto of [{ period: 'DAILY' }, { tierType: 'BY_QUANTITY' }]) {
        const res = await post(r, esquema({ calcType: 'TIERED', tiers: [niveles[0], { ...niveles[1], ...distinto }] }))
        expect([r, res.status, res.body.message]).toEqual([r, 400, MEDIDA])
      }
    }
    expect(await prisma.commissionConfig.count({ where: { orgId: m.orgId, venueId: null } })).toBe(0)
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { calcType: 'TIERED' } })
    const lote = await post(`/configs/${m.configId}/tiers/batch`, { tiers: [niveles[0], { ...niveles[1], period: 'DAILY' }] })
    expect([lote.status, lote.body.message]).toEqual([400, MEDIDA])
  })

  it('🔴 una devolución tan chica que su base queda en $0 tampoco cuenta como otra venta (Codex r2)', async () => {
    const [clases, tienda] = [await categoria(m), await categoria(m)]
    const porCantidad = niveles.map(n => ({
      ...n,
      tierType: 'BY_QUANTITY',
      minThreshold: n.minThreshold && 2,
      maxThreshold: n.maxThreshold && 2,
    }))
    const configId = await reglaDeLaOrganizacion(porCantidad, { filterByCategories: true, categoryIds: [clases], minAmount: 5 })
    const venta = await orden(m, {
      subtotal: 1000,
      renglones: [
        { categoryId: clases, precio: 1 },
        { categoryId: tienda, precio: 999 },
      ],
    })
    const pago = await cobro(m, venta, 1000, { createdAt: new Date() })
    await planear(pago)
    await procesarEfectos(m)
    const devolucion = await devolver(m, pago, 2, 0, new Date())
    expect(await avance(configId)).toMatchObject({ currentTier: 1, currentValue: 1 }) // todavía en cola
    await procesarEfectos(m)
    const reverso = await prisma.commissionCalculation.findFirstOrThrow({ where: { paymentId: devolucion } })
    expect([Number(reverso.baseAmount), Number(reverso.netCommission)]).toEqual([0, -0.01])
    expect(await avance(configId)).toMatchObject({ currentTier: 1, currentValue: 1 })
  })

  it('🔴 la venta de una regla de tipo «manual» cuenta igual en cola que ya procesada (Codex r2)', async () => {
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    const regla = esquema({ calcType: 'MANUAL', defaultRate: 0.02, useGoalAsTier: true, goalBonusRate: 0.06 })
    expect((await post('/org-configs', regla)).status).toBe(201)
    expect((await post('/goals', { staffId: m.ana, goal: 100, period: 'MONTHLY' })).status).toBe(201)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.02)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.06)
  })

  it('🔴 con «Meta como escalón» prendida paga la meta: el avance no enseña los niveles (Codex r2)', async () => {
    const configId = await reglaDeLaOrganizacion(niveles, { useGoalAsTier: true, goalBonusRate: 0.06 })
    expect((await post('/goals', { staffId: m.ana, goal: 100, period: 'MONTHLY' })).status).toBe(201)
    expect(await tasaDeLaSiguienteVenta(110)).toBe(0.01)
    expect(await avance(configId)).toBeNull()
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.06)
  })

  it('🔴 una regla que dejó de ser por niveles no enseña avance: ya se paga con su porcentaje (Codex r3)', async () => {
    const configId = await reglaDeLaOrganizacion()
    expect(await avance(configId)).toMatchObject({ currentTier: 1 })
    expect((await put(`/org-configs/${configId}`, { calcType: 'PERCENTAGE' })).status).toBe(200)
    expect(await tasaDeLaSiguienteVenta(100)).toBe(0.01)
    expect(await avance(configId)).toBeNull()
  })

  it('🔴 quien ya empezó a cobrar con los niveles termina con ellos, aunque la regla cambie a la mitad (Codex r4)', async () => {
    const configId = await reglaDeLaOrganizacion()
    expect((await put(`/org-configs/${configId}`, { calcType: 'PERCENTAGE', defaultRate: 0.05 })).status).toBe(200)
    // El cobro leyó la regla por niveles antes del cambio y ahora pide su nivel: 2 %, nunca la tasa base de antes.
    expect(await getApplicableTierRate(configId, m.ana, m.venueId)).toMatchObject({ tierLevel: 1, rate: 0.02 })
  })

  it.each([
    ['la organización', '/org-configs'],
    ['la sucursal', '/configs'],
  ])('🔴 en %s, dos personas la regresan a niveles a la vez: quedan los de una, no los de las dos (Codex r4)', async (_n, r) => {
    const alta = await post(r, esquema({ calcType: 'PERCENTAGE' }))
    expect(alta.status).toBe(201)
    const id = (alta.body.data ?? alta.body).id
    const deA = [{ ...niveles[0], tierLevel: 1, period: 'DAILY' }]
    const deB = [{ ...niveles[1], tierLevel: 2, period: 'MONTHLY' }]
    let respuestas: Array<Promise<{ status: number }>> = []
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT 1 FROM "CommissionConfig" WHERE id = ${id} FOR UPDATE`
        respuestas = [deA, deB].map(tiers => put(`${r}/${id}`, { calcType: 'TIERED', tiers }).then(x => x))
        await new Promise(listo => setTimeout(listo, 700)) // las dos ya esperan la regla
      },
      { timeout: 10_000 },
    )
    expect((await Promise.all(respuestas)).map(x => x.status)).toEqual([200, 200])
    expect(await prisma.commissionTier.count({ where: { configId: id } })).toBe(1)
  })

  it.each([
    ['la organización', '/org-configs'],
    ['la sucursal', '/configs'],
  ])('🔴 en %s, regresar a niveles deja sólo los que se mandan: ni se mezclan con los de antes ni chocan (Codex r2)', async (_n, r) => {
    const alta = await post(r, esquema({ calcType: 'TIERED', tiers: niveles }))
    expect(alta.status).toBe(201)
    const id = (alta.body.data ?? alta.body).id
    for (const nuevos of [[{ ...niveles[1], tierLevel: 3, period: 'DAILY' }], [{ ...niveles[0], maxThreshold: null, period: 'WEEKLY' }]]) {
      expect((await put(`${r}/${id}`, { calcType: 'PERCENTAGE' })).status).toBe(200)
      const guardada = await put(`${r}/${id}`, { calcType: 'TIERED', tiers: nuevos })
      expect(guardada.status).toBe(200)
      // Lo que contesta es lo que quedó, no lo que se acaba de borrar (Codex r3).
      const contesta = (guardada.body.data ?? guardada.body).tiers
      if (r === '/org-configs') expect(contesta).toMatchObject(nuevos.map(n => ({ tierLevel: n.tierLevel, tierPeriod: n.period })))
      const quedan = await prisma.commissionTier.findMany({ where: { configId: id }, select: { tierLevel: true, tierPeriod: true } })
      expect(quedan).toEqual(nuevos.map(n => ({ tierLevel: n.tierLevel, tierPeriod: n.period })))
    }
  })

  it('🔴 agregar niveles a una regla semanal: sin decir el periodo sería mensual, y no se guarda (Codex r2)', async () => {
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { calcType: 'TIERED' } })
    const semanal = { ...niveles[0], period: 'WEEKLY' }
    expect((await post(`/configs/${m.configId}/tiers`, semanal)).status).toBe(201)
    expect((await post(`/configs/${m.configId}/tiers`, niveles[1])).status).toBe(409)
    expect((await post(`/configs/${m.configId}/tiers/batch`, { tiers: [niveles[1]] })).status).toBe(409)
    expect((await post(`/configs/${m.configId}/tiers/batch`, { tiers: [{ ...niveles[1], period: 'WEEKLY' }] })).status).toBe(201)
  })

  it('cada sucursal cuenta lo suyo: lo que vendió en otra de la misma organización no la sube aquí', async () => {
    await reglaDeLaOrganizacion()
    const aqui = m
    const otra = await prisma.venue.create({
      data: { organizationId: m.orgId, name: 'Otra', slug: `${m.key}-otra`, timezone: 'America/Mexico_City' },
    })
    await prisma.staffVenue.create({ data: { staffId: m.ana, venueId: otra.id, role: 'WAITER', active: true } })
    try {
      m = { ...aqui, venueId: otra.id }
      expect(await tasaDeLaSiguienteVenta(500)).toBe(0.02)
      expect(await tasaDeLaSiguienteVenta(100)).toBe(0.04)
      m = aqui
      expect(await tasaDeLaSiguienteVenta(100)).toBe(0.02)
    } finally {
      m = aqui
      const v = { venueId: otra.id }
      await prisma.paymentEffect.deleteMany({ where: v })
      await prisma.commissionCalculation.deleteMany({ where: v })
      await prisma.payment.deleteMany({ where: v })
      await prisma.order.deleteMany({ where: v })
      await prisma.venue.delete({ where: { id: otra.id } })
    }
  })

  it('🔴 la regla de OTRA organización no se consulta desde esta sucursal', async () => {
    const ajeno = await crearMundoComisiones('niveles-ajeno')
    try {
      const deOtra = await prisma.commissionConfig.create({
        data: {
          orgId: ajeno.orgId,
          venueId: null,
          name: 'Ajena',
          createdById: ajeno.owner,
          calcType: 'TIERED',
          defaultRate: 0.01,
          tiers: {
            create: [{ tierLevel: 1, tierName: 'Secreto', tierType: 'BY_AMOUNT', minThreshold: 0, rate: 0.5, tierPeriod: 'MONTHLY' }],
          },
        },
      })
      expect(await avance(deOtra.id)).toBeNull()
      expect(await avance(ajeno.configId)).toBeNull()
      await prisma.commissionConfig.delete({ where: { id: deOtra.id } })
    } finally {
      await borrarMundoComisiones(ajeno)
    }
  })
})
