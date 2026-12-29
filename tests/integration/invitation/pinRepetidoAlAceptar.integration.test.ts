/**
 * hz:8747f06c:D1 — el PIN repetido se contesta al final, con todo lo demás ya revisado, contra Postgres real.
 *
 * La regla: si falta algo o está mal, se contesta eso, igual con un PIN repetido que con uno libre. Con todo bien, el repetido da
 * 409 sin guardar nada y el libre gasta la invitación.
 */
import bcrypt from 'bcryptjs'
import { StaffRole } from '@prisma/client'
import prisma from '../../../src/utils/prismaClient'
import { acceptInvitation } from '../../../src/services/invitation.service'

const sufijo = `pinrep${Date.now()}`
const BUENA = 'Zorro-verde-42'
const DE_ACTIVA = '4821'
const DE_APAGADA = '4822'
const LIBRE = '9090'
const REPETIDO = { status: 409, message: 'PIN no disponible. Por favor, elige otro diferente.' }
let orgId: string
let venueId: string
let invitador: string
let hash: string

async function sucursal(nombre: string) {
  const v = await prisma.venue.create({
    data: {
      name: `Sucursal ${nombre} ${sufijo}`,
      slug: `${nombre}-${sufijo}`,
      organizationId: orgId,
      address: 'x',
      city: 'CDMX',
      country: 'Mexico',
      timezone: 'America/Mexico_City',
      currency: 'MXN',
      status: 'ACTIVE',
    },
  })
  return v.id
}
const correo = (nombre: string) => `${nombre}-${sufijo}@test.mx`
const persona = (nombre: string, extra: Record<string, unknown> = {}) =>
  prisma.staff.create({
    data: { email: correo(nombre), firstName: nombre, lastName: 'Prueba', emailVerified: true, password: hash, ...extra },
  })
const ficha = (staffId: string, pin: string | null, active = true) =>
  prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.WAITER, pin, active } })
async function invitar(nombre: string) {
  const inv = await prisma.invitation.create({
    data: {
      email: correo(nombre),
      role: StaffRole.WAITER,
      organizationId: orgId,
      venueId,
      invitedById: invitador,
      requirePin: true,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  })
  return inv.token
}
/** Lo que se le contesta a quien acepta: 200, o el código y el texto del rechazo. */
const respuesta = (...a: Parameters<typeof acceptInvitation>) =>
  acceptInvitation(...a).then(
    () => ({ status: 200, message: '' }),
    e => ({ status: e.statusCode as number, message: e.message as string }),
  )
const estado = async (token: string) => (await prisma.invitation.findFirstOrThrow({ where: { token } })).status
const pinDe = async (staffId: string) =>
  (await prisma.staffVenue.findFirst({ where: { staffId, venueId }, select: { pin: true, active: true } })) ?? null

beforeAll(async () => {
  hash = await bcrypt.hash(BUENA, 4)
  const o = await prisma.organization.create({
    data: { name: `Org ${sufijo}`, email: `org-${sufijo}@test.mx`, phone: '5555555555', seatCapExempt: true },
  })
  orgId = o.id
  venueId = await sucursal('esta')
  invitador = (await persona('invitador')).id
  await ficha((await persona('activa')).id, DE_ACTIVA)
  await ficha((await persona('apagada')).id, DE_APAGADA, false)
})

afterAll(async () => {
  if (!orgId) return
  const ids = (await prisma.staff.findMany({ where: { email: { endsWith: `-${sufijo}@test.mx` } }, select: { id: true } })).map(s => s.id)
  await prisma.invitation.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: ids } } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('con algo mal, se contesta eso: igual con un PIN repetido que con uno libre', () => {
  const casos: [string, () => Promise<Parameters<typeof acceptInvitation>>, number][] = [
    ['persona nueva sin nombre ni contraseña', async () => [await invitar('nueva-vacia'), {}], 400],
    ['persona nueva sin apellido', async () => [await invitar('nueva-coja'), { firstName: 'Ana', password: BUENA }], 400],
    [
      'persona nueva con una contraseña que no se permite',
      async () => [await invitar('nueva-facil'), { firstName: 'Ana', lastName: 'López', password: '12345678' }],
      400,
    ],
    [
      'cuenta con contraseña que no la manda',
      async () => {
        await persona('con-clave')
        return [await invitar('con-clave'), {}]
      },
      400,
    ],
    [
      'cuenta sin contraseña y sin su sesión',
      async () => {
        await persona('de-google', { password: null, googleId: `g-${sufijo}`, lastLoginAt: new Date() })
        return [await invitar('de-google'), { password: BUENA }]
      },
      401,
    ],
  ]
  it.each(casos)('%s', async (_nombre, preparar, status) => {
    const [token, datos] = await preparar()
    const libre = await respuesta(token, { ...datos, pin: LIBRE })
    expect(libre.status).toBe(status)
    expect(libre.message).not.toContain('PIN')
    expect(await respuesta(token, { ...datos, pin: DE_ACTIVA })).toEqual(libre)
    expect(await respuesta(token, { ...datos, pin: DE_APAGADA })).toEqual(libre)
    expect(await estado(token)).toBe('PENDING')
  })
})

describe('con todo bien', () => {
  it('persona nueva: el repetido (de alguien activo o apagado) da 409 sin guardar nada; el libre entra y gasta la invitación', async () => {
    const token = await invitar('nueva')
    const datos = { firstName: 'Ana', lastName: 'López', password: BUENA }
    expect(await respuesta(token, { ...datos, pin: DE_ACTIVA })).toEqual(REPETIDO)
    expect(await respuesta(token, { ...datos, pin: DE_APAGADA })).toEqual(REPETIDO)
    expect(await prisma.staff.findUnique({ where: { email: correo('nueva') } })).toBeNull()
    expect(await estado(token)).toBe('PENDING')

    expect((await respuesta(token, { ...datos, pin: LIBRE })).status).toBe(200)
    const nueva = await prisma.staff.findUniqueOrThrow({ where: { email: correo('nueva') } })
    expect(await pinDe(nueva.id)).toEqual({ pin: LIBRE, active: true })
    expect(await estado(token)).toBe('ACCEPTED')
    // Ya gastada: otro PIN ni se mira, y el suyo no cambia.
    expect((await respuesta(token, { ...datos, pin: DE_ACTIVA })).status).toBe(200)
    expect(await pinDe(nueva.id)).toEqual({ pin: LIBRE, active: true })
  })

  it('persona con cuenta: puede volver a poner su propio PIN; el de otra persona da 409 y su ficha no cambia', async () => {
    const quien = await persona('regresa')
    await ficha(quien.id, '7777', false)
    const token = await invitar('regresa')
    expect(await respuesta(token, { password: BUENA, pin: DE_ACTIVA })).toEqual(REPETIDO)
    expect(await pinDe(quien.id)).toEqual({ pin: '7777', active: false })
    expect((await respuesta(token, { password: BUENA, pin: '7777' })).status).toBe(200)
    expect(await pinDe(quien.id)).toEqual({ pin: '7777', active: true })
  })

  it('el PIN de alguien de OTRA sucursal está libre en ésta', async () => {
    const otra = await sucursal('otra')
    const alla = await persona('de-otra')
    await prisma.staffVenue.create({ data: { staffId: alla.id, venueId: otra, role: StaffRole.WAITER, pin: '5151' } })
    const token = await invitar('misma-clave')
    expect((await respuesta(token, { firstName: 'Ana', lastName: 'López', password: BUENA, pin: '5151' })).status).toBe(200)
    expect(await prisma.staffVenue.count({ where: { pin: '5151', venueId: { in: [venueId, otra] } } })).toBe(2)
  })

  it('dos personas nuevas mandan el mismo PIN a la vez: entra una y la otra recibe el 409', async () => {
    const datos = { firstName: 'Ana', lastName: 'López', password: BUENA, pin: '6060' }
    const [a, b] = [await invitar('a-la-vez-1'), await invitar('a-la-vez-2')]
    const dos = await Promise.all([respuesta(a, datos), respuesta(b, datos)])
    expect(dos.map(r => r.status).sort()).toEqual([200, 409])
    expect(dos.find(r => r.status === 409)).toEqual(REPETIDO)
    expect(await prisma.staffVenue.count({ where: { venueId, pin: '6060' } })).toBe(1)
  })
})
