/**
 * El correo de la mañana de una persona con varias sucursales (REAL PostgreSQL): UN correo, y cada renglón es la venta neta de ayer de esa
 * sucursal según el Resumen de ventas (`getSalesSummary`), al centavo, en la zona de cada una. Sólo el transporte es un doble.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern nightly-sales-por-persona --ci
 */
import type { OrgRole, StaffRole } from '@prisma/client'
import { NightlySalesSummaryJob } from '@/jobs/nightly-sales-summary.job'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import emailService from '@/services/email.service'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60000)

const CDMX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const AHORA = new Date('2026-02-11T13:02:00.000Z') // 11-feb: 07:02 en la CDMX, 05:02 en Tijuana
/** El 10-feb de cada zona, de sus 4:00 a. m. a las 3:59:59.999 del 11. */
const AYER = {
  [CDMX]: { startDate: '2026-02-10T10:00:00.000Z', endDate: '2026-02-11T09:59:59.999Z', timezone: CDMX },
  [TIJUANA]: { startDate: '2026-02-10T12:00:00.000Z', endDate: '2026-02-11T11:59:59.999Z', timezone: TIJUANA },
}
const suffix = `por-persona-${Date.now()}`
const transporte = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)

const orgs: string[] = []
let seq = 0
const unico = (n: string) => `${n}-${++seq}-${suffix}`

async function negocio() {
  const nombre = unico('org')
  const { id } = await prisma.organization.create({
    data: { name: nombre, email: `${nombre}@example.test`, phone: '0000000000' },
    select: { id: true },
  })
  orgs.push(id)
  return id
}
const sucursal = (organizationId: string, timezone: keyof typeof AYER) => {
  const nombre = unico('v')
  return prisma.venue.create({
    data: { organizationId, name: nombre, slug: nombre, timezone, status: 'ACTIVE' },
    select: { id: true, name: true, timezone: true },
  })
}
type Sucursal = Awaited<ReturnType<typeof sucursal>>

async function persona(organizaciones: [string, OrgRole][], fichas: [Sucursal, StaffRole][]) {
  const email = `${unico('p')}@example.test`
  const { id } = await prisma.staff.create({
    data: {
      email,
      firstName: 'Persona',
      lastName: 'Prueba',
      organizations: { create: organizaciones.map(([organizationId, role]) => ({ organizationId, role })) },
      venues: { create: fichas.map(([v, role]) => ({ venueId: v.id, role })) },
    },
    select: { id: true },
  })
  return { id, email }
}

/** Una cuenta cobrada en `cuando`, con su descuento y lo que se devolvió. */
async function venta({ id: venueId }: Sucursal, cuando: string, importe: number, { descuento = 0, devuelto = 0 } = {}) {
  const createdAt = new Date(cuando)
  const total = importe - descuento
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId,
      orderNumber: unico('o'),
      createdAt,
      subtotal: importe,
      discountAmount: descuento,
      taxAmount: 0,
      total,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  const pago = (amount: number, type: 'REGULAR' | 'REFUND') => ({
    venueId,
    orderId,
    amount,
    type,
    method: 'CASH' as const,
    status: 'COMPLETED' as const,
    feePercentage: 0,
    feeAmount: 0,
    netAmount: amount,
    createdAt,
  })
  await prisma.payment.createMany({ data: [pago(total, 'REGULAR'), ...(devuelto ? [pago(-devuelto, 'REFUND')] : [])] })
}

const centavos = (dinero: string) => Math.round(Number(dinero.replace(/[^\d.-]/g, '')) * 100)
const correosDe = ({ email }: { email: string }) => transporte.mock.calls.map(([c]) => c).filter(c => c.to === email)
/** Lo que dice el correo de esa persona, en centavos: el total y cada sucursal. */
function loQueDice(quien: { email: string }) {
  const [{ text }, ...otros] = correosDe(quien)
  expect(otros).toEqual([])
  return {
    total: centavos(text!.match(/^Ventas netas: (.+)$/m)![1]),
    renglones: Object.fromEntries([...text!.matchAll(/^- (.+?): (\S+) \(/gm)].map(([, nombre, dinero]) => [nombre, centavos(dinero)])),
  }
}

let norte: Sucursal, sur: Sucursal, tijuana: Sucursal
let duena: { id: string; email: string }
let quienApagoUna: typeof duena
let administrador: typeof duena

beforeAll(async () => {
  const [a, b] = [await negocio(), await negocio()]
  norte = await sucursal(a, CDMX)
  tijuana = await sucursal(a, TIJUANA)
  sur = await sucursal(b, CDMX)

  await venta(norte, '2026-02-10T18:00:00.000Z', 100.1, { descuento: 10.05 })
  await venta(norte, '2026-02-11T07:30:00.000Z', 80, { devuelto: 20.5 }) // 1:30 a. m. del 11: todavía es el 10
  await venta(norte, '2026-02-11T10:30:00.000Z', 5000) // 4:30 a. m.: ya es el 11
  await venta(sur, '2026-02-10T22:00:00.000Z', 45.45)
  await venta(tijuana, '2026-02-11T11:30:00.000Z', 33.33) // 3:30 a. m. en Tijuana: el 10 (en la CDMX ya sería el 11)
  await venta(tijuana, '2026-02-10T11:30:00.000Z', 700) // 3:30 a. m. en Tijuana: el 9

  const suyo: Parameters<typeof persona> = [
    [
      [a, 'OWNER'],
      [b, 'OWNER'],
    ],
    [
      [norte, 'OWNER'],
      [sur, 'OWNER'],
    ],
  ]
  duena = await persona(...suyo)
  quienApagoUna = await persona(...suyo)
  await prisma.notificationPreference.create({
    data: { staffId: quienApagoUna.id, venueId: norte.id, type: 'DAILY_SALES_SUMMARY', enabled: false },
  })
  administrador = await persona([[a, 'MEMBER']], [[norte, 'ADMIN']])

  // Sólo el reloj de pared: los `setTimeout` del trabajo y de Prisma siguen siendo reales.
  jest.useFakeTimers({
    now: AHORA,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })
  try {
    // Corre para todas las personas de la base, también las de otras suites: aquí sólo se mira lo que recibieron las de esta prueba.
    await new NightlySalesSummaryJob().runNow()
  } finally {
    jest.useRealTimers()
  }
})

afterAll(async () => {
  transporte.mockRestore()
  if (!orgs.length) return
  const deEstas = { venue: { organizationId: { in: orgs } } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { email: { endsWith: `${suffix}@example.test` } } })
  await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.$disconnect()
})

it('dueña de 3 sucursales, una de otro negocio y una en Tijuana: UN correo, y cada renglón es su Resumen de ventas de ayer', async () => {
  const { total, renglones } = loQueDice(duena)
  expect(correosDe(duena)[0].subject).toBe('Martes, 10 feb - Ventas de tus 3 sucursales')

  const resumenes: Record<string, number> = {}
  for (const s of [norte, sur, tijuana]) {
    const { summary } = await getSalesSummary(s.id, AYER[s.timezone as keyof typeof AYER])
    resumenes[s.name] = Math.round(summary.netSales! * 100)
  }
  expect(renglones).toEqual(resumenes)
  // Y a mano, para no comparar dos lecturas equivocadas igual: 90.05 + 80 − 20.50 · 45.45 · 33.33.
  expect(renglones).toEqual({ [norte.name]: 14955, [sur.name]: 4545, [tijuana.name]: 3333 })
  expect(total).toBe(14955 + 4545 + 3333)
})

it('quien apagó una sucursal: su correo no la trae ni la suma', () => {
  expect(loQueDice(quienApagoUna)).toEqual({ total: 4545 + 3333, renglones: { [sur.name]: 4545, [tijuana.name]: 3333 } })
})

it('un administrador que no lo prendió no recibe nada', () => {
  expect(correosDe(administrador)).toEqual([])
})
