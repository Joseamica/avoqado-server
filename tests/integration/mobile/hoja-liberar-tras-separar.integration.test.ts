/**
 * hz:9a3fa1e1:D3: al separar la cuenta, cada producto sale (y se libera) en la hoja «Liberar» de la cuenta donde vive hoy, y la cocina
 * conserva su misma comanda. Promesa: docs/audit/2026-12-22-hoja-liberar-tras-separar/promesa.md (workspace).
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { tomarCandadoDeComandas } from '@/services/kds/kitchenTicketAuthoring.service'
import { applyKitchenPreparation, listKitchenPreparation } from '@/services/kds/kitchenPreparation.service'
import { initialPreparation, PREPARATION_VERSION } from '@/services/kds/kitchenPreparation'
import { mergeOrders, splitOrderBySeat, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

const SUF = `hojaliberar-${Date.now()}`
let orgId: string
let venueId: string
let staffId: string
let productId: string
let estaciones: string[]
let n = 0

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '0000000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: SUF, slug: SUF, status: 'ACTIVE' } })).id
  staffId = (await prisma.staff.create({ data: { email: `m-${SUF}@example.test`, firstName: 'Mesero', lastName: 'Prueba' } })).id
  const feature = await prisma.feature.upsert({
    where: { code: 'PLAN_PRO' },
    update: {},
    create: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 0 },
  })
  await prisma.venueFeature.create({ data: { venueId, featureId: feature.id, monthlyPrice: 0 } })
  estaciones = []
  for (const name of ['Cocina', 'Barra']) estaciones.push((await prisma.printStation.create({ data: { venueId, name } })).id)
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Postres', slug: `postres-${SUF}` } })).id
  productId = (await prisma.product.create({ data: { venueId, sku: SUF, name: 'Postre', categoryId, price: new Prisma.Decimal(50) } })).id
})

afterAll(async () => {
  if (venueId) {
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.printStation.deleteMany({ where: { venueId } })
    await prisma.venueFeature.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

/** Una mesa con Flan (asiento 1) y Pastel (asiento 2) retenidos en «Postres», en una comanda por estación. */
async function mesaConPostres(cuantasEstaciones = 1) {
  n += 1
  const ronda = `r${n}-${SUF}`
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `A${n}-${SUF}`,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      items: {
        create: ['Flan', 'Pastel'].map((productName, i) => ({
          productId,
          productName,
          quantity: 1,
          seat: i + 1,
          unitPrice: new Prisma.Decimal(50),
          taxAmount: new Prisma.Decimal(0),
          total: new Prisma.Decimal(50),
          sentToKitchenAt: new Date(),
          externalId: `sync:${ronda}:${i}`,
        })),
      },
    },
    include: { items: true },
  })
  const renglon = (nombre: string) => orden.items.find(i => i.productName === nombre)!
  for (const estacion of estaciones.slice(0, cuantasEstaciones)) {
    await prisma.kdsOrder.create({
      data: {
        venueId,
        orderId: orden.id,
        orderNumber: orden.orderNumber,
        sourceKey: `round:${ronda}:${estacion}`,
        printStationId: estacion,
        preparationVersion: PREPARATION_VERSION,
        items: {
          create: orden.items.map(i => ({
            productName: i.productName!,
            quantity: 1,
            orderItemId: i.id,
            externalLineId: i.externalId,
            preparation: initialPreparation(1, 'STANDARD') as any,
          })),
        },
      },
    })
  }
  return { id: orden.id, folio: orden.orderNumber, flan: renglon('Flan').id, pastel: renglon('Pastel').id }
}

const hoja = async (orderId: string) => (await listKitchenPreparation(venueId, { orderId })).items
const nombres = async (orderId: string) => (await hoja(orderId)).map(i => i.productName).sort()
const filasDe = (orderItemId: string) =>
  prisma.kdsOrderItem.findMany({ where: { orderItemId }, include: { kdsOrder: true }, orderBy: { id: 'asc' } })

/** Lo que manda la app: la cuenta de la hoja y los renglones elegidos. */
const accion = (orderId: string, action: string, filas: Array<{ id: string; preparationRevision: number }>) =>
  applyKitchenPreparation(
    venueId,
    orderId,
    { action, items: filas.map(f => ({ id: f.id, expectedRevision: f.preparationRevision, quantity: 1 })) },
    staffId,
  )

const pagar = (orderId: string) => prisma.order.update({ where: { id: orderId }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })

describe('la hoja «Liberar» sigue al producto que se pasó a otra cuenta', () => {
  it('por producto: cada cuenta enseña sólo lo suyo y la cocina conserva su única comanda', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])

    expect(await nombres(a.id)).toEqual(['Pastel'])
    const deB = await hoja(b.id)
    // La app rechaza la hoja entera si un renglón no dice la cuenta que pidió.
    expect(deB.map(i => [i.productName, i.orderId])).toEqual([['Flan', b.id]])

    const comandas = await prisma.kdsOrder.findMany({ where: { venueId, orderId: { in: [a.id, b.id] } }, include: { items: true } })
    expect(comandas).toHaveLength(1)
    expect(comandas[0]).toMatchObject({ orderId: a.id, orderNumber: a.folio })
    expect(comandas[0].items).toHaveLength(2)
  })

  it('por asiento: igual', async () => {
    const a = await mesaConPostres()
    const { created } = await splitOrderBySeat(venueId, a.id)
    expect(await nombres(a.id)).toEqual(['Flan'])
    expect(await nombres(created[0].id)).toEqual(['Pastel'])
  })

  it('«Servicio y entregas» (toda la sucursal) dice la cuenta de hoy de cada renglón', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    const todo = (await listKitchenPreparation(venueId, { limit: 100 })).items
    expect(todo.find(i => i.orderItemId === a.flan)?.orderId).toBe(b.id)
    expect(todo.find(i => i.orderItemId === a.pastel)?.orderId).toBe(a.id)
  })

  it('se libera desde la cuenta nueva, la cocina sigue con la cuenta de su comanda y repetirlo no lo aplica dos veces', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    const deB = await hoja(b.id)

    await accion(b.id, 'RELEASE', deB)
    const [flan] = await filasDe(a.flan)
    expect(flan).toMatchObject({ preparationRevision: 1, preparation: { HELD: 0, PENDING: 1 }, kdsOrder: { orderId: a.id } })

    // Lo guardado sin internet antes de separar llega con la cuenta de la comanda y la revisión vieja.
    const repetida = await accion(a.id, 'RELEASE', deB)
    expect(repetida.items[0]).toMatchObject({ yaAplicada: true, preparationRevision: 1 })
    expect(await prisma.activityLog.count({ where: { venueId, action: 'KITCHEN_RELEASE', entityId: { in: [a.id, b.id] } } })).toBe(1)

    // La pantalla de cocina manda la cuenta de la comanda.
    await accion(a.id, 'START', [flan])
    expect((await filasDe(a.flan))[0].preparation).toMatchObject({ PENDING: 0, PREPARING: 1 })
    expect((await filasDe(a.pastel))[0]).toMatchObject({ preparationRevision: 0, preparation: { HELD: 1 } })
  })

  it('por las llaves de sin internet (renglón y comanda) también desde la cuenta nueva', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    const [fila] = await hoja(b.id)
    await applyKitchenPreparation(
      venueId,
      b.id,
      { action: 'RELEASE', items: [{ externalId: fila.externalId!, sourceKey: fila.sourceKey!, expectedRevision: 0, quantity: 1 }] },
      staffId,
    )
    expect((await filasDe(a.flan))[0].preparation).toMatchObject({ PENDING: 1 })
  })

  it('en dos estaciones: la hoja trae las dos y se liberan juntas', async () => {
    const a = await mesaConPostres(2)
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    const deB = await hoja(b.id)
    expect(deB.map(i => i.stationCount)).toEqual([2, 2])
    await expect(accion(b.id, 'RELEASE', deB.slice(0, 1))).rejects.toMatchObject({ code: 'PREPARATION_STATIONS_REQUIRED' })
    await accion(b.id, 'RELEASE', deB)
    for (const fila of await filasDe(a.flan)) expect(fila.preparation).toMatchObject({ HELD: 0, PENDING: 1 })
  })

  it('la cuenta nueva se paga sin liberar: el postre regresa a la hoja de la original y se libera ahí', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    await pagar(b.id)
    const deA = await hoja(a.id)
    expect(deA.map(i => i.productName).sort()).toEqual(['Flan', 'Pastel'])
    expect(deA.every(i => i.orderId === a.id)).toBe(true)
    await accion(
      a.id,
      'RELEASE',
      deA.filter(i => i.productName === 'Flan'),
    )
    expect((await filasDe(a.flan))[0].preparation).toMatchObject({ HELD: 0, PENDING: 1 })
  })

  it('la original se paga: lo de la cuenta nueva sigue en la suya', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    await pagar(a.id)
    const deB = await hoja(b.id)
    expect(deB.map(i => i.productName)).toEqual(['Flan'])
    await accion(b.id, 'RELEASE', deB)
    expect((await filasDe(a.flan))[0].preparation).toMatchObject({ PENDING: 1 })
  })

  it('juntar de vuelta: la hoja de la original vuelve a traer los dos', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    await mergeOrders(venueId, a.id, b.id)
    expect(await nombres(a.id)).toEqual(['Flan', 'Pastel'])
  })

  it('lo ya entregado de una cuenta que se unió a otra no se puede reabrir: la cocina no lo podría avanzar (auditoría r1 #1)', async () => {
    const a = await mesaConPostres()
    for (const paso of ['RELEASE', 'START', 'READY', 'DELIVER']) await accion(a.id, paso, await hoja(a.id))
    const b = await mesaConPostres()
    await mergeOrders(venueId, b.id, a.id)
    const [flan] = await filasDe(a.flan)
    expect(flan.kdsOrder).toMatchObject({ orderId: a.id, status: 'COMPLETED' })

    expect((await hoja(b.id)).map(i => i.orderItemId).sort()).toEqual([b.flan, b.pastel].sort())
    await expect(
      applyKitchenPreparation(
        venueId,
        b.id,
        { action: 'REOPEN', reason: 'Se equivocó', items: [{ id: flan.id, expectedRevision: flan.preparationRevision, quantity: 1 }] },
        staffId,
      ),
    ).rejects.toMatchObject({
      code: 'PREPARATION_ORDER_CANCELLED',
      message: 'Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.',
    })
    expect((await filasDe(a.flan))[0]).toMatchObject({ preparationRevision: flan.preparationRevision, kdsOrder: { status: 'COMPLETED' } })
  })

  it('una cuenta que no tiene que ver no lo ve ni lo puede liberar', async () => {
    const a = await mesaConPostres()
    const otra = await mesaConPostres()
    await splitOrderItems(venueId, a.id, [a.flan])
    expect(await nombres(otra.id)).toEqual(['Flan', 'Pastel'])
    await expect(accion(otra.id, 'RELEASE', await filasDe(a.flan))).rejects.toMatchObject({ code: 'PREPARATION_ITEMS_CHANGED' })
    expect((await filasDe(a.flan))[0].preparationRevision).toBe(0)
  })

  it('un renglón sin producto ligado (borrado) se queda en la hoja de su comanda', async () => {
    const a = await mesaConPostres()
    await prisma.kdsOrderItem.updateMany({ where: { orderItemId: a.pastel }, data: { orderItemId: null } })
    await splitOrderItems(venueId, a.id, [a.flan])
    expect(await nombres(a.id)).toEqual(['Pastel'])
  })

  it('liberar desde la cuenta nueva espera el candado de la comanda, que es de la original (contra Postgres)', async () => {
    const a = await mesaConPostres()
    const { created: b } = await splitOrderItems(venueId, a.id, [a.flan])
    const deB = await hoja(b.id)
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    let liberar: Promise<unknown> | undefined
    try {
      const cocina = prisma.$transaction(async tx => tomarCandadoDeComandas(tx, a.id))
      const pid = await aTiempo(aparcada.pid, 10_000, 'la cocina no tomó el candado')
      liberar = accion(b.id, 'RELEASE', deB)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /pg_advisory_xact_lock/ })).not.toBeNull()
      aparcada.soltar()
      await cocina
      await aTiempo(liberar, 15_000, 'la liberación no terminó')
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
      await liberar?.catch(() => undefined)
    }
    expect((await filasDe(a.flan))[0].preparation).toMatchObject({ PENDING: 1 })
  })
})
