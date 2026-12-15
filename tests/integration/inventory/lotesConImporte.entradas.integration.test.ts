/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41) — los lotes que NACEN, contra PostgreSQL real, con el interruptor apagado (hoy) y
 * prendido (R2).
 *
 * Prendido, cada entrada lleva su importe en centavos: el lote guarda lo que no se llevó la deuda y el movimiento de la entrada
 * lleva el importe entero, así que se revisa I1 al centavo: `valorPagado + remainingValue = importe`. Apagado, el lote nace sin
 * importe y el movimiento lleva el costo de siempre (sin redondear), o ninguno donde hoy no lo lleva (el alta).
 *
 * Los demás escritores de lotes (compras, conteo del POS, vales por área, reversa de una venta) se cubren en sus pruebas
 * unitarias `*.entrada.importeDelLote.test.ts`; aquí van los cuatro casos del encargo.
 */
import { BatchStatus, Prisma, RawMaterialCategory, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { registrarProduccion } from '@/services/inventory/produccion.service'
import { repartirEntrada } from '@/services/inventory/importeDelLote'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())

describe('lotes con importe · entradas (T5)', () => {
  let orgId: string, venueId: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org entradas ${tag()}`, email: `entradas-${tag()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: { organizationId: orgId, name: `V entradas ${tag()}`, slug: `ventradas-${tag()}`, status: 'ACTIVE' },
      })
    ).id
    staffId = (await prisma.staff.create({ data: { email: `entradas-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Entradas' } }))
      .id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !staffId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.inventoryProductionRun.deleteMany({ where: { venueId } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  async function insumo(opts: { saldo: string; costo: string; unidad?: Unit; hechoAqui?: boolean }) {
    const pieza = opts.unidad === Unit.PIECE
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Insumo ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(opts.saldo),
        unit: opts.unidad ?? Unit.KILOGRAM,
        unitType: pieza ? UnitType.COUNT : UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(opts.costo),
        avgCostPerUnit: N(opts.costo),
        producedInHouse: opts.hechoAqui ?? false,
      },
    })
    return mp.id
  }

  /** El lote que nació (pedido explícito: el `omit` global esconde `remainingValue`). */
  const loteNuevo = async (rawMaterialId: string) => {
    const lotes = await prisma.stockBatch.findMany({
      where: { rawMaterialId },
      select: { remainingQuantity: true, remainingValue: true, costPerUnit: true, status: true },
      take: 2,
    })
    expect(lotes).toHaveLength(1)
    return lotes[0]
  }
  /** El movimiento de la entrada: el único que apunta al lote. */
  const entrada = async (rawMaterialId: string) => {
    const movs = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId, batchId: { not: null } },
      select: { costImpact: true, quantity: true },
      take: 2,
    })
    expect(movs).toHaveLength(1)
    return movs[0]
  }

  /** I1 de una entrada: lo que se llevó la deuda (`repartirEntrada`, R2) + lo que guarda el lote = el importe del movimiento. */
  function cuadraI1(importe: Prisma.Decimal, cantidad: string, pagado: string, guardado: Prisma.Decimal | null) {
    const { valorPagado, valorDelLote } = repartirEntrada(importe, N(cantidad), N(pagado))
    expect(txt(guardado)).toBe(valorDelLote.toFixed())
    expect(valorPagado.add(guardado ?? 0).toFixed(2)).toBe(importe.toFixed(2))
  }

  const ajustar = (rawMaterialId: string, quantity: number) =>
    adjustStock(venueId, rawMaterialId, { quantity, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba' } as any, staffId)

  // ── E14: ajuste que agrega ───────────────────────────────────────────────

  describe('ajuste que agrega (E14): 3 kg a $3.3333 el kilo', () => {
    it('apagado: el lote nace sin importe y el movimiento lleva 3 × 3.3333 sin redondear', async () => {
      const rm = await insumo({ saldo: '0', costo: '3.3333' })

      await ajustar(rm, 3)

      const lote = await loteNuevo(rm)
      expect(lote.remainingValue).toBeNull()
      expect(txt(lote.costPerUnit)).toBe('3.3333')
      expect(txt((await entrada(rm)).costImpact)).toBe('9.9999')
    })

    it('prendido: importe $10.00 en el lote y en el movimiento; muestra $10 ÷ 3 = 3.33333333 (I1)', async () => {
      await ponerModoDeLotes(new Date())
      const rm = await insumo({ saldo: '0', costo: '3.3333' })

      await ajustar(rm, 3)

      const lote = await loteNuevo(rm)
      const mov = await entrada(rm)
      expect(txt(lote.remainingValue)).toBe('10')
      expect(txt(lote.costPerUnit)).toBe('3.33333333')
      expect(txt(mov.costImpact)).toBe('10')
      cuadraI1(N(mov.costImpact!), '3', '0', lote.remainingValue)
    })
  })

  // ── E21: alta con existencia ─────────────────────────────────────────────

  describe('alta con existencia (E21): 7 piezas a $1.235', () => {
    const alta = () =>
      createRawMaterial(venueId, {
        name: `Alta ${tag()}`,
        sku: `ALTA-${tag()}`,
        unit: Unit.PIECE,
        category: RawMaterialCategory.OTHER,
        currentStock: 7,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 1.235,
        perishable: false,
      } as any)

    it('apagado: el lote nace sin importe y el movimiento sigue sin costImpact', async () => {
      const { id } = await alta()

      expect((await loteNuevo(id)).remainingValue).toBeNull()
      expect((await entrada(id)).costImpact).toBeNull()
    })

    it('prendido: importe centavos(7 × 1.235) = $8.65 en el lote y en el movimiento (I1)', async () => {
      await ponerModoDeLotes(new Date())

      const { id } = await alta()

      const lote = await loteNuevo(id)
      const mov = await entrada(id)
      expect(txt(lote.remainingValue)).toBe('8.65')
      expect(txt(mov.costImpact)).toBe('8.65')
      cuadraI1(N(mov.costImpact!), '7', '0', lote.remainingValue)
    })
  })

  // ── E28: producción ──────────────────────────────────────────────────────

  describe('producción (E28): 3 piezas hechas aquí a $0.335', () => {
    const producir = (rawMaterialId: string) =>
      registrarProduccion(venueId, staffId, { idempotencyKey: `prod-${tag()}`, items: [{ rawMaterialId, quantity: 3 }] })

    it('apagado: el lote nace sin importe y el movimiento lleva 3 × 0.335 sin redondear', async () => {
      const rm = await insumo({ saldo: '0', costo: '0.335', unidad: Unit.PIECE, hechoAqui: true })

      await producir(rm)

      expect((await loteNuevo(rm)).remainingValue).toBeNull()
      expect(txt((await entrada(rm)).costImpact)).toBe('1.005')
    })

    it('prendido: importe centavos(3 × 0.335) = $1.01 en el lote y en el movimiento (I1)', async () => {
      await ponerModoDeLotes(new Date())
      const rm = await insumo({ saldo: '0', costo: '0.335', unidad: Unit.PIECE, hechoAqui: true })

      await producir(rm)

      const lote = await loteNuevo(rm)
      const mov = await entrada(rm)
      expect(txt(lote.remainingValue)).toBe('1.01')
      expect(txt(mov.costImpact)).toBe('1.01')
      cuadraI1(N(mov.costImpact!), '3', '0', lote.remainingValue)
    })
  })

  // ── R2: entrada con saldo negativo ───────────────────────────────────────

  describe('entrada con saldo negativo (R2): saldo −2 kg, entran 10 kg a $3', () => {
    it('apagado: la deuda se lleva 2 kg, el lote nace con 8 kg y sin importe; el movimiento lleva $30', async () => {
      const rm = await insumo({ saldo: '-2', costo: '3' })

      await ajustar(rm, 10)

      const lote = await loteNuevo(rm)
      expect(txt(lote.remainingQuantity)).toBe('8')
      expect(lote.remainingValue).toBeNull()
      expect(txt((await entrada(rm)).costImpact)).toBe('30')
    })

    it('prendido: la deuda se lleva $6.00, el lote guarda $24.00 por sus 8 kg y el movimiento lleva los $30.00 (I1)', async () => {
      await ponerModoDeLotes(new Date())
      const rm = await insumo({ saldo: '-2', costo: '3' })

      await ajustar(rm, 10)

      const lote = await loteNuevo(rm)
      const mov = await entrada(rm)
      expect(txt(lote.remainingQuantity)).toBe('8')
      expect(lote.status).toBe(BatchStatus.ACTIVE)
      expect(txt(lote.remainingValue)).toBe('24')
      expect(txt(mov.costImpact)).toBe('30')
      cuadraI1(N(mov.costImpact!), '10', '2', lote.remainingValue)
    })
  })

  // ── R2 / I2: lo que queda en el lote, a 3 decimales, es 0 (Codex r1 #4) ──────────────────────────────────────────────

  describe('entrada que deja 0.000 en el lote (I2): saldo −0.028 kg, entra 1 oz (0.0283495 kg) a $100', () => {
    // Por donde pasan TODOS los que crean lote (`crearLoteEnTx`); lo llama así una compra en onzas de un renglón sin tarifa.
    const entra = (rm: string, prendido: boolean) =>
      createStockBatch(
        venueId,
        rm,
        { quantity: 1, unit: Unit.OUNCE, costPerUnit: 100, receivedDate: new Date(), prendido, ...(prendido ? { importe: N(100) } : {}) },
        staffId,
        prisma,
        { skipAudit: true },
      )

    it('apagado: el lote nace con 0.000 kg y sin importe, como hoy', async () => {
      const rm = await insumo({ saldo: '-0.028', costo: '3527.39' })
      await entra(rm, false)
      const lote = await loteNuevo(rm)
      expect(txt(lote.remainingQuantity)).toBe('0')
      expect(lote.remainingValue).toBeNull()
    })

    it('prendido: la deuda se lleva los $100.00 y el lote nace con 0.000 kg y $0.00 (antes $1.23 atrapados)', async () => {
      const rm = await insumo({ saldo: '-0.028', costo: '3527.39' })
      const creado = await entra(rm, true)
      const lote = await loteNuevo(rm)
      expect(txt(lote.remainingQuantity)).toBe('0')
      expect(txt(lote.remainingValue)).toBe('0')
      expect(N(creado.valorPagado).toFixed(2)).toBe('100.00')
      // El costo que MUESTRA es el de la entrada entera ($100 ÷ 0.0283495 kg); no divide entre lo que queda.
      expect(txt(lote.costPerUnit)).toBe(N(100).div('0.0283495').toDecimalPlaces(8, Prisma.Decimal.ROUND_HALF_UP).toFixed())
      cuadraI1(N(100), '0.0283495', '0.028', lote.remainingValue)
    })
  })
})
