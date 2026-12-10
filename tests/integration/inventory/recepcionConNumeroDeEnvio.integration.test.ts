/**
 * Recepción desde la tablet con número de envío (hz:a66e7173:D1, familia 2a v11).
 *
 * La tablet nueva manda `Idempotency-Key` en «Confirmar recepcion». Si la respuesta se pierde y vuelve a tocar, el SERVIDOR reconoce
 * el número y contesta «ya entró» sin sumar otra vez. Sin número todo queda idéntico a hoy. Los cruces se fuerzan contra Postgres
 * real con una transacción «estorbo» que toma el candado de la orden y se queda quieta.
 *
 * hz:b269897f:D1, dirección 1 (como `changeFromQuantity` de Shopify): cada renglón puede traer lo que vio quien capturó
 * (`quantityReceivedBefore`). Un cruce contesta 409 sin escribir nada y SIN constancia: sólo se guarda lo que entró. Sólo el «vi»
 * decide un cruce (Codex r5 #1): un cliente viejo sin él se porta exactamente como `develop`, y el POST `/receive` no lee el número
 * (Codex r5 #6/#7).
 */
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import {
  applyItemReceiveStatusInTx,
  receiveAllItems,
  receivePurchaseOrder,
  updatePurchaseOrderItemStatus,
  updatePurchaseOrderStatusBasedOnItems,
} from '@/services/dashboard/purchaseOrder.service'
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

  const staffIds: string[] = []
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
  const desenlaceDe = async (orgId: string, llave: string) =>
    (await prisma.idempotencyRequest.findFirst({ where: { organizationId: orgId, idempotencyKey: llave } }))?.responseStatus ?? null
  const lotes = (mpId: string) => prisma.stockBatch.count({ where: { rawMaterialId: mpId } })

  afterAll(async () => {
    if (venueIds.length > 0 || orgIds.length > 0) {
      await prisma.activityLog.deleteMany({ where: { OR: [{ venueId: { in: venueIds } }, { organizationId: { in: orgIds } }] } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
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

  it('🔴 un renglón que ya no es de la orden bajo el candado: 409 RECEIVE_ORDER_CHANGED, sin movimiento y sin constancia', async () => {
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

  it('🔴 cliente viejo sin «vi», con número: si otra recepción ya subió el renglón en medio, contesta 200 sin sumar ni bajar, como develop (Codex r5 #1)', async () => {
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
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const error = errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1'))
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    // Sin «vi» el SERVIDOR no puede saber si eran las mismas cajas u otra entrega: contesta como develop, sin tocar el renglón ni
    // dejar constancia (nada subió). La tablet nueva manda «vi» y ahí sí contesta 409 (las pruebas de «vi» de abajo).
    expect(await error).toBeNull()
    expect(await recibido(o.renglon)).toBe('5')
    expect(await saldo(o.mpId)).toBe('5')
    expect(await entradas(o.mpId)).toBe(1)
    expect(await constancias(o.orgId)).toBe(0)
  })

  // Codex r5 #1: un cliente viejo sin número ni «vi» se porta como develop. Su meta es lo que leyó antes + lo de ahora; si otra
  // recepción ya dejó el renglón ahí, contesta 200 sin sumar.
  it('🔴 cliente viejo sin número ni «vi»: si otra recepción ya dejó el renglón en su meta, contesta 200 sin sumar, como develop', async () => {
    const o = await orden('cruce-sin-numero')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 1 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const error = errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1 }], 'staff-1'))
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toBeNull()
    expect(await recibido(o.renglon)).toBe('1')
    expect(await saldo(o.mpId)).toBe('1')
    expect(await entradas(o.mpId)).toBe(1)
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 cliente viejo sin «vi» en el PUT: otra recepción ya metió 5 y el PUT manda 5 recibidos: 200 sin sumar (Codex r5 #1)', async () => {
    const o = await orden('put-sin-vi')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'almacen-a')

    await expect(
      updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 }),
    ).resolves.toBeUndefined()

    expect(await recibido(o.renglon)).toBe('5')
    expect(await saldo(o.mpId)).toBe('5')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 dos entregas distintas del mismo renglón a la vez, las dos con «vi 0» y su número: una entra y la otra contesta 409', async () => {
    const o = await orden('dos-a-la-vez')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
    })
    const pidEstorbo = await e.pid
    const resultados = Promise.allSettled([
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-a', 'envio-a'),
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-b', 'envio-b'),
    ])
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

    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const rechazo = r.find(x => x.status === 'rejected') as PromiseRejectedResult
    expect(rechazo.reason).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('1')
    expect(await saldo(o.mpId)).toBe('1')
    expect(await entradas(o.mpId)).toBe(1)
    expect(await lotes(o.mpId)).toBe(1)
    // Sólo la que entró deja constancia.
    expect(await constancias(o.orgId)).toBe(1)

    // Al reabrir, la segunda entrega ve «Ya recibidos 1» y vuelve a capturar 1: como es la MISMA cantidad de hace un momento, el
    // SERVIDOR pregunta «¿Son otras?» sin escribir (Codex r17 #6); con «Sí, llegaron otras» entra con un número nuevo.
    await expect(
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 1 }], 'almacen-b', 'envio-b2'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_LOOKS_REPEATED' })
    expect(await saldo(o.mpId)).toBe('1')
    await receiveStock(
      o.poId,
      o.venueId,
      [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 1 }],
      'almacen-b',
      'envio-b3',
      { confirmarRepetida: true },
    )
    expect(await saldo(o.mpId)).toBe('2')
  })

  it('cliente viejo sin «vi»: si la otra recepción CERRÓ la orden en medio, la tablet contesta el 400 del estado, como develop (Codex r5 #1)', async () => {
    const o = await orden('cerrada-en-medio')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
        undefined,
        [],
        undefined,
        false,
      )
      await updatePurchaseOrderStatusBasedOnItems(o.poId, undefined, tx)
    })
    const pidEstorbo = await e.pid
    const error = errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1'))
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toMatchObject({ statusCode: 400 })
    expect(await recibido(o.renglon)).toBe('10')
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 con «vi»: si la otra recepción CERRÓ la orden en medio, la tablet contesta 409 «La orden cambió» y no un 400 (Codex r1 #4)', async () => {
    const o = await orden('cerrada-en-medio-vi')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
        undefined,
        [],
        undefined,
        false,
      )
      await updatePurchaseOrderStatusBasedOnItems(o.poId, undefined, tx)
    })
    const pidEstorbo = await e.pid
    const error = errorDe(
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2, quantityReceivedBefore: 0 }], 'staff-1', 'envio-1'),
    )
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('10')
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 cliente viejo sin «vi» en el POST `/receive`: si otra recepción movió el renglón en medio, suma sobre lo de bajo el candado, como develop (Codex r5 #1)', async () => {
    const o = await orden('post-cruce')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 2 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const error = errorDe(
      receivePurchaseOrder(o.venueId, o.poId, {
        receivedDate: new Date().toISOString(),
        items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 2 }],
      }),
    )
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    // El POST manda lo que llegó AHORA (no un total): sin «vi», cada POST es una entrega más, como develop.
    expect(await error).toBeNull()
    expect(await recibido(o.renglon)).toBe('4')
    expect(await saldo(o.mpId)).toBe('4')
    expect(await entradas(o.mpId)).toBe(2)
  })

  it('🔴 el POST con «vi»: si otra recepción movió el renglón en medio, 409 «La orden cambió» sin sumar (Codex r1 #2)', async () => {
    const o = await orden('post-cruce-vi')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 2 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const error = errorDe(
      receivePurchaseOrder(o.venueId, o.poId, {
        receivedDate: new Date().toISOString(),
        items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 2, quantityReceivedBefore: 0 }],
      }),
    )
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('2')
    expect(await saldo(o.mpId)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('cliente viejo sin «vi» en el POST: si la otra recepción CERRÓ la orden en medio, el 409 de estado de develop (Codex r5 #1)', async () => {
    const o = await orden('post-cerrada')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
        undefined,
        [],
        undefined,
        false,
      )
      await updatePurchaseOrderStatusBasedOnItems(o.poId, undefined, tx)
    })
    const pidEstorbo = await e.pid
    const error = errorDe(
      receivePurchaseOrder(o.venueId, o.poId, {
        receivedDate: new Date().toISOString(),
        items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 2 }],
      }),
    )
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin

    expect(await error).toMatchObject({ statusCode: 409, message: 'La orden cambió de estado. Revisa su autorización y recepción.' })
    expect(await recibido(o.renglon)).toBe('10')
    expect(await entradas(o.mpId)).toBe(1)
  })

  // hz:b269897f:D1 · Codex r2 #1 con la dirección 1: el panel soltaba K1 tras el 409, ALMACÉN guardaba otra vez con K2 y una copia de K1
  // que seguía en la red entraba después: el mismo kilo dos veces. Ahora K1 lleva «vi 0» y su copia atrasada vuelve a chocar sola con la
  // orden de hoy, sin que el SERVIDOR guarde nada del rechazo.
  it('🔴 la tablet: una copia atrasada de K1 («vi 0») después de K2 contesta 409, sin escribir ni guardar constancia', async () => {
    const o = await orden('copia-atrasada')
    // ALMACÉN A recibe 2 con la orden bloqueada; K1 de ALMACÉN B (+1, «vi 0») espera.
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 2 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const enviarK1 = () =>
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-b', 'k1')
    const k1 = errorDe(enviarK1())
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin
    expect(await k1).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await desenlaceDe(o.orgId, 'k1')).toBeNull()

    // El panel suelta K1; ALMACÉN B reabre, ve «Ya recibidos 2» y guarda con K2: entra.
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 2 }], 'almacen-b', 'k2')
    expect(await recibido(o.renglon)).toBe('3')

    // Llega la copia atrasada de K1: el mismo 409, sin lote, sin movimiento y sin constancia nueva.
    expect(await errorDe(enviarK1())).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('3')
    expect(await saldo(o.mpId)).toBe('3')
    expect(await entradas(o.mpId)).toBe(2)
    expect(await lotes(o.mpId)).toBe(2)
    expect(await constancias(o.orgId)).toBe(1)
    expect(await desenlaceDe(o.orgId, 'k1')).toBeNull()
  })

  it('🔴 POS con PIN de gerente: la captura rebotó con 403, el panel recibió esas cajas en medio y el reenvío idéntico («vi 0», su número) contesta 409 sin sumar (hz:77bc0e80:D44)', async () => {
    const o = await orden('reenvio-tras-pin')
    // ENCARGADO captura 2 de 10 en el POS («vi 0», K1): el 403 de permiso no deja llegar nada aquí. ALMACÉN recibe esas 2 en el panel.
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2, quantityReceivedBefore: 0 }], 'almacen', 'panel-1')
    // GERENTE pone su PIN y el POS reenvía EL MISMO cuerpo.
    const reenvio = receiveStock(
      o.poId,
      o.venueId,
      [{ itemId: o.renglon, receivedQuantity: 2, quantityReceivedBefore: 0 }],
      'encargado',
      'k1',
    )
    expect(await errorDe(reenvio)).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('2')
    expect(await saldo(o.mpId)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
    expect(await desenlaceDe(o.orgId, 'k1')).toBeNull()
  })

  it('🔴 el reintento de un K1 que SÍ entró contesta «ya entró» aunque su «vi» ya no coincida con la orden', async () => {
    const o = await orden('reintento-que-entro')
    const enviarK1 = () =>
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2, quantityReceivedBefore: 0 }], 'staff-1', 'k1')

    await enviarK1()
    const reintento = await enviarK1()

    expect(reintento).toHaveProperty('recepcionYaRegistrada', true)
    expect(await recibido(o.renglon)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 el POST `/receive`: la copia atrasada de K1 («vi 0») no entra ni por el POST ni por la tablet (el POST no lee el número)', async () => {
    const o = await orden('copia-atrasada-post')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 2 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const fecha = new Date().toISOString()
    const enviarK1 = () =>
      receivePurchaseOrder(
        o.venueId,
        o.poId,
        { receivedDate: fecha, items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 1, quantityReceivedBefore: 0 }] },
        undefined,
      )
    const k1 = errorDe(enviarK1())
    try {
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pidEstorbo], consulta: /PurchaseOrder/ })).not.toBeNull()
    } finally {
      e.soltar()
    }
    await e.fin
    expect(await k1).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await desenlaceDe(o.orgId, 'k1')).toBeNull()

    await receivePurchaseOrder(
      o.venueId,
      o.poId,
      { receivedDate: fecha, items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 1, quantityReceivedBefore: 2 }] },
      undefined,
    )
    expect(await errorDe(enviarK1())).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(
      await errorDe(
        receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-b', 'k1'),
      ),
    ).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('3')
    expect(await saldo(o.mpId)).toBe('3')
    expect(await entradas(o.mpId)).toBe(2)
    expect(await constancias(o.orgId)).toBe(0)
  })

  it('🔴 dos copias de K1 a la vez detrás de otra recepción: las dos contestan 409 y no queda constancia', async () => {
    const o = await orden('dos-copias-k1')
    const e = estorbo(async tx => {
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${o.poId} FOR UPDATE`
      await applyItemReceiveStatusInTx(
        tx,
        o.venueId,
        o.poId,
        o.renglon,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 2 },
        undefined,
        [],
        undefined,
        false,
      )
    })
    const pidEstorbo = await e.pid
    const copias = Promise.allSettled([
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-b', 'k1'),
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1, quantityReceivedBefore: 0 }], 'almacen-b', 'k1'),
    ])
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
    const r = await copias

    expect(r.map(x => x.status)).toEqual(['rejected', 'rejected'])
    r.forEach(x => expect((x as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' }))
    expect(await constancias(o.orgId)).toBe(0)
    expect(await recibido(o.renglon)).toBe('2')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 dos entregas seguidas con «vi 0»: la segunda contesta 409 y queda un solo lote y un solo movimiento', async () => {
    const o = await orden('dos-vi-cero')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 3, quantityReceivedBefore: 0 }], 'almacen-a')
    const segunda = await errorDe(
      receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 3, quantityReceivedBefore: 0 }], 'almacen-b'),
    )

    expect(segunda).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('3')
    expect(await lotes(o.mpId)).toBe(1)
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 el POST con «vi 0» sobre una orden que otra recepción ya completó: 409 «La orden cambió», no el 400 del estado', async () => {
    const o = await orden('post-orden-completa')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 10 }], 'almacen-a')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)

    const error = await errorDe(
      receivePurchaseOrder(o.venueId, o.poId, {
        receivedDate: new Date().toISOString(),
        items: [{ purchaseOrderItemId: o.renglon, quantityReceived: 2, quantityReceivedBefore: 0 }],
      }),
    )

    expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('10')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 el PUT «Dañado» con «vi 0» después de otra entrega: 409 y no revierte lo que entró', async () => {
    const o = await orden('put-danado-vi-cero')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'almacen-a')

    const error = await errorDe(
      updatePurchaseOrderItemStatus(o.venueId, o.poId, o.renglon, {
        receiveStatus: PurchaseOrderItemStatus.DAMAGED,
        quantityReceivedBefore: 0,
      }),
    )

    expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
    expect(await recibido(o.renglon)).toBe('5')
    expect(await saldo(o.mpId)).toBe('5')
    expect(await entradas(o.mpId)).toBe(1)
  })

  it('🔴 «Recibir todo» en una orden reabierta no cambia el sello de quien recibió primero (r4 #10)', async () => {
    const o = await orden('recibir-todo-reabierta')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 4 }], 'gerente-a')
    const antes = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(antes.receivedBy).toBe('gerente-a')
    // Alguien la regresa a «Enviada» (reabrir) y otro toca «Recibir todo».
    await prisma.purchaseOrder.update({ where: { id: o.poId }, data: { status: PurchaseOrderStatus.SHIPPED } })

    await receiveAllItems(o.venueId, o.poId, {}, 'gerente-b')

    const despues = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(despues.status).toBe(PurchaseOrderStatus.RECEIVED)
    expect(despues.receivedBy).toBe('gerente-a')
    expect(despues.receivedDate).toEqual(antes.receivedDate)
    expect(await recibido(o.renglon)).toBe('10')
  })

  it('🔴 la primera entrega con mercancía reemplaza un sello que no respaldaba nada (r4 #10)', async () => {
    const o = await orden('sello-sin-mercancia')
    await prisma.purchaseOrder.update({
      where: { id: o.poId },
      data: { receivedBy: 'quien-no-recibio', receivedDate: new Date('2026-08-01T12:00:00.000Z') },
    })

    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2, quantityReceivedBefore: 0 }], 'gerente-a')

    const orden2 = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(orden2.receivedBy).toBe('gerente-a')
    expect(orden2.receivedDate!.getTime()).toBeGreaterThan(new Date('2026-08-01T12:00:00.000Z').getTime())
  })

  it('💰 una entrega de 1.5 kg: el lote, el movimiento y el saldo llevan el mismo número (hz:b269897f:D1, condición de D41)', async () => {
    const o = await orden('mismo-numero')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1.5 }], 'staff-1', 'envio-1')

    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { rawMaterialId: o.mpId } })
    const movimiento = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { rawMaterialId: o.mpId } })
    expect(lote.initialQuantity.toString()).toBe('1.5')
    expect(movimiento.quantity.toString()).toBe('1.5')
    expect(movimiento.newStock.minus(movimiento.previousStock).toString()).toBe('1.5')
    expect(await saldo(o.mpId)).toBe('1.5')
    expect(await recibido(o.renglon)).toBe('1.5')
  })

  it('🔴 con número, más de 3 decimales exactos se rechaza sin tocar nada y el número sigue libre (Codex código r1 a r5)', async () => {
    const o = await orden('decimales-con-numero')
    await prisma.rawMaterial.update({ where: { id: o.mpId }, data: { unit: Unit.GRAM } })
    for (const cantidad of [0.0004, 0.0000000009]) {
      const error = await errorDe(
        receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: cantidad }], 'staff-1', 'envio-1'),
      )
      expect(error).toMatchObject({ statusCode: 400 })
    }

    expect(await entradas(o.mpId)).toBe(0)
    expect(await constancias(o.orgId)).toBe(0)
    const corregido = await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'envio-1')
    expect(corregido).not.toHaveProperty('recepcionYaRegistrada', true)
    expect(await recibido(o.renglon)).toBe('2')
    expect(await constancias(o.orgId)).toBe(1)
  })

  it('🔴 con número, 3 decimales exactos entran, suben «Ya recibidos» y gastan el número (también con un entero grande)', async () => {
    const o = await orden('tres-decimales-exactos')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.623 }], 'staff-1', 'envio-1')

    expect(await recibido(o.renglon)).toBe('0.623')
    expect(await constancias(o.orgId)).toBe(1)
    const otra = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1 }], 'staff-1', 'envio-1'))
    expect(otra).toMatchObject({ statusCode: 409, code: 'RECEIVE_KEY_REUSED' })
    expect(new Prisma.Decimal(16777216.001).decimalPlaces()).toBe(3)
  })

  it('sin número, una fracción de más de 3 decimales se porta como hoy', async () => {
    const o = await orden('cuatro-decimales-sin-numero')
    await expect(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1.0004 }], 'staff-1')).resolves.toBeDefined()
  })

  // Codex r6 #3 (hz:b269897f:D1): 0.0004 kg queda en 0.000 kg en el inventario (3 decimales). Antes se guardaba «Recibido» sin lote ni
  // movimiento y la orden podía cerrarse; ahora se rechaza sin escribir, con o sin número.
  it('🔴 una entrega que en el inventario queda en 0 se rechaza sin escribir nada, también sin número (Codex r6 #3)', async () => {
    const o = await orden('entrega-en-cero')
    const error = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.0004 }], 'staff-1'))

    expect(error).toMatchObject({ statusCode: 400 })
    expect(await recibido(o.renglon)).toBe('0')
    expect(await saldo(o.mpId)).toBe('0')
    expect(await prisma.stockBatch.count({ where: { rawMaterialId: o.mpId } })).toBe(0)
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
  // ── El panel (DASHBOARD) recibe por la misma puerta: «¿Cuántos llegaron ahora?» con su número (hz:a66e7173:D14) ──
  it('🔴 completar el renglón con decimales: 0.6 guardados + 1.1 ahora de 1.7 entra (suma con Decimal; Codex D14 r3 #3)', async () => {
    const o = await orden('completa-decimal', 1.7)
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.6 }], 'staff-1', 'panel-1')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1.1 }], 'staff-1', 'panel-2')

    expect(await recibido(o.renglon)).toBe('1.7')
    expect(await saldo(o.mpId)).toBe('1.7')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)
  })

  it('🔴 dos gerentes, cada uno «llegaron 5» con su número: suman 10 (Codex D14 r3 #1)', async () => {
    const o = await orden('dos-gerentes')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'gerente-a', 'panel-a')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'gerente-b', 'panel-b')

    expect(await recibido(o.renglon)).toBe('10')
    expect(await saldo(o.mpId)).toBe('10')
    expect(await entradas(o.mpId)).toBe(2)
  })

  it('el tope sigue en el servidor: pasar de lo ordenado con decimales se rechaza sin tocar nada', async () => {
    const o = await orden('tope-decimal', 1.7)
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 0.6 }], 'staff-1', 'panel-1')
    const error = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 1.101 }], 'staff-1', 'panel-2'))

    expect(error).toMatchObject({ statusCode: 400 })
    expect(await recibido(o.renglon)).toBe('0.6')
    expect(await constancias(o.orgId)).toBe(1)
  })

  it('🔴 el panel recibe sobre un borrador, como con su PUT de siempre; la tablet no (Codex D14 r4 #4)', async () => {
    const o = await orden('borrador')
    await prisma.purchaseOrder.update({ where: { id: o.poId }, data: { status: PurchaseOrderStatus.DRAFT } })

    const tablet = await errorDe(receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'tableta-1'))
    expect(tablet).toMatchObject({ statusCode: 400 })
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'panel-1', { permitirBorrador: true })

    expect(await recibido(o.renglon)).toBe('2')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.PARTIAL)
  })

  it('🔴 una entrega parcial deja la orden «Parcial», y recibir el resto con otro renglón «Dañado» la cierra (Codex D14 r4 #1)', async () => {
    const o = await orden('danado-y-resto')
    const danado = await prisma.purchaseOrderItem.create({
      data: {
        purchaseOrderId: o.poId,
        rawMaterialId: o.mpId,
        quantityOrdered: N(4),
        quantityReceived: N(0),
        unit: 'KILOGRAM',
        unitPrice: N(10),
        total: N(40),
        receiveStatus: PurchaseOrderItemStatus.DAMAGED,
      },
    })
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'staff-1', 'panel-1')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.PARTIAL)

    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], 'staff-1', 'panel-2')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)
    expect(await recibido(danado.id)).toBe('0')
  })

  it('🔴 la orden queda a nombre de quien recibió la PRIMERA parte; quien completa no lo borra (Codex D14 r5 #8)', async () => {
    const o = await orden('primer-receptor')
    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 4 }], 'gerente-a', 'panel-a')
    const tras1 = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(tras1.status).toBe(PurchaseOrderStatus.PARTIAL)
    expect(tras1.receivedBy).toBe('gerente-a')
    expect(tras1.receivedDate).not.toBeNull()

    await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 6 }], 'gerente-b', 'panel-b')
    const tras2 = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: o.poId } })
    expect(tras2.status).toBe(PurchaseOrderStatus.RECEIVED)
    expect(tras2.receivedBy).toBe('gerente-a')
    expect(tras2.receivedDate).toEqual(tras1.receivedDate)
  })

  // hz:b269897f:D1, founder 8-dic «A»: ENCARGADO no vio que su entrega entró y vuelve a capturar lo mismo sobre «Recibido» ya al día.
  // El SERVIDOR pregunta «¿Son otras?» (409 sin escribir nada) si el renglón recibió esa MISMA cantidad hace menos de 10 min.
  describe('«¿Son otras?»: la misma entrega capturada otra vez', () => {
    const vio = (o: { renglon: string }, cantidad: number, antes: number) => [
      { itemId: o.renglon, receivedQuantity: cantidad, quantityReceivedBefore: antes },
    ]

    it('🔴 recapturar 2 sobre «Recibido: 2» a los pocos minutos contesta 409 «¿Son otras?» y no suma nada', async () => {
      const o = await orden('otras-409')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'otras-a')

      const error = (await errorDe(receiveStock(o.poId, o.venueId, vio(o, 2, 2), 'staff-1', 'otras-b'))) as any

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_LOOKS_REPEATED' })
      expect(error.details.repetidos).toEqual([expect.objectContaining({ itemId: o.renglon, cantidad: 2 })])
      expect(error.details.repetidos[0].recibidoEn).toEqual(expect.any(String))
      expect(await recibido(o.renglon)).toBe('2')
      expect(await saldo(o.mpId)).toBe('2')
      expect(await entradas(o.mpId)).toBe(1)
      expect(await constancias(o.orgId)).toBe(1)
    })

    it('🔴 «Sí, llegaron otras» (confirmarRepetida) la recibe: quedan 4', async () => {
      const o = await orden('otras-si')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'si-a')

      await receiveStock(o.poId, o.venueId, vio(o, 2, 2), 'staff-1', 'si-b', { confirmarRepetida: true })

      expect(await recibido(o.renglon)).toBe('4')
      expect(await saldo(o.mpId)).toBe('4')
      expect(await entradas(o.mpId)).toBe(2)
    })

    it('otra cantidad no pregunta: 2 y luego 3 suman 5', async () => {
      const o = await orden('otras-distinta')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'dist-a')
      await receiveStock(o.poId, o.venueId, vio(o, 3, 2), 'staff-1', 'dist-b')

      expect(await recibido(o.renglon)).toBe('5')
    })

    it('pasados 10 min no pregunta', async () => {
      const o = await orden('otras-vieja')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'vieja-a')
      await prisma.purchaseOrderItem.update({ where: { id: o.renglon }, data: { lastReceiptAt: new Date(Date.now() - 11 * 60_000) } })

      await receiveStock(o.poId, o.venueId, vio(o, 2, 2), 'staff-1', 'vieja-b')

      expect(await recibido(o.renglon)).toBe('4')
    })

    it('sin «vi» (la tablet publicada) no pregunta, como `develop`', async () => {
      const o = await orden('otras-sin-vi')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'sinvi-a')
      await receiveStock(o.poId, o.venueId, [{ itemId: o.renglon, receivedQuantity: 2 }], 'staff-1', 'sinvi-b')

      expect(await recibido(o.renglon)).toBe('4')
    })

    it('🔴 bajar «Recibido» borra la última entrega: después de corregir a 0, capturar 2 no pregunta', async () => {
      const o = await orden('otras-correccion')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'corr-a')
      expect((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: o.renglon } })).lastReceiptQuantity?.toString()).toBe('2')
      await prisma.purchaseOrderItem.update({ where: { id: o.renglon }, data: { quantityReceived: N(0) } })
      const tras = await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: o.renglon } })
      expect(tras.lastReceiptAt).toBeNull()
      expect(tras.lastReceiptQuantity).toBeNull()
    })

    it('🔴 nombra a quien recibió sólo si fue la única persona que tocó el renglón; si otra lo guardó después, sin nombre (Codex r17 #5)', async () => {
      const o = await orden('otras-quien')
      const persona = (firstName: string) =>
        prisma.staff.create({ data: { firstName, lastName: 'Prueba', email: `${firstName.toLowerCase()}-${sufijo()}@avoqado.test` } })
      const ana = await persona('Ana')
      const luis = await persona('Luis')
      staffIds.push(ana.id, luis.id)
      // El arnés de integración apaga la bitácora (`logAction` es un mock): sólo en esta prueba escribe de verdad.
      const bitacora = jest.requireMock('@/services/dashboard/activity-log.service').logAction as jest.Mock
      bitacora.mockImplementation(jest.requireActual('@/services/dashboard/activity-log.service').logAction)
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), ana.id, 'quien-a')
      bitacora.mockReset()
      // La bitácora se escribe después de confirmar, sin esperarla: se espera a que aparezca.
      for (let i = 0; i < 40 && (await prisma.activityLog.count({ where: { venueId: o.venueId, staffId: ana.id } })) < 2; i++) {
        await new Promise(r => setTimeout(r, 50))
      }

      const conAna = (await errorDe(receiveStock(o.poId, o.venueId, vio(o, 2, 2), ana.id, 'quien-b'))) as any
      expect(conAna.details.repetidos[0].por).toBe('Ana Prueba')

      // LUIS recibe OTROS renglones de la orden: su asiento de la orden entera y los de otro renglón no lo vuelven quien recibió la
      // harina (Codex r18 #3).
      await prisma.activityLog.createMany({
        data: [
          { staffId: luis.id, venueId: o.venueId, action: 'PURCHASE_ORDER_RECEIVED', entity: 'PurchaseOrder', entityId: o.poId, data: {} },
          ...Array.from({ length: 55 }, () => ({
            staffId: luis.id,
            venueId: o.venueId,
            action: 'PURCHASE_ORDER_ITEM_RECEIVED',
            entity: 'PurchaseOrder',
            entityId: o.poId,
            data: { purchaseOrderItemId: 'otro-renglon', quantityReceived: 1 },
          })),
        ],
      })
      const conLuisEnOtros = (await errorDe(receiveStock(o.poId, o.venueId, vio(o, 2, 2), ana.id, 'quien-b2'))) as any
      expect(conLuisEnOtros.details.repetidos[0].por).toBe('Ana Prueba')

      // LUIS guarda el renglón sin cambiar nada (el PUT deja su asiento aunque no entre mercancía).
      await prisma.activityLog.create({
        data: {
          staffId: luis.id,
          venueId: o.venueId,
          action: 'PURCHASE_ORDER_ITEM_RECEIVED',
          entity: 'PurchaseOrder',
          entityId: o.poId,
          data: { purchaseOrderItemId: o.renglon, quantityReceived: 2 },
        },
      })
      const conDos = (await errorDe(receiveStock(o.poId, o.venueId, vio(o, 2, 2), ana.id, 'quien-c'))) as any
      expect(conDos.code).toBe('RECEIVE_LOOKS_REPEATED')
      expect(conDos.details.repetidos[0].por).toBeUndefined()
    })

    it('🔴 la misma llave repetida sigue contestando «ya entró», sin preguntar (respuesta perdida del MISMO envío)', async () => {
      const o = await orden('otras-misma-llave')
      await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'misma')

      const segunda = await receiveStock(o.poId, o.venueId, vio(o, 2, 0), 'staff-1', 'misma')

      expect(segunda).toHaveProperty('recepcionYaRegistrada', true)
      expect(await recibido(o.renglon)).toBe('2')
    })
  })
})
