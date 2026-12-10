/**
 * Cancelar una orden de compra mientras su recepción termina (hz:b269897f:D6).
 *
 * COMPRAS toca «Cancelar pedido» y, en ese instante, ENCARGADO completa la recepción. Antes la cancelación leía el estado FUERA de
 * candado y escribía por id: la orden quedaba «Cancelada» con toda la mercancía ya en el inventario. Ahora toma el mismo candado de
 * la orden que usan las recepciones y decide con el estado que ve bajo él. El cruce se fuerza contra Postgres real con una
 * transacción «estorbo» que toma el candado, deja la orden «Recibida» y se queda quieta.
 */
import { Prisma, PurchaseOrderStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { cancelPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

jest.setTimeout(60_000)

const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

describe('cancelar una orden de compra mientras se recibe (hz:b269897f:D6)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []

  async function orden(status: PurchaseOrderStatus) {
    const s = sufijo()
    const org = await prisma.organization.create({
      data: { name: `Org cancelar ${s}`, email: `cancelar-${s}@avoqado.test`, phone: '5550000000' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `Cancelar ${s}`, slug: `cancelar-${s}`, status: 'ACTIVE' },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${s}` } })
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId: venue.id,
        supplierId: supplier.id,
        orderNumber: `OC-${s}`,
        status,
        orderDate: new Date(),
        subtotal: new Prisma.Decimal(100),
        total: new Prisma.Decimal(100),
      },
    })
    return { venueId: venue.id, poId: oc.id }
  }

  const estado = async (id: string) => (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id } })).status

  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  it('P1 la recepción termina mientras se cancela: la orden queda «Recibida» y la cancelación se rechaza', async () => {
    const o = await orden(PurchaseOrderStatus.CONFIRMED)

    // La recepción: toma el candado de la orden (como receiveStock y el PUT del panel), la deja «Recibida» y no hace commit todavía.
    let soltar: () => void = () => undefined
    const puedeTerminar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pid = new Promise<number>(r => (avisar = r))
    const recepcion = prisma.$transaction(
      async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} AND "venueId" = ${o.venueId} FOR UPDATE`)
        await tx.purchaseOrder.update({ where: { id: o.poId }, data: { status: PurchaseOrderStatus.RECEIVED } })
        const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(propio))
        await puedeTerminar
      },
      { timeout: 45_000 },
    )
    recepcion.catch(() => avisar(-1))
    const pidRecepcion = await aTiempo(pid, 10_000, 'la recepción no tomó su candado')

    try {
      const cancelacion = cancelPurchaseOrder(o.venueId, o.poId, 'ya no la quiero', undefined).then(
        () => null,
        (e: unknown) => e,
      )
      // El cruce pasó de verdad: la cancelación espera a la recepción en la fila de la orden.
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidRecepcion], consulta: /PurchaseOrder/ })).not.toBeNull()
      soltar()
      await recepcion

      expect(await cancelacion).toMatchObject({ statusCode: 400 })
      expect(await estado(o.poId)).toBe(PurchaseOrderStatus.RECEIVED)
    } finally {
      soltar()
    }
  })

  it('D56: «Cancelar» repetido (respuesta perdida o dos personas) la devuelve igual, sin otra nota ni otra bitácora', async () => {
    const o = await orden(PurchaseOrderStatus.CONFIRMED)
    const primera = await cancelPurchaseOrder(o.venueId, o.poId, 'ya no se ocupa', undefined)
    jest.mocked(logAction).mockClear()

    const segunda = await cancelPurchaseOrder(o.venueId, o.poId, 'otra vez', undefined)

    expect(segunda.status).toBe(PurchaseOrderStatus.CANCELLED)
    expect(segunda.notes).toBe(primera.notes)
    expect(segunda.updatedAt).toEqual(primera.updatedAt)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('D56: repetir «Cancelar pedido» desde «Por enviar» devuelve la cancelada, no «ya no está Por enviar»', async () => {
    const o = await orden(PurchaseOrderStatus.DRAFT)
    await prisma.purchaseOrder.update({ where: { id: o.poId }, data: { autoGenerated: true } })
    const cancelar = () => cancelPurchaseOrder(o.venueId, o.poId, 'no se pide', undefined, true)
    const primera = await cancelar()

    await expect(cancelar()).resolves.toMatchObject({ status: PurchaseOrderStatus.CANCELLED, notes: primera.notes })
  })

  it('sin cruce todo sigue igual: una orden «Confirmada» se cancela con su motivo y una «Recibida» se rechaza', async () => {
    const o = await orden(PurchaseOrderStatus.CONFIRMED)
    const cancelada = await cancelPurchaseOrder(o.venueId, o.poId, 'se equivocaron', undefined)
    expect(cancelada.status).toBe(PurchaseOrderStatus.CANCELLED)
    expect(cancelada.notes).toContain('Motivo de cancelación: se equivocaron')

    const r = await orden(PurchaseOrderStatus.RECEIVED)
    await expect(cancelPurchaseOrder(r.venueId, r.poId, 'x', undefined)).rejects.toMatchObject({ statusCode: 400 })
    expect(await estado(r.poId)).toBe(PurchaseOrderStatus.RECEIVED)

    await expect(cancelPurchaseOrder(o.venueId, 'no-existe', 'x', undefined)).rejects.toMatchObject({ statusCode: 404 })
  })
})
