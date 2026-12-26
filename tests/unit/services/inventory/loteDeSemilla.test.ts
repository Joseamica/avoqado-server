/**
 * «Lotes con importe» (hz:77bc0e80:D41, F1, T9b): el lote que siembran las semillas y demos (E24).
 *
 * Sin la carga (`prendido = false`) escribe EXACTAMENTE lo de hoy: el mismo `data` del lote y del movimiento, sin tocar las columnas
 * nuevas. Con la carga, el lote guarda lo que le pondría la carga (`importeInicial` con los movimientos que la semilla SÍ escribe
 * para ese lote) y, si el movimiento es toda la entrada del lote, lleva ese mismo importe (I1). Las cinco formas de abajo son las de
 * los cinco sitios que siembran lotes.
 */
import fs from 'fs'
import path from 'path'
import type { Prisma } from '@prisma/client'
import { BatchStatus, RawMaterialMovementType, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { sembrarLote } from '@/services/inventory/loteDeSemilla'

type Tx = Pick<Prisma.TransactionClient, 'stockBatch' | 'rawMaterialMovement'>

function txFalsa() {
  const lote = jest.fn().mockResolvedValue({ id: 'lote-1' })
  const movimiento = jest.fn().mockResolvedValue({ id: 'mov-1' })
  const tx = { stockBatch: { create: lote }, rawMaterialMovement: { create: movimiento } } as unknown as Tx
  return { lote, movimiento, tx }
}

const base = { venueId: 'v1', rawMaterialId: 'rm1', batchNumber: 'B-1', unit: Unit.KILOGRAM, receivedDate: new Date(0) }
const movBase = { venueId: 'v1', rawMaterialId: 'rm1', type: RawMaterialMovementType.ADJUSTMENT, unit: Unit.KILOGRAM, previousStock: 0 }

/** Forma de un lote que nace entero con su movimiento de entrada (demos y semilla del seed). */
const entero = (q: number, costo: number) => ({
  lote: { ...base, initialQuantity: q, remainingQuantity: q, costPerUnit: costo, status: BatchStatus.ACTIVE },
  movimiento: { ligado: true, ...movBase, quantity: q, newStock: q, costImpact: costo * q, reason: 'Stock inicial' },
})
/** Forma de un lote que la semilla crea ya consumido a medias, con el movimiento de TODA la entrada ligado a él. */
const aMediasLigado = (inicial: number, restante: number, costo: number, total: number) => ({
  lote: { ...base, initialQuantity: inicial, remainingQuantity: restante, costPerUnit: costo },
  movimiento: { ligado: true, ...movBase, quantity: inicial, newStock: inicial, costImpact: total, reason: 'Recepción' },
})
/** Forma del lote de apertura: consumido a medias y con un movimiento que NO lo liga. */
const aMediasSinLigar = (inicial: number, restante: number, costo: number) => ({
  lote: { ...base, initialQuantity: inicial, remainingQuantity: restante, costPerUnit: costo },
  movimiento: {
    ligado: false,
    ...movBase,
    quantity: inicial,
    newStock: inicial,
    costImpact: costo * inicial,
    reason: 'Inventario inicial',
  },
})

/** Lo que el omit global de `src/utils/prismaClient.ts` esconde de cada tabla, leído de su texto (no se importa: crearía el cliente). */
const omitGlobalDe = (llave: string) => {
  const texto = fs.readFileSync(path.join(__dirname, '../../../../src/utils/prismaClient.ts'), 'utf8')
  const omit = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(texto)?.[1] ?? ''
  const bloque = new RegExp(`\\b${llave}:\\s*\\{([^}]*)\\}`).exec(omit)?.[1] ?? ''
  return Object.fromEntries([...bloque.matchAll(/(\w+):\s*true/g)].map(m => [m[1], true]))
}
const OMIT_DEL_LOTE = omitGlobalDe('stockBatch')
const OMIT_DEL_MOVIMIENTO = omitGlobalDe('rawMaterialMovement')

const sinLigado = ({ ligado: _ligado, ...datos }: { ligado: boolean } & Record<string, unknown>) => datos

describe('sembrarLote (T9b, E24)', () => {
  describe('sin la carga (apagado): lo mismo que hoy, sin tocar las columnas nuevas', () => {
    it('un lote entero con su movimiento: el data del lote y del movimiento, tal cual, y el movimiento liga el lote', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = entero(20, 25)

      const batch = await sembrarLote(tx, false, f)

      expect(batch).toEqual({ id: 'lote-1' })
      expect(lote).toHaveBeenCalledTimes(1)
      expect(lote).toHaveBeenCalledWith({ data: f.lote, omit: OMIT_DEL_LOTE })
      expect(movimiento).toHaveBeenCalledWith({ data: { ...sinLigado(f.movimiento), batchId: 'lote-1' }, omit: OMIT_DEL_MOVIMIENTO })
      expect(JSON.stringify([lote.mock.calls[0][0].data, movimiento.mock.calls[0][0].data])).not.toContain('remainingValue')
    })

    // Codex r1 #1 (A1): `prisma/seed.ts` abre su propio cliente, sin el omit global; apagado, el RETURNING de los dos create no
    // puede traer las columnas nuevas. Las llaves son las MISMAS del omit global de `src/utils/prismaClient.ts`.
    it('ninguno de los dos create pide las columnas nuevas, con cualquier cliente (las mismas llaves que el omit global)', async () => {
      const { lote, movimiento, tx } = txFalsa()
      await sembrarLote(tx, false, aMediasSinLigar(30, 10, 4))
      expect(lote.mock.calls[0][0].omit).toEqual(OMIT_DEL_LOTE)
      expect(movimiento.mock.calls[0][0].omit).toEqual(OMIT_DEL_MOVIMIENTO)
    })

    it('un lote consumido a medias con el movimiento ligado: tal cual', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = aMediasLigado(10, 8, 2.5, 25)

      await sembrarLote(tx, false, f)

      expect(lote).toHaveBeenCalledWith({ data: f.lote, omit: OMIT_DEL_LOTE })
      expect(movimiento).toHaveBeenCalledWith({ data: { ...sinLigado(f.movimiento), batchId: 'lote-1' }, omit: OMIT_DEL_MOVIMIENTO })
    })

    it('el movimiento que no liga el lote sale SIN batchId, como hoy', async () => {
      const { movimiento, tx } = txFalsa()
      const f = aMediasSinLigar(30, 10, 4)

      await sembrarLote(tx, false, f)

      expect(movimiento).toHaveBeenCalledWith({ data: sinLigado(f.movimiento), omit: OMIT_DEL_MOVIMIENTO })
      expect(movimiento.mock.calls[0][0].data).not.toHaveProperty('batchId')
    })
  })

  describe('con la carga (prendido): lo que le pondría la carga, y I1', () => {
    it('un lote entero: remainingValue = lo que entró en centavos y el movimiento de entrada lleva ese mismo importe', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = entero(20, 25)

      await sembrarLote(tx, true, f)

      const { data } = lote.mock.calls[0][0]
      expect(data).toEqual({ ...f.lote, remainingValue: new Decimal('500'), priceMissing: false })
      expect(data.costPerUnit).toBe(25)
      expect(movimiento.mock.calls[0][0].data.costImpact).toEqual(new Decimal('500'))
      expect(movimiento.mock.calls[0][0].data.batchId).toBe('lote-1')
      expect(movimiento.mock.calls[0][0].data.quantity).toBe(20)
    })

    it('uno sin costo queda anotado como sin precio, también si ya se acabó', async () => {
      const { lote, tx } = txFalsa()
      await sembrarLote(tx, true, entero(20, 0))
      expect(lote.mock.calls[0][0].data.priceMissing).toBe(true)
      await sembrarLote(tx, true, aMediasLigado(10, 0, 2.5, 25))
      expect(lote.mock.calls[1][0].data.priceMissing).toBe(false)
    })

    it('la mitad de centavo sube y el movimiento lleva el importe en centavos, no el flotante de hoy', async () => {
      const { lote, movimiento, tx } = txFalsa()

      await sembrarLote(tx, true, entero(3, 0.335)) // 3 × 0.335 = 1.005 → $1.01

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('1.01'))
      expect(movimiento.mock.calls[0][0].data.costImpact).toEqual(new Decimal('1.01'))
    })

    it('un lote consumido a medias con el movimiento de toda la entrada: guarda centavos(restante × costo) y el movimiento no cambia', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = aMediasLigado(10, 8, 2.5, 25)

      await sembrarLote(tx, true, f)

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('20'))
      expect(movimiento).toHaveBeenCalledWith({ data: { ...sinLigado(f.movimiento), batchId: 'lote-1' } })
    })

    it('si lo que queda ES toda la entrada ligada, es una entrada entera: el importe y el movimiento van parejos', async () => {
      const { lote, movimiento, tx } = txFalsa()

      await sembrarLote(tx, true, aMediasLigado(10, 10, 2.5, 25.004))

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('25'))
      expect(movimiento.mock.calls[0][0].data.costImpact).toEqual(new Decimal('25'))
    })

    it('un movimiento entero sin costImpact: el importe sale de cantidad × costo y el movimiento lo lleva', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = entero(4, 1.25)
      const sinCosto = { ...f.movimiento, costImpact: undefined }

      await sembrarLote(tx, true, { lote: f.lote, movimiento: sinCosto })

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('5'))
      expect(movimiento.mock.calls[0][0].data.costImpact).toEqual(new Decimal('5'))
    })

    it('el lote de apertura (movimiento sin ligar): centavos(restante × costo) y el movimiento sale como hoy, sin batchId', async () => {
      const { lote, movimiento, tx } = txFalsa()
      const f = aMediasSinLigar(30, 10, 4.005)

      await sembrarLote(tx, true, f) // 10 × 4.005 = 40.05

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('40.05'))
      expect(movimiento).toHaveBeenCalledWith({ data: sinLigado(f.movimiento) })
    })

    it('un lote sin cantidad restante vale $0', async () => {
      const { lote, tx } = txFalsa()

      const f = entero(5, 2)

      await sembrarLote(tx, true, { lote: { ...f.lote, remainingQuantity: 0 }, movimiento: f.movimiento })

      expect(lote.mock.calls[0][0].data.remainingValue).toEqual(new Decimal('0'))
    })
  })
})
