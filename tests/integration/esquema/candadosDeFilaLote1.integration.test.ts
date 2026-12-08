/**
 * Candados de la base, lote 1 (hz:46220f3c:D1) · lo que la BASE garantiza por sí sola, contra Postgres real:
 *  - cada uno de los diez CHECK rechaza la fila imposible y deja pasar los caminos legítimos que se le parecen (devolución sólo
 *    de propina, cortesía de $0, devolución vieja en positivo, lote agotado o pasado de su entrada por milésimas, cierre de
 *    caja sin conteo, reversa de sello en 0, traslado que entra en 0, ajuste en los dos sentidos);
 *  - las dos migraciones se pueden repetir (despliegue cortado después del COMMIT) y dejan los diez validados;
 *  - `…_agregar` deja intacta una tabla que tiene una fila que viola alguno de sus candados (todos los suyos o ninguno), nunca
 *    retiene una tabla mientras espera otra (confirma después de cada una) y, mientras espera una tabla ocupada, deja pasar
 *    las escrituras de negocio entre un intento y otro.
 *
 * Las filas se escriben con SQL directo a propósito: lo que se prueba es la base, no los servicios (que ya validan antes).
 * La parte que quita y devuelve candados exige una base propia del proceso (como el CI y la nube); en otra base se salta.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { readFileSync } from 'fs'
import { join } from 'path'
import { Client } from 'pg'

import { BASE_PROPIA } from '@tests/__helpers__/pisoAntesDe3c'

const migracion = (nombre: string) => readFileSync(join(__dirname, '../../../prisma/migrations', nombre, 'migration.sql'), 'utf8')
const AGREGAR = migracion('20261208130000_candados_de_fila_lote_1_agregar')
const VALIDAR = migracion('20261208130001_candados_de_fila_lote_1_validar')

const CANDADOS = [
  'Payment_negativo_solo_en_devolucion',
  'Payment_saldo_reabierto_acotado',
  'StockBatch_restante_no_negativo',
  'CreditItemBalance_saldo_no_negativo',
  'CashDrawerSession_importes_fisicos',
  'Customer_puntos_no_negativos',
  'StampEvent_signo_por_tipo',
  'RawMaterialMovement_traslado_signo',
  'JournalLine_cargo_o_abono',
  'JournalEntry_totales_cuadrados',
] as const

const SUF = `candados-${process.pid}-${Date.now()}`
const D = (n: number) => new Prisma.Decimal(n)

/** Los ids de las filas sembradas, por apodo. */
const id: Record<string, string> = {}
/** [tabla, apodo de la fila, SET que la devuelve a su estado sano]. Se aplica después de cada caso. */
const SANO: Array<[string, string, string]> = [
  ['Payment', 'pago', `"type" = 'REGULAR', "amount" = 100, "tipAmount" = 10, "reopenedAmount" = NULL, "reopenedTipAmount" = NULL`],
  ['Payment', 'reembolso', `"type" = 'REFUND', "amount" = -100, "tipAmount" = -10, "reopenedAmount" = NULL, "reopenedTipAmount" = NULL`],
  ['StockBatch', 'lote', `"initialQuantity" = 10, "remainingQuantity" = 4`],
  ['CreditItemBalance', 'saldo', `"remainingQuantity" = 5`],
  ['CashDrawerSession', 'caja', `"startingAmount" = 500, "actualAmount" = NULL`],
  ['Customer', 'cliente', `"loyaltyPoints" = 30`],
  ['StampEvent', 'selloGanado', `"type" = 'EARN', "quantity" = 1`],
  ['StampEvent', 'selloReversa', `"type" = 'REVERSAL', "quantity" = -1`],
  ['RawMaterialMovement', 'sale', `"type" = 'TRANSFER_OUT', "quantity" = -2`],
  ['RawMaterialMovement', 'entra', `"type" = 'TRANSFER_IN', "quantity" = 2`],
  ['JournalLine', 'renglon', `"debitCents" = 10000, "creditCents" = 0`],
  ['JournalEntry', 'poliza', `"totalDebitCents" = 10000, "totalCreditCents" = 10000`],
]
const tablaDe = (apodo: string) => SANO.find(s => s[1] === apodo)![0]
const pone = (apodo: string, set: string) => prisma.$executeRawUnsafe(`UPDATE "${tablaDe(apodo)}" SET ${set} WHERE "id" = '${id[apodo]}'`)

async function estadoDe(nombres: readonly string[] = CANDADOS) {
  const filas = await prisma.$queryRaw<Array<{ conname: string; convalidated: boolean }>>`
    SELECT conname, convalidated FROM pg_constraint WHERE contype = 'c' AND conname IN (${Prisma.join([...nombres])})`
  return Object.fromEntries(nombres.map(n => [n, filas.find(f => f.conname === n)?.convalidated ?? null]))
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })
  id.org = org.id
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: SUF, slug: SUF } })
  id.venue = venue.id
  const venueId = venue.id
  const staff = await prisma.staff.create({ data: { email: `${SUF}-staff@example.test`, firstName: 'Caja', lastName: 'Prueba' } })
  id.staff = staff.id
  const cliente = await prisma.customer.create({ data: { venueId, loyaltyPoints: 30 } })
  id.cliente = cliente.id
  const orden = await prisma.order.create({
    data: { venueId, orderNumber: `${SUF}-o1`, subtotal: D(100), taxAmount: D(0), total: D(100) },
  })
  id.orden = orden.id
  const pago = (amount: number, tipAmount: number, type: 'REGULAR' | 'REFUND') =>
    prisma.payment.create({
      data: {
        venueId,
        orderId: orden.id,
        amount: D(amount),
        tipAmount: D(tipAmount),
        method: 'CASH',
        type,
        feePercentage: D(0),
        feeAmount: D(0),
        netAmount: D(amount),
      },
    })
  const insumo = await prisma.rawMaterial.create({
    data: {
      venueId,
      name: SUF,
      sku: SUF,
      currentStock: D(10),
      unit: 'KILOGRAM',
      unitType: 'WEIGHT',
      minimumStock: D(0),
      reorderPoint: D(0),
      costPerUnit: D(1),
      avgCostPerUnit: D(1),
    },
  })
  id.insumo = insumo.id
  const movimiento = (type: 'TRANSFER_OUT' | 'TRANSFER_IN', quantity: number) =>
    prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId: insumo.id,
        venueId,
        type,
        quantity: D(quantity),
        unit: 'KILOGRAM',
        previousStock: D(10),
        newStock: D(10 + quantity),
      },
    })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: SUF, slug: SUF } })
  id.categoria = categoria.id
  const producto = await prisma.product.create({ data: { venueId, sku: SUF, name: SUF, categoryId: categoria.id, price: D(100) } })
  id.producto = producto.id
  const paquete = await prisma.creditPack.create({ data: { venueId, name: SUF, price: D(500) } })
  id.paquete = paquete.id
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId: cliente.id,
      creditPackId: paquete.id,
      amountPaid: D(500),
      itemBalances: { create: [{ productId: producto.id, originalQuantity: 5, remainingQuantity: 5 }] },
    },
    select: { id: true, itemBalances: { select: { id: true } } },
  })
  id.compra = compra.id
  id.saldo = compra.itemBalances[0].id
  const tarjeta = await prisma.stampCard.create({ data: { customerId: cliente.id, venueId, stampsRequired: 10 } })
  id.tarjeta = tarjeta.id
  const sello = (type: 'EARN' | 'REVERSAL', quantity: number) =>
    prisma.stampEvent.create({ data: { stampCardId: tarjeta.id, venueId, type, quantity } })
  const cuenta = await prisma.ledgerAccount.create({
    data: {
      organizationId: org.id,
      rfc: 'XAXX010101000',
      code: SUF,
      satGroupingCode: '101.01',
      name: SUF,
      type: 'ACTIVO',
      nature: 'DEUDORA',
    },
  })
  id.cuenta = cuenta.id
  const poliza = await prisma.journalEntry.create({
    data: {
      organizationId: org.id,
      rfc: 'XAXX010101000',
      date: new Date(),
      period: '2026-12',
      folio: Math.floor(Math.random() * 2_000_000_000),
      concept: SUF,
      totalDebitCents: 10000,
      totalCreditCents: 10000,
      lines: { create: [{ ledgerAccountId: cuenta.id, debitCents: 10000, creditCents: 0 }] },
    },
    select: { id: true, lines: { select: { id: true } } },
  })
  id.poliza = poliza.id
  id.renglon = poliza.lines[0].id

  // Cada id se anota en cuanto existe su fila: si la siembra truena a la mitad, la limpieza alcanza lo ya creado.
  id.pago = (await pago(100, 10, 'REGULAR')).id
  id.reembolso = (await pago(-100, -10, 'REFUND')).id
  id.lote = (
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: insumo.id,
        venueId,
        batchNumber: SUF,
        initialQuantity: D(10),
        remainingQuantity: D(4),
        unit: 'KILOGRAM',
        costPerUnit: D(1),
        receivedDate: new Date(),
      },
    })
  ).id
  id.sale = (await movimiento('TRANSFER_OUT', -2)).id
  id.entra = (await movimiento('TRANSFER_IN', 2)).id
  id.caja = (
    await prisma.cashDrawerSession.create({
      data: { venueId, openedByStaffId: staff.id, openedByName: 'Caja Prueba', startingAmount: D(500) },
    })
  ).id
  id.selloGanado = (await sello('EARN', 1)).id
  id.selloReversa = (await sello('REVERSAL', -1)).id
})

afterEach(async () => {
  for (const [, apodo, set] of SANO) if (id[apodo]) await pone(apodo, set)
})

// Limpieza de mejor esfuerzo, sólo de lo sembrado aquí y por su id (en la nube y en el CI la base se tira al terminar).
afterAll(async () => {
  const borra = (tabla: string, ...apodos: string[]) =>
    prisma
      .$executeRawUnsafe(`DELETE FROM "${tabla}" WHERE "id" IN (${apodos.map(a => `'${id[a] ?? ''}'`).join(', ')})`)
      .catch(() => undefined)
  await borra('JournalLine', 'renglon')
  await borra('JournalEntry', 'poliza')
  await borra('LedgerAccount', 'cuenta')
  await borra('StampEvent', 'selloGanado', 'selloReversa')
  await borra('StampCard', 'tarjeta')
  await borra('CreditItemBalance', 'saldo')
  await borra('CreditPackPurchase', 'compra')
  await borra('CreditPack', 'paquete')
  await borra('Product', 'producto')
  await borra('MenuCategory', 'categoria')
  await borra('RawMaterialMovement', 'sale', 'entra')
  await borra('StockBatch', 'lote')
  await borra('RawMaterial', 'insumo')
  await borra('CashDrawerSession', 'caja')
  await borra('Payment', 'pago', 'reembolso')
  await borra('Order', 'orden')
  await borra('Customer', 'cliente')
  await borra('Staff', 'staff')
  await borra('Venue', 'venue')
  await borra('Organization', 'org')
})

describe('candados de fila, lote 1 · la base rechaza la fila imposible', () => {
  it('los diez existen y están validados', async () => {
    expect(await estadoDe()).toEqual(Object.fromEntries(CANDADOS.map(n => [n, true])))
  })

  // [candado, fila, SET imposible]
  it.each([
    ['Payment_negativo_solo_en_devolucion', 'pago', `"amount" = -1`],
    ['Payment_negativo_solo_en_devolucion', 'pago', `"tipAmount" = -0.01`],
    ['Payment_negativo_solo_en_devolucion', 'pago', `"type" = NULL, "amount" = -1`],
    ['Payment_negativo_solo_en_devolucion', 'pago', `"type" = 'ADJUSTMENT', "amount" = -1`],
    ['Payment_negativo_solo_en_devolucion', 'pago', `"amount" = 'NaN'`],
    ['Payment_negativo_solo_en_devolucion', 'reembolso', `"amount" = 'NaN'`],
    ['Payment_negativo_solo_en_devolucion', 'reembolso', `"tipAmount" = 'NaN', "reopenedTipAmount" = 5`],
    ['Payment_negativo_solo_en_devolucion', 'reembolso', `"type" = 'REGULAR'`],
    ['Payment_saldo_reabierto_acotado', 'pago', `"reopenedAmount" = 0`],
    ['Payment_saldo_reabierto_acotado', 'reembolso', `"reopenedAmount" = 100.01`],
    ['Payment_saldo_reabierto_acotado', 'reembolso', `"reopenedAmount" = -0.01`],
    ['Payment_saldo_reabierto_acotado', 'reembolso', `"reopenedTipAmount" = 10.01`],
    ['Payment_saldo_reabierto_acotado', 'reembolso', `"reopenedAmount" = 'NaN'`],
    ['StockBatch_restante_no_negativo', 'lote', `"remainingQuantity" = -0.001`],
    ['StockBatch_restante_no_negativo', 'lote', `"remainingQuantity" = 'NaN'`],
    ['CreditItemBalance_saldo_no_negativo', 'saldo', `"remainingQuantity" = -1`],
    ['CashDrawerSession_importes_fisicos', 'caja', `"startingAmount" = -0.01`],
    ['CashDrawerSession_importes_fisicos', 'caja', `"actualAmount" = -0.01`],
    ['CashDrawerSession_importes_fisicos', 'caja', `"actualAmount" = 'NaN'`],
    ['Customer_puntos_no_negativos', 'cliente', `"loyaltyPoints" = -1`],
    ['StampEvent_signo_por_tipo', 'selloGanado', `"quantity" = 0`],
    ['StampEvent_signo_por_tipo', 'selloGanado', `"quantity" = -1`],
    ['StampEvent_signo_por_tipo', 'selloReversa', `"quantity" = 1`],
    ['RawMaterialMovement_traslado_signo', 'sale', `"quantity" = 0`],
    ['RawMaterialMovement_traslado_signo', 'sale', `"quantity" = 2`],
    ['RawMaterialMovement_traslado_signo', 'entra', `"quantity" = -0.001`],
    ['RawMaterialMovement_traslado_signo', 'entra', `"quantity" = 'NaN'`],
    ['JournalLine_cargo_o_abono', 'renglon', `"debitCents" = 0, "creditCents" = 0`],
    ['JournalLine_cargo_o_abono', 'renglon', `"debitCents" = 10000, "creditCents" = 1`],
    ['JournalLine_cargo_o_abono', 'renglon', `"debitCents" = -10000, "creditCents" = 0`],
    ['JournalEntry_totales_cuadrados', 'poliza', `"totalDebitCents" = 9999`],
    ['JournalEntry_totales_cuadrados', 'poliza', `"totalDebitCents" = 0, "totalCreditCents" = 0`],
  ])('%s rechaza en %s: %s', async (candado, fila, set) => {
    await expect(pone(fila, set)).rejects.toThrow(new RegExp(candado))
  })

  // [fila, SET legítimo, por qué existe]
  it.each([
    ['pago', `"amount" = 0, "tipAmount" = 0`, 'una cortesía completa es un pago de $0'],
    ['pago', `"type" = NULL, "amount" = 50`, 'un pago viejo sin tipo'],
    ['reembolso', `"amount" = 0, "tipAmount" = -10`, 'devolución sólo de la propina'],
    ['reembolso', `"amount" = -100, "tipAmount" = 0`, 'devolución sin propina'],
    ['reembolso', `"reopenedAmount" = 100, "reopenedTipAmount" = 10`, 'el reembolso vuelve a poner por cobrar todo lo devuelto'],
    ['reembolso', `"reopenedAmount" = 0, "reopenedTipAmount" = 0`, 'el reembolso no reabre nada'],
    ['reembolso', `"amount" = 10, "tipAmount" = 0`, 'una devolución vieja guardada en positivo: sin candado en este lote'],
    ['lote', `"remainingQuantity" = 0`, 'lote agotado'],
    ['lote', `"remainingQuantity" = 10.001`, 'regresar una salida anotada con el redondeo viejo pasa la entrada por milésimas'],
    ['lote', `"remainingQuantity" = 10`, 'devolución que regresa el lote entero'],
    ['saldo', `"remainingQuantity" = 0`, 'paquete usado completo'],
    ['caja', `"startingAmount" = 0, "actualAmount" = 0`, 'caja sin fondo y contada en $0'],
    ['caja', `"actualAmount" = 512.5`, 'cierre con conteo'],
    ['cliente', `"loyaltyPoints" = 0`, 'cliente que canjeó todos sus puntos'],
    ['selloReversa', `"quantity" = 0`, 'reversa de un sello que ya no estaba'],
    ['selloGanado', `"type" = 'ADJUST', "quantity" = -3`, 'el ajuste resta'],
    ['selloGanado', `"type" = 'ADJUST', "quantity" = 3`, 'el ajuste suma'],
    ['entra', `"quantity" = 0`, 'traslado que entra en 0 a un lote retenido'],
    ['sale', `"type" = 'ADJUSTMENT', "quantity" = 5`, 'los demás movimientos no llevan regla de signo'],
    ['entra', `"type" = 'USAGE', "quantity" = -5`, 'los demás movimientos no llevan regla de signo'],
    ['renglon', `"debitCents" = 0, "creditCents" = 10000`, 'renglón de abono'],
    ['poliza', `"totalDebitCents" = 20000, "totalCreditCents" = 20000`, 'póliza cuadrada de otro importe'],
  ])('deja pasar en %s: %s (%s)', async (fila, set) => {
    await expect(pone(fila, set)).resolves.toBe(1)
  })
})

describe('candados de fila, lote 1 · las migraciones', () => {
  const clientes: Client[] = []
  async function conexion(): Promise<Client> {
    const c = new Client({ connectionString: process.env.TEST_DATABASE_URL, connectionTimeoutMillis: 5000, query_timeout: 45000 })
    await c.connect()
    await c.query(`SET lock_timeout = '5s'`) // como el despliegue acotado: nada de aquí espera un candado sin tope
    clientes.push(c)
    return c
  }
  afterAll(async () => {
    await Promise.all(clientes.map(c => c.end().catch(() => undefined)))
  })

  it('repetirlas no choca y deja los diez validados', async () => {
    const c = await conexion()
    await c.query(AGREGAR)
    await c.query(VALIDAR)
    await c.query(AGREGAR)
    await c.query(VALIDAR)
    expect(await estadoDe()).toEqual(Object.fromEntries(CANDADOS.map(n => [n, true])))
  })

  it('con el exclusivo tomado no recorre nada, y lo pide de a 100 ms', () => {
    // El tope de lo que una escritura espera detrás de la migración sale de aquí, no del reloj de una prueba: ningún
    // candado explícito de tabla, ninguna consulta dentro del intento y UNA sola espera de candado, de 100 ms.
    const cuerpo = AGREGAR.slice(AGREGAR.indexOf('DO $$'))
    expect(cuerpo).not.toMatch(/LOCK\s+TABLE/i)
    expect(cuerpo).not.toMatch(/SET\s+(LOCAL\s+)?lock_timeout/i)
    const esperas = [...cuerpo.matchAll(/set_config\(\s*'lock_timeout'\s*,\s*'([^']*)'/gi)].map(m => m[1])
    expect(esperas).toEqual(['100ms'])
    const intento = cuerpo.slice(cuerpo.indexOf('FOR intento IN'), cuerpo.indexOf('EXCEPTION WHEN lock_not_available'))
    expect(intento).toMatch(/set_config\(\s*'lock_timeout'/i)
    expect(intento).not.toMatch(/SELECT/i)
  })

  if (!BASE_PROPIA)
    console.warn('⏭️  candadosDeFilaLote1: la parte que quita candados se SALTA sin una base propia del proceso (CI_DB_POR_PROCESO=1).')
  const conBasePropia = BASE_PROPIA ? it : it.skip

  conBasePropia(
    'una tabla con una fila que viola un candado queda intacta, y la migración no retiene una tabla mientras espera otra',
    async () => {
      const DE_PAGOS = ['Payment_negativo_solo_en_devolucion', 'Payment_saldo_reabierto_acotado']
      const TRES = [...DE_PAGOS, 'Customer_puntos_no_negativos']
      const quita = (tabla: string, nombre: string) =>
        prisma.$executeRawUnsafe(`ALTER TABLE "${tabla}" DROP CONSTRAINT IF EXISTS "${nombre}"`)
      const migra = await conexion()
      const estorbo = await conexion()
      let corriendo: Promise<unknown> | undefined
      let falloDelSaneo: unknown
      try {
        for (const n of DE_PAGOS) await quita('Payment', n)
        await quita('Customer', 'Customer_puntos_no_negativos')
        await pone('pago', `"reopenedAmount" = 0`) // viola el SEGUNDO candado de pagos; el primero está sano

        // Falla diciendo cuál, y la tabla queda intacta: ni el candado sano de pagos se pone (todos los suyos o ninguno).
        await expect(migra.query(AGREGAR)).rejects.toThrow(/Hay filas en "Payment" que violan Payment_saldo_reabierto_acotado/)
        expect(await estadoDe(TRES)).toEqual(Object.fromEntries(TRES.map(n => [n, null])))

        // Corregida la fila, con otra transacción ocupando la tabla de clientes: una ESCRITURA abierta y una LECTURA abierta
        // detienen por igual el exclusivo que pide la migración.
        await pone('pago', `"reopenedAmount" = NULL`)
        const pid = (await migra.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid
        for (const modo of ['ROW EXCLUSIVE', 'ACCESS SHARE']) {
          await quita('Customer', 'Customer_puntos_no_negativos')
          await estorbo.query('BEGIN')
          await estorbo.query(`LOCK TABLE "Customer" IN ${modo} MODE`)
          corriendo = migra.query(AGREGAR)
          const limite = Date.now() + 5000
          for (;;) {
            const [fila] = await prisma.$queryRaw<Array<{ esperando: boolean }>>`
              SELECT wait_event_type = 'Lock' AS esperando FROM pg_stat_activity WHERE pid = ${pid}`
            if (fila?.esperando) break
            if (Date.now() > limite) throw new Error(`la migración nunca se puso a esperar la tabla de clientes (${modo})`)
            await new Promise(r => setTimeout(r, 20))
          }
          // Como los intentos son cortos (100 ms), una escritura de negocio en esa tabla NO se queda formada detrás de la
          // migración: pasa en cuanto vence el intento, con el estorbo todavía ahí. Sin intentos cortos esperaría hasta que
          // el estorbo terminara, y aquí no termina hasta después. El margen cubre un CI cargado; el tope exacto lo fija la
          // prueba de arriba sobre el texto de la migración.
          const desde = Date.now()
          const escribio = await Promise.race([
            pone('cliente', `"loyaltyPoints" = 30`).then(() => true),
            new Promise<false>(r => setTimeout(() => r(false), 1500)),
          ])
          expect({ modo, escribio, ms: escribio ? Date.now() - desde : null }).toMatchObject({ modo, escribio: true })
          // Entre un intento y otro la migración duerme SIN nada tomado en la tabla (ni la lectura de su recorrido): otro
          // cambio de esquema sobre ella, y lo que se forme detrás de él, no espera a que termine de reintentar (Codex r4 #1).
          const limiteDeLaPausa = Date.now() + 5000
          for (;;) {
            const [fila] = await prisma.$queryRaw<Array<{ durmiendo: boolean; tomados: number }>>`
              SELECT a.wait_event = 'PgSleep' AS durmiendo,
                     (SELECT count(*)::int FROM pg_locks l
                      WHERE l.pid = a.pid AND l.granted AND l.locktype = 'relation' AND l.relation = '"Customer"'::regclass) AS tomados
              FROM pg_stat_activity a WHERE a.pid = ${pid}`
            if (fila?.durmiendo) {
              expect({ modo, tomados: fila.tomados }).toEqual({ modo, tomados: 0 })
              break
            }
            if (Date.now() > limiteDeLaPausa) throw new Error(`nunca se vio a la migración en su pausa entre intentos (${modo})`)
            await new Promise(r => setTimeout(r, 10))
          }
          // Mientras espera, los candados de pagos ya están confirmados y la migración no retiene nada de esa tabla.
          expect(await estadoDe(TRES)).toEqual({ ...Object.fromEntries(DE_PAGOS.map(n => [n, false])), Customer_puntos_no_negativos: null })
          const [{ retenidos }] = await prisma.$queryRaw<Array<{ retenidos: number }>>`
            SELECT count(*)::int AS retenidos FROM pg_locks
            WHERE pid = ${pid} AND granted AND locktype = 'relation' AND relation = '"Payment"'::regclass`
          expect(retenidos).toBe(0)

          await estorbo.query('COMMIT')
          await corriendo
          expect(await estadoDe(TRES)).toEqual(Object.fromEntries(TRES.map(n => [n, false])))
        }
        await migra.query(VALIDAR)
        expect(await estadoDe()).toEqual(Object.fromEntries(CANDADOS.map(n => [n, true])))
      } finally {
        // El piso de los archivos que siguen en esta base: la fila sana y los diez candados validados, pase lo que pase arriba.
        // Primero se suelta el estorbo y se espera a la migración en vuelo, para que la restauración no compita con ella.
        await estorbo.query('ROLLBACK').catch(() => undefined)
        await corriendo?.catch(() => undefined)
        // Se intenta restaurar aunque sanear la fila falle, y ese fallo no se traga: se lanza al salir.
        await pone('pago', `"reopenedAmount" = NULL`).catch(e => (falloDelSaneo = e))
        const c = await conexion()
        await c.query(AGREGAR)
        await c.query(VALIDAR)
      }
      if (falloDelSaneo) throw falloDelSaneo
    },
  )
})
