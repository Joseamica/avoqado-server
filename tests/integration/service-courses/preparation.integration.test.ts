import { randomUUID } from 'crypto'

const testUrl = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1', '[::1]'].includes(testUrl.hostname) ||
  !/^\/avoqado_h1a_test_\d+(?:_\d+)?$/.test(testUrl.pathname) ||
  process.env.DATABASE_URL !== process.env.TEST_DATABASE_URL
) {
  throw new Error('Esta suite requiere una base local desechable propia')
}
const prisma = (require('@/utils/prismaClient') as typeof import('@/utils/prismaClient')).default
const { applyKitchenPreparation, listKitchenPreparation } =
  require('@/services/kds/kitchenPreparation.service') as typeof import('@/services/kds/kitchenPreparation.service')
const { initialPreparation } = require('@/services/kds/kitchenPreparation') as typeof import('@/services/kds/kitchenPreparation')
const { processIntents } = require('@/services/mobile/sync.mobile.service') as typeof import('@/services/mobile/sync.mobile.service')
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

let venueId: string
let staffId: string
let stations: string[]
beforeAll(async () => {
  const org = await prisma.organization.create({
    data: { name: 'FULLTEST-Preparación', email: `${randomUUID()}@example.test`, phone: '5500000000' },
  })
  venueId = (await prisma.venue.create({ data: { organizationId: org.id, name: 'FULLTEST-Cocina', slug: randomUUID(), status: 'ACTIVE' } }))
    .id
  staffId = (await prisma.staff.create({ data: { email: `${randomUUID()}@example.test`, firstName: 'FULLTEST', lastName: 'Mesero' } })).id
  const feature = await prisma.feature.upsert({
    where: { code: 'PLAN_PRO' },
    update: {},
    create: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 0 },
  })
  await prisma.venueFeature.create({ data: { venueId, featureId: feature.id, monthlyPrice: 0 } })
  stations = await Promise.all(
    ['Barra', 'Cocina'].map(async name => (await prisma.printStation.create({ data: { venueId, name: 'FULLTEST-' + name } })).id),
  )
})

async function fixture(stationCount = 1) {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      paidAmount: 99,
      subtotal: 99,
      taxAmount: 0,
      total: 99,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
  })
  const productRef = randomUUID()
  const tickets = await Promise.all(
    stations.slice(0, stationCount).map(stationId =>
      prisma.kdsOrder.create({
        data: {
          venueId,
          orderId: order.id,
          orderNumber: order.orderNumber,
          printStationId: stationId,
          sourceKey: `round:${randomUUID()}:${stationId}`,
          preparationVersion: 1,
          items: {
            create: {
              productName: 'FULLTEST-Postre',
              quantity: 2,
              orderItemId: productRef,
              externalLineId: randomUUID(),
              modifiers: '["Sin azúcar"]',
              orderPromotionId: 'FULLTEST-combo-instance',
              serviceCourse: { id: 'dessert', label: 'Con el postre', kind: 'STANDARD', preparationVersion: 1, sortOrder: 3 },
              preparation: initialPreparation(2, 'STANDARD'),
            },
          },
        },
        include: { items: true },
      }),
    ),
  )
  const rows = tickets.flatMap(t => t.items)
  const act = async (action: string, quantity: number, reason?: string) => {
    const current = await prisma.kdsOrderItem.findMany({ where: { id: { in: rows.map(r => r.id) } }, orderBy: { id: 'asc' }, take: 2 })
    return applyKitchenPreparation(
      venueId,
      order.id,
      { action, reason, items: current.map(row => ({ id: row.id, expectedRevision: row.preparationRevision, quantity })) },
      staffId,
    )
  }
  return { order, rows, act }
}

test('paid sales retain held products through partial preparation and delivery at every station', async () => {
  const { order, rows, act } = await fixture(2)
  await expect(act('START', 1)).rejects.toMatchObject({ statusCode: 409 })
  await act('RELEASE', 1)
  await act('START', 1)
  const before = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  await applyKitchenPreparation(
    venueId,
    order.id,
    { action: 'READY', items: [{ id: before.id, expectedRevision: before.preparationRevision, quantity: 1 }] },
    staffId,
  )
  await expect(act('DELIVER', 1)).rejects.toMatchObject({ statusCode: 409 })
  const other = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[1].id } })
  await applyKitchenPreparation(
    venueId,
    order.id,
    { action: 'READY', items: [{ id: other.id, expectedRevision: other.preparationRevision, quantity: 1 }] },
    staffId,
  )
  await act('DELIVER', 1)
  const page = await listKitchenPreparation(venueId, { orderId: order.id })
  expect(page.items).toHaveLength(2)
  expect(
    page.items.every(row => row.stationCount === 2 && (row.preparation as any).HELD === 1 && (row.preparation as any).DELIVERED === 1),
  ).toBe(true)
  expect(await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({
    status: 'COMPLETED',
    paidAmount: expect.anything(),
  })
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).total)).toBe(99)
  expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(0)
})

test('concurrent release from the same revision has exactly one winner and one audit', async () => {
  const { order, rows } = await fixture()
  const command = { action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] }
  const outcomes = await Promise.allSettled([
    applyKitchenPreparation(venueId, order.id, command, staffId),
    applyKitchenPreparation(venueId, order.id, command, staffId),
  ])
  expect(outcomes.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  expect(outcomes.filter(r => r.status === 'rejected')).toHaveLength(1)
  const saved = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  expect(saved).toMatchObject({ preparationRevision: 1, preparation: { HELD: 1, PENDING: 1 } })
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
})

// QA del conjunto (Flautas, 20-nov): la caja y la cocina liberan el MISMO tiempo con ~300 ms; el resultado es el que las dos querían.
test('dos liberaciones del producto completo con la misma revisión: las dos responden bien, una sola liberación en la bitácora', async () => {
  const { order, rows } = await fixture()
  const command = { action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 2 }] }
  const first = await applyKitchenPreparation(venueId, order.id, command, staffId)
  const second = await applyKitchenPreparation(venueId, order.id, command, staffId)
  const saved = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  expect(saved).toMatchObject({ preparationRevision: 1, preparation: { HELD: 0, PENDING: 2 } })
  // Mismo cuerpo que un éxito normal, con el estado actual, y `yaAplicada` para no volver a imprimir el papel (Codex r5 #4).
  expect(second).toEqual({ ...first, items: first.items.map(i => ({ ...i, yaAplicada: true })) })
  expect(first.items[0]).not.toHaveProperty('yaAplicada')
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
})

test('por la cola, la segunda liberación igual queda confirmada (ACK), no rechazada', async () => {
  const { order, rows } = await fixture()
  const intent = (deviceId: string) => ({
    venueId,
    staffId,
    deviceId,
    authorizeIntent: () => true,
    intents: [
      {
        id: randomUUID(),
        seq: 1,
        type: 'KDS_ITEM_PROGRESS' as const,
        staffId,
        payload: { orderId: order.id, action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 2 }] },
      },
    ],
  })
  const caja = await processIntents(intent(`FULLTEST-caja-${randomUUID()}`))
  const cocina = await processIntents(intent(`FULLTEST-cocina-${randomUUID()}`))
  expect(caja[0].status).toBe('ACKED')
  expect(cocina[0]).toMatchObject({ status: 'ACKED', result: { items: [{ id: rows[0].id, preparationRevision: 1 }] } })
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
})

test('«Marcar listo» repetido sobre lo que otro aparato ya marcó listo responde bien y no cambia nada', async () => {
  const { order, rows, act } = await fixture()
  await act('RELEASE', 2)
  await act('START', 2)
  const { preparationRevision } = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  const command = { action: 'READY', items: [{ id: rows[0].id, expectedRevision: preparationRevision, quantity: 2 }] }
  await applyKitchenPreparation(venueId, order.id, command, staffId)
  await expect(applyKitchenPreparation(venueId, order.id, command, staffId)).resolves.toMatchObject({
    items: [{ id: rows[0].id, preparationRevision: preparationRevision + 1, preparation: { READY: 2 } }],
  })
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_READY' } })).toBe(1)
})

test('un cambio distinto en medio sigue siendo conflicto: liberar con la revisión vieja algo que se canceló', async () => {
  const { order, rows, act } = await fixture()
  await act('CANCEL', 2, 'Se fue la mesa')
  await expect(
    applyKitchenPreparation(
      venueId,
      order.id,
      { action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 2 }] },
      staffId,
    ),
  ).rejects.toMatchObject({ statusCode: 409, code: 'PREPARATION_CONFLICT' })
})

test('Codex r4 #1: una porción ya liberada no tapa la cancelación de la otra (liberar con la revisión vieja sigue siendo conflicto)', async () => {
  const { order, rows, act } = await fixture()
  await act('RELEASE', 1) // HELD 1 · PENDING 1 (revisión 1)
  const { preparationRevision } = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  await act('CANCEL', 1, 'Se fue la persona') // un gerente cancela la porción retenida (revisión 2)
  await expect(
    applyKitchenPreparation(
      venueId,
      order.id,
      { action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: preparationRevision, quantity: 1 }] },
      staffId,
    ),
  ).rejects.toMatchObject({ statusCode: 409, code: 'PREPARATION_CONFLICT' })
})

test('Codex r4 #3: si después de la liberación ya hubo otro avance (revisión +2), la liberación vieja sigue siendo conflicto', async () => {
  const { order, rows, act } = await fixture()
  await act('RELEASE', 2)
  await act('START', 1)
  await expect(
    applyKitchenPreparation(
      venueId,
      order.id,
      { action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 2 }] },
      staffId,
    ),
  ).rejects.toMatchObject({ statusCode: 409, code: 'PREPARATION_CONFLICT' })
})

test('Codex r4 #4: «Marcar listo» con un origen inválido no se da por cumplido aunque ya esté listo', async () => {
  const { order, rows, act } = await fixture()
  await act('RELEASE', 2)
  await act('START', 2)
  const { preparationRevision } = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  await act('READY', 2)
  await expect(
    applyKitchenPreparation(
      venueId,
      order.id,
      { action: 'READY', items: [{ id: rows[0].id, expectedRevision: preparationRevision, quantity: 2, from: 'PENDING' }] },
      staffId,
    ),
  ).rejects.toMatchObject({ statusCode: 409, code: 'PREPARATION_CONFLICT' })
})

test('replaying the same durable action twice preserves one change and returns the original ACK', async () => {
  const { order, rows } = await fixture()
  const id = randomUUID()
  const request = {
    venueId,
    staffId,
    deviceId: `FULLTEST-preparation-${randomUUID()}`,
    authorizeIntent: () => true,
    intents: [
      {
        id,
        seq: 1,
        type: 'KDS_ITEM_PROGRESS' as const,
        staffId,
        payload: { orderId: order.id, action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] },
      },
    ],
  }
  const first = await processIntents(request)
  expect(first[0].status).toBe('ACKED')
  expect((await processIntents(request))[0]).toEqual(first[0])
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(1)
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
})

test('losing the outer ACK write cannot lose the committed preparation result or execute it twice', async () => {
  const { order, rows } = await fixture()
  const id = randomUUID()
  const request = {
    venueId,
    staffId,
    deviceId: `FULLTEST-lost-ack-${randomUUID()}`,
    authorizeIntent: () => true,
    intents: [
      {
        id,
        seq: 1,
        type: 'KDS_ITEM_PROGRESS' as const,
        staffId,
        payload: { orderId: order.id, action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] },
      },
    ],
  }
  const failedWrite = jest.spyOn(prisma.posSyncIntent, 'update').mockRejectedValueOnce(new Error('FULLTEST lost outer ACK'))
  let first: Awaited<ReturnType<typeof processIntents>>
  try {
    first = await processIntents(request)
  } finally {
    failedWrite.mockRestore()
  }
  expect(first![0].status).toBe('ACKED')
  expect(
    await prisma.posSyncIntent.findUniqueOrThrow({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: id } } }),
  ).toMatchObject({ status: 'ACKED', resultJson: first![0].result })
  expect((await processIntents(request))[0]).toEqual(first![0])
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(1)
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
})

test('a failed audit rolls back all product revisions and header state', async () => {
  const { order, rows } = await fixture(2)
  await prisma.$executeRawUnsafe(
    `CREATE FUNCTION fulltest_fail_preparation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."entityId" = '${order.id}' THEN RAISE EXCEPTION 'FULLTEST audit unavailable'; END IF; RETURN NEW; END $$`,
  )
  await prisma.$executeRawUnsafe(
    'CREATE TRIGGER fulltest_fail_preparation_audit BEFORE INSERT ON "ActivityLog" FOR EACH ROW EXECUTE FUNCTION fulltest_fail_preparation_audit()',
  )
  try {
    await expect(
      applyKitchenPreparation(
        venueId,
        order.id,
        { action: 'RELEASE', items: rows.map(r => ({ id: r.id, expectedRevision: 0, quantity: 1 })) },
        staffId,
      ),
    ).rejects.toThrow()
    const saved = await prisma.kdsOrderItem.findMany({ where: { id: { in: rows.map(r => r.id) } }, take: 2 })
    expect(saved.every(r => r.preparationRevision === 0 && (r.preparation as any).HELD === 2)).toBe(true)
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER fulltest_fail_preparation_audit ON "ActivityLog"')
    await prisma.$executeRawUnsafe('DROP FUNCTION fulltest_fail_preparation_audit()')
  }
})

test('completed preparation remains available for an audited reopening without changing the sale', async () => {
  const { order, act } = await fixture()
  await act('RELEASE', 2)
  await act('START', 2)
  await act('READY', 2)
  await act('DELIVER', 2)
  expect((await listKitchenPreparation(venueId, { history: true })).items.some(row => row.orderId === order.id)).toBe(true)
  await act('REOPEN', 1, 'Reposición solicitada')
  const page = await listKitchenPreparation(venueId, { orderId: order.id })
  expect(page.items[0]).toMatchObject({ orderPromotionId: 'FULLTEST-combo-instance', preparation: { DELIVERED: 1, PENDING: 1 } })
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paidAmount)).toBe(99)
})

test('a real financial serialization retry does not block preparation or consume its earlier sequence', async () => {
  const { order, rows } = await fixture()
  await prisma.order.update({ where: { id: order.id }, data: { status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0 } })
  const deviceId = `FULLTEST-independent-lanes-${randomUUID()}`
  const financial = {
    id: randomUUID(),
    seq: 1,
    type: 'UPDATE_DETAILS' as const,
    payload: { orderId: order.id, name: 'FULLTEST-Updated after retry' },
  }
  const preparation = {
    id: randomUUID(),
    seq: 2,
    type: 'KDS_ITEM_PROGRESS' as const,
    staffId,
    payload: { orderId: order.id, action: 'RELEASE', items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] },
  }
  const params = { venueId, staffId, deviceId, authorizeIntent: () => true }
  await prisma.$executeRawUnsafe(
    `CREATE FUNCTION fulltest_financial_lane_retry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${order.id}' THEN RAISE EXCEPTION 'FULLTEST financial retry' USING ERRCODE = '40001'; END IF; RETURN NEW; END $$`,
  )
  try {
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER fulltest_financial_lane_retry BEFORE UPDATE ON "Order" FOR EACH ROW EXECUTE FUNCTION fulltest_financial_lane_retry()',
    )
    const acks = await processIntents({ ...params, intents: [financial, preparation] })
    expect(acks.map(ack => [ack.id, ack.status])).toEqual([
      [financial.id, 'RETRY'],
      [preparation.id, 'ACKED'],
    ])
    expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(1)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
  } finally {
    await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS fulltest_financial_lane_retry ON "Order"')
    await prisma.$executeRawUnsafe('DROP FUNCTION fulltest_financial_lane_retry()')
  }
  expect((await processIntents({ ...params, intents: [financial] }))[0].status).toBe('ACKED')
  expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).customerName).toBe(financial.payload.name)
  expect((await processIntents({ ...params, intents: [preparation] }))[0].status).toBe('ACKED')
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(1)
  expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(0)
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).total)).toBe(99)
})

test('a future kitchen revision remains pending while financial updates can finish and replay later', async () => {
  const { order, rows, act } = await fixture()
  await prisma.order.update({ where: { id: order.id }, data: { status: 'PENDING', paymentStatus: 'PENDING', paidAmount: 0 } })
  const params = { venueId, staffId, deviceId: `FULLTEST-revision-lanes-${randomUUID()}`, authorizeIntent: () => true }
  const preparation = {
    id: randomUUID(),
    seq: 1,
    type: 'KDS_ITEM_PROGRESS' as const,
    staffId,
    payload: { orderId: order.id, action: 'START', items: [{ id: rows[0].id, expectedRevision: 1, quantity: 1 }] },
  }
  const financial = {
    id: randomUUID(),
    seq: 2,
    type: 'UPDATE_DETAILS' as const,
    payload: { orderId: order.id, name: 'FULLTEST-Financial lane progressed' },
  }
  const acks = await processIntents({ ...params, intents: [preparation, financial] })
  // Lo que espera se contesta al final: las apps dejan de leer en el primer RETRY.
  expect(acks[0]).toMatchObject({ id: financial.id, status: 'ACKED' })
  expect(acks[1]).toMatchObject({ id: preparation.id, status: 'RETRY', errorCode: 'PREPARATION_REVISION_PENDING' })
  expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).customerName).toBe(financial.payload.name)
  await act('RELEASE', 1)
  expect((await processIntents({ ...params, intents: [preparation] }))[0].status).toBe('ACKED')
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(2)
  expect((await processIntents({ ...params, intents: [financial] }))[0].status).toBe('ACKED')
  expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_START' } })).toBe(1)
  expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(0)
})

test('urgent combo component replays once, preserves cooking progress and audits acknowledgment and clearing', async () => {
  const { order, rows, act } = await fixture(2)
  await act('RELEASE', 1)
  await act('START', 1)
  const sibling = await prisma.kdsOrderItem.create({
    data: {
      kdsOrderId: rows[0].kdsOrderId,
      orderItemId: randomUUID(),
      externalLineId: randomUUID(),
      orderPromotionId: 'FULLTEST-combo-instance',
      productName: 'FULLTEST-Otro componente',
      quantity: 2,
      preparation: initialPreparation(2, 'STANDARD'),
    },
  })
  const id = randomUUID()
  const current = await prisma.kdsOrderItem.findMany({ where: { id: { in: rows.map(row => row.id) } }, take: 2 })
  const params = {
    venueId,
    staffId,
    deviceId: `FULLTEST-urgent-${randomUUID()}`,
    authorizeIntent: () => true,
    intents: [
      {
        id,
        seq: 1,
        type: 'KDS_ITEM_PROGRESS' as const,
        staffId,
        payload: {
          orderId: order.id,
          action: 'URGENT',
          items: current.map(row => ({ id: row.id, expectedRevision: row.preparationRevision, quantity: 1 })),
        },
      },
    ],
  }
  const acks = await processIntents(params)
  expect(acks[0].status).toBe('ACKED')
  expect((await processIntents(params))[0]).toEqual(acks[0])
  const urgent = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  expect(urgent.preparation).toMatchObject({ HELD: 0, PENDING: 1, PREPARING: 1, urgency: { requestId: id, acknowledged: false } })
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: sibling.id } })).preparation).toMatchObject({
    HELD: 2,
    PENDING: 0,
    PREPARING: 0,
  })
  await applyKitchenPreparation(
    venueId,
    order.id,
    { action: 'ACK_URGENT', items: [{ id: rows[0].id, expectedRevision: urgent.preparationRevision, quantity: 1 }] },
    staffId,
  )
  const seen = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  expect(seen.preparation).toMatchObject({ HELD: 0, PENDING: 1, PREPARING: 1, urgency: { requestId: id, acknowledged: true } })
  await act('CLEAR_URGENT', 1)
  expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparation).toMatchObject({
    HELD: 0,
    PENDING: 1,
    PREPARING: 1,
    urgency: null,
  })
  const logs = await prisma.activityLog.findMany({
    where: { venueId, entityId: order.id, action: { in: ['KITCHEN_URGENT', 'KITCHEN_ACK_URGENT', 'KITCHEN_CLEAR_URGENT'] } },
    select: { action: true, staffId: true },
    take: 4,
  })
  expect(logs).toHaveLength(3)
  expect(logs.every(log => log.staffId === staffId)).toBe(true)
  expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paidAmount)).toBe(99)
  expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(0)
})

test('priority selection occurs in PostgreSQL before the hundred-ticket cap and normal tickets remain pageable', async () => {
  const { rows, act } = await fixture()
  await act('URGENT', 1)
  const urgentTicket = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })
  await prisma.kdsOrder.update({ where: { id: urgentTicket.kdsOrderId }, data: { createdAt: new Date('2000-01-01') } })
  const ids: string[] = Array.from({ length: 105 }, () => randomUUID())
  await prisma.kdsOrder.createMany({
    data: ids.map(id => ({ id, venueId, orderNumber: 'FULLTEST-normal-' + id, sourceKey: `sale:${id}:normal`, preparationVersion: 1 })),
  })
  await prisma.kdsOrderItem.createMany({
    data: ids.map(kdsOrderId => ({
      kdsOrderId,
      productName: 'FULLTEST-normal',
      quantity: 1,
      preparation: initialPreparation(1, 'IMMEDIATE'),
    })),
  })
  const { listKdsOrders } = require('@/services/mobile/kds.mobile.service') as typeof import('@/services/mobile/kds.mobile.service')
  const first = await listKdsOrders(venueId, undefined, undefined, { urgencyVersion: 1, offset: 0, limit: 100 })
  expect(first).toHaveLength(100)
  expect(first[0].id).toBe(urgentTicket.kdsOrderId)
  const next = await listKdsOrders(venueId, undefined, undefined, { urgencyVersion: 1, offset: 100, limit: 100 })
  expect(next.length).toBeGreaterThan(0)
  expect(next.every(row => !first.some(previous => previous.id === row.id))).toBe(true)
  expect(new Set([...first, ...next].filter(row => ids.includes(row.id)).map(row => row.id)).size).toBe(105)
})

/**
 * hz:6ee38407:D2 · «Terminar comanda» por la RUTA real (supertest + JWT), con las lecturas reales del tablero: sale del tablero,
 * entra a «Recientes» y a `cerradasRecientes` (regla D), y «Deshacer» la regresa. Permiso: el de «Marcar listo» de la cocina.
 */
describe('hz:6ee38407:D2 · POST /kds/orders/:id/finish', () => {
  const jwt = require('jsonwebtoken') as typeof import('jsonwebtoken')
  const request = require('supertest') as typeof import('supertest')
  const app = (require('@/app') as typeof import('@/app')).default
  let server: import('http').Server
  let cocina: string
  let soloLectura: string

  async function tokenCon(role: 'KITCHEN' | 'VIEWER') {
    const id = (await prisma.staff.create({ data: { email: `${randomUUID()}@example.test`, firstName: 'FULLTEST', lastName: role } })).id
    await prisma.staffVenue.create({ data: { staffId: id, venueId, role, active: true } })
    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
    return jwt.sign({ sub: id, orgId: organizationId, venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
  }

  beforeAll(async () => {
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
    cocina = await tokenCon('KITCHEN')
    soloLectura = await tokenCon('VIEWER')
  })
  afterAll(async () => {
    await new Promise<void>(listo => server.close(() => listo()))
  })

  const base = () => `/api/v1/mobile/venues/${venueId}/kds`
  const terminar = (kdsId: string, vistas: unknown, token = cocina) =>
    request(server).post(`${base()}/orders/${kdsId}/finish`).set('Authorization', `Bearer ${token}`).send({ vistas })
  const tablero = async (stationId: string, extra = '') => {
    const res = await request(server)
      .get(`${base()}/orders?stationId=${stationId}&kitchenDoneVersion=1&finishVersion=1${extra}`)
      .set('Authorization', `Bearer ${cocina}`)
    expect(res.status).toBe(200)
    return res.body as { data: Array<{ id: string }>; cerradasRecientes: string[] }
  }
  const recientes = async (stationId: string) => {
    const res = await request(server)
      .get(`${base()}/orders/recent?stationId=${stationId}&kitchenDoneVersion=1`)
      .set('Authorization', `Bearer ${cocina}`)
    expect(res.status).toBe(200)
    return res.body.data as Array<{ id: string; completedAt: string | null }>
  }
  const vistasDe = async (kdsOrderId: string) =>
    (await prisma.kdsOrderItem.findMany({ where: { kdsOrderId }, select: { id: true, preparationRevision: true }, take: 10 })).map(r => ({
      id: r.id,
      preparationRevision: r.preparationRevision,
    }))

  test('con un tiempo retenido, en la mesa de otro mesero: 200, sale del tablero, entra a Recientes y «Deshacer» la regresa', async () => {
    const { order, rows } = await fixture()
    await prisma.order.update({ where: { id: order.id }, data: { servedById: staffId } }) // la mesa es del mesero, no de la cocina
    const kdsId = rows[0].kdsOrderId
    const { sourceKey } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: kdsId } })
    const antes = await tablero(stations[0])
    expect(antes.data.some(k => k.id === kdsId)).toBe(true)
    expect(antes.cerradasRecientes).not.toContain(sourceKey)

    const res = await terminar(kdsId, await vistasDe(kdsId))
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({
      kdsOrderId: kdsId,
      orderId: order.id,
      terminada: true,
      pendientesDeLiberar: [],
      items: [{ id: rows[0].id, preparationRevision: 3, preparation: { HELD: 0, READY: 2 } }],
    })
    // Los botones de siempre, uno por paso, marcados desdeTerminar.
    for (const action of ['KITCHEN_RELEASE', 'KITCHEN_START', 'KITCHEN_READY'])
      expect(
        await prisma.activityLog.count({ where: { venueId, entityId: order.id, action, data: { path: ['desdeTerminar'], equals: true } } }),
      ).toBe(1)
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_FINISH' } })).toBe(0)

    const despues = await tablero(stations[0])
    expect(despues.data.some(k => k.id === kdsId)).toBe(false)
    expect(despues.cerradasRecientes).toContain(sourceKey)
    // Las tablets de la calle (sólo kitchenDoneVersion, sin finishVersion) reciben la respuesta de hoy.
    const calle = await request(server)
      .get(`${base()}/orders?stationId=${stations[0]}&kitchenDoneVersion=1&urgencyVersion=1`)
      .set('Authorization', `Bearer ${cocina}`)
    expect(calle.status).toBe(200)
    expect(calle.body).not.toHaveProperty('cerradasRecientes')
    // Codex código r1 #7: también en una página siguiente.
    expect((await tablero(stations[0], '&urgencyVersion=1&offset=1&limit=100')).cerradasRecientes).toContain(sourceKey)
    expect((await tablero(stations[0], '&urgencyVersion=1&offset=0&limit=100')).cerradasRecientes).toContain(sourceKey)
    const reciente = (await recientes(stations[0])).find(k => k.id === kdsId)
    expect(reciente?.completedAt).toEqual(expect.any(String))

    const deshacer = await request(server)
      .post(`${base()}/orders/${kdsId}/recall`)
      .set('Authorization', `Bearer ${cocina}`)
      .send({ expectedDoneAt: reciente!.completedAt })
    expect(deshacer.status).toBe(200)
    const regresada = await tablero(stations[0])
    expect(regresada.data.some(k => k.id === kdsId)).toBe(true)
    expect(regresada.cerradasRecientes).not.toContain(sourceKey)

    // Regla B: un POST atrasado (lo que vio antes del «Deshacer») no pisa el «Deshacer».
    const atrasado = await terminar(kdsId, [{ id: rows[0].id, preparationRevision: 3 }])
    expect(atrasado.status).toBe(409)
    expect(atrasado.body).toMatchObject({ code: 'KDS_FINISH_STALE', message: 'La comanda cambió. Revisa el tablero.' })
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({
      preparationRevision: 4,
      preparation: { PREPARING: 2 },
    })
  })

  test('producto en dos estaciones: lo retenido de esa fila se conserva, la respuesta lo dice y la comanda sigue', async () => {
    const { rows, act } = await fixture(2)
    await act('RELEASE', 1) // cada estación: 1 retenido y 1 pendiente
    const [estaFila, otraFila] = rows
    const kdsId = estaFila.kdsOrderId
    const res = await terminar(kdsId, await vistasDe(kdsId))
    expect(res.status).toBe(200)
    expect(res.body.data).toMatchObject({ terminada: false, pendientesDeLiberar: ['FULLTEST-Postre'] })
    expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: estaFila.id } })).preparation).toMatchObject({ HELD: 1, READY: 1 })
    expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: otraFila.id } })).preparation).toMatchObject({ HELD: 1, PENDING: 1 })
    expect((await tablero(stations[0])).data.some(k => k.id === kdsId)).toBe(true)
  })

  // Lo que una tablet sin red guardó en su cola, mandado como lo manda ANDROID (un intento por paso, en orden).
  const cola = (orderId: string, pasos: Array<[string, string, number, number]>) =>
    processIntents({
      venueId,
      staffId,
      deviceId: `FULLTEST-tablet-${randomUUID()}`,
      authorizeIntent: () => true,
      intents: pasos.map(([id, action, expectedRevision, quantity], i) => ({
        id: randomUUID(),
        seq: i + 1,
        type: 'KDS_ITEM_PROGRESS' as const,
        staffId,
        payload: { orderId, action, items: [{ id, expectedRevision, quantity }] },
      })),
    })

  test('Codex código r1 #1: la cadena atrasada «Liberar → Preparar → Listo» después de Terminar y Deshacer no vuelve a cerrar (r4)', async () => {
    const { order, rows } = await fixture()
    const kdsId = rows[0].kdsOrderId
    expect((await terminar(kdsId, await vistasDe(kdsId))).status).toBe(200)
    const reciente = (await recientes(stations[0])).find(k => k.id === kdsId)
    const deshacer = await request(server)
      .post(`${base()}/orders/${kdsId}/recall`)
      .set('Authorization', `Bearer ${cocina}`)
      .send({ expectedDoneAt: reciente!.completedAt })
    expect(deshacer.status).toBe(200)

    const acks = await cola(order.id, [
      [rows[0].id, 'RELEASE', 0, 2],
      [rows[0].id, 'START', 1, 2],
      [rows[0].id, 'READY', 2, 2],
    ])
    // Los tres pasos atrasados, como en develop: conflicto («un solo jefe», founder, 28-nov; Codex código r6: sin regla nueva en la
    // cola). Ninguno vuelve a cerrar la comanda.
    expect(acks.map(a => [a.status, a.errorCode])).toEqual([
      ['REJECTED', 'PREPARATION_CONFLICT'],
      ['REJECTED', 'PREPARATION_CONFLICT'],
      ['REJECTED', 'PREPARATION_CONFLICT'],
    ])
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({
      preparationRevision: 4,
      preparation: { PREPARING: 2, READY: 0 },
    })
    expect((await tablero(stations[0])).data.some(k => k.id === kdsId)).toBe(true)
  })

  test('Codex código r1 #3: dos estaciones con una retenida; los pasos atrasados como en develop y el que dependía de uno rechazado se rechaza', async () => {
    const { order, rows, act } = await fixture(2)
    await act('RELEASE', 1) // cada estación: 1 retenido y 1 pendiente (revisión 1)
    const [estaFila] = rows
    expect((await terminar(estaFila.kdsOrderId, await vistasDe(estaFila.kdsOrderId))).status).toBe(200)
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: estaFila.id } })).toMatchObject({
      preparationRevision: 3, // Preparar y Listo, sin Liberar
      preparation: { HELD: 1, READY: 1 },
    })
    const acks = await cola(order.id, [
      [estaFila.id, 'START', 1, 1], // «Preparar» atrasado: conflicto, como en develop (Codex código r4)
      [estaFila.id, 'READY', 2, 1], // «Listo» justo una revisión atrás y ya cumplido: la regla de develop lo reconoce
      [estaFila.id, 'START', 3, 1], // ya no hay nada pendiente: el conflicto de hoy
      [estaFila.id, 'READY', 4, 1], // contaba con el «Preparar» que se acaba de rechazar
    ])
    // hz:f9598584:D1 (auditoría r5 #3) cierra la deuda de Codex código r2 N3/N4: el último pedía una revisión que nadie iba a escribir y
    // esperaba para siempre. Se rechaza a la vista; nunca se da por hecho (eso era N3) ni se aplica después por coincidencia (N1).
    expect(acks.map(a => [a.status, a.errorCode])).toEqual([
      ['REJECTED', 'PREPARATION_CONFLICT'],
      ['ACKED', undefined],
      ['REJECTED', 'PREPARATION_CONFLICT'],
      ['REJECTED', 'PREPARATION_CONFLICT'],
    ])
    expect((acks[1].result as any)?.items?.[0]?.preparationRevision).toBe(3)
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: estaFila.id } })).toMatchObject({ preparationRevision: 3 })
  })

  // Codex código r6: el «Liberar» atrasado de la caja se porta como cualquier paso atrasado de develop (conflicto, «Revisa su
  // estado»): sin regla nueva en la cola, las cajas instaladas y el iPad reciben lo de siempre y no sale otro papel.
  test('el «Liberar» atrasado de la caja después de Terminar: conflicto como en develop, sin escribir', async () => {
    const { order, rows } = await fixture()
    expect((await terminar(rows[0].kdsOrderId, await vistasDe(rows[0].kdsOrderId))).status).toBe(200)
    const [ack] = await cola(order.id, [[rows[0].id, 'RELEASE', 0, 2]])
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PREPARATION_CONFLICT' })
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({
      preparationRevision: 3,
      preparation: { READY: 2 },
    })
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'KITCHEN_RELEASE' } })).toBe(1)
  })

  // hz:6ee38407:D4: la tablet pregunta por sus copias locales que el tablero no le devolvió. Lo cerrado hace más de una hora (fuera de
  // la regla D) sí sale; lo que el SERVIDOR no tiene y lo que sigue activo, no.
  test('folios: cerrado hace 3 h sale en cerradasRecientes; uno que no existe y uno activo, no', async () => {
    const cerrada = await fixture()
    const activa = await fixture()
    const kdsCerrada = await prisma.kdsOrder.update({
      where: { id: cerrada.rows[0].kdsOrderId },
      data: { archivedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
      select: { sourceKey: true },
    })
    const { sourceKey: folioActivo } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: activa.rows[0].kdsOrderId } })
    // Codex r2 #1: más de 20 folios (Express los entrega como objeto) también se preguntan.
    const relleno = Array.from({ length: 25 }, (_, i) => `round:no-existe-${i}:x`)
    const pide = [...relleno, kdsCerrada.sourceKey!, folioActivo!, 'round:no-existe:x']
      .map(f => `&folios=${encodeURIComponent(f)}`)
      .join('')
    const sinPreguntar = await tablero(stations[0])
    expect(sinPreguntar.cerradasRecientes).not.toContain(kdsCerrada.sourceKey)
    const conPregunta = await tablero(stations[0], pide)
    expect(conPregunta.cerradasRecientes).toContain(kdsCerrada.sourceKey)
    expect(conPregunta.cerradasRecientes).not.toContain(folioActivo)
    expect(conPregunta.cerradasRecientes).not.toContain('round:no-existe:x')
    expect(conPregunta.data.some(k => k.id === activa.rows[0].kdsOrderId)).toBe(true)
  })

  test('sin permiso de marcar listo (VIEWER): 403 y no cambia nada', async () => {
    const { rows } = await fixture()
    const res = await terminar(rows[0].kdsOrderId, await vistasDe(rows[0].kdsOrderId), soloLectura)
    expect(res.status).toBe(403)
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({ preparationRevision: 0 })
  })

  test.each<[string, unknown]>([
    ['sin productos', []],
    ['revisión negativa', [{ id: 'x', preparationRevision: -1 }]],
    ['revisión con decimales', [{ id: 'x', preparationRevision: 1.5 }]],
    ['sin id', [{ preparationRevision: 0 }]],
    ['no es arreglo', 'todo'],
  ])('cuerpo inválido (%s): 400 y no cambia nada', async (_caso, vistas) => {
    const { rows } = await fixture()
    const res = await terminar(rows[0].kdsOrderId, vistas)
    expect(res.status).toBe(400)
    expect(await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).toMatchObject({ preparationRevision: 0 })
  })
})

// hz:f9598584:D1: se liberó sin internet una ronda que la cola rechaza. Antes el SERVIDOR contestaba «reintenta» para siempre y detenía los
// avances de cocina de las demás mesas de ese aparato.
describe('lo que se liberó de una ronda que el SERVIDOR rechazó', () => {
  const cola = (deviceId = `FULLTEST-ronda-${randomUUID()}`) => ({ venueId, staffId, deviceId, authorizeIntent: () => true })
  const de = (ronda: string, n = 0) => ({
    externalId: `sync:${ronda}:${n}`,
    sourceKey: `round:${ronda}:${stations[0]}`,
    stationId: stations[0],
    expectedRevision: 0,
    quantity: 1,
  })
  const avance = (seq: number, payload: Record<string, unknown>) => ({
    id: randomUUID(),
    seq,
    type: 'KDS_ITEM_PROGRESS' as const,
    staffId,
    payload: { action: 'RELEASE', ...payload },
  })
  const rechazada = async (deviceId: string) => {
    const ronda = randomUUID()
    await prisma.posSyncIntent.create({
      data: { venueId, deviceId, staffId, type: 'ADD_ITEMS', idempotencyKey: ronda, status: 'REJECTED', errorCode: 'BUSINESS_RULE' },
    })
    return ronda
  }

  test('la cola la rechaza: su «Liberar» se rechaza con ella y el de otra mesa sí se aplica', async () => {
    const { order, rows } = await fixture()
    const ronda = randomUUID()
    const local = randomUUID()
    const acks = await processIntents({
      ...cola(),
      intents: [
        { id: ronda, seq: 1, type: 'ADD_ITEMS' as const, staffId, payload: { localOrderId: local, items: [] } },
        avance(2, { localOrderId: local, items: [de(ronda)] }),
        avance(3, { orderId: order.id, items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] }),
      ],
    })
    expect(acks.map(a => [a.status, a.status === 'REJECTED' && a.id !== ronda ? a.errorCode : null])).toEqual([
      ['REJECTED', null],
      ['REJECTED', 'PREPARATION_ROUND_REJECTED'],
      ['ACKED', null],
    ])
  })

  test('también desde OTRO aparato, y sobre una cuenta que sí existe', async () => {
    const { order } = await fixture()
    const ronda = await rechazada('FULLTEST-caja')
    const [ack] = await processIntents({ ...cola(), intents: [avance(1, { orderId: order.id, items: [de(ronda)] })] })
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PREPARATION_ROUND_REJECTED' })
  })

  test('si la venta sí se guardó y su comanda va atrasada, espera; y se aplica cuando la comanda llega', async () => {
    const { order } = await fixture()
    const ronda = await rechazada('FULLTEST-caja')
    const { externalId, sourceKey } = de(ronda)
    await prisma.orderItem.create({
      data: { orderId: order.id, externalId, productName: 'FULLTEST-Flan', quantity: 1, unitPrice: 10, taxAmount: 0, total: 10 },
    })
    const params = { ...cola(), intents: [avance(1, { orderId: order.id, items: [de(ronda)] })] }
    expect((await processIntents(params))[0]).toMatchObject({ status: 'RETRY', errorCode: 'PREPARATION_DEPENDENCY_PENDING' })
    await prisma.kdsOrder.create({
      data: {
        venueId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        printStationId: stations[0],
        sourceKey,
        preparationVersion: 1,
        items: {
          create: { productName: 'FULLTEST-Flan', quantity: 1, externalLineId: externalId, preparation: initialPreparation(1, 'STANDARD') },
        },
      },
    })
    expect((await processIntents(params))[0].status).toBe('ACKED')
  })

  // Auditoría r3 #2: a lo vendido hace más de 12 h no se le arma comanda.
  test.each([
    [13, 'REJECTED', 'PREPARATION_TICKET_TOO_OLD'],
    [11, 'RETRY', 'PREPARATION_DEPENDENCY_PENDING'],
  ])('un combo vendido hace %i h y sin comanda → %s', async (horas, status, errorCode) => {
    const { order } = await fixture()
    const ronda = randomUUID()
    const item = { ...de(ronda), externalId: `sync:${ronda}:0:g:postre` }
    const sentToKitchenAt = new Date(Date.now() - Number(horas) * 3_600_000)
    await prisma.orderItem.create({
      data: {
        orderId: order.id,
        externalId: item.externalId,
        productName: 'FULLTEST-Flan',
        quantity: 1,
        unitPrice: 10,
        taxAmount: 0,
        total: 10,
        sentToKitchenAt,
      },
    })
    const [ack] = await processIntents({ ...cola(), intents: [avance(1, { orderId: order.id, items: [item] })] })
    expect(ack).toMatchObject({ status, errorCode })
  })

  // Auditorías r3 y r4: lo que espera, espera solo. La cocina puede conectarse días antes que la caja.
  test('dos avances sin su comanda esperan, el de otra mesa pasa, y al llegar la comanda se aplican en orden', async () => {
    const { order, rows } = await fixture()
    const ronda = randomUUID()
    const hace3dias = { createdAtLocal: Date.now() - 72 * 3_600_000 }
    const liberar = { ...avance(1, { orderId: order.id, items: [de(ronda)] }), ...hace3dias }
    const preparar = { ...avance(2, { action: 'START', orderId: order.id, items: [{ ...de(ronda), expectedRevision: 1 }] }), ...hace3dias }
    const deOtraMesa = avance(3, { orderId: order.id, items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }] })
    const params = cola()
    const primera = await processIntents({ ...params, intents: [liberar, preparar, deOtraMesa] })
    expect(primera.map(a => [a.id, a.status])).toEqual([
      [deOtraMesa.id, 'ACKED'],
      [liberar.id, 'RETRY'],
      [preparar.id, 'RETRY'],
    ])
    await prisma.kdsOrder.create({
      data: {
        venueId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        printStationId: stations[0],
        sourceKey: de(ronda).sourceKey,
        preparationVersion: 1,
        items: {
          create: {
            productName: 'FULLTEST-Flan',
            quantity: 1,
            externalLineId: de(ronda).externalId,
            preparation: initialPreparation(1, 'STANDARD'),
          },
        },
      },
    })
    // Vuelven con una `seq` menor que la que ya pasó: no son una secuencia repetida.
    const segunda = await processIntents({ ...params, intents: [liberar, preparar] })
    expect(segunda.map(a => [a.id, a.status])).toEqual([
      [liberar.id, 'ACKED'],
      [preparar.id, 'ACKED'],
    ])
    // Y repetidos (respuesta perdida) contestan su mismo acuse, sin otro avance.
    expect((await processIntents({ ...params, intents: [liberar, preparar] })).map(a => a.status)).toEqual(['ACKED', 'ACKED'])
    expect(await prisma.kdsOrderItem.findFirstOrThrow({ where: { externalLineId: de(ronda).externalId } })).toMatchObject({
      preparationRevision: 2,
      preparation: expect.objectContaining({ PREPARING: 1 }),
    })
    // Uno que nunca esperó, con una `seq` ya usada, sí se rechaza.
    const [repetida] = await processIntents({ ...params, intents: [avance(1, { orderId: order.id, items: [de(randomUUID())] })] })
    expect(repetida).toMatchObject({ status: 'REJECTED', errorCode: 'STALE_DEVICE_SEQUENCE' })
  })

  test('lo que nunca llega se limpia a los 7 días de esperar en el SERVIDOR', async () => {
    const { order } = await fixture()
    const params = { ...cola(), intents: [avance(1, { orderId: order.id, items: [de(randomUUID())] })] }
    expect((await processIntents(params))[0].status).toBe('RETRY')
    const espera = { venueId, deviceId: params.deviceId, idempotencyKey: { startsWith: 'espera:' } }
    expect(await prisma.posSyncIntent.count({ where: espera })).toBe(1)
    await prisma.posSyncIntent.updateMany({ where: espera, data: { createdAt: new Date(Date.now() - 8 * 86_400_000) } })
    expect((await processIntents(params))[0]).toMatchObject({ status: 'REJECTED', errorCode: 'PREPARATION_DEPENDENCY_EXPIRED' })
  })

  test('una acción con un producto bueno y uno de la ronda rechazada no se aplica a medias', async () => {
    const { order, rows } = await fixture()
    const ronda = await rechazada('FULLTEST-caja')
    const [ack] = await processIntents({
      ...cola(),
      intents: [avance(1, { orderId: order.id, items: [{ id: rows[0].id, expectedRevision: 0, quantity: 1 }, de(ronda)] })],
    })
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'PREPARATION_ROUND_REJECTED' })
    expect((await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: rows[0].id } })).preparationRevision).toBe(0)
  })

  test('una ronda que todavía no llega, o rechazada en OTRO negocio, sigue esperando', async () => {
    const { order } = await fixture()
    const otro = await prisma.venue.create({
      data: {
        organizationId: (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).organizationId,
        name: 'FULLTEST-Otro',
        slug: randomUUID(),
      },
    })
    const ajena = randomUUID()
    await prisma.posSyncIntent.create({
      data: { venueId: otro.id, deviceId: 'FULLTEST-x', type: 'ADD_ITEMS', idempotencyKey: ajena, status: 'REJECTED' },
    })
    for (const ronda of [randomUUID(), ajena]) {
      const [ack] = await processIntents({ ...cola(), intents: [avance(1, { orderId: order.id, items: [de(ronda)] })] })
      expect(ack).toMatchObject({ status: 'RETRY', errorCode: 'PREPARATION_DEPENDENCY_PENDING' })
    }
  })
})
