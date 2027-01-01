import { PaymentStatus, type Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'
import { NO_ESTA_EN_CURSO, sqlNoEstaEnCurso, sqlYaEsVenta, YA_ES_VENTA } from '@/services/shared/cuentaDeEncargo'
import prisma from '@/utils/prismaClient'
import { cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-2: ¿la cuenta ya es venta?, ¿sigue en curso? Prisma y SQL contestan lo mismo en cada combinación. */
describe('Encargos: las dos piezas de la cuenta', () => {
  const { sucursal, muchos, limpiar } = escenarioDeEncargos()
  type Caso = { payLater: boolean | null; paymentStatus: PaymentStatus; encargo: boolean }
  const casos: Caso[] = [null, false, true].flatMap(payLater =>
    Object.values(PaymentStatus).flatMap(paymentStatus => [true, false].map(encargo => ({ payLater, paymentStatus, encargo }))),
  )
  const nombre = (c: Caso) => `${c.encargo ? 'de encargo' : 'sin encargo'} · ${c.paymentStatus} · payLater ${c.payLater}`
  const cuentas = new Map<string, string>()

  beforeAll(async () => {
    const venueId = await sucursal()
    const conEncargo = casos.filter(c => c.encargo)
    // Un encargo por cuenta: el índice único sólo deja una sin cerrar en cada uno.
    await muchos(venueId, conEncargo.length)
    const encargos = await prisma.workOrder.findMany({ where: { venueId } })
    for (const c of casos) {
      const { payLater, paymentStatus } = c
      const { id } = c.encargo
        ? await cuentaDeEncargo(encargos.pop()!, { total: 100 })
        : await prisma.order.create({ data: { venueId, orderNumber: randomUUID(), subtotal: 100, taxAmount: 0, total: 100 } })
      await prisma.order.update({ where: { id }, data: { payLater, paymentStatus } })
      cuentas.set(id, nombre(c))
    }
  })
  afterAll(limpiar)

  const PIEZAS: [string, Prisma.OrderWhereInput, (o: string) => string, (c: Caso) => boolean][] = [
    ['ya es venta', YA_ES_VENTA, sqlYaEsVenta, c => !c.encargo || c.paymentStatus === 'PAID'],
    ['no está en curso', NO_ESTA_EN_CURSO, sqlNoEstaEnCurso, c => !c.encargo || c.paymentStatus === 'PAID' || c.payLater === true],
  ]

  describe.each(PIEZAS)('%s', (_, where, sql, si) => {
    const esperadas = casos.filter(si).map(nombre).sort()
    const nombres = (filas: { id: string }[]) => filas.map(f => cuentas.get(f.id)).sort()

    it('Prisma', async () => {
      const filas = await prisma.order.findMany({ where: { AND: [{ id: { in: [...cuentas.keys()] } }, where] }, select: { id: true } })
      expect(nombres(filas)).toEqual(esperadas)
    })

    it.each([
      ['con alias', 'o', '"Order" o'],
      ['con el nombre de la tabla', '"Order"', '"Order"'],
    ])('SQL %s: contesta sí o no, nunca vacío', async (_caso, o, tabla) => {
      const filas = await prisma.$queryRawUnsafe<{ id: string; si: boolean | null }[]>(
        `SELECT ${o}.id, ${sql(o)} AS si FROM ${tabla} WHERE ${o}.id = ANY($1)`,
        [...cuentas.keys()],
      )
      expect(filas).toHaveLength(casos.length)
      expect(filas.filter(f => f.si === null)).toEqual([])
      expect(nombres(filas.filter(f => f.si))).toEqual(esperadas)
    })

    it('SQL: lleva sus paréntesis, el filtro de al lado sigue mandando', async () => {
      expect(await prisma.$queryRawUnsafe(`SELECT o.id FROM "Order" o WHERE ${sql('o')} AND o.id = 'no existe'`)).toEqual([])
    })
  })
})
