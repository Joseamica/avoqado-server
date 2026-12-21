/**
 * hz:4f44541a:D14 contra Postgres REAL: un correo con «_» o «%» ya no encuentra a otra persona.
 *  - Portal: la CLIENTA que probó `j_doe@…` ve sus reservas de invitada (con otras mayúsculas también) y no las de `jxdoe@…`.
 *  - Entrar con correo: sin ficha exacta, cae en la suya con otras mayúsculas, nunca en la de `jxdoe@…` (aunque sea más vieja).
 *  - MCP: la búsqueda que escribe en el único resultado no confunde `j_doe@…` con `jxdoe@…`.
 */
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { personSearchWhere } from '@/mcp/personSearch'
import { filtroDeReservasDeLaClienta } from '@/services/public/customerPortal.public.service'
import { fichaConContacto } from '@/services/public/sesionDeCliente.service'
import type { ContactoProbado } from '@/jwt.service'

jest.setTimeout(120000)

const run = cuid()
let orgId: string
let venueId: string

const correo = (local: string) => `${local}@${run}.test`
const probado = (valor: string): ContactoProbado => ({ tipo: 'EMAIL', valor, metodo: 'EMAIL_CODE', probadoEn: Date.now() })

async function reservaDeInvitada(guestEmail: string) {
  const startsAt = new Date(Date.now() + 86_400_000)
  const endsAt = new Date(startsAt.getTime() + 3_600_000)
  return prisma.reservation.create({
    data: { venueId, confirmationCode: cuid(), startsAt, endsAt, duration: 60, blockedEndsAt: endsAt, guestEmail },
    select: { id: true },
  })
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: run, slug: run, timezone: 'America/Mexico_City' } })).id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Correo con «_» o «%» contra Postgres (hz:4f44541a:D14)', () => {
  it('el portal enseña las reservas de invitada de SU correo, nunca las de un correo parecido', async () => {
    const suya = await reservaDeInvitada(correo('j_doe'))
    const suyaConMayusculas = await reservaDeInvitada(correo('J_DOE'))
    const ajena = await reservaDeInvitada(correo('jxdoe'))

    const clienta = await prisma.customer.create({ data: { venueId, firstName: 'Clienta', email: correo('j_doe') } })
    const vistas = await prisma.reservation.findMany({
      where: { venueId, ...filtroDeReservasDeLaClienta({ id: clienta.id, phone: null }, [probado(correo('j_doe'))]) },
      select: { id: true },
      take: 10,
    })
    const ids = vistas.map(r => r.id)
    expect(ids).toEqual(expect.arrayContaining([suya.id, suyaConMayusculas.id]))
    expect(ids).not.toContain(ajena.id)
    expect(ids).toHaveLength(2)

    const conPorcentaje = await prisma.reservation.findMany({
      where: { venueId, ...filtroDeReservasDeLaClienta({ id: clienta.id, phone: null }, [probado(correo('j%'))]) },
      select: { id: true },
      take: 10,
    })
    expect(conPorcentaje).toEqual([])
  })

  it('al entrar con correo, sin ficha exacta cae en la suya con otras mayúsculas y nunca en la de otro', async () => {
    const otra = await prisma.customer.create({ data: { venueId, firstName: 'Otra', email: correo('axb') } })
    const suya = await prisma.customer.create({ data: { venueId, firstName: 'Suya', email: correo('A_B') } })
    expect(otra.createdAt.getTime()).toBeLessThanOrEqual(suya.createdAt.getTime())

    const ficha = await fichaConContacto(prisma, venueId, probado(correo('a_b')))
    expect(ficha?.id).toBe(suya.id)

    const sinFicha = await fichaConContacto(prisma, venueId, probado(correo('a%')))
    expect(sinFicha).toBeNull()
  })

  it('la búsqueda del MCP no confunde «m_r@…» con «mxr@…»', async () => {
    await prisma.customer.create({ data: { venueId, firstName: 'Mxr', email: correo('mxr') } })
    const buscada = await prisma.customer.create({ data: { venueId, firstName: 'Mr', email: correo('m_r') } })
    const encontradas = await prisma.customer.findMany({
      where: { venueId, ...personSearchWhere(correo('m_r'), { contact: true }) },
      select: { id: true },
      take: 5,
    })
    expect(encontradas.map(c => c.id)).toEqual([buscada.id])
  })
})
