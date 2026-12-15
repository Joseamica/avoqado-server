/**
 * hz:c2c36bfb:D1 — «Dar acceso a una persona» contra Postgres real: sin escribir un PIN, la persona conserva el suyo, y los cruces
 * (cambio de PIN, traslado de la sucursal) esperan su turno en vez de copiar un valor viejo.
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "darAccesoConservaSuPin" --ci
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { grantVenueAccessForOrg, listVenueAccessCandidatesForOrg } from '@/services/organization-dashboard/orgVenueAccess.service'
import { enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const tag = `d1pin${randomUUID().slice(0, 8)}`
const ORG = cuid()
const OTRA = cuid()
const v: Record<string, string> = {}
const s: Record<string, string> = {}

const sucursal = async (nombre: string, organizationId = ORG) =>
  (
    await prisma.venue.create({
      data: {
        organizationId,
        name: `${tag} ${nombre}`,
        slug: `${tag}-${nombre}`,
        timezone: 'America/Mexico_City',
        type: 'RESTAURANT',
        status: 'ACTIVE',
      },
    })
  ).id
const persona = async (nombre: string) => {
  const { id } = await prisma.staff.create({
    data: { firstName: nombre, lastName: 'Prueba', email: `${tag}-${nombre}@example.com`, active: true },
  })
  await prisma.staffOrganization.create({ data: { staffId: id, organizationId: ORG, role: 'MEMBER', isActive: true } })
  s[nombre] = id
}
const ficha = (nombre: string, venueId: string, pin: string | null, active = true) =>
  prisma.staffVenue.create({ data: { staffId: s[nombre], venueId, role: 'WAITER', pin, active } })
const enDestino = (nombre: string, venueId = v.destino) =>
  prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: s[nombre], venueId } },
    select: { pin: true, active: true, role: true },
  })
const dar = (nombres: string[], extra: { pin?: string; origen?: string; destino?: string } = {}) =>
  grantVenueAccessForOrg(
    ORG,
    extra.destino ?? v.destino,
    nombres.map(n => ({ staffId: s[n], role: 'CASHIER' as const, ...(extra.pin ? { pin: extra.pin } : {}) })),
    { staffId: s.duena },
    'OWNER',
    extra.origen,
  )

/** Comprueba en Postgres que «Dar acceso» está ESPERANDO el candado de `tx`, no que ya pasó de largo. */
const esperaA = async (tx: Prisma.TransactionClient, consulta: RegExp) => {
  const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
  expect(await esperarBloqueado(prisma, { bloqueadoPor: [Number(pid)], consulta })).not.toBeNull()
}

beforeAll(async () => {
  await prisma.organization.createMany({
    data: [ORG, OTRA].map((id, i) => ({ id, name: `${tag} ${i}`, email: `${tag}-${i}@example.com`, phone: '5500000000' })),
  })
  for (const n of ['a', 'b', 'destino', 'traslado']) v[n] = await sucursal(n)
  for (const n of ['duena', 'mismo', 'varios', 'sin', 'apagada', 'yaesta', 'ocupa', 'choca', 'carrera', 'mudanza']) await persona(n)
  await ficha('mismo', v.a, '4101')
  await ficha('mismo', v.b, '4101')
  await ficha('varios', v.a, '4201')
  await ficha('varios', v.b, '4202')
  await ficha('sin', v.a, null)
  await ficha('apagada', v.destino, '4401', false)
  await ficha('yaesta', v.destino, '4501')
  await ficha('yaesta', v.a, '4502')
  await ficha('ocupa', v.destino, '4601')
  await ficha('choca', v.a, '4601')
  await ficha('carrera', v.a, '4701')
  await ficha('mudanza', v.a, '4801')
})

afterAll(async () => {
  const ids = Object.values(s)
  if (!ids.length) return
  await prisma.activityLog.deleteMany({ where: { venueId: { in: Object.values(v) } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staffOrganization.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids } } })
  await prisma.venue.deleteMany({ where: { id: { in: Object.values(v) } } })
  await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTRA] } } })
  await prisma.$disconnect()
})

it('la lista de la dueña no trae ningún PIN', async () => {
  const r = await listVenueAccessCandidatesForOrg(ORG, v.destino)
  expect(JSON.stringify(r)).not.toMatch(/4101|4201|4202|4401|4501|4502|4601|4701|4801/)
  expect(r.find(c => c.staffId === s.varios)?.keepsPin).toBe('SEVERAL')
})

it('queda con su mismo PIN, y la respuesta no lo trae', async () => {
  expect(await dar(['mismo'])).toEqual([{ staffId: s.mismo, role: 'CASHIER', pin: null }])
  expect(await enDestino('mismo')).toEqual({ pin: '4101', active: true, role: 'CASHIER' })
})

it('con uno distinto en cada sucursal no adivina; si se sabe de dónde viene, sí', async () => {
  await expect(dar(['varios'])).rejects.toMatchObject({
    statusCode: 400,
    message: 'varios Prueba usa un PIN distinto en cada sucursal. Escríbele el que va a usar aquí.',
  })
  expect(await enDestino('varios')).toBeNull()
  await dar(['varios'], { origen: v.b })
  expect((await enDestino('varios'))?.pin).toBe('4202')
})

it('sin PIN: se da el acceso sin PIN, y una ficha apagada no revive el viejo', async () => {
  await dar(['sin', 'apagada'])
  expect(await enDestino('sin')).toMatchObject({ pin: null, active: true })
  expect(await enDestino('apagada')).toMatchObject({ pin: null, active: true })
})

it('quien ya está ahí conserva el de ahí; uno escrito sí lo cambia', async () => {
  await dar(['yaesta'])
  expect((await enDestino('yaesta'))?.pin).toBe('4501')
  await dar(['yaesta'], { pin: '4599' })
  expect((await enDestino('yaesta'))?.pin).toBe('4599')
})

it('si su PIN ya lo usa otra persona ahí, dice de quién y no guarda a nadie del lote', async () => {
  await expect(dar(['mudanza', 'choca'])).rejects.toMatchObject({
    statusCode: 409,
    message: 'El PIN de choca Prueba ya lo usa otra persona en esta sucursal. Escríbele uno nuevo.',
  })
  expect(await enDestino('mudanza')).toBeNull()
})

it('una sucursal de origen de otra organización → 403', async () => {
  const ajena = await sucursal('ajena', OTRA)
  v.ajena = ajena
  await expect(dar(['sin'], { origen: ajena })).rejects.toMatchObject({ statusCode: 403 })
})

it('🔴 si alguien le cambia el PIN a la vez, espera y copia el nuevo', async () => {
  let acceso: Promise<unknown> = Promise.resolve()
  await prisma.$transaction(
    async tx => {
      await tx.staffVenue.updateMany({ where: { staffId: s.carrera }, data: { pin: '4799' } })
      acceso = enEspera(dar(['carrera']))
      await esperaA(tx, /"StaffVenue"[\s\S]*FOR UPDATE/)
    },
    { timeout: 20_000 },
  )
  await acceso
  expect((await enDestino('carrera'))?.pin).toBe('4799')
})

it('🔴 si soporte traslada la sucursal a la vez, no se da acceso en la otra organización', async () => {
  let acceso: Promise<unknown> = Promise.resolve()
  await prisma.staffOrganization.create({ data: { staffId: s.mudanza, organizationId: OTRA, role: 'MEMBER', isActive: true } })
  await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${v.traslado} FOR UPDATE`
      acceso = enEspera(dar(['mudanza'], { destino: v.traslado }))
      await esperaA(tx, /"Venue"[\s\S]*FOR SHARE/)
      await tx.venue.update({ where: { id: v.traslado }, data: { organizationId: OTRA } })
    },
    { timeout: 20_000 },
  )
  await expect(acceso).rejects.toMatchObject({ statusCode: 403 })
  expect(await enDestino('mudanza', v.traslado)).toBeNull()
})
