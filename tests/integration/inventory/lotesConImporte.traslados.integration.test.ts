/**
 * «Lotes con importe», F1, T7 (hz:77bc0e80:D41) — traslados entre sucursales (E11 salida, E12 recepción, E13 diferencia en
 * tránsito) contra PostgreSQL real, con el interruptor apagado (hoy) y prendido (R3 de traslados).
 *
 * Prendido, la salida guarda en la asignación lo que se llevó del lote de origen (`valueDispatched = T`), y cada recepción o
 * diferencia vale su tramo: `V(c2) − V(c1)` con `V(c) = centavos(T × c ÷ N)`, donde `c` es lo recibido más la diferencia que el
 * reparto FIFO ya le atribuye a la asignación. Los tramos suman `T` (I4). El costo vigente del destino promedia con la TARIFA de la
 * asignación (`T ÷ N`, sin redondear), no con el tramo en centavos.
 *
 * Cada caso prendido revisa I1 en el origen y en el destino: importe inicial + Σ movimientos del lote − importe en venta = lo que
 * pagó deuda. Apagado: los números de hoy (`cantidad × costo de la asignación`), `valueDispatched` y el importe de los lotes nulos.
 *
 * Los helpers de siembra y de I1 son copias chicas de los de T3 y T4 (`lotesConImporte.salidas` y `…caducarRetenerLiberar`): allá
 * son funciones locales y moverlos cambiaría esas pruebas.
 */
import { randomUUID } from 'node:crypto'
import { BatchStatus, FeatureCategory, InterVenueTransferMode, InterVenueTransferVarianceReason, Prisma } from '@prisma/client'
import { RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { venueStartOfDay } from '@/utils/datetime'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const DIA = 86_400_000

describe('lotes con importe · traslados (T7)', () => {
  let orgId: string, origenVenue: string, destinoVenue: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org T7 ${tag()}`, email: `t7-${tag()}@t.mx`, phone: '5555555555' } })).id
    const [v1, v2] = await Promise.all([
      prisma.venue.create({ data: { organizationId: orgId, name: `Origen T7 ${tag()}`, slug: `t7o-${tag()}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId: orgId, name: `Destino T7 ${tag()}`, slug: `t7d-${tag()}`, status: 'ACTIVE' } }),
    ])
    origenVenue = v1.id
    destinoVenue = v2.id
    staffId = (await prisma.staff.create({ data: { email: `t7-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Traslados' } })).id
    // Los traslados exigen el módulo de inventario en las dos sucursales.
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [
        { venueId: origenVenue, featureId: feature.id, monthlyPrice: 0 },
        { venueId: destinoVenue, featureId: feature.id, monthlyPrice: 0 },
      ],
    })
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !origenVenue || !destinoVenue || !staffId) return
    const venues = { in: [origenVenue, destinoVenue] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  async function insumo(venueId: string, unit: Unit, saldo: string, costo: string) {
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-${tag()}`,
          currentStock: N(saldo),
          unit,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(costo),
          avgCostPerUnit: N(costo),
        },
      })
    ).id
  }

  /** Un lote de origen. `importe` sólo se siembra si viene (prendido: crear lotes con importe es de T5). */
  async function loteDeOrigen(
    rm: string,
    unit: Unit,
    q: string,
    costo: string,
    importe: string | null,
    diasAtras: number,
    venueId = origenVenue,
  ) {
    return (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: rm,
          venueId,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(q),
          remainingQuantity: N(q),
          unit,
          costPerUnit: N(costo),
          receivedDate: new Date(Date.now() - diasAtras * DIA),
          expirationDate: new Date(Date.now() + 30 * DIA),
          status: BatchStatus.ACTIVE,
          ...(importe !== null ? { remainingValue: N(importe) } : {}),
        },
      })
    ).id
  }

  /** Crea (PUSH, ya aprobado) y despacha `q` del insumo de origen al de destino. */
  async function despachar(origen: string, destino: string, q: string) {
    const t = await createInterVenueTransfer(
      origenVenue,
      {
        mode: InterVenueTransferMode.PUSH,
        sourceVenueId: origenVenue,
        destinationVenueId: destinoVenue,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: q }],
      },
      staffId,
    )
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(origenVenue, t.id, { idempotencyKey: randomUUID(), items: [{ itemId, quantity: q }] }, staffId)
    return { id: t.id, itemId }
  }
  const recibir = (t: { id: string; itemId: string }, q: string) =>
    receiveInterVenueTransfer(destinoVenue, t.id, { idempotencyKey: randomUUID(), items: [{ itemId: t.itemId, quantity: q }] }, staffId)
  const perder = (t: { id: string; itemId: string }, q: string) =>
    resolveInterVenueTransferVariance(
      destinoVenue,
      t.id,
      {
        idempotencyKey: randomUUID(),
        items: [{ itemId: t.itemId, quantity: q, reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }],
      },
      staffId,
    )

  /** Lo que salió en cada asignación (pedido explícito: el `omit` global lo esconde), en orden FIFO. */
  const asignaciones = async (itemId: string) =>
    (
      await prisma.interVenueTransferAllocation.findMany({
        where: { itemId },
        select: { quantityDispatched: true, valueDispatched: true },
        orderBy: { allocationOrder: 'asc' },
        take: 10,
      })
    ).map(a => [txt(a.quantityDispatched), txt(a.valueDispatched)])
  /** Los lotes del insumo, en el orden en que nacieron: [cantidad, importe, estado]. */
  const lotes = async (rm: string) =>
    (
      await prisma.stockBatch.findMany({
        where: { rawMaterialId: rm },
        select: { id: true, remainingQuantity: true, remainingValue: true, status: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 10,
      })
    ).map(l => ({ id: l.id, q: txt(l.remainingQuantity), rv: txt(l.remainingValue), status: l.status }))
  const costosDe = async (rm: string, type: RawMaterialMovementType) =>
    (
      await prisma.rawMaterialMovement.findMany({
        where: { rawMaterialId: rm, type },
        select: { costImpact: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      })
    ).map(m => txt(m.costImpact))
  const AYER = () => new Date(Date.now() - DIA)
  /** La fecha de lo que va en camino ya pasó cuando llega (salió vigente); también la de sus lotes, si ya llegó una parte. */
  const caducarEnCamino = async (itemId: string, expirationDate = AYER()) => {
    await prisma.stockBatch.updateMany({ where: { transferAllocationsIn: { some: { itemId } } }, data: { expirationDate } })
    await prisma.interVenueTransferAllocation.updateMany({ where: { itemId }, data: { expirationDate } })
  }
  /** El historial del insumo: [tipo, cantidad, saldo antes, saldo después, importe]. */
  const kardex = async (rm: string) =>
    (
      await prisma.rawMaterialMovement.findMany({
        where: { rawMaterialId: rm },
        select: { type: true, quantity: true, previousStock: true, newStock: true, costImpact: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      })
    ).map(m => [m.type, txt(m.quantity), txt(m.previousStock), txt(m.newStock), txt(m.costImpact)])
  const diferencias = async (itemId: string) =>
    (
      await prisma.interVenueTransferVarianceLine.findMany({
        where: { itemId },
        select: { costImpact: true },
        orderBy: { id: 'asc' },
        take: 10,
      })
    ).map(l => txt(l.costImpact))
  const insumoDe = async (rm: string) => {
    const r = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true, costPerUnit: true } })
    return { saldo: txt(r.currentStock), costo: txt(r.costPerUnit) }
  }

  /** I1 de un lote: importe inicial + Σ movimientos del lote − importe en venta. Es lo que pagó deuda (0 si no pagó). */
  async function pagoDeDeuda(batchId: string, inicial: string) {
    const l = await prisma.stockBatch.findUniqueOrThrow({ where: { id: batchId }, select: { status: true, remainingValue: true } })
    const enVenta = l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED ? N(l.remainingValue ?? 0) : N(0)
    const movs = await prisma.rawMaterialMovement.findMany({ where: { batchId }, select: { costImpact: true }, take: 20 })
    return movs
      .reduce((s, m) => s.add(m.costImpact ?? 0), N(inicial))
      .sub(enVenta)
      .toFixed(2)
  }

  // ── I4: despachar 10 de dos lotes, recibir 4 + 5, perder 1 ────────────────

  describe.each([
    ['apagado = hoy', false],
    ['prendido = R3', true],
  ])('%s', (_nombre, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    it('I4: despachar 10 de dos lotes, recibir 4 + 5 y perder 1 suma lo que salió del origen', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '12', '1.5')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '10')
      // A: 6 kg con $10.00 (más viejo); B: 6 kg con $7.00. El costo que se muestra va a 4 decimales para que apagado sea exacto.
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '6', '1.6667', prendido ? '10.00' : null, 3)
      const b = await loteDeOrigen(origen, Unit.KILOGRAM, '6', '1.1667', prendido ? '7.00' : null, 2)

      const t = await despachar(origen, destino, '10')
      // Prendido: A se va entera ($10.00) y de B salen 4 de 6 kg: centavos(7 × 4 ÷ 6) = $4.67.
      expect(await asignaciones(t.itemId)).toEqual([
        ['6', prendido ? '10' : null],
        ['4', prendido ? '4.67' : null],
      ])
      expect(await costosDe(origen, RawMaterialMovementType.TRANSFER_OUT)).toEqual(prendido ? ['-10', '-4.67'] : ['-10.0002', '-4.6668'])

      await recibir(t, '4')
      await recibir(t, '5')
      await perder(t, '1')

      // Prendido: A 4 kg → V(4) = $6.67; A 2 kg → $10.00 − $6.67 = $3.33; B 3 kg → V(3) = centavos(4.67 × 3 ÷ 4) = $3.50.
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual(
        prendido ? ['6.67', '3.33', '3.5'] : ['6.6668', '3.3334', '3.5001'],
      )
      // La pérdida es el último tramo de B: $4.67 − $3.50 = $1.17.
      expect(await diferencias(t.itemId)).toEqual([prendido ? '1.17' : '1.1667'])
      const destinoLotes = await lotes(destino)
      expect(destinoLotes.map(l => [l.q, l.rv])).toEqual([
        ['6', prendido ? '10' : null],
        ['3', prendido ? '3.5' : null],
      ])
      // I4: Σ recibido + diferencia = lo que salió del origen ($14.67 prendido; apagado, lo de hoy también cuadra: $14.6670).
      const recibido = (await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).reduce((s, c) => s.add(c!), N(0))
      const salio = (await costosDe(origen, RawMaterialMovementType.TRANSFER_OUT)).reduce((s, c) => s.sub(c!), N(0))
      expect(recibido.add((await diferencias(t.itemId))[0]!).toFixed(4)).toBe(salio.toFixed(4))
      expect(salio.toFixed(2)).toBe('14.67')

      // El costo del destino promedia con la tarifa de cada asignación (prendido) o con su costo (hoy).
      // Prendido: (4 × 10/6 + 2 × 10/6 + 3 × 4.67/4) ÷ 9 = 13.5025 ÷ 9 = 1.50027778. Apagado: 13.5003 ÷ 9 = 1.50003333.
      expect(await insumoDe(destino)).toEqual({ saldo: '9', costo: prendido ? '1.50027778' : '1.50003333' })

      if (prendido) {
        expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
        expect(await pagoDeDeuda(b, '7.00')).toBe('0.00')
        for (const l of destinoLotes) expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
      } else {
        expect((await lotes(origen)).map(l => l.rv)).toEqual([null, null])
      }
    })

    it('el destino en negativo paga la deuda con su parte del tramo y el lote se queda con el resto', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      // −2 kg: se vendieron sin lote antes de que llegara el traslado (D14).
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '-2', '5')
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.00' : null, 2)

      const t = await despachar(origen, destino, '3')
      await recibir(t, '3')

      // El movimiento lleva todo lo que entró; el lote, sólo lo que no pagó deuda: R2 parte $10.00 en $6.67 + $3.33.
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual([prendido ? '10' : '9.9999'])
      const [l] = await lotes(destino)
      expect([l.q, l.rv]).toEqual(['1', prendido ? '3.33' : null])
      // El promedio usa la tarifa de lo que quedó: 1 kg × 10/3 = 3.33333333 (hoy, 1 × 3.3333).
      expect(await insumoDe(destino)).toEqual({ saldo: '1', costo: prendido ? '3.33333333' : '3.3333' })
      if (prendido) {
        expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
        expect(await pagoDeDeuda(l.id, '0')).toBe('6.67')
      }
    })

    // ── hz:nube0000:na8087e3: el lote salió vigente y caducó en camino ──

    /** 3 kg de $10 en camino a una sucursal que ya tiene 5 kg a $2 en su lote. */
    async function quesoEnCamino() {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '5', '2')
      await loteDeOrigen(destino, Unit.KILOGRAM, '5', '2', prendido ? '10.00' : null, 1, destinoVenue)
      await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.00' : null, 2)
      return { destino, t: await despachar(origen, destino, '3') }
    }
    const todo = prendido ? '10' : '9.9999'

    it('🔴 lo que caducó ayer en camino sale de la venta al recibirlo, con la misma baja de la madrugada', async () => {
      const { destino, t } = await quesoEnCamino()
      await caducarEnCamino(t.itemId)

      await recibir(t, '3')
      expect((await insumoDe(destino)).saldo).toBe('5') // ya, sin esperar a la madrugada
      await markExpiredBatches(destinoVenue) // que tampoco la repite

      // El costo sí promedia lo que se recibió con precio, como siempre: sólo cambia CUÁNDO se da de baja.
      expect(await insumoDe(destino)).toEqual({ saldo: '5', costo: prendido ? '2.5' : '2.4999875' })
      const [deAntes, llego] = await lotes(destino)
      expect([deAntes.q, deAntes.status]).toEqual(['5', BatchStatus.ACTIVE])
      expect([llego.q, llego.rv, llego.status]).toEqual(['3', prendido ? '10' : null, BatchStatus.EXPIRED])
      expect(await kardex(destino)).toEqual([
        ['TRANSFER_IN', '3', '5', '8', todo],
        ['SPOILAGE', '-3', '8', '5', `-${todo}`],
      ])
      if (prendido) expect(await pagoDeDeuda(llego.id, '0')).toBe('0.00')
    })

    it.each([
      ['a las 00:00 en punto, caduca HOY: se vende el resto del día, como lo del anaquel', 0, '8', BatchStatus.ACTIVE],
      ['un milisegundo antes, caducó AYER: sale de la venta', -1, '5', BatchStatus.EXPIRED],
    ])('el límite es el inicio de hoy · %s', async (_caso, ms, saldo, estado) => {
      const { destino, t } = await quesoEnCamino()
      await caducarEnCamino(t.itemId, new Date(venueStartOfDay().getTime() + ms))

      await recibir(t, '3')

      expect((await insumoDe(destino)).saldo).toBe(saldo)
      expect((await lotes(destino)).map(l => l.status)).toEqual([BatchStatus.ACTIVE, estado])
    })

    // Una recepción que se captura días después: ya se vendió de esa mercancía (el saldo quedó en negativo) y la fecha ya pasó.
    it('🔴 con el destino en negativo, lo caducado paga primero lo ya vendido y sólo el resto es merma', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '-2', '5')
      await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.00' : null, 2)
      const t = await despachar(origen, destino, '3')
      await caducarEnCamino(t.itemId)

      await recibir(t, '3')

      expect((await insumoDe(destino)).saldo).toBe('0')
      const [l] = await lotes(destino)
      expect([l.q, l.rv, l.status]).toEqual(['1', prendido ? '3.33' : null, BatchStatus.EXPIRED])
      expect(await kardex(destino)).toEqual([
        ['TRANSFER_IN', '3', '-2', '1', todo],
        ['SPOILAGE', '-1', '1', '0', prendido ? '-3.33' : '-3.3333'],
      ])
      if (prendido) expect(await pagoDeDeuda(l.id, '0')).toBe('6.67')
    })

    it('🔴 en partes: si la fecha pasa entre las dos recepciones, la segunda no revive el lote y sale completo', async () => {
      const { destino, t } = await quesoEnCamino()
      await recibir(t, '1')
      expect((await insumoDe(destino)).saldo).toBe('6')
      await caducarEnCamino(t.itemId) // pasó la medianoche y la pasada de las 2:17 todavía no corre

      await recibir(t, '2')

      expect((await insumoDe(destino)).saldo).toBe('5')
      const [, llego] = await lotes(destino)
      expect([llego.q, llego.rv, llego.status]).toEqual(['3', prendido ? '10' : null, BatchStatus.EXPIRED])
      expect(await costosDe(destino, RawMaterialMovementType.SPOILAGE)).toEqual([`-${todo}`])
    })

    /** Dos insumos en el mismo traslado, 3 kg de cada uno; `recibir` manda uno solo, siempre con la llave de ese insumo. */
    async function dosInsumosEnCamino() {
      const filas = []
      for (let i = 0; i < 2; i++) {
        const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
        const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '5')
        await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.00' : null, 2)
        filas.push({ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: '3' })
      }
      const t = await createInterVenueTransfer(
        origenVenue,
        { mode: InterVenueTransferMode.PUSH, sourceVenueId: origenVenue, destinationVenueId: destinoVenue, items: filas },
        staffId,
      )
      const items = filas.map(({ destinationRawMaterialId: destino }) => {
        const itemId = t.items.find(i => i.destinationRawMaterialId === destino)!.id
        const entrega = { idempotencyKey: itemId, items: [{ itemId, quantity: '3' }] }
        return { itemId, destino, recibir: () => receiveInterVenueTransfer(destinoVenue, t.id, entrega, staffId) }
      })
      await dispatchInterVenueTransfer(
        origenVenue,
        t.id,
        { idempotencyKey: randomUUID(), items: items.map(({ itemId }) => ({ itemId, quantity: '3' })) },
        staffId,
      )
      return { id: t.id, items }
    }

    it('🔴 si la baja falla, lo recibido vale, y repetir ESA recepción la termina una sola vez, aunque en medio haya entrado otra', async () => {
      const { id, items } = await dosInsumosEnCamino()
      const [caduco, otro] = items
      await caducarEnCamino(caduco.itemId)
      const seCae = jest.spyOn(prisma.stockBatch, 'findMany').mockRejectedValueOnce(new Error('se cayó la base'))
      try {
        await expect(caduco.recibir()).resolves.toMatchObject({ id })
      } finally {
        seCae.mockRestore()
      }
      await otro.recibir()
      expect((await insumoDe(caduco.destino)).saldo).toBe('3') // recibido y todavía a la venta: el otro no es suyo

      await caduco.recibir()
      await caduco.recibir()

      expect((await insumoDe(caduco.destino)).saldo).toBe('0')
      expect(await costosDe(caduco.destino, RawMaterialMovementType.SPOILAGE)).toEqual([`-${todo}`])
      expect((await insumoDe(otro.destino)).saldo).toBe('3')
    })

    // Un negocio abierto de noche: lo que llegó ayer venció a las 22:00 y la pasada de las 2:17 todavía no corre.
    it('cada recepción mira sólo lo que llegó en ELLA: ni otra parte del traslado ni repetir la de ayer dan de baja lo que venció anoche', async () => {
      const { id, items } = await dosInsumosEnCamino()
      const [deAyer, deHoy] = items
      await deAyer.recibir()
      await prisma.interVenueTransferReceipt.updateMany({ where: { transferId: id }, data: { receivedAt: AYER() } })
      await caducarEnCamino(deAyer.itemId, new Date(venueStartOfDay().getTime() - 2 * 3_600_000))

      await deHoy.recibir()
      await deAyer.recibir()

      expect((await lotes(deAyer.destino)).map(l => [l.q, l.status])).toEqual([['3', BatchStatus.ACTIVE]])
      await markExpiredBatches(destinoVenue) // a ése le toca la madrugada
      expect((await insumoDe(deAyer.destino)).saldo).toBe('0')
    })

    // La primera parte se va entera a lo ya vendido y su lote queda AGOTADO, no dado de baja: la segunda sigue pagando esa deuda.
    // $10.01 no se parte exacto entre 3 kg: lo que queda se valúa con el envío completo, o un centavo cambiaba de lado al recibir en partes.
    it.each([
      ['caduca HOY (ya pasó su hora)', '-1', 0, '2', '2', '6.67', BatchStatus.ACTIVE],
      ['caduca HOY (ya pasó su hora)', '-2', 0, '1', '1', '3.34', BatchStatus.ACTIVE],
      ['caducó AYER', '-1', -1, '0', '2', '6.67', BatchStatus.EXPIRED],
      ['caducó AYER', '-2', -1, '0', '1', '3.34', BatchStatus.EXPIRED],
      ['caducó AYER', '-3', -1, '0', '0', '0', BatchStatus.DEPLETED],
    ])('🔴 en dos partes da lo mismo que junta · %s, saldo inicial %s', async (_caso, inicial, ms, saldo, q, importe, status) => {
      for (const partes of [['3'], ['1', '2']]) {
        const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
        const destino = await insumo(destinoVenue, Unit.KILOGRAM, inicial, '5')
        await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.01' : null, 2)
        const t = await despachar(origen, destino, '3')
        await caducarEnCamino(t.itemId, new Date(venueStartOfDay().getTime() + ms))

        for (const parte of partes) await recibir(t, parte)

        const sale = prendido ? importe : txt(N(q).mul('3.3333'))
        expect({
          partes,
          saldo: (await insumoDe(destino)).saldo,
          lotes: (await lotes(destino)).map(l => [l.q, l.rv, l.status]),
          merma: (await kardex(destino))
            .filter(([tipo]) => tipo === RawMaterialMovementType.SPOILAGE)
            .map(([, kg, , , costo]) => [kg, costo]),
        }).toEqual({
          partes,
          saldo,
          lotes: [[q, prendido ? importe : null, status]],
          merma: status === BatchStatus.EXPIRED ? [[`-${q}`, `-${sale}`]] : [],
        })
      }
    })

    it('3,000,000 mg de un lote de $0.01 entran al promedio como cantidad con su centavo, no como gratis', async () => {
      const origen = await insumo(origenVenue, Unit.MILLIGRAM, '3000000', '0')
      const destino = await insumo(destinoVenue, Unit.MILLIGRAM, '1000000', '0.00001')
      // El lote muestra $0 por mg (0.01 ÷ 3,000,000 a 8 decimales), pero guarda $0.01.
      const a = await loteDeOrigen(origen, Unit.MILLIGRAM, '3000000', '0', prendido ? '0.01' : null, 2)

      const t = await despachar(origen, destino, '3000000')
      await recibir(t, '3000000')

      expect(await asignaciones(t.itemId)).toEqual([['3000000', prendido ? '0.01' : null]])
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual([prendido ? '0.01' : '0'])
      // Prendido: (1,000,000 × 0.00001 + $0.01) ÷ 4,000,000 = 0.0000025025 → 0.0000025. Hoy el lote de $0 por mg es «gratis» y
      // el costo se queda en el de antes.
      expect(await insumoDe(destino)).toEqual({ saldo: '4000000', costo: prendido ? '0.0000025' : '0.00001' })
      const [l] = await lotes(destino)
      expect(l.rv).toBe(prendido ? '0.01' : null)
      if (prendido) {
        expect(await pagoDeDeuda(a, '0.01')).toBe('0.00')
        expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
      }
    })

    it('un traslado le suma a un lote RETENIDO del destino y, al liberarlo, regresa TODO su importe', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '5')
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', prendido ? '10.00' : null, 2)

      const t = await despachar(origen, destino, '3')
      await recibir(t, '1')
      const [{ id: loteDestino }] = await lotes(destino)
      await quarantineBatch(destinoVenue, loteDestino, 'Empaque roto')
      // Llegan los otros 2 kg al lote ya retenido: se quedan con él, fuera de la venta; prendido suma su tramo ($6.67) sin deuda.
      await recibir(t, '2')
      expect((await lotes(destino)).map(l => [l.q, l.rv, l.status])).toEqual([['3', prendido ? '10' : null, BatchStatus.QUARANTINED]])
      expect(await insumoDe(destino).then(i => i.saldo)).toBe('0')

      await releaseBatchFromQuarantine(destinoVenue, loteDestino, 'Certificado recibido')

      // Entrada 1 kg, retención de ese 1 kg, entrada al retenido en cantidad 0 sin importe (como hoy) y la liberación de los 3 kg.
      const movs = await prisma.rawMaterialMovement.findMany({
        where: { batchId: loteDestino },
        select: { type: true, quantity: true, costImpact: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      })
      expect(movs.map(m => [m.type, txt(m.quantity), txt(m.costImpact)])).toEqual([
        [RawMaterialMovementType.TRANSFER_IN, '1', prendido ? '3.33' : '3.3333'],
        [RawMaterialMovementType.SPOILAGE, '-1', prendido ? '-3.33' : '-3.3333'],
        [RawMaterialMovementType.TRANSFER_IN, '0', null],
        [RawMaterialMovementType.ADJUSTMENT, '3', prendido ? '10' : '9.9999'],
      ])
      expect((await lotes(destino)).map(l => [l.q, l.rv, l.status])).toEqual([['3', prendido ? '10' : null, BatchStatus.ACTIVE]])
      expect(await insumoDe(destino).then(i => i.saldo)).toBe('3')
      if (prendido) {
        expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
        expect(await pagoDeDeuda(loteDestino, '0')).toBe('0.00')
      }
    })
  })

  // ── sólo prendido ───────────────────────────────────────────────────────────

  describe('prendido', () => {
    // F1b, requisito 4: la salida contestaba distinto que la recepción y la diferencia (redondeaba sin decirlo).
    it('🔴 despachar 0.9996 kg responde 400 y no escribe nada; repetir una salida que se hizo apagado contesta lo de siempre', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '10')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '5')
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '3', '10', '30.00', 2)
      const crear = async () => {
        const t = await createInterVenueTransfer(
          origenVenue,
          {
            mode: InterVenueTransferMode.PUSH,
            sourceVenueId: origenVenue,
            destinationVenueId: destinoVenue,
            items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: 1 }],
          },
          staffId,
        )
        const envio = {
          idempotencyKey: randomUUID(),
          items: [{ itemId: t.items[0].id, quantity: 0.9996, shortfallReason: 'Merma al pesar' }],
        }
        return () => dispatchInterVenueTransfer(origenVenue, t.id, envio, staffId)
      }
      const rechazada = await crear()
      await expect(rechazada()).rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringMatching(/excede la precisión del inventario/),
      })
      expect((await lotes(origen)).map(l => [l.id, l.q, l.rv])).toEqual([[a, '3', '30']])
      expect(await costosDe(origen, RawMaterialMovementType.TRANSFER_OUT)).toEqual([])

      await ponerModoDeLotes(null)
      const hecha = await crear()
      const primera = await hecha()
      await ponerModoDeLotes(new Date())
      expect((await hecha())?.status).toBe(primera?.status)
    })

    // F1b, requisito 6: el costo que ENSEÑA el lote del destino sale de lo que valió el envío, no del costo por unidad del origen.
    it('🔴 3 kg que salieron por $10.00 llegan a un lote que dice $3.33333333 por kg, no $3.3333', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '5')
      await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', '10.00', 2)
      const t = await despachar(origen, destino, '3')
      await recibir(t, '3')
      const [l] = await prisma.stockBatch.findMany({ where: { rawMaterialId: destino }, select: { costPerUnit: true }, take: 2 })
      expect(txt(l.costPerUnit)).toBe('3.33333333')
    })

    beforeEach(() => ponerModoDeLotes(new Date()))

    it('I4 perdiendo primero: la diferencia toma el primer tramo y las recepciones siguen donde quedó', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '12', '1.5')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '10')
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '6', '1.6667', '10.00', 3)
      const b = await loteDeOrigen(origen, Unit.KILOGRAM, '6', '1.1667', '7.00', 2)

      const t = await despachar(origen, destino, '10')
      await perder(t, '1')
      await recibir(t, '4')
      await recibir(t, '5')

      // Pérdida: A de 0 a 1 → V(1) = $1.67. Recepción 4: A de 1 a 5 → $8.33 − $1.67 = $6.66. Recepción 5: A de 5 a 6 → $1.67 y
      // B de 0 a 4 → $4.67 (el total de B).
      expect(await diferencias(t.itemId)).toEqual(['1.67'])
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual(['6.66', '1.67', '4.67'])
      expect(N('1.67').add('6.66').add('1.67').add('4.67').toFixed(2)).toBe('14.67')
      const destinoLotes = await lotes(destino)
      expect(destinoLotes.map(l => [l.q, l.rv])).toEqual([
        ['5', '8.33'],
        ['4', '4.67'],
      ])
      expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
      expect(await pagoDeDeuda(b, '7.00')).toBe('0.00')
      for (const l of destinoLotes) expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
    })

    it('despachar 3 kg por $0.01 y recibir 1 + 2: el costo queda en $0.0033/kg y los lotes suman $0.01', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '0.00333333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '10')
      const a = await loteDeOrigen(origen, Unit.KILOGRAM, '3', '0.00333333', '0.01', 2)

      const t = await despachar(origen, destino, '3')
      await recibir(t, '1')
      // El primer tramo vale $0.00 (centavos(0.01 ÷ 3)), pero el promedio usa la tarifa: ya no se queda el costo de $10.
      expect(await insumoDe(destino)).toEqual({ saldo: '1', costo: '0.00333333' })
      await recibir(t, '2')

      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual(['0', '0.01'])
      expect(await insumoDe(destino)).toEqual({ saldo: '3', costo: '0.00333333' })
      const destinoLotes = await lotes(destino)
      expect(destinoLotes.reduce((s, l) => s.add(l.rv!), N(0)).toFixed(2)).toBe('0.01')
      expect(await pagoDeDeuda(a, '0.01')).toBe('0.00')
      for (const l of destinoLotes) expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
    })

    it('despachar 3,000,000 mg por $0.01 y recibir 1,000,000 + 2,000,000: el costo queda en $0.00000000/mg, no en el de antes', async () => {
      const origen = await insumo(origenVenue, Unit.MILLIGRAM, '3000000', '0')
      const destino = await insumo(destinoVenue, Unit.MILLIGRAM, '0', '0.00001')
      const a = await loteDeOrigen(origen, Unit.MILLIGRAM, '3000000', '0', '0.01', 2)

      const t = await despachar(origen, destino, '3000000')
      await recibir(t, '1000000')
      // 1,000,000 × (0.01 ÷ 3,000,000) ÷ 1,000,000 a 8 decimales es 0: se guarda 0 (lo más cercano), no se conserva $0.00001.
      expect(await insumoDe(destino)).toEqual({ saldo: '1000000', costo: '0' })
      await recibir(t, '2000000')

      // La segunda no promedia el primer millón como si valiera $10 (1,000,000 × $0.00001): sigue en 0.
      expect(await insumoDe(destino)).toEqual({ saldo: '3000000', costo: '0' })
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual(['0', '0.01'])
      const destinoLotes = await lotes(destino)
      expect(destinoLotes.reduce((s, l) => s.add(l.rv!), N(0)).toFixed(2)).toBe('0.01')
      expect(await pagoDeDeuda(a, '0.01')).toBe('0.00')
      for (const l of destinoLotes) expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
    })

    it('todo lo que entra es gratis (valueDispatched = 0): el costo del destino se queda como estaba', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '0')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '10')
      await loteDeOrigen(origen, Unit.KILOGRAM, '3', '0', '0.00', 2)

      const t = await despachar(origen, destino, '3')
      await recibir(t, '3')

      expect(await asignaciones(t.itemId)).toEqual([['3', '0']])
      expect(await insumoDe(destino)).toEqual({ saldo: '3', costo: '10' })
      expect((await lotes(destino)).map(l => l.rv)).toEqual(['0'])
    })

    it('una asignación despachada apagado (sin valueDispatched) sigue con la regla de hoy al recibirse prendido', async () => {
      const origen = await insumo(origenVenue, Unit.KILOGRAM, '3', '3.3333')
      const destino = await insumo(destinoVenue, Unit.KILOGRAM, '0', '10')
      await ponerModoDeLotes(null)
      await loteDeOrigen(origen, Unit.KILOGRAM, '3', '3.3333', null, 2)
      const t = await despachar(origen, destino, '2')
      expect(await asignaciones(t.itemId)).toEqual([['2', null]])
      await ponerModoDeLotes(new Date())

      await recibir(t, '1')
      await perder(t, '1')

      // Recepción: la regla de hoy (1 × 3.3333) y el lote la guarda en centavos ($3.33); su movimiento lleva lo mismo que el lote.
      expect(await costosDe(destino, RawMaterialMovementType.TRANSFER_IN)).toEqual(['3.33'])
      const [l] = await lotes(destino)
      expect([l.q, l.rv]).toEqual(['1', '3.33'])
      expect(await pagoDeDeuda(l.id, '0')).toBe('0.00')
      // Diferencia: la de hoy, 1 × 3.3333. Promedio: el de hoy con el costo de la asignación.
      expect(await diferencias(t.itemId)).toEqual(['3.3333'])
      expect(await insumoDe(destino)).toEqual({ saldo: '1', costo: '3.3333' })
    })
  })
})
