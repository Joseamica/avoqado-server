// tests/integration/commission/esquemaDeOrganizacion.integration.test.ts
/**
 * Fase 3 de Pago al personal, FT-GRAVES T1 (seguridad), contra Postgres REAL y por la RUTA real (app + token).
 *
 * `createOrgCommissionConfig` y `updateOrgCommissionConfig` (`commission-resolution.service.ts`) guardaban el cuerpo TAL CUAL
 * (`{ ...data }`): asignación masiva. Quien tiene `commissions:org-manage` podía cambiar `orgId`, `venueId`, `deletedAt` o el
 * `id`, y con escrituras anidadas de Prisma crear filas en OTRO negocio (una excepción por persona en una sede ajena). Además, el
 * de la organización no tenía el candado de la sede: con comisiones calculadas se podía cambiar la tasa.
 *
 * Lo correcto: la MISMA lista blanca de campos que acepta la sede, y el mismo candado («con comisiones calculadas no cambia la
 * tasa, el tipo, a quién ni cuándo»).
 *
 * Correr: TZ=UTC TEST_DATABASE_URL="<base de prueba>" npx jest --selectProjects=integration \
 *   --runTestsByPath tests/integration/commission/esquemaDeOrganizacion.integration.test.ts --ci --runInBand
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { registerCommissionTools } from '@/mcp/tools/commissions'
import { findActiveCommissionConfigs } from '@/services/dashboard/commission/commission-utils'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones, ventaConComision } from './_mundoComisiones'

jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasCommissionsAccess: jest.fn(async () => true),
  venuesWithCommissionsAccess: jest.fn(async (ids: string[]) => new Set(ids)),
}))

let m: MundoComisiones
let ajeno: MundoComisiones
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
  m = await crearMundoComisiones('esquema-org')
  ajeno = await crearMundoComisiones('esquema-org-ajeno')
})
afterEach(async () => {
  for (const mundo of [m, ajeno]) {
    if (!mundo) continue
    await prisma.commissionCalculation.deleteMany({ where: { venueId: mundo.venueId } })
    await prisma.commissionOverride.deleteMany({ where: { venueId: mundo.venueId } })
  }
  // Los esquemas de la organización (y cualquiera que una inyección hubiera movido) se borran por las dos organizaciones.
  await prisma.commissionConfig.deleteMany({ where: { orgId: { in: [m.orgId, ajeno.orgId] }, venueId: null } })
  await prisma.commissionConfig.deleteMany({ where: { id: 'cfg-inyectado-por-el-cuerpo' } })
  for (const mundo of [m, ajeno]) await borrarMundoComisiones(mundo)
})

const token = () =>
  jwt.sign({ sub: m.owner, orgId: m.orgId, venueId: m.venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
const ruta = (r: string) => `/api/v1/dashboard/commissions/venues/${m.venueId}${r}`
const post = (r: string, cuerpo: object) => request(server).post(ruta(r)).set('Authorization', `Bearer ${token()}`).send(cuerpo)
const put = (r: string, cuerpo: object) => request(server).put(ruta(r)).set('Authorization', `Bearer ${token()}`).send(cuerpo)

/** Un esquema de la organización de `m` (10 %, a quien cobró), creado directo en la base. */
const esquemaDeOrg = (extra: Partial<Prisma.CommissionConfigUncheckedCreateInput> = {}) =>
  prisma.commissionConfig.create({
    data: {
      orgId: m.orgId,
      venueId: null,
      name: 'De la organización',
      createdById: m.owner,
      recipient: 'PROCESSOR',
      defaultRate: new Prisma.Decimal(0.1),
      includeTax: true,
      categoryIds: [],
      effectiveFrom: new Date('2020-01-01T00:00:00Z'),
      ...extra,
    },
  })

/** `list_commission_schemes` como la llama la IA del dueño de `m`. */
const reglasDeLaIA = () => {
  const herramientas = new Map<string, (args: object) => Promise<{ content: { text: string }[] }>>()
  const servidor = { tool: (...a: unknown[]) => herramientas.set(a[0] as string, a[a.length - 1] as never) }
  const acceso = { corePermissions: ['*:*'], enabledFeatures: [], whiteLabelEnabled: false, role: 'OWNER' }
  registerCommissionTools(
    servidor as never,
    { staffId: m.owner, activeOrgId: m.orgId, allowedVenueIds: [m.venueId], perVenueAccess: new Map([[m.venueId, acceso]]) } as never,
  )
  return async () => JSON.parse((await herramientas.get('list_commission_schemes')!({})).content[0].text).schemes
}

describe('T1 · el cuerpo no puede mover ni inyectar nada en un esquema de la organización', () => {
  it('🔴 PUT hostil (otra organización, otra sede, borrado, autor): sólo cambia el nombre y el esquema sigue en su organización', async () => {
    const cfg = await esquemaDeOrg()
    const r = await put(`/org-configs/${cfg.id}`, {
      name: 'Nombre nuevo',
      orgId: ajeno.orgId,
      venueId: ajeno.venueId,
      deletedAt: '2020-01-01T00:00:00.000Z',
      deletedBy: ajeno.owner,
      createdById: ajeno.owner,
    })
    expect(r.status).toBe(200)
    const despues = await prisma.commissionConfig.findUniqueOrThrow({ where: { id: cfg.id } })
    expect(despues).toMatchObject({
      name: 'Nombre nuevo',
      orgId: m.orgId,
      venueId: null,
      deletedAt: null,
      deletedBy: null,
      createdById: m.owner,
    })
    // Y quedó auditado con quién lo hizo.
    const audit = await prisma.activityLog.findFirst({ where: { entityId: cfg.id, action: 'ORG_COMMISSION_CONFIG_UPDATED' } })
    expect(audit).toMatchObject({ staffId: m.owner, venueId: m.venueId })
  })

  it('🔴 PUT hostil con una escritura ANIDADA: no crea una excepción en la sede de otro negocio', async () => {
    const cfg = await esquemaDeOrg()
    await put(`/org-configs/${cfg.id}`, {
      name: 'Con anidado',
      overrides: { create: [{ venueId: ajeno.venueId, staffId: ajeno.ana, customRate: 0.5, createdById: ajeno.owner }] },
    })
    expect(await prisma.commissionOverride.count({ where: { venueId: ajeno.venueId } })).toBe(0)
  })

  it('🔴 POST hostil: no elige el id, no nace borrado y no inyecta filas en otro negocio', async () => {
    const r = await post('/org-configs', {
      name: 'Nuevo de la organización',
      defaultRate: 0.05,
      id: 'cfg-inyectado-por-el-cuerpo',
      deletedAt: '2020-01-01T00:00:00.000Z',
      overrides: { create: [{ venueId: ajeno.venueId, staffId: ajeno.ana, customRate: 0.5, createdById: ajeno.owner }] },
    })
    expect(r.status).toBe(201)
    const creado = await prisma.commissionConfig.findUniqueOrThrow({ where: { id: r.body.data.id } })
    expect(creado.id).not.toBe('cfg-inyectado-por-el-cuerpo')
    expect(creado).toMatchObject({ orgId: m.orgId, venueId: null, deletedAt: null, createdById: m.owner })
    expect(await prisma.commissionOverride.count({ where: { venueId: ajeno.venueId } })).toBe(0)
  })

  it('🔴 con comisiones calculadas, cambiar la tasa de un esquema de la organización da el 400 de la sede; lo igual pasa', async () => {
    // La sede no tiene esquema propio activo: aplica el de la organización.
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    const cfg = await esquemaDeOrg()
    const { comision } = await ventaConComision(m)
    expect(comision.configId).toBe(cfg.id)

    const igual = await put(`/org-configs/${cfg.id}`, { name: 'Renombrado', defaultRate: 0.1, recipient: 'PROCESSOR' })
    expect(igual.status).toBe(200)
    const r = await put(`/org-configs/${cfg.id}`, { defaultRate: 0.2 })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ code: 'ESQUEMA_CON_COMISIONES', details: { campo: 'defaultRate', comisiones: 1 } })
    expect((await prisma.commissionConfig.findUniqueOrThrow({ where: { id: cfg.id } })).defaultRate.toFixed(4)).toBe('0.1000')
  })

  // ── Regresión: los cambios legítimos siguen funcionando ──
  it('sin comisiones calculadas se cambian tasa, «con IVA» y desactivar', async () => {
    const cfg = await esquemaDeOrg()
    const r = await put(`/org-configs/${cfg.id}`, { defaultRate: 0.07, includeTax: false, active: false, roleRates: null })
    expect(r.status).toBe(200)
    const e = await prisma.commissionConfig.findUniqueOrThrow({ where: { id: cfg.id } })
    expect([e.defaultRate.toFixed(4), e.includeTax, e.active]).toEqual(['0.0700', false, false])
  })

  it('🔴 una vigencia que termina antes de empezar no se guarda, ni al crear ni al editar: dejaría de pagar en todas las sucursales', async () => {
    const cfg = await esquemaDeOrg()
    const alReves = { effectiveFrom: '2027-01-10T00:00:00.000Z', effectiveTo: '2026-01-10T00:00:00.000Z' }
    for (const r of [
      await put(`/org-configs/${cfg.id}`, alReves),
      await put(`/org-configs/${cfg.id}`, { effectiveTo: '2019-01-01T00:00:00.000Z' }), // contra el inicio que ya tenía (2020)
      await post('/org-configs', { name: 'Al revés', defaultRate: 0.05, ...alReves }),
    ]) {
      expect(r.status).toBe(400)
      expect(r.body.message).toBe('La fecha de fin debe ser posterior a la de inicio.')
    }
    expect(await prisma.commissionConfig.findUniqueOrThrow({ where: { id: cfg.id } })).toMatchObject({ effectiveTo: null })
    expect(await prisma.commissionConfig.count({ where: { orgId: m.orgId, name: 'Al revés' } })).toBe(0)
  })

  it('🔴 al crear sin fecha de inicio empieza hoy: una de fin ya pasada tampoco se guarda, ni en la sucursal ni en el negocio', async () => {
    for (const ruta of ['/configs', '/org-configs']) {
      const r = await post(ruta, { name: 'Nace vencida', defaultRate: 0.05, effectiveTo: '2026-01-10T00:00:00.000Z' })
      expect({ ruta, status: r.status, message: r.body.message }).toEqual({
        ruta,
        status: 400,
        message: 'La fecha de fin debe ser posterior a la de inicio.',
      })
    }
  })

  it('una que ya quedó al revés se puede desactivar o corregir, y no se reactiva así', async () => {
    const cfg = await esquemaDeOrg({ effectiveTo: new Date('2019-01-01T00:00:00Z') })
    expect((await put(`/org-configs/${cfg.id}`, { active: false })).status).toBe(200)
    expect((await put(`/org-configs/${cfg.id}`, { active: true })).status).toBe(400)
    expect((await put(`/org-configs/${cfg.id}`, { active: true, effectiveTo: null })).status).toBe(200)
  })

  it('un esquema de OTRA organización no se edita desde esta sede (404)', async () => {
    const otro = await prisma.commissionConfig.create({
      data: { orgId: ajeno.orgId, venueId: null, name: 'Ajeno', createdById: ajeno.owner, defaultRate: 0.1, categoryIds: [] },
    })
    const r = await put(`/org-configs/${otro.id}`, { name: 'Robado' })
    expect(r.status).toBe(404)
    expect((await prisma.commissionConfig.findUniqueOrThrow({ where: { id: otro.id } })).name).toBe('Ajeno')
  })
})

describe('hz:db4e970e:D2 · la comisión heredada del negocio se VE desde su sucursal, y desde ahí no se cambia', () => {
  const get = (r: string) => request(server).get(ruta(r)).set('Authorization', `Bearer ${token()}`)
  const porNiveles = () =>
    esquemaDeOrg({
      calcType: 'TIERED',
      tiers: { create: [{ tierLevel: 1, tierName: 'Bronce', tierType: 'BY_AMOUNT', tierPeriod: 'MONTHLY', minThreshold: 0, rate: 0.01 }] },
    })

  it('🔴 la ficha, sus niveles y sus excepciones abren: antes eran tres 404 («No encontrado»)', async () => {
    const cfg = await porNiveles()
    const [ficha, niveles, excepciones] = await Promise.all(['', '/tiers', '/overrides'].map(r => get(`/configs/${cfg.id}${r}`)))
    expect([ficha.status, niveles.status, excepciones.status]).toEqual([200, 200, 200])
    expect(ficha.body).toMatchObject({ id: cfg.id, venueId: null, name: 'De la organización' })
    expect(niveles.body.data.map((n: { tierName: string }) => n.tierName)).toEqual(['Bronce'])
    expect(excepciones.body.data).toEqual([])
  })

  it('🔴 la de OTRO negocio, o la borrada, sigue siendo 404 en las tres lecturas', async () => {
    const deOtro = await esquemaDeOrg({ orgId: ajeno.orgId, createdById: ajeno.owner })
    const borrada = await esquemaDeOrg({ deletedAt: new Date() })
    for (const cfg of [deOtro, borrada])
      for (const r of ['', '/tiers', '/overrides']) expect((await get(`/configs/${cfg.id}${r}`)).status).toBe(404)
  })

  it('🔴 ver no da permiso de cambiar: editar, borrar, ponerle niveles o excepciones por la ruta de la sucursal sigue en 404', async () => {
    const cfg = await porNiveles()
    const borrar = await request(server)
      .delete(ruta(`/configs/${cfg.id}`))
      .set('Authorization', `Bearer ${token()}`)
    const nivel = { tierLevel: 2, tierName: 'Oro', tierType: 'BY_AMOUNT', tierPeriod: 'MONTHLY', minThreshold: 100, rate: 0.5 }
    const intentos = [
      await put(`/configs/${cfg.id}`, { name: 'Desde la sucursal' }),
      borrar,
      await post(`/configs/${cfg.id}/tiers`, nivel),
      await post(`/configs/${cfg.id}/overrides`, { staffId: m.ana, customRate: 0.5 }),
    ]
    expect(intentos.map(r => r.status)).toEqual([404, 404, 404, 404])
    const despues = await prisma.commissionConfig.findUniqueOrThrow({ where: { id: cfg.id }, include: { tiers: true, overrides: true } })
    expect(despues).toMatchObject({ name: 'De la organización', active: true, deletedAt: null, overrides: [] })
    expect(despues.tiers).toHaveLength(1)
  })

  it('🔴 la IA también la ve, y sólo cuando la sucursal la hereda (con comisión propia, la del negocio no aplica)', async () => {
    const cfg = await esquemaDeOrg()
    await esquemaDeOrg({ orgId: ajeno.orgId, createdById: ajeno.owner, name: 'De otro negocio' })
    const reglas = reglasDeLaIA()
    expect((await reglas()).map((r: { name: string }) => r.name)).toEqual(['Comisión 10 %'])

    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { active: false } })
    expect(await reglas()).toEqual([expect.objectContaining({ id: cfg.id, venueId: null, inheritedByVenueIds: [m.venueId] })])
  })
})

describe('una comisión propia fuera de sus fechas no tapa la del negocio, que es la que paga (hz:523de63d:D2)', () => {
  const DIA = 86_400_000
  const vencida = () => ({ effectiveFrom: new Date(Date.now() - 60 * DIA), effectiveTo: new Date(Date.now() - DIA) })
  const programada = () => ({ effectiveFrom: new Date(Date.now() + 5 * DIA), effectiveTo: null })
  const lista = async () => {
    const r = await request(server).get(ruta('/effective-configs')).set('Authorization', `Bearer ${token()}`)
    return r.body.data.map((e: { config: { id: string }; source: string }) => [e.config.id, e.source])
  }

  it.each([
    ['vencida', vencida, 'EXPIRED'],
    ['programada', programada, 'SCHEDULED'],
  ] as const)('🔴 propia %s: el panel y la IA enseñan las dos, y la del negocio es la que paga', async (_n, fechas, status) => {
    const delNegocio = await esquemaDeOrg()
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: fechas() })

    // El motor es el juez: con la propia fuera de sus fechas paga la del negocio.
    expect((await findActiveCommissionConfigs(m.venueId)).map(c => c.id)).toEqual([delNegocio.id])
    expect(await lista()).toEqual([
      [m.configId, 'venue'],
      [delNegocio.id, 'organization'],
    ])
    const deLaIA = await reglasDeLaIA()()
    expect(deLaIA).toHaveLength(2)
    expect(deLaIA).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: m.configId, status }),
        expect.objectContaining({ id: delNegocio.id, status: 'ACTIVE', inheritedByVenueIds: [m.venueId] }),
      ]),
    )
  })

  it('con una propia vigente, la del negocio no sale aunque haya otra propia vencida', async () => {
    await esquemaDeOrg()
    const otra = await prisma.commissionConfig.create({
      data: { venueId: m.venueId, name: 'Vieja', createdById: m.owner, defaultRate: 0.05, categoryIds: [], ...vencida() },
    })
    expect((await lista()).sort()).toEqual(
      [
        [m.configId, 'venue'],
        [otra.id, 'venue'],
      ].sort(),
    )
    expect((await reglasDeLaIA()()).map((r: { id: string }) => r.id).sort()).toEqual([m.configId, otra.id].sort())
  })
})
