/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1 y F1b — la carga del encendido (`cargarSiYaEsHora`, la que llama la tarea de cada minuto) y
 * la lectura del modo al arrancar (`fijarModoAlArrancar`), contra PostgreSQL real. La víspera es un UPDATE a mano: aquí,
 * `ponerBoleto`.
 *
 * Los cruces son deterministas: una transacción se detiene con una compuerta dentro de su cuerpo (o con el gancho de pruebas
 * `antesDeConfirmar`) y la otra se OBSERVA esperando en `pg_stat_activity` de ESTA base; nunca `Promise.all` a ciegas ni un `sleep` como sincronía.
 * Los cruces de la carga con quien mueve lotes van en `lotesConImporte.cruces.integration.test.ts`.
 *
 * La carga toca TODOS los lotes de la base: cada prueba fotografía su importe antes y lo regresa después, y deja la fila `lotes` sin
 * fechas, sin fila `deuda` y el interruptor en memoria apagado, también si falla.
 */
import { connect, createServer, type AddressInfo, type Socket } from 'node:net'
import { BatchStatus, Prisma, PrismaClient, RawMaterialMovementType, Unit } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import {
  cargarSiYaEsHora,
  fijarModoAlArrancar,
  INTERRUPTORES_DEL_BINARIO,
  type InterruptorConocido,
} from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, importeInicial, interruptorDeLotes, tomarDelLote } from '@/services/inventory/importeDelLote'
import { modoDeLotesEnTx } from '@/services/inventory/modoDeLotes'
import { aTiempo, enEspera } from '@tests/__helpers__/candadosDePostgres'
import {
  baseQueCuenta,
  cargarComoLaTarea,
  compuerta,
  detenerSinTope,
  filaDeLotes,
  hasta,
  ponerBoletoDeLotes,
  ponerModoDeLotes,
} from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(120_000)

const logger = jest.requireMock('@/config/logger').default as Record<'info' | 'error' | 'warn', jest.Mock>

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const LOTES = INTERRUPTORES_DEL_BINARIO[0]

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

  const boletoEn = (intervalo: string) => ponerBoletoDeLotes(intervalo)
  const ponerBoleto = async () => expect(await boletoEn('5 minutes')).toBe(1)
  const filaLotes = filaDeLotes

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
    await prisma.$executeRaw`DELETE FROM "ValuationSwitch" WHERE id IN ('deuda', 'deuda:hora')`
    await ponerModoDeLotes(null)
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
    await caso('importe grande (caducado: en venta, los límites no dejarían cargar)', '999999999998990.00', {
      rq: '999999999.999',
      cpu: '999999.99999999',
      status: BatchStatus.EXPIRED,
    })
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
    expect(await cargarComoLaTarea(prisma)).toBe(true)

    const fila = await filaLotes()
    expect(fila.loadedAt).toEqual(expect.any(Date))
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: fila.loadedAt })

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

    expect(logger.info).toHaveBeenCalledWith('Lotes con importe: interruptor «lotes» prendido', {
      interruptor: 'lotes',
      loadedAt: fila.loadedAt,
    })
  })

  it('🔴 si a media carga deja de ser hora porque el reloj o el boleto se movieron, tampoco confirma antes de tiempo', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const alCargar = enEspera(
      cargarComoLaTarea(prisma, {
        // Faltan más de 10 minutos para el boleto: todavía no abre la ventana.
        antesDeConfirmar: async tx =>
          void (await tx.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = "boletoHasta" + interval '1 hour' WHERE id = 'lotes:hora'`),
      }),
    )
    await expect(alCargar).rejects.toThrow(/dejó de ser hora mientras cargaba/)
    expect(await importe(id)).toBeNull()
    expect((await filaLotes()).loadedAt).toBeNull()
  })

  it('un boleto que vence a media carga no confirma y se deshace', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await boletoEn('1 second')
    const { cargar, interruptores } = conEspia()

    await expect(
      cargarSiYaEsHora(baseQueCuenta({ conTope: false }).base, {
        interruptores,
        // Ya cargó: espera, DENTRO de la transacción, a que el reloj de la base pase el boleto.
        antesDeConfirmar: async tx => {
          await detenerSinTope(tx)
          const vencio = async () =>
            (
              await tx.$queryRaw<Array<{ vencio: boolean }>>`
                SELECT clock_timestamp() > "boletoHasta" AS vencio FROM "ValuationSwitch" WHERE id = 'lotes:hora'`
            )[0].vencio
          expect(await hasta(vencio, 15_000)).toBe(true)
        },
      }),
    ).rejects.toThrow(/dejó de ser hora mientras cargaba/)

    expect(cargar).toHaveBeenCalledTimes(1)
    expect(await importe(id)).toBeNull()
    expect((await filaLotes()).loadedAt).toBeNull()
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('🔴 con alguien a medias la carga se quita sin cambiar nada, lo vuelve a intentar sola, y si mientras vence su hora ya no carga', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await boletoEn('3 seconds')
    // Alguien va a medias: ya leyó el modo en su transacción y no ha confirmado.
    const tomado = compuerta()
    const soltar = compuerta()
    const otro = prisma.$transaction(
      async tx => {
        await modoDeLotesEnTx(tx)
        tomado.abrir()
        await soltar.promesa
      },
      { timeout: 30_000 },
    )
    const { cargar, interruptores } = conEspia()
    let carga: Promise<boolean> = Promise.resolve(true)
    try {
      await aTiempo(tomado.promesa, 20_000, 'nadie leyó el modo')
      const cuenta = baseQueCuenta()
      carga = enEspera(cargarComoLaTarea(cuenta.base, { interruptores }))
      await cuenta.veces(2) // al menos dos intentos antes de que venza la hora
      const vencio = async () =>
        (
          await prisma.$queryRaw<Array<{ vencio: boolean }>>`
            SELECT clock_timestamp() > "boletoHasta" AS vencio FROM "ValuationSwitch" WHERE id = 'lotes:hora'`
        )[0].vencio
      expect(await hasta(vencio, 15_000)).toBe(true)
    } finally {
      soltar.abrir()
    }
    await otro

    expect(await carga).toBe(false)
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBeNull()
  })

  it('🔴 un lote tomado por alguien que no ha leído el modo tampoco se traba: la carga se quita y la otra sigue sin error', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const tomado = compuerta()
    const seguir = compuerta()
    // Primero el lote y después el modo: el orden del cobro de vales. Con una carga que esperara, uno de los dos moriría por cruce.
    const otro = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${id} FOR UPDATE`
        tomado.abrir()
        await seguir.promesa
        return (await modoDeLotesEnTx(tx)).prendido
      },
      { timeout: 30_000 },
    )
    await aTiempo(tomado.promesa, 20_000, 'nadie tomó el lote')
    const cuenta = baseQueCuenta()
    const carga = enEspera(cargarComoLaTarea(cuenta.base))
    await cuenta.veces(2)
    seguir.abrir()
    expect(await otro).toBe(false)
    expect(await carga).toBe(true)
    expect(await importe(id)).toBe('6.00')
  })

  it('🔴 si la carga se queda parada con las tablas tomadas, las suelta sola antes de 3 s: quien la esperaba entra, apagado como hoy', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const parada = compuerta()
    const carga = enEspera(
      cargarSiYaEsHora(prisma, {
        antesDeConfirmar: async () => {
          parada.abrir()
          await new Promise(r => setTimeout(r, 4_000))
        },
      }),
    )
    await aTiempo(parada.promesa, 20_000, 'la carga no llegó a confirmar')
    const inicio = Date.now()
    // La transacción de un reembolso que repone dura a lo más 5 s: le tiene que sobrar.
    const modo = await prisma.$transaction(tx => modoDeLotesEnTx(tx), { timeout: 5_000 })
    expect(Date.now() - inicio).toBeLessThan(3_000)
    expect(modo.prendido).toBe(false)
    await expect(carga).rejects.toThrow()
    expect((await filaLotes()).loadedAt).toBeNull()
    expect(await importe(id)).toBeNull()
    expect(await cargarComoLaTarea(prisma)).toBe(true) // el minuto siguiente
    expect(await importe(id)).toBe('6.00')
  })

  it.each([
    ['con la última sentencia ya corriendo en Postgres', 0, true],
    ['con la última sentencia atorada 0.8 s en el camino', 800, false],
  ])('🔴 si a media carga se pierde la conexión con la base, %s, las tablas quedan libres antes de 3 s', async (_caso, demora, llega) => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    // Entre la carga y Postgres, un intermediario. Prisma manda la última sentencia en dos viajes (prepararla y ejecutarla): el segundo
    // llega con `demora`, y desde el corte ya no pasa nada en ningún sentido ni nadie cierra la conexión. «Ya corriendo» se corta al VERLA
    // correr: con un corte fijo y la sentencia 100 ms después, una pausa de la máquina de 0.2 s bastaba para que Postgres cortara la sesión
    // por inactiva (0.3 s) antes de recibirla, y ya no había nada corriendo que medir (CI del 23-dic).
    const url = new URL(process.env.DATABASE_URL!)
    const puerto = Number(url.port || 5432)
    // En la nube la URL trae `?host=/var/run/postgresql` (por TCP pide contraseña): ese `host` le gana al de la URL y Prisma se brincaba al
    // intermediario. Se le quita a Prisma y es el intermediario quien entra por el socket (hz:f5c19a81:D3).
    const socket = url.searchParams.get('host')
    url.searchParams.delete('host')
    const postgres = socket ? { path: `${socket}/.s.PGSQL.${puerto}` } : { host: url.hostname, port: puerto }
    const enchufes: Socket[] = []
    const ultima = compuerta()
    let preparada = false
    let cortado = false
    let corrio = false
    const seVeCorrer = async () => {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND state = 'active' AND query LIKE 'SELECT 2 FROM pg_sleep%'`
      return (corrio ||= n > 0)
    }
    const cortar = () => {
      cortado = true
      ultima.abrir()
    }
    const intermediario = createServer(cliente => {
      const base = connect(postgres)
      enchufes.push(cliente, base)
      for (const s of [cliente, base]) s.on('error', () => undefined)
      cliente.on('data', d => {
        if (cortado) return
        // Su segundo viaje empieza con `Bind` ('B'): otra cosa (un ROLLBACK porque Prisma venció antes) pasa de largo y la prueba falla abajo.
        if (!preparada || d[0] !== 'B'.charCodeAt(0)) {
          preparada ||= d.includes('SELECT 2 FROM pg_sleep')
          return void base.write(d)
        }
        setTimeout(() => base.write(d), demora)
        if (llega) void hasta(seVeCorrer).then(vista => vista && cortar())
        else cortar()
      })
      base.on('data', d => cortado || cliente.write(d))
      // Si la cierra Postgres antes del corte, Prisma se entera, como sin intermediario; después del corte ya nadie se entera de nada.
      base.on('close', () => cortado || cliente.end())
    })
    await new Promise<void>(r => intermediario.listen(0, '127.0.0.1', r))
    url.hostname = '127.0.0.1'
    url.port = String((intermediario.address() as AddressInfo).port)
    const otroProceso = new PrismaClient({ datasources: { db: { url: url.toString() } } })
    let inicio = 0
    // Si la máquina se congela más de 0.3 s entre dos sentencias, Postgres corta la carga antes de llegar a la última (CI del 15-dic). Se
    // repite, como hace la tarea cada minuto, hasta que el intermediario la cortó de verdad: sólo entonces hay algo que medir.
    const cargarHastaElCorte = async () => {
      for (let intento = 1; ; intento++) {
        try {
          return await cargarSiYaEsHora(otroProceso, {
            antesDeConfirmar: async tx => {
              inicio = Date.now()
              await tx.$queryRaw`SELECT 1 FROM pg_sleep(0.5)`
              await tx.$queryRaw`SELECT 2 FROM pg_sleep(0.9)`
            },
          })
        } catch (error) {
          if (cortado || intento === 5) throw error
          preparada = false
        }
      }
    }
    try {
      // Con `carga` en la carrera, si de verdad no se puede cargar la prueba dice por qué en vez de «timeout».
      const carga = enEspera(cargarHastaElCorte())
      await aTiempo(Promise.race([ultima.promesa, carga]), 20_000, 'la última sentencia nunca salió')
      expect(cortado).toBe(true)
      let esperando = true
      const entra = prisma.$transaction(tx => modoDeLotesEnTx(tx), { timeout: 5_000 }).finally(() => (esperando = false))
      // Si Postgres la llegó a correr se OBSERVA; con la demora larga, ya la había cortado por inactiva.
      while (esperando) {
        await seVeCorrer()
        await new Promise(r => setTimeout(r, 25))
      }
      const modo = await entra
      expect(Date.now() - inicio).toBeLessThan(3_000)
      expect(corrio).toBe(llega)
      expect(modo.prendido).toBe(false)
      expect(await importe(id)).toBeNull()
    } finally {
      for (const s of enchufes) s.destroy()
      intermediario.close()
      await otroProceso.$disconnect()
    }
    expect(await cargarComoLaTarea(prisma)).toBe(true) // el minuto siguiente
    expect(await importe(id)).toBe('6.00')
  })

  it.each([
    ['tiene cerrada la tabla de compras', 'LOCK TABLE "PurchaseOrderItem" IN ACCESS EXCLUSIVE MODE'],
    ['tiene cerrada la tabla de movimientos', 'LOCK TABLE "RawMaterialMovement" IN ACCESS EXCLUSIVE MODE'],
    ['reconstruye un índice de compras', 'REINDEX INDEX "PurchaseOrderItem_pkey"'],
    ['reconstruye un índice de movimientos', 'REINDEX INDEX "RawMaterialMovement_pkey"'],
  ])('🔴 con un mantenimiento que %s, la carga se quita al instante en vez de esperarlo con las suyas tomadas', async (_caso, sql) => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const tomada = compuerta()
    const soltar = compuerta()
    const mantenimiento = prisma.$transaction(
      async tx => {
        await tx.$executeRawUnsafe(sql)
        tomada.abrir()
        await soltar.promesa
      },
      { timeout: 30_000 },
    )
    // Sólo cuenta quitarse por ESE mantenimiento, ya con sus dos tablas tomadas. Conexión nueva, como en producción esa madrugada: una que
    // ya corrió la carga trae su plan guardado, no vuelve a abrir el índice y pasa de largo.
    const nueva = new PrismaClient()
    const cuenta = baseQueCuenta({ texto: /canceling statement due to lock timeout/, cliente: nueva })
    let carga: Promise<boolean> = Promise.resolve(false)
    try {
      await aTiempo(tomada.promesa, 20_000, 'el mantenimiento no tomó lo suyo')
      carga = enEspera(cargarComoLaTarea(cuenta.base))
      await cuenta.veces(2)
    } finally {
      soltar.abrir()
    }
    await mantenimiento
    expect(await carga).toBe(true)
    await nueva.$disconnect()
    expect(await importe(id)).toBe('6.00')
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

    // `lotes` ya cargada; `deuda` a su hora.
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = clock_timestamp() WHERE id = 'lotes'`
    await prisma.$executeRaw`
      INSERT INTO "ValuationSwitch" (id, "boletoHasta")
      VALUES ('deuda', NULL), ('deuda:hora', clock_timestamp() + interval '5 minutes')`
    const { cargar, interruptores } = conEspia()
    const cargarDeuda = jest.fn(async (_tx: Prisma.TransactionClient) => undefined)
    const fijarDeuda = jest.fn((_loadedAt: Date | null) => undefined)
    interruptores.push({ id: 'deuda', cargar: cargarDeuda, fijar: fijarDeuda })

    expect(await cargarSiYaEsHora(prisma, { interruptores })).toBe(true)

    expect(cargar).not.toHaveBeenCalled()
    expect(cargarDeuda).toHaveBeenCalledTimes(1)
    expect(await importe(id)).toBe('2.50')
    const deuda = await prisma.$queryRaw<Array<{ loadedAt: Date | null }>>`SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'deuda'`
    expect(deuda).toEqual([{ loadedAt: expect.any(Date) }])
    expect(fijarDeuda).toHaveBeenCalledWith(deuda[0].loadedAt)
  })

  it('una versión que no conoce la fila `deuda`, con `deuda.loadedAt` lleno, no arranca y lo dice en el log', async () => {
    await prisma.$executeRaw`INSERT INTO "ValuationSwitch" (id, "loadedAt") VALUES ('deuda', clock_timestamp())`
    await expect(fijarModoAlArrancar(prisma)).rejects.toThrow(/«deuda»/)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('no conoce «deuda»'))
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    // Sin cargar no estorba: no es de este binario.
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "loadedAt" = NULL WHERE id = 'deuda'`
    await fijarModoAlArrancar(prisma)
  })

  it('un reinicio, u otra instancia que seguía apagada, no recalcula: lee la marca y queda prendida', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    expect(await cargarComoLaTarea(prisma)).toBe(true)
    const { loadedAt } = await filaLotes()
    // Después de la carga, una salida prendida movió el lote: nadie lo puede recalcular.
    await fijar(id, '5.55')

    const { cargar, interruptores } = conEspia()
    for (const leer of [() => fijarModoAlArrancar(prisma, interruptores), () => cargarSiYaEsHora(prisma, { interruptores })]) {
      fijarInterruptorDeLotes(null) // la memoria de un proceso que no cargó
      await leer()
      expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt })
    }
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBe('5.55')
  })

  it('una falla a media carga deja todo como estaba, apagado como hoy, y el minuto siguiente la completa', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const boleto = (await filaLotes()).boletoHasta
    const { cargar, interruptores } = conEspia()

    await expect(
      cargarSiYaEsHora(prisma, {
        interruptores,
        antesDeConfirmar: async () => {
          throw new Error('se cayó a media carga')
        },
      }),
    ).rejects.toThrow('se cayó a media carga')

    expect(cargar).toHaveBeenCalledTimes(1) // sí llegó a cargar…
    expect(await importe(id)).toBeNull() // …y Postgres lo deshizo entero
    expect(await filaLotes()).toEqual({ loadedAt: null, boletoHasta: boleto })
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })

    expect(await cargarComoLaTarea(prisma)).toBe(true)
    expect(await importe(id)).toBe('6.00')
  })

  it.each([
    ['sin boleto (nadie la autorizó, o se arrepintió)', null],
    ['con el boleto de mañana: todavía no es su hora', '11 minutes'],
    ['con el boleto vencido', '-1 second'],
  ])('%s: no carga y sigue apagado', async (_caso, intervalo) => {
    const id = await lote({ rq: '2', cpu: '3' })
    if (intervalo) await boletoEn(intervalo)
    const { cargar, interruptores } = conEspia()
    expect(await cargarSiYaEsHora(prisma, { interruptores })).toBe(false)
    expect(cargar).not.toHaveBeenCalled()
    expect(await importe(id)).toBeNull()
    expect((await filaLotes()).loadedAt).toBeNull()
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it.each([
    ['un lote en venta de 100,000 unidades', 'grandes', { rq: '100000', cpu: '1' }],
    ['un lote en miligramos', 'enMg', { rq: '5', cpu: '1', unit: Unit.MILLIGRAM }],
    ['un costo de menos de una diezmilésima', 'costoBajo', { rq: '5', cpu: '0.00009' }],
    [
      'un lote RETENIDO fuera de los límites (puede volver a venderse)',
      'grandes',
      { rq: '100000', cpu: '1', status: BatchStatus.QUARANTINED },
    ],
  ] as const)('🔴 los límites se revisan DENTRO de la carga: %s la detiene y no cambia nada', async (_caso, cual, datos) => {
    const sano = await lote({ rq: '2', cpu: '3' })
    const raro = await lote(datos)
    await ponerBoleto()
    await expect(cargarComoLaTarea(prisma)).rejects.toThrow(new RegExp(`fuera de los límites.*"${cual}":1`))
    expect(await importe(sano)).toBeNull()
    expect((await filaLotes()).loadedAt).toBeNull()
    // Caducado o ya en cero no vuelve a la venta: no detiene nada.
    await prisma.stockBatch.update({ where: { id: raro }, data: { status: BatchStatus.EXPIRED } })
    expect(await cargarComoLaTarea(prisma)).toBe(true)
    expect(await importe(sano)).toBe('6.00')
  })

  it('dos instancias en el mismo minuto cargan una sola vez', async () => {
    const id = await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const { cargar, interruptores } = conEspia()
    const enElGancho = compuerta()
    const soltar = compuerta()
    const a = cargarSiYaEsHora(baseQueCuenta({ conTope: false }).base, {
      interruptores,
      antesDeConfirmar: async tx => {
        await detenerSinTope(tx)
        enElGancho.abrir()
        await soltar.promesa
      },
    })
    let b: Promise<boolean> = Promise.resolve(false)
    try {
      await aTiempo(enElGancho.promesa, 20_000, 'la instancia A no llegó a confirmar')
      const cuenta = baseQueCuenta()
      b = cargarComoLaTarea(cuenta.base, { interruptores })
      await cuenta.veces(2)
    } finally {
      soltar.abrir()
    }
    expect([await a, await b]).toEqual([true, true])
    expect(cargar).toHaveBeenCalledTimes(1)
    expect(await importe(id)).toBe('6.00')
  })

  it('`/health` no dice «prendido» hasta que la carga confirmó', async () => {
    await lote({ rq: '2', cpu: '3' })
    await ponerBoleto()
    const vistoEnElGancho: boolean[] = []
    await cargarSiYaEsHora(prisma, {
      antesDeConfirmar: async () => {
        vistoEnElGancho.push(interruptorDeLotes().prendido)
      },
    })
    expect(vistoEnElGancho).toEqual([false])
    expect(interruptorDeLotes().prendido).toBe(true)
  })

  it('el lote de 0.000 kg con $1 de entrada queda en $0', async () => {
    const id = await lote({ rq: '0.000', inicial: '0.000', cpu: '2500' })
    await mov(id, '0.000', '1.0000')
    await ponerBoleto()
    await cargarComoLaTarea(prisma)
    expect(await importe(id)).toBe('0.00')
  })

  it('con 1,000 lotes y 25,000 movimientos (el doble de producción), la carga cabe holgada en sus topes (1 s por sentencia)', async () => {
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
      // Si el autovacuum midió estas tablas vacías (entre un archivo y otro), Postgres las cree de 1 fila, escoge otro plan y la carga pasa
      // de 0.1 s a más de 1 (CI del 20 al 24-dic). Se miden ya sembradas, como están en producción.
      await prisma.$executeRaw`ANALYZE "StockBatch", "RawMaterialMovement"`
      await ponerBoleto()

      const t0 = performance.now()
      const cargo = await cargarComoLaTarea(prisma)
      const ms = Math.round(performance.now() - t0)
      process.stdout.write(`\n⏱  carga de 1,000 lotes y 25,000 movimientos: ${ms} ms\n`)

      expect(cargo).toBe(true)
      expect(ms).toBeLessThan(1_000)
      const sinImporte = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM "StockBatch" WHERE "venueId" = ${venueId} AND "remainingValue" IS NULL`
      expect(sinImporte[0].n).toBe(0)
    } finally {
      const ids = lotes.map((l: { id: string }) => l.id)
      await prisma.rawMaterialMovement.deleteMany({ where: { batchId: { in: ids } } })
      await prisma.stockBatch.deleteMany({ where: { id: { in: ids } } })
    }
  })

  it('🔴 arrancar nunca carga, aunque ya sea la hora', async () => {
    const id = await lote({ rq: '2', cpu: '10' })
    await ponerBoleto()
    const antes = await filaLotes()
    await fijarModoAlArrancar(prisma)
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    expect([await filaLotes(), await importe(id)]).toEqual([antes, null])
  })
})
