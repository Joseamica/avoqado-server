/**
 * Recepción desde la tablet con número de envío (hz:a66e7173:D1, familia 2a v11).
 *
 * La tablet nueva manda `Idempotency-Key` en «Confirmar recepcion». Si la respuesta se pierde y vuelve a tocar, el SERVIDOR reconoce
 * el número y contesta «ya entró» sin sumar otra vez. Sin número todo queda idéntico a hoy. Los cruces se fuerzan contra Postgres
 * real con una transacción «estorbo» que toma el candado de la orden y se queda quieta.
 */
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { applyItemReceiveStatusInTx } from '@/services/dashboard/purchaseOrder.service'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const sufijo = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

function estorbo(cuerpo: (tx: Prisma.TransactionClient) => Promise<void>) {
  let soltar: () => void = () => undefined
  const puedeTerminar = new Promise<void>(r => (soltar = r))
  let avisar: (pid: number) => void = () => undefined
  const pid = new Promise<number>(r => (avisar = r))
  const fin = prisma.$transaction(
    async tx => {
      await cuerpo(tx)
      const [{ pid: propio }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
      avisar(Number(propio))
      await puedeTerminar
    },
    { timeout: 45_000 },
  )
  fin.catch(() => avisar(-1))
  return { pid: aTiempo(pid, 10_000, 'el estorbo no tomó su candado'), soltar: () => soltar(), fin }
}

const errorDe = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  )

describe('recepción de la tablet con número de envío (hz:a66e7173:D1, 2a)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []

  async function orden(nombre: string, pedido = 10) {
    const s = sufijo()
    const org = await prisma.organization.create({
      data: { name: `Org envio ${nombre} ${s}`, email: `envio-${s}@avoqado.test`, phone: '5550000000' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `Envio ${nombre} ${s}`, slug: `envio-${nombre}-${s}`, status: 'ACTIVE' },
    })
    venueIds.push(venue.id)
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Harina ${s}`,
        sku: `HAR-${s}`,
        currentStock: N(0),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${s}` } })
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId: venue.id,
        supplierId: supplier.id,
        orderNumber: `OC-${s}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: N(pedido * 10),
        total: N(pedido * 10),
        items: {
          create: {
            rawMaterialId: mp.id,
            quantityOrdered: N(pedido),
            quantityReceived: N(0),
            unit: 'KILOGRAM',
            unitPrice: N(10),
            total: N(pedido * 10),
          },
        },
      },
      include: { items: true },
    })
    return { orgId: org.id, venueId: venue.id, mpId: mp.id, poId: oc.id, renglon: oc.items[0].id }
  }

  const saldo = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock.toString()
  const recibido = async (id: string) => (await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id } })).quantityReceived.toString()
  const entradas = (mpId: string) =>
    prisma.rawMaterialMovement.count({ where: { rawMaterialId: mpId, type: RawMaterialMovementType.PURCHASE } })
  const constancias = (orgId: string) => prisma.idempotencyRequest.count({ where: { organizationId: orgId } })

  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) {
      await prisma.idempotencyRequest.deleteMany({ where: { organizationId: { in: orgIds } } })
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    }
    await prisma.$disconnect()
  })

  it('🔴 el mismo número dos veces: entra una sola vez y la segunda contesta «ya entró»', async () => {
    const o = await orden('repetido')
    const enviar = () => receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')

    const primera = await enviar()
    const segunda = await enviar()

    expect(primera).not.toHaveProperty('recepcionYaRegistrada', true)
    expect(segunda).toHaveProperty('recepcionYaRegistrada', true)
    expect(await saldo(o.mpId)).toBe('2')
    expect(await recibido(o.renglon)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
    expect(await constancias(o.orgId)).toBe(1)
  })

  it('🔴 el mismo número contesta «ya entró» aunque la orden ya quedó «Recibida»', async () => {
    const o = await orden('ya-recibida', 2)
    const enviar = () => receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')

    await enviar()
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)
    const segunda = await enviar()

    expect(segunda).toHaveProperty('recepcionYaRegistrada', true)
    expect(await saldo(o.mpId)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 dos envíos con el mismo número a la vez: el segundo espera la orden y ve la constancia del primero', async () => {
    const o = await orden('a-la-vez')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
    })
    const pidEstorbo = await e.pid
    const enviar = () => receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')
    const resultados = Promise.allSettled([enviar(), enviar()])
    try {
      const primero = await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })
      expect(primero).not.toBeNull()
      expect(
        await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo, primero!.pid], consulta: /PurchaseOrder/, excepto: [primero!.pid] }),
      ).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin
    const r = await resultados

    expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
    const ya = r.filter(x => x.status === 'fulfilled' && (x.value as { recepcionYaRegistrada?: boolean }).recepcionYaRegistrada === true)
    expect(ya).toHaveLength(1)
    expect(await saldo(o.mpId)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 el mismo número con otras cantidades: 409 RECEIVE_KEY_REUSED y no toca nada', async () => {
    const o = await orden('otra-firma')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')

    const error = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 3 }], 'staff-1', 'envio-1'))

    expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_KEY_REUSED' })
    expect(await saldo(o.mpId)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 un renglón que ya no es de la orden bajo el candado: 409 RECEIVE_ORDER_CHANGED, sin constancia ni movimiento', async () => {
    const o = await orden('renglon-borrado')
    // El panel borra el renglón (y crea otro) con la orden bloqueada; la tablet ya había leído el renglón viejo.
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await tx.purchaseOrderItem.delete({ where: { id: o.renglon } })
    })
    const pidEstorbo = await e.pid
    const error = errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1'))
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await saldo(o.mpId)).toBe('0')
    expect(await entradas(o.mpId)).toBe(0)
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 la tablet nunca baja lo recibido: si otra recepción ya subió el renglón en medio, no lo toca y no deja constancia', async () => {
    const o = await orden('nunca-baja')
    // Otra recepción de 5 en curso, con la orden bloqueada; la tablet leyó «0 recibidos» y manda +2 (meta 2).
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 },
        undefined,
        [],
      )
    })
    const pidEstorbo = await e.pid
    const resultado = receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')
    const error = errorDe(resultado)
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toBeNull()
    expect(await recibido(o.renglon)).toBe('5')
    expect(await saldo(o.mpId)).toBe('5')
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 una cantidad que la columna redondea a cero no gasta el número (Codex código r1 #1)', async () => {
    const o = await orden('decimales')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.0004 }], 'staff-1', 'envio-1')

    expect(await constancias(o.orgId)).toBe(0)
    const corregido = await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')
    expect(corregido).not.toHaveProperty('recepcionYaRegistrada', true)
    expect(await recibido(o.renglon)).toBe('2')
  })

  it('🔴 «subió» lo decide la base: lo que el núcleo redondea a lo mismo no gasta el número (Codex código r2 #1)', async () => {
    const o = await orden('borde-redondeo')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.623 }], 'staff-1')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.0005 }], 'staff-1', 'envio-1')

    expect(await recibido(o.renglon)).toBe('0.623')
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 una fracción que el núcleo sí registra entra como hoy y deja constancia (Codex código r2 #2)', async () => {
    const o = await orden('fraccion')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.5 }], 'staff-1')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.0005 }], 'staff-1', 'envio-1')

    expect(await recibido(o.renglon)).toBe('0.501')
    expect(await constancias(o.orgId)).toBe(1)
  })

  it('🔴 una fracción que mueve inventario sin subir «Ya recibidos» gasta el número (Codex código r3 #1)', async () => {
    const o = await orden('fraccion-en-gramos')
    await prisma.rawMaterial.update({ where: { id: o.mpId }, data: { unit: Unit.GRAM } })
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.0004 }], 'staff-1', 'envio-1')

    expect(await entradas(o.mpId)).toBe(1)
    expect(await constancias(o.orgId)).toBe(1)
    const otra = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1 }], 'staff-1', 'envio-1'))
    expect(otra).toMatchObject({ statusCode: 409, code: 'RECEIVE_KEY_REUSED' })
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 si el número ya entró, una corrección con un renglón repetido contesta 409 y no 400 (Codex código r3 #2)', async () => {
    const o = await orden('repetido-tras-entrar')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')
    const error = await errorDe(
      receiveStock(
        o.poId,
        o.venueId,
        [
          { itemId: o.renglon, receivedQuantity: 2 },
          { itemId: o.renglon, receivedQuantity: 1 },
        ],
        'staff-1',
        'envio-1',
      ),
    )

    expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_KEY_REUSED' })
    expect(await recibido(o.renglon)).toBe('2')
  })

  it('🔴 con número, un renglón repetido en el mismo envío se rechaza sin tocar nada (Codex código r1 #2)', async () => {
    const o = await orden('repetido-en-envio')
    const error = await errorDe(
      receiveStock(
        o.poId,
        o.venueId,
        [
          { itemId: o.renglon, receivedQuantity: 5 },
          { itemId: o.renglon, receivedQuantity: 3 },
        ],
        'staff-1',
        'envio-1',
      ),
    )

    expect(error).toMatchObject({ statusCode: 400 })
    expect(await recibido(o.renglon)).toBe('0')
    expect(await entradas(o.mpId)).toBe(0)
  })

  it('con número, un renglón sin id se salta como hoy y el resto entra (Codex código r1 #4)', async () => {
    const o = await orden('sin-id')
    await receiveStock(
      o.poId,
      o.venueId,
      [
        { itemId: o.renglon, receivedQuantity: 2 },
        { itemId: undefined as unknown as string, receivedQuantity: 3 },
      ],
      'staff-1',
      'envio-1',
    )

    expect(await recibido(o.renglon)).toBe('2')
    expect(await constancias(o.orgId)).toBe(1)
  })

  it('sin número: el reintento suma otra vez, idéntico a hoy', async () => {
    const o = await orden('sin-numero')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1')

    expect(await recibido(o.renglon)).toBe('4')
    expect(await saldo(o.mpId)).toBe('4')
    expect(await constancias(o.orgId)).toBe(0)
  })
})
