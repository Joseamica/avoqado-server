/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1, T9b (E24) — las semillas y los demos que crean lotes, contra PostgreSQL real.
 *
 * Cada semilla decide por la MARCA de la base (`ValuationSwitch.loadedAt` de la fila `lotes`), leída dentro de su propia transacción
 * con el candado compartido de la carga; nunca por el interruptor en memoria del servidor:
 *  - sin marca, escribe EXACTAMENTE lo de hoy: lotes sin importe y movimientos con el costo sin redondear;
 *  - con marca, cada lote guarda su importe en centavos y el movimiento que es TODA su entrada lleva ese mismo importe (I1).
 *
 * Qué corre entero y qué no:
 *  - `seedDemoVenue` (el alta de prueba) y `sembrarNegociosDemo` (los negocios demo por giro): corren enteros.
 *  - `prisma/seed.ts` y el script de la semilla de demo NO corren enteros: el primero vacía y vuelve a sembrar toda la base al
 *    importarse, y el segundo ya se detiene antes de llegar a los lotes (`saveVenueFeatures` está retirada, 410). Se prueba la pieza que
 *    crea sus lotes: la misma función y los mismos datos que usa cada uno (`sembrarLote`, con la forma exacta de sus lotes y
 *    movimientos), y una prueba de arquitectura vigila que sigan usándola.
 *  - Candado: una semilla de verdad ESPERA mientras otra transacción tiene el candado exclusivo (la carga) y, al soltarse, lee la
 *    marca que esa carga escribió; dos semillas compartidas no se estorban.
 */
import { BatchStatus, Prisma, RawMaterialMovementType, Unit, VenueStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { deleteVenueDataTx } from '@/services/cleanup/liveDemoCleanup.service'
import { seedDemoVenue } from '@/services/onboarding/demoSeed.service'
import { sembrarNegociosDemo } from '@/services/demo/negociosDemo.service'
import { centavos, importeInicial } from '@/services/inventory/importeDelLote'
import { sembrarLote, type LoteDeSemilla, type MovimientoDeSemilla } from '@/services/inventory/loteDeSemilla'
import { LLAVE_DE_LA_CARGA, leerMarcaConCandadoCompartido, tomarCandadoExclusivoDeLaCarga } from '@/services/inventory/candadoDeLaCarga'

jest.setTimeout(180_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const esperar = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

/** Una promesa que se resuelve desde afuera (para sostener una transacción abierta). */
function compuerta() {
  let abrir!: () => void
  const promesa = new Promise<void>(r => (abrir = r))
  return { promesa, abrir }
}

describe('lotes con importe · semillas y demos (T9b, E24)', () => {
  let orgId: string
  const venues: string[] = []
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  /** La marca de la carga, escrita como la escribirá T11: con el reloj de la base, y nula para apagarla. */
  const marcar = (puesta: boolean) =>
    puesta
      ? prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
      : prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = NULL WHERE id = 'lotes'`

  beforeAll(async () => {
    process.env.NEGOCIOS_DEMO_PASSWORD = 'demo-prueba-1234'
    // Esta base es desechable y de esta tarea: la prueba parte de «sin carga» y la deja así.
    await marcar(false)
    orgId = (
      await prisma.organization.create({ data: { name: `Org semillas ${tag()}`, email: `semillas-${tag()}@t.mx`, phone: '5555555555' } })
    ).id
  })

  afterEach(() => marcar(false))

  afterAll(async () => {
    await marcar(false)
    // Un venue LIVE_DEMO se borra con la misma limpieza que usan los demos; sin ids no se borra nada.
    for (const venueId of venues) {
      await withDeadlockRetry(tx => deleteVenueDataTx(tx, venueId), { etiqueta: 'semillas.limpieza', timeout: 60_000, maxWait: 10_000 })
    }
    // La organización de la prueba: el alta de prueba deja filas de bitácora con su id. (La organización demo de `sembrarNegociosDemo` se
    // queda, como en el reinicio de cada noche: el siguiente `sembrar` la reutiliza.)
    if (orgId) {
      await prisma.activityLog.deleteMany({ where: { organizationId: orgId } })
      await prisma.organization.deleteMany({ where: { id: orgId } })
    }
  })

  // ── fixtures y lecturas ──────────────────────────────────────────────────

  async function venueDeDemo() {
    const venue = await prisma.venue.create({
      data: { organizationId: orgId, name: `V semillas ${tag()}`, slug: `vsemillas-${tag()}`, status: VenueStatus.LIVE_DEMO },
    })
    venues.push(venue.id)
    return venue.id
  }

  /** Los lotes de un venue, con su importe (pedido explícito: el `omit` global lo esconde), y sus movimientos. */
  async function lotesDe(venueId: string) {
    const lotes = await prisma.stockBatch.findMany({
      where: { venueId },
      select: {
        id: true,
        batchNumber: true,
        initialQuantity: true,
        remainingQuantity: true,
        remainingValue: true,
        costPerUnit: true,
        status: true,
      },
      orderBy: { batchNumber: 'asc' },
      take: 200,
    })
    const movimientos = await prisma.rawMaterialMovement.findMany({
      where: { venueId },
      select: { batchId: true, quantity: true, costImpact: true, type: true },
      take: 500,
    })
    return { lotes, movimientos }
  }

  /** I1 de un lote que nace: lo que guarda − lo que entró por sus movimientos ligados. Cuadra en `0.00`. */
  const desbalance = (
    lote: { id: string; remainingValue: Prisma.Decimal | null },
    movimientos: Array<{ batchId: string | null; costImpact: Prisma.Decimal | null }>,
  ) =>
    N(lote.remainingValue ?? 0)
      .sub(movimientos.filter(m => m.batchId === lote.id).reduce((s, m) => s.add(m.costImpact ?? 0), N(0)))
      .toFixed(2)

  /** Lo que el código de siempre escribe en el movimiento de la entrada: el producto en flotante, a los 4 decimales de la columna. */
  const costoDeHoy = (lote: { costPerUnit: Prisma.Decimal; initialQuantity: Prisma.Decimal }) =>
    N(lote.costPerUnit.toNumber() * lote.initialQuantity.toNumber()).toDecimalPlaces(4)

  /** Sin carga: lo de hoy. Con carga: importe en centavos, el que pondría la carga, e I1 al centavo. */
  function verificarEnterosDeLaSemilla(
    lotes: Awaited<ReturnType<typeof lotesDe>>['lotes'],
    movimientos: Awaited<ReturnType<typeof lotesDe>>['movimientos'],
    prendido: boolean,
  ) {
    expect(lotes.length).toBeGreaterThan(0)
    for (const lote of lotes) {
      const suyos = movimientos.filter(m => m.batchId === lote.id)
      expect(suyos).toHaveLength(1)
      if (!prendido) {
        expect(lote.remainingValue).toBeNull()
        expect(txt(suyos[0].costImpact)).toBe(costoDeHoy(lote).toFixed())
      } else {
        expect(lote.remainingValue).not.toBeNull()
        // lo que pondría la carga (T11) con el movimiento de la entrada, que ya trae el importe
        expect(txt(lote.remainingValue)).toBe(
          centavos(importeInicial(lote, [{ quantity: suyos[0].quantity, costImpact: suyos[0].costImpact }])).toFixed(),
        )
        expect(txt(lote.remainingValue)).toBe(centavos(costoDeHoy(lote)).toFixed())
        expect(txt(suyos[0].costImpact)).toBe(txt(lote.remainingValue))
        expect(desbalance(lote, movimientos)).toBe('0.00')
      }
    }
  }

  // ── el alta de prueba (demoSeed) ─────────────────────────────────────────

  describe('seedDemoVenue (el alta de prueba)', () => {
    it('sin carga: los lotes nacen sin importe y los movimientos llevan el costo de hoy', async () => {
      const venueId = await venueDeDemo()

      await seedDemoVenue(venueId)

      const { lotes, movimientos } = await lotesDe(venueId)
      verificarEnterosDeLaSemilla(lotes, movimientos, false)
    })

    it('con carga: cada lote guarda su importe en centavos y cuadra con su movimiento (I1)', async () => {
      await marcar(true)
      const venueId = await venueDeDemo()

      await seedDemoVenue(venueId)

      const { lotes, movimientos } = await lotesDe(venueId)
      verificarEnterosDeLaSemilla(lotes, movimientos, true)
    })
  })

  // ── los negocios demo por giro (negociosDemo) ────────────────────────────

  describe('sembrarNegociosDemo (los consumibles con lote y caducidad)', () => {
    const sembrar = async () => {
      const { ok, fallas } = await sembrarNegociosDemo({ soloClave: 'dermedica' })
      expect(fallas).toEqual([])
      venues.push(ok[0].venueId)
      return ok[0].venueId
    }

    it('sin carga: lotes sin importe y movimientos con el costo de hoy', async () => {
      const venueId = await sembrar()

      const { lotes, movimientos } = await lotesDe(venueId)
      expect(lotes).toHaveLength(2)
      verificarEnterosDeLaSemilla(lotes, movimientos, false)
    })

    it('con carga: importe en centavos en cada lote y su movimiento lo lleva (I1)', async () => {
      await marcar(true)

      const venueId = await sembrar()

      const { lotes, movimientos } = await lotesDe(venueId)
      expect(lotes).toHaveLength(2)
      verificarEnterosDeLaSemilla(lotes, movimientos, true)
      // 6 viales a $3,200 y 10 jeringas a $1,800
      expect(lotes.map(l => txt(l.remainingValue)).sort()).toEqual(['18000', '19200'])
    })
  })

  // ── las piezas de las semillas que no corren enteras ─────────────────────

  type DatosDeSemilla = {
    lote: Omit<LoteDeSemilla, 'venueId' | 'rawMaterialId'>
    movimiento: Omit<MovimientoDeSemilla, 'venueId' | 'rawMaterialId'>
  }

  /** La misma transacción que abre cada semilla: candado compartido, marca, y el lote con su movimiento. */
  const sembrarComoLasSemillas = (venueId: string, rawMaterialId: string, datos: DatosDeSemilla) =>
    prisma.$transaction(async tx => {
      const prendido = (await leerMarcaConCandadoCompartido(tx)) !== null
      return sembrarLote(tx, prendido, {
        lote: { ...datos.lote, venueId, rawMaterialId },
        movimiento: { ...datos.movimiento, venueId, rawMaterialId },
      })
    })

  async function insumoDeDemo(venueId: string, costo: string, saldo: string) {
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `SEM-${tag()}`,
          currentStock: N(saldo),
          unit: Unit.KILOGRAM,
          unitType: 'WEIGHT',
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(costo),
          avgCostPerUnit: N(costo),
        },
      })
    ).id
  }

  describe('prisma/seed.ts (la pieza que crea su lote: entrada de compra, sin estado ni ancla de caducidad fija)', () => {
    const forma = (stock: number, costo: number): DatosDeSemilla => ({
      lote: {
        batchNumber: `BATCH-${tag()}`,
        initialQuantity: stock,
        remainingQuantity: stock,
        unit: Unit.KILOGRAM,
        costPerUnit: costo,
        receivedDate: new Date(),
        expirationDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
      },
      movimiento: {
        ligado: true,
        type: RawMaterialMovementType.PURCHASE,
        quantity: stock,
        unit: Unit.KILOGRAM,
        previousStock: 0,
        newStock: stock,
        costImpact: costo * stock,
        reason: 'Stock inicial - Seed data',
        reference: `SEED-${Date.now()}`,
      },
    })

    it.each([
      { prendido: false, esperado: { rv: null, costo: '1.005' } },
      { prendido: true, esperado: { rv: '1.01', costo: '1.01' } },
    ])('con la carga = $prendido: 3 kg a $0.335', async ({ prendido, esperado }) => {
      const venueId = await venueDeDemo()
      const rm = await insumoDeDemo(venueId, '0.335', '3')
      await marcar(prendido)

      await sembrarComoLasSemillas(venueId, rm, forma(3, 0.335))

      const { lotes, movimientos } = await lotesDe(venueId)
      expect(lotes).toHaveLength(1)
      expect(txt(lotes[0].remainingValue)).toBe(esperado.rv)
      expect(txt(movimientos[0].costImpact)).toBe(esperado.costo)
      expect(movimientos[0].batchId).toBe(lotes[0].id)
      if (prendido) expect(desbalance(lotes[0], movimientos)).toBe('0.00')
    })
  })

  describe('el script de la semilla de demo (la pieza que crea sus dos formas de lote)', () => {
    // Las cifras de la materia prima «tortilla» de ese script: existencia 9.2 kg a $22. La orden recibida es de TODA la existencia y su
    // lote lleva el 80 %; el lote de apertura lleva el 20 % y su movimiento NO lo liga.
    const STOCK = 9.2
    const COSTO = 22

    it('lote de una orden recibida (consumido a medias, movimiento de TODA la entrada): sin carga como hoy, con carga el importe de lo que queda', async () => {
      const venueId = await venueDeDemo()
      const rm = await insumoDeDemo(venueId, String(COSTO), '9.2')
      const restante = +(STOCK * 0.8).toFixed(3)
      const forma: DatosDeSemilla = {
        lote: {
          batchNumber: `CEDIS-${tag()}`,
          initialQuantity: STOCK,
          remainingQuantity: restante,
          unit: Unit.KILOGRAM,
          costPerUnit: COSTO,
          receivedDate: new Date(),
          status: BatchStatus.ACTIVE,
        },
        movimiento: {
          ligado: true,
          type: RawMaterialMovementType.PURCHASE,
          quantity: STOCK,
          unit: Unit.KILOGRAM,
          previousStock: 0,
          newStock: STOCK,
          costImpact: +(COSTO * STOCK).toFixed(2),
          reason: 'Recepción',
          reference: 'PO',
        },
      }

      // sin carga
      await sembrarComoLasSemillas(venueId, rm, forma)
      let { lotes, movimientos } = await lotesDe(venueId)
      expect(txt(lotes[0].remainingValue)).toBeNull()
      expect(txt(movimientos[0].costImpact)).toBe('202.4')
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
      await prisma.stockBatch.deleteMany({ where: { venueId } })

      // con carga: 7.36 kg × $22 = $161.92; el movimiento queda con los $202.40 de TODA la entrada: I1 NO cuadra y es de la demo
      await marcar(true)
      await sembrarComoLasSemillas(venueId, rm, forma)
      ;({ lotes, movimientos } = await lotesDe(venueId))
      expect(txt(lotes[0].remainingValue)).toBe('161.92')
      expect(txt(movimientos[0].costImpact)).toBe('202.4')
      expect(desbalance(lotes[0], movimientos)).toBe('-40.48')
    })

    it('lote de apertura (su movimiento no lo liga): sin carga como hoy, con carga centavos(restante × costo) y el movimiento igual', async () => {
      const venueId = await venueDeDemo()
      const rm = await insumoDeDemo(venueId, String(COSTO), '9.2')
      const restante = +(STOCK * 0.2).toFixed(3)
      const inicial = +(restante * 3).toFixed(3)
      const forma: DatosDeSemilla = {
        lote: {
          batchNumber: `APERTURA-${tag()}`,
          initialQuantity: inicial,
          remainingQuantity: restante,
          unit: Unit.KILOGRAM,
          costPerUnit: COSTO,
          receivedDate: new Date(),
          status: BatchStatus.ACTIVE,
        },
        movimiento: {
          ligado: false,
          type: RawMaterialMovementType.ADJUSTMENT,
          quantity: inicial,
          unit: Unit.KILOGRAM,
          previousStock: 0,
          newStock: inicial,
          costImpact: +(COSTO * restante * 3).toFixed(2),
          reason: 'Inventario inicial',
          reference: 'APERTURA',
        },
      }

      await sembrarComoLasSemillas(venueId, rm, forma)
      let { lotes, movimientos } = await lotesDe(venueId)
      expect(txt(lotes[0].remainingValue)).toBeNull()
      expect(movimientos[0].batchId).toBeNull()
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
      await prisma.stockBatch.deleteMany({ where: { venueId } })

      await marcar(true)
      await sembrarComoLasSemillas(venueId, rm, forma)
      ;({ lotes, movimientos } = await lotesDe(venueId))
      // 1.84 kg × $22 = $40.48; su movimiento ($121.44) sigue sin ligar: I1 no tiene entrada contra qué cuadrar y es de la demo
      expect(txt(lotes[0].remainingValue)).toBe('40.48')
      expect(movimientos[0].batchId).toBeNull()
      expect(txt(movimientos[0].costImpact)).toBe('121.44')
      expect(desbalance(lotes[0], movimientos)).toBe('40.48')
    })
  })

  // ── el candado de la carga, con dos transacciones reales ─────────────────

  describe('candado de la carga', () => {
    /** Cuántas transacciones esperan el candado de la carga (compartido o exclusivo) ahora mismo. */
    const esperando = async () =>
      (
        await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${LLAVE_DE_LA_CARGA}::text, 0)`
      )[0].n

    async function hasta(condicion: () => Promise<boolean>, ms = 30_000) {
      const limite = Date.now() + ms
      while (Date.now() < limite) {
        if (await condicion()) return true
        await esperar(100)
      }
      return false
    }

    it('una semilla de verdad ESPERA mientras la carga tiene el candado exclusivo, y al soltarse lee la marca que escribió', async () => {
      const venueId = await venueDeDemo()
      const suelta = compuerta()
      const cargaTomada = compuerta()
      // La carga (T11): candado exclusivo, marca escrita al final, y confirma al soltarse.
      const carga = prisma.$transaction(
        async tx => {
          await tomarCandadoExclusivoDeLaCarga(tx)
          cargaTomada.abrir()
          await suelta.promesa
          await tx.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
        },
        { timeout: 120_000 },
      )
      await cargaTomada.promesa

      let termino = false
      const semilla = seedDemoVenue(venueId).then(() => {
        termino = true
      })

      try {
        // La semilla llega a su primer lote y se queda esperando el candado: ningún lote escrito y la semilla sin terminar.
        expect(await hasta(async () => (await esperando()) > 0)).toBe(true)
        await esperar(500)
        expect(termino).toBe(false)
        expect(await prisma.stockBatch.count({ where: { venueId } })).toBe(0)
      } finally {
        // Si algo de arriba falla, la carga se suelta igual: una transacción abierta trabaría las demás pruebas.
        suelta.abrir()
      }
      await carga
      await semilla

      // Esperó, y vio la marca puesta: sus lotes nacieron con importe, no como si la carga no hubiera pasado.
      const { lotes, movimientos } = await lotesDe(venueId)
      verificarEnterosDeLaSemilla(lotes, movimientos, true)
    })

    it('dos semillas compartidas no se estorban: las dos están dentro con el candado a la vez', async () => {
      const dentro = [compuerta(), compuerta()]
      const toma = (propio: number, otro: number) =>
        prisma.$transaction(async tx => {
          await leerMarcaConCandadoCompartido(tx)
          dentro[propio].abrir()
          // Si el candado compartido bloqueara a la otra, la otra nunca entraría y esto vencería.
          const entro = await Promise.race([dentro[otro].promesa.then(() => true), esperar(10_000).then(() => false)])
          return entro
        })

      const [a, b] = await Promise.all([toma(0, 1), toma(1, 0)])

      expect(a).toBe(true)
      expect(b).toBe(true)
    })

    it('la carga exclusiva espera a una semilla en curso (no se cuela entre su lectura y sus escrituras)', async () => {
      const semillaDentro = compuerta()
      const suelta = compuerta()
      const semilla = prisma.$transaction(
        async tx => {
          await leerMarcaConCandadoCompartido(tx)
          semillaDentro.abrir()
          await suelta.promesa
        },
        { timeout: 60_000 },
      )
      await semillaDentro.promesa

      let cargo = false
      const carga = prisma
        .$transaction(async tx => {
          await tomarCandadoExclusivoDeLaCarga(tx)
          cargo = true
        })
        .then(() => undefined)

      try {
        expect(await hasta(async () => (await esperando()) > 0)).toBe(true)
        await esperar(300)
        expect(cargo).toBe(false)
      } finally {
        suelta.abrir()
      }
      await semilla
      await carga
      expect(cargo).toBe(true)
    })
  })
})
