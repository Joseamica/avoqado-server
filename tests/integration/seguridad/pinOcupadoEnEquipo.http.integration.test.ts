// tests/integration/seguridad/pinOcupadoEnEquipo.http.integration.test.ts
/**
 * hz:27d2f010:D1 · «Equipo»: ponerle a alguien un PIN ocupado, por la RUTA real (app + token) y contra Postgres REAL, porque quien
 * manda es la llave única (venueId, pin), que también cuenta las fichas apagadas.
 *
 * Correr: TZ=UTC TEST_DATABASE_URL="<base de prueba>" npx jest --selectProjects=integration \
 *   --runTestsByPath tests/integration/seguridad/pinOcupadoEnEquipo.http.integration.test.ts --ci --runInBand
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import type { StaffRole } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'

const OCUPADO = [400, 'PIN no disponible. Por favor, elige otro diferente.']

let server: Server
let key: string
let orgId: string
let venueId: string
let duena: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
})

beforeEach(async () => {
  key = `pineq-${process.pid}-${Date.now()}`
  orgId = (await prisma.organization.create({ data: { name: key, slug: key, email: `${key}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: key, slug: key, status: 'ACTIVE' } })).id
  duena = (await persona('duena', 'OWNER')).staffId
})
afterEach(async () => {
  if (!venueId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.staff.deleteMany({ where: { email: { startsWith: key } } })
})

/** Una persona del equipo; devuelve su ficha en la sucursal. */
async function persona(nombre: string, role: StaffRole, pin?: string, active = true) {
  const { id: staffId } = await prisma.staff.create({
    data: { email: `${key}-${nombre}@example.test`, firstName: nombre, lastName: 'QA', active: true },
  })
  return prisma.staffVenue.create({ data: { staffId, venueId, role, pin, active } })
}
const pinDe = async (id: string) => (await prisma.staffVenue.findUnique({ where: { id }, select: { pin: true } }))?.pin
const editar = (id: string, body: object) =>
  request(server)
    .patch(`/api/v1/dashboard/venues/${venueId}/team/${id}`)
    .set(
      'Authorization',
      `Bearer ${jwt.sign({ sub: duena, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })}`,
    )
    .send(body)

describe('Equipo: un PIN ocupado se avisa, no truena', () => {
  it('🔴 la dueña apaga a Beto y le pone su PIN a Ana: 400 con el aviso, y ningún PIN se mueve', async () => {
    const ana = await persona('ana', 'WAITER', '1111')
    const beto = await persona('beto', 'WAITER', '4567')
    expect((await editar(beto.id, { active: false })).status).toBe(200)

    const r = await editar(ana.id, { pin: '4567' })
    expect([r.status, r.body.message]).toEqual(OCUPADO)
    expect([await pinDe(ana.id), await pinDe(beto.id)]).toEqual(['1111', '4567'])
  })

  it('🔴 el mismo PIN a dos personas a la vez: una gana y a la otra se le avisa', async () => {
    const dos = [await persona('ana', 'WAITER', '1111'), await persona('beto', 'WAITER', '2222')]
    // Las dos revisan antes de que cualquiera guarde: así la que decide es la base.
    const buscar = prisma.staffVenue.findFirst.bind(prisma.staffVenue)
    let revisaron = 0
    let abrir: () => void
    const ambas = new Promise<void>(listo => (abrir = listo))
    const espia = jest.spyOn(prisma.staffVenue, 'findFirst').mockImplementation((async (args: any) => {
      const fila = await buscar(args)
      if (args?.where?.pin === '4567') {
        if (++revisaron === 2) abrir()
        await ambas
      }
      return fila
    }) as any)
    const r = await Promise.all(dos.map(f => editar(f.id, { pin: '4567' }))).finally(() => espia.mockRestore())

    expect(revisaron).toBe(2)
    expect(r.map(x => x.status).sort()).toEqual([200, 400])
    const pierde = r[0].status === 400 ? 0 : 1
    expect(r[pierde].body.message).toBe(OCUPADO[1])
    expect(await pinDe(dos[pierde].id)).toBe(['1111', '2222'][pierde])
    expect(await pinDe(dos[1 - pierde].id)).toBe('4567')
  })

  it('regresión: un PIN libre se guarda, y el de alguien prendido se sigue avisando', async () => {
    const ana = await persona('ana', 'WAITER', '1111')
    await persona('beto', 'WAITER', '4567')
    expect((await editar(ana.id, { pin: '7391' })).status).toBe(200)
    expect(await pinDe(ana.id)).toBe('7391')
    const r = await editar(ana.id, { pin: '4567' })
    expect([r.status, r.body.message]).toEqual(OCUPADO)
    expect(await pinDe(ana.id)).toBe('7391')
  })
})
