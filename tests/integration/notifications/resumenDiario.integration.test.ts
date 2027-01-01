/**
 * Quién recibe el resumen de ventas de la mañana y de cuáles sucursales, su baja y lo que enseña el panel (REAL PostgreSQL). Un error aquí
 * manda por correo las ventas de otro, o le escribe a quien ya lo apagó: cada caso compara la lista COMPLETA de sucursales.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern resumenDiario --ci
 */
import type { NotificationChannel, NotificationType, OrgRole, Prisma, StaffRole } from '@prisma/client'
import {
  createNotification,
  getAllUserPreferences,
  updateManyNotificationPreferences,
  updateNotificationPreferences,
} from '@/services/dashboard/notification.dashboard.service'
import * as dueno from '@/services/negocios/sucursalesDelDueno'
import { apagarResumenDiario, destinatariosDelResumen } from '@/services/notifications/resumenDiario'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60000)

const suffix = `resumen-${Date.now()}`
const RESUMEN = 'DAILY_SALES_SUMMARY'
const orgs: string[] = []
let seq = 0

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

/** Una sucursal que ya vendió, salvo que diga lo contrario. */
type DatosDeSucursal = Omit<Partial<Prisma.VenueUncheckedCreateInput>, 'organizationId'> & { vendio?: boolean }
async function sucursal(organizationId: string, { vendio = true, ...datos }: DatosDeSucursal = {}): Promise<string> {
  const nombre = unico('v')
  const { id } = await prisma.venue.create({
    data: { name: nombre, slug: nombre, status: 'ACTIVE', ...datos, organizationId },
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
  fichas?: [string, StaffRole, boolean?][]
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
      venues: { create: fichas.map(([venueId, role, activa = true]) => ({ venueId, role, active: activa })) },
    },
    select: { id: true },
  })
  return id
}
const duena = (org: string, ficha: string) => persona({ organizaciones: [[org, 'OWNER']], fichas: [[ficha, 'OWNER']] })

const fila = (
  staffId: string,
  venueId: string | null,
  enabled: boolean,
  channels: NotificationChannel[] = ['EMAIL'],
  type: NotificationType = RESUMEN,
) => prisma.notificationPreference.create({ data: { staffId, venueId, type, enabled, channels } })
const filasDe = (staffId: string, type: NotificationType = RESUMEN) =>
  prisma.notificationPreference.findMany({ where: { staffId, type }, select: { venueId: true, enabled: true, channels: true } })

/** Los ids de las sucursales de su correo; `null` si no le toca correo. */
async function correoDe(staffId: string, soloVenueId?: string): Promise<string[] | null> {
  const suyo = (await destinatariosDelResumen(soloVenueId)).filter(d => d.staffId === staffId)
  expect(suyo.length).toBeLessThanOrEqual(1)
  return suyo[0]?.sucursales.map(s => s.id).sort() ?? null
}

async function marcaBlanca() {
  const { id } = await prisma.module.upsert({
    where: { code: 'WHITE_LABEL_DASHBOARD' },
    create: { code: 'WHITE_LABEL_DASHBOARD', name: 'Marca blanca', defaultConfig: {} },
    update: {},
    select: { id: true },
  })
  return id
}

afterAll(async () => {
  if (!orgs.length) return
  const deEstas = { venue: { organizationId: { in: orgs } } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { email: { endsWith: `${suffix}@example.test` } } })
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

describe('destinatariosDelResumen', () => {
  let a: string, b: string
  let a1: string, a2: string, a3: string, b1: string, b2: string
  beforeAll(async () => {
    a = await negocio()
    b = await negocio()
    ;[a1, a2, a3] = [await sucursal(a), await sucursal(a), await sucursal(a, { status: 'TRIAL' })]
    ;[b1, b2] = [await sucursal(b), await sucursal(b)]
  })

  it('dueña de la organización con ficha en una sola sucursal: le llega de todas, sin haber prendido nada', async () => {
    const id = await duena(a, a1)
    expect(await correoDe(id)).toEqual([a1, a2, a3].sort())
    const yo = (await destinatariosDelResumen()).find(d => d.staffId === id)!
    expect(yo.esDuenoDeTodas).toBe(true)
    expect(yo.email).toMatch(/@example\.test$/)
    expect(yo.sucursales[0]).toEqual(
      expect.objectContaining({ organizationId: a, organizationName: expect.any(String), timezone: expect.any(String), status: 'ACTIVE' }),
    )
    expect(await filasDe(id)).toEqual([])
  })

  it('dueña en A y administradora en B: sólo A; al prenderlo en B, también ésa, y ya no es dueña de todas', async () => {
    const id = await persona({
      organizaciones: [
        [a, 'OWNER'],
        [b, 'MEMBER'],
      ],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'ADMIN'],
      ],
    })
    expect(await correoDe(id)).toEqual([a1, a2, a3].sort())
    await fila(id, b1, true)
    expect(await correoDe(id)).toEqual([a1, a2, a3, b1].sort())
    expect((await destinatariosDelResumen()).find(d => d.staffId === id)!.esDuenoDeTodas).toBe(false)
  })

  it('le quitaron la ficha del primer negocio (su membresía OWNER sigue): sólo el segundo, aunque en el primero lo tuviera prendido', async () => {
    const id = await persona({
      organizaciones: [
        [a, 'OWNER'],
        [b, 'OWNER'],
      ],
      fichas: [
        [a1, 'OWNER', false],
        [b1, 'OWNER'],
      ],
    })
    expect(await correoDe(id)).toEqual([b1, b2].sort())
    await fila(id, a1, true)
    await fila(id, a2, true)
    expect(await correoDe(id)).toEqual([b1, b2].sort())
  })

  it('una sucursal que nunca ha vendido no sale; si es la única, la persona tampoco', async () => {
    const org = await negocio()
    const vende = await sucursal(org)
    await sucursal(org, { vendio: false })
    expect(await correoDe(await duena(org, vende))).toEqual([vende])

    const nuevo = await negocio()
    expect(await correoDe(await duena(nuevo, await sucursal(nuevo, { vendio: false })))).toBeNull()
  })

  it('administrador: sin prenderlo no; prendido, sólo esa sucursal; una fila vieja [IN_APP] cuenta como prendida', async () => {
    const id = await persona({
      organizaciones: [[a, 'MEMBER']],
      fichas: [
        [a1, 'ADMIN'],
        [a2, 'ADMIN'],
      ],
    })
    expect(await correoDe(id)).toBeNull()
    await fila(id, a1, true, ['IN_APP'])
    expect(await correoDe(id)).toEqual([a1])
  })

  describe('qué puede ver cada quien en «Para revisar»', () => {
    const DEL_CORREO = ['reports:read', 'cash-drawer:view-expected', 'activity:read']
    const puedeVer = async (staffId: string, venueId: string) => {
      const yo = (await destinatariosDelResumen()).find(d => d.staffId === staffId)!
      return DEL_CORREO.filter(permiso => yo.puede(permiso, venueId))
    }
    let org: string, suya: string, deFabrica: string, sinCaja: string, conConjunto: string, id: string
    beforeAll(async () => {
      org = await negocio()
      suya = await sucursal(await negocio())
      ;[deFabrica, sinCaja, conConjunto] = [await sucursal(org), await sucursal(org), await sucursal(org)]
      const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: suya }, select: { organizationId: true } })
      id = await persona({
        organizaciones: [
          [organizationId, 'OWNER'],
          [org, 'MEMBER'],
        ],
        fichas: [[suya, 'OWNER'], ...[deFabrica, sinCaja, conConjunto].map((v): [string, StaffRole] => [v, 'ADMIN'])],
      })
      for (const v of [deFabrica, sinCaja, conConjunto]) await fila(id, v, true)
      // En la suya, el puesto de dueño recortado no le quita nada: es su negocio.
      for (const [venueId, role] of [[sinCaja, 'ADMIN'] as const, [suya, 'OWNER'] as const]) {
        await prisma.venueRolePermission.create({ data: { venueId, role, modifiedBy: id, exactPermissions: ['reports:read'] } })
      }
      const { id: permissionSetId } = await prisma.permissionSet.create({
        data: { venueId: conConjunto, name: 'Contralor', permissions: ['activity:read'] },
        select: { id: true },
      })
      await prisma.staffVenue.updateMany({ where: { staffId: id, venueId: conConjunto }, data: { permissionSetId } })
    })
    afterAll(() => prisma.venueRolePermission.deleteMany({ where: { modifiedBy: id } }))

    it('en la suya, todo; donde administra, lo de su puesto en esa sucursal o lo de su Conjunto de Permisos', async () => {
      expect(await correoDe(id)).toEqual([suya, deFabrica, sinCaja, conConjunto].sort())
      expect(await puedeVer(id, suya)).toEqual(DEL_CORREO)
      expect(await puedeVer(id, deFabrica)).toEqual(['reports:read', 'cash-drawer:view-expected'])
      expect(await puedeVer(id, sinCaja)).toEqual(['reports:read'])
      expect(await puedeVer(id, conConjunto)).toEqual(['activity:read'])
      expect(await puedeVer(id, a1)).toEqual([]) // de otro negocio
      expect((await destinatariosDelResumen()).find(d => d.staffId === id)!.permisosSinLeer).toBe(false)
    })

    it('si no se pueden leer los puestos, el correo sale igual: manda su Conjunto, y donde iba su puesto no ve nada y queda marcado', async () => {
      const lectura = jest.spyOn(prisma.venueRolePermission, 'findMany').mockRejectedValue(new Error('falla de prueba'))
      try {
        expect(await correoDe(id)).toEqual([suya, deFabrica, sinCaja, conConjunto].sort())
        expect(await puedeVer(id, suya)).toEqual(DEL_CORREO)
        expect(await puedeVer(id, conConjunto)).toEqual(['activity:read'])
        expect(await puedeVer(id, deFabrica)).toEqual([])
        const marca = async (soloVenueId?: string) =>
          (await destinatariosDelResumen(soloVenueId)).find(d => d.staffId === id)!.permisosSinLeer
        expect([await marca(), await marca(suya), await marca(conConjunto), await marca(deFabrica)]).toEqual([true, false, false, true])
      } finally {
        lectura.mockRestore()
      }
    })
  })

  it('un gerente que lo tenía prendido no lo recibe, igual que hoy', async () => {
    const id = await persona({ organizaciones: [[a, 'MEMBER']], fichas: [[a1, 'MANAGER']] })
    await fila(id, a1, true)
    expect(await correoDe(id)).toBeNull()
  })

  it('suspendida, cerrada, demo, en alta y almacén: no salen, ni al dueño ni a quien las administra con la fila prendida', async () => {
    const org = await negocio()
    const tienda = await sucursal(org)
    const fuera = [
      await sucursal(org, { status: 'SUSPENDED', active: false }),
      await sucursal(org, { status: 'CLOSED', active: false }),
      await sucursal(org, { status: 'LIVE_DEMO' }),
      await sucursal(org, { status: 'ONBOARDING' }),
      await sucursal(org, { operationalRole: 'CEDIS' }),
    ]
    expect(await correoDe(await duena(org, tienda))).toEqual([tienda])

    const admin = await persona({ organizaciones: [[org, 'MEMBER']], fichas: fuera.map(v => [v, 'ADMIN']) })
    for (const v of fuera) await fila(admin, v, true)
    expect(await correoDe(admin)).toBeNull()
  })

  it('persona o ficha inactiva, y negocio que dejó: nada', async () => {
    const inactiva = await persona({ organizaciones: [[a, 'OWNER']], fichas: [[a1, 'OWNER']], active: false })
    const sinFicha = await persona({ organizaciones: [[a, 'OWNER']], fichas: [[a1, 'OWNER', false]] })
    const adminInactivo = await persona({ organizaciones: [[a, 'MEMBER']], fichas: [[a1, 'ADMIN', false]] })
    await fila(adminInactivo, a1, true)
    // Con su ficha viva y prendido: sólo lo detiene `Staff.active`.
    const adminDeBaja = await persona({ organizaciones: [[a, 'MEMBER']], fichas: [[a1, 'ADMIN']], active: false })
    await fila(adminDeBaja, a1, true)
    const seFue = await persona({
      organizaciones: [[a, 'OWNER', { isActive: false, leftAt: new Date() }]],
      fichas: [[a1, 'OWNER', false]],
    })
    for (const id of [inactiva, sinFicha, adminInactivo, adminDeBaja, seFue]) expect(await correoDe(id)).toBeNull()

    // Con la membresía dejada pero su ficha viva, sólo esa sucursal: lo mismo que ve en el panel.
    const soloFicha = await persona({ organizaciones: [[a, 'OWNER', { leftAt: new Date() }]], fichas: [[a1, 'OWNER']] })
    expect(await correoDe(soloFicha)).toEqual([a1])
  })

  it('un SUPERADMIN sin prenderlo no recibe las ventas de nadie', async () => {
    const id = await persona({
      organizaciones: [[a, 'OWNER']],
      fichas: [
        [a1, 'OWNER'],
        [b1, 'SUPERADMIN'],
      ],
    })
    expect(await correoDe(id)).toBeNull()
  })

  it.each(['la organización', 'una sola sucursal'])(
    'marca blanca en %s: no nace prendido en todo el negocio; quien lo prende, sí',
    async en => {
      const org = await negocio()
      const [v1, v2] = [await sucursal(org), await sucursal(org)]
      const moduleId = await marcaBlanca()
      if (en === 'la organización') await prisma.organizationModule.create({ data: { organizationId: org, moduleId, enabledBy: 'prueba' } })
      else await prisma.venueModule.create({ data: { venueId: v2, moduleId, enabledBy: 'prueba' } })

      const id = await duena(org, v1)
      // Otra dueña, sólo por su ficha en la sucursal SIN el módulo: el negocio sigue siendo de marca blanca.
      const porFicha = await persona({ fichas: [[v1, 'OWNER']] })
      expect(await correoDe(id)).toBeNull()
      expect(await correoDe(porFicha)).toBeNull()
      expect((await getAllUserPreferences(porFicha, v1)).find(p => p.type === RESUMEN)?.enabled).toBe(false)
      await fila(id, v1, true)
      expect(await correoDe(id)).toEqual([v1])
    },
  )

  it('apagarlo en una sucursal quita sólo ésa', async () => {
    const id = await duena(a, a1)
    await fila(id, a2, false)
    expect(await correoDe(id)).toEqual([a1, a3].sort())
  })

  it('para una sola sucursal: sólo ella, también a la dueña cuya ficha está en otra; de otro negocio, nada', async () => {
    const id = await duena(a, a1)
    expect(await correoDe(id, a2)).toEqual([a2])
    expect(await correoDe(id, b1)).toBeNull()
  })

  it('en orden por persona, y la falla de una se anota sin tumbar a las demás', async () => {
    const [una, otra] = [await duena(b, b1), await duena(b, b1)]
    const ids = (await destinatariosDelResumen()).map(d => d.staffId)
    expect(ids).toEqual([...ids].sort())

    const deVerdad = dueno.sucursalesDelDueno
    const espia = jest
      .spyOn(dueno, 'sucursalesDelDueno')
      .mockImplementation(id => (id === una ? Promise.reject(new Error('falla de prueba')) : deVerdad(id)))
    try {
      const conFalla = (await destinatariosDelResumen()).map(d => d.staffId)
      expect(conFalla).not.toContain(una)
      expect(conFalla).toContain(otra)
    } finally {
      espia.mockRestore()
    }
  })
})

describe('apagarResumenDiario', () => {
  it('de un toque, para todas sus sucursales y las que abra después; la segunda vez ya estaba; a nadie más le cambia', async () => {
    const org = await negocio()
    const [v1, v2] = [await sucursal(org), await sucursal(org)]
    const id = await duena(org, v1)
    const socia = await duena(org, v1)
    await fila(id, v1, true)
    await fila(socia, v1, true)

    expect(await apagarResumenDiario(id)).toEqual({ yaEstaba: false })
    expect(await apagarResumenDiario(id)).toEqual({ yaEstaba: true })
    const filas = await filasDe(id)
    expect(filas).toHaveLength(2)
    expect(filas).toEqual(
      expect.arrayContaining([
        { venueId: null, enabled: false, channels: ['EMAIL'] },
        { venueId: v1, enabled: false, channels: ['EMAIL'] },
      ]),
    )
    await sucursal(org)
    expect(await correoDe(id)).toBeNull()

    expect(await filasDe(socia)).toEqual([{ venueId: v1, enabled: true, channels: ['EMAIL'] }])
    expect(await correoDe(socia)).toEqual(expect.arrayContaining([v1, v2]))
  })

  it('se da de baja, lo prende en una sucursal y le llega de ésa; la segunda baja lo vuelve a apagar', async () => {
    const org = await negocio()
    const [v1] = [await sucursal(org), await sucursal(org)]
    const id = await duena(org, v1)
    await apagarResumenDiario(id)
    await updateNotificationPreferences(id, v1, RESUMEN, { enabled: true })
    expect(await correoDe(id)).toEqual([v1])
    expect(await apagarResumenDiario(id)).toEqual({ yaEstaba: false })
    expect(await correoDe(id)).toBeNull()
    expect((await filasDe(id)).filter(f => f.venueId === null)).toHaveLength(1)
  })

  it('cinco toques a la vez dejan una sola baja', async () => {
    const org = await negocio()
    const id = await duena(org, await sucursal(org))
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => apagarResumenDiario(id)))
    expect(respuestas.filter(r => !r.yaEstaba)).toHaveLength(1)
    expect(await filasDe(id)).toEqual([{ venueId: null, enabled: false, channels: ['EMAIL'] }])
  })
})

describe('el panel: leer y guardar la preferencia', () => {
  let org: string, v1: string, v2: string
  beforeAll(async () => {
    org = await negocio()
    ;[v1, v2] = [await sucursal(org), await sucursal(org)]
  })
  const enElPanel = async (staffId: string, venueId = v1) => {
    const filas = (await getAllUserPreferences(staffId, venueId)).filter(p => p.type === RESUMEN)
    expect(filas).toHaveLength(1)
    return filas[0]
  }

  it('dice lo mismo que va a pasar mañana, y leer no guarda nada', async () => {
    const id = await duena(org, v1)
    const deFabrica = await enElPanel(id)
    expect(deFabrica).toMatchObject({ enabled: true, channels: ['EMAIL'], staffId: id, venueId: v1 })
    expect(deFabrica).not.toHaveProperty('id')
    expect(await prisma.notificationPreference.count({ where: { staffId: id } })).toBe(0)

    await apagarResumenDiario(id)
    expect(await enElPanel(id)).toMatchObject({ enabled: false, channels: ['EMAIL'] })

    const admin = await persona({ organizaciones: [[org, 'MEMBER']], fichas: [[v1, 'ADMIN']] })
    expect(await enElPanel(admin)).toMatchObject({ enabled: false })
    const { id: idDeLaFila } = await fila(admin, v1, true, ['IN_APP'])
    expect(await enElPanel(admin)).toMatchObject({ id: idDeLaFila, enabled: true, channels: ['EMAIL'] })

    const sinCorreo = await duena(org, v1)
    await fila(sinCorreo, v1, true, [])
    expect(await enElPanel(sinCorreo)).toMatchObject({ enabled: true, channels: [] })
  })

  it('sin sucursal contesta sólo lo guardado, y los demás avisos salen como están', async () => {
    const id = await duena(org, v1)
    await fila(id, v1, true, ['IN_APP'], 'NEW_ORDER')
    expect((await getAllUserPreferences(id)).map(p => p.type)).toEqual(['NEW_ORDER'])
    expect((await getAllUserPreferences(id, v1)).find(p => p.type === 'NEW_ORDER')).toMatchObject({ enabled: true, channels: ['IN_APP'] })
  })

  const deUna = (id: string, c: { enabled?: boolean; channels?: NotificationChannel[] }) =>
    updateNotificationPreferences(id, v1, RESUMEN, c)
  const deVarias = (id: string, c: { enabled?: boolean; channels?: NotificationChannel[] }) =>
    updateManyNotificationPreferences(id, v1, [{ type: RESUMEN, ...c }])

  describe.each([
    ['de una', deUna],
    ['de varias', deVarias],
  ])('guardar %s', (_n, guardar) => {
    const admin = () => persona({ organizaciones: [[org, 'MEMBER']], fichas: [[v1, 'ADMIN']] })

    it.each([
      ['sin fila', null],
      ['sobre una apagada [IN_APP]', { enabled: false, channels: ['IN_APP'] }],
      ['sobre una sin canales', { enabled: true, channels: [] }],
    ])('prenderlo %s lo deja prendido con correo', async (_caso, previa) => {
      const id = await admin()
      if (previa) await fila(id, v1, previa.enabled, previa.channels as NotificationChannel[])
      await guardar(id, { enabled: true })
      expect(await filasDe(id)).toEqual([{ venueId: v1, enabled: true, channels: ['EMAIL'] }])
      expect(await correoDe(id)).toEqual([v1])
    })

    it('apagarlo no toca los canales', async () => {
      const id = await admin()
      await fila(id, v1, true, ['IN_APP'])
      await guardar(id, { enabled: false })
      expect(await filasDe(id)).toEqual([{ venueId: v1, enabled: false, channels: ['IN_APP'] }])
    })

    it('apagar y volver a prender «Correo» para todo: le vuelve a llegar', async () => {
      const id = await duena(org, v1)
      await guardar(id, { channels: [] })
      expect(await correoDe(id)).toEqual([v2])
      await guardar(id, { channels: ['EMAIL'] })
      expect(await correoDe(id)).toEqual([v1, v2].sort())
    })

    it('prender «Web» para todo no le regresa el correo a quien lo apagó', async () => {
      const id = await duena(org, v1)
      await guardar(id, { channels: [] })
      await guardar(id, { channels: ['IN_APP'] })
      expect(await correoDe(id)).toEqual([v2])
    })

    it('un cambio que sólo trae canales no lo prende: ni a quien se dio de baja ni a un administrador', async () => {
      const baja = await duena(org, v1)
      await apagarResumenDiario(baja)
      const nunca = await admin()
      for (const id of [baja, nunca]) {
        await guardar(id, { channels: ['EMAIL'] })
        expect(await correoDe(id)).toBeNull()
      }
    })
  })

  it('nadie manda avisos de este tipo: 400 y ninguna fila nueva; los otros dos siguen naciendo con correo', async () => {
    const id = await duena(org, v1)
    await expect(createNotification({ recipientId: id, venueId: v1, type: RESUMEN, title: 't', message: 'm' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Ese tipo de aviso lo reserva Avoqado; elige otro tipo.',
    })
    expect(await prisma.notificationPreference.count({ where: { staffId: id } })).toBe(0)
    expect(await prisma.notification.count({ where: { recipientId: id } })).toBe(0)

    for (const type of ['SUBSCRIPTION_CANCELLED', 'RESERVATION_ONLINE_TABLE'] as const) {
      await updateNotificationPreferences(id, v1, type, { enabled: true })
      expect(await filasDe(id, type)).toEqual([{ venueId: v1, enabled: true, channels: ['IN_APP', 'EMAIL'] }])
    }
  })
})
