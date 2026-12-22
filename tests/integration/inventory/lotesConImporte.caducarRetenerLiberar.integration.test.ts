/**
 * «Lotes con importe», F1, T4 (hz:77bc0e80:D41) — caducar (E5), retener (E6) y liberar (E7) contra PostgreSQL real, con el
 * interruptor apagado (hoy) y prendido.
 *
 * El lote de prueba tiene 3 kg y, prendido, guarda $10.00 (a $3.3333 el kilo). Caducar y retener sacan de la venta TODO su importe
 * ($10.00, no 3 × 3.3333 = $9.9999) y el lote lo conserva como registro; liberar lo regresa todo y, si paga deuda, R2 lo parte.
 *
 * I1 al centavo: importe inicial + Σ movimientos del lote − lo que pagó deuda = importe EN VENTA (el guardado si el lote está ACTIVE
 * o DEPLETED; 0 si está retenido o caducado). Apagado: el costo de siempre y el importe del lote ni se lee ni se escribe (sigue nulo).
 *
 * El caso «un traslado y una cancelación suman a un lote retenido» se prueba aquí sólo en su mitad de liberar (el lote retenido se
 * siembra ya crecido): los escritores que le suman son de T7 y T8, y la prueba de punta a punta va con ellos.
 */
import { BatchStatus, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const DIA = 86_400_000

describe('lotes con importe · caducar, retener y liberar (T4)', () => {
  let orgId: string, venueId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org T4 ${tag()}`, email: `t4-${tag()}@t.mx`, phone: '5555555555' } })).id
    venueId = (
      await prisma.venue.create({ data: { organizationId: orgId, name: `V T4 ${tag()}`, slug: `vt4-${tag()}`, status: 'ACTIVE' } })
    ).id
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  /**
   * Insumo en KG con un lote a $3.3333 el kilo. Prendido el lote guarda `importe` (sembrado aquí: crear lotes con importe es de T5);
   * apagado no guarda importe. Un lote retenido no cuenta en el saldo.
   */
  async function insumoConLote(opts: {
    prendido: boolean
    kg?: string
    importe?: string
    status?: BatchStatus
    caduca?: Date
    saldo?: string
  }) {
    const kg = opts.kg ?? '3'
    const status = opts.status ?? BatchStatus.ACTIVE
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Leche ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(opts.saldo ?? (status === BatchStatus.ACTIVE ? kg : 0)),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N('3.3333'),
        avgCostPerUnit: N('3.3333'),
      },
    })
    const lote = await prisma.stockBatch.create({
      data: {
        rawMaterialId: mp.id,
        venueId,
        batchNumber: `L-${tag()}`,
        initialQuantity: N(kg),
        remainingQuantity: N(kg),
        unit: Unit.KILOGRAM,
        costPerUnit: N('3.3333'),
        receivedDate: new Date(Date.now() - 2 * DIA),
        expirationDate: opts.caduca ?? new Date(Date.now() + 30 * DIA),
        status,
        ...(opts.prendido ? { remainingValue: N(opts.importe ?? '10.00') } : {}),
      },
    })
    return { rm: mp.id, batchId: lote.id }
  }

  /** Lo que guarda el lote (pedido explícito: el `omit` global esconde el importe). */
  const elLote = (id: string) =>
    prisma.stockBatch.findUniqueOrThrow({ where: { id }, select: { remainingQuantity: true, remainingValue: true, status: true } })
  const costos = async (batchId: string) =>
    (
      await prisma.rawMaterialMovement.findMany({
        where: { batchId },
        select: { costImpact: true, type: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      })
    ).map(m => [m.type, txt(m.costImpact)])
  const saldo = async (rm: string) => txt((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })).currentStock)

  /** I1: lo que falta para cuadrar = importe inicial + Σ movimientos del lote − importe en venta. Debe ser lo que pagó deuda. */
  async function pagoDeDeuda(batchId: string, inicial: string) {
    const l = await elLote(batchId)
    const enVenta = l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED ? N(l.remainingValue ?? 0) : N(0)
    const movs = await prisma.rawMaterialMovement.findMany({ where: { batchId }, select: { costImpact: true }, take: 10 })
    return movs
      .reduce((s, m) => s.add(m.costImpact ?? 0), N(inicial))
      .sub(enVenta)
      .toFixed(2)
  }

  describe.each([
    ['apagado = hoy', false],
    ['prendido', true],
  ])('%s', (_nombre, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    it('caducar: la merma lleva todo el importe y el lote lo conserva como registro', async () => {
      const { rm, batchId } = await insumoConLote({ prendido, caduca: new Date(Date.now() - DIA) })

      await markExpiredBatches(venueId)

      expect(await costos(batchId)).toEqual([[RawMaterialMovementType.SPOILAGE, prendido ? '-10' : '-9.9999']])
      expect(await elLote(batchId)).toEqual({
        remainingQuantity: N(3),
        remainingValue: prendido ? N('10') : null,
        status: BatchStatus.EXPIRED,
      })
      expect(await saldo(rm)).toBe('0')
      if (prendido) expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')
    })

    it('retener: sale todo el importe y el lote lo conserva', async () => {
      const { rm, batchId } = await insumoConLote({ prendido })

      await quarantineBatch(venueId, batchId, 'Empaque roto')

      expect(await costos(batchId)).toEqual([[RawMaterialMovementType.SPOILAGE, prendido ? '-10' : '-9.9999']])
      expect(await elLote(batchId)).toEqual({
        remainingQuantity: N(3),
        remainingValue: prendido ? N('10') : null,
        status: BatchStatus.QUARANTINED,
      })
      expect(await saldo(rm)).toBe('0')
      if (prendido) expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')
    })

    it('retener → liberar: regresa todo el importe', async () => {
      const { rm, batchId } = await insumoConLote({ prendido })

      await quarantineBatch(venueId, batchId, 'Empaque roto')
      await releaseBatchFromQuarantine(venueId, batchId, 'Certificado recibido')

      expect(await costos(batchId)).toEqual([
        [RawMaterialMovementType.SPOILAGE, prendido ? '-10' : '-9.9999'],
        [RawMaterialMovementType.ADJUSTMENT, prendido ? '10' : '9.9999'],
      ])
      expect(await elLote(batchId)).toEqual({
        remainingQuantity: N(3),
        remainingValue: prendido ? N('10') : null,
        status: BatchStatus.ACTIVE,
      })
      expect(await saldo(rm)).toBe('3')
      if (prendido) expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')
    })

    // hz:nube0000:na8087e3: retener no mueve el costo del insumo, así que liberar tampoco. Si promediara con lo que vale el lote,
    // retenerlo y liberarlo sin nada en medio dejaría $6.27 en vez de $8 (5 kg: 2 a $8 y 3 que valen $10).
    it('retener → liberar deja el costo del insumo como estaba, aunque el lote haya costado otra cosa', async () => {
      const { rm, batchId } = await insumoConLote({ prendido, saldo: '5' })
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: rm,
          venueId,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(2),
          remainingQuantity: N(2),
          unit: Unit.KILOGRAM,
          costPerUnit: N(15),
          receivedDate: new Date(),
          status: BatchStatus.ACTIVE,
          ...(prendido ? { remainingValue: N(30) } : {}),
        },
      })
      await prisma.rawMaterial.update({ where: { id: rm }, data: { costPerUnit: N(8), avgCostPerUnit: N(8) } })

      await quarantineBatch(venueId, batchId, 'llegó golpeado')
      await releaseBatchFromQuarantine(venueId, batchId, 'revisado')

      const mp = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })
      expect([txt(mp.currentStock), txt(mp.costPerUnit), txt(mp.avgCostPerUnit)]).toEqual(['5', '8', '8'])
    })

    it('retener → liberar con el saldo en −2: la deuda se paga con su parte y el lote queda con el resto', async () => {
      const { rm, batchId } = await insumoConLote({ prendido })
      await quarantineBatch(venueId, batchId, 'Empaque roto')
      // Mientras estaba retenido se vendieron 2 kg sin lote: el saldo quedó en −2 (D14).
      await prisma.rawMaterial.update({ where: { id: rm }, data: { currentStock: N(-2) } })

      await releaseBatchFromQuarantine(venueId, batchId, 'Certificado recibido')

      expect(await costos(batchId)).toEqual([
        [RawMaterialMovementType.SPOILAGE, prendido ? '-10' : '-9.9999'],
        [RawMaterialMovementType.ADJUSTMENT, prendido ? '10' : '9.9999'],
      ])
      // R2: 2 de 3 kg pagan la deuda con $6.67 y el lote se queda con 1 kg y $3.33.
      expect(await elLote(batchId)).toEqual({
        remainingQuantity: N(1),
        remainingValue: prendido ? N('3.33') : null,
        status: BatchStatus.ACTIVE,
      })
      expect(await saldo(rm)).toBe('1')
      if (prendido) expect(await pagoDeDeuda(batchId, '10.00')).toBe('6.67')
    })

    it('liberar un lote retenido cuyo importe guardado creció lo regresa TODO', async () => {
      // Retenido con 5 kg y $17.50: los 3 kg y $10.00 de su retención más 2 kg y $7.50 que le sumaron mientras estaba retenido
      // (los escritores que suman, traslado y cancelación, son de T7 y T8). Retenido no cuenta en el saldo.
      const { rm, batchId } = await insumoConLote({ prendido, kg: '5', importe: '17.50', status: BatchStatus.QUARANTINED })

      await releaseBatchFromQuarantine(venueId, batchId, 'Certificado recibido')

      expect(await costos(batchId)).toEqual([[RawMaterialMovementType.ADJUSTMENT, prendido ? '17.5' : '16.6665']])
      expect(await elLote(batchId)).toEqual({
        remainingQuantity: N(5),
        remainingValue: prendido ? N('17.5') : null,
        status: BatchStatus.ACTIVE,
      })
      expect(await saldo(rm)).toBe('5')
      // En venta antes: $0 (retenido). Entra $17.50 y nada paga deuda.
      if (prendido) expect(await pagoDeDeuda(batchId, '0')).toBe('0.00')
    })
  })

  it('prendido: un lote sin importe (lo tocó el código apagado) se retiene y se libera con su importe inicial', async () => {
    const { batchId } = await insumoConLote({ prendido: false })
    await ponerModoDeLotes(new Date())

    await quarantineBatch(venueId, batchId, 'Empaque roto')
    expect(txt((await elLote(batchId)).remainingValue)).toBe('10')
    // I1 desde que guarda su importe: el inicial es el que tomó al retenerlo, centavos(3 × 3.3333) = $10.00.
    expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')

    await releaseBatchFromQuarantine(venueId, batchId, 'Certificado recibido')

    expect(await costos(batchId)).toEqual([
      [RawMaterialMovementType.SPOILAGE, '-10'],
      [RawMaterialMovementType.ADJUSTMENT, '10'],
    ])
    expect(txt((await elLote(batchId)).remainingValue)).toBe('10')
    expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')
  })

  it('prendido: caducar un lote sin importe guarda su importe inicial y la merma lo lleva completo', async () => {
    const { rm, batchId } = await insumoConLote({ prendido: false, caduca: new Date(Date.now() - DIA) })
    await ponerModoDeLotes(new Date())

    await markExpiredBatches(venueId)

    expect(await costos(batchId)).toEqual([[RawMaterialMovementType.SPOILAGE, '-10']])
    expect(await elLote(batchId)).toEqual({ remainingQuantity: N(3), remainingValue: N('10'), status: BatchStatus.EXPIRED })
    expect(await saldo(rm)).toBe('0')
    expect(await pagoDeDeuda(batchId, '10.00')).toBe('0.00')
  })

  it('prendido: liberar con una deuda que se come todo el lote lo deja agotado con $0 y todo el importe paga la deuda', async () => {
    const { rm, batchId } = await insumoConLote({ prendido: true })
    await ponerModoDeLotes(new Date())
    await quarantineBatch(venueId, batchId, 'Empaque roto')
    // Mientras estaba retenido se vendieron 5 kg sin lote: el saldo quedó en −5 (D14) y los 3 kg liberados no alcanzan.
    await prisma.rawMaterial.update({ where: { id: rm }, data: { currentStock: N(-5) } })

    await releaseBatchFromQuarantine(venueId, batchId, 'Certificado recibido')

    expect(await costos(batchId)).toEqual([
      [RawMaterialMovementType.SPOILAGE, '-10'],
      [RawMaterialMovementType.ADJUSTMENT, '10'],
    ])
    expect(await elLote(batchId)).toEqual({ remainingQuantity: N(0), remainingValue: N(0), status: BatchStatus.DEPLETED })
    expect(await saldo(rm)).toBe('-2')
    // I1: los $10.00 que entraron se fueron completos a la deuda (R2 con pagado = cantidad).
    expect(await pagoDeDeuda(batchId, '10.00')).toBe('10.00')
  })
})
