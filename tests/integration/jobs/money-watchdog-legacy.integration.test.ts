import '../../__helpers__/integration-setup'
import { Client } from 'pg'
import { buildWatchdogSql } from '@/jobs/money-integrity-watchdog.job'

// Execute the production SQL against session-local tables. No shared fixtures or public
// tables are changed, and rollback drops everything even when an assertion fails.
const tables = {
  Organization: 'id text, name text',
  // `timezone`: la decisión B (22-oct) lee la zona del negocio para saber si se acabó su día. NULL = la zona de default.
  // `status`: los negocios demo (`LIVE_DEMO`) no entran al vigilante (1-nov). Default ACTIVE = un negocio real.
  Venue: `id text, name text, slug text, "organizationId" text, timezone text, status text NOT NULL DEFAULT 'ACTIVE'`,
  Order: `id text, "venueId" text, "orderNumber" text, source text, "originSystem" text,
    status text, "paymentStatus" text, subtotal numeric, "discountAmount" numeric,
    "serviceChargeAmount" numeric, "taxAmount" numeric, "tipAmount" numeric,
    total numeric, "paidAmount" numeric, "createdAt" timestamp, "updatedAt" timestamp, "completedAt" timestamp,
    "providerAcceptedAt" timestamp, "scheduledFor" timestamp, "remainingBalance" numeric DEFAULT 0`,
  // Decisión B (22-oct): la invariante 6 resta el pedido de plataforma que la cocina todavía prepara.
  KdsOrder: 'id text, "orderId" text, "venueId" text, status text',
  // `createdAt`: la ventana de alerta (7bffb295) fecha la orden por su último cobro. NULL = la fecha de la orden.
  // D19: `reopenedAmount` (sólo en REFUND) lo resta «lo pagado que cubre» (`pagadoQueCubreSql`). NULL = no reabre.
  Payment:
    '"orderId" text, "venueId" text, amount numeric, "tipAmount" numeric, status text, type text, "originSystem" text, "createdAt" timestamp, "reopenedAmount" numeric, "processorData" jsonb',
  // D1 (vale cancelado que se vuelve a cobrar): el renglón de un vale revendido en otra cuenta no descuenta aquí.
  OrderItem: 'id text, "orderId" text, "productId" text, "areaTicketLineId" text, "releasedAreaTicketLineId" text',
  // B2c F2: «descuento excede el consumo» compara la cabecera con la suma de sus filas.
  // hz:427d8cf9:D1: «descuento mal repartido» compara lo que guarda cada fila con lo que repartió entre los productos.
  OrderDiscount: '"orderId" text, amount numeric, reparto jsonb',
  Product: 'id text, "venueId" text, "trackInventory" boolean, "inventoryMethod" text',
  Recipe: '"productId" text',
  OrderItemModifier: '"orderItemId" text, "modifierId" text',
  Modifier: 'id text, "rawMaterialId" text, "quantityPerUnit" numeric, "linkedProductId" text',
  InventoryPosting: '"orderId" text, "venueId" text, "effectKind" text',
  Inventory: 'id text, "venueId" text',
  InventoryMovement: `"inventoryId" text, reference text, type text, quantity numeric,
    "previousStock" numeric, "newStock" numeric, "postingLineId" text, "createdAt" timestamp`,
  RawMaterialMovement: `"venueId" text, reference text, type text, quantity numeric,
    "previousStock" numeric, "newStock" numeric, "postingLineId" text, "createdAt" timestamp`,
}

const historical = 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS'
const missing = 'ORDEN SIN VALE DE INVENTARIO'
let client: Client

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL!
  if (!/(?:^|[-_])test(?:$|[-_])/.test(new URL(connectionString).pathname.slice(1))) {
    throw new Error('This fixture requires an explicitly named test database.')
  }
  client = new Client({ connectionString, connectionTimeoutMillis: 5000 })
  await client.connect()
  await client.query('BEGIN')
  await client.query("SET LOCAL statement_timeout = '10s'")
  for (const [table, columns] of Object.entries(tables)) {
    await client.query(`CREATE TEMP TABLE "${table}" (${columns}) ON COMMIT DROP`)
  }
  // hz:d9cc7052:D1: la base de un pedido de plataforma lee lo que la plataforma liquidó (`source`, `processorData` de `Payment`).
  // Al final y con IF NOT EXISTS para no mover las columnas que los INSERT de arriba llenan por posición.
  await client.query('ALTER TABLE pg_temp."Payment" ADD COLUMN IF NOT EXISTS "processorData" jsonb, ADD COLUMN IF NOT EXISTS source text')
  // hz:57ef22f9: «pagada pero abierta» deja fuera la cuenta de un encargo devuelta, así que lee `workOrderId`.
  await client.query('ALTER TABLE pg_temp."Order" ADD COLUMN IF NOT EXISTS "workOrderId" text')
})

afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK')
    await client.end()
  }
})

beforeEach(async () => {
  await client.query('SAVEPOINT watchdog_scenario')
  await client.query(
    `TRUNCATE ${Object.keys(tables)
      .map(table => `pg_temp."${table}"`)
      .join(', ')}`,
  )
  await client.query(`INSERT INTO pg_temp."Organization" VALUES ('org', 'Real organization')`)
  await client.query(`INSERT INTO pg_temp."Venue" VALUES ('venue', '0000 Watchdog legacy', 'watchdog-legacy', 'org')`)
})

afterEach(async () => {
  await client.query('ROLLBACK TO SAVEPOINT watchdog_scenario')
  await client.query('RELEASE SAVEPOINT watchdog_scenario')
})

async function seedOrder(options: { date?: string; tip?: number; status?: string; origin?: string; tracked?: boolean } = {}) {
  const { date = '2026-08-18 12:00:00', tip = 0, status = 'COMPLETED', origin = 'AVOQADO', tracked = true } = options
  await client.query(
    `INSERT INTO pg_temp."Order" VALUES
      ('order', 'venue', 'LEGACY-ORDER', 'TPV', $1, $2, 'PAID', 100, 0, 0, 0, $3::numeric, 100 + $3::numeric, 100 + $3::numeric,
       $4::timestamp, $4::timestamp, $4::timestamp)`,
    [origin, status, tip, date],
  )
  if (tracked) {
    await client.query(`INSERT INTO pg_temp."Product" VALUES ('product', 'venue', true, 'QUANTITY')`)
    await client.query(`INSERT INTO pg_temp."OrderItem" VALUES ('item', 'order', 'product')`)
  }
}

async function payment(options: { status?: string; origin?: string; amount?: number; tip?: number; type?: string } = {}) {
  const { status = 'COMPLETED', origin = 'AVOQADO', amount = 100, tip = 0, type = 'REGULAR' } = options
  await client.query(`INSERT INTO pg_temp."Payment" VALUES ('order', 'venue', $1, $2, $3, $4, $5)`, [amount, tip, status, type, origin])
}

async function movement(
  options: {
    raw?: boolean
    venue?: string
    reference?: string
    quantity?: number
    type?: string
    date?: string
    postingLine?: string
  } = {},
) {
  const {
    raw = false,
    venue = 'venue',
    reference = 'order',
    quantity = -1,
    type = raw ? 'USAGE' : 'SALE',
    date = '2026-08-18 12:00:01',
    postingLine = null,
  } = options
  if (raw) {
    await client.query(
      `INSERT INTO pg_temp."RawMaterialMovement" VALUES ($1, $2, $3, $4::numeric, 7, 7 + $4::numeric, $5, $6::timestamp)`,
      [venue, reference, type, quantity, postingLine, date],
    )
  } else {
    await client.query(`INSERT INTO pg_temp."Inventory" VALUES ('inventory', $1)`, [venue])
    await client.query(
      `INSERT INTO pg_temp."InventoryMovement" VALUES ('inventory', $1, $2, $3::numeric, 7, 7 + $3::numeric, $4, $5::timestamp)`,
      [reference, type, quantity, postingLine, date],
    )
  }
}

/**
 * El «ahora» de estas pruebas es el día de sus datos (18-ago). La ventana de alerta de 24 h (7bffb295) saca del detalle lo
 * viejo; con el reloj real, todas estas ventas contaban como viejas y el detalle salía vacío. Aquí se prueba la
 * CLASIFICACIÓN, no la ventana (ésa la cubre `tests/unit/jobs/money-integrity-watchdog.job.test.ts`).
 */
const AHORA_DE_LOS_DATOS = new Date('2026-08-19T00:00:00Z')

async function checks() {
  const { counts, details } = buildWatchdogSql(AHORA_DE_LOS_DATOS)
  const result = await client.query(details)
  const totals = await client.query(counts)
  for (const row of totals.rows) {
    expect(result.rows.filter(detail => detail.check === row.check)).toHaveLength(row.n)
  }
  return result.rows.map(row => row.check) as string[]
}

describe.each(['UTC', 'America/Mexico_City'])('historical watchdog SQL under %s', zone => {
  beforeEach(async () => {
    await client.query(`SELECT set_config('TimeZone', $1, true)`, [zone])
  })

  it.each([false, true])('classifies an old deduction as a visible historical notice (raw=%s)', async raw => {
    await seedOrder()
    await payment()
    await movement({ raw })
    expect(await checks()).toEqual([historical])
  })

  it('does not exempt a new missing posting merely because a stock movement exists', async () => {
    await seedOrder({ date: '2026-09-01 12:00:00' })
    await payment()
    await movement({ date: '2026-09-01 12:00:01' })
    expect(await checks()).toEqual([missing])
  })

  it.each([
    { venue: 'another-venue' },
    { raw: true, venue: 'another-venue' },
    { reference: 'another-order' },
    { quantity: 1 },
    { type: 'ADJUSTMENT' },
    { date: '2026-08-18 11:59:00' },
    { date: '2026-08-18 12:16:00' },
    { postingLine: 'modern-line' },
  ])('keeps the error when the movement is not evidence of this legacy sale: %j', async evidence => {
    await seedOrder()
    await payment()
    await movement(evidence)
    expect(await checks()).toEqual([missing])
  })

  it('keeps an old sale with no stock movements as an error', async () => {
    await seedOrder()
    await payment()
    expect(await checks()).toEqual([missing])
  })

  it('does not reclassify an old order that was changed after the historical window', async () => {
    await seedOrder()
    await payment()
    await movement()
    await client.query(`UPDATE pg_temp."Order" SET "updatedAt" = '2026-09-01 12:00:00'::timestamp`)
    expect(await checks()).toEqual([missing])
  })

  it('keeps overpayment visible on the same order as the historical notice', async () => {
    await seedOrder()
    await payment({ amount: 200 })
    await movement()
    expect(await checks()).toEqual(expect.arrayContaining([historical, 'SOBREPAGO']))
  })

  it('does not report a missing sale posting when one exists', async () => {
    await seedOrder()
    await payment()
    await client.query(`INSERT INTO pg_temp."InventoryPosting" VALUES ('order', 'venue', 'SALE')`)
    expect(await checks()).toEqual([])
  })

  it('recognizes a cancelled import whose payments are all imported and refunded', async () => {
    await seedOrder({ status: 'CANCELLED', origin: 'POS_SOFTRESTAURANT', tip: 500, tracked: false })
    await payment({ status: 'REFUNDED', origin: 'POS_SOFTRESTAURANT', tip: 500 })
    expect(await checks()).not.toContain('PROPINA NO CUADRA')
  })

  it.each([
    { orderStatus: 'COMPLETED', orderOrigin: 'POS_SOFTRESTAURANT', paymentStatus: 'REFUNDED', paymentOrigin: 'POS_SOFTRESTAURANT' },
    { orderStatus: 'CANCELLED', orderOrigin: 'AVOQADO', paymentStatus: 'REFUNDED', paymentOrigin: 'POS_SOFTRESTAURANT' },
    { orderStatus: 'CANCELLED', orderOrigin: 'POS_SOFTRESTAURANT', paymentStatus: 'FAILED', paymentOrigin: 'POS_SOFTRESTAURANT' },
    { orderStatus: 'CANCELLED', orderOrigin: 'POS_SOFTRESTAURANT', paymentStatus: 'REFUNDED', paymentOrigin: 'AVOQADO' },
  ])('preserves tip mismatches outside the proven import case: %j', async row => {
    await seedOrder({ status: row.orderStatus, origin: row.orderOrigin, tip: 500, tracked: false })
    await payment({ status: row.paymentStatus, origin: row.paymentOrigin, tip: 500 })
    expect(await checks()).toContain('PROPINA NO CUADRA')
  })

  // B2c F2 (ruling «pendiente 1 de F1»): desde B2/B2c la cabecera es Σ filas sin tope. Café $100 + pan $50, fijo $60 y la cortesía
  // del café ⇒ cabecera 160 sobre un subtotal de 150, total 0: legítimo. Sólo alarma lo que las filas no explican.
  async function cuentaRegaladaSobreUnFijo(filas: number[]) {
    await seedOrder({ tracked: false })
    await client.query(
      `UPDATE pg_temp."Order" SET subtotal = 150, "discountAmount" = 160, total = 0, "paidAmount" = 0, "paymentStatus" = 'PENDING'`,
    )
    for (const monto of filas) await client.query(`INSERT INTO pg_temp."OrderDiscount" VALUES ('order', $1::numeric)`, [monto])
  }

  it('🔴 F2: una cabecera mayor que el subtotal que sus filas explican (cortesía sobre un fijo: 60 + 100 = 160) NO alarma', async () => {
    await cuentaRegaladaSobreUnFijo([60, 100])
    expect(await checks()).not.toContain('DESCUENTO EXCEDE EL CONSUMO')
  })

  it('control — F2: la misma cabecera SIN filas (el daño viejo tipo M13) sí alarma', async () => {
    await cuentaRegaladaSobreUnFijo([])
    expect(await checks()).toContain('DESCUENTO EXCEDE EL CONSUMO')
  })

  it('control — F2: una cabecera que no cuadra con sus filas (160 contra 100) sí alarma', async () => {
    await cuentaRegaladaSobreUnFijo([100])
    expect(await checks()).toContain('DESCUENTO EXCEDE EL CONSUMO')
  })

  // hz:427d8cf9:D1: el descuento que se cobró ≠ el que se repartió entre los productos. Pesos en `monto`, centavos en `renglones`.
  async function cuentaConDescuento(subtotal: number, filas: Array<{ monto: number; reparto: unknown }>, status = 'COMPLETED') {
    await seedOrder({ tracked: false, status })
    const descuento = filas.reduce((s, f) => s + f.monto, 0)
    await client.query(
      `UPDATE pg_temp."Order" SET subtotal = $1::numeric, "discountAmount" = $2::numeric, total = GREATEST(0, $1::numeric - $2::numeric)`,
      [subtotal, descuento],
    )
    await client.query(`UPDATE pg_temp."Order" SET "paidAmount" = total`)
    await payment({ amount: Math.max(0, subtotal - descuento) })
    for (const f of filas)
      await client.query(`INSERT INTO pg_temp."OrderDiscount" VALUES ('order', $1::numeric, $2::jsonb)`, [
        f.monto,
        JSON.stringify(f.reparto),
      ])
  }
  const reparte = (renglones: Record<string, unknown>) => ({ v: 1, alcance: 'CUENTA', renglones })
  const MAL_REPARTIDO = 'DESCUENTO MAL REPARTIDO'

  it.each([
    ['guarda $20 y repartió $19.99', 100, [{ monto: 20, reparto: reparte({ a: 1000, b: 999 }) }]],
    ['guarda $20 y no repartió nada', 100, [{ monto: 20, reparto: reparte({}) }]],
    ['repartió un centavo de más', 100, [{ monto: 20, reparto: reparte({ a: 2001 }) }]],
    ['topado a la cuenta, y aun así reparte menos que la cuenta', 50, [{ monto: 80, reparto: reparte({ a: 3000 }) }]],
  ])('🔴 el descuento cobrado no es el repartido: %s', async (_caso, subtotal, filas) => {
    await cuentaConDescuento(subtotal, filas)
    expect(await checks()).toEqual([MAL_REPARTIDO])
  })

  it.each([
    ['cuadra al centavo', 100, [{ monto: 20, reparto: reparte({ a: 1001, b: 999 }) }]],
    [
      'dos descuentos que cuadran juntos',
      100,
      [
        { monto: 20, reparto: reparte({ a: 2000 }) },
        { monto: 7.35, reparto: reparte({ b: 735 }) },
      ],
    ],
    // Anularon un producto: el fijo conserva sus $80, la cuenta vale $50 y reparte $50. El cliente paga $0, lo correcto.
    ['un fijo mayor que lo que quedó en la cuenta', 50, [{ monto: 80, reparto: reparte({ a: 5000 }) }]],
    ['una fila de antes, sin reparto', 100, [{ monto: 20, reparto: null }]],
    ['un reparto que no se puede leer', 100, [{ monto: 20, reparto: { v: 1, renglones: 'x' } }]],
    ['un renglón que no es número', 100, [{ monto: 20, reparto: reparte({ a: 'x' }) }]],
  ])('no grita si al cliente se le cobró bien: %s', async (_caso, subtotal, filas) => {
    await cuentaConDescuento(subtotal, filas)
    expect(await checks()).toEqual([])
  })

  it('una cuenta cancelada no cobró nada: no se revisa su reparto', async () => {
    await cuentaConDescuento(100, [{ monto: 20, reparto: reparte({}) }], 'CANCELLED')
    expect(await checks()).not.toContain(MAL_REPARTIDO)
  })

  it('does not hide a tip mismatch when an imported refund coexists with a completed payment', async () => {
    await seedOrder({ status: 'CANCELLED', origin: 'POS_SOFTRESTAURANT', tip: 500, tracked: false })
    await payment({ status: 'REFUNDED', origin: 'POS_SOFTRESTAURANT', tip: 500 })
    await payment()
    expect(await checks()).toContain('PROPINA NO CUADRA')
  })

  it('🔴 un negocio demo (LIVE_DEMO) con la MISMA propina descuadrada no suena, aunque se llame normal (1-nov)', async () => {
    await client.query(`UPDATE pg_temp."Venue" SET status = 'LIVE_DEMO', name = 'Café Tostado', slug = 'cafe-tostado'`)
    await seedOrder({ status: 'CANCELLED', origin: 'POS_SOFTRESTAURANT', tip: 500, tracked: false })
    await payment({ status: 'REFUNDED', origin: 'POS_SOFTRESTAURANT', tip: 500 })
    await payment()
    expect(await checks()).toEqual([])
  })
})
