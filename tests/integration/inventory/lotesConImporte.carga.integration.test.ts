/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1, T11 — la carga del encendido (`encenderAlArrancar`), contra PostgreSQL real.
 *
 * Cada prueba es un caso de la lista «Prueba t11» del encargo, con su nombre. La tarea programada y el rescate NO viven en el servidor:
 * aquí se simulan con su SQL literal del encargo (`tarea` y `rescate`, abajo).
 *
 * Los cruces son deterministas: una transacción se detiene con el candado tomado (una compuerta dentro de su cuerpo, o el gancho de
 * pruebas `antesDeConfirmar`) y la otra se OBSERVA esperando en `pg_locks` de ESTA base; nunca `Promise.all` a ciegas ni un `sleep`
 * como sincronía.
 *
 * La carga toca TODOS los lotes de la base: cada prueba fotografía su importe antes y lo regresa después, y deja la fila `lotes` sin
 * fechas, sin fila `deuda` y el interruptor en memoria apagado, también si falla.
 */
import { BatchStatus, Prisma, PrismaClient, RawMaterialMovementType, Unit } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { LLAVE_DE_LA_CARGA, tomarCandadoExclusivoDeLaCarga } from '@/services/inventory/candadoDeLaCarga'
import {
  encenderAlArrancar,
  fijarModoDesdeLaBase,
  INTERRUPTORES_DEL_BINARIO,
  type InterruptorConocido,
  type ModoAlArrancar,
} from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, importeInicial, interruptorDeLotes, tomarDelLote } from '@/services/inventory/importeDelLote'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'

jest.setTimeout(120_000)

const logger = jest.requireMock('@/config/logger').default as Record<'info' | 'error' | 'warn', jest.Mock>

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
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

describe('lotes con importe · la carga del encendido (T11)', () => {
  let orgId: string
  let venueId: string
  let rmId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  // ── la tarea programada y el rescate, con su SQL literal del encargo ─────────

  /** El `now()` de la base al empezar la corrida de la tarea. */
  const inicioDeLaTarea = async () => (await prisma.$queryRaw<Array<{ inicio: string }>>`SELECT now()::text AS inicio`)[0].inicio

  /** El paso 2 de la tarea: escribe el boleto sólo si no lo borró un rescate posterior a su inicio. Devuelve las filas tocadas. */
  const tarea = (inicio: string) =>
    prisma.$executeRaw`
      UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '10 minutes'
       WHERE id = 'lotes' AND "loadedAt" IS NULL AND ("rescateEn" IS NULL OR "rescateEn" < ${inicio}::timestamptz)`

  const ponerBoleto = async () => expect(await tarea(await inicioDeLaTarea())).toBe(1)

  /** El rescate: el MISMO candado de la carga y, en la misma transacción, borra el boleto y deja su hora. `aparcar` lo detiene ahí. */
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

  /** Cuántas transacciones de ESTA base esperan el candado de la carga. */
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

  // ── siembra y lecturas ───────────────────────────────────────────────────

  async function lote(o: {
    rq: Prisma.Decimal.Value
    cpu: Prisma.Decimal.Value
    inicial?: Prisma.Decimal.Value
    status?: BatchStatus
    rv?: Prisma.Decimal.Value | null
    unit?: Unit
  }) {
    return (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: rmId,
          venueId,
          batchNumber: `CARGA-${tag()}`,
          initialQuantity: N(o.inicial ?? o.rq),
          remainingQuantity: N(o.rq),
          unit: o.unit ?? Unit.KILOGRAM,
          costPerUnit: N(o.cpu),
          remainingValue: o.rv == null ? null : N(o.rv),
          receivedDate: new Date(),
          status: o.status ?? BatchStatus.ACTIVE,
        },
        select: { id: true },
      })
    ).id
  }

  /**
   * Un movimiento ligado al lote: positivo = entrada (compra); negativo = salida, de una venta (uso, con su orden) o una merma (para que
   * el costo de ventas del periodo lea sólo la venta de la primera prueba).
   */
  const mov = (batchId: string, cantidad: Prisma.Decimal.Value, costo: Prisma.Decimal.Value | null, reference?: string) =>
    prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId: rmId,
        venueId,
        batchId,
        type: !N(cantidad).isNegative()
          ? RawMaterialMovementType.PURCHASE
          : reference
            ? RawMaterialMovementType.USAGE
            : RawMaterialMovementType.SPOILAGE,
        quantity: N(cantidad),
        unit: Unit.KILOGRAM,
        previousStock: N(0),
        newStock: N(0),
        costImpact: costo === null ? null : N(costo),
        reference: reference ?? null,
      },
    })

  /** El importe de un lote, como texto con 2 decimales (o null). */
  const importe = async (id: string) =>
    (await prisma.$queryRaw<Array<{ rv: string | null }>>`SELECT "remainingValue"::text AS rv FROM "StockBatch" WHERE id = ${id}`)[0].rv

  const fijar = (id: string, rv: string) => prisma.$executeRaw`UPDATE "StockBatch" SET "remainingValue" = ${rv}::numeric WHERE id = ${id}`

  // ── foto y limpieza ──────────────────────────────────────────────────────

  let foto: Array<{ id: string; rv: string | null }> = []

  async function dejarComoEstaba() {
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = NULL, "boletoHasta" = NULL, "rescateEn" = NULL WHERE id = 'lotes'`
    await prisma.$executeRaw`DELETE FROM "ValuationSwitch" WHERE id = 'deuda'`
    fijarInterruptorDeLotes(null)
  }

  beforeAll(async () => {
    await dejarComoEstaba()
    const org = await prisma.organization.create({
      data: { name: `Org carga ${tag()}`, email: `carga-${tag()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V carga ${tag()}`, slug: `vcarga-${tag()}` } })).id
    rmId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-CARGA-${tag()}`,
          currentStock: N(100),
          unit: Unit.KILOGRAM,
          unitType: 'WEIGHT',
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(10),
          avgCostPerUnit: N(10),
        },
      })
    ).id
  })

  beforeEach(async () => {
    for (const m of Object.values(logger)) m.mockClear()
    foto = await prisma.$queryRaw<Array<{ id: string; rv: string | null }>>`SELECT id, "remainingValue"::text AS rv FROM "StockBatch"`
  })

  afterEach(async () => {
    await dejarComoEstaba()
    // Los lotes que ya había regresan a su importe (la carga los toca todos); los de esta prueba son del venue y se borran al final.
    await prisma.$executeRaw`
      UPDATE "StockBatch" sb SET "remainingValue" = f.rv::numeric
        FROM unnest(${foto.map(f => f.id)}::text[], ${foto.map(f => f.rv)}::text[]) AS f(id, rv)
       WHERE sb.id = f.id`
  })

  afterAll(async () => {
    await dejarComoEstaba()
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!venueId || !orgId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── t11 ──────────────────────────────────────────────────────────────────

  it('la primera carga, con todos los lotes nulos; los regresos que ya existen quedan sin tocar y el lector da lo mismo que hoy', async () => {
    // Lotes variados, con el importe que debe quedar (escrito a mano: no sale de `importeInicial`).
    const casos: Array<{ que: string; id: string; espera: string }> = []
    const caso = async (que: string, espera: string, o: Parameters<typeof lote>[0], movs: Array<[string, string | null]> = []) => {
      const id = await lote(o)
      for (const [q, c] of movs) await mov(id, q, c)
      casos.push({ que, id, espera })
    }
    await caso('cantidad 0 con entrada con dinero', '0.00', { rq: '0', inicial: '10', cpu: '5' }, [['10', '55.0000']])
    await caso('sólo su entrada, con costImpact, y la conserva', '7.00', { rq: '3', cpu: '7.12345678' }, [['3', '7.0000']])
    await caso('entrada sin costImpact', '8.25', { rq: '2', cpu: '4.12345678' }, [['2', null]])
    await caso('con salidas', '60.00', { rq: '6', inicial: '10', cpu: '10' }, [
      ['10', '100.0000'],
      ['-4', '-40.0000'],
    ])
    await caso('sin movimientos ligados, costo de 8 decimales', '6.17', { rq: '5', cpu: '1.23456789' })
    await caso('una sola entrada de otra cantidad', '21.00', { rq: '7', inicial: '10', cpu: '3' }, [['10', '30.0000']])
    await caso('dos entradas', '9.00', { rq: '3', cpu: '3' }, [
      ['1', '2.0000'],
      ['2', '5.0000'],
    ])
    await caso('medio centavo exacto por cantidad × costo', '0.13', { rq: '0.250', cpu: '0.5' })
    await caso('medio centavo exacto en la entrada (4 decimales)', '10.01', { rq: '1', cpu: '99' }, [['1', '10.0050']])
    await caso('negativo por la entrada: la mitad lejos de cero', '-2.35', { rq: '1', cpu: '1' }, [['1', '-2.3450']])
    await caso('negativo por cantidad × costo: la mitad lejos de cero', '-0.13', { rq: '0.250', cpu: '-0.5' })
    await caso('importe grande', '999999999998990.00', { rq: '999999999.999', cpu: '999999.99999999' })
    await caso('DEPLETED', '0.00', { rq: '0', inicial: '4', cpu: '2', status: BatchStatus.DEPLETED })
    await caso('EXPIRED', '3.00', { rq: '2', cpu: '1.5', status: BatchStatus.EXPIRED })
    await caso('QUARANTINED', '0.33', { rq: '1', cpu: '0.33333333', status: BatchStatus.QUARANTINED })

    // Una venta de antes de la carga con su reembolso y su regreso (la regla de hoy, sin crédito guardado).
    const loteVenta = await lote({ rq: '8', inicial: '10', cpu: '50' })
    const orden = await prisma.order.create({
      data: { venueId, orderNumber: `CARGA-${tag()}`, total: N(240), subtotal: N(240), taxAmount: N(0), tipAmount: N(0) },
    })
    await mov(loteVenta, '-2', '-100.0000', orden.id)
    const reembolso = await prisma.payment.create({
      data: {
        venueId,
        orderId: orden.id,
        amount: N(-120),
        tipAmount: 0,
        netAmount: N(-120),
        feePercentage: 0,
        feeAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
      },
    })
    const loteRegreso = await lote({ rq: '1', cpu: '50' })
    const regreso = await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId: rmId,
        venueId,
        batchId: loteRegreso,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: N(1),
        unit: Unit.KILOGRAM,
        previousStock: N(0),
        newStock: N(1),
        costImpact: N(50),
        reference: reembolso.id,
        reason: 'Reembolso',
      },
      select: { id: true },
    })
    const periodo = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 3_600_000) }
    const costoDeHoy = await computePeriodCogsCents(venueId, periodo.from, periodo.to)
    expect(costoDeHoy).toBe(10000 - 5000) // salió $100 y el regreso acredita $50: el lector de hoy

    await ponerBoleto()
    const modos = await encenderAlArrancar(prisma, { variables: PIDE })

    expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) }])
    const fila = await filaLotes()
    expect(fila.loadedAt).toEqual(modos[0].loadedAt)
    expect(fila.boletoHasta).toBeNull()
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: modos[0].loadedAt })

    // Cada lote: el número escrito a mano, y el mismo que da `importeInicial` con sus movimientos ligados.
    for (const c of casos) expect({ que: c.que, rv: await importe(c.id) }).toEqual({ que: c.que, rv: c.espera })
    const ids = [...casos.map(c => c.id), loteVenta, loteRegreso]
    const lotes = await prisma.stockBatch.findMany({
      where: { id: { in: ids } },
      select: { id: true, remainingQuantity: true, costPerUnit: true, remainingValue: true },
      take: 100,
    })
    const ligados = await prisma.rawMaterialMovement.findMany({
      where: { batchId: { in: ids } },
      select: { batchId: true, quantity: true, costImpact: true },
      take: 100,
    })
    expect(lotes).toHaveLength(ids.length)
    for (const l of lotes) {
      const suyos = ligados.filter((m: { batchId: string | null }) => m.batchId === l.id)
      expect({ id: l.id, rv: l.remainingValue?.toFixed(2) }).toEqual({ id: l.id, rv: importeInicial(l, suyos).toFixed(2) })
    }

    // El regreso de antes de la carga: sin crédito guardado, y el lector (ya prendido) da lo mismo que hoy.
    const despues = await prisma.rawMaterialMovement.findUniqueOrThrow({
      where: { id: regreso.id },
      select: { cogsCredit: true, cogsCreditQuantity: true, cogsCreditAfterReversal: true },
    })
    expect(despues).toEqual({ cogsCredit: null, cogsCreditQuantity: null, cogsCreditAfterReversal: null })
    expect(await computePeriodCogsCents(venueId, periodo.from, periodo.to)).toBe(costoDeHoy)

    expect(logger.info).toHaveBeenCalledWith('Lotes con importe: interruptor «lotes» prendido (cargó ahora)', {
      interruptor: 'lotes',
      modo: 'prendido',
      cargo: true,
      motivo: 'cargo',
    })
  })

  it('un rescate que llega mientras la carga tiene el candado espera, y el arranque queda prendido', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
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
    expect(fila.boletoHasta).toBeNull()
    expect(fila.rescateEn).not.toBeNull()
    expect(fila.rescateEn!.getTime()).toBeGreaterThanOrEqual(fila.loadedAt!.getTime())
    expect(await importe(id)).toBe('6.00')
    expect(interruptorDeLotes().prendido).toBe(true)
  })

  it('un rescate que llega antes deja a la carga sin boleto: al tomar el candado no carga y arranca apagado', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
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
    const modos = await carga

    expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'sin-boleto', loadedAt: null }])
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBeNull()
    const fila = await filaLotes()
    expect([fila.loadedAt, fila.boletoHasta]).toEqual([null, null])
    expect(fila.rescateEn).not.toBeNull()
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('un boleto que vence a media carga no confirma y se deshace', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '3 seconds' WHERE id = 'lotes'`
    const { cargar, interruptores } = conEspia()

    const modos = await encenderAlArrancar(prisma, {
      variables: PIDE,
      interruptores,
      // Ya cargó: espera, DENTRO de la transacción, a que el reloj de la base pase el boleto.
      antesDeConfirmar: async tx => {
        const vencio = async () =>
          (
            await tx.$queryRaw<Array<{ vencio: boolean }>>`
              SELECT clock_timestamp() > "boletoHasta" AS vencio FROM "ValuationSwitch" WHERE id = 'lotes'`
          )[0].vencio
        expect(await hasta(vencio, 15_000)).toBe(true)
      },
    })

    expect(cargar).toHaveBeenCalledTimes(1)
    expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'boleto-vencio-a-media-carga', loadedAt: null }])
    expect(await importe(id)).toBeNull()
    expect((await filaLotes()).loadedAt).toBeNull()
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    expect(logger.info).toHaveBeenCalledWith(
      'Lotes con importe: interruptor «lotes» apagado (no cargó: el boleto venció mientras cargaba (se deshizo))',
      expect.objectContaining({ cargo: false, motivo: 'boleto-vencio-a-media-carga' }),
    )
  })

  it('un boleto que vence mientras la carga espera el candado: la vigencia se mide ya con el candado (clock_timestamp), no carga', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '2 seconds' WHERE id = 'lotes'`
    // Alguien tiene el candado (sin cambiar nada) mientras la carga lo espera y el boleto vence.
    const tomado = compuerta()
    const soltar = compuerta()
    const otro = prisma.$transaction(
      async tx => {
        await tomarCandadoExclusivoDeLaCarga(tx)
        tomado.abrir()
        await soltar.promesa
      },
      { timeout: 30_000 },
    )
    const { cargar, interruptores } = conEspia()
    let carga: Promise<ModoAlArrancar[]> = Promise.resolve([])
    try {
      await aTiempo(tomado.promesa, 20_000, 'no se tomó el candado')
      carga = encenderAlArrancar(prisma, { variables: PIDE, interruptores })
      expect(await hasta(async () => (await esperandoElCandado()) === 1)).toBe(true)
      const vencio = async () =>
        (
          await prisma.$queryRaw<Array<{ vencio: boolean }>>`
            SELECT clock_timestamp() > "boletoHasta" AS vencio FROM "ValuationSwitch" WHERE id = 'lotes'`
        )[0].vencio
      expect(await hasta(vencio, 15_000)).toBe(true)
    } finally {
      soltar.abrir()
    }
    await otro
    const modos = await carga

    expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'boleto-vencido', loadedAt: null }])
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBeNull()
  })

  it('la carga de la fila `deuda` no cambia ningún lote: el de 1,000 g por $4.00 con 500 g que salieron de 1 en 1 sigue en $2.50', async () => {
    // El lote, como lo dejaron 500 salidas de 1 g con R1 (prendido): $2.50. Recalcularlo daría $2.00.
    let simulado: {
      remainingQuantity: Prisma.Decimal.Value
      costPerUnit: Prisma.Decimal.Value
      remainingValue: Prisma.Decimal.Value | null
    } = { remainingQuantity: '1000', costPerUnit: '0.004', remainingValue: '4.00' }
    for (let i = 0; i < 500; i++) {
      const r = tomarDelLote(simulado, 1, true)
      simulado = { ...simulado, remainingQuantity: r.remainingQuantity, remainingValue: r.remainingValue }
    }
    expect([N(simulado.remainingQuantity).toFixed(), N(simulado.remainingValue!).toFixed(2)]).toEqual(['500', '2.50'])
    expect(importeInicial({ remainingQuantity: '500', costPerUnit: '0.004' }, []).toFixed(2)).toBe('2.00')
    const id = await lote({ rq: '500', inicial: '1000', cpu: '0.004', rv: '2.50', unit: Unit.GRAM })

    // `lotes` ya cargada; `deuda` con su boleto vigente y su variable pidiéndola.
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
    await prisma.$executeRaw`
      INSERT INTO "ValuationSwitch" (id, "boletoHasta") VALUES ('deuda', clock_timestamp() + interval '10 minutes')`
    const { cargar, interruptores } = conEspia()
    const cargarDeuda = jest.fn(async (_tx: Prisma.TransactionClient) => undefined)
    const fijarDeuda = jest.fn((_loadedAt: Date | null) => undefined)
    interruptores.push({ id: 'deuda', variable: 'DEUDA_CON_VALOR', pide: 'prendida', cargar: cargarDeuda, fijar: fijarDeuda })

    const modos = await encenderAlArrancar(prisma, {
      variables: { IMPORTE_DE_LOTES: 'prendido', DEUDA_CON_VALOR: 'prendida' },
      interruptores,
    })

    expect(modos).toEqual([
      { id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt: expect.any(Date) },
      { id: 'deuda', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) },
    ])
    expect(cargar).not.toHaveBeenCalled()
    expect(cargarDeuda).toHaveBeenCalledTimes(1)
    expect(fijarDeuda).toHaveBeenCalledWith(modos[1].loadedAt)
    expect(await importe(id)).toBe('2.50')
    const deuda = await prisma.$queryRaw<Array<{ loadedAt: Date | null; boletoHasta: Date | null }>>`
      SELECT "loadedAt", "boletoHasta" FROM "ValuationSwitch" WHERE id = 'deuda'`
    expect(deuda).toEqual([{ loadedAt: modos[1].loadedAt, boletoHasta: null }])
  })

  it('una versión que no conoce la fila `deuda`, con `deuda.loadedAt` lleno, no arranca y lo dice en el log', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const boleto = (await filaLotes()).boletoHasta
    await prisma.$executeRaw`INSERT INTO "ValuationSwitch" (id, "loadedAt") VALUES ('deuda', clock_timestamp())`
    const { cargar, interruptores } = conEspia()

    await expect(encenderAlArrancar(prisma, { variables: PIDE, interruptores })).rejects.toThrow(/«deuda»/)

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no conoce «deuda»'))
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBeNull()
    expect(await filaLotes()).toEqual({ loadedAt: null, boletoHasta: boleto, rescateEn: null })
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('un reinicio, con la variable o sin ella, no recalcula y arranca prendido', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const [primera] = await encenderAlArrancar(prisma, { variables: PIDE })
    expect(primera).toEqual({ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) })
    // Después de la carga, una salida prendida movió el lote: el reinicio no lo puede recalcular.
    await fijar(id, '5.55')

    for (const variables of [PIDE, {}]) {
      fijarInterruptorDeLotes(null) // un proceso nuevo arranca con la memoria apagada
      const { cargar, interruptores } = conEspia()
      const modos = await encenderAlArrancar(prisma, { variables, interruptores })
      expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt: primera.loadedAt }])
      expect(cargar).not.toHaveBeenCalled()
      expect(await importe(id)).toBe('5.55')
      expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: primera.loadedAt })
      expect(logger.info).toHaveBeenLastCalledWith(
        'Lotes con importe: interruptor «lotes» prendido (ya estaba cargado)',
        expect.objectContaining({ cargo: false, motivo: 'ya-cargado' }),
      )
    }
  })

  it('con `loadedAt`, la variable apagada o borrada arranca prendido igual: ya no hay apagado', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
    const { loadedAt } = await filaLotes()
    for (const variables of [{ IMPORTE_DE_LOTES: 'apagado' }, { IMPORTE_DE_LOTES: undefined }, {}]) {
      fijarInterruptorDeLotes(null)
      const { cargar, interruptores } = conEspia()
      expect(await encenderAlArrancar(prisma, { variables, interruptores })).toEqual([
        { id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt },
      ])
      expect(cargar).not.toHaveBeenCalled()
      expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt })
    }
    expect(await importe(id)).toBeNull() // no cargó nada: con `loadedAt` ya no hay carga
  })

  it('una falla a media carga deja todo como estaba, apagado como hoy, y el siguiente arranque con el boleto vigente la completa', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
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
    expect(await importe(id)).toBeNull() // …y Postgres lo deshizo entero
    expect(await filaLotes()).toEqual({ loadedAt: null, boletoHasta: boleto, rescateEn: null })
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })

    const modos = await encenderAlArrancar(prisma, { variables: PIDE })
    expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) }])
    expect(await importe(id)).toBe('6.00')
  })

  it('la variable sin boleto, con el boleto vencido o con el boleto borrado por el rescate: no carga y arranca apagado', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    const casos: Array<{ preparar: () => Promise<unknown>; motivo: string; texto: string; variables: Record<string, string> }> = [
      { preparar: async () => undefined, motivo: 'sin-boleto', texto: 'no cargó: sin boleto', variables: PIDE },
      {
        preparar: () =>
          prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() - interval '1 second' WHERE id = 'lotes'`,
        motivo: 'boleto-vencido',
        texto: 'no cargó: el boleto ya venció',
        variables: PIDE,
      },
      {
        preparar: async () => {
          await ponerBoleto()
          await rescate()
        },
        motivo: 'sin-boleto',
        texto: 'no cargó: sin boleto',
        variables: PIDE,
      },
      // Y el control: el boleto vigente sin la variable tampoco carga.
      { preparar: ponerBoleto, motivo: 'sin-variable', texto: 'no cargó: sin la variable que la pide', variables: {} },
    ]
    for (const c of casos) {
      await dejarComoEstaba()
      logger.info.mockClear()
      await c.preparar()
      const { cargar, interruptores } = conEspia()
      const modos = await encenderAlArrancar(prisma, { variables: c.variables, interruptores })
      expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: c.motivo, loadedAt: null }])
      expect(cargar).not.toHaveBeenCalled()
      expect(await importe(id)).toBeNull()
      expect((await filaLotes()).loadedAt).toBeNull()
      expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
      expect(logger.info).toHaveBeenCalledWith(
        `Lotes con importe: interruptor «lotes» apagado (${c.texto})`,
        expect.objectContaining({ cargo: false, motivo: c.motivo }),
      )
    }
  })

  it('una tarea que empezó antes de un rescate no puede escribir el boleto', async () => {
    const inicio = await inicioDeLaTarea()
    await rescate()
    expect(await tarea(inicio)).toBe(0)
    expect((await filaLotes()).boletoHasta).toBeNull()

    // Control: la corrida que empieza DESPUÉS del rescate sí lo escribe.
    expect(await tarea(await inicioDeLaTarea())).toBe(1)
    expect((await filaLotes()).boletoHasta).not.toBeNull()
  })

  it('dos instancias que arrancan a la vez cargan una sola vez', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const { cargar, interruptores } = conEspia()
    const enElGancho = compuerta()
    const soltar = compuerta()
    const a = encenderAlArrancar(prisma, {
      variables: PIDE,
      interruptores,
      antesDeConfirmar: async () => {
        enElGancho.abrir()
        await soltar.promesa
      },
    })
    let b: Promise<ModoAlArrancar[]> = Promise.resolve([])
    try {
      await aTiempo(enElGancho.promesa, 20_000, 'la instancia A no llegó a confirmar')
      b = encenderAlArrancar(prisma, { variables: PIDE, interruptores })
      expect(await hasta(async () => (await esperandoElCandado()) === 1)).toBe(true)
    } finally {
      soltar.abrir()
    }
    const [modosA, modosB] = [await a, await b]

    expect(modosA).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: expect.any(Date) }])
    const [{ loadedAt }] = modosA
    expect(modosB).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt }])
    expect(cargar).toHaveBeenCalledTimes(1)
    expect(await importe(id)).toBe('6.00')
  })

  it('`/health` no dice «prendido» hasta terminar, y la línea del log sale antes de los barridos', async () => {
    // «Antes de los barridos»: `encenderAlArrancar` es lo primero de `startApplication` (prueba unitaria «el arranque del servidor»,
    // `tests/unit/services/inventory/cargaDelEncendido.test.ts`). Aquí: con la carga hecha y sin confirmar, ni memoria ni log.
    await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const vistoEnElGancho: Array<{ prendido: boolean; lineas: number }> = []
    const lineasDelInterruptor = () =>
      logger.info.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('Lotes con importe: interruptor')).length
    const modos = await encenderAlArrancar(prisma, {
      variables: PIDE,
      antesDeConfirmar: async () => {
        vistoEnElGancho.push({ prendido: interruptorDeLotes().prendido, lineas: lineasDelInterruptor() })
      },
    })
    expect(vistoEnElGancho).toEqual([{ prendido: false, lineas: 0 }])
    expect(modos[0].modo).toBe('prendido')
    expect(interruptorDeLotes().prendido).toBe(true)
    expect(lineasDelInterruptor()).toBe(1)
  })

  it('el lote de 0.000 kg con $1 de entrada queda en $0', async () => {
    const id = await lote({ rq: '0.000', inicial: '0.000', cpu: '2500' })
    await mov(id, '0.000', '1.0000')
    await ponerBoleto()
    await encenderAlArrancar(prisma, { variables: PIDE })
    expect(await importe(id)).toBe('0.00')
  })

  it('con 1,000 lotes y 25,000 movimientos (el doble de producción), la carga tarda menos de 10 s', async () => {
    const lotes = await prisma.stockBatch.createManyAndReturn({
      data: Array.from({ length: 1000 }, (_, i) => ({
        rawMaterialId: rmId,
        venueId,
        batchNumber: `CARGA-PERF-${i}`,
        initialQuantity: N(100),
        remainingQuantity: N(76),
        unit: Unit.KILOGRAM,
        costPerUnit: N('1.23456789').add(i),
        receivedDate: new Date(),
        status: BatchStatus.ACTIVE,
      })),
      select: { id: true },
    })
    try {
      // 25 por lote: la entrada de 100 y 24 salidas de 1.
      const movimientos = lotes.flatMap(({ id }: { id: string }, i: number) => [
        { batchId: id, q: N(100), c: N(100).mul(N('1.23456789').add(i)).toDecimalPlaces(4) },
        ...Array.from({ length: 24 }, () => ({ batchId: id, q: N(-1), c: N('1.23456789').add(i).neg().toDecimalPlaces(4) })),
      ])
      for (let k = 0; k < movimientos.length; k += 5000) {
        await prisma.rawMaterialMovement.createMany({
          data: movimientos.slice(k, k + 5000).map((m: { batchId: string; q: Prisma.Decimal; c: Prisma.Decimal }) => ({
            rawMaterialId: rmId,
            venueId,
            batchId: m.batchId,
            type: m.q.isNegative() ? RawMaterialMovementType.USAGE : RawMaterialMovementType.PURCHASE,
            quantity: m.q,
            unit: Unit.KILOGRAM,
            previousStock: N(0),
            newStock: N(0),
            costImpact: m.c,
          })),
        })
      }
      expect(movimientos).toHaveLength(25_000)
      await ponerBoleto()

      const t0 = performance.now()
      const modos = await encenderAlArrancar(prisma, { variables: PIDE })
      const ms = Math.round(performance.now() - t0)
      process.stdout.write(`\n⏱  carga de 1,000 lotes y 25,000 movimientos: ${ms} ms\n`)

      expect(modos[0].motivo).toBe('cargo')
      expect(ms).toBeLessThan(10_000)
      const sinImporte = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM "StockBatch" WHERE "venueId" = ${venueId} AND "remainingValue" IS NULL`
      expect(sinImporte[0].n).toBe(0)
    } finally {
      const ids = lotes.map((l: { id: string }) => l.id)
      await prisma.rawMaterialMovement.deleteMany({ where: { batchId: { in: ids } } })
      await prisma.stockBatch.deleteMany({ where: { id: { in: ids } } })
    }
  })

  // ── T11b: un proceso que no es el servidor (R32) ─────────────────────────

  /** Todos los lotes con su importe, y la fila `lotes`: lo que un script NO debe cambiar al fijar su modo. */
  const todo = async () => ({
    lotes: await prisma.$queryRaw<Array<{ id: string; rv: string | null }>>`
      SELECT id, "remainingValue"::text AS rv FROM "StockBatch" ORDER BY id`,
    fila: await filaLotes(),
  })

  it('T11b: con la base ya cargada y la memoria apagada (un proceso nuevo), fijar el modo la deja prendida y no cambia ningún lote ni la fila', async () => {
    const id = await lote({ rq: '2', cpu: '10', rv: '13.37' }) // un importe que la carga NO le pondría (le pondría 20.00)
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
    fijarInterruptorDeLotes(null)
    const antes = await todo()

    const modos = await fijarModoDesdeLaBase(prisma)

    expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'ya-cargado', loadedAt: antes.fila.loadedAt }])
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: antes.fila.loadedAt })
    expect(await todo()).toEqual(antes)
    expect(await importe(id)).toBe('13.37')
  })

  it('T11b: 🔴 con un boleto vigente y IMPORTE_DE_LOTES=prendido en el entorno del proceso, fijar el modo tampoco carga', async () => {
    const variableAntes = process.env.IMPORTE_DE_LOTES
    process.env.IMPORTE_DE_LOTES = 'prendido'
    try {
      const id = await lote({ rq: '2', cpu: '10' }) // sin importe: la carga le pondría 20.00
      await ponerBoleto()
      const antes = await todo()
      expect(antes.fila.boletoHasta).not.toBeNull()

      const modos = await fijarModoDesdeLaBase(prisma)

      expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'sin-variable', loadedAt: null }])
      expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
      expect(await todo()).toEqual(antes) // ni lotes, ni loadedAt, ni el boleto (que sigue para el servidor)
      expect(await importe(id)).toBeNull()
    } finally {
      if (variableAntes === undefined) delete process.env.IMPORTE_DE_LOTES
      else process.env.IMPORTE_DE_LOTES = variableAntes
    }
  })

  // ── T11b r1: una base anterior a F1, SIN la tabla del interruptor (Ruling R34) ─────────────────────────
  //
  // Cómo se arma, sin romperle la base a los demás archivos: NO se renombra ni se borra la tabla de `public`. Se abre un SEGUNDO cliente
  // de Prisma a la MISMA base con `?schema=<esquema vacío>`, que pone ese esquema como único `search_path` de sus conexiones:
  // `"ValuationSwitch"` no existe ahí (42P01 real de Postgres) y las funciones del candado y del reloj siguen en `pg_catalog`. Si la
  // prueba muere a la mitad, sólo queda un esquema vacío de nombre fijo, que la siguiente corrida borra al empezar; la tabla de `public`
  // nunca se tocó.
  it('T11b r1 (R34): sin la tabla, fijarModoDesdeLaBase no lanza y deja la memoria apagada; encenderAlArrancar SÍ lanza', async () => {
    const ESQUEMA = 't11b_base_anterior_a_f1'
    const url = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
    url.searchParams.set('schema', ESQUEMA)
    url.searchParams.set('connection_limit', '2')
    const filaAntes = await filaLotes()
    await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${ESQUEMA}" CASCADE`)
    await prisma.$executeRawUnsafe(`CREATE SCHEMA "${ESQUEMA}"`)
    const viejo = new PrismaClient({ datasources: { db: { url: url.toString() } } })
    try {
      // La misma base que la del resto del archivo, y de verdad sin la tabla a la vista.
      const [{ base, ruta }] = await viejo.$queryRaw<Array<{ base: string; ruta: string }>>`
        SELECT current_database() AS base, current_setting('search_path') AS ruta`
      const [{ base: laDeSiempre }] = await prisma.$queryRaw<Array<{ base: string }>>`SELECT current_database() AS base`
      expect(base).toBe(laDeSiempre)
      expect(ruta).toContain(ESQUEMA)
      const [{ existe }] = await viejo.$queryRaw<Array<{ existe: string | null }>>`SELECT to_regclass('"ValuationSwitch"')::text AS existe`
      expect(existe).toBeNull()

      fijarInterruptorDeLotes(new Date()) // lo que hubiera en memoria: debe quedar apagado
      logger.info.mockClear()
      logger.error.mockClear()
      const modos = await fijarModoDesdeLaBase(viejo)
      expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'base-anterior-a-f1', loadedAt: null }])
      expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
      expect(logger.info).toHaveBeenCalledTimes(1)
      expect(logger.info.mock.calls[0][0]).toMatch(/es anterior a F1; se trabaja como hoy/)
      expect(logger.error).not.toHaveBeenCalled()

      // El arranque del servidor no cambia: sin la tabla, no arranca (con el error tal como llega de Prisma).
      fijarInterruptorDeLotes(null)
      const error = await encenderAlArrancar(viejo, { variables: PIDE }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError)
      expect(error).toMatchObject({ code: 'P2010', meta: { code: '42P01' } })
      expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    } finally {
      await viejo.$disconnect()
      await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${ESQUEMA}" CASCADE`)
    }
    // La tabla de verdad y su fila `lotes` siguen como estaban.
    expect(await filaLotes()).toEqual(filaAntes)
  })
})
