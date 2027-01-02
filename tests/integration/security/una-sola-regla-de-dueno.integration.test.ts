/**
 * «¿Es dueña de este negocio?» se contesta igual en TODAS las puertas — contra Postgres real (hz:0817eb11:D2).
 *
 * Cada persona de la tabla pasa por cada puerta. Dueña del NEGOCIO (`StaffOrganization` OWNER vigente) manda en todas sus sucursales, tenga
 * ahí el puesto que tenga. Dueña de UNA sucursal (ficha OWNER y miembro de la organización) manda sólo en ésa (founder, 2-ene-2027: «cada
 * quien ve sólo lo suyo»). Una puerta nueva que decida «dueña» se agrega aquí.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern una-sola-regla-de-dueno --ci
 */
import type { Request, Response } from 'express'
import { OrgRole, StaffRole } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { generateAccessToken } from '@/jwt.service'
import { checkOwnerAccess } from '@/middlewares/checkOwnerAccess.middleware'
import { resolveUserRoleForVenue } from '@/middlewares/checkPermission.middleware'
import { requireOrgOwner as puedeLeerAjustes } from '@/routes/dashboard/organizationConfig.routes'
import { requireOrgOwner as puedeCambiarElNegocio } from '@/routes/dashboard/organizationDashboard.routes'
import { getUserAccess } from '@/services/access/access.service'
import { esDuenoDeLaOrgEnSuSesion } from '@/services/access/duenoDeEstaOrganizacion'
import { rolVigente } from '@/services/access/rolVigente'
import { switchVenueForStaff } from '@/services/dashboard/auth.service'
import { sucursalesDelDueno } from '@/services/negocios/sucursalesDelDueno'
import { esDuenoDeLaOrganizacion, userHasVenueAccess } from '@/services/staffOrganization.service'
import prisma from '@/utils/prismaClient'

const sufijo = `regla-${Date.now()}`
let seq = 0
const unico = (n: string) => `${n}-${++seq}-${sufijo}`

const orgs: string[] = []
let negocio: string
let otroNegocio: string
/** Las tres del negocio que se prueba. Todas las fichas de la tabla están en la primera, «centro». */
let centro: string, norte: string, sur: string
let ajena: string

async function crearNegocio(): Promise<string> {
  const name = unico('org')
  const { id } = await prisma.organization.create({
    data: { name, email: `${name}@example.test`, phone: '0000000000', onboardingCompletedAt: new Date() },
    select: { id: true },
  })
  orgs.push(id)
  return id
}
async function crearSucursal(organizationId: string): Promise<string> {
  const name = unico('v')
  return (await prisma.venue.create({ data: { name, slug: name, organizationId, status: 'ACTIVE' }, select: { id: true } })).id
}

interface Caso {
  /** Su registro en el negocio; `null` = no tiene. */
  membresia: { role: OrgRole; isActive?: boolean; leftAt?: Date } | null
  /** Su puesto en «centro»; `null` = sin ficha. */
  puesto: StaffRole | null
  /** Dueña de OTRO negocio, con su ficha allá. */
  duenaEnOtro?: boolean
  esperado: { centro: StaffRole | null; lasDemas: StaffRole | null; delNegocio: boolean }
}

const { OWNER, MANAGER, WAITER } = StaffRole
const DUENA = { centro: OWNER, lasDemas: OWNER, delNegocio: true }
const SOLO = (puesto: StaffRole | null) => ({ centro: puesto, lasDemas: null, delNegocio: false })

const CASOS: [string, Caso][] = [
  ['dueña del negocio, con su ficha de Propietario', { membresia: { role: 'OWNER' }, puesto: OWNER, esperado: DUENA }],
  ['dueña del negocio con ficha de gerente', { membresia: { role: 'OWNER' }, puesto: MANAGER, esperado: DUENA }],
  [
    'dueña del negocio sin ficha en él, y dueña de otro',
    { membresia: { role: 'OWNER' }, puesto: null, duenaEnOtro: true, esperado: DUENA },
  ],
  ['🔴 dueña de UNA sucursal: sólo la suya', { membresia: { role: 'MEMBER' }, puesto: OWNER, esperado: SOLO(OWNER) }],
  ['🔴 dueña de UNA sucursal, sin registro en el negocio', { membresia: null, puesto: OWNER, esperado: SOLO(OWNER) }],
  ['dueña de otro negocio y mesera aquí', { membresia: { role: 'MEMBER' }, puesto: WAITER, duenaEnOtro: true, esperado: SOLO(WAITER) }],
  ['gerente', { membresia: { role: 'MEMBER' }, puesto: MANAGER, esperado: SOLO(MANAGER) }],
  [
    'dueña que ya se fue: su registro quedó apagado',
    { membresia: { role: 'OWNER', isActive: false, leftAt: new Date() }, puesto: null, duenaEnOtro: true, esperado: SOLO(null) },
  ],
]

beforeAll(async () => {
  negocio = await crearNegocio()
  otroNegocio = await crearNegocio()
  ;[centro, norte, sur] = [await crearSucursal(negocio), await crearSucursal(negocio), await crearSucursal(negocio)]
  ajena = await crearSucursal(otroNegocio)
})

afterAll(async () => {
  if (orgs.length) {
    const suyos = { staff: { email: { endsWith: `${sufijo}@example.test` } } }
    await prisma.session.deleteMany({ where: suyos })
    await prisma.staff.deleteMany({ where: suyos.staff })
    await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  }
  await prisma.$disconnect()
})

async function crearPersona({ membresia, puesto, duenaEnOtro }: Caso): Promise<string> {
  const { id } = await prisma.staff.create({
    data: {
      email: `${unico('p')}@example.test`,
      firstName: 'Persona',
      lastName: 'Prueba',
      emailVerified: true,
      organizations: {
        create: [
          ...(membresia ? [{ organizationId: negocio, isPrimary: !duenaEnOtro, ...membresia }] : []),
          ...(duenaEnOtro ? [{ organizationId: otroNegocio, role: OrgRole.OWNER, isPrimary: true }] : []),
        ],
      },
      venues: {
        create: [
          ...(puesto ? [{ venueId: centro, role: puesto }] : []),
          ...(duenaEnOtro ? [{ venueId: ajena, role: StaffRole.OWNER }] : []),
        ],
      },
    },
    select: { id: true },
  })
  return id
}

/** Corre la puerta REAL con una sesión del panel y dice si dejó pasar. */
async function pasa(puerta: (req: Request, res: Response, next: (e?: unknown) => void) => unknown, staffId: string): Promise<boolean> {
  let paso = false
  const res = { status: () => res, json: () => res } as unknown as Response
  // Su sesión está en una sucursal de este negocio y dice el puesto MÁS bajo: la puerta tiene que leer la base.
  const authContext = { userId: staffId, orgId: negocio, venueId: centro, role: StaffRole.VIEWER }
  await puerta({ authContext, params: { orgId: negocio } } as unknown as Request, res, e => {
    if (e) throw e
    paso = true
  })
  return paso
}

const nulo = (): null => null
const puestoDelToken = (r: { accessToken: string }) => (jwt.decode(r.accessToken) as { role: StaffRole }).role

/** Las puertas que deciden el puesto en UNA sucursal. */
const PUERTAS_DE_SUCURSAL: [string, (staffId: string, venueId: string) => Promise<StaffRole | null>][] = [
  ['cada permiso (checkPermission)', async (userId, targetVenueId) => (await resolveUserRoleForVenue({ userId, targetVenueId })).role],
  ['lo que puede hacer (getUserAccess)', (userId, venueId) => getUserAccess(userId, venueId).then(a => a.role, nulo)],
  ['el puesto vigente (rolVigente)', (userId, venueId) => rolVigente({ userId, venueId, orgId: negocio, role: StaffRole.VIEWER })],
  ['cambiar de sucursal', (userId, venueId) => switchVenueForStaff(userId, negocio, venueId).then(puestoDelToken, nulo)],
]

/** Las que deciden si es dueña de TODO el negocio. */
const PUERTAS_DEL_NEGOCIO: [string, (staffId: string) => Promise<boolean>][] = [
  ['la regla (esDuenoDeLaOrganizacion)', staffId => esDuenoDeLaOrganizacion(staffId, negocio)],
  ['cobros, KYC y ajustes (esDuenoDeLaOrgEnSuSesion)', staffId => esDuenoDeLaOrgEnSuSesion({ userId: staffId, venueId: centro }, negocio)],
  ['ver las pantallas del negocio (checkOwnerAccess)', staffId => pasa(checkOwnerAccess, staffId)],
  ['leer los ajustes del negocio', staffId => pasa(puedeLeerAjustes, staffId)],
  ['cambiar el negocio', staffId => pasa(puedeCambiarElNegocio, staffId)],
]

async function estadoDeSesion(staffId: string) {
  const json = jest.fn()
  const res = { json, status: () => res, cookie: () => res, clearCookie: () => res, setHeader: () => res } as unknown as Response
  const accessToken = generateAccessToken(staffId, negocio, centro, StaffRole.VIEWER)
  await getAuthStatus({ cookies: { accessToken }, headers: {} } as unknown as Request, res)
  return json.mock.calls[0][0]
}

describe.each(CASOS)('%s', (_nombre, caso) => {
  let staffId: string
  const { esperado } = caso
  beforeAll(async () => {
    staffId = await crearPersona(caso)
  })

  it.each(PUERTAS_DE_SUCURSAL)('%s', async (_puerta, puesto) => {
    expect({ centro: await puesto(staffId, centro), norte: await puesto(staffId, norte), sur: await puesto(staffId, sur) }).toEqual({
      centro: esperado.centro,
      norte: esperado.lasDemas,
      sur: esperado.lasDemas,
    })
  })

  it('entra a una sucursal (userHasVenueAccess)', async () => {
    expect([await userHasVenueAccess(staffId, centro), await userHasVenueAccess(staffId, sur)]).toEqual([
      esperado.centro !== null,
      esperado.lasDemas !== null,
    ])
  })

  it.each(PUERTAS_DEL_NEGOCIO)('%s', async (_puerta, esDuena) => {
    expect(await esDuena(staffId)).toBe(esperado.delNegocio)
  })

  it('sus sucursales de dueña, y a qué negocio entra', async () => {
    const suyas = (await sucursalesDelDueno(staffId)).filter(s => s.organizationId === negocio).map(s => s.id)
    const deDuena = esperado.delNegocio ? [centro, norte, sur] : esperado.centro === OWNER ? [centro] : []
    expect(suyas.sort()).toEqual(deDuena.sort())
  })

  it('lo que le sale en el selector del panel, con su puesto', async () => {
    const { user } = await estadoDeSesion(staffId)
    const enEste = (user.venues as { id: string; role: StaffRole; organizationId: string }[]).filter(v => v.organizationId === negocio)
    const salen = { centro: esperado.centro, norte: esperado.lasDemas, sur: esperado.lasDemas }
    const puestoEn = (id: string) => enEste.find(v => v.id === id)?.role ?? null
    expect({ centro: puestoEn(centro), norte: puestoEn(norte), sur: puestoEn(sur) }).toEqual(salen)
    // El puesto de la sesión: dueña si lo es de algo, de aquí o de su otro negocio, y si no, no.
    expect(user.role === OWNER).toBe(esperado.centro === OWNER || !!caso.duenaEnOtro)
  })
})
