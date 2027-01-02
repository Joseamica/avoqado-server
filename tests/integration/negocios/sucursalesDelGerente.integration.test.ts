/**
 * El gerente ve juntas las sucursales donde ya ve reportes (REAL PostgreSQL, y la ruta y la sesión por HTTP). Es una frontera de permisos:
 * un error aquí le enseña a una persona las ventas de una sucursal que no le toca, así que cada caso compara la lista COMPLETA.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern sucursalesDelGerente --ci
 */
import type { Server } from 'http'
import type { OrgRole, Prisma, StaffRole } from '@prisma/client'
import { DateTime } from 'luxon'
import request from 'supertest'

import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { PERMISO_ENTRAR_AL_PANEL } from '@/lib/permisosSinPrender'
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { sucursalesDelDueno } from '@/services/negocios/sucursalesDelDueno'
import { sucursalesDelGerente, sucursalesDelPanel } from '@/services/negocios/sucursalesDelGerente'
import { destinatariosDelResumen } from '@/services/notifications/resumenDiario'
import prisma from '@/utils/prismaClient'
import { listaExacta } from '@tests/__helpers__/listaExacta'

jest.setTimeout(300_000)

const suffix = `zona-${Date.now()}`
const orgs: string[] = []
const interruptor = process.env.PANEL_SE_PUEDE_QUITAR
let seq = 0
let server: Server
let planPro: string
let marcaBlanca: string
let quienGuarda: string

const unico = (n: string) => `${n}-${++seq}-${suffix}`

async function negocio(): Promise<string> {
  const nombre = unico('org')
  const { id } = await prisma.organization.create({
    data: { name: nombre, email: `${nombre}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgs.push(id)
  return id
}

type DatosDeSucursal = Omit<Partial<Prisma.VenueUncheckedCreateInput>, 'organizationId'> & { vendio?: boolean; pro?: boolean }
/** En Pro y con una venta de hoy, salvo que diga otra cosa. */
async function sucursal(organizationId: string, { vendio = true, pro = true, ...datos }: DatosDeSucursal = {}): Promise<string> {
  const nombre = unico('v')
  const { id } = await prisma.venue.create({
    data: {
      name: nombre,
      slug: nombre,
      status: 'ACTIVE',
      ...datos,
      organizationId,
      ...(pro && { features: { create: { featureId: planPro, active: true, monthlyPrice: 999 } } }),
    },
    select: { id: true },
  })
  if (vendio) {
    const { id: orderId } = await prisma.order.create({
      data: { venueId: id, orderNumber: unico('o'), subtotal: 100, taxAmount: 0, total: 100, status: 'COMPLETED', paymentStatus: 'PAID' },
      select: { id: true },
    })
    await prisma.payment.create({
      data: { venueId: id, orderId, amount: 100, method: 'CASH', status: 'COMPLETED', feePercentage: 0, feeAmount: 0, netAmount: 100 },
    })
  }
  return id
}

interface Persona {
  organizaciones?: [string, OrgRole, { isActive?: boolean; leftAt?: Date }?][]
  fichas?: [string, StaffRole, { active?: boolean; permissionSetId?: string }?][]
  active?: boolean
}
async function persona({ organizaciones = [], fichas = [], active = true }: Persona): Promise<string> {
  const { id } = await prisma.staff.create({
    data: {
      email: `${unico('p')}@example.test`,
      firstName: 'Persona',
      lastName: 'Prueba',
      active,
      organizations: { create: organizaciones.map(([organizationId, role, extra]) => ({ organizationId, role, ...extra })) },
      venues: { create: fichas.map(([venueId, role, extra]) => ({ venueId, role, ...extra })) },
    },
    select: { id: true },
  })
  return id
}
/** Gerente de todas ésas. */
const gerenteDe = (...venueIds: string[]) => persona({ fichas: venueIds.map(id => [id, 'MANAGER']) })
/** La fila de un puesto: la de fábrica, con esos permisos de más y de menos. */
function puesto(venueId: string, role: StaffRole, quitados: string[], agregados: string[] = []) {
  const lista = listaExacta(role, agregados, quitados)
  return prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId, role } },
    create: { venueId, role, modifiedBy: quienGuarda, ...lista },
    update: lista,
  })
}
const conjunto = async (venueId: string, permissions: string[]) =>
  (await prisma.permissionSet.create({ data: { venueId, name: unico('c'), permissions }, select: { id: true } })).id

/** Con «Entrar al panel» ya en uso: en producción está apagado y todos entran. */
async function conEntrarAlPanel<R>(hacer: () => Promise<R>): Promise<R> {
  process.env.PANEL_SE_PUEDE_QUITAR = '1'
  try {
    return await hacer()
  } finally {
    if (interruptor === undefined) delete process.env.PANEL_SE_PUEDE_QUITAR
    else process.env.PANEL_SE_PUEDE_QUITAR = interruptor
  }
}

/** Lo que ve junto, completo: sus propias, las de gerente y cuántas le faltan por plan. */
async function ve(staffId: string) {
  const { sucursales, propias, sinPlan } = await sucursalesDelPanel(staffId)
  const ids = (suya: boolean) =>
    sucursales
      .filter(s => propias.has(s.id) === suya)
      .map(s => s.id)
      .sort()
  return { propias: ids(true), deGerente: ids(false), sinPlan }
}
const delGerente = async (staffId: string) => {
  const { sucursales, sinPlan } = await sucursalesDelGerente(staffId)
  return { ids: sucursales.map(s => s.id).sort(), sinPlan }
}
const NADA = { propias: [], deGerente: [], sinPlan: 0 }

async function token(staffId: string, opts?: { pos?: boolean }) {
  const { venue, role } = await prisma.staffVenue.findFirstOrThrow({
    where: { staffId },
    select: { role: true, venue: { select: { id: true, organizationId: true } } },
  })
  return generateAccessToken(staffId, venue.organizationId, venue.id, role, undefined, opts)
}
const verMisNegocios = async (staffId: string, consulta = '', opts?: { pos?: boolean }) =>
  request(server)
    .get(`/api/v1/dashboard/my-businesses/overview${consulta}`)
    .set('Authorization', `Bearer ${await token(staffId, opts)}`)
const sesionDe = async (staffId: string, opts?: { pos?: boolean }) => {
  const res = await request(server)
    .get('/api/v1/dashboard/auth/status')
    .set('Cookie', `accessToken=${await token(staffId, opts)}`)
  expect(res.body.authenticated).toBe(true)
  return res.body.user
}
const renglones = (res: request.Response) => res.body.data.venues.map((v: { venueId: string }) => v.venueId).sort()

const SIN_VARIAS = { message: 'No tienes varias sucursales para ver juntas', code: 'SIN_VARIAS_SUCURSALES' }
const AJENA = { message: 'No tienes acceso a una de esas sucursales', code: 'SUCURSAL_AJENA' }
/** El 403 entero: ni una cifra, tampoco de las suyas. */
async function rechaza(staffId: string, consulta: string, cuerpo: { message: string; code?: string }) {
  const res = await verMisNegocios(staffId, consulta)
  expect([res.status, res.body]).toEqual([403, cuerpo])
}

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  planPro = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      create: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 },
      update: {},
      select: { id: true },
    })
  ).id
  marcaBlanca = (
    await prisma.module.upsert({
      where: { code: 'WHITE_LABEL_DASHBOARD' },
      create: { code: 'WHITE_LABEL_DASHBOARD', name: 'Marca blanca', defaultConfig: {} },
      update: {},
      select: { id: true },
    })
  ).id
  quienGuarda = await persona({})
})

afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  if (!orgs.length) return
  const deEstas = { venue: { organizationId: { in: orgs } } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.terminal.deleteMany({ where: deEstas })
  await prisma.activityLog.deleteMany({ where: { staff: { email: { endsWith: `${suffix}@example.test` } } } })
  await prisma.cashDrawerSession.deleteMany({ where: deEstas })
  await prisma.product.deleteMany({ where: deEstas })
  await prisma.menuCategory.deleteMany({ where: deEstas })
  await prisma.merchantFiscalConfig.deleteMany({ where: { fiscalEmisor: deEstas } })
  await prisma.fiscalEmisor.deleteMany({ where: deEstas })
  await prisma.merchantAccount.deleteMany({ where: { externalMerchantId: { endsWith: suffix } } })
  await prisma.paymentProvider.deleteMany({ where: { code: { endsWith: suffix } } })
  await prisma.venueRolePermission.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { email: { endsWith: `${suffix}@example.test` } } })
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
})
afterAll(() => prisma.$disconnect())

describe('cuáles ve juntas', () => {
  let a: string, b: string
  let a1: string, a2: string, a3: string, b1: string, b2: string
  beforeAll(async () => {
    a = await negocio()
    b = await negocio()
    a1 = await sucursal(a, { name: 'Norte' })
    a2 = await sucursal(a, { name: 'Centro' })
    a3 = await sucursal(a, { name: 'Oriente' })
    b1 = await sucursal(b, { name: 'Árbol' })
    b2 = await sucursal(b, { name: 'Poniente' })
  })

  it('gerente en varias, aunque sean de dos negocios: todas, por nombre; en una sola, ninguna', async () => {
    const id = await gerenteDe(a1, b2, a2, b1)
    const { sucursales, propias, sinPlan } = await sucursalesDelPanel(id)
    expect(sucursales.map(s => s.name)).toEqual(['Árbol', 'Centro', 'Norte', 'Poniente'])
    // Sin orden: el de `sucursalesDelGerente` es el de la base, y dónde cae un acento depende de cómo se creó.
    expect(new Set((await sucursalesDelGerente(id)).sucursales)).toEqual(new Set(sucursales))
    expect([propias.size, sinPlan]).toEqual([0, 0])
    expect(Object.keys(sucursales[0]).sort()).toEqual(
      ['currency', 'id', 'name', 'organizationId', 'organizationName', 'slug', 'status', 'timezone'].sort(),
    )
    expect(await ve(await gerenteDe(a1))).toEqual(NADA)
  })

  it('gerente en 2 y mesera en 1: salen 2', async () => {
    const id = await persona({
      fichas: [
        [a1, 'MANAGER'],
        [a2, 'MANAGER'],
        [a3, 'WAITER'],
      ],
    })
    expect(await ve(id)).toEqual({ ...NADA, deGerente: [a1, a2].sort() })
  })

  it('una ficha apagada no cuenta; ni nada de quien se dio de baja o no existe', async () => {
    const conUnaApagada = await persona({
      fichas: [
        [a1, 'MANAGER'],
        [a2, 'MANAGER'],
        [a3, 'MANAGER', { active: false }],
      ],
    })
    expect(await ve(conUnaApagada)).toEqual({ ...NADA, deGerente: [a1, a2].sort() })
    const dadaDeBaja = await persona({
      active: false,
      fichas: [
        [a1, 'MANAGER'],
        [a2, 'MANAGER'],
      ],
    })
    for (const id of [dadaDeBaja, 'no-existe']) {
      expect(await ve(id)).toEqual(NADA)
      expect(await delGerente(id)).toEqual({ ids: [], sinPlan: 0 })
    }
  })

  it('manda la lista de permisos y no el nombre del puesto: a quien le quitaron reportes en una, ésa no le sale', async () => {
    const org = await negocio()
    const [v1, v2, editada, deConjunto] = [await sucursal(org), await sucursal(org), await sucursal(org), await sucursal(org)]
    await puesto(editada, 'MANAGER', ['reports:read'])
    const sinReportes = await conjunto(deConjunto, ['orders:read', 'inventory:read'])
    const id = await persona({
      fichas: [
        [v1, 'MANAGER'],
        [v2, 'MANAGER'],
        [editada, 'MANAGER'],
        [deConjunto, 'MANAGER', { permissionSetId: sinReportes }],
      ],
    })
    expect(await ve(id)).toEqual({ ...NADA, deGerente: [v1, v2].sort() })

    // Al revés: a la mesera que sí se los dieron, por su puesto o por su conjunto.
    await puesto(v1, 'WAITER', [], ['reports:read'])
    const conReportes = await conjunto(v2, ['reports:read'])
    const mesera = await persona({
      fichas: [
        [v1, 'WAITER'],
        [v2, 'WAITER', { permissionSetId: conReportes }],
        [editada, 'WAITER'],
      ],
    })
    expect(await ve(mesera)).toEqual({ ...NADA, deGerente: [v1, v2].sort() })
  })

  it('la que no le deja entrar al panel no sale', async () => {
    const org = await negocio()
    const [v1, v2, sinPanel] = [await sucursal(org), await sucursal(org), await sucursal(org)]
    await puesto(sinPanel, 'MANAGER', [PERMISO_ENTRAR_AL_PANEL])
    const id = await gerenteDe(v1, v2, sinPanel)
    expect(await conEntrarAlPanel(() => ve(id))).toEqual({ ...NADA, deGerente: [v1, v2].sort() })
    expect((await ve(id)).deGerente).toHaveLength(3) // con el interruptor apagado todos entran, como en el resto del panel
  })

  it('un SUPERADMIN no entra por aquí, aunque además sea gerente de dos', async () => {
    const id = await persona({
      fichas: [
        [a1, 'MANAGER'],
        [a2, 'MANAGER'],
        [b1, 'SUPERADMIN'],
      ],
    })
    expect(await ve(id)).toEqual(NADA)
    expect(await delGerente(id)).toEqual({ ids: [], sinPlan: 0 })
  })

  it('tiene 2 y sólo una en Pro: no hay pantalla; con 3, salen las dos de Pro y dice que falta una', async () => {
    const org = await negocio()
    const [pro, otraPro, gratis] = [await sucursal(org), await sucursal(org), await sucursal(org, { pro: false })]
    const conDos = await gerenteDe(pro, gratis)
    expect(await delGerente(conDos)).toEqual({ ids: [pro], sinPlan: 1 })
    expect(await ve(conDos)).toEqual({ ...NADA, sinPlan: 1 })
    expect(await ve(await gerenteDe(pro, otraPro, gratis))).toEqual({ propias: [], deGerente: [pro, otraPro].sort(), sinPlan: 1 })
  })

  it('suspendida, cerrada, apagada o almacén: no salen ni cuentan como «sin plan»; las del dueño no cambian', async () => {
    const org = await negocio()
    const [v1, v2] = [await sucursal(org), await sucursal(org)]
    const fuera: string[] = []
    for (const pro of [true, false]) {
      fuera.push(
        await sucursal(org, { pro, status: 'SUSPENDED', active: false }),
        await sucursal(org, { pro, status: 'ADMIN_SUSPENDED', active: false }),
        await sucursal(org, { pro, status: 'CLOSED', active: false }),
        await sucursal(org, { pro, active: false }),
        await sucursal(org, { pro, vendio: false, operationalRole: 'CEDIS', salesEnabled: false }),
      )
    }
    const id = await gerenteDe(v1, v2, ...fuera)
    expect(await ve(id)).toEqual({ ...NADA, deGerente: [v1, v2].sort() })

    const duena = await persona({ organizaciones: [[org, 'OWNER']], fichas: [[v1, 'OWNER']] })
    expect((await sucursalesDelPanel(duena)).sucursales).toEqual(await sucursalesDelDueno(duena))
    expect((await ve(duena)).propias).toHaveLength(8) // suspendidas y cerradas, sí; el almacén y la apagada, no
  })

  it('marca blanca, de la sucursal o del negocio: no salen; la que la tiene apagada, sí', async () => {
    const [org, deMarca] = [await negocio(), await negocio()]
    const [v1, v2, conMarca] = [await sucursal(org), await sucursal(org), await sucursal(org)]
    const [hereda, apagada, heredaSinPlan] = [await sucursal(deMarca), await sucursal(deMarca), await sucursal(deMarca, { pro: false })]
    const modulo = { moduleId: marcaBlanca, enabledBy: 'prueba' }
    await prisma.organizationModule.create({ data: { ...modulo, organizationId: deMarca } })
    await prisma.venueModule.create({ data: { ...modulo, venueId: conMarca } })
    await prisma.venueModule.create({ data: { ...modulo, venueId: apagada, enabled: false } })
    const id = await gerenteDe(v1, v2, conMarca, hereda, apagada, heredaSinPlan)
    expect(await ve(id)).toEqual({ ...NADA, deGerente: [v1, v2, apagada].sort() })
    expect(await sesionDe(id)).toMatchObject({ zonePanel: { venues: 3 } })

    const soloMarca = await gerenteDe(conMarca, hereda)
    expect(await ve(soloMarca)).toEqual(NADA)
    expect(await sesionDe(soloMarca)).not.toHaveProperty('zonePanel')
  })

  it('la dueña con ficha de ADMINISTRADOR en su propio negocio no es gerente de lo suyo, tenga o no una de DUEÑA', async () => {
    const org = await negocio()
    const [v1, v2, v3] = [await sucursal(org), await sucursal(org), await sucursal(org, { pro: false })]
    const sinFicha = await persona({
      organizaciones: [[org, 'OWNER']],
      fichas: [
        [v1, 'ADMIN'],
        [v2, 'ADMIN'],
        [v3, 'ADMIN'],
      ],
    })
    expect(await delGerente(sinFicha)).toEqual({ ids: [], sinPlan: 0 })
    expect(await ve(sinFicha)).toEqual({ ...NADA, propias: [v1, v2, v3].sort() })

    const conFicha = await persona({
      organizaciones: [[org, 'OWNER']],
      fichas: [
        [v1, 'OWNER'],
        [v2, 'ADMIN'],
        [v3, 'ADMIN'],
      ],
    })
    expect(await delGerente(conFicha)).toEqual({ ids: [], sinPlan: 0 })
    expect(await ve(conFicha)).toEqual({ ...NADA, propias: [v1, v2, v3].sort() })

    for (const id of [sinFicha, conFicha]) expect(await sesionDe(id)).not.toHaveProperty('zonePanel')
  })

  it('la dueña de UNA sucursal que administra las demás: suya es sólo ésa (hz:0817eb11:D2)', async () => {
    const org = await negocio()
    const [v1, v2, v3] = [await sucursal(org), await sucursal(org), await sucursal(org, { pro: false })]
    const porFicha = await persona({
      organizaciones: [[org, 'MEMBER']],
      fichas: [
        [v1, 'OWNER'],
        [v2, 'ADMIN'],
        [v3, 'ADMIN'],
      ],
    })
    expect(await ve(porFicha)).toEqual({ propias: [v1], deGerente: [v2], sinPlan: 1 })
    expect(await sesionDe(porFicha)).toHaveProperty('zonePanel', { venues: 2 })
  })

  it('dueña en una y gerente en otra: las dos juntas, y puede todo sólo en la suya', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const [propia, deGerente, nadaQueVer] = [await sucursal(suyo, { pro: false }), await sucursal(ajeno), await sucursal(ajeno)]
    await puesto(deGerente, 'MANAGER', ['inventory:read'])
    const id = await persona({
      organizaciones: [[suyo, 'OWNER']],
      fichas: [
        [propia, 'OWNER'],
        [deGerente, 'MANAGER'],
      ],
    })
    expect(await ve(id)).toEqual({ propias: [propia], deGerente: [deGerente], sinPlan: 0 })
    const { puede } = await sucursalesDelPanel(id)
    const permisos = ['reports:read', 'inventory:read', 'cualquier:cosa']
    expect(permisos.map(p => puede(p, propia))).toEqual([true, true, true])
    expect(permisos.map(p => puede(p, deGerente))).toEqual([true, false, false])
    expect(permisos.map(p => puede(p, nadaQueVer))).toEqual([false, false, false])
  })

  it('si no se pueden leer sus permisos, truena: nunca contesta con las que sí', async () => {
    const id = await gerenteDe(a1, a2, a3)
    const lecturas = [
      () => jest.spyOn(prisma.venueRolePermission, 'findMany'),
      () => jest.spyOn(prisma.venueModule, 'findMany'),
      () => jest.spyOn(prisma.venueFeature, 'findMany'),
    ]
    for (const espiar of lecturas) {
      const espia = espiar().mockRejectedValue(new Error('sin base') as never)
      try {
        await expect(sucursalesDelPanel(id)).rejects.toThrow('sin base')
      } finally {
        espia.mockRestore()
      }
    }
    // «Entrar al panel» lee las fichas otra vez.
    const espia = jest.spyOn(prisma.staffVenue, 'findMany').mockRejectedValue(new Error('sin base') as never)
    try {
      await expect(conEntrarAlPanel(() => sucursalesDelPanel(id))).rejects.toThrow('sin base')
    } finally {
      espia.mockRestore()
    }
  })
})

describe('GET /my-businesses/overview', () => {
  it('le quitan el permiso o la ficha con la pantalla abierta: la siguiente lectura ya no la trae; si queda una, 403', async () => {
    const org = await negocio()
    const [v1, v2, v3] = [await sucursal(org), await sucursal(org), await sucursal(org)]
    const id = await gerenteDe(v1, v2, v3)
    expect(renglones(await verMisNegocios(id))).toEqual([v1, v2, v3].sort())

    await puesto(v3, 'MANAGER', ['reports:read'])
    expect(renglones(await verMisNegocios(id))).toEqual([v1, v2].sort())
    await rechaza(id, `?venueIds=${v3}`, AJENA)

    await prisma.staffVenue.updateMany({ where: { staffId: id, venueId: v2 }, data: { active: false } })
    await rechaza(id, '', SIN_VARIAS)
    await rechaza(id, `?venueIds=${v1}`, SIN_VARIAS)
  })

  it('pedir una ajena junto con las suyas: 403 y ni una cifra; las suyas, sí', async () => {
    const org = await negocio()
    const [v1, v2, otra, sinPlan] = [await sucursal(org), await sucursal(org), await sucursal(org), await sucursal(org, { pro: false })]
    const id = await gerenteDe(v1, v2, sinPlan)
    const cifras = jest.spyOn(prisma, '$queryRawUnsafe')
    try {
      for (const ajena of [otra, sinPlan, 'no-existe']) {
        await rechaza(id, `?venueIds=${v1},${ajena}`, AJENA)
        await rechaza(id, `?venueIds=${ajena}`, AJENA)
      }
      expect(cifras).not.toHaveBeenCalled()
    } finally {
      cifras.mockRestore()
    }
    expect(renglones(await verMisNegocios(id, `?venueIds=${v2}`))).toEqual([v2])
  })

  it('dice cuáles ve sin ser su dueña y cuántas le faltan por plan, también con «ayer» y con filtro', async () => {
    const org = await negocio()
    const [v1, v2, sinPlan] = [await sucursal(org), await sucursal(org), await sucursal(org, { pro: false })]
    const id = await gerenteDe(v1, v2, sinPlan)
    for (const consulta of ['', '?period=yesterday', `?venueIds=${v1}`]) {
      const { data } = (await verMisNegocios(id, consulta)).body
      expect([...data.managed].sort()).toEqual([v1, v2].sort())
      expect(data.withoutPlan).toEqual({ venues: 1 })
      expect(data.venueOptions.map((o: { venueId: string }) => o.venueId).sort()).toEqual([v1, v2].sort())
    }
    const { data } = (await verMisNegocios(await gerenteDe(v1, v2))).body
    expect(data).not.toHaveProperty('withoutPlan')
  })

  it('lo que su plan no trae en «Para revisar» cuenta sólo las suyas', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const propia = await sucursal(suyo, { pro: false })
    // Trae reportes por su cuenta, sin plan: le falta el corte de caja.
    const reportes = await prisma.feature.upsert({
      where: { code: 'ADVANCED_REPORTS' },
      create: { code: 'ADVANCED_REPORTS', name: 'Reportes', category: 'OPERATIONS', monthlyPrice: 99 },
      update: {},
      select: { id: true },
    })
    const conUnaSuelta = { pro: false, features: { create: { featureId: reportes.id, active: true, monthlyPrice: 99 } } }
    const deGerente = await sucursal(ajeno, conUnaSuelta)
    const id = await persona({
      organizaciones: [[suyo, 'OWNER']],
      fichas: [
        [propia, 'OWNER'],
        [deGerente, 'MANAGER'],
      ],
    })
    const { data } = (await verMisNegocios(id)).body
    expect(data.managed).toEqual([deGerente])
    expect(data.review.withoutPlan).toEqual({ sales: [propia], cash: [propia] })
    expect((await armarPanel((await sucursalesDelPanel(id)).sucursales, { period: 'today' })).review!.withoutPlan.cash).toContain(deGerente)
    // Lo que se le quitó no se calla del todo; lo que le falta a la suya ya lo dice `review.withoutPlan`.
    expect(data.alertsLimited).toBe(true)
    expect((await verMisNegocios(id, `?venueIds=${propia}`)).body.data).not.toHaveProperty('alertsLimited')
  })

  it.each(['cash-drawer:view-expected', 'inventory:read', 'tpv:read'])(
    'al gerente de fábrica no le dice que le faltan avisos; sin %s, sí: sólo con «hoy» y si eligió esa sucursal',
    async permiso => {
      const org = await negocio()
      const [v1, v2] = [await sucursal(org), await sucursal(org)]
      const id = await gerenteDe(v1, v2)
      const limitados = async (consulta = '') => (await verMisNegocios(id, consulta)).body.data.alertsLimited
      expect(await limitados()).toBeUndefined()
      await puesto(v1, 'MANAGER', [permiso])
      expect(await limitados()).toBe(true)
      expect(await limitados(`?venueIds=${v1}`)).toBe(true)
      expect(await limitados(`?venueIds=${v2}`)).toBeUndefined()
      expect(await limitados('?period=yesterday')).toBeUndefined()
    },
  )

  it('al dueño le contesta lo mismo que antes, sin campos nuevos', async () => {
    const org = await negocio()
    const v1 = await sucursal(org, { pro: false })
    await sucursal(org)
    const duena = await persona({ organizaciones: [[org, 'OWNER']], fichas: [[v1, 'OWNER']] })
    const suyas = await sucursalesDelDueno(duena)
    for (const period of ['today', 'yesterday'] as const) {
      const { data } = (await verMisNegocios(duena, `?period=${period}`)).body
      const antes = {
        ...(await armarPanel(suyas, { period }, new Date(data.asOf))),
        venueOptions: suyas.map(s => ({ venueId: s.id, name: s.name, organizationName: s.organizationName, closed: false })),
      }
      expect(JSON.stringify(data)).toBe(JSON.stringify(antes))
    }
    // Con una sola sucursal también entra, como hoy.
    const otro = await negocio()
    const unica = await sucursal(otro)
    expect(renglones(await verMisNegocios(await persona({ organizaciones: [[otro, 'OWNER']], fichas: [[unica, 'OWNER']] })))).toEqual([
      unica,
    ])
  })

  it('lo que pide su propia casilla llega filtrado hasta la pantalla: sin existencias, ni un aviso de agotado', async () => {
    const org = await negocio()
    const [v1, v2] = [await sucursal(org, { seatCapExempt: true }), await sucursal(org)]
    await agotado(v1)
    const id = await gerenteDe(v1, v2)
    const avisos = async () => (await verMisNegocios(id)).body.data.review.items.map((x: { type: string }) => x.type)
    expect(await avisos()).toEqual(['PRODUCTS_OUT'])
    await puesto(v1, 'MANAGER', ['inventory:read'])
    expect(await avisos()).toEqual([])
  })

  it('la sesión de la caja no entra, ni gana el campo en la sesión', async () => {
    const org = await negocio()
    const id = await gerenteDe(await sucursal(org), await sucursal(org))
    expect((await verMisNegocios(id, '', { pos: true })).status).toBe(403)
    expect(await sesionDe(id, { pos: true })).not.toHaveProperty('zonePanel')
    expect(await sesionDe(id)).toMatchObject({ zonePanel: { venues: 2 } })
  })

  it('/organizations/:orgId/panel sigue siendo sólo del dueño', async () => {
    const org = await negocio()
    const id = await gerenteDe(await sucursal(org), await sucursal(org))
    const res = await request(server)
      .get(`/api/v1/dashboard/organizations/${org}/panel`)
      .set('Authorization', `Bearer ${await token(id)}`)
    expect([res.status, res.body.data]).toEqual([403, undefined])
  })
})

describe('la sesión y la ruta contestan lo mismo', () => {
  /** La sesión la ofrece ⇒ la ruta la abre, con esas mismas; no la ofrece ⇒ la ruta la rechaza. */
  async function coinciden(staffId: string, venues: number | undefined) {
    const { zonePanel } = await sesionDe(staffId)
    const ruta = await verMisNegocios(staffId)
    expect([zonePanel, ruta.status]).toEqual(venues === undefined ? [undefined, 403] : [{ venues }, 200])
    if (venues !== undefined) expect(ruta.body.data.venueOptions).toHaveLength(venues)
  }

  it('con una suspendida, un almacén, una sin plan y una donde no entra al panel', async () => {
    const org = await negocio()
    const [v1, v2, sinPanel] = [await sucursal(org), await sucursal(org), await sucursal(org)]
    await puesto(sinPanel, 'MANAGER', [PERMISO_ENTRAR_AL_PANEL])
    const malas = {
      suspendida: await sucursal(org, { status: 'SUSPENDED', active: false }),
      almacen: await sucursal(org, { operationalRole: 'CEDIS' }),
      sinPlan: await sucursal(org, { pro: false }),
      sinPanel,
    }
    await conEntrarAlPanel(async () => {
      await coinciden(await gerenteDe(v1, v2, ...Object.values(malas)), 2)
      for (const mala of Object.values(malas)) await coinciden(await gerenteDe(v1, mala), undefined)
    })
  })

  it('dueña en una y gerente en otra: cuenta las dos; una propia suspendida también, un almacén propio no', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const [propia, deGerente] = [await sucursal(suyo), await sucursal(ajeno)]
    const id = await persona({
      organizaciones: [[suyo, 'OWNER']],
      fichas: [
        [propia, 'OWNER'],
        [deGerente, 'MANAGER'],
      ],
    })
    await coinciden(id, 2)
    await sucursal(suyo, { status: 'SUSPENDED', active: false })
    await sucursal(suyo, { vendio: false, operationalRole: 'CEDIS', salesEnabled: false })
    await coinciden(id, 3)
  })

  it('dueña por su ficha, sin membresía activa: las otras de ese negocio no cuentan como suyas', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const [propia, deGerente] = [await sucursal(suyo), await sucursal(ajeno)]
    await sucursal(suyo)
    const id = await persona({
      fichas: [
        [propia, 'OWNER'],
        [deGerente, 'MANAGER'],
      ],
    })
    await coinciden(id, 2)
  })

  it('dueña con ficha de administradora en lo suyo: cuenta igual que con la de dueña (hz:0817eb11:D2)', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const [propia, deGerente] = [await sucursal(suyo), await sucursal(ajeno)]
    const id = await persona({
      organizaciones: [[suyo, 'OWNER']],
      fichas: [
        [propia, 'ADMIN'],
        [deGerente, 'MANAGER'],
      ],
    })
    await coinciden(id, 2)
  })

  it('dueña de un negocio con marca blanca y gerente en otro: la sesión no la ofrece, y la ruta sí abre', async () => {
    const [suyo, ajeno] = [await negocio(), await negocio()]
    const [propia, deGerente] = [await sucursal(suyo), await sucursal(ajeno)]
    const id = await persona({
      organizaciones: [[suyo, 'OWNER']],
      fichas: [
        [propia, 'OWNER'],
        [deGerente, 'MANAGER'],
      ],
    })
    await prisma.organizationModule.create({ data: { organizationId: suyo, moduleId: marcaBlanca, enabled: true, enabledBy: 'prueba' } })
    expect(await sesionDe(id)).not.toHaveProperty('zonePanel')
    expect(renglones(await verMisNegocios(id))).toEqual([propia, deGerente].sort())
    await prisma.organizationModule.updateMany({ where: { organizationId: suyo }, data: { enabled: false } })
    await coinciden(id, 2)
  })

  it('dos que ya vendieron y una que no: cuenta las tres; con una sola que ya vendió no la ofrece, y la ruta sí abre', async () => {
    const org = await negocio()
    const [v1, v2, nueva] = [await sucursal(org), await sucursal(org), await sucursal(org, { vendio: false })]
    await coinciden(await gerenteDe(v1, v2, nueva), 3)

    const id = await gerenteDe(v1, nueva)
    expect(await sesionDe(id)).not.toHaveProperty('zonePanel')
    expect(renglones(await verMisNegocios(id))).toEqual([v1, nueva].sort())
  })

  it('una ficha apagada no cuenta en ninguna de las dos', async () => {
    const org = await negocio()
    const [v1, v2] = [await sucursal(org), await sucursal(org)]
    const id = await persona({
      fichas: [
        [v1, 'MANAGER'],
        [v2, 'MANAGER', { active: false }],
      ],
    })
    await coinciden(id, undefined)
  })
})

/** Un producto que lleva existencias y ya no tiene. */
async function agotado(venueId: string) {
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Todo', slug: 'todo' }, select: { id: true } })
  await prisma.product.create({
    data: {
      venueId,
      categoryId,
      name: 'Producto',
      sku: unico('p'),
      price: 50,
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { create: { venueId, currentStock: 0, minimumStock: 5 } },
    },
  })
}

describe('avisos y cuentas: cada uno pide su permiso en esa sucursal', () => {
  const reloj = (s: string) => DateTime.fromISO(s, { zone: 'America/Mexico_City' }).toJSDate()
  const T = reloj('2025-06-13T16:00')
  const MANAGER = 'MANAGER' as const
  let gerente: string
  let v1: string

  async function cobro(cuando: string, datos: Partial<Prisma.PaymentUncheckedCreateInput>) {
    const createdAt = reloj(cuando)
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId: v1,
        orderNumber: unico('o'),
        createdAt,
        subtotal: 10,
        taxAmount: 0,
        total: 10,
        status: 'COMPLETED',
        paymentStatus: 'PAID',
      },
      select: { id: true },
    })
    await prisma.payment.create({
      data: {
        venueId: v1,
        orderId,
        amount: 10,
        method: 'CREDIT_CARD',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 10,
        createdAt,
        ...datos,
      },
    })
  }

  /** Una sucursal con un aviso de cada permiso: cancelaciones, corte con faltante, un agotado, una terminal que se fue y una cuenta con su razón social. */
  beforeAll(async () => {
    const org = await negocio()
    v1 = await sucursal(org, { seatCapExempt: true, vendio: false })
    gerente = await gerenteDe(v1, await sucursal(org, { vendio: false }))
    await agotado(v1)

    const canceladas = Array.from({ length: 5 }, () => unico('o'))
    await prisma.order.createMany({
      data: canceladas.map(id => ({
        id,
        venueId: v1,
        orderNumber: id,
        subtotal: 120,
        taxAmount: 0,
        total: 120,
        status: 'CANCELLED',
        createdAt: reloj('2025-06-12T18:00'),
      })),
    })
    const cuando = reloj('2025-06-12T20:00')
    await prisma.activityLog.createMany({
      data: canceladas.map(entityId => ({
        venueId: v1,
        staffId: gerente,
        action: 'ORDER_CANCELLED',
        entity: 'Order',
        entityId,
        createdAt: cuando,
      })),
    })
    const quien = { openedByStaffId: gerente, openedByName: 'Persona Prueba', closedByStaffId: gerente, closedByName: 'Persona Prueba' }
    await prisma.cashDrawerSession.create({
      data: {
        venueId: v1,
        ...quien,
        openedAt: reloj('2025-06-12T10:00'),
        startingAmount: 1000,
        status: 'CLOSED',
        closedAt: cuando,
        actualAmount: 1700,
        overShort: -300,
      },
    })

    const { id: providerId } = await prisma.paymentProvider.create({
      data: { code: unico('prov'), name: 'Procesador', type: 'PAYMENT_PROCESSOR' },
      select: { id: true },
    })
    const { id: merchantAccountId } = await prisma.merchantAccount.create({
      data: { providerId, externalMerchantId: unico('m'), credentialsEncrypted: {}, displayName: 'Terminal 1' },
      select: { id: true },
    })
    const { id: fiscalEmisorId } = await prisma.fiscalEmisor.create({
      data: { venueId: v1, rfc: unico('RFC'), legalName: 'Razón Social', regimenFiscal: '601', lugarExpedicion: '01000' },
      select: { id: true },
    })
    await prisma.merchantFiscalConfig.create({ data: { venueId: v1, merchantAccountId, fiscalEmisorId } })

    // «Caja 2» cobró a las 10:00 y se fue a las 12:10; la semana pasada cobró a las 13:30, y hoy la tablet siguió.
    const { id: terminalId } = await prisma.terminal.create({
      data: { venueId: v1, name: 'Caja 2', type: 'TPV_ANDROID', status: 'ACTIVE', lastHeartbeat: reloj('2025-06-13T12:10') },
      select: { id: true },
    })
    await cobro('2025-06-06T13:30', { terminalId })
    await cobro('2025-06-13T10:00', { terminalId, merchantAccountId })
    await cobro('2025-06-13T13:00', { method: 'CASH', createdByDeviceUid: 'tableta-1' })
  })

  /** Lo que esa persona ve hoy de esa sucursal, con los permisos que le quedan. */
  async function loQueVe(quitados: string[]) {
    await puesto(v1, MANAGER, quitados, ['activity:read'])
    const { sucursales, puede } = await sucursalesDelPanel(gerente)
    const { review, alerts, accounts } = await armarPanel(sucursales, { period: 'today' }, T, { puede })
    const cancelaciones = review!.items.find(x => x.type === 'VOIDS') as { staffName: string | null; activity: boolean } | undefined
    return {
      corte: review!.items.some(x => x.type === 'CASH_DIFFERENCE'),
      agotados: review!.items.some(x => x.type === 'PRODUCTS_OUT'),
      cancelaciones: !!cancelaciones,
      quienCancelo: cancelaciones?.staffName ?? null,
      ligaAActividad: cancelaciones?.activity,
      terminales: alerts!.items.flatMap(x => (x.type === 'TERMINAL_OFFLINE' ? [x.terminalName] : [])),
      totalDeAlertas: alerts!.total,
      razonSocial: accounts!.accounts.map(x => x.legalName),
      cobradoEnCuentas: accounts!.accounts.map(x => x.collected),
    }
  }
  const TODO = {
    corte: true,
    agotados: true,
    cancelaciones: true,
    quienCancelo: 'Persona Prueba',
    ligaAActividad: true,
    terminales: ['Caja 2'],
    totalDeAlertas: 1,
    razonSocial: ['Razón Social'],
    cobradoEnCuentas: [10],
  }

  it('con todos, ve todo', async () => {
    expect(await loQueVe([])).toEqual(TODO)
  })

  it.each([
    ['caja', 'cash-drawer:view-expected', { corte: false }],
    ['existencias', 'inventory:read', { agotados: false }],
    ['Actividad', 'activity:read', { quienCancelo: null, ligaAActividad: false }],
    ['facturación', 'cfdi:view', { razonSocial: [null] }],
    ['terminales', 'tpv:read', { terminales: [], totalDeAlertas: 0 }],
  ])('con reportes y sin %s: sólo le falta eso', async (_que, permiso, cambia) => {
    expect(await loQueVe([permiso])).toEqual({ ...TODO, ...cambia })
  })
})

it('el correo de la mañana no le llega por ser gerente de dos', async () => {
  const org = await negocio()
  const [v1, v2] = [await sucursal(org), await sucursal(org)]
  const gerente = await gerenteDe(v1, v2)
  const administradora = await persona({
    fichas: [
      [v1, 'ADMIN'],
      [v2, 'ADMIN'],
    ],
  })
  const duena = await persona({ organizaciones: [[org, 'OWNER']], fichas: [[v1, 'OWNER']] })
  expect((await ve(administradora)).deGerente).toHaveLength(2)
  const quienes = (await destinatariosDelResumen()).map(d => d.staffId).filter(id => [gerente, administradora, duena].includes(id))
  expect(quienes).toEqual([duena])
})
