/**
 * «Lotes con importe», F1, T8b (hz:77bc0e80:D41) — los REGRESOS de un reembolso, contra PostgreSQL real (prueba t7):
 *
 * - E15 (con renglón, D33) y E16 (sin renglón, D30) por el escritor real (`adjustStock`), con el interruptor prendido.
 * - Venta NUEVA (sus salidas son de después de la carga): una sola autoridad, su fondo. Lote = `cogsCredit` = `costImpact`, en
 *   centavos, y el costo de ventas (L1) suma ese crédito.
 * - Venta DE ANTES de la carga: la regla de hoy. Ninguna fila lleva las columnas del regreso y el costo de ventas da lo mismo que
 *   con el interruptor apagado (cada caso corre las dos veces, en negocios gemelos, y se comparan).
 * - Los cruces con otro escritor se fuerzan con candados reales (`aparcarLaSiguienteTransaccion`, `esperarBloqueado`), no por
 *   tiempos.
 *
 * Las ventas se siembran como en costoDeLoDevuelto.integration.test.ts: su vale SALE con un renglón por producto y lo que salió,
 * con el costo que se guardó al salir; lo que se prueba es el regreso y su lector.
 */
import {
  AreaSettlementRoute,
  AreaTicketStatus,
  BatchStatus,
  FulfillmentMode,
  Prisma,
  RawMaterialMovementType,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { applyCustomerReturnPosting } from '@/services/inventory/inventoryPosting.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { centavos } from '@/services/inventory/importeDelLote'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(90_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal.Value | null | undefined) => (v == null ? null : N(v).toFixed())
const HORA = 60 * 60 * 1000
const DIA = 24 * HORA

type Salida = { rm: string; kg: number; costo: string; cuando?: Date }
type FilaRegreso = {
  id: string
  quantity: Prisma.Decimal
  costImpact: Prisma.Decimal
  cogsCredit: Prisma.Decimal | null
  cogsCreditQuantity: Prisma.Decimal | null
  cogsCreditAfterReversal: boolean | null
  batchId: string | null
  createdAt: Date
  remainingValue: Prisma.Decimal | null
  remainingQuantity: Prisma.Decimal | null
}

describe('lotes con importe · regresos de un reembolso (T8b, t7)', () => {
  const ahora = Date.now()
  /** La carga del interruptor: las ventas nuevas descuentan después; las de antes, antes. */
  const CARGA = new Date(ahora - 60 * DIA)
  const ANTES = new Date(CARGA.getTime() - DIA)
  const estePeriodo = { from: new Date(ahora - HORA), to: new Date(ahora + 10 * HORA) }
  const mesPasado = { from: new Date(ahora - 45 * DIA), to: new Date(ahora - 35 * DIA) }
  const ambos = { from: mesPasado.from, to: estePeriodo.to }
  const EN_EL_MES_PASADO = new Date(ahora - 40 * DIA)

  const negocios: Array<{ orgId: string; venueId: string }> = []
  let venueId: string, categoryId: string, platilloId: string, areaId: string, terminalId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  /** Un negocio limpio: el costo de ventas de cada caso se lee sólo con sus filas. */
  async function nuevoNegocio() {
    const org = await prisma.organization.create({
      data: { name: `Org regresos ${tag()}`, email: `reg-${tag()}@t.mx`, phone: '5555555555' },
    })
    venueId = (await prisma.venue.create({ data: { organizationId: org.id, name: `V regresos ${tag()}`, slug: `vreg-${tag()}` } })).id
    negocios.push({ orgId: org.id, venueId })
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `creg-${tag()}` } })).id
    // Un platillo con receta sólo para anotar el renglón del regreso en el vale CUSTOMER_RETURN (como el panel y el POS); el insumo
    // y los kilos que regresan los decide cada caso al llamar al escritor.
    const rmReceta = await insumo()
    platilloId = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId,
          name: 'Platillo',
          sku: `SKU-REG-${tag()}`,
          price: '120.00',
          trackInventory: true,
          inventoryMethod: 'RECIPE',
          recipe: {
            create: {
              portionYield: 1,
              totalCost: N(1),
              lines: { create: [{ rawMaterialId: rmReceta, quantity: N(1), unit: Unit.KILOGRAM }] },
            },
          },
        },
      })
    ).id
    areaId = (
      await prisma.fulfillmentArea.create({
        data: { venueId, name: 'Cremería', fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID, settlementRoute: AreaSettlementRoute.AVOQADO },
      })
    ).id
    terminalId = (
      await prisma.terminal.create({
        data: {
          venueId,
          name: 'PC Cremería',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: `reg-${tag()}`,
          fulfillmentAreaId: areaId,
          canIssueAreaTickets: true,
        },
      })
    ).id
  }

  beforeEach(async () => {
    await ponerModoDeLotes(CARGA)
    await nuevoNegocio()
  })
  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    for (const { orgId, venueId: v } of negocios) {
      // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
      if (!orgId || !v) continue
      await prisma.areaTicket.deleteMany({ where: { venueId: v } })
      await prisma.terminal.deleteMany({ where: { venueId: v } })
      await prisma.fulfillmentArea.deleteMany({ where: { venueId: v } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: v } })
      await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: v } } })
      await prisma.inventoryPosting.deleteMany({ where: { venueId: v } })
      await prisma.payment.deleteMany({ where: { venueId: v } })
      await prisma.lowStockAlert.deleteMany({ where: { venueId: v } })
      await prisma.stockBatch.deleteMany({ where: { venueId: v } })
      await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: v } } } })
      await prisma.recipe.deleteMany({ where: { product: { venueId: v } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: v } })
      await prisma.order.deleteMany({ where: { venueId: v } })
      await prisma.product.deleteMany({ where: { venueId: v } })
      await prisma.menuCategory.deleteMany({ where: { venueId: v } })
      await prisma.activityLog.deleteMany({ where: { venueId: v } })
      await prisma.venue.deleteMany({ where: { id: v } })
      await prisma.organization.deleteMany({ where: { id: orgId } })
    }
  })

  // ── siembra ───────────────────────────────────────────────────────────────

  /** Insumo en KG con existencia (sin deuda: el lote del regreso guarda todo su importe) y su costo vigente. */
  async function insumo(costo = '55') {
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-${tag()}`,
          currentStock: N(100),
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

  /** El lote del que salió la venta (la reversa le regresa lo suyo). */
  const loteDe = new Map<string, string>()
  async function loteDeSalida(rm: string) {
    const ya = loteDe.get(rm)
    if (ya) return ya
    const id = (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: rm,
          venueId,
          batchNumber: `LS-${tag()}`,
          initialQuantity: N(100),
          remainingQuantity: N(100),
          unit: Unit.KILOGRAM,
          costPerUnit: N(50),
          remainingValue: N(5000),
          receivedDate: new Date(ahora - 90 * DIA),
          status: BatchStatus.ACTIVE,
        },
      })
    ).id
    loteDe.set(rm, id)
    return id
  }

  /** Lo que salió, con el costo que se guardó al salir: por renglón (`lineaId`) o por referencia (la orden), sin renglón. */
  async function salida(orderId: string, lineaId: string | null, s: Salida) {
    return prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId: s.rm,
        venueId,
        batchId: await loteDeSalida(s.rm),
        type: RawMaterialMovementType.USAGE,
        quantity: N(-s.kg),
        unit: Unit.KILOGRAM,
        previousStock: N(100),
        newStock: N(100 - s.kg),
        costImpact: N(s.costo).neg(),
        postingLineId: lineaId,
        reference: orderId,
        createdAt: s.cuando ?? new Date(),
      },
    })
  }

  const renglonDe = (orderId: string, clave: string) => `oi-${orderId}-${clave}`

  /** Una venta ya aplicada: su vale SALE con un renglón por clave y sus salidas. */
  async function venta(renglones: Record<string, Salida[]>, cuando = new Date()) {
    const orderId = (
      await prisma.order.create({
        data: { venueId, orderNumber: `REG-${tag()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
      })
    ).id
    const posting = await prisma.inventoryPosting.create({
      data: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE', orderId, status: 'APPLIED', appliedAt: cuando },
    })
    const lineas: Record<string, string> = {}
    for (const [clave, salidas] of Object.entries(renglones)) {
      const orderItemId = renglonDe(orderId, clave)
      const linea = await prisma.inventoryPostingLine.create({
        data: {
          postingId: posting.id,
          effectKey: orderItemId,
          orderItemId,
          productId: platilloId,
          expectedQuantityBase: N(1),
          appliedQuantityBase: N(1),
          status: 'APPLIED',
        },
      })
      lineas[clave] = linea.id
      for (const s of salidas) await salida(orderId, linea.id, { cuando, ...s })
    }
    return { orderId, lineas, postingId: posting.id }
  }

  /** Un vale por área cobrado en la caja de Avoqado: su salida guarda la orden, sin vale de venta ni renglón. */
  async function ventaPorVale(s: Salida) {
    const orderId = (
      await prisma.order.create({
        data: { venueId, orderNumber: `REGV-${tag()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
      })
    ).id
    await prisma.areaTicket.create({
      data: {
        venueId,
        orderId,
        fulfillmentAreaId: areaId,
        fulfillmentModeSnapshot: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.AVOQADO,
        code: `8${String(Date.now()).slice(-9)}${n}`,
        idempotencyKey: `reg-vale-${orderId}`,
        status: AreaTicketStatus.PAID,
        sourceTerminalId: terminalId,
        subtotal: N(240),
        taxAmount: N(0),
        total: N(240),
        pricingSnapshotHash: 'x'.repeat(64),
      },
    })
    await salida(orderId, null, s)
    return orderId
  }

  const reembolso = async (orderId: string) =>
    (
      await prisma.payment.create({
        data: {
          venueId,
          orderId,
          amount: N(-40),
          tipAmount: 0,
          netAmount: N(-40),
          feePercentage: 0,
          feeAmount: 0,
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REFUND',
        },
      })
    ).id

  /** Anota los renglones del reembolso en su vale CUSTOMER_RETURN (como el panel, el POS y la TPV) y devuelve sus líneas. */
  async function anotar(orderId: string, refundId: string, claves: string[]) {
    const regreso = await prisma.$transaction(tx =>
      anotarRegresoEnTx(tx, {
        venueId,
        orderId,
        refundPaymentId: refundId,
        motivo: 'Devolución: regresa al inventario',
        reponer: claves.map(c => ({ orderItemId: renglonDe(orderId, c), productId: platilloId, cantidad: 1 })),
        noReponer: [],
      }),
    )
    if (regreso.postingId) await applyCustomerReturnPosting(regreso.postingId)
    const lineas = await prisma.inventoryPostingLine.findMany({
      where: { postingId: regreso.postingId!, effectKey: { in: claves.map(c => renglonDe(orderId, c)) } },
      select: { id: true, effectKey: true },
      take: claves.length,
    })
    return Object.fromEntries(claves.map(c => [c, lineas.find(l => l.effectKey === renglonDe(orderId, c))!.id]))
  }

  /** E15 (D33): el regreso de `kg` del insumo por el renglón `clave` de ese reembolso, por el escritor real. */
  async function conRenglon(orderId: string, refundId: string, clave: string, rm: string, kg: number, lineaRegreso?: string) {
    const postingLineId = lineaRegreso ?? (await anotar(orderId, refundId, [clave]))[clave]
    await adjustStock(
      venueId,
      rm,
      { quantity: kg, type: RawMaterialMovementType.ADJUSTMENT, reason: 'Reembolso', reference: refundId },
      undefined,
      { postingLineId, orderId, orderItemId: renglonDe(orderId, clave) },
    )
  }

  /** E16 (D30): el regreso de `kg` sin renglón, con la referencia del reembolso (lo que hace `restockItem` sin renglón). */
  const sinRenglon = (refundId: string, rm: string, kg: number) =>
    adjustStock(venueId, rm, { quantity: kg, type: RawMaterialMovementType.ADJUSTMENT, reason: 'Reembolso', reference: refundId })

  /** Los regresos del insumo (ajustes que agregan con la referencia de un reembolso), con su lote, en orden. */
  const regresos = (rm: string) =>
    prisma.$queryRaw<FilaRegreso[]>`
      SELECT m.id, m.quantity, m."costImpact", m."cogsCredit", m."cogsCreditQuantity", m."cogsCreditAfterReversal", m."batchId",
             m."createdAt", b."remainingValue", b."remainingQuantity"
        FROM "RawMaterialMovement" m
        LEFT JOIN "StockBatch" b ON b.id = m."batchId"
       WHERE m."rawMaterialId" = ${rm} AND m.type = 'ADJUSTMENT' AND m.quantity > 0
         AND EXISTS (SELECT 1 FROM "Payment" p WHERE p.id = m.reference AND p.type = 'REFUND')
       ORDER BY m."createdAt", m.id`

  /** Venta nueva: cada regreso deja I1 (su lote nace con lo que acreditó) y lote = `cogsCredit` = `costImpact`, en centavos. */
  async function creditosNuevos(rm: string) {
    const filas = await regresos(rm)
    for (const f of filas) {
      expect(f.cogsCredit).not.toBeNull()
      expect(f.cogsCreditAfterReversal).not.toBeNull()
      expect(txt(f.costImpact)).toBe(txt(f.cogsCredit))
      expect(txt(f.remainingValue)).toBe(txt(f.cogsCredit))
      expect(txt(f.remainingQuantity)).toBe(txt(f.quantity))
      expect(txt(centavos(f.cogsCredit!))).toBe(txt(f.cogsCredit))
    }
    return filas.map(f => N(f.cogsCredit!).toFixed(2))
  }

  /** Venta de antes: ninguna fila lleva las columnas del regreso, y su lote nace con su valor de hoy a centavos (I1 al centavo). */
  async function regresosDeAntes(rm: string) {
    const filas = await regresos(rm)
    for (const f of filas) {
      expect([f.cogsCredit, f.cogsCreditQuantity, f.cogsCreditAfterReversal]).toEqual([null, null, null])
      expect(txt(f.remainingValue)).toBe(txt(centavos(f.costImpact)))
    }
    return filas
  }

  const costo = (periodo = estePeriodo) => computePeriodCogsCents(venueId, periodo.from, periodo.to)

  // ── ventas nuevas ─────────────────────────────────────────────────────────

  describe('venta nueva: una sola autoridad, su fondo', () => {
    // r8 #5: 4 kg que salieron a $100, $100, $10 y $10; regresos de 1 kg al reembolso A, 2 kg al B y otro kg al A.
    for (const orden of ['A,B,A', 'A,A,B'] as const) {
      it(`🔴 r8 #5 en el orden ${orden}: cada regreso se lleva su parte del promedio y el lector acredita $220`, async () => {
        const rm = await insumo()
        const { orderId } = await venta({
          A: [
            { rm, kg: 1, costo: '100' },
            { rm, kg: 1, costo: '100' },
          ],
          B: [
            { rm, kg: 1, costo: '10' },
            { rm, kg: 1, costo: '10' },
          ],
        })
        const A = await reembolso(orderId)
        const B = await reembolso(orderId)
        for (const quien of orden.split(',')) await sinRenglon(quien === 'A' ? A : B, rm, quien === 'A' ? 1 : 2)

        expect(await creditosNuevos(rm)).toEqual(orden === 'A,B,A' ? ['55.00', '110.00', '55.00'] : ['55.00', '55.00', '110.00'])
        expect(await costo()).toBe(22000 - 22000) // salió $220 y el lector acredita $220
      })
    }

    it('🔴 r9 #4: una salida de 2 kg por $0.01; el regreso sin renglón de 1 kg vale $0.01 y el del otro kilo $0.00', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 2, costo: '0.01' }] })
      await sinRenglon(await reembolso(orderId), rm, 1)
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 1)

      expect(await creditosNuevos(rm)).toEqual(['0.01', '0.00'])
      expect(await costo()).toBe(1 - 1)
    })

    it('🔴 r9 #5: venta de $100 + $10; regresos de 1 kg ($55) y de 2 kg: el segundo vale $55, toma 1 kg y el kilo de más entra a $0', async () => {
      const rm = await insumo()
      const { orderId } = await venta({
        A: [
          { rm, kg: 1, costo: '100' },
          { rm, kg: 1, costo: '10' },
        ],
      })
      await sinRenglon(await reembolso(orderId), rm, 1)
      await sinRenglon(await reembolso(orderId), rm, 2)

      expect(await creditosNuevos(rm)).toEqual(['55.00', '55.00'])
      expect((await regresos(rm)).map(f => txt(f.cogsCreditQuantity))).toEqual(['1', '1'])
      expect(await costo()).toBe(11000 - 11000)
    })

    it('🔴 r10 #10: sólo A descontó; su regreso de 2 kg vale $10 y toma 1 kg; después el barrido descuenta B y su regreso vale $10', async () => {
      const rm = await insumo()
      const { orderId, lineas } = await venta({ A: [{ rm, kg: 1, costo: '10' }], B: [] })
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 2)
      expect(await creditosNuevos(rm)).toEqual(['10.00'])
      expect((await regresos(rm)).map(f => txt(f.cogsCreditQuantity))).toEqual(['1'])

      await salida(orderId, lineas.B, { rm, kg: 1, costo: '10' }) // el barrido descuenta B
      await conRenglon(orderId, await reembolso(orderId), 'B', rm, 1)
      expect(await creditosNuevos(rm)).toEqual(['10.00', '10.00'])
      expect(await costo()).toBe(2000 - 2000)
    })

    it('🔴 r10 #9, el regreso toma el candado del insumo primero: guarda $50 sin ver la reversa y la venta queda en $0', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      const refund = await reembolso(orderId)
      const linea = (await anotar(orderId, refund, ['A'])).A

      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      try {
        const regreso = conRenglon(orderId, refund, 'A', rm, 0.5, linea)
        const pidRegreso = await aTiempo(aparcada.pid, 15_000, 'el regreso con el candado del insumo')
        const reversa = reverseSalePosting({ venueId, orderId, reason: 'cancelada' })
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidRegreso], consulta: /RawMaterial/ })).not.toBeNull()
        aparcada.soltar()
        await regreso
        expect((await reversa).outcome).toBe('REVERSED')
      } finally {
        aparcada.restaurar()
      }

      const [f] = await regresos(rm)
      expect([txt(f.cogsCredit), f.cogsCreditAfterReversal]).toEqual(['50', false])
      expect(await creditosNuevos(rm)).toEqual(['50.00'])
      expect(await costo()).toBe(0) // la reversa devolvió todo lo que salió, también lo que acreditó ese regreso
    })

    it('🔴 r10 #9, la reversa ya tocó el insumo y no ha confirmado: el regreso espera, la ve y vale $0', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      const refund = await reembolso(orderId)
      const linea = (await anotar(orderId, refund, ['A'])).A

      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      try {
        const reversa = reverseSalePosting({ venueId, orderId, reason: 'cancelada' })
        const pidReversa = await aTiempo(aparcada.pid, 15_000, 'la reversa con el candado del insumo')
        const regreso = conRenglon(orderId, refund, 'A', rm, 0.5, linea)
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidReversa], consulta: /RawMaterial/ })).not.toBeNull()
        aparcada.soltar()
        expect((await reversa).outcome).toBe('REVERSED')
        await regreso
      } finally {
        aparcada.restaurar()
      }

      const [f] = await regresos(rm)
      expect([txt(f.cogsCredit), txt(f.cogsCreditQuantity), f.cogsCreditAfterReversal]).toEqual(['0', '0', true])
      expect(await creditosNuevos(rm)).toEqual(['0.00'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r11 #5: otro renglón de otro insumo retenido por su vale 8 s no frena al regreso del primero', async () => {
      const rm = await insumo()
      const otro = await insumo()
      const { orderId, lineas, postingId } = await venta({ A: [{ rm, kg: 1, costo: '100' }], B: [{ rm: otro, kg: 1, costo: '10' }] })
      const refund = await reembolso(orderId)
      const linea = (await anotar(orderId, refund, ['A'])).A

      // El barrido de B: el vale de la venta, su renglón y el otro insumo tomados durante 8 s.
      let soltar: () => void = () => undefined
      const puedeSoltar = new Promise<void>(r => (soltar = r))
      const tomados = new Promise<void>(listo => {
        void prisma
          .$transaction(
            async tx => {
              await tx.$queryRaw`SELECT id FROM "InventoryPosting" WHERE id = ${postingId} FOR UPDATE`
              await tx.$queryRaw`SELECT id FROM "InventoryPostingLine" WHERE id = ${lineas.B} FOR UPDATE`
              await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${otro} FOR UPDATE`
              listo()
              await Promise.race([puedeSoltar, new Promise(r => setTimeout(r, 8_000))])
            },
            { timeout: 20_000 },
          )
          .catch(() => undefined)
      })
      await tomados
      try {
        const inicio = Date.now()
        await aTiempo(conRenglon(orderId, refund, 'A', rm, 1, linea), 6_000, 'el regreso con el vale retenido')
        expect(Date.now() - inicio).toBeLessThan(6_000)
      } finally {
        soltar()
      }
      expect(await creditosNuevos(rm)).toEqual(['100.00'])
    })

    it('🔴 r11 #4: vale por área de 2 kg a $100/kg, un ajuste a mano con el folio del reembolso de A y su regreso: A acredita $100; B, otro mes, $100', async () => {
      const rm = await insumo()
      const orderId = await ventaPorVale({ rm, kg: 2, costo: '200', cuando: EN_EL_MES_PASADO })
      const refundA = await reembolso(orderId)
      await sinRenglon(refundA, rm, 1) // el ajuste a mano con la referencia del reembolso, justo antes del automático
      await conRenglon(orderId, refundA, 'A', rm, 1)
      // Esos dos regresos fueron el mes pasado (la prueba los fecha a mano: el escritor los fecha con el reloj de la base).
      await prisma.$executeRaw`UPDATE "RawMaterialMovement" SET "createdAt" = ${EN_EL_MES_PASADO} WHERE "rawMaterialId" = ${rm} AND type = 'ADJUSTMENT'`
      // El lector: $200 salieron y acredita $100 por A (el ajuste a mano tiene gemelo con renglón), no $200.
      expect(await costo(mesPasado)).toBe(20000 - 10000)

      await conRenglon(orderId, await reembolso(orderId), 'B', rm, 1)
      const filas = await regresos(rm)
      expect(txt(filas[filas.length - 1].cogsCredit)).toBe('100')
      expect(await costo()).toBe(-10000)
      expect(await costo(ambos)).toBe(0)
    })

    it('🔴 r9 #7: una salida tardía escrita después de la reversa regresa a $10, el lector la acredita y la venta queda en $0', async () => {
      const rm = await insumo()
      const { orderId, lineas } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      expect((await reverseSalePosting({ venueId, orderId, reason: 'cancelada' })).outcome).toBe('REVERSED')
      await salida(orderId, lineas.A, { rm, kg: 1, costo: '10', cuando: new Date(Date.now() + 1000) }) // la fila histórica tardía
      await sinRenglon(await reembolso(orderId), rm, 1)

      const [f] = await regresos(rm)
      expect([txt(f.cogsCredit), f.cogsCreditAfterReversal]).toEqual(['10', true])
      expect(await creditosNuevos(rm)).toEqual(['10.00'])
      expect(await costo()).toBe(0)
    })

    it('🔴 el mismo insumo en dos renglones ($100 y $10) y el reembolso de sólo el primero: vale $55; el otro, $55', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }], B: [{ rm, kg: 1, costo: '10' }] })
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 1)
      expect(await creditosNuevos(rm)).toEqual(['55.00'])
      await conRenglon(orderId, await reembolso(orderId), 'B', rm, 1)
      expect(await creditosNuevos(rm)).toEqual(['55.00', '55.00'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r1 #9: dos regresos de 1 de una salida de 2 por $0.03: $0.02 + $0.01, y el lector acredita $0.03', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 2, costo: '0.03' }] })
      const refund = await reembolso(orderId)
      await sinRenglon(refund, rm, 1)
      await sinRenglon(refund, rm, 1)
      expect(await creditosNuevos(rm)).toEqual(['0.02', '0.01'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r2 #9: dos reembolsos de 1 kg de una salida de 2 kg por $30.03: $15.02 + $15.01 = $30.03', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 2, costo: '30.03' }] })
      await sinRenglon(await reembolso(orderId), rm, 1)
      await sinRenglon(await reembolso(orderId), rm, 1)
      expect(await creditosNuevos(rm)).toEqual(['15.02', '15.01'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r3 #6: regresa 0.9 kg ($90), descuenta tarde 1 kg a $10 y regresa 0.1 kg: $1.82; el lector acredita $91.82', async () => {
      const rm = await insumo()
      const { orderId, lineas } = await venta({ A: [{ rm, kg: 1, costo: '100' }], B: [] })
      await sinRenglon(await reembolso(orderId), rm, 0.9)
      await salida(orderId, lineas.B, { rm, kg: 1, costo: '10' })
      await sinRenglon(await reembolso(orderId), rm, 0.1)
      expect(await creditosNuevos(rm)).toEqual(['90.00', '1.82'])
      expect(await costo()).toBe(11000 - 9182)
    })

    it('🔴 r4 #7: un reembolso con regresos en dos meses: los meses por separado suman lo mismo que juntos', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 3, costo: '100' }] }, EN_EL_MES_PASADO)
      const refund = await reembolso(orderId)
      await sinRenglon(refund, rm, 1)
      await prisma.$executeRaw`UPDATE "RawMaterialMovement" SET "createdAt" = ${EN_EL_MES_PASADO} WHERE "rawMaterialId" = ${rm} AND type = 'ADJUSTMENT'`
      await sinRenglon(refund, rm, 1)

      expect(await creditosNuevos(rm)).toEqual(['33.33', '33.34'])
      const [pasado, este, juntos] = [await costo(mesPasado), await costo(), await costo(ambos)]
      expect([pasado, este]).toEqual([10000 - 3333, -3334])
      expect(pasado + este).toBe(juntos)
    })

    it('🔴 dos regresos del mismo reembolso a la vez: los candados los ordenan y entre los dos no pasan del fondo', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      const refund = await reembolso(orderId)
      await Promise.all([sinRenglon(refund, rm, 1), sinRenglon(refund, rm, 1)])
      expect((await creditosNuevos(rm)).sort()).toEqual(['0.00', '100.00'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r5 #8: dos reembolsos de 1 kg de una venta de $100; el que empezó primero toma el candado después: $100 en total', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      const [primero, segundo] = [await reembolso(orderId), await reembolso(orderId)]
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      try {
        const delSegundo = sinRenglon(segundo, rm, 1)
        const pid = await aTiempo(aparcada.pid, 15_000, 'el segundo con el candado')
        const delPrimero = sinRenglon(primero, rm, 1)
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /RawMaterial/ })).not.toBeNull()
        aparcada.soltar()
        await Promise.all([delSegundo, delPrimero])
      } finally {
        aparcada.restaurar()
      }
      expect(await creditosNuevos(rm)).toEqual(['100.00', '0.00'])
      expect(await costo()).toBe(0)
    })

    for (const orden of ['1,2', '2,1'] as const) {
      it(`🔴 r6 #3: lotes de $100 y $10 y dos reembolsos de 1 kg (orden ${orden}): $55 + $55 = $110`, async () => {
        const rm = await insumo()
        const { orderId } = await venta({
          A: [
            { rm, kg: 1, costo: '100' },
            { rm, kg: 1, costo: '10' },
          ],
        })
        const refunds = [await reembolso(orderId), await reembolso(orderId)]
        for (const i of orden.split(',')) await sinRenglon(refunds[Number(i) - 1], rm, 1)
        expect(await creditosNuevos(rm)).toEqual(['55.00', '55.00'])
        expect(await costo()).toBe(0)
      })
    }

    for (const primero of ['A', 'B'] as const) {
      it(`🔴 r7 #4: 3 kg de $100, $10 y $10; ${primero === 'A' ? 'B empieza y A (2 kg) toma el candado primero: A $80, B $40' : 'B toma el candado primero: B $40, A $80'}`, async () => {
        const rm = await insumo()
        const { orderId } = await venta({
          A: [
            { rm, kg: 1, costo: '100' },
            { rm, kg: 1, costo: '10' },
            { rm, kg: 1, costo: '10' },
          ],
        })
        const A = await reembolso(orderId)
        const B = await reembolso(orderId)
        const aparcada = aparcarLaSiguienteTransaccion(prisma)
        try {
          const elPrimero = primero === 'A' ? sinRenglon(A, rm, 2) : sinRenglon(B, rm, 1)
          const pid = await aTiempo(aparcada.pid, 15_000, 'el primero con el candado')
          const elSegundo = primero === 'A' ? sinRenglon(B, rm, 1) : sinRenglon(A, rm, 2)
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /RawMaterial/ })).not.toBeNull()
          aparcada.soltar()
          await Promise.all([elPrimero, elSegundo])
        } finally {
          aparcada.restaurar()
        }
        const porReembolso = await prisma.$queryRaw<Array<{ reference: string; credito: Prisma.Decimal }>>`
          SELECT reference, "cogsCredit" AS credito FROM "RawMaterialMovement" WHERE "rawMaterialId" = ${rm} AND type = 'ADJUSTMENT'`
        expect(Object.fromEntries(porReembolso.map(f => [f.reference === A ? 'A' : 'B', txt(f.credito)]))).toEqual({ A: '80', B: '40' })
        await creditosNuevos(rm)
        expect(await costo()).toBe(12000 - 12000)
      })
    }

    it('🔴 una venta de 2 kg ($110) y un regreso de 3 kg: vale $110, toma 2 kg y el kilo de más entra en $0', async () => {
      const rm = await insumo()
      const { orderId } = await venta({
        A: [
          { rm, kg: 1, costo: '100' },
          { rm, kg: 1, costo: '10' },
        ],
      })
      await sinRenglon(await reembolso(orderId), rm, 3)
      expect(await creditosNuevos(rm)).toEqual(['110.00'])
      expect((await regresos(rm)).map(f => [txt(f.quantity), txt(f.cogsCreditQuantity)])).toEqual([['3', '2']])
      expect(await costo()).toBe(0)
    })

    it('🔴 una venta de 1 kg ($100), un reembolso con 0.5 kg de regreso ($50) y otro con los otros 0.5 kg: el segundo vale $50', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 0.5)
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 0.5)
      expect(await creditosNuevos(rm)).toEqual(['50.00', '50.00'])
      expect(await costo()).toBe(0)
    })

    it('🔴 r4 #2: regreso de 0.5 kg ($50) y después la cancelación con su reversa: la venta queda en $0', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }] })
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 0.5)
      expect(await costo()).toBe(5000)
      expect((await reverseSalePosting({ venueId, orderId, reason: 'cancelada' })).outcome).toBe('REVERSED')
      expect(await creditosNuevos(rm)).toEqual(['50.00'])
      expect(await costo()).toBe(0)
    })

    // Codex c2 #3 (hz:fa9494ad:D14): la receta cambió entre la venta (salió un insumo) y la devolución con «Reabastecer» (repuso
    // otro, el de la receta de hoy). Con el renglón real de la cuenta, la cancelación regresa completo el insumo de la venta, que
    // nunca regresó, y no vuelve a tocar el que ya entró con la devolución.
    it('🔴 c2 #3: la receta cambió antes de la devolución; al cancelar regresa completo el insumo que salió con la venta', async () => {
      const deLaVenta = await insumo()
      const deHoy = await insumo()
      const { orderId } = await venta({ A: [{ rm: deLaVenta, kg: 1, costo: '100' }] })
      await prisma.orderItem.create({
        data: {
          id: renglonDe(orderId, 'A'),
          orderId,
          productId: platilloId,
          quantity: 1,
          unitPrice: N(120),
          taxAmount: N(0),
          total: N(120),
        },
      })
      await conRenglon(orderId, await reembolso(orderId), 'A', deHoy, 1)
      const existencia = async (rm: string) =>
        txt((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true } })).currentStock)
      expect([await existencia(deLaVenta), await existencia(deHoy)]).toEqual(['100', '101'])

      expect((await reverseSalePosting({ venueId, orderId, reason: 'cancelada' })).outcome).toBe('REVERSED')

      expect([await existencia(deLaVenta), await existencia(deHoy)]).toEqual(['101', '101'])
    })
  })

  // ── ventas de antes de la carga ───────────────────────────────────────────

  describe('venta de antes de la carga: la regla de hoy, sin cambios', () => {
    /** Corre el mismo caso en dos negocios gemelos, apagado (hoy) y prendido, y devuelve lo que leyó cada uno. */
    async function hoyYPrendido<T>(caso: (prendido: boolean) => Promise<T>) {
      await ponerModoDeLotes(null)
      const hoy = await caso(false)
      await nuevoNegocio()
      await ponerModoDeLotes(CARGA)
      const prendido = await caso(true)
      return { hoy, prendido }
    }

    for (const orden of ['A,B,A', 'A,A,B'] as const) {
      it(`🔴 r8 #5 en el orden ${orden}: lo de hoy (${orden === 'A,B,A' ? '$220' : '$130'}), sin las columnas del regreso`, async () => {
        const { hoy, prendido } = await hoyYPrendido(async p => {
          const rm = await insumo()
          const { orderId } = await venta(
            {
              A: [
                { rm, kg: 1, costo: '100' },
                { rm, kg: 1, costo: '100' },
              ],
              B: [
                { rm, kg: 1, costo: '10' },
                { rm, kg: 1, costo: '10' },
              ],
            },
            ANTES,
          )
          const A = await reembolso(orderId)
          const B = await reembolso(orderId)
          for (const quien of orden.split(',')) await sinRenglon(quien === 'A' ? A : B, rm, quien === 'A' ? 1 : 2)
          if (p) await regresosDeAntes(rm)
          return await costo()
        })
        expect(prendido).toBe(hoy)
        expect(hoy).toBe(orden === 'A,B,A' ? -22000 : -13000)
      })
    }

    it('🔴 r10 #6: 3 unidades con un costo guardado de $0.0149 y un regreso de 1 en un mes posterior: ese mes acredita $0.00', async () => {
      const { hoy, prendido } = await hoyYPrendido(async p => {
        const rm = await insumo()
        const { orderId } = await venta({ A: [{ rm, kg: 3, costo: '0.0149' }] }, ANTES)
        await sinRenglon(await reembolso(orderId), rm, 1)
        if (p) await regresosDeAntes(rm)
        return await costo()
      })
      expect(prendido).toBe(hoy)
      expect(hoy).toBe(0)
    })

    it('🔴 r10 #7: 4 kg por $0.0120, un D33 de 2 kg antes de la carga y otro de 1.8 kg después: $0.0054 y su lote nace en $0.01', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 4, costo: '0.0120' }] })
      await ponerModoDeLotes(null) // el primero, antes de la carga
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 2)
      await ponerModoDeLotes(new Date()) // la carga, después de sus salidas: la clase la fija el regreso de antes
      await conRenglon(orderId, await reembolso(orderId), 'A', rm, 1.8)

      const filas = await regresos(rm)
      expect(filas.map(f => txt(f.costImpact))).toEqual(['0.006', '0.0054'])
      expect(txt(filas[1].remainingValue)).toBe('0.01')
      expect([filas[1].cogsCredit, filas[1].cogsCreditQuantity, filas[1].cogsCreditAfterReversal]).toEqual([null, null, null])
    })

    it('🔴 r10 #5: dos regresos D30 del mismo reembolso, uno el mes pasado y otro éste: cada mes y los dos juntos dan lo de hoy', async () => {
      const { hoy, prendido } = await hoyYPrendido(async p => {
        const rm = await insumo()
        const { orderId } = await venta({ A: [{ rm, kg: 3, costo: '100.01' }] }, ANTES)
        const refund = await reembolso(orderId)
        await sinRenglon(refund, rm, 1)
        await prisma.$executeRaw`UPDATE "RawMaterialMovement" SET "createdAt" = ${EN_EL_MES_PASADO} WHERE "rawMaterialId" = ${rm} AND type = 'ADJUSTMENT'`
        await sinRenglon(refund, rm, 1)
        if (p) await regresosDeAntes(rm)
        return [await costo(mesPasado), await costo(), await costo(ambos)]
      })
      expect(prendido).toEqual(hoy)
    })

    it('🔴 r11 #3: un regreso que espera el candado 2 s no cambia de fecha: su `createdAt` lo pone el escritor como hoy', async () => {
      const { hoy, prendido } = await hoyYPrendido(async p => {
        const rm = await insumo()
        const { orderId } = await venta({ A: [{ rm, kg: 2, costo: '100' }] }, ANTES)
        const refund = await reembolso(orderId)
        let soltar: () => void = () => undefined
        const puedeSoltar = new Promise<void>(r => (soltar = r))
        const tomado = new Promise<void>(listo => {
          void prisma
            .$transaction(
              async tx => {
                await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${rm} FOR UPDATE`
                listo()
                await puedeSoltar
              },
              { timeout: 20_000 },
            )
            .catch(() => undefined)
        })
        await tomado
        const inicio = new Date()
        const regreso = sinRenglon(refund, rm, 1)
        await new Promise(r => setTimeout(r, 2_000))
        const suelta = new Date()
        soltar()
        await regreso
        if (p) await regresosDeAntes(rm)
        const [f] = await regresos(rm)
        // Dónde cae su fecha respecto a la espera (antes o después de soltar), que es lo que decide el mes al cierre.
        return { despuesDeSoltar: f.createdAt >= suelta, despuesDeEmpezar: f.createdAt >= inicio }
      })
      expect(prendido).toEqual(hoy)
    })

    it('🔴 r11 #2: el primer D33 de una venta de antes con renglones de $100 y $10 acredita $100 (por renglón), no $55', async () => {
      const { hoy, prendido } = await hoyYPrendido(async p => {
        const rm = await insumo()
        const { orderId } = await venta({ A: [{ rm, kg: 1, costo: '100' }], B: [{ rm, kg: 1, costo: '10' }] }, ANTES)
        await conRenglon(orderId, await reembolso(orderId), 'A', rm, 1)
        const filas = p ? await regresosDeAntes(rm) : await regresos(rm)
        return [filas.map(f => txt(f.costImpact)), await costo()]
      })
      expect(prendido).toEqual(hoy)
      expect(hoy).toEqual([['100'], -10000])
    })
  })

  // ── la clase de la venta ──────────────────────────────────────────────────

  describe('la clase de la venta', () => {
    it('🔴 su única salida un minuto antes de la carga: de antes; su primera salida después: nueva', async () => {
      const rm = await insumo()
      const vieja = await venta({ A: [{ rm, kg: 1, costo: '100' }] }, new Date(CARGA.getTime() - 60_000))
      await sinRenglon(await reembolso(vieja.orderId), rm, 1)
      await regresosDeAntes(rm)

      const otro = await insumo()
      const nueva = await venta({ A: [{ rm: otro, kg: 1, costo: '100' }] }, new Date(CARGA.getTime() + 60_000))
      await sinRenglon(await reembolso(nueva.orderId), otro, 1)
      expect(await creditosNuevos(otro)).toEqual(['100.00'])
    })

    it.each([
      ['entero', [1], ['3.33']],
      ['en dos mitades', [0.5, 0.5], ['1.67', '1.67']],
    ] as const)(
      '🔴 partida por la carga (un platillo antes, otro después): devolver el segundo %s cuesta $0.00, igual que si toda fuera de antes',
      async (_como, partes, importes) => {
        const devolver = async (cuandoElSegundo?: Date) => {
          const [uno, dos] = [await insumo(), await insumo()]
          const { orderId } = await venta({
            A: [{ rm: uno, kg: 1, costo: '3.3333', cuando: ANTES }],
            B: [{ rm: dos, kg: 1, costo: '3.33', cuando: cuandoElSegundo }],
          })
          for (const kg of partes) await conRenglon(orderId, await reembolso(orderId), 'B', dos, kg)
          const filas = await regresosDeAntes(dos)
          // Lo que regresó es lo que salió de ese renglón; cada lote, en centavos (a lo más medio centavo por regreso, como hoy).
          expect(txt(filas.reduce((s, f) => s.add(f.costImpact), N(0)))).toBe('3.33')
          return filas.map(f => N(f.remainingValue!).toFixed(2))
        }
        const partida = await devolver(new Date())
        expect(partida).toEqual(importes)
        expect(await costo()).toBe(0)
        expect(await devolver(ANTES)).toEqual(partida)
      },
    )

    it('🔴 el medio centavo por regreso no lo trae la carga: 2 kg a $3.335, todos de antes, salieron en $6.67 y en dos regresos entran $6.68', async () => {
      const rm = await insumo()
      const { orderId } = await venta({ A: [{ rm, kg: 2, costo: '6.67', cuando: ANTES }] })
      for (const kg of [1, 1]) await conRenglon(orderId, await reembolso(orderId), 'A', rm, kg)
      const filas = await regresosDeAntes(rm)
      expect(txt(filas.reduce((s, f) => s.add(f.costImpact), N(0)))).toBe('6.67') // el costo de ventas cuadra exacto
      expect(filas.map(f => N(f.remainingValue!).toFixed(2))).toEqual(['3.34', '3.34'])
    })

    it('🔴 una venta con un regreso de antes de la carga es de antes aunque descuente después', async () => {
      const rm = await insumo()
      const { orderId, lineas } = await venta({ A: [{ rm, kg: 1, costo: '100' }], B: [] })
      await ponerModoDeLotes(null)
      await sinRenglon(await reembolso(orderId), rm, 0.5) // el regreso de antes de la carga
      await ponerModoDeLotes(new Date(Date.now() - DIA)) // la carga, antes de sus salidas
      await salida(orderId, lineas.B, { rm, kg: 1, costo: '10' })
      await sinRenglon(await reembolso(orderId), rm, 0.5)
      const [deAntes, despues] = await regresos(rm)
      for (const f of [deAntes, despues])
        expect([f.cogsCredit, f.cogsCreditQuantity, f.cogsCreditAfterReversal]).toEqual([null, null, null])
      expect(txt(despues.remainingValue)).toBe(txt(centavos(despues.costImpact))) // D30 de hoy: 0.5 kg al costo vigente
      expect(txt(despues.costImpact)).toBe('27.5')
    })

    it('🔴 el segundo regreso toma la clase del primero aunque después aparezca una salida suya de antes de la carga', async () => {
      const rm = await insumo()
      const { orderId, lineas } = await venta({ A: [{ rm, kg: 2, costo: '100' }], B: [] })
      await sinRenglon(await reembolso(orderId), rm, 1)
      await salida(orderId, lineas.B, { rm, kg: 1, costo: '10', cuando: ANTES }) // escrita a mano, con fecha de antes
      await sinRenglon(await reembolso(orderId), rm, 1)
      // Nueva: fondo de 3 kg y $110; el primero se llevó $50 y 1 kg; el segundo, la mitad de lo que queda ($60 / 2 kg).
      expect(await creditosNuevos(rm)).toEqual(['50.00', '30.00'])
    })
  })
})
