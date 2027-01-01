import '../../__helpers__/integration-setup'
import { Client } from 'pg'
import { buildWatchdogSql, TRIAGED_AWAITING_THIRD_PARTY } from '@/jobs/money-integrity-watchdog.job'

/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): la consulta que dice qué problemas del vigilante abren un caso y cuáles ponen al
 * día el que ya está abierto. Corre el SQL de producción contra tablas temporales de la sesión (mismo patrón que
 * `money-watchdog-legacy`): no toca tablas reales y el ROLLBACK lo borra todo aunque una prueba falle.
 */
const tables = {
  Organization: 'id text, name text',
  Venue: `id text, name text, slug text, "organizationId" text, timezone text, status text NOT NULL DEFAULT 'ACTIVE'`,
  Order: `id text, "venueId" text, "orderNumber" text, source text, "originSystem" text,
    status text, "paymentStatus" text, subtotal numeric, "discountAmount" numeric,
    "serviceChargeAmount" numeric, "taxAmount" numeric, "tipAmount" numeric,
    total numeric, "paidAmount" numeric, "createdAt" timestamp, "updatedAt" timestamp, "completedAt" timestamp,
    "providerAcceptedAt" timestamp, "scheduledFor" timestamp, "remainingBalance" numeric DEFAULT 0`,
  KdsOrder: 'id text, "orderId" text, "venueId" text, status text',
  Payment:
    'id text, "orderId" text, "venueId" text, amount numeric, "tipAmount" numeric, status text, type text, "originSystem" text, "createdAt" timestamp, "reopenedAmount" numeric, "processorData" jsonb',
  OrderItem: 'id text, "orderId" text, "productId" text, "areaTicketLineId" text, "releasedAreaTicketLineId" text',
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
  MoneyAnomaly: `id text, "detectedAt" timestamp DEFAULT now(), category text, "stripeEventId" text,
    "expectedState" jsonb, "observedState" jsonb, "resolvedAt" timestamp, amount numeric(12,2)`,
}

/** El «ahora» de la corrida: el día siguiente a los datos. La consulta de casos NO usa la ventana de 24 h. */
const AHORA = new Date('2026-12-09T18:17:00Z')
const HOY = '2026-12-09 12:00:00'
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
  await client.query('SAVEPOINT casos_scenario')
  await client.query(
    `TRUNCATE ${Object.keys(tables)
      .map(table => `pg_temp."${table}"`)
      .join(', ')}`,
  )
  await client.query(`INSERT INTO pg_temp."Organization" VALUES ('org', 'Real organization')`)
  await client.query(`INSERT INTO pg_temp."Venue" VALUES ('venue', 'Sucursal de prueba', 'sucursal-prueba', 'org')`)
})

afterEach(async () => {
  await client.query('ROLLBACK TO SAVEPOINT casos_scenario')
  await client.query('RELEASE SAVEPOINT casos_scenario')
})

/** Una cuenta de $100 cerrada, sin inventario que descontar: sólo la regla que la prueba provoque puede sonar. */
async function cuenta(id = 'order', creada = HOY) {
  await client.query(
    `INSERT INTO pg_temp."Order" VALUES
      ($1, 'venue', 'ORD-1', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 100, 0, 0, 0, 0, 100, 100,
       $2::timestamp, $2::timestamp, $2::timestamp)`,
    [id, creada],
  )
}

async function cobro(id: string, amount: number, creado = HOY, orderId = 'order') {
  await client.query(`INSERT INTO pg_temp."Payment" VALUES ($1, $2, 'venue', $3, 0, 'COMPLETED', 'REGULAR', 'AVOQADO', $4::timestamp)`, [
    id,
    orderId,
    amount,
    creado,
  ])
}

async function caso(o: {
  id: string
  llave: string
  monto: number
  cobro: string
  detalle?: string
  cerrado?: boolean
  categoria?: string
  orden?: string
}) {
  await client.query(
    `INSERT INTO pg_temp."MoneyAnomaly" (id, category, "stripeEventId", "expectedState", "observedState", "resolvedAt", amount)
     VALUES ($1, $7, $2, jsonb_build_object('orderId', $8::text), jsonb_build_object('detalle', $3::text, 'ultimoCobro', $4::text),
             $5::timestamp, $6)`,
    [
      o.id,
      o.llave,
      o.detalle ?? 'otro',
      o.cobro,
      o.cerrado ? HOY : null,
      o.monto,
      o.categoria ?? 'WATCHDOG_OVERPAYMENT',
      o.orden ?? 'order',
    ],
  )
}

async function casos() {
  const { casos: sql } = buildWatchdogSql(AHORA)
  return (await client.query(sql)).rows
}

describe.each(['UTC', 'America/Mexico_City'])('casos del vigilante bajo %s', zone => {
  beforeEach(async () => {
    await client.query(`SELECT set_config('TimeZone', $1, true)`, [zone])
  })

  // hz:57ef22f9: el encargo cancelado con todo de regreso queda en $0 y `REFUNDED`; sus cobros «cubren» $0 y no es una venta sin cerrar.
  it('a work order account refunded down to $0 opens no case; the same account without a work order still does', async () => {
    await cuenta()
    await cobro('p1', 100)
    await client.query(
      `INSERT INTO pg_temp."Payment" VALUES ('r1', 'order', 'venue', -100, 0, 'COMPLETED', 'REFUND', 'AVOQADO', $1::timestamp, 100)`,
      [HOY],
    )
    await client.query(`UPDATE pg_temp."Order" SET status = 'CONFIRMED', "paymentStatus" = 'REFUNDED', subtotal = 0, total = 0`)
    expect(await casos()).toEqual([expect.objectContaining({ check: 'PAGADA PERO ABIERTA', order_id: 'order' })])
    await client.query(`UPDATE pg_temp."Order" SET "workOrderId" = 'encargo'`)
    expect(await casos()).toEqual([])
  })

  it('sobrepago opens one row with venue_id and monto 50.00', async () => {
    await cuenta()
    await cobro('p1', 150)
    const filas = await casos()
    expect(filas).toEqual([
      expect.objectContaining({
        check: 'SOBREPAGO',
        category: 'WATCHDOG_OVERPAYMENT',
        venue: 'Sucursal de prueba',
        venue_id: 'venue',
        order_id: 'order',
        order_number: 'ORD-1',
        monto: '50.00',
        ultimo_cobro: 'p1',
        llave: 'vigilante:order:p1',
        caso_abierto: null,
      }),
    ])
    expect(filas[0].detalle).toContain('exceso=50.00')
  })

  // hz:80ad6cb1:D2 (founder 14-dic «A»): un solo dueño del «Cobro de más». La regla mira también las cuentas con devolución, con la
  // MISMA cuenta del SERVIDOR (`summarizeRefunds`): lo cobrado menos lo que una devolución de abono volvió a deber (`reopenedAmount`).
  describe('con devoluciones (la misma regla del SERVIDOR)', () => {
    async function devolucion(id: string, amount: number, reabierto: number | null, creado = HOY, processorData: object | null = null) {
      await client.query(
        `INSERT INTO pg_temp."Payment" VALUES ($1, 'order', 'venue', $2, 0, 'COMPLETED', 'REFUND', 'AVOQADO', $3::timestamp, $4, $5::jsonb)`,
        [id, -Math.abs(amount), creado, reabierto, processorData && JSON.stringify(processorData)],
      )
    }

    it('abono de $50 devuelto (vuelve a deberse) y la cuenta cobrada completa: no es cobro de más', async () => {
      await cuenta()
      await cobro('p1', 50, '2026-12-09 10:00:00')
      await devolucion('r1', 50, 50, '2026-12-09 10:30:00')
      await cobro('p2', 100, '2026-12-09 11:00:00')
      expect(await casos()).toEqual([])
    })

    it('el mismo, con un cobro de $50 que la cola sube tarde: abre «Cobro de más» por $50 con lo reabierto en el detalle', async () => {
      await cuenta()
      await cobro('p1', 50, '2026-12-09 10:00:00')
      await devolucion('r1', 50, 50, '2026-12-09 10:30:00')
      await cobro('p2', 100, '2026-12-09 11:00:00')
      await cobro('p3', 50, '2026-12-09 11:05:00')
      const filas = await casos()
      expect(filas).toEqual([
        expect.objectContaining({
          check: 'SOBREPAGO',
          monto: '50.00',
          ultimo_cobro: 'p3',
          llave: 'vigilante:order:p3',
        }),
      ])
      expect(filas[0].detalle).toBe('cobrado=200.00 menos_devuelto=50.00 cuenta=100.00 exceso=50.00 cobros=3')
    })

    it('cuenta pagada y devuelta completa sin reabrir: no es cobro de más', async () => {
      await cuenta()
      await cobro('p1', 100)
      await devolucion('r1', 100, null, '2026-12-09 13:00:00')
      expect(await casos()).toEqual([])
    })

    // Costo aceptado (direccion.md, parada 4): el exceso devuelto con una devolución normal sigue saliendo; quien lo revisa lo
    // cierra «Devuelto». Es un caso de más, nunca uno perdido.
    it('$30 de más devueltos con una devolución normal (no reabre): el caso sí sale, por $30, y su detalle dice lo devuelto', async () => {
      await cuenta()
      await cobro('p1', 130)
      await devolucion('r1', 30, null, '2026-12-09 13:00:00')
      expect(await casos()).toEqual([
        expect.objectContaining({
          check: 'SOBREPAGO',
          monto: '30.00',
          detalle: 'cobrado=130.00 cuenta=100.00 exceso=30.00 cobros=1 otras_devoluciones=30.00',
        }),
      ])
    })

    // Codex c-r12 #1: la app de reparto quita un artículo, baja el total de la cuenta (reprecio) y deja su ajuste como REFUND
    // `PROVIDER_ADJUSTMENT` sin `reopenedAmount`. Ese ajuste resta completo: cobrado $145 − $45 contra una cuenta de $100.
    it('ajuste de la app de reparto que bajó el total: no es cobro de más', async () => {
      await cuenta()
      await cobro('p1', 145)
      await devolucion('r1', 45, null, '2026-12-09 13:00:00', { provenance: 'PROVIDER_ADJUSTMENT' })
      expect(await casos()).toEqual([])
    })

    // Un caso ya abierto se pone al día solo cuando la cajera devuelve: quien lo revisa ve que el dinero ya volvió.
    it('un caso abierto se pone al día con la devolución que entró después', async () => {
      await cuenta()
      await cobro('p1', 130)
      const [fila] = await casos()
      await caso({ id: 'm1', llave: fila.llave, monto: 30, cobro: 'p1', detalle: fila.detalle })
      expect(await casos()).toEqual([])
      await devolucion('r1', 30, null, '2026-12-09 13:00:00')
      expect(await casos()).toEqual([
        expect.objectContaining({ caso_abierto: 'm1', monto: '30.00', detalle: expect.stringContaining('otras_devoluciones=30.00') }),
      ])
    })
  })

  it('existing key excluded: an open case with the same evidence is not touched again', async () => {
    await cuenta()
    await cobro('p1', 150)
    const [fila] = await casos()
    await caso({ id: 'm1', llave: fila.llave, monto: 50, cobro: 'p1', detalle: fila.detalle })
    expect(await casos()).toEqual([])
  })

  it('closed case is not reopened', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    expect(await casos()).toEqual([])
  })

  // Codex r3 #3: el excedente es acumulado ($80); los $50 ya los atendió una persona. El caso nuevo lleva sólo lo que falta.
  it('new payment on an explained order opens a new case for what was NOT attended yet (amount 30.00, yaAtendido 50.00)', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    await cobro('p2', 30, '2026-12-09 13:00:00')
    expect(await casos()).toEqual([
      expect.objectContaining({
        llave: 'vigilante:order:p2',
        ultimo_cobro: 'p2',
        monto: '30.00',
        ya_atendido: '50.00',
        caso_abierto: null,
      }),
    ])
  })

  it('excess unchanged after the close → nothing (a $0 payment changes the key, not the money)', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    await cobro('p2', 0, '2026-12-09 13:00:00')
    expect(await casos()).toEqual([])
  })

  it('an open successor case is kept up to date with the NET amount', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm0', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    await cobro('p2', 30, '2026-12-09 13:00:00')
    await caso({ id: 'm1', llave: 'vigilante:order:p2', monto: 30, cobro: 'p2' })
    await cobro('p3', 20, '2026-12-09 14:00:00')
    expect(await casos()).toEqual([
      expect.objectContaining({ caso_abierto: 'm1', llave_abierta: 'vigilante:order:p2', monto: '50.00', ya_atendido: '50.00' }),
    ])
  })

  it('only the overpayment discounts what was attended (another rule keeps its full amount)', async () => {
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('neg', 'venue', 'N', 'TPV', 'AVOQADO', 'PENDING', 'PENDING', 100, 0, 0, 0, 0, -30, 0, $1, $1, NULL)`,
      [HOY],
    )
    await caso({
      id: 'mn',
      llave: 'vigilante:neg:sin-cobro',
      monto: 30,
      cobro: 'sin-cobro',
      cerrado: true,
      categoria: 'WATCHDOG_NEGATIVE_TOTAL',
      orden: 'neg',
    })
    await cobro('pn', 10, HOY, 'neg')
    const filas = (await casos()).filter(f => f.check === 'TOTAL NEGATIVO')
    expect(filas).toEqual([expect.objectContaining({ llave: 'vigilante:neg:pn', monto: '30.00', ya_atendido: null })])
  })

  it.each([
    ['declined', 'FAILED', 'REGULAR'],
    ['pending', 'PENDING', 'REGULAR'],
    ['type NULL but declined', 'FAILED', null],
  ])('a %s attempt after the case was explained does not open a new case (latest COMPLETED payment only)', async (_, status, type) => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    await client.query(`INSERT INTO pg_temp."Payment" VALUES ('p2', 'order', 'venue', 30, 0, $1, $2, 'AVOQADO', '2026-12-09 13:00:00')`, [
      status,
      type,
    ])
    expect(await casos()).toEqual([])
  })

  it('a completed payment with type NULL is not a charge for the key either (same definition as SOBREPAGO)', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1', cerrado: true })
    await client.query(
      `INSERT INTO pg_temp."Payment" VALUES ('p2', 'order', 'venue', 30, 0, 'COMPLETED', NULL, 'AVOQADO', '2026-12-09 13:00:00')`,
    )
    // SOBREPAGO no suma ese cobro (`type <> 'REFUND'` deja fuera el NULL): el exceso sigue en 50 y no nace un caso igual.
    expect(await casos()).toEqual([])
  })

  it('an order with only declined attempts is «sin-cobro»', async () => {
    // Cerrada con mercancía que descuenta y sin vale (ORDEN SIN VALE DE INVENTARIO), con un solo intento rechazado.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('sinvale', 'venue', 'S', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 90, 0, 0, 0, 0, 90, 90, $1, $1, $1)`,
      [HOY],
    )
    await client.query(`INSERT INTO pg_temp."Product" VALUES ('product', 'venue', true, 'QUANTITY')`)
    await client.query(`INSERT INTO pg_temp."OrderItem" VALUES ('item', 'sinvale', 'product')`)
    await client.query(`INSERT INTO pg_temp."Payment" VALUES ('px', 'sinvale', 'venue', 90, 0, 'FAILED', 'REGULAR', 'AVOQADO', $1)`, [HOY])
    expect(await casos()).toEqual([
      expect.objectContaining({ order_id: 'sinvale', ultimo_cobro: 'sin-cobro', llave: 'vigilante:sinvale:sin-cobro' }),
    ])
  })

  it('an open case gets the new evidence (same case, new amount and key), it is not duplicated', async () => {
    await cuenta()
    await cobro('p1', 150)
    await caso({ id: 'm1', llave: 'vigilante:order:p1', monto: 50, cobro: 'p1' })
    await cobro('p2', 30, '2026-12-09 13:00:00')
    expect(await casos()).toEqual([
      expect.objectContaining({ caso_abierto: 'm1', llave: 'vigilante:order:p2', ultimo_cobro: 'p2', monto: '80.00' }),
    ])
  })

  it('an open case whose amount changed without a new payment is put up to date', async () => {
    await cuenta()
    await cobro('p1', 150)
    const [fila] = await casos()
    await caso({ id: 'm1', llave: fila.llave, monto: 40, cobro: 'p1', detalle: fila.detalle })
    expect(await casos()).toEqual([expect.objectContaining({ caso_abierto: 'm1', monto: '50.00', llave: 'vigilante:order:p1' })])
  })

  it('triaged and legacy excluded', async () => {
    const [triada] = Object.keys(TRIAGED_AWAITING_THIRD_PARTY)
    await cuenta(triada)
    await cobro('p1', 150, HOY, triada)
    // Venta vieja con su deducción antigua: el aviso histórico de inventario (va en el detalle, no es un caso).
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('legacy', 'venue', 'ORD-2', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 100, 0, 0, 0, 0, 100, 100,
         '2026-08-18 12:00:00', '2026-08-18 12:00:00', '2026-08-18 12:00:00')`,
    )
    await cobro('p2', 100, '2026-08-18 12:00:00', 'legacy')
    await client.query(`INSERT INTO pg_temp."Product" VALUES ('product', 'venue', true, 'QUANTITY')`)
    await client.query(`INSERT INTO pg_temp."OrderItem" VALUES ('item', 'legacy', 'product')`)
    await client.query(`INSERT INTO pg_temp."Inventory" VALUES ('inventory', 'venue')`)
    await client.query(
      `INSERT INTO pg_temp."InventoryMovement" VALUES ('inventory', 'legacy', 'SALE', -1, 7, 6, NULL, '2026-08-18 12:00:01')`,
    )
    const { details } = buildWatchdogSql(AHORA)
    // El detalle (las alertas) sí las trae: la triada se descarta en JS y el aviso histórico va como WARN.
    const detalle = (await client.query(details)).rows.map(r => r.check)
    expect(detalle.sort()).toEqual(['SOBREPAGO', 'VALE HISTÓRICO AUSENTE CON MOVIMIENTOS'])
    expect(await casos()).toEqual([])
  })

  it('30-day-old violation included (the alert window does not apply to cases)', async () => {
    await cuenta('order', '2026-11-09 12:00:00')
    await cobro('p1', 150, '2026-11-09 12:00:00')
    const { details } = buildWatchdogSql(AHORA)
    expect((await client.query(details)).rows).toEqual([])
    expect(await casos()).toEqual([expect.objectContaining({ order_id: 'order', category: 'WATCHDOG_OVERPAYMENT' })])
  })

  it('every branch of the CTE carries venue_id and its amount (the 8 rules)', async () => {
    // TOTAL NEGATIVO + DESCUENTO EXCEDE: subtotal 100, descuento 130, total −30, sin filas de descuento que lo expliquen.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('neg', 'venue', 'N', 'TPV', 'AVOQADO', 'PENDING', 'PENDING', 100, 130, 0, 0, 0, -30, 0, $1, $1, NULL)`,
      [HOY],
    )
    // PROPINA NO CUADRA: la orden dice 10 de propina y su cobro 4.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('tip', 'venue', 'T', 'TPV', 'AVOQADO', 'PENDING', 'PENDING', 100, 0, 0, 0, 10, 110, 0, $1, $1, NULL)`,
      [HOY],
    )
    await client.query(`INSERT INTO pg_temp."Payment" VALUES ('pt', 'tip', 'venue', 50, 4, 'COMPLETED', 'REGULAR', 'AVOQADO', $1)`, [HOY])
    // ORDEN PAGADA SIN COBRO: PAID con 70 y ningún cobro.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('huerfana', 'venue', 'H', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 70, 0, 0, 0, 0, 70, 70, $1, $1, $1)`,
      [HOY],
    )
    // PAGADA PERO ABIERTA: abierta, con 120 cobrados que cubren su cuenta de 120.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('abierta', 'venue', 'A', 'TPV', 'AVOQADO', 'PENDING', 'PENDING', 120, 0, 0, 0, 0, 120, 0, $1, $1, NULL)`,
      [HOY],
    )
    await cobro('pa', 120, HOY, 'abierta')
    // DESCUENTO MAL REPARTIDO: rebajó $20 y sólo repartió $19.99 entre sus productos.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('reparto', 'venue', 'R', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 100, 20, 0, 0, 0, 80, 80, $1, $1, $1)`,
      [HOY],
    )
    await cobro('pr', 80, HOY, 'reparto')
    await client.query(
      `INSERT INTO pg_temp."OrderDiscount" VALUES ('reparto', 20, '{"v":1,"alcance":"CUENTA","renglones":{"a":1000,"b":999}}')`,
    )
    // ORDEN SIN VALE DE INVENTARIO: cerrada, con mercancía que descuenta y sin vale.
    await client.query(
      `INSERT INTO pg_temp."Order" VALUES
        ('sinvale', 'venue', 'S', 'TPV', 'AVOQADO', 'COMPLETED', 'PAID', 90, 0, 0, 0, 0, 90, 90, $1, $1, $1)`,
      [HOY],
    )
    await cobro('ps', 90, HOY, 'sinvale')
    await client.query(`INSERT INTO pg_temp."Product" VALUES ('product', 'venue', true, 'QUANTITY')`)
    await client.query(`INSERT INTO pg_temp."OrderItem" VALUES ('item', 'sinvale', 'product')`)

    const porRegla = Object.fromEntries((await casos()).map(r => [`${r.check}:${r.order_id}`, r]))
    expect(Object.keys(porRegla).sort()).toEqual(
      [
        'DESCUENTO EXCEDE EL CONSUMO:neg',
        'DESCUENTO MAL REPARTIDO:reparto',
        'ORDEN PAGADA SIN COBRO:huerfana',
        'ORDEN SIN VALE DE INVENTARIO:sinvale',
        'PAGADA PERO ABIERTA:abierta',
        'PROPINA NO CUADRA:tip',
        'TOTAL NEGATIVO:neg',
      ].sort(),
    )
    expect(porRegla['TOTAL NEGATIVO:neg']).toMatchObject({ venue_id: 'venue', monto: '30.00', category: 'WATCHDOG_NEGATIVE_TOTAL' })
    expect(porRegla['DESCUENTO EXCEDE EL CONSUMO:neg']).toMatchObject({ monto: '30.00', category: 'WATCHDOG_DISCOUNT_EXCEEDS' })
    expect(porRegla['DESCUENTO MAL REPARTIDO:reparto']).toMatchObject({
      monto: '0.01',
      category: 'WATCHDOG_DISCOUNT_SPLIT',
      detalle: 'rebajado=20 repartido=19.99 subtotal=100 total=80',
    })
    expect(porRegla['PROPINA NO CUADRA:tip']).toMatchObject({ monto: '6.00', category: 'WATCHDOG_TIP_MISMATCH' })
    expect(porRegla['ORDEN PAGADA SIN COBRO:huerfana']).toMatchObject({
      monto: '70.00',
      ultimo_cobro: 'sin-cobro',
      llave: 'vigilante:huerfana:sin-cobro',
      category: 'WATCHDOG_PAID_WITHOUT_PAYMENT',
    })
    expect(porRegla['PAGADA PERO ABIERTA:abierta']).toMatchObject({ monto: '120.00', category: 'WATCHDOG_PAID_BUT_OPEN' })
    expect(porRegla['ORDEN SIN VALE DE INVENTARIO:sinvale']).toMatchObject({
      monto: '90.00',
      category: 'WATCHDOG_MISSING_INVENTORY_POSTING',
    })
  })
})
