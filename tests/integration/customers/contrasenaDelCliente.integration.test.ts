import bcrypt from 'bcryptjs'
import prisma from '@/utils/prismaClient'
import { juntarFichas } from '@/services/dashboard/juntarFichas.service'
import { loginCustomer } from '@/services/public/customerPortal.public.service'

/** La contraseña cifrada del cliente no sale en ninguna lectura normal, y quien la tiene sigue entrando (hz:60d1595d:D1). */
const suffix = `contrasena-${Date.now()}`
const CORREO = `${suffix}@example.test`
const CLAVE = 'clave-de-prueba-1'
let orgId: string | undefined
let venueId: string | undefined
let customerId: string
let orderId: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `org-${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `Venue ${suffix}`, slug: `venue-${suffix}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
  customerId = (
    await prisma.customer.create({
      data: { venueId, firstName: 'Ana', email: CORREO, password: await bcrypt.hash(CLAVE, 4) },
      select: { id: true },
    })
  ).id
  orderId = (
    await prisma.order.create({
      data: { venueId, orderNumber: suffix, customerId, subtotal: 0, taxAmount: 0, total: 0, orderCustomers: { create: { customerId } } },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  if (venueId) {
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

it('leer al cliente, solo, dentro de su venta o al editarlo, no trae la contraseña', async () => {
  const directa = await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })
  const venta = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { customer: true, orderCustomers: { include: { customer: true } } },
  })
  const editada = await prisma.customer.update({
    where: { id: customerId },
    data: { firstName: 'Ana María' },
    include: { customerGroup: true },
  })
  for (const ficha of [directa, venta.customer, venta.orderCustomers[0].customer, editada]) {
    expect(ficha).toHaveProperty('email', CORREO)
    expect(ficha).not.toHaveProperty('password')
  }
})

it('quien ya tenía contraseña sigue entrando con ella, y con otra no', async () => {
  await expect(loginCustomer(venueId!, CORREO, CLAVE)).resolves.toMatchObject({ customer: { id: customerId } })
  await expect(loginCustomer(venueId!, CORREO, 'otra')).rejects.toThrow('Correo o contraseña incorrectos')
})

it('al juntar dos fichas, la contraseña de la que se va pasa a la que queda', async () => {
  const phone = '5512345678'
  const queda = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Luz', phone }, select: { id: true } })
  const seVa = await prisma.customer.create({
    data: { venueId: venueId!, firstName: 'Luz', phone: `+52${phone}`, password: 'cifrada' },
    select: { id: true },
  })
  const r = await juntarFichas({ venueId: venueId!, quedaId: queda.id, seVanIds: [seVa.id] }, { motivo: 'Prueba hz:60d1595d:D1' })
  expect(r.juntadas).toBe(true)
  const leer = (id: string) => prisma.customer.findUniqueOrThrow({ where: { id }, select: { password: true } })
  expect(await leer(queda.id)).toEqual({ password: 'cifrada' })
  expect(await leer(seVa.id)).toEqual({ password: null })
})
