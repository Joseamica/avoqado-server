/**
 * «Lotes con importe», F1, T10 (hz:77bc0e80:D41) — los bordes contra PostgreSQL real.
 *
 * Prendido, una cantidad de más de 3 decimales responde 400 («excede la precisión del inventario») y NO escribe nada: la existencia,
 * los lotes y los movimientos quedan iguales antes y después. Apagado, cada camino hace lo de hoy: la columna (`Decimal(12,3)`) guarda
 * la cantidad redondeada (t9: 1.0004 kg entra como 1.000 kg).
 *
 * Los caminos que hoy todavía redondean: el ajuste, el alta con existencia, el conteo del POS, la recepción de compra sin «vi» (POST,
 * por renglón y el móvil sin número de envío) y el traslado (recepción y diferencia). Y los dos topes de importe: el del ajuste que
 * agrega (prendido desde $999,999.995; apagado, $1,000,000 como hoy) y R12 en el alta.
 */
import { randomUUID } from 'node:crypto'

import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  InterVenueTransferVarianceReason,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialCategory,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { confirmStockCount, createStockCount, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import type { CreateRawMaterialDto, UpdatePurchaseOrderItemStatusDto } from '@/schemas/dashboard/inventory.schema'
import { ponerModoDeLotes, sembrarDeAntesDeLaCarga } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const DIA = 86_400_000
const PRECISION = /excede la precisión del inventario/
const TOPE = /impacto de costo/
const errorDe = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as { statusCode?: number; message?: string },
  )

describe('lotes con importe · los bordes (T10)', () => {
  let orgId: string, venueId: string, origenVenue: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org T10 ${tag()}`, email: `t10-${tag()}@t.mx`, phone: '5555555555' } })).id
    const [v1, v2] = await Promise.all([
      prisma.venue.create({ data: { organizationId: orgId, name: `Bordes T10 ${tag()}`, slug: `t10d-${tag()}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId: orgId, name: `Origen T10 ${tag()}`, slug: `t10o-${tag()}`, status: 'ACTIVE' } }),
    ])
    venueId = v1.id
    origenVenue = v2.id
    staffId = (await prisma.staff.create({ data: { email: `t10-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Bordes' } })).id
    // Los traslados exigen el módulo de inventario en las dos sucursales.
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [
        { venueId, featureId: feature.id, monthlyPrice: 0 },
        { venueId: origenVenue, featureId: feature.id, monthlyPrice: 0 },
      ],
    })
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !origenVenue || !staffId) return
    const venues = { in: [venueId, origenVenue] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.stockCount.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: venues } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: venues } })
    await prisma.supplier.deleteMany({ where: { venueId: venues } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  async function insumo(v: string, saldo: string, costo: string) {
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId: v,
          name: `Insumo ${tag()}`,
          sku: `MP-${tag()}`,
          currentStock: N(saldo),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(costo),
          avgCostPerUnit: N(costo),
        },
      })
    ).id
  }

  /** Sin importe, como los de antes de la carga. */
  async function lote(v: string, rm: string, q: string, costo: string) {
    await sembrarDeAntesDeLaCarga(() =>
      prisma.stockBatch.create({
        data: {
          rawMaterialId: rm,
          venueId: v,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(q),
          remainingQuantity: N(q),
          unit: Unit.KILOGRAM,
          costPerUnit: N(costo),
          receivedDate: new Date(Date.now() - DIA),
          status: BatchStatus.ACTIVE,
        },
      }),
    )
  }

  /** Lo que el caso no debe mover cuando rechaza: existencia, lotes y movimientos de los insumos. */
  async function foto(rms: string[]) {
    const insumos = await prisma.rawMaterial.findMany({
      where: { id: { in: rms } },
      select: { id: true, currentStock: true },
      orderBy: { id: 'asc' },
      take: 10,
    })
    const lotes = await prisma.stockBatch.findMany({
      where: { rawMaterialId: { in: rms } },
      select: { id: true, remainingQuantity: true },
      orderBy: { id: 'asc' },
      take: 50,
    })
    const movimientos = await prisma.rawMaterialMovement.count({ where: { rawMaterialId: { in: rms } } })
    return {
      insumos: insumos.map(r => [r.id, txt(r.currentStock)]),
      lotes: lotes.map(l => [l.id, txt(l.remainingQuantity)]),
      movimientos,
    }
  }
  /** Codex r1 #5 (A4): lo que manda un panel que calcula en JS. Pasa la validación como 0.100 (15 dígitos), pero es otro número. */
  const UN_DECIMO_EN_JS = 1 - 0.9
  /** El importe del único lote del insumo y la suma de sus movimientos (I1), o null si el lote nació sin importe (apagado). */
  async function importeDelLote(rm: string) {
    const [l] = await prisma.stockBatch.findMany({
      where: { rawMaterialId: rm },
      select: { remainingQuantity: true, remainingValue: true },
      orderBy: { createdAt: 'desc' },
      take: 1,
    })
    const movs = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: rm }, select: { costImpact: true }, take: 10 })
    return { cantidad: txt(l.remainingQuantity), valor: txt(l.remainingValue), movimientos: movs.map(m => txt(m.costImpact)) }
  }
  const saldo = async (rm: string) => txt((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })).currentStock)

  const twins: Array<[string, boolean]> = [
    ['apagado = hoy', false],
    ['prendido', true],
  ]

  // ── t9: el traslado ──────────────────────────────────────────────────────

  describe.each(twins)('el traslado · %s', (_n, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    async function despachado(q: string) {
      const origen = await insumo(origenVenue, q, '10')
      await lote(origenVenue, origen, q, '10')
      const destino = await insumo(venueId, '0', '10')
      const t = await createInterVenueTransfer(
        origenVenue,
        {
          mode: InterVenueTransferMode.PUSH,
          sourceVenueId: origenVenue,
          destinationVenueId: venueId,
          items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: q }],
        },
        staffId,
      )
      const itemId = t.items[0].id
      await dispatchInterVenueTransfer(origenVenue, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: q }] }, staffId)
      return { id: t.id, itemId, origen, destino }
    }
    const recibir = (t: { id: string; itemId: string }, q: Prisma.Decimal.Value) =>
      receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items: [{ itemId: t.itemId, quantity: q }] }, staffId)

    it('t9: recibir 1.0004 kg — apagado guarda 1.000 kg como hoy; prendido responde 400 y no escribe nada', async () => {
      const t = await despachado('2')
      const antes = await foto([t.origen, t.destino])
      const e = await errorDe(recibir(t, '1.0004'))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await foto([t.origen, t.destino])).toEqual(antes)
        expect(await prisma.interVenueTransferReceipt.count({ where: { transferId: t.id } })).toBe(0)
      } else {
        expect(e).toBeNull()
        expect(await saldo(t.destino)).toBe('1')
        const [linea] = await prisma.interVenueTransferReceiptLine.findMany({ where: { receipt: { transferId: t.id } }, take: 5 })
        expect(txt(linea.quantity)).toBe('1')
      }
    })

    // Arreglo r1: el panel llena «lo que falta» con números de JS: despachado 3 y recibido 2.9 ⇒ 3 − 2.9 = 0.10000000000000009.
    it('recibir 3 − 2.9 como lo calcula el panel — apagado y prendido entra 0.100 y el dinero cuadra', async () => {
      const t = await despachado('3')
      await recibir(t, 2.9)
      const falta = Number('3') - Number('2.9')
      expect(falta).toBe(0.10000000000000009)
      expect(await errorDe(recibir(t, falta))).toBeNull()
      expect(await saldo(t.destino)).toBe('3')
      const lineas = await prisma.interVenueTransferReceiptLine.findMany({
        where: { receipt: { transferId: t.id } },
        select: { quantity: true },
        orderBy: { quantity: 'asc' },
        take: 5,
      })
      expect(lineas.map(l => txt(l.quantity))).toEqual(['0.1', '2.9'])
      // Lo que entró al destino es lo que salió del origen: 3 kg a $10 = $30.
      const suma = async (rm: string, type: RawMaterialMovementType) =>
        (await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: rm, type }, select: { costImpact: true }, take: 10 })).reduce(
          (acc, m) => acc.add(m.costImpact ?? 0),
          N(0),
        )
      const entro = await suma(t.destino, RawMaterialMovementType.TRANSFER_IN)
      const salio = await suma(t.origen, RawMaterialMovementType.TRANSFER_OUT)
      expect([entro.toFixed(2), salio.neg().toFixed(2)]).toEqual(['30.00', '30.00'])
    })

    it('la diferencia resuelta de 1.0004 — apagado se guarda con 3 decimales; prendido responde 400 y no escribe nada', async () => {
      const t = await despachado('3')
      await recibir(t, '1')
      const antes = await foto([t.origen, t.destino])
      const e = await errorDe(
        resolveInterVenueTransferVariance(
          venueId,
          t.id,
          {
            idempotencyKey: randomUUID(),
            items: [{ itemId: t.itemId, quantity: '1.0004', reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }],
          },
          staffId,
        ),
      )
      const lineas = await prisma.interVenueTransferVarianceLine.findMany({ where: { itemId: t.itemId }, take: 5 })
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await foto([t.origen, t.destino])).toEqual(antes)
        expect(lineas).toHaveLength(0)
      } else {
        expect(e).toBeNull()
        expect(lineas.map(l => txt(l.quantity))).toEqual(['1'])
      }
    })
  })

  // ── Codex r1 #5 (A4): prendido, la diferencia se calcula y se guarda con la cantidad de 3 decimales (I4) ─────────────────────

  it('prendido: 0.200 kg despachados por $100.01; diferencia 0.09999999999999998 y recibir 0.100 ⇒ Σ = $100.01 exacto', async () => {
    await ponerModoDeLotes(new Date())
    const origen = await insumo(origenVenue, '0.2', '500.05')
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: origen,
        venueId: origenVenue,
        batchNumber: `L-${tag()}`,
        initialQuantity: N('0.2'),
        remainingQuantity: N('0.2'),
        remainingValue: N('100.01'),
        unit: Unit.KILOGRAM,
        costPerUnit: N('500.05'),
        receivedDate: new Date(Date.now() - DIA),
        status: BatchStatus.ACTIVE,
      },
    })
    const destino = await insumo(venueId, '0', '500.05')
    const t = await createInterVenueTransfer(
      origenVenue,
      {
        mode: InterVenueTransferMode.PUSH,
        sourceVenueId: origenVenue,
        destinationVenueId: venueId,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: '0.2' }],
      },
      staffId,
    )
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(origenVenue, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: '0.2' }] }, staffId)
    // Lo que manda un panel que calcula en JS: pasa la validación como 0.100 (15 dígitos), pero es otro número.
    const diferencia = 1 - 0.9
    expect(diferencia).toBe(0.09999999999999998)
    await resolveInterVenueTransferVariance(
      venueId,
      t.id,
      {
        idempotencyKey: randomUUID(),
        items: [{ itemId, quantity: diferencia, reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }],
      },
      staffId,
    )
    await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: '0.1' }] }, staffId)

    const [linea] = await prisma.interVenueTransferVarianceLine.findMany({ where: { itemId }, take: 5 })
    const entro = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: destino, type: RawMaterialMovementType.TRANSFER_IN },
      select: { costImpact: true },
      take: 5,
    })
    const salio = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: origen, type: RawMaterialMovementType.TRANSFER_OUT },
      select: { costImpact: true },
      take: 5,
    })
    const sumaEntro = entro.reduce((acc, m) => acc.add(m.costImpact ?? 0), N(0))
    const sumaSalio = salio.reduce((acc, m) => acc.add(m.costImpact ?? 0), N(0)).neg()
    expect(txt(linea.quantity)).toBe('0.1')
    expect([N(linea.costImpact!).toFixed(2), sumaEntro.toFixed(2), sumaSalio.toFixed(2)]).toEqual(['50.01', '50.00', '100.01'])
    expect(N(linea.costImpact!).add(sumaEntro).toFixed(2)).toBe('100.01')
  })

  // ── Codex r1 #8 (A5): la repetición de lo que se registró apagado no rebota por precisión ──────────────────────────────────

  describe('el traslado · repetir con la misma llave algo registrado apagado, ya prendido', () => {
    async function despachado(q: string) {
      const origen = await insumo(origenVenue, q, '10')
      await lote(origenVenue, origen, q, '10')
      const destino = await insumo(venueId, '0', '10')
      const t = await createInterVenueTransfer(
        origenVenue,
        {
          mode: InterVenueTransferMode.PUSH,
          sourceVenueId: origenVenue,
          destinationVenueId: venueId,
          items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: q }],
        },
        staffId,
      )
      const itemId = t.items[0].id
      await dispatchInterVenueTransfer(origenVenue, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: q }] }, staffId)
      return { id: t.id, itemId, origen, destino }
    }

    it('la recepción de 1.0004 kg que entró apagado (1.000): prendido, la repetición contesta lo de la primera vez, no 400', async () => {
      const t = await despachado('2')
      const cuerpo = { idempotencyKey: randomUUID(), items: [{ itemId: t.itemId, quantity: '1.0004' }] }
      expect(await errorDe(receiveInterVenueTransfer(venueId, t.id, cuerpo, staffId))).toBeNull()
      await ponerModoDeLotes(new Date())
      const antes = await foto([t.origen, t.destino])
      expect(await errorDe(receiveInterVenueTransfer(venueId, t.id, cuerpo, staffId))).toBeNull()
      expect(await foto([t.origen, t.destino])).toEqual(antes)
      expect(await prisma.interVenueTransferReceipt.count({ where: { transferId: t.id } })).toBe(1)
      // Con la misma llave y otro cuerpo, el 409 de siempre.
      const otro = { ...cuerpo, items: [{ itemId: t.itemId, quantity: '0.5' }] }
      expect(await errorDe(receiveInterVenueTransfer(venueId, t.id, otro, staffId))).toMatchObject({ statusCode: 409 })
    })

    it('la diferencia de 1.0004 que entró apagado: prendido, la repetición contesta lo de la primera vez, no 400', async () => {
      const t = await despachado('3')
      await receiveInterVenueTransfer(
        venueId,
        t.id,
        { idempotencyKey: randomUUID(), items: [{ itemId: t.itemId, quantity: '1' }] },
        staffId,
      )
      const cuerpo = {
        idempotencyKey: randomUUID(),
        items: [{ itemId: t.itemId, quantity: '1.0004', reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }],
      }
      expect(await errorDe(resolveInterVenueTransferVariance(venueId, t.id, cuerpo, staffId))).toBeNull()
      await ponerModoDeLotes(new Date())
      expect(await errorDe(resolveInterVenueTransferVariance(venueId, t.id, cuerpo, staffId))).toBeNull()
      expect(await prisma.interVenueTransferVarianceLine.count({ where: { itemId: t.itemId } })).toBe(1)
      // Una diferencia NUEVA de 1.0004 prendida sigue con su 400, sin escribir.
      const nueva = { ...cuerpo, idempotencyKey: randomUUID() }
      expect(await errorDe(resolveInterVenueTransferVariance(venueId, t.id, nueva, staffId))).toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(PRECISION),
      })
      expect(await prisma.interVenueTransferVarianceLine.count({ where: { itemId: t.itemId } })).toBe(1)
    })
  })

  // ── el ajuste y su tope ──────────────────────────────────────────────────

  describe.each(twins)('el ajuste · %s', (_n, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))
    const ajustar = (rm: string, quantity: number) =>
      adjustStock(venueId, rm, { quantity, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba T10' }, staffId)

    it('agregar 1.0004 kg — apagado entra 1.000; prendido 400 sin escribir', async () => {
      const rm = await insumo(venueId, '0', '10')
      const antes = await foto([rm])
      const e = await errorDe(ajustar(rm, 1.0004))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await foto([rm])).toEqual(antes)
      } else {
        expect(e).toBeNull()
        expect(await saldo(rm)).toBe('1')
      }
    })

    it('quitar 0.0004 kg — apagado sale 0.000 como hoy; prendido 400 sin tocar los lotes', async () => {
      const rm = await insumo(venueId, '5', '10')
      await lote(venueId, rm, '5', '10')
      const antes = await foto([rm])
      const e = await errorDe(ajustar(rm, -0.0004))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await foto([rm])).toEqual(antes)
      } else {
        expect(e).toBeNull()
        expect(await saldo(rm)).toBe('5')
      }
    })

    it('Codex r1 #5: agregar 1 − 0.9 kg a $500.05 — prendido el lote vale $50.01 (0.100 kg); apagado sin importe, como hoy', async () => {
      const rm = await insumo(venueId, '0', '500.05')
      expect(await errorDe(ajustar(rm, UN_DECIMO_EN_JS))).toBeNull()
      // Apagado el movimiento lleva lo de hoy: 500.05 × 0.09999999999999998 a 4 decimales.
      expect(await importeDelLote(rm)).toEqual(
        prendido ? { cantidad: '0.1', valor: '50.01', movimientos: ['50.01'] } : { cantidad: '0.1', valor: null, movimientos: ['50.005'] },
      )
    })

    it(
      prendido ? 'tope: +$999,999.99 pasa y $999,999.995 se rechaza' : 'tope: $999,999.995 pasa y $1,000,000 se rechaza (hoy)',
      async () => {
        const rm = await insumo(venueId, '0', '1')
        const pasa = prendido ? 999_999.99 : 999_999.995
        expect(await errorDe(ajustar(rm, pasa))).toBeNull()
        expect(await saldo(rm)).toBe(N(pasa).toFixed())
        const otro = await insumo(venueId, '0', '1')
        const antes = await foto([otro])
        const e = await errorDe(ajustar(otro, prendido ? 999_999.995 : 1_000_000))
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(TOPE) })
        expect(await foto([otro])).toEqual(antes)
      },
    )
  })

  // ── el alta con existencia (R12) ─────────────────────────────────────────

  describe.each(twins)('el alta con existencia · %s', (_n, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))
    const alta = (sku: string, currentStock: number, costPerUnit: number) => {
      const data: CreateRawMaterialDto = {
        name: `Alta ${sku}`,
        sku,
        unit: Unit.KILOGRAM,
        category: RawMaterialCategory.OTHER,
        currentStock,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit,
        perishable: false,
      }
      return createRawMaterial(venueId, data, { staffId })
    }
    const creado = (sku: string) => prisma.rawMaterial.findFirst({ where: { venueId, sku } })

    it('1.0004 kg — apagado nace con 1.000; prendido 400 y no se crea', async () => {
      const sku = `ALTA-${tag()}`
      const e = await errorDe(alta(sku, 1.0004, 10))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await creado(sku)).toBeNull()
      } else {
        expect(e).toBeNull()
        expect(txt((await creado(sku))!.currentStock)).toBe('1')
      }
    })

    it('Codex r1 #5: 1 − 0.9 kg a $500.05 — prendido el lote vale $50.01 (0.100 kg); apagado sin importe, como hoy', async () => {
      const sku = `ALTA-${tag()}`
      expect(await errorDe(alta(sku, UN_DECIMO_EN_JS, 500.05))).toBeNull()
      expect(await importeDelLote((await creado(sku))!.id)).toEqual(
        prendido ? { cantidad: '0.1', valor: '50.01', movimientos: ['50.01'] } : { cantidad: '0.1', valor: null, movimientos: [null] },
      )
    })

    it('R12: una existencia que vale $999,999.995 — apagado se crea como hoy; prendido 400 y no se crea', async () => {
      const sku = `ALTA-${tag()}`
      const e = await errorDe(alta(sku, 999_999.995, 1))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(TOPE) })
        expect(await creado(sku)).toBeNull()
        // $999,999.99 sí cabe.
        const otro = `ALTA-${tag()}`
        expect(await errorDe(alta(otro, 999_999.99, 1))).toBeNull()
        expect(await creado(otro)).not.toBeNull()
      } else {
        expect(e).toBeNull()
        expect(txt((await creado(sku))!.currentStock)).toBe('999999.995')
      }
    })
  })

  // ── el conteo del POS ────────────────────────────────────────────────────

  describe.each(twins)('el conteo del POS · %s', (_n, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    it('contar 1.0004 — guarda 1.000, apagado y prendido; el mismo envío repetido contesta «ya aplicado»', async () => {
      const rm = await insumo(venueId, '3', '10')
      const conteo = await createStockCount(venueId, staffId, 'CYCLE', [], true, [rm])
      const linea = conteo.items[0].id
      const { revision } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
      const numeroDelEnvio = `c${randomUUID().replace(/-/g, '').slice(0, 24)}`
      const envio = () => updateStockCount(conteo.id, venueId, [{ id: linea, counted: 1.0004 }], undefined, revision, numeroDelEnvio, 1)
      const primera = await envio()
      const despues = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: linea } })
      expect(txt(despues.counted)).toBe('1')
      expect(await envio()).toEqual(primera)
      expect(await saldo(rm)).toBe('3')
    })

    it('🔴 contar 1.0004 y confirmar: el saldo queda en 1.000 y el lote cuadra (prendido, con su importe)', async () => {
      const rm = await insumo(venueId, '3', '10')
      const lote = await prisma.stockBatch.create({
        data: {
          rawMaterialId: rm,
          venueId,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(3),
          remainingQuantity: N(3),
          unit: Unit.KILOGRAM,
          costPerUnit: N(10),
          receivedDate: new Date(),
          status: BatchStatus.ACTIVE,
          ...(prendido ? { remainingValue: N(30) } : {}),
        },
        select: { id: true },
      })
      const conteo = await createStockCount(venueId, staffId, 'CYCLE', [], true, [rm])
      await updateStockCount(conteo.id, venueId, [{ id: conteo.items[0].id, counted: 1.0004 }])
      await confirmStockCount(conteo.id, venueId, staffId)
      expect(await saldo(rm)).toBe('1')
      const despues = await prisma.stockBatch.findUniqueOrThrow({
        where: { id: lote.id },
        omit: { remainingValue: false },
      })
      expect(txt(despues.remainingQuantity)).toBe('1')
      expect(despues.remainingValue === null ? null : txt(despues.remainingValue)).toBe(prendido ? '10' : null)
    })

    {
      // Arreglo r1 (Menor 2): el conteo no tiene esquema; lo que no es número sale 400 y no 500, y la línea no cambia.
      // hz:3c1c30f5:D1: también apagado (antes salía 500 «error del servidor»).
      it.each([
        ['null', null],
        ['texto', 'abc'],
      ])('contar %s — 400 «debe ser un número» sin escribir', async (_n, contado) => {
        const rm = await insumo(venueId, '3', '10')
        const conteo = await createStockCount(venueId, staffId, 'CYCLE', [], true, [rm])
        const linea = conteo.items[0].id
        const { revision } = await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })
        const items: Array<{ id: string; counted: number }> = [{ id: linea, counted: contado as unknown as number }]
        const e = await errorDe(updateStockCount(conteo.id, venueId, items, undefined, revision))
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(/La cantidad debe ser un número/) })
        const despues = await prisma.stockCountItem.findUniqueOrThrow({ where: { id: linea } })
        const r2 = (await prisma.stockCount.findUniqueOrThrow({ where: { id: conteo.id }, select: { revision: true } })).revision
        expect([txt(despues.counted), despues.countedAt, r2]).toEqual(['0', null, revision])
        expect(await saldo(rm)).toBe('3')
      })
    }
  })

  // ── la recepción de compra sin «vi» ──────────────────────────────────────

  describe.each(twins)('la recepción de compra · %s', (_n, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    async function orden(precio = '10') {
      const rm = await insumo(venueId, '0', precio)
      const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
      const po = await prisma.purchaseOrder.create({
        data: {
          venueId,
          supplierId: supplier.id,
          orderNumber: `OC-${tag()}`,
          status: PurchaseOrderStatus.CONFIRMED,
          orderDate: new Date(),
          subtotal: N(100),
          taxAmount: N(0),
          total: N(100),
        },
      })
      const item = await prisma.purchaseOrderItem.create({
        data: {
          purchaseOrderId: po.id,
          rawMaterialId: rm,
          quantityOrdered: N(10),
          quantityReceived: N(0),
          receiveStatus: PurchaseOrderItemStatus.PENDING,
          unit: Unit.KILOGRAM,
          unitPrice: N(precio),
          total: N(precio).mul(10),
        },
      })
      return { rm, poId: po.id, itemId: item.id }
    }
    const recibido = async (itemId: string) =>
      txt((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: itemId } })).quantityReceived)

    // Cada camino recibe la entrega (`delta`) y lo recibido en total (`total`): el renglón del panel manda el total.
    type Camino = (o: Awaited<ReturnType<typeof orden>>, delta?: number, total?: number) => Promise<unknown>
    const caminos: Array<[string, Camino]> = [
      [
        'POST /receive',
        (o, delta = 1.0004) =>
          receivePurchaseOrder(
            venueId,
            o.poId,
            { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: o.itemId, quantityReceived: delta }] },
            staffId,
          ),
      ],
      [
        '«Recibir» del renglón',
        (o, _delta, total = 1.0004) => {
          const data: UpdatePurchaseOrderItemStatusDto = { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: total }
          return updatePurchaseOrderItemStatus(venueId, o.poId, o.itemId, data, staffId)
        },
      ],
      [
        'móvil sin número de envío',
        (o, delta = 1.0004) => receiveStock(o.poId, venueId, [{ itemId: o.itemId, receivedQuantity: delta }], staffId),
      ],
    ]

    it.each(caminos)('%s con 1.0004 kg — apagado entra 1.000; prendido 400 sin escribir', async (_c, recibir) => {
      const o = await orden()
      const antes = await foto([o.rm])
      const e = await errorDe(recibir(o))
      if (prendido) {
        expect(e).toMatchObject({ statusCode: 400, message: expect.stringMatching(PRECISION) })
        expect(await foto([o.rm])).toEqual(antes)
        expect(await recibido(o.itemId)).toBe('0')
      } else {
        expect(e).toBeNull()
        expect(await saldo(o.rm)).toBe('1')
        expect(await recibido(o.itemId)).toBe('1')
      }
    })

    // Codex r1 #5 (A4): un renglón que ya recibió apagado no lleva la tarifa (T6) y el importe sale de la cantidad recibida.
    it.each(caminos)(
      '%s, Codex r1 #5: tras 1 kg apagado, otra entrega de 1 − 0.9 kg a $500.05 — prendido el lote nuevo vale $50.01',
      async (_c, recibir) => {
        const o = await orden('500.05')
        await ponerModoDeLotes(null)
        expect(await errorDe(recibir(o, 1, 1))).toBeNull()
        await ponerModoDeLotes(prendido ? new Date() : null)
        expect(await errorDe(recibir(o, UN_DECIMO_EN_JS, 1.2 - 0.1))).toBeNull()
        const { cantidad, valor } = await importeDelLote(o.rm)
        expect([cantidad, valor]).toEqual(prendido ? ['0.1', '50.01'] : ['0.1', null])
        expect(await recibido(o.itemId)).toBe('1.1')
      },
    )

    // ── Codex r2 #1 (B1): lo que se valida es lo que se convierte ──────────
    // 1.4999999999999996 y 15.000000000000002 pasan la validación como 1.500 y 15.000 (15 dígitos), pero son otro número: la
    // conversión g → kg del primero cae justo en medio (0.0014999… → 0.001 contra 0.0015 → 0.002) y el segundo pasa lo ordenado.
    const RUIDO_DE_1_5 = 1.4999999999999996
    const RUIDO_DE_15 = 15.000000000000002

    /** 15 g por $150 de un insumo que se guarda en kg. */
    async function ordenEnGramos() {
      const o = await orden('10000')
      await prisma.purchaseOrderItem.update({
        where: { id: o.itemId },
        data: { unit: Unit.GRAM, quantityOrdered: N(15), unitPrice: N(10), total: N(150) },
      })
      return o
    }
    /** Lo que deja una recepción: su error, el lote nuevo con su importe y movimientos, lo recibido del renglón y el saldo. */
    async function recibirYVer(recibir: Camino, q: number) {
      const o = await ordenEnGramos()
      const e = await errorDe(recibir(o, q, q))
      const lote = (await prisma.stockBatch.count({ where: { rawMaterialId: o.rm } })) ? await importeDelLote(o.rm) : null
      return { error: e?.statusCode ?? null, lote, recibido: await recibido(o.itemId), saldo: await saldo(o.rm) }
    }

    it.each(caminos)('%s, Codex r2 #1: 1.4999999999999996 g de un insumo en kg — prendido igual que 1.5 g exacto', async (_c, recibir) => {
      const exacto = await recibirYVer(recibir, 1.5)
      const conRuido = await recibirYVer(recibir, RUIDO_DE_1_5)
      if (prendido) {
        expect(exacto).toMatchObject({ error: null, lote: { cantidad: '0.002', valor: '20' }, recibido: '1.5', saldo: '0.002' })
        expect(conRuido).toEqual(exacto)
      } else {
        // Apagado, lo de hoy: el número que llegó es el que se convierte.
        expect(conRuido).toMatchObject({ error: null, recibido: '1.5', saldo: '0.001', lote: { cantidad: '0.001', valor: null } })
      }
    })

    it.each(caminos)(
      '%s, Codex r2 #1: todo lo ordenado con ruido (15.000000000000002 g) — prendido igual que 15 g exacto',
      async (_c, recibir) => {
        const exacto = await recibirYVer(recibir, 15)
        const conRuido = await recibirYVer(recibir, RUIDO_DE_15)
        if (prendido) {
          expect(exacto).toMatchObject({ error: null, lote: { cantidad: '0.015', valor: '150' }, recibido: '15', saldo: '0.015' })
          expect(conRuido).toEqual(exacto)
        } else {
          // Apagado, lo de hoy: el número que llegó pasa lo ordenado y se rechaza.
          expect(conRuido).toMatchObject({ error: 400, lote: null, recibido: '0', saldo: '0' })
        }
      },
    )
  })
})
