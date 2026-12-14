/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1, T12a — la prueba de punta a punta de la PROMESA, contra PostgreSQL real.
 *
 * Es UNA historia, en orden: cada `it` es un paso y depende del anterior (estado compartido del `describe`).
 *
 * Escena: un negocio de prueba (el ORIGEN) y otro de la misma organización (el DESTINO de un traslado). Un insumo en kg con un
 * platillo de receta (1 kg por porción), un insumo de destino en kg y un insumo en cajas (pieza). Se siembra sólo la escena (negocios,
 * insumos, platillo, proveedor y órdenes de compra); cada paso llama al SERVICIO real.
 *
 * Acto 1 · apagado, como hoy
 *   1. Se compran 3 kg a $10 (lote A) y 3 kg a $3.3333 = $10.00 (lote B) por la recepción real; nacen sin importe.
 *      Y 0.5 kg a $2.0099 de otro insumo (lote D), que no se vuelve a tocar.
 *   2. Una venta toma 1 kg de A (FIFO): el movimiento vale 1 × 10 = $10.0000 sin redondear y A no guarda importe.
 *
 * Acto 2 · la red de seguridad, a la mitad (SQL literal de la tarea y del rescate, como en `lotesConImporte.carga`)
 *   3. La carga falla a media carga: nada cambió (ningún lote con importe, `loadedAt` nulo, memoria apagada); una venta escribe como hoy.
 *   4. Un rescate, y la tarea atrasada vuelve después: ya no deja boleto; el arranque no carga y queda apagado.
 *   5. Rescate y carga a la vez, rescate primero: la carga lo espera (visto en `pg_locks`), no tiene boleto y arranca apagada.
 *   6. Carga y rescate a la vez, carga primero (encendido completo): el rescate la espera; carga y arranca prendida. Cada lote viejo
 *      queda con su importe inicial (A $10.00, B $10.00; y D $1.01 y no $1.00, que separa las dos ramas de la carga) y un arranque posterior con la variable borrada sigue prendido.
 *
 * Acto 3 · prendido, la promesa (después de CADA paso, I1 al centavo en cada lote del origen, del destino y de las cajas)
 *   7. 1 lb a $100 por la recepción real: lote C de 0.454 kg por $100.00.
 *   8. Tres ventas (A entero $10.00; B 1 de 3 → $3.33; B 1 de 2 → $3.34).  9. Se cancela la segunda: B recupera $3.33.
 *  10. Merma de 1.8 kg de B: $5.99.
 *  11. Traslado de la mitad de lo que queda (0.327 kg: B 0.2 kg $0.67 + C 0.127 kg $27.97 = $28.64), recibido en 0.15 + 0.177 kg.
 *  12. 3 cajas por $1,234.57 recibidas de una vez: $1,234.57.  13. Otra igual de 1 en 1: 3 × $411.52 = $1,234.56.
 *  14. Reembolso con regreso al inventario de la tercera venta: el crédito al costo de ventas es lo que salió de ella, $3.34.
 *  15. Al final, I1 de todos los lotes y el inventario de cada insumo.
 *
 * NO afirma «se vende sin existencia y luego se compra» (es de F4).
 *
 * Las cuentas a mano usan R1 (salida: `RV × q ÷ RQ` en centavos, todo `RV` si vacía el lote), R3 de compras (`centavos(total × Δ ÷
 * ordenado)`), R3 de traslados (`V(c) = centavos(T × c ÷ N)`, cada tramo `V(c2) − V(c1)`), E19 (la cancelación regresa al lote lo que
 * salió de él) y E15 (el regreso de una venta nueva vale lo que salió de esa venta). `centavos` redondea la mitad hacia arriba.
 *
 * I1 por lote: importe inicial + Σ movimientos ligados − importe en venta = lo pagado de deuda (aquí siempre 0: no hay saldo negativo).
 * El importe inicial de un lote viejo es lo que le dio la carga, y sus movimientos de antes de la carga no cuentan; el de un lote que
 * nace prendido es 0 (su entrada es un movimiento). Es el `pagoDeDeuda` de las hermanas (`…cancelaciones`, `…traslados`) más eso.
 *
 * La carga toca TODOS los lotes de la base: se fotografían antes y se regresan al terminar (también si falla), junto con la fila
 * `lotes` sin fechas, sin fila `deuda` y la memoria apagada. Los cruces se ven en `pg_locks`, nunca con `sleep` ni `Promise.all` a ciegas.
 */
import { randomUUID } from 'node:crypto'
import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { restockOrderItems } from '@/services/dashboard/inventoryRestock.service'
import { receivePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { LLAVE_DE_LA_CARGA, tomarCandadoExclusivoDeLaCarga } from '@/services/inventory/candadoDeLaCarga'
import {
  encenderAlArrancar,
  INTERRUPTORES_DEL_BINARIO,
  type InterruptorConocido,
  type ModoAlArrancar,
} from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, interruptorDeLotes } from '@/services/inventory/importeDelLote'
import { applyCustomerReturnPosting, applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { logWaste } from '@/services/shared/inventoryWaste.service'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(120_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const pesos = (v: Prisma.Decimal.Value | null | undefined) => (v == null ? null : N(v).toFixed(2))
const cant = (v: Prisma.Decimal.Value) => N(v).toFixed(3)
const DIA = 86_400_000
const PIDE = { IMPORTE_DE_LOTES: 'prendido' } as const
const LOTES = INTERRUPTORES_DEL_BINARIO[0]

/** Una promesa que se resuelve desde afuera (para sostener una transacción abierta). */
function compuerta() {
  let abrir!: () => void
  const promesa = new Promise<void>(r => (abrir = r))
  return { promesa, abrir }
}

/** Espera a que `condicion` se cumpla (consultando la base), con tope. Devuelve si se cumplió. */
async function hasta(condicion: () => Promise<boolean>, ms = 20_000): Promise<boolean> {
  const limite = Date.now() + ms
  while (Date.now() < limite) {
    if (await condicion()) return true
    await new Promise(r => setTimeout(r, 50))
  }
  return false
}

/** El registro de interruptores de verdad, con una espía en la carga de `lotes` (corre la carga real). */
function conEspia() {
  const cargar = jest.fn(LOTES.cargar)
  const interruptores: InterruptorConocido[] = [{ ...LOTES, cargar }]
  return { cargar, interruptores }
}

type Lote = { id: string; q: string; rv: string | null; status: BatchStatus }

describe('lotes con importe · la promesa de punta a punta (T12a)', () => {
  const inicioDeLaPrueba = new Date(Date.now() - 60 * 60 * 1000)
  let orgId: string, origen: string, destino: string, staffId: string, categoryId: string, supplierId: string
  let rmKg: string, rmDestino: string, rmCajas: string, rmD: string, platillo: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`
  let foto: Array<{ id: string; rv: string | null }> = []

  // Lotes viejos y lo que les dio la carga (I1), y los movimientos que existían antes de la carga (no cuentan para I1).
  const lote: Record<'A' | 'B' | 'C' | 'D', string> = { A: '', B: '', C: '', D: '' }
  const inicialDe = new Map<string, Prisma.Decimal>()
  let antesDeLaCarga = new Set<string>()
  // Las ventas del acto 3 (la segunda se cancela; la tercera se reembolsa).
  const ventas: Array<{ orderId: string; itemId: string }> = []
  let traslado: { id: string; itemId: string }

  // ── la tarea programada y el rescate, con su SQL literal (igual que `lotesConImporte.carga`) ───────────────

  const inicioDeLaTarea = async () => (await prisma.$queryRaw<Array<{ inicio: string }>>`SELECT now()::text AS inicio`)[0].inicio
  const tarea = (inicio: string) =>
    prisma.$executeRaw`
      UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '10 minutes'
       WHERE id = 'lotes' AND "loadedAt" IS NULL AND ("rescateEn" IS NULL OR "rescateEn" < ${inicio}::timestamptz)`
  const ponerBoleto = async () => expect(await tarea(await inicioDeLaTarea())).toBe(1)
  const rescate = (o: { tomado?: () => void; aparcar?: Promise<void> } = {}) =>
    prisma.$transaction(
      async tx => {
        await tomarCandadoExclusivoDeLaCarga(tx)
        await tx.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = null, "rescateEn" = clock_timestamp() WHERE id = 'lotes'`
        o.tomado?.()
        if (o.aparcar) await o.aparcar
      },
      { timeout: 30_000 },
    )
  const esperandoElCandado = async () =>
    (
      await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted
           AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${LLAVE_DE_LA_CARGA}::text, 0)`
    )[0].n
  const filaLotes = async () =>
    (
      await prisma.$queryRaw<Array<{ loadedAt: Date | null; boletoHasta: Date | null; rescateEn: Date | null }>>`
        SELECT "loadedAt", "boletoHasta", "rescateEn" FROM "ValuationSwitch" WHERE id = 'lotes'`
    )[0]
  async function dejarComoEstaba() {
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = NULL, "boletoHasta" = NULL, "rescateEn" = NULL WHERE id = 'lotes'`
    await prisma.$executeRaw`DELETE FROM "ValuationSwitch" WHERE id = 'deuda'`
    fijarInterruptorDeLotes(null)
  }

  // ── escena ────────────────────────────────────────────────────────────────

  beforeAll(async () => {
    await dejarComoEstaba()
    foto = await prisma.$queryRaw<Array<{ id: string; rv: string | null }>>`SELECT id, "remainingValue"::text AS rv FROM "StockBatch"`
    orgId = (await prisma.organization.create({ data: { name: `Org promesa ${tag()}`, email: `prom-${tag()}@t.mx`, phone: '5555555555' } }))
      .id
    origen = (
      await prisma.venue.create({ data: { organizationId: orgId, name: `Origen ${tag()}`, slug: `prom-o-${tag()}`, status: 'ACTIVE' } })
    ).id
    destino = (
      await prisma.venue.create({ data: { organizationId: orgId, name: `Destino ${tag()}`, slug: `prom-d-${tag()}`, status: 'ACTIVE' } })
    ).id
    staffId = (await prisma.staff.create({ data: { email: `prom-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Promesa' } })).id
    await prisma.staffVenue.create({ data: { staffId, venueId: origen, role: 'MANAGER', active: true } })
    // Los traslados exigen el módulo de inventario en las dos sucursales.
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [
        { venueId: origen, featureId: feature.id, monthlyPrice: 0 },
        { venueId: destino, featureId: feature.id, monthlyPrice: 0 },
      ],
    })
    const insumo = async (venueId: string, unit: Unit, unitType: UnitType) =>
      (
        await prisma.rawMaterial.create({
          data: {
            venueId,
            name: `Insumo ${tag()}`,
            sku: `MP-${tag()}`,
            currentStock: N(0),
            unit,
            unitType,
            minimumStock: N(0),
            reorderPoint: N(0),
            costPerUnit: N(10),
            avgCostPerUnit: N(10),
          },
        })
      ).id
    rmKg = await insumo(origen, Unit.KILOGRAM, UnitType.WEIGHT)
    rmDestino = await insumo(destino, Unit.KILOGRAM, UnitType.WEIGHT)
    rmCajas = await insumo(origen, Unit.PIECE, UnitType.COUNT)
    // Un insumo que sólo se compra con el interruptor apagado y no se vuelve a tocar: su lote viejo (D) separa las dos ramas de la carga.
    rmD = await insumo(origen, Unit.KILOGRAM, UnitType.WEIGHT)
    categoryId = (await prisma.menuCategory.create({ data: { venueId: origen, name: 'Cat', slug: `cprom-${tag()}` } })).id
    platillo = (
      await prisma.product.create({
        data: {
          venueId: origen,
          categoryId,
          name: `Platillo ${tag()}`,
          sku: `SKU-${tag()}`,
          price: '100.00',
          trackInventory: true,
          inventoryMethod: 'RECIPE',
        },
      })
    ).id
    await prisma.recipe.create({
      data: { productId: platillo, totalCost: N(1), lines: { create: [{ rawMaterialId: rmKg, quantity: N(1), unit: Unit.KILOGRAM }] } },
    })
    supplierId = (await prisma.supplier.create({ data: { venueId: origen, name: `Proveedor ${tag()}` } })).id
  })

  afterAll(async () => {
    try {
      await dejarComoEstaba()
      // Los lotes que ya había regresan a su importe (la carga los tocó todos); los de esta prueba se borran abajo.
      if (foto.length > 0) {
        await prisma.$executeRaw`
          UPDATE "StockBatch" sb SET "remainingValue" = f.rv::numeric
            FROM unnest(${foto.map(f => f.id)}::text[], ${foto.map(f => f.rv)}::text[]) AS f(id, rv)
           WHERE sb.id = f.id`
      }
    } finally {
      // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
      if (orgId && origen && destino && staffId) {
        const venues = { in: [origen, destino] }
        await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
        await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
        await prisma.inventoryWasteReport.deleteMany({ where: { venueId: venues } })
        await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: venues } } })
        await prisma.inventoryPosting.deleteMany({ where: { venueId: venues } })
        await prisma.payment.deleteMany({ where: { venueId: venues } })
        await prisma.orderItem.deleteMany({ where: { order: { venueId: venues } } })
        await prisma.order.deleteMany({ where: { venueId: venues } })
        await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: venues } } } })
        await prisma.recipe.deleteMany({ where: { product: { venueId: venues } } })
        await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
        await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
        await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: venues } } })
        await prisma.purchaseOrder.deleteMany({ where: { venueId: venues } })
        await prisma.supplier.deleteMany({ where: { venueId: venues } })
        await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
        await prisma.product.deleteMany({ where: { venueId: venues } })
        await prisma.menuCategory.deleteMany({ where: { venueId: venues } })
        await prisma.activityLog.deleteMany({ where: { venueId: venues } })
        await prisma.staffVenue.deleteMany({ where: { staffId } })
        await prisma.staff.deleteMany({ where: { id: staffId } })
        await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
        await prisma.venue.deleteMany({ where: { id: venues } })
        await prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } })
        await prisma.organization.deleteMany({ where: { id: orgId } })
      }
    }
  })

  // ── pasos con el servicio real ────────────────────────────────────────────

  /** Una orden de compra confirmada con un renglón; devuelve la orden y el renglón. */
  async function ordenDeCompra(rm: string, unidad: Unit, pedido: string, precio: string, total: string) {
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId: origen,
        supplierId,
        orderNumber: `OC-${tag()}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: N(total),
        taxAmount: N(0),
        total: N(total),
      },
    })
    const renglon = await prisma.purchaseOrderItem.create({
      data: {
        purchaseOrderId: po.id,
        rawMaterialId: rm,
        quantityOrdered: N(pedido),
        quantityReceived: N(0),
        receiveStatus: PurchaseOrderItemStatus.PENDING,
        unit: unidad,
        unitPrice: N(precio),
        total: N(total),
      },
    })
    return { poId: po.id, renglon: renglon.id }
  }

  /** «Recibir» del panel (E8), con la fecha de recepción que dice el caso. */
  const recibirCompra = (oc: { poId: string; renglon: string }, cantidad: number, recibida = new Date()) =>
    receivePurchaseOrder(
      origen,
      oc.poId,
      { receivedDate: recibida.toISOString(), items: [{ purchaseOrderItemId: oc.renglon, quantityReceived: cantidad }] } as any,
      staffId,
    )

  /** Una venta del platillo (1 kg) por el vale real de inventario. */
  async function vender() {
    const order = await prisma.order.create({
      data: { venueId: origen, orderNumber: `PROM-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId: platillo, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId: origen,
        orderId: order.id,
        items: [{ id: item.id, productId: platillo, quantity: 1, modifiers: [] }],
      }),
    )
    await applySalePosting(posting.id)
    return { orderId: order.id, itemId: item.id }
  }

  /** Las salidas de una venta: [lote, importe del movimiento]. */
  const salidasDe = async (orderId: string, decimales: number) =>
    (
      await prisma.rawMaterialMovement.findMany({
        where: { reference: orderId, type: RawMaterialMovementType.USAGE },
        select: { batchId: true, costImpact: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 10,
      })
    ).map(m => [m.batchId, N(m.costImpact ?? 0).toFixed(decimales)])

  const leerLote = async (id: string): Promise<Lote> => {
    const l = await prisma.stockBatch.findUniqueOrThrow({
      where: { id },
      select: { id: true, remainingQuantity: true, remainingValue: true, status: true },
    })
    return { id: l.id, q: cant(l.remainingQuantity), rv: pesos(l.remainingValue), status: l.status }
  }
  /** [cantidad, importe] de un lote. */
  const qv = async (id: string) => {
    const l = await leerLote(id)
    return [l.q, l.rv]
  }
  const lotesDe = async (rm: string): Promise<Lote[]> =>
    (
      await prisma.stockBatch.findMany({
        where: { rawMaterialId: rm },
        select: { id: true, remainingQuantity: true, remainingValue: true, status: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 20,
      })
    ).map(l => ({ id: l.id, q: cant(l.remainingQuantity), rv: pesos(l.remainingValue), status: l.status }))
  const loteDelRenglon = async (renglon: string) =>
    (await prisma.stockBatch.findFirstOrThrow({ where: { purchaseOrderItemId: renglon }, select: { id: true } })).id
  const saldo = async (rm: string) => cant((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm } })).currentStock)

  /**
   * I1 de un lote: importe inicial + Σ movimientos ligados (sin los de antes de la carga) − importe en venta (ACTIVE o DEPLETED; 0 si
   * está retenido o caducado). Es lo que pagó deuda. Extiende el `pagoDeDeuda` de `…cancelaciones` y `…traslados`.
   */
  async function pagoDeDeuda(batchId: string) {
    const l = await prisma.stockBatch.findUniqueOrThrow({ where: { id: batchId }, select: { status: true, remainingValue: true } })
    const enVenta = l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED ? N(l.remainingValue ?? 0) : N(0)
    const movs = await prisma.rawMaterialMovement.findMany({ where: { batchId }, select: { id: true, costImpact: true }, take: 50 })
    return movs
      .filter(m => !antesDeLaCarga.has(m.id))
      .reduce((s, m) => s.add(m.costImpact ?? 0), inicialDe.get(batchId) ?? N(0))
      .sub(enVenta)
      .toFixed(4) // a la escala del movimiento: un importe sin redondear a centavos deja residuo (0.0033) y no se esconde al redondear
  }

  /** I1 al centavo en TODOS los lotes del origen, del destino y de las cajas, y ningún lote sin importe ni en negativo. */
  async function cuadraI1() {
    const lotes = await prisma.stockBatch.findMany({
      where: { rawMaterialId: { in: [rmKg, rmDestino, rmCajas, rmD] } },
      select: { id: true, remainingQuantity: true, remainingValue: true },
      take: 50,
    })
    for (const l of lotes) {
      expect([l.id, l.remainingValue === null, N(l.remainingValue ?? 0).isNegative(), N(l.remainingQuantity).isNegative()]).toEqual([
        l.id,
        false,
        false,
        false,
      ])
      expect([l.id, await pagoDeDeuda(l.id)]).toEqual([l.id, '0.0000'])
    }
    return lotes.length
  }

  // ══ Acto 1 · apagado, como hoy ══════════════════════════════════════════════

  it('1 · apagado: se compran 3 kg a $10, 3 kg a $3.3333 y 0.5 kg a $2.0099 por la recepción real; los lotes nacen sin importe', async () => {
    const ocA = await ordenDeCompra(rmKg, Unit.KILOGRAM, '3', '10', '30')
    const ocB = await ordenDeCompra(rmKg, Unit.KILOGRAM, '3', '3.3333', '10')
    await recibirCompra(ocA, 3, new Date(Date.now() - 10 * DIA))
    await recibirCompra(ocB, 3, new Date(Date.now() - 9 * DIA))
    lote.A = await loteDelRenglon(ocA.renglon)
    lote.B = await loteDelRenglon(ocB.renglon)

    expect(await qv(lote.A)).toEqual(['3.000', null])
    expect(await qv(lote.B)).toEqual(['3.000', null])
    // Hoy la entrada vale precio × cantidad sin redondear: 10 × 3 = 30.0000; 3.3333 × 3 = 9.9999.
    const entradas = await prisma.rawMaterialMovement.findMany({
      where: { batchId: { in: [lote.A, lote.B] } },
      select: { batchId: true, costImpact: true },
      orderBy: { batchId: 'asc' },
      take: 5,
    })
    expect(Object.fromEntries(entradas.map(m => [m.batchId, N(m.costImpact!).toFixed(4)]))).toEqual({
      [lote.A]: '30.0000',
      [lote.B]: '9.9999',
    })

    // Lote D: 0.5 kg a $2.0099 de otro insumo. Hoy el movimiento vale 0.5 × 2.0099 = 1.00495, que la columna (escala 4) guarda como
    // 1.0050; el lote guarda 0.5 kg a $2.0099. Así las dos ramas de la carga dan números distintos (paso 6).
    const ocD = await ordenDeCompra(rmD, Unit.KILOGRAM, '0.5', '2.0099', '1.00')
    await recibirCompra(ocD, 0.5, new Date(Date.now() - 8 * DIA))
    lote.D = await loteDelRenglon(ocD.renglon)
    expect(await qv(lote.D)).toEqual(['0.500', null])
    const entradaD = await prisma.rawMaterialMovement.findMany({ where: { batchId: lote.D }, select: { costImpact: true }, take: 2 })
    expect(entradaD.map(m => N(m.costImpact!).toFixed(4))).toEqual(['1.0050'])
    const d = await prisma.stockBatch.findUniqueOrThrow({ where: { id: lote.D }, select: { costPerUnit: true } })
    expect(N(d.costPerUnit).toFixed(8)).toBe('2.00990000')
  })

  it('2 · apagado: una venta toma 1 kg del lote más viejo (A) por 1 × 10 = $10.0000, sin redondear y sin importe', async () => {
    const v = await vender()
    expect(await salidasDe(v.orderId, 4)).toEqual([[lote.A, '-10.0000']])
    expect(await qv(lote.A)).toEqual(['2.000', null])
    expect(await qv(lote.B)).toEqual(['3.000', null])
  })

  // ══ Acto 2 · la red de seguridad, a la mitad ════════════════════════════════

  it('3 · la carga falla a media carga: nada cambia, la memoria sigue apagada y una venta escribe como hoy', async () => {
    await ponerBoleto()
    const boleto = (await filaLotes()).boletoHasta
    const { cargar, interruptores } = conEspia()
    await expect(
      encenderAlArrancar(prisma, {
        variables: PIDE,
        interruptores,
        antesDeConfirmar: async () => {
          throw new Error('se cayó a media carga')
        },
      }),
    ).rejects.toThrow('se cayó a media carga')

    expect(cargar).toHaveBeenCalledTimes(1) // sí llegó a cargar…
    expect(await qv(lote.A)).toEqual(['2.000', null]) // …y Postgres lo deshizo entero
    expect(await qv(lote.B)).toEqual(['3.000', null])
    expect(await filaLotes()).toEqual({ loadedAt: null, boletoHasta: boleto, rescateEn: null })
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })

    // Los escritores siguen como hoy: otra venta toma 1 kg de A por 1 × 10 = $10.0000 y no escribe importe.
    const v = await vender()
    expect(await salidasDe(v.orderId, 4)).toEqual([[lote.A, '-10.0000']])
    expect(await qv(lote.A)).toEqual(['1.000', null])
  })

  it('4 · un rescate, y la tarea atrasada vuelve después: ya no deja boleto, no carga y se arranca apagado', async () => {
    const inicioAtrasado = await inicioDeLaTarea() // la tarea empezó ANTES del rescate…
    await rescate()
    expect(await tarea(inicioAtrasado)).toBe(0) // …y al volver ya no puede escribir el boleto
    expect((await filaLotes()).boletoHasta).toBeNull()

    const { cargar, interruptores } = conEspia()
    expect(await encenderAlArrancar(prisma, { variables: PIDE, interruptores })).toEqual([
      { id: 'lotes', modo: 'apagado', motivo: 'sin-boleto', loadedAt: null },
    ])
    expect(cargar).not.toHaveBeenCalled()
    expect(await qv(lote.A)).toEqual(['1.000', null])
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('5 · rescate y carga a la vez, el rescate primero: la carga espera su candado (pg_locks), no tiene boleto y arranca apagada', async () => {
    await ponerBoleto()
    const tomado = compuerta()
    const soltar = compuerta()
    const rescatado = rescate({ tomado: tomado.abrir, aparcar: soltar.promesa })
    const { cargar, interruptores } = conEspia()
    let carga: Promise<ModoAlArrancar[]> = Promise.resolve([])
    try {
      await aTiempo(tomado.promesa, 20_000, 'el rescate no tomó el candado')
      carga = encenderAlArrancar(prisma, { variables: PIDE, interruptores })
      expect(await hasta(async () => (await esperandoElCandado()) === 1)).toBe(true)
    } finally {
      soltar.abrir()
    }
    await rescatado
    expect(await carga).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'sin-boleto', loadedAt: null }])
    expect(cargar).not.toHaveBeenCalled()
    expect(await qv(lote.A)).toEqual(['1.000', null])
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('6 · carga y rescate a la vez, la carga primero: el rescate espera, la carga termina y arranca prendida; un reinicio sin la variable sigue prendido', async () => {
    // Los movimientos de antes de la carga no cuentan para I1 (el importe inicial ya los resume).
    const antes = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: { in: [rmKg, rmD] } },
      select: { id: true },
      take: 20,
    })
    antesDeLaCarga = new Set(antes.map(m => m.id))
    // Importe inicial (regla de la carga, a mano):
    //  A: 1 kg de 3 recibidos, tres movimientos → rama «cantidad × costo»: centavos(1 × 10) = $10.00.
    //  B: un solo movimiento de 3 kg = lo que le queda → rama «su entrada»: centavos(9.9999) = $10.00 (la otra rama daría lo mismo).
    //  D: un solo movimiento de 0.5 kg = lo que le queda → rama «su entrada»: centavos(1.0050) = $1.01. La otra rama daría
    //     centavos(0.5 × 2.0099 = 1.00495) = $1.00: aquí las dos ramas se separan.
    const esperado = { [lote.A]: '10.00', [lote.B]: '10.00', [lote.D]: '1.01' }

    await ponerBoleto()
    const enElGancho = compuerta()
    const soltar = compuerta()
    const carga = encenderAlArrancar(prisma, {
      variables: PIDE,
      antesDeConfirmar: async () => {
        enElGancho.abrir()
        await soltar.promesa
      },
    })
    let rescatado: Promise<void> = Promise.resolve()
    try {
      await aTiempo(enElGancho.promesa, 20_000, 'la carga no llegó a confirmar')
      rescatado = rescate()
      expect(await hasta(async () => (await esperandoElCandado()) === 1)).toBe(true)
    } finally {
      soltar.abrir()
    }
    const modos = await carga
    await rescatado

    expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) }])
    const fila = await filaLotes()
    expect(fila.loadedAt).toEqual(modos[0].loadedAt)
    expect(fila.rescateEn!.getTime()).toBeGreaterThanOrEqual(fila.loadedAt!.getTime())
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: modos[0].loadedAt })
    expect(await qv(lote.A)).toEqual(['1.000', esperado[lote.A]])
    expect(await qv(lote.B)).toEqual(['3.000', esperado[lote.B]])
    expect(await qv(lote.D)).toEqual(['0.500', esperado[lote.D]])
    for (const [id, inicial] of Object.entries(esperado)) inicialDe.set(id, N(inicial))

    // Un proceso nuevo, con la variable borrada: no recalcula y arranca prendido.
    fijarInterruptorDeLotes(null)
    const { cargar, interruptores } = conEspia()
    expect(await encenderAlArrancar(prisma, { variables: {}, interruptores })).toEqual([
      { id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt: modos[0].loadedAt },
    ])
    expect(cargar).not.toHaveBeenCalled()
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: modos[0].loadedAt })
    expect(await cuadraI1()).toBe(3)
  })

  // ══ Acto 3 · prendido, la promesa ═══════════════════════════════════════════

  it('7 · 1 lb a $100 de un insumo en kg, por la recepción real: un lote de 0.454 kg por $100.00', async () => {
    expect(interruptorDeLotes().prendido).toBe(true)
    const oc = await ordenDeCompra(rmKg, Unit.POUND, '1', '100', '100')
    await recibirCompra(oc, 1)
    lote.C = await loteDelRenglon(oc.renglon)
    // R3: recibida completa, el total exacto: centavos(100 × 0.454 ÷ 0.454) = $100.00 (no 0.454 × 220.46 = $100.09).
    expect(await qv(lote.C)).toEqual(['0.454', '100.00'])
    const entradasC = await prisma.rawMaterialMovement.findMany({ where: { batchId: lote.C }, select: { costImpact: true }, take: 2 })
    expect(entradasC.map(m => pesos(m.costImpact))).toEqual(['100.00'])
    expect(await saldo(rmKg)).toBe('4.454')
    expect(await cuadraI1()).toBe(4)
  })

  it('8 · tres ventas: A entero $10.00; B 1 de 3 kg → $3.33; B 1 de 2 kg → $3.34', async () => {
    // R1, venta 1: 1 kg = todo A → se lleva todo su importe, $10.00; A queda 0 kg, $0.00.
    ventas.push(await vender())
    expect(await salidasDe(ventas[0].orderId, 2)).toEqual([[lote.A, '-10.00']])
    expect(await qv(lote.A)).toEqual(['0.000', '0.00'])
    expect(await cuadraI1()).toBe(4)

    // R1, venta 2: B 1 de 3 kg → centavos(10.00 × 1 ÷ 3 = 3.3333…) = $3.33; B queda 2 kg, $6.67.
    ventas.push(await vender())
    expect(await salidasDe(ventas[1].orderId, 2)).toEqual([[lote.B, '-3.33']])
    expect(await qv(lote.B)).toEqual(['2.000', '6.67'])
    expect(await cuadraI1()).toBe(4)

    // R1, venta 3: B 1 de 2 kg → centavos(6.67 × 1 ÷ 2 = 3.335) = $3.34 (la mitad hacia arriba); B queda 1 kg, $3.33.
    ventas.push(await vender())
    expect(await salidasDe(ventas[2].orderId, 2)).toEqual([[lote.B, '-3.34']])
    expect(await qv(lote.B)).toEqual(['1.000', '3.33'])
    expect(await qv(lote.C)).toEqual(['0.454', '100.00'])
    expect(await saldo(rmKg)).toBe('1.454')
    expect(await cuadraI1()).toBe(4)
  })

  it('9 · se cancela la segunda venta: a B regresa lo que salió de él, 1 kg y $3.33', async () => {
    const r = await reverseSalePosting({ venueId: origen, orderId: ventas[1].orderId, reason: 'prueba de la promesa' })
    expect(r.outcome).toBe('REVERSED')
    // E19: B 1 kg $3.33 + 1 kg $3.33 = 2 kg, $6.66.
    expect(await qv(lote.B)).toEqual(['2.000', '6.66'])
    const devolucion = await prisma.rawMaterialMovement.findMany({
      where: { reference: ventas[1].orderId, type: RawMaterialMovementType.ADJUSTMENT },
      select: { batchId: true, costImpact: true },
      take: 5,
    })
    expect(devolucion.map(m => [m.batchId, pesos(m.costImpact)])).toEqual([[lote.B, '3.33']])
    expect(await saldo(rmKg)).toBe('2.454')
    expect(await cuadraI1()).toBe(4)
  })

  it('10 · una merma de 1.8 kg sale de B: centavos(6.66 × 1.8 ÷ 2 = 5.994) = $5.99', async () => {
    await logWaste(origen, staffId, {
      itemType: 'RAW_MATERIAL',
      itemId: rmKg,
      quantity: 1.8,
      unit: 'KILOGRAM',
      reasonCode: 'OTHER',
      note: 'Prueba de la promesa',
      idempotencyKey: randomUUID(),
      source: 'DASHBOARD',
    })
    // B queda 0.2 kg, $6.66 − $5.99 = $0.67.
    expect(await qv(lote.B)).toEqual(['0.200', '0.67'])
    const mermas = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: rmKg, type: RawMaterialMovementType.SPOILAGE },
      select: { batchId: true, costImpact: true },
      take: 5,
    })
    expect(mermas.map(m => [m.batchId, pesos(m.costImpact)])).toEqual([[lote.B, '-5.99']])
    const reporte = await prisma.inventoryWasteReport.findFirstOrThrow({ where: { venueId: origen }, select: { costImpact: true } })
    expect(pesos(reporte.costImpact)).toBe('5.99')
    expect(await saldo(rmKg)).toBe('0.654')
    expect(await cuadraI1()).toBe(4)
  })

  it('11a · traslado de la mitad de lo que queda (0.327 kg): sale B entero $0.67 y 0.127 kg de C por $27.97', async () => {
    const t = await createInterVenueTransfer(
      origen,
      {
        mode: InterVenueTransferMode.PUSH,
        sourceVenueId: origen,
        destinationVenueId: destino,
        items: [{ sourceRawMaterialId: rmKg, destinationRawMaterialId: rmDestino, quantity: '0.327' }],
      },
      staffId,
    )
    traslado = { id: t.id, itemId: t.items[0].id }
    await dispatchInterVenueTransfer(
      origen,
      t.id,
      { idempotencyKey: randomUUID(), items: [{ itemId: traslado.itemId, quantity: '0.327' }] },
      staffId,
    )
    // R1: B 0.2 de 0.2 kg → todo su importe, $0.67. C 0.127 de 0.454 kg → centavos(100 × 0.127 ÷ 0.454 = 27.9735…) = $27.97.
    const asignaciones = await prisma.interVenueTransferAllocation.findMany({
      where: { itemId: traslado.itemId },
      select: { quantityDispatched: true, valueDispatched: true },
      orderBy: { allocationOrder: 'asc' },
      take: 5,
    })
    expect(asignaciones.map(a => [cant(a.quantityDispatched), pesos(a.valueDispatched)])).toEqual([
      ['0.200', '0.67'],
      ['0.127', '27.97'],
    ])
    expect(await qv(lote.B)).toEqual(['0.000', '0.00'])
    // C queda 0.327 kg, $100.00 − $27.97 = $72.03.
    expect(await qv(lote.C)).toEqual(['0.327', '72.03'])
    expect(await saldo(rmKg)).toBe('0.327')
    expect(await cuadraI1()).toBe(4)
  })

  it('11b · se recibe la primera parte, 0.15 kg: V(0.15) de la asignación de B = centavos(0.67 × 0.15 ÷ 0.2 = 0.5025) = $0.50', async () => {
    await receiveInterVenueTransfer(
      destino,
      traslado.id,
      { idempotencyKey: randomUUID(), items: [{ itemId: traslado.itemId, quantity: '0.15' }] },
      staffId,
    )
    expect((await lotesDe(rmDestino)).map(l => [l.q, l.rv])).toEqual([['0.150', '0.50']])
    expect(await saldo(rmDestino)).toBe('0.150')
    expect(await cuadraI1()).toBe(5)
  })

  it('11c · se recibe el resto, 0.177 kg: $0.67 − $0.50 = $0.17 del tramo de B y V(0.127) = $27.97 de C; llegan los $28.64', async () => {
    await receiveInterVenueTransfer(
      destino,
      traslado.id,
      { idempotencyKey: randomUUID(), items: [{ itemId: traslado.itemId, quantity: '0.177' }] },
      staffId,
    )
    const entradas = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: rmDestino, type: RawMaterialMovementType.TRANSFER_IN },
      select: { costImpact: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 5,
    })
    // 0.17 y 27.97 nacen en la misma transacción: su orden lo decide el id, así que se comparan ordenadas.
    expect(entradas.map(m => pesos(m.costImpact)).sort()).toEqual(['0.17', '0.50', '27.97'])
    // El lote de la asignación de B junta sus dos tramos: 0.2 kg, $0.67; el de C: 0.127 kg, $27.97.
    expect((await lotesDe(rmDestino)).map(l => [l.q, l.rv])).toEqual([
      ['0.200', '0.67'],
      ['0.127', '27.97'],
    ])
    // I4: lo que llegó suma lo que salió del origen, $0.67 + $27.97 = $28.64.
    expect(entradas.reduce((s, m) => s.add(m.costImpact!), N(0)).toFixed(2)).toBe('28.64')
    expect(await saldo(rmDestino)).toBe('0.327')
    expect(await cuadraI1()).toBe(6)
  })

  it('12 · 3 cajas por $1,234.57 recibidas de una vez: un lote de 3 por $1,234.57', async () => {
    const oc = await ordenDeCompra(rmCajas, Unit.PIECE, '3', '411.5233', '1234.57')
    await recibirCompra(oc, 3)
    // R3: recibida completa, el total exacto: centavos(1,234.57 × 3 ÷ 3) = $1,234.57.
    expect(await qv(await loteDelRenglon(oc.renglon))).toEqual(['3.000', '1234.57'])
    expect(await cuadraI1()).toBe(7)
  })

  it('13 · otra orden igual recibida de 1 en 1: 3 × centavos(1,234.57 × 1 ÷ 3 = 411.5233…) = 3 × $411.52 = $1,234.56', async () => {
    const oc = await ordenDeCompra(rmCajas, Unit.PIECE, '3', '411.5233', '1234.57')
    for (let i = 0; i < 3; i++) await recibirCompra(oc, 1)
    const lotes = await prisma.stockBatch.findMany({
      where: { purchaseOrderItemId: oc.renglon },
      select: { remainingValue: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 5,
    })
    // R3 de compras vale cada entrega por su Δ: centavos(1,234.57 × 1 ÷ 3) = $411.52 cada una; suman $1,234.56 (el límite declarado).
    expect(lotes.map(l => pesos(l.remainingValue))).toEqual(['411.52', '411.52', '411.52'])
    // El movimiento de cada entrega lleva el mismo importe en centavos (no 411.5233 sin redondear).
    const entradas = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: rmCajas, batchId: { not: null }, type: RawMaterialMovementType.PURCHASE },
      select: { costImpact: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    })
    expect(entradas.map(m => N(m.costImpact!).toFixed(4))).toEqual(['1234.5700', '411.5200', '411.5200', '411.5200'])
    expect(lotes.reduce((s, l) => s.add(l.remainingValue ?? 0), N(0)).toFixed(2)).toBe('1234.56')
    expect(await saldo(rmCajas)).toBe('6.000')
    expect(await cuadraI1()).toBe(10)
  })

  it('14 · reembolso con regreso al inventario de la tercera venta: el crédito al costo de ventas es lo que salió de ella, $3.34', async () => {
    const venta = ventas[2]
    const periodo = { from: inicioDeLaPrueba, to: new Date(Date.now() + 60 * 60 * 1000) }
    const costoAntes = await computePeriodCogsCents(origen, periodo.from, periodo.to)
    // El cobro del reembolso se inserta directo: el servicio de reembolso pide más escena (cobro original, comercio, permisos) de la
    // que vale la pena sembrar aquí; lo que se prueba empieza en el vale y la reposición, que sí son los del panel.
    const reembolso = await prisma.payment.create({
      data: {
        venueId: origen,
        orderId: venta.orderId,
        amount: N(-100),
        tipAmount: 0,
        netAmount: N(-100),
        feePercentage: 0,
        feeAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
      },
    })
    // El renglón del reembolso en su vale CUSTOMER_RETURN (como el panel, el POS y la TPV) y el regreso por el escritor real (E15).
    const regreso = await prisma.$transaction(tx =>
      anotarRegresoEnTx(tx, {
        venueId: origen,
        orderId: venta.orderId,
        refundPaymentId: reembolso.id,
        motivo: 'Devolución: regresa al inventario',
        reponer: [{ orderItemId: venta.itemId, productId: platillo, cantidad: 1 }],
        noReponer: [],
      }),
    )
    // Lo mismo que hace el reembolso del panel (`refund.dashboard.service.ts`): aplica el vale y repone por `restockOrderItems`, que
    // busca la línea del vale y arma el regreso (`inventoryRestock.service.ts`).
    expect(regreso.postingId).toEqual(expect.any(String))
    expect(regreso.recetas).toEqual([{ orderItemId: venta.itemId, quantity: 1 }])
    await applyCustomerReturnPosting(regreso.postingId!, staffId)
    await restockOrderItems({ venueId: origen, orderId: venta.orderId, items: regreso.recetas, refundPaymentId: reembolso.id, staffId })

    // E15, venta nueva: su fondo en este insumo es lo que salió de ella, 1 kg por $3.34; regresa 1 kg → $3.34.
    const filas = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: rmKg, reference: reembolso.id },
      select: { batchId: true, costImpact: true, cogsCredit: true, postingLineId: true },
      take: 2,
    })
    expect(filas).toHaveLength(1)
    const [fila] = filas
    // `restockItem` encontró la línea del renglón en el vale y ligó a ella el regreso (en una venta nueva el importe sale del fondo
    // de la venta, por la referencia del reembolso; la línea es lo que ata el regreso a SU vale).
    const lineas = await prisma.inventoryPostingLine.findMany({
      where: { postingId: regreso.postingId!, orderItemId: venta.itemId },
      select: { id: true },
      take: 2,
    })
    expect(lineas).toHaveLength(1)
    expect(fila.postingLineId).toBe(lineas[0].id)
    expect([pesos(fila.costImpact), pesos(fila.cogsCredit)]).toEqual(['3.34', '3.34'])
    expect(await qv(fila.batchId!)).toEqual(['1.000', '3.34'])
    // El costo de ventas baja exactamente lo que salió de esa venta: 334 centavos.
    expect((await computePeriodCogsCents(origen, periodo.from, periodo.to)) - costoAntes).toBe(-334)
    expect(await saldo(rmKg)).toBe('1.327')
    expect(await cuadraI1()).toBe(11)
  })

  it('15 · al final: I1 al centavo en los 11 lotes, y lo que guarda cada insumo', async () => {
    expect(await cuadraI1()).toBe(11)
    const guardado = async (rm: string) =>
      (await lotesDe(rm))
        .filter(l => l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED)
        .reduce((s, l) => s.add(l.rv ?? 0), N(0))
        .toFixed(2)
    // Origen en kg: A $0.00 + B $0.00 + C $72.03 + regreso $3.34 = $75.37.
    expect(await guardado(rmKg)).toBe('75.37')
    // Destino: $0.67 + $27.97 = $28.64. Cajas: $1,234.57 + $1,234.56 = $2,469.13.
    expect(await guardado(rmDestino)).toBe('28.64')
    expect(await guardado(rmCajas)).toBe('2469.13')
    // El lote D, intacto desde la carga: $1.01.
    expect(await guardado(rmD)).toBe('1.01')
  })
})
