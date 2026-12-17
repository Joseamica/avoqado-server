/**
 * hz:db9d6bcf:D3, contra Postgres REAL: la lista de Ventas del POS (`getTransactions`) pagina de 20 en 20. «Subir ventas fuera de TPV»
 * le pone la MISMA hora a todas las de un día, y ordenar sólo por la hora deja libre a la base el orden de los empates: entre dos
 * páginas, un cobro podía no salir nunca. Con el `id` como desempate, el orden es total: cada cobro sale exactamente una vez.
 */
import { Prisma } from '@prisma/client'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { getTransactions } from '@/services/mobile/transaction.mobile.service'
import { asegurarBaseDePrueba, borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('ventas-misma-hora')
})
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

describe('D3 · cobros con la misma hora en la lista de Ventas del POS', () => {
  /** 45 cobros al mismo instante, con ids revueltos; devuelve la hora y el id de la cuenta. */
  async function sembrar() {
    const mediodia = new Date('2026-12-01T18:00:00.000Z')
    const D = (x: number) => new Prisma.Decimal(x)
    // Como «Subir ventas fuera de TPV»: el día entero comparte la hora. Una cuenta basta: la lista lee cobros.
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId: m.venueId,
        orderNumber: `${m.key}-misma-hora`,
        subtotal: D(1395),
        discountAmount: D(0),
        taxAmount: D(0),
        total: D(1395),
        paidAmount: D(1395),
        remainingBalance: D(0),
        status: 'COMPLETED',
        paymentStatus: 'PAID',
      },
    })
    // Los ids se crean antes y se insertan REVUELTOS: así el orden físico (lo que la base usa para los empates) no coincide con el id.
    const ids = Array.from({ length: 45 }, () => cuid())
    for (let i = 0; i < 45; i++) {
      await prisma.payment.create({
        data: {
          id: ids[(i * 7) % 45],
          venueId: m.venueId,
          orderId,
          amount: D(10 + i),
          tipAmount: D(0),
          method: 'CASH',
          status: 'COMPLETED',
          type: 'FAST',
          processedById: m.ana,
          feePercentage: 0,
          feeAmount: D(0),
          netAmount: D(10 + i),
          createdAt: mediodia,
        },
      })
    }

    return { mediodia, orderId }
  }

  it('🔴 45 cobros al mismo instante, leídos en 3 páginas de 20: cada uno sale una sola vez, desempatados por id', async () => {
    await sembrar()
    const vistos: string[] = []
    for (let page = 1; page <= 3; page++) {
      const r = await getTransactions(m.venueId, page, 20)
      vistos.push(...r.data.map(f => f.id))
    }

    expect(vistos).toHaveLength(45)
    expect(new Set(vistos).size).toBe(45)
    // El orden es total y repetible: dentro del empate, del id mayor al menor.
    expect(vistos).toEqual([...vistos].sort().reverse())
  })

  it('🔴 Codex r1 #4: con «despuesDe», un cobro nuevo del mismo instante a media lista no recorre ni salta a los demás', async () => {
    const { mediodia, orderId } = await sembrar()
    const originales = (await getTransactions(m.venueId, 1, 50)).data.map(f => f.id)
    expect(originales).toHaveLength(45)

    // La cajera ve los primeros 20; luego se sube otro cobro de ese día (cuid más nuevo = id mayor = al principio del empate).
    const vistos = (await getTransactions(m.venueId, 1, 20)).data
    await prisma.payment.create({
      data: {
        venueId: m.venueId,
        orderId,
        amount: new Prisma.Decimal(99),
        tipAmount: new Prisma.Decimal(0),
        method: 'CASH',
        status: 'COMPLETED',
        type: 'FAST',
        processedById: m.ana,
        feePercentage: 0,
        feeAmount: new Prisma.Decimal(0),
        netAmount: new Prisma.Decimal(99),
        createdAt: mediodia,
      },
    })
    // Lo que sigue se pide desde el último renglón a la vista, como el POS: su hora y su id. `page` se ignora.
    for (let vuelta = 0; vuelta < 5; vuelta++) {
      const ultimo = vistos[vistos.length - 1]
      const r = await getTransactions(m.venueId, 7, 21, { dateTo: ultimo.createdAt, despuesDe: ultimo.id })
      expect(r.meta.porCursor).toBe(true)
      vistos.push(...r.data)
      if (r.data.length >= r.meta.total) break
    }

    expect(vistos.map(f => f.id)).toEqual(originales)
  })
})
