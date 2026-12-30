/**
 * hz:e255fb63:D1 · «Entrar al panel (computadora)». Una sesión del panel sin la casilla no abre NINGUNA ruta del negocio (se piden todas, así
 * que una nueva entra sola a esta prueba) y conserva lo que es de la persona. La misma persona sigue cobrando en la caja y en la terminal.
 */
import type { Server } from 'http'
import request from 'supertest'
import { OrgRole, StaffRole } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { generateAccessToken as firmarTerminal } from '@/security'
import { PERMISO_ENTRAR_AL_PANEL } from '@/lib/permisosSinPrender'
import { PERMISOS_SIN_PRENDER } from '@/lib/permissions'
import { socketAuthenticationMiddleware } from '@/communication/sockets/middleware/authentication.middleware'
import type { AuthenticatedSocket } from '@/communication/sockets/types'
import { assignPermissionSet } from '@/services/dashboard/team.dashboard.service'
import { DEFAULT_PERMISSIONS } from '@/lib/permissions'
import { panelEnSucursales, primeraConPanel, puestoSinPanel } from '@/services/access/accesoAlPanel'
import { resolveScope } from '@/mcp/scope'
import prisma from '@/utils/prismaClient'

jest.setTimeout(300_000)

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const antes = process.env.PANEL_SE_PUEDE_QUITAR
let server: Server
let orgId: string
let centro: string
let norte: string
const personas: Record<string, string> = {}

const { CASHIER, MANAGER, OWNER, ADMIN } = StaffRole
async function persona(
  nombre: string,
  fichas: { venueId: string; role: StaffRole; permissionSetId?: string }[],
  org: OrgRole = OrgRole.MEMBER,
) {
  const p = await prisma.staff.create({
    data: {
      email: `${nombre}-${RUN}@x.test`,
      firstName: nombre,
      lastName: 'Prueba',
      emailVerified: true,
      organizations: { create: { organizationId: orgId, role: org, isPrimary: true, isActive: true } },
      venues: { create: fichas.map(f => ({ ...f, active: true })) },
    },
  })
  return (personas[nombre] = p.id)
}
const delPanel = (quien: string, role: StaffRole, venueId = centro) => generateAccessToken(personas[quien], orgId, venueId, role)
const guardarPuesto = (venueId: string, role: StaffRole, exactPermissions: string[]) =>
  prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId, role } },
    create: { venueId, role, exactPermissions, modifiedBy: personas.duena },
    update: { exactPermissions, fabricaConContacto: false },
  })
const pedir = (token: string, ruta: string, headers: Record<string, string> = {}) =>
  request(server)
    .get(`/api/v1${ruta}`)
    .set({ Authorization: `Bearer ${token}`, ...headers })
const SIN_PANEL = (venueId: string | null) => ({ code: 'PANEL_SIN_ACCESO', venueId })

beforeAll(async () => {
  process.env.PANEL_SE_PUEDE_QUITAR = '1'
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  const org = await prisma.organization.create({ data: { name: RUN, email: `o-${RUN}@x.test`, phone: '5500000000', seatCapExempt: true } })
  orgId = org.id
  const sucursal = async (n: string) =>
    (
      await prisma.venue.create({
        data: {
          organizationId: orgId,
          name: `${n} ${RUN}`,
          slug: `${n}-${RUN}`,
          status: 'ACTIVE',
          seatCapExempt: true,
          timezone: 'America/Mexico_City',
        },
      })
    ).id
  centro = await sucursal('centro')
  norte = await sucursal('norte')
  await persona('duena', [{ venueId: centro, role: CASHIER }], OrgRole.OWNER)
  await persona('cajera', [{ venueId: centro, role: CASHIER }])
  await persona('gerente', [{ venueId: centro, role: MANAGER }])
  await persona('dos', [
    { venueId: centro, role: CASHIER },
    { venueId: norte, role: CASHIER },
  ])
  await guardarPuesto(norte, CASHIER, [...DEFAULT_PERMISSIONS[CASHIER], PERMISO_ENTRAR_AL_PANEL])
})

afterAll(async () => {
  if (antes === undefined) delete process.env.PANEL_SE_PUEDE_QUITAR
  else process.env.PANEL_SE_PUEDE_QUITAR = antes
  await new Promise<void>(listo => server.close(() => listo()))
  if (!orgId) return
  const venues = { venueId: { in: [centro, norte] } }
  await prisma.activityLog.deleteMany({ where: venues })
  await prisma.staffVenue.deleteMany({ where: venues })
  await prisma.permissionSet.deleteMany({ where: venues })
  await prisma.venueRolePermission.deleteMany({ where: venues })
  await prisma.session.deleteMany({ where: { staffId: { in: Object.values(personas) } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: Object.values(personas) } } })
  await prisma.organization.delete({ where: { id: orgId } })
})

describe('quién entra', () => {
  it('🔴 la cajera no abre el panel de su sucursal y conserva su sesión y lo que es suyo', async () => {
    const t = delPanel('cajera', CASHIER)
    const r = await pedir(t, `/dashboard/venues/${centro}/orders`)
    expect([r.status, r.body.code, r.body.venueId]).toEqual([403, 'PANEL_SIN_ACCESO', centro])
    expect(r.headers['set-cookie']).toBeUndefined()
    // Lo que no dice sucursal: no entra a ninguna.
    expect((await pedir(t, '/dashboard/notifications')).body).toMatchObject(SIN_PANEL(null))
    expect((await pedir(t, `/me/access?venueId=${centro}`)).body).toMatchObject(SIN_PANEL(centro))
    const estado = await request(server).get('/api/v1/dashboard/auth/status').set('Cookie', `accessToken=${t}`)
    expect(estado.body).toMatchObject({ authenticated: true, user: { venues: [{ id: centro, panel: false }] } })
    expect((await pedir(t, '/me/support-whatsapp/link')).body?.code).not.toBe('PANEL_SIN_ACCESO')
  })

  it('cambia su teléfono y su PIN, que son suyos, sin entrar al panel', async () => {
    const cambiar = (body: object) =>
      request(server)
        .patch(`/api/v1/dashboard/${centro}/account`)
        .set({ Authorization: `Bearer ${delPanel('cajera', CASHIER)}`, 'x-venue-id': centro })
        .send(body)
    expect((await cambiar({ phone: '5500000001', pin: '7306' })).status).toBe(200)
    const ficha = await prisma.staffVenue.findFirstOrThrow({
      where: { staffId: personas.cajera },
      select: { pin: true, staff: { select: { phone: true } } },
    })
    expect([ficha.pin, ficha.staff.phone]).toEqual(['7306', '5500000001'])
  })

  it('🔴 con dos sucursales, cada una con su decisión, sin importar en cuál se quedó la sesión', async () => {
    const t = delPanel('dos', CASHIER, centro)
    expect((await pedir(t, `/me/access?venueId=${norte}`)).status).toBe(200)
    expect((await pedir(t, '/dashboard/notifications', { 'x-venue-id': norte })).status).toBe(200)
    expect((await pedir(t, '/dashboard/notifications')).status).toBe(200) // no dice cuál: entra a una
    expect((await pedir(t, `/me/access?venueId=${centro}`)).body).toMatchObject(SIN_PANEL(centro))
    expect((await pedir(t, '/dashboard/notifications', { 'x-venue-id': centro })).body).toMatchObject(SIN_PANEL(centro))

    const cambiar = (venueId: string) =>
      request(server).post('/api/v1/dashboard/auth/switch-venue').set('Authorization', `Bearer ${t}`).send({ venueId })
    expect((await cambiar(norte)).status).toBe(200)
    const no = await cambiar(centro)
    expect([no.status, no.body.code, no.headers['set-cookie']]).toEqual([403, 'PANEL_SIN_ACCESO', undefined])

    const fichas = [{ venueId: centro }, { venueId: norte }]
    expect(await primeraConPanel(personas.dos, fichas)).toEqual({ venueId: norte })
    expect(await primeraConPanel(personas.cajera, fichas.slice(0, 1))).toEqual({ venueId: centro })
  })

  it('el correo de invitación sabe si el puesto entra: de fábrica y con lo que el negocio guardó', async () => {
    const quienes = [
      [centro, CASHIER, true],
      [norte, CASHIER, false],
      [centro, MANAGER, false],
      [centro, ADMIN, false],
    ] as const
    for (const [venueId, role, sin] of quienes) expect([role, await puestoSinPanel(venueId, role)]).toEqual([role, sin])
  })

  it('🔴 la dueña de la organización entra a todas aunque ahí tenga ficha de cajera o ninguna', async () => {
    const t = delPanel('duena', CASHIER)
    for (const v of [centro, norte]) expect((await pedir(t, `/me/access?venueId=${v}`)).body.role).toBe(OWNER)
    expect([...(await panelEnSucursales(personas.duena, [centro, norte])).values()]).toEqual([true, true])
  })

  it('la gerente entra de fábrica; en cuanto el dueño se lo quita, su siguiente petición no pasa, y al regresárselo vuelve', async () => {
    const t = delPanel('gerente', MANAGER)
    const abre = async () => (await pedir(t, `/me/access?venueId=${centro}`)).status
    expect(await abre()).toBe(200)
    await guardarPuesto(centro, MANAGER, DEFAULT_PERMISSIONS[MANAGER])
    expect(await abre()).toBe(403)
    await guardarPuesto(centro, MANAGER, [...DEFAULT_PERMISSIONS[MANAGER], PERMISO_ENTRAR_AL_PANEL])
    expect(await abre()).toBe(200)
    await prisma.venueRolePermission.delete({ where: { venueId_role: { venueId: centro, role: MANAGER } } })
  })

  it('un Conjunto manda sobre el puesto, menos en el administrador y el dueño', async () => {
    const conjunto = await prisma.permissionSet.create({
      data: { venueId: centro, name: 'Sin panel', permissions: ['menu:read'], createdBy: personas.duena },
    })
    await persona('gerenteConConjunto', [{ venueId: centro, role: MANAGER, permissionSetId: conjunto.id }])
    await persona('adminConConjunto', [{ venueId: centro, role: ADMIN, permissionSetId: conjunto.id }])
    const de = async (q: string) => (await panelEnSucursales(personas[q], [centro])).get(centro)
    expect(await de('gerenteConConjunto')).toBe(false)
    expect(await de('adminConConjunto')).toBe(true)
  })

  it('quien no es del equipo de la sucursal recibe la respuesta de siempre, no ésta', async () => {
    const r = await pedir(delPanel('cajera', CASHIER), `/dashboard/venues/${norte}/orders`)
    expect([r.status, r.body.code]).toEqual([403, expect.not.stringMatching('PANEL_SIN_ACCESO')])
  })
})

it('🔴 la misma cajera sigue trabajando con la sesión de la caja y la de la terminal, también en rutas del panel', async () => {
  const caja = generateAccessToken(personas.cajera, orgId, centro, CASHIER, undefined, { pos: true })
  const terminal = firmarTerminal({ userId: personas.cajera, orgId, venueId: centro, role: CASHIER } as never)
  for (const t of [caja, terminal])
    for (const ruta of [`/me/access?venueId=${centro}`, `/mobile/venues/${centro}/orders`, `/dashboard/venues/${centro}/orders`]) {
      const r = await pedir(t, ruta)
      expect([ruta, r.status]).toEqual([ruta, 200])
    }
})

it('🔴 los avisos en vivo del panel siguen la misma decisión; los de la caja y la terminal, no', async () => {
  const conectar = async (token: string, venueId = centro) => {
    const socket = {
      id: 's1',
      connected: false,
      handshake: { headers: {}, auth: { token, venueId }, query: {}, address: '127.0.0.1' },
      on: () => socket,
      disconnect: () => undefined,
    } as unknown as AuthenticatedSocket
    const next = jest.fn()
    await socketAuthenticationMiddleware(socket, next)
    return (next.mock.calls[0]?.[0] as Error | undefined)?.message ?? 'conectado'
  }
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'Date', 'performance'] }) // la revalidación de cada 10 min no se queda viva
  try {
    expect(await conectar(delPanel('cajera', CASHIER))).toBe('PANEL_SIN_ACCESO')
    expect(await conectar(delPanel('dos', CASHIER, centro), norte)).toBe('conectado')
    expect(await conectar(delPanel('duena', CASHIER))).toBe('conectado')
    expect(await conectar(generateAccessToken(personas.cajera, orgId, centro, CASHIER, undefined, { pos: true }))).toBe('conectado')
    expect(await conectar(firmarTerminal({ userId: personas.cajera, orgId, venueId: centro, role: CASHIER } as never))).toBe('conectado')
  } finally {
    jest.useRealTimers()
  }
})

it('un Conjunto que ya trae los permisos sin prender se puede asignar (regreso de versión)', async () => {
  const conjunto = await prisma.permissionSet.create({
    data: { venueId: centro, name: 'Con los dos', permissions: ['menu:read', ...PERMISOS_SIN_PRENDER], createdBy: personas.duena },
  })
  const ficha = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: personas.gerente, venueId: centro } })
  await assignPermissionSet(centro, ficha.id, conjunto.id, OWNER, personas.duena)
  expect((await prisma.staffVenue.findUniqueOrThrow({ where: { id: ficha.id } })).permissionSetId).toBe(conjunto.id)
})

it('el asistente conectado (MCP) sólo ve las sucursales a cuyo panel entra', async () => {
  // `sinPanel`: `list_my_venues` lo dice, para que «no tienes sucursales» no parezca una falla.
  expect(await resolveScope(personas.cajera, orgId)).toMatchObject({ allowedVenueIds: [], sinPanel: 1 })
  expect(await resolveScope(personas.dos, orgId)).toMatchObject({ allowedVenueIds: [norte], sinPanel: 1 })
  const duena = await resolveScope(personas.duena, orgId)
  expect([duena.allowedVenueIds.sort(), duena.sinPanel]).toEqual([[centro, norte].sort(), undefined])
})

it('apagado, nada cambia: ni una petición, ni el estado de sesión', async () => {
  process.env.PANEL_SE_PUEDE_QUITAR = '0'
  try {
    const t = delPanel('cajera', CASHIER)
    expect((await pedir(t, `/dashboard/venues/${centro}/orders`)).status).toBe(200)
    const estado = await request(server).get('/api/v1/dashboard/auth/status').set('Cookie', `accessToken=${t}`)
    expect(estado.body.user.venues[0]).not.toHaveProperty('panel')
  } finally {
    process.env.PANEL_SE_PUEDE_QUITAR = '1'
  }
})

type Capa = {
  regexp: RegExp & { fast_slash?: boolean }
  keys: { name: string }[]
  handle: { stack?: Capa[] }
  route?: { path: string | string[]; methods: Record<string, boolean> }
}
/** Todas las rutas de la app con su método y sus `:parámetros`. */
function todas(pila: Capa[], base = ''): [string, string][] {
  return pila.flatMap(capa => {
    if (capa.route) {
      const { path, methods } = capa.route
      return Object.keys(methods).flatMap(m => [path].flat().map(p => [m, base + p] as [string, string]))
    }
    if (!capa.handle.stack) return []
    let i = 0
    const montado = capa.regexp.fast_slash
      ? ''
      : capa.regexp.source
          .replace('\\/?(?=\\/|$)', '')
          .replace(/^\^/, '')
          .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${capa.keys[i++].name}`)
          .replace(/\\\//g, '/')
          .replace(/\\(.)/g, '$1')
    return todas(capa.handle.stack, base + montado)
  })
}

it('🔴 ninguna ruta del personal, leída o escrita, le contesta a una sesión del panel sin la casilla', async () => {
  const rutas = todas((app as any)._router.stack).filter(
    ([m, r]) =>
      m !== '_all' && /^\/api\/v1\/(dashboard|organizations|me|mobile|tpv|delivery-channels|integrations)\//.test(r) && !/stream/.test(r),
  )
  expect(rutas.length).toBeGreaterThan(1000)
  const t = delPanel('cajera', CASHIER)
  const otras: Record<string, string[]> = {}
  for (const [m, ruta] of rutas) {
    const url = ruta
      .replace(/:venueId(\([^)]*\))?/g, centro)
      .replace(/:orgId(\([^)]*\))?/g, orgId)
      .replace(/:[A-Za-z0-9_]+(\([^)]*\))?\??/g, 'x')
    const agente = request(server) as any
    const r = await agente[m](url)
      .set({
        Authorization: `Bearer ${t}`,
        'X-Forwarded-For': `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
      })
      .send(m === 'get' ? undefined : {})
      .timeout(15_000)
      .catch((e: unknown) => ({ status: 0, body: { code: String(e) } }))
    if (r.body?.code !== 'PANEL_SIN_ACCESO') (otras[`${r.status}`] ??= []).push(`${m} ${ruta}`)
  }
  if (process.env.VER_RUTAS) require('fs').writeFileSync(process.env.VER_RUTAS, JSON.stringify(otras, null, 1))
  // Sólo lo que es de la persona o no pide sesión: entrar, salir, ver en qué sesión está.
  expect(Object.entries(otras).flatMap(([s, l]) => (Number(s) >= 200 && Number(s) < 300 ? l : []))).toEqual(
    expect.arrayContaining(['get /api/v1/dashboard/auth/status', 'post /api/v1/dashboard/auth/logout']),
  )
  const PERSONALES = /^\w+ \/api\/v1\/(dashboard\/(auth\/|impersonation\/|:venueId\/account$)|mobile\/auth\/)/
  expect((otras['200'] ?? []).concat(otras['201'] ?? [], otras['204'] ?? []).filter(r => !PERSONALES.test(r))).toEqual([])
})
