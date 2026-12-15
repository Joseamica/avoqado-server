/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1b, E1 — con la carga hecha (`ValuationSwitch.lotes.loadedAt`), la BASE rechaza mover la
 * cantidad de un lote sin nombrar su importe, venga de quien venga: así ningún proceso que siga con la cuenta vieja puede descuadrar un
 * lote en silencio. Contra PostgreSQL real, con los disparadores de `20261215200000_lotes_la_base_exige_el_importe`.
 *
 * Los cruces son deterministas: una transacción se detiene con una compuerta y la otra se OBSERVA esperando en `pg_stat_activity` de
 * ESTA base. Toca la fila global del interruptor: se deja sin fechas después de cada prueba, también si falla.
 */
import { BatchStatus, Prisma, Unit } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { cargarSiYaEsHora } from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, interruptorDeLotes } from '@/services/inventory/importeDelLote'
import { isSerializationFailure } from '@/utils/serializableRetry'
import { aTiempo } from '@tests/__helpers__/candadosDePostgres'
import { alguienEspera, compuerta, hasta } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(120_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const { ReadCommitted, RepeatableRead, Serializable } = Prisma.TransactionIsolationLevel

describe('lotes con importe · la base exige el importe (F1b, E1)', () => {
  let orgId: string
  let venueId: string
  let rmId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  const datos = (rq: Prisma.Decimal.Value, cpu: Prisma.Decimal.Value, rv: Prisma.Decimal.Value | null) => ({
    rawMaterialId: rmId,
    venueId,
    batchNumber: `BASE-${tag()}`,
    initialQuantity: N(rq),
    remainingQuantity: N(rq),
    unit: Unit.KILOGRAM,
    costPerUnit: N(cpu),
    ...(rv === null ? {} : { remainingValue: N(rv) }),
    receivedDate: new Date(),
    status: BatchStatus.ACTIVE,
  })
  const lote = async (rq: Prisma.Decimal.Value, cpu: Prisma.Decimal.Value, rv: Prisma.Decimal.Value | null = null) =>
    (await prisma.stockBatch.create({ data: datos(rq, cpu, rv), select: { id: true } })).id
  const leer = async (id: string) =>
    (
      await prisma.$queryRaw<Array<{ rq: string; rv: string | null }>>`
        SELECT "remainingQuantity"::text AS rq, "remainingValue"::text AS rv FROM "StockBatch" WHERE id = ${id}`
    )[0]

  const prender = () => prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
  const ponerBoleto = () =>
    prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '5 minutes' WHERE id = 'lotes'`
  const apagar = async () => {
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = NULL, "boletoHasta" = NULL WHERE id = 'lotes'`
    fijarInterruptorDeLotes(null)
  }
  /** Lo rechaza como conflicto de serialización: lo reconocen los reintentos que ya existen. */
  const rechaza = async (escritura: Promise<unknown>) => {
    const error = await escritura.then(
      () => null,
      (e: unknown) => e,
    )
    expect(error).not.toBeNull()
    expect(isSerializationFailure(error)).toBe(true)
  }

  beforeAll(async () => {
    await apagar()
    const org = await prisma.organization.create({ data: { name: `Org base ${tag()}`, email: `base-${tag()}@t.mx`, phone: '5555555555' } })
    orgId = org.id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V base ${tag()}`, slug: `vbase-${tag()}` } })).id
    rmId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-BASE-${tag()}`,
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
  afterEach(apagar)
  afterAll(async () => {
    await apagar()
    if (!venueId || !orgId) return
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('sin cargar, todo entra como hoy: lotes sin importe y cantidades solas', async () => {
    const id = await lote(10, 2)
    await prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: N(9) } })
    await prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: { increment: 1 } } })
    await prisma.$executeRaw`UPDATE "StockBatch" SET "remainingQuantity" = 4 WHERE id = ${id}`
    expect(await leer(id)).toEqual({ rq: '4.000', rv: null })
  })

  it('🔴 cargado, una cantidad sin su importe no entra por ningún camino y el lote queda igual', async () => {
    const id = await lote(10, 2, 20)
    await prender()
    await rechaza(prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: N(9) } }))
    await rechaza(prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: { increment: 1 } } }))
    await rechaza(prisma.stockBatch.updateMany({ where: { venueId }, data: { remainingQuantity: N(9) } }))
    await rechaza(
      prisma.rawMaterial.update({ where: { id: rmId }, data: { batches: { update: { where: { id }, data: { remainingQuantity: 1 } } } } }),
    )
    await rechaza(prisma.$executeRaw`UPDATE "StockBatch" SET "remainingQuantity" = 4 WHERE id = ${id}`)
    // Con el importe nombrado pero en nulo, tampoco.
    await rechaza(prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: N(9), remainingValue: null } }))
    expect(await leer(id)).toEqual({ rq: '10.000', rv: '20.00' })
  })

  it('🔴 cargado, un lote nuevo sin importe no nace', async () => {
    await prender()
    const cuantos = () => prisma.stockBatch.count({ where: { venueId } })
    const antes = await cuantos()
    await rechaza(prisma.stockBatch.create({ data: datos(1, 2, null) }))
    await rechaza(prisma.stockBatch.createMany({ data: [datos(1, 2, 2), datos(1, 2, null)] }))
    expect(await cuantos()).toBe(antes)
    await lote(1, 2, 2)
    expect(await cuantos()).toBe(antes + 1)
  })

  it('cargado, la cantidad con su importe entra, aunque el importe quede IGUAL (una salida que vale $0.00)', async () => {
    const id = await lote(10, '0.0001', '0.00')
    await prender()
    await prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: N(9), remainingValue: N('0.00') } })
    await prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: { increment: 1 }, remainingValue: N('0.00') } })
    expect(await leer(id)).toEqual({ rq: '10.000', rv: '0.00' })
  })

  it('🔴 cargado, haber traído el importe una vez no autoriza la siguiente escritura de la misma transacción', async () => {
    const [a, b] = [await lote(10, 2, 20), await lote(10, 2, 20)]
    await prender()
    const con = (id: string) => ({ where: { id }, data: { remainingQuantity: N(9), remainingValue: N(18) } })
    await rechaza(
      prisma.$transaction(async tx => {
        await tx.stockBatch.update(con(a))
        await tx.stockBatch.update({ where: { id: a }, data: { remainingQuantity: N(8) } })
      }),
    )
    await rechaza(
      prisma.$transaction(async tx => {
        await tx.stockBatch.update(con(a))
        await tx.stockBatch.update({ where: { id: b }, data: { remainingQuantity: N(8) } })
      }),
    )
    expect([await leer(a), await leer(b)]).toEqual([
      { rq: '10.000', rv: '20.00' },
      { rq: '10.000', rv: '20.00' },
    ])
  })

  it('🔴 cargado, haber cambiado SÓLO el importe tampoco autoriza la siguiente escritura de la misma transacción', async () => {
    const id = await lote(10, 2, 20)
    await prender()
    await rechaza(
      prisma.$transaction(async tx => {
        await tx.stockBatch.update({ where: { id }, data: { remainingValue: N(21) } })
        await tx.stockBatch.update({ where: { id }, data: { remainingQuantity: N(8) } })
      }),
    )
    expect(await leer(id)).toEqual({ rq: '10.000', rv: '20.00' })
  })

  it('cargado, lo que no mueve la cantidad entra como hoy (estado, costo que se muestra, sólo el importe, borrar)', async () => {
    const id = await lote(10, 2, 20)
    await prender()
    await prisma.stockBatch.update({ where: { id }, data: { status: BatchStatus.QUARANTINED } })
    await prisma.stockBatch.update({ where: { id }, data: { costPerUnit: N(3) } })
    await prisma.stockBatch.update({ where: { id }, data: { remainingValue: N(21) } })
    expect(await leer(id)).toEqual({ rq: '10.000', rv: '21.00' })
    await prisma.stockBatch.delete({ where: { id } })
  })

  // ── los cruces con la carga ──────────────────────────────────────────────

  it.each([ReadCommitted, Serializable])(
    '%s: quien ya movió un lote con la cuenta vieja y no ha confirmado detiene la carga, que lo suma',
    async isolationLevel => {
      const id = await lote(10, 2)
      await ponerBoleto()
      const escribio = compuerta()
      const soltar = compuerta()
      const venta = prisma.$transaction(
        async tx => {
          await tx.stockBatch.update({ where: { id }, data: { remainingQuantity: N(7) } })
          escribio.abrir()
          await soltar.promesa
        },
        { isolationLevel, timeout: 60_000 },
      )
      let carga: Promise<boolean> = Promise.resolve(false)
      try {
        await aTiempo(escribio.promesa, 20_000, 'la venta no escribió')
        carga = cargarSiYaEsHora(prisma)
        expect(await hasta(alguienEspera)).toBe(true)
        expect(interruptorDeLotes().prendido).toBe(false)
      } finally {
        soltar.abrir()
      }
      await venta
      expect(await carga).toBe(true)
      expect(await leer(id)).toEqual({ rq: '7.000', rv: '14.00' })
    },
  )

  it.each([ReadCommitted, RepeatableRead, Serializable])(
    '%s: quien empezó antes y mueve el lote MIENTRAS carga espera y se rechaza; repetida con el modo nuevo, entra',
    async isolationLevel => {
      const id = await lote(10, 2)
      await ponerBoleto()
      const empezo = compuerta()
      const cargando = compuerta()
      const soltarCarga = compuerta()
      const venta = prisma.$transaction(
        async tx => {
          await tx.stockBatch.findUnique({ where: { id }, select: { remainingQuantity: true } }) // su foto, de antes de la carga
          empezo.abrir()
          await cargando.promesa
          await tx.stockBatch.update({ where: { id }, data: { remainingQuantity: N(7) } })
        },
        { isolationLevel, timeout: 60_000 },
      )
      const resultado = venta.then(
        () => null,
        (e: unknown) => e,
      )
      await aTiempo(empezo.promesa, 20_000, 'la venta no empezó')
      const carga = cargarSiYaEsHora(prisma, {
        antesDeConfirmar: async () => {
          cargando.abrir()
          await soltarCarga.promesa
        },
      })
      try {
        await aTiempo(cargando.promesa, 20_000, 'la carga no llegó a confirmar')
        expect(await hasta(alguienEspera)).toBe(true)
      } finally {
        soltarCarga.abrir()
      }
      expect(await carga).toBe(true)
      expect(isSerializationFailure(await resultado)).toBe(true)
      expect(await leer(id)).toEqual({ rq: '10.000', rv: '20.00' })
      await prisma.stockBatch.update({ where: { id }, data: { remainingQuantity: N(7), remainingValue: N(14) } })
      expect(await leer(id)).toEqual({ rq: '7.000', rv: '14.00' })
    },
  )

  it('quien ya tiene el lote tomado y lo mueve mientras la carga lo espera: Postgres corta a uno y nada queda descuadrado', async () => {
    const id = await lote(10, 2)
    await ponerBoleto()
    const tomado = compuerta()
    const mover = compuerta()
    const venta = prisma
      .$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${id} FOR UPDATE`
          tomado.abrir()
          await mover.promesa
          await tx.stockBatch.update({ where: { id }, data: { remainingQuantity: N(7) } })
        },
        { timeout: 60_000 },
      )
      .then(
        () => true,
        () => false,
      )
    await aTiempo(tomado.promesa, 20_000, 'la venta no tomó el lote')
    const carga = cargarSiYaEsHora(prisma).catch(() => false)
    expect(await hasta(alguienEspera)).toBe(true)
    mover.abrir()
    const [vendio, cargo] = [await venta, await carga]
    expect(vendio && cargo).toBe(false) // uno de los dos cayó…
    if (!cargo) expect(await cargarSiYaEsHora(prisma)).toBe(true) // …y al minuto siguiente la carga entra
    const { rq, rv } = await leer(id)
    expect(N(rv!).toFixed(2)).toBe(N(rq).mul(2).toFixed(2))
  })
})
