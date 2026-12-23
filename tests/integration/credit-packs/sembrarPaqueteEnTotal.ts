/**
 * Siembra de las integraciones del paquete para varias clases (hz:cf6cbc51:D5): un estudio propio con seis clases, dos servicios de cita,
 * una cajera y su clienta Ana. Cada suite usa el suyo y lo limpia al final. En `cubre`, la primera clase va en `productId` y las demás en
 * `alsoCovers`.
 */
import cuid from 'cuid'
import type { Prisma, ProductType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

const H = 3_600_000

const conSusClases = ([productId, ...otras]: string[]) => ({ productId, alsoCovers: { create: otras.map(id => ({ productId: id })) } })

export async function sembrarEstudio(nombre: string) {
  const run = `itest-${nombre}-${cuid()}`
  const { id: organizationId } = await prisma.organization.create({
    data: { name: run, email: `${run}@example.test`, phone: '5550000000' },
  })
  // TRIAL: exenta de los candados de plan.
  const venue = await prisma.venue.create({
    data: { organizationId, name: run, slug: run, status: 'TRIAL', reservationSettings: { create: { publicBookingEnabled: true } } },
    select: { id: true, slug: true },
  })
  const venueId = venue.id
  const { id: staffId, venues } = await prisma.staff.create({
    data: { email: `caja-${run}@example.test`, firstName: 'Lupita', lastName: 'Caja', venues: { create: { venueId, role: 'CASHIER' } } },
    select: { id: true, venues: { select: { id: true } } },
  })
  const email = `ana-${run}@example.test`
  const ana = { id: (await prisma.customer.create({ data: { venueId, email, firstName: 'Ana' } })).id, email }

  const clases = { hatha: cuid(), yin: cuid(), vinyasa: cuid(), ashtanga: cuid(), restaurativo: cuid(), prenatal: cuid() }
  const servicios = { masaje: cuid(), facial: cuid() }
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: run } })
  const productos = (ids: Record<string, string>, type: ProductType) =>
    Object.entries(ids).map(([n, id]) => ({ id, venueId, categoryId, type, sku: n, name: n[0].toUpperCase() + n.slice(1), price: 200 }))
  await prisma.product.createMany({ data: [...productos(clases, 'CLASS'), ...productos(servicios, 'APPOINTMENTS_SERVICE')] })

  async function paquete(
    renglones: { cubre: string[]; quantity: number; unlimited?: boolean }[],
    datos: Partial<Prisma.CreditPackUncheckedCreateInput> = {},
  ) {
    const items = { create: renglones.map(({ cubre, ...renglon }) => ({ ...conSusClases(cubre), ...renglon })) }
    const pack = await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: 1000, validityDays: 30, items, ...datos } })
    return pack.id
  }

  /** Una compra de Ana con un solo saldo. Sin `expiresAt` vence en 30 días; sin `paquete` crea el suyo. */
  async function saldo(s: {
    cubre: string[]
    cantidad: number
    quedan?: number
    unlimited?: boolean
    expiresAt?: Date | null
    paquete?: string
  }) {
    const { cubre, cantidad, unlimited } = s
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId: ana.id,
        creditPackId: s.paquete ?? (await paquete([{ cubre, quantity: cantidad, unlimited }])),
        amountPaid: 1000,
        expiresAt: s.expiresAt === undefined ? new Date(Date.now() + 30 * 24 * H) : s.expiresAt,
        itemBalances: {
          create: { ...conSusClases(cubre), originalQuantity: cantidad, remainingQuantity: s.quedan ?? cantidad, unlimited },
        },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    return { purchaseId: compra.id, balanceId: compra.itemBalances[0].id }
  }

  /** Una clase agendada de una hora. */
  async function clase(productId: string, horas = 48, cupo = 10) {
    const startsAt = new Date(Date.now() + horas * H)
    const endsAt = new Date(startsAt.getTime() + H)
    return (await prisma.classSession.create({ data: { venueId, productId, startsAt, endsAt, duration: 60, capacity: cupo } })).id
  }

  async function limpiar() {
    if (!venueId) return
    await prisma.moneyAnomaly.deleteMany({ where: { venueId } }) // sin llave foránea: el negocio no se los lleva
    await prisma.activityLog.deleteMany({ where: { venueId } }) // tampoco, y su actor no deja borrar a la cajera
    await limpiarNegocioDePrueba(venueId) // sus órdenes
    await prisma.creditTransaction.deleteMany({ where: { venueId } })
    await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } })
    await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
    await prisma.creditPack.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } }) // se lleva lo demás en cascada
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.organization.deleteMany({ where: { id: organizationId } })
  }

  return { venue, staffId, staffVenueId: venues[0].id, ana, clases, servicios, paquete, saldo, clase, limpiar }
}
