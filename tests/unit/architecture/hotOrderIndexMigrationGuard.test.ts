import fs from 'node:fs'
import path from 'node:path'

describe('migrations on the hot Order table', () => {
  it('builds the loyalty pending index concurrently in a standalone migration', () => {
    const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations')
    const matches = fs
      .readdirSync(migrationsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => ({ directory: entry.name, sql: fs.readFileSync(path.join(migrationsRoot, entry.name, 'migration.sql'), 'utf8') }))
      .filter(({ sql }) => sql.includes('Order_loyalty_pending_idx'))

    expect(matches).toHaveLength(1)
    expect(matches[0].sql).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_loyalty_pending_idx"/)
    expect(matches[0].sql.match(/;\s*(?:--[^\n]*\s*)?/g)).toHaveLength(1)
  })

  // KDS de Uber (tarea 15): KdsOrder se escribe en cada comanda y Order en cada cobro.
  it.each([
    'KdsOrder_orderId_idx',
    'KdsOrder_delivery_done_updatedAt_idx',
    'Order_deliveryOpInFlightAt_pending_idx',
    // Revisión final (I-1): órdenes con la reconciliación bloqueada.
    'Order_deliveryReconcileBlocked_idx',
    // Shake al salir (hz:a5bfc2b4:D1): lo que cada clienta apuntó, en «Mi cuenta».
    'OnlineOrderGuardado_customerId_salida_idx',
    // Encargos, 1a-2: las cuentas de un encargo, y una sola sin cerrar (única: sin IF NOT EXISTS, que daría por buena una copia inválida).
    'Order_workOrderId_idx',
    'Order_workOrder_sin_cerrar_key',
  ])('builds %s concurrently in a standalone migration', name => {
    const migrationsRoot = path.resolve(process.cwd(), 'prisma/migrations')
    const matches = fs
      .readdirSync(migrationsRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => fs.readFileSync(path.join(migrationsRoot, entry.name, 'migration.sql'), 'utf8'))
      .filter(sql => sql.includes(`"${name}"`))

    expect(matches).toHaveLength(1)
    const crea = name.endsWith('_key') ? 'CREATE UNIQUE INDEX CONCURRENTLY' : 'CREATE INDEX CONCURRENTLY IF NOT EXISTS'
    expect(matches[0]).toContain(`${crea} "${name}"`)
    expect(matches[0].replace(/--[^\n]*/g, '').match(/;/g)).toHaveLength(1)
  })
})
