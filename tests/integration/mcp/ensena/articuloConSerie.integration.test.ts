/** hz:39ee10e9:D9 · `mark_serialized_item` y `record_serialized_sale`: de qué venta y de quién es el artículo, y qué se guarda de lo que se pidió. */
import prisma from '@/utils/prismaClient'
import { registerSerializedTools } from '@/mcp/tools/serialized'
import { registerManualSaleTools } from '@/mcp/tools/manualSale'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena, type Parte } from '../../../__helpers__/ensenaLoQueGuarda'
import { type McpScope, resolveScope } from '@/mcp/scope'
import { llaveDeLaSim } from '@/services/dashboard/manualSale.service'
import { serializedInventoryService } from '@/services/serialized-inventory/serializedInventory.service'
import { conectarPorElCatalogo } from '../../../__helpers__/mcp-por-el-catalogo'
import { orden } from '../../commission/_mundoComisiones'
import { confirmarMientras, laFila, mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('serie', (s, scope) => {
  registerSerializedTools(s, scope)
  registerManualSaleTools(s, scope)
})
let categoria: string
let n = 0

beforeAll(async () => {
  const { venueId, orgId, owner } = mundo.m
  const modulo = await prisma.module.upsert({
    where: { code: 'SERIALIZED_INVENTORY' },
    update: {},
    create: { code: 'SERIALIZED_INVENTORY', name: 'Artículos con serie', defaultConfig: {} },
  })
  await prisma.venueModule.create({ data: { venueId, moduleId: modulo.id, enabled: true, enabledBy: owner } })
  categoria = (await prisma.itemCategory.create({ data: { organizationId: orgId, name: 'Chip' } })).id
})
afterAll(async () => {
  if (!mundo.m) return
  const suyos = { OR: [{ venueId: mundo.m.venueId }, { organizationId: mundo.m.orgId }] }
  await prisma.serializedItemCustodyEvent.deleteMany({ where: { serializedItem: suyos } })
  await prisma.serializedItem.deleteMany({ where: suyos })
  await prisma.itemCategory.deleteMany({ where: { organizationId: mundo.m.orgId } })
  await prisma.venueModule.deleteMany({ where: { venueId: mundo.m.venueId } })
  await prisma.organizationModule.deleteMany({ where: { organizationId: mundo.m.orgId } })
  await prisma.saleVerification.deleteMany({ where: { venueId: mundo.m.venueId } })
})

const nombreDe = async (id: string) => {
  const s = await prisma.staff.findUniqueOrThrow({ where: { id }, select: { firstName: true, lastName: true } })
  return `${s.firstName} ${s.lastName}`.trim()
}
const articulo = (data: Record<string, unknown> = {}) =>
  prisma.serializedItem.create({
    data: { venueId: mundo.m.venueId, categoryId: categoria, serialNumber: `D9SERIE${++n}`, createdBy: mundo.m.owner, ...data } as never,
  })
/** Vendido en una cuenta de verdad y todavía a cargo de quien lo vendió. */
async function vendido() {
  const cuenta = await prisma.order.findUniqueOrThrow({ where: { id: await orden(mundo.m, { subtotal: 150 }) } })
  const renglon = await prisma.orderItem.create({
    data: { orderId: cuenta.id, productName: 'Chip', quantity: 1, unitPrice: 150, taxAmount: 0, total: 150 },
  })
  const item = await articulo({
    status: 'SOLD',
    custodyState: 'SOLD',
    soldAt: new Date(),
    orderItemId: renglon.id,
    assignedPromoterId: mundo.m.bea,
    assignedPromoterAt: new Date(),
    assignedSupervisorId: mundo.m.owner,
    assignedSupervisorAt: new Date(),
  })
  return { cuenta, renglon, item }
}
const conocidos = () => [mundo.m.venueId, mundo.m.owner, mundo.m.bea, mundo.m.orgId, categoria]
const cambia = (id: string, de: Record<string, unknown>, a: Record<string, unknown>): Efecto => ({
  tabla: 'SerializedItem',
  es: { id },
  de,
  a,
})

ensena('mark_serialized_item', 'devuelto, con su venta', ['venueId', 'serialNumber', 'action=returned'], async () => {
  const { cuenta, renglon, item } = await vendido()
  return {
    c: mundo.c,
    conocidos: conocidos(),
    // Se escribe como se lee en la caja: en minúsculas también es el mismo.
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber.toLowerCase(), action: 'returned' },
    mensaje: [
      {
        dice: `«${item.serialNumber}» (Chip) queda como devuelto y regresa al almacén.`,
        guarda: cambia(item.id, { status: 'SOLD', custodyState: 'SOLD' }, { status: 'RETURNED', custodyState: 'ADMIN_HELD' }),
      },
      {
        dice: `Se desliga de la venta ${cuenta.orderNumber},`,
        guarda: cambia(item.id, { orderItemId: renglon.id }, { orderItemId: null }),
      },
      {
        dice: 'que no cambia: aquí no se le devuelve dinero al cliente.',
        sigueIgual: { tabla: 'Order', es: { id: cuenta.id, total: 150, status: cuenta.status, paymentStatus: cuenta.paymentStatus } },
      },
      {
        dice: `Ya no está a cargo de ${await nombreDe(mundo.m.bea)} ni de ${await nombreDe(mundo.m.owner)}.`,
        guarda: cambia(
          item.id,
          { assignedPromoterId: mundo.m.bea, assignedSupervisorId: mundo.m.owner },
          { assignedPromoterId: null, assignedPromoterAt: null, assignedSupervisorId: null, assignedSupervisorAt: null },
        ),
      },
    ],
    datos: {
      change: {
        serialNumber: item.serialNumber,
        action: 'returned',
        effect: 'queda como devuelto y regresa al almacén',
        sale: cuenta.orderNumber,
        heldBy: [await nombreDe(mundo.m.bea), await nombreDe(mundo.m.owner)],
      },
    },
    contesta: { ok: true, item: { serialNumber: item.serialNumber, status: 'RETURNED', custodyState: 'ADMIN_HELD' } },
  }
})

/** Con ficha de la organización, la serie es el mismo artículo en todas sus sucursales; sin ella, en otra puede ser uno distinto. */
const noSeVende = (donde: 'ninguna' | 'esta') => ({
  dice: `Ya no se puede empezar una venta con él en ${donde} sucursal; una que ya estuviera abierta sí puede terminar.`,
  regla: 'abajo se intenta vender en las dos sucursales; la ya abierta: tests/integration/tpv/ventaDeCampo («con la venta ya abierta»)',
})

ensena('mark_serialized_item', 'dañado, con su venta', ['venueId', 'serialNumber', 'action=damaged'], async () => {
  const { cuenta, renglon, item } = await vendido()
  const promotor = await nombreDe(mundo.m.bea)
  await prisma.serializedItem.update({ where: { id: item.id }, data: { assignedSupervisorId: null, assignedSupervisorAt: null } })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber, action: 'damaged' },
    mensaje: [
      {
        dice: `«${item.serialNumber}» (Chip) queda como dañado y regresa al almacén.`,
        guarda: cambia(item.id, { status: 'SOLD', custodyState: 'SOLD' }, { status: 'DAMAGED', custodyState: 'ADMIN_HELD' }),
      },
      noSeVende('esta'),
      {
        dice: `Sigue ligado a la venta ${cuenta.orderNumber},`,
        sigueIgual: { tabla: 'SerializedItem', es: { id: item.id, orderItemId: renglon.id } },
      },
      {
        dice: 'que no cambia: aquí no se le devuelve dinero al cliente.',
        sigueIgual: { tabla: 'Order', es: { id: cuenta.id, total: 150, status: cuenta.status, paymentStatus: cuenta.paymentStatus } },
      },
      {
        dice: `Ya no está a cargo de ${promotor}.`,
        guarda: cambia(item.id, { assignedPromoterId: mundo.m.bea }, { assignedPromoterId: null, assignedPromoterAt: null }),
      },
    ],
    datos: {
      change: {
        serialNumber: item.serialNumber,
        action: 'damaged',
        effect: 'queda como dañado y regresa al almacén',
        sale: cuenta.orderNumber,
        heldBy: [promotor],
      },
    },
    contesta: { ok: true, item: { serialNumber: item.serialNumber, status: 'DAMAGED', custodyState: 'ADMIN_HELD' } },
  }
})

ensena('mark_serialized_item', 'dañado, sin vender', ['venueId', 'serialNumber', 'action=damaged'], async () => {
  const item = await articulo()
  await articulo({ venueId: null, organizationId: mundo.m.orgId, serialNumber: item.serialNumber })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber, action: 'damaged' },
    mensaje: [
      {
        dice: `«${item.serialNumber}» (Chip) queda como dañado`,
        guarda: cambia(item.id, { status: 'AVAILABLE' }, { status: 'DAMAGED' }),
      },
      { dice: 'y sigue en el almacén.', sigueIgual: { tabla: 'SerializedItem', es: { id: item.id, custodyState: 'ADMIN_HELD' } } },
      { dice: 'Deja de contarse como disponible.', guarda: cambia(item.id, { status: 'AVAILABLE' }, { status: 'DAMAGED' }) },
      noSeVende('ninguna'),
    ],
    datos: {
      change: {
        serialNumber: item.serialNumber,
        action: 'damaged',
        effect: 'queda como dañado y sigue en el almacén',
        sale: null,
        heldBy: [],
      },
    },
    contesta: { ok: true, item: { serialNumber: item.serialNumber, status: 'DAMAGED', custodyState: 'ADMIN_HELD' } },
  }
})

ensena('mark_serialized_item', 'devuelto, uno que estaba dañado', ['venueId', 'serialNumber', 'action=returned'], async () => {
  const item = await articulo({ status: 'DAMAGED' })
  return {
    c: mundo.c,
    conocidos: conocidos(),
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber, action: 'returned' },
    mensaje: [
      {
        dice: `«${item.serialNumber}» (Chip) queda como devuelto`,
        guarda: cambia(item.id, { status: 'DAMAGED' }, { status: 'RETURNED' }),
      },
      { dice: 'y sigue en el almacén.', sigueIgual: { tabla: 'SerializedItem', es: { id: item.id, custodyState: 'ADMIN_HELD' } } },
      {
        dice: 'Se le quita la marca de dañado, que impedía empezar a venderlo;',
        guarda: cambia(item.id, { status: 'DAMAGED' }, { status: 'RETURNED' }),
      },
      {
        dice: 'si otro registro de este mismo artículo sigue dañado, todavía no se puede empezar una venta con él.',
        regla: 'abajo se intenta vender',
      },
    ],
    datos: {
      change: {
        serialNumber: item.serialNumber,
        action: 'returned',
        effect: 'queda como devuelto y sigue en el almacén',
        sale: null,
        heldBy: [],
      },
    },
    contesta: { ok: true, item: { serialNumber: item.serialNumber, status: 'RETURNED', custodyState: 'ADMIN_HELD' } },
  }
})

it('🔴 un dañado no se empieza a vender en su sucursal, ni en las demás si es de la organización; al devolverlo sí, si no tiene otra ficha dañada', async () => {
  const { venueId, orgId } = mundo.m
  const { id: moduleId } = await prisma.module.findUniqueOrThrow({ where: { code: 'SERIALIZED_INVENTORY' } })
  const prendido = { venueModules: { create: { moduleId, enabled: true, enabledBy: mundo.m.owner } } }
  const otra = await prisma.venue.create({ data: { organizationId: orgId, name: 'Otra', slug: `d9-otra-${venueId}`, ...prendido } })
  const { id, serialNumber } = await articulo()
  const marcar = async (action: 'damaged' | 'returned') => {
    const v = await mundo.c.call('mark_serialized_item', { venueId, serialNumber, action })
    const listo = await mundo.c.call('mark_serialized_item', {
      ...v.confirmationArguments,
      confirm: true,
      confirmationToken: v.confirmationToken,
    })
    expect(listo).toMatchObject({ ok: true })
    const status = action === 'damaged' ? 'DAMAGED' : 'RETURNED'
    expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status })
    return v.message as string
  }
  const vender = (donde: string) => serializedInventoryService.scan(donde, serialNumber)
  // Sin ficha de la organización, la misma serie en otra sucursal es otro artículo: allá se sigue vendiendo.
  const deAlla = await articulo({ venueId: otra.id, serialNumber })
  expect(await marcar('damaged')).toContain('en esta sucursal;')
  await expect(vender(venueId)).rejects.toMatchObject({ code: 'ITEM_DAMAGED' })
  expect(await vender(otra.id)).toMatchObject({ status: 'available' })
  await marcar('returned')
  await prisma.serializedItem.delete({ where: { id: deAlla.id } })

  const deLaOrg = await articulo({ venueId: null, organizationId: orgId, serialNumber })
  expect(await marcar('damaged')).toContain('en ninguna sucursal;')
  for (const donde of [venueId, otra.id]) await expect(vender(donde)).rejects.toMatchObject({ code: 'ITEM_DAMAGED' })
  await marcar('returned')
  for (const donde of [venueId, otra.id]) expect(await vender(donde)).toMatchObject({ status: 'available' })
  await marcar('damaged')
  await prisma.serializedItem.update({ where: { id: deLaOrg.id }, data: { status: 'DAMAGED' } })
  await marcar('returned')
  await expect(vender(venueId)).rejects.toMatchObject({ code: 'ITEM_DAMAGED' })
  await prisma.venue.delete({ where: { id: otra.id } })
})

it('🔴 si pasa a otra persona mientras se lee, no se marca', async () => {
  const item = await articulo({ custodyState: 'PROMOTER_HELD', assignedPromoterId: mundo.m.bea, assignedPromoterAt: new Date() })
  await comprobarQueSeDetiene(mundo.c, 'mark_serialized_item', {
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber, action: 'damaged' },
    entretanto: () => prisma.serializedItem.update({ where: { id: item.id }, data: { assignedPromoterId: mundo.m.owner } }),
  })
})

it('🔴 lo venden justo al guardar: no le quita la venta', async () => {
  const item = await articulo()
  const { renglon } = await vendido()
  const visto = { id: item.id, status: item.status, orderItemId: null, custodyState: item.custodyState }
  await prisma.serializedItem.updateMany({ where: { orderItemId: renglon.id }, data: { orderItemId: null } })
  await prisma.serializedItem.update({ where: { id: item.id }, data: { status: 'SOLD', custodyState: 'SOLD', orderItemId: renglon.id } })
  await expect(serializedInventoryService.markAsReturned(mundo.m.venueId, item.serialNumber, visto)).rejects.toMatchObject({
    code: 'P2025',
  })
  expect(await prisma.serializedItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({
    status: 'SOLD',
    orderItemId: renglon.id,
  })
})

it('con un puesto que no ve la custodia, no dice quién lo traía', async () => {
  const { m } = mundo
  const scope = { ...(await resolveScope(m.owner, m.orgId)), scopes: ['mcp:read', 'mcp:write'] } as McpScope
  scope.perVenueAccess.set(m.venueId, {
    ...scope.perVenueAccess.get(m.venueId)!,
    role: 'CASHIER',
    corePermissions: ['inventory:adjust'],
  } as never)
  const c = await conectarPorElCatalogo(s => registerSerializedTools(s, scope), scope)
  try {
    const { item } = await vendido()
    const v = await c.call('mark_serialized_item', { venueId: m.venueId, serialNumber: item.serialNumber, action: 'returned' })
    expect(v.change.heldBy).toEqual(['quien lo traía'])
    expect(v.message).toContain('Ya no está a cargo de quien lo traía.')
    expect(JSON.stringify(v)).not.toMatch(/(bea|owner) QA/)
  } finally {
    await c.close()
  }
})

it('no existe en esa sucursal: lo dice en vez de pedir el sí', async () => {
  expect(await mundo.c.call('mark_serialized_item', { venueId: mundo.m.venueId, serialNumber: 'NO-EXISTE', action: 'returned' })).toEqual({
    ok: false,
    error: 'No encontré «NO-EXISTE» en esta sucursal.',
  })
})

// ---------------------------------------------------------------- la venta hecha fuera de la terminal

const sim = () =>
  articulo({ venueId: null, organizationId: mundo.m.orgId, assignedSupervisorId: mundo.m.owner, custodyState: 'SUPERVISOR_HELD' })
const MEDIODIA = '2026-07-05T18:00:00' // mediodía en la tienda
const prenderNumero = async (enabled: boolean) => {
  const modulo = await prisma.module.findUniqueOrThrow({ where: { code: 'SERIALIZED_INVENTORY' } })
  await prisma.organizationModule.upsert({
    where: { organizationId_moduleId: { organizationId: mundo.m.orgId, moduleId: modulo.id } },
    update: { config: { features: { linkingNumber: enabled } } },
    create: {
      organizationId: mundo.m.orgId,
      moduleId: modulo.id,
      enabled: true,
      enabledBy: mundo.m.owner,
      config: { features: { linkingNumber: enabled } },
    } as never,
  })
}

async function venta(o: {
  pedir: Record<string, unknown>
  monto: number
  forma: string
  method: string
  tipo: string
  estado: 'COMPLETED' | 'REJECTED'
  partes: Parte[]
  cambio: Record<string, unknown>
  item?: Awaited<ReturnType<typeof sim>>
  fichaDeLaTienda?: string
}): Promise<Caso & Pick<typeof mundo, 'c'>> {
  const item = o.item ?? (await sim())
  const vendedor = await nombreDe(mundo.m.bea)
  const tienda = await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId }, select: { name: true } })
  const de = { venueId: mundo.m.venueId }
  return {
    c: mundo.c,
    conocidos: conocidos(),
    interno: {
      'Order.orderNumber': 'su folio, que nace al guardarse',
      'Order.type': 'la marca de venta hecha fuera de la terminal',
      'Order.source': 'la marca de venta hecha fuera de la terminal',
      'Order.posRawData': 'la marca de venta hecha fuera de la terminal',
      'Order.contratoDePrecio': 'no se sabe si el importe traía IVA',
      'Order.taxAmount': 'no se sabe si el importe traía IVA',
      'Order.subtotal': 'el mismo importe, que va en `total`',
      'Order.completedAt': [MEDIODIA, 'la fecha de la venta, que ya se dijo'],
      'Order.createdById': [mundo.m.owner, 'quien la registra es quien confirma'],
      'Order.status': ['COMPLETED', 'una venta ya hecha nace terminada'],
      'OrderItem.productName': 'el tipo de SIM, que va en `simType`',
      'OrderItem.taxAmount': 'no se sabe si el importe traía IVA',
      'OrderItem.createdAt': 'cuándo se capturó el renglón: la fecha de la venta es la de su cuenta',
      'Payment.source': 'la marca de venta hecha fuera de la terminal',
      'Payment.externalSource': 'la marca de venta hecha fuera de la terminal',
      'Payment.processorData': 'la marca de venta hecha fuera de la terminal',
      'Payment.fundsFlow': 'ese dinero no pasa por la caja de la tienda',
      'Payment.feePercentage': 'no cobra comisión de tarjeta',
      'Payment.feeAmount': 'no cobra comisión de tarjeta',
      'Payment.processedById': [mundo.m.owner, 'quien la registra es quien confirma'],
      'SaleVerification.reviewedById': [mundo.m.owner, 'quien la registra es quien confirma'],
      'SaleVerification.reviewedAt': [MEDIODIA, 'la fecha de la venta, que ya se dijo'],
      'SaleVerification.inventoryDeducted': 'el SIM no lleva existencias por cantidad',
      'SaleVerification.linkingNumberSource': 'la marca de venta hecha fuera de la terminal',
      'SaleVerification.linkingNumberSetAt': 'cuándo se capturó',
      'SaleVerification.portedNumberSource': 'la marca de venta hecha fuera de la terminal',
      'SaleVerification.portedNumberSetAt': 'cuándo se capturó',
      SerializedItemCustodyEvent: 'el historial de por dónde pasó el SIM',
      'SerializedItemCustodyEvent.fromStaffId': [mundo.m.owner, 'quien lo traía'],
      'SerializedItemCustodyEvent.actorStaffId': [mundo.m.owner, 'quien la registra es quien confirma'],
      'SerializedItem.soldAt': 'la fecha de la venta, que ya se dijo',
      'SerializedItem.custodyState': 'el mismo «vendido», en su otra columna',
    },
    pedir: { iccid: item.serialNumber, promoterName: vendedor, storeName: tienda.name, saleDate: '2026-07-05', ...o.pedir },
    mensaje: [
      {
        dice: `Se registra la venta del SIM ${item.serialNumber} a nombre de ${vendedor} en ${tienda.name}, con fecha 5 de julio de 2026: ${o.forma}, ${o.tipo}.`,
        guarda: [
          {
            tabla: 'Order',
            es: de,
            a: { total: o.monto, paidAmount: o.monto, servedById: mundo.m.bea, paymentStatus: 'PAID', createdAt: MEDIODIA },
          },
          { tabla: 'OrderItem', es: { productSku: item.serialNumber }, a: { total: o.monto, unitPrice: o.monto, quantity: 1 } },
          {
            tabla: 'Payment',
            es: de,
            a: { amount: o.monto, netAmount: o.monto, method: o.method, status: 'COMPLETED', createdAt: MEDIODIA },
          },
          {
            tabla: 'SaleVerification',
            es: de,
            a: {
              staffId: mundo.m.bea,
              serialNumbers: [item.serialNumber],
              isPortabilidad: /portabilidad/i.test(o.tipo),
              createdAt: MEDIODIA,
            },
          },
        ],
      },
      {
        dice:
          o.estado === 'COMPLETED'
            ? 'El SIM queda como vendido y la venta, aprobada.'
            : `El SIM queda como vendido${o.monto ? ` y el pago de $${o.monto.toFixed(2)}, registrado` : ''}, pero la venta queda RECHAZADA y no cuenta como buena. Motivo: «no se pudo vincular».`,
        guarda: [
          ...(o.fichaDeLaTienda
            ? [cambia(o.fichaDeLaTienda, { status: 'AVAILABLE' }, { status: 'SOLD' })]
            : [cambia(item.id, { status: 'AVAILABLE', sellingVenueId: null }, { status: 'SOLD', sellingVenueId: mundo.m.venueId })]),
          ...(o.estado === 'REJECTED' && o.monto ? [{ tabla: 'Payment', es: de, a: { amount: o.monto, status: 'COMPLETED' } }] : []),
          {
            tabla: 'SaleVerification',
            es: de,
            a: { status: o.estado, ...(o.estado === 'REJECTED' ? { reviewNotes: 'no se pudo vincular' } : {}) },
          },
        ],
      },
      ...o.partes,
    ],
    datos: {
      change: {
        iccid: item.serialNumber,
        seller: vendedor,
        storeName: tienda.name,
        saleDate: '2026-07-05',
        amount: o.monto.toFixed(2),
        saleStatus: o.estado === 'COMPLETED' ? 'Aprobada' : 'RECHAZADA (venta perdida)',
        saleType: o.pedir.saleType,
        paymentForm: o.pedir.paymentForm,
        ...o.cambio,
      },
    },
    contesta: guardado => ({
      ok: true,
      verificationId: laFila(guardado, 'SaleVerification').id,
      saleStatus: o.estado,
      message:
        o.estado === 'COMPLETED'
          ? `Venta registrada: SIM ${item.serialNumber} vendido por ${vendedor} en ${tienda.name}.`
          : `Venta RECHAZADA registrada: el SIM ${item.serialNumber} queda como vendido, y la venta de ${vendedor} en ${tienda.name} queda marcada como perdida.`,
    }),
    llegaDespues: ['SerializedItemCustodyEvent'],
  }
}

ensena(
  'record_serialized_sale',
  'con un número que no se guarda',
  ['iccid', 'promoterName', 'storeName', 'saleDate', 'saleType', 'paymentForm', 'amount', 'linkingNumber'],
  async () => {
    await prenderNumero(false)
    return venta({
      pedir: { saleType: 'Línea nueva', paymentForm: 'Efectivo', amount: 250, linkingNumber: '4421234567' },
      monto: 250,
      forma: '$250.00 (Efectivo)',
      method: 'CASH',
      tipo: 'Línea nueva',
      estado: 'COMPLETED',
      partes: [
        {
          dice: 'El número de vinculación 4421234567 no se guarda en la venta: tu organización no tiene activada esa captura.',
          guarda: { tabla: 'SaleVerification', es: { venueId: mundo.m.venueId }, a: { linkingNumber: null, portedNumber: null } },
        },
      ],
      cambio: { linkingNumber: '4421234567', numbersSaved: false },
    })
  },
)

ensena(
  'record_serialized_sale',
  'portabilidad con sus dos números',
  [
    'iccid',
    'promoterName',
    'storeName',
    'saleDate',
    'saleType',
    'paymentForm',
    'amount',
    'linkingNumber',
    'portedNumber',
    'promoterCode',
    'saleStatus=Aprobada',
  ],
  async () => {
    await prenderNumero(true)
    await prisma.staff.update({ where: { id: mundo.m.bea }, data: { employeeCode: `D9-${mundo.m.bea}` } })
    return venta({
      pedir: {
        saleType: 'Portabilidad',
        promoterCode: `D9-${mundo.m.bea}`,
        saleStatus: 'Aprobada',
        paymentForm: 'Transferencia',
        amount: '99.50',
        linkingNumber: '442 123 4567',
        portedNumber: '4427654321',
      },
      monto: 99.5,
      forma: '$99.50 (Transferencia, que se guarda como «Otro»)',
      method: 'OTHER',
      tipo: 'Portabilidad',
      estado: 'COMPLETED',
      partes: [
        {
          dice: 'Número de vinculación: 4421234567. Número portado: 4427654321.',
          guarda: {
            tabla: 'SaleVerification',
            es: { venueId: mundo.m.venueId },
            a: { linkingNumber: '4421234567', portedNumber: '4427654321' },
          },
        },
      ],
      cambio: { linkingNumber: '4421234567', portedNumber: '4427654321' },
    })
  },
)

ensena(
  'record_serialized_sale',
  'rechazada y sin cobro',
  [
    'iccid',
    'promoterName',
    'storeName',
    'saleDate',
    'saleType',
    'paymentForm',
    'amount',
    'simType',
    'saleStatus=Rechazada',
    'rejectionNote',
  ],
  async () => {
    await prenderNumero(false)
    return venta({
      pedir: {
        saleType: 'Línea nueva',
        paymentForm: 'No aplica',
        amount: 250,
        simType: 'Chip',
        saleStatus: 'Rechazada',
        rejectionNote: 'no se pudo vincular',
      },
      monto: 0,
      forma: '$0.00 (No aplica: no se registra dinero)',
      method: 'OTHER',
      tipo: 'Línea nueva',
      estado: 'REJECTED',
      partes: [],
      cambio: { simType: 'Chip', requestedAmount: '250.00' },
    })
  },
)

ensena(
  'record_serialized_sale',
  'rechazada, pero sí se cobró, y dice «sin portabilidad»',
  ['iccid', 'promoterName', 'storeName', 'saleDate', 'saleType', 'paymentForm', 'amount', 'saleStatus=Rechazada', 'rejectionNote'],
  async () => {
    await prenderNumero(false)
    return venta({
      pedir: {
        saleType: 'Sin portabilidad',
        paymentForm: 'Efectivo',
        amount: 200,
        saleStatus: 'Rechazada',
        rejectionNote: 'no se pudo vincular',
      },
      monto: 200,
      forma: '$200.00 (Efectivo)',
      method: 'CASH',
      tipo: 'Sin portabilidad',
      estado: 'REJECTED',
      partes: [
        {
          dice: 'Como dice «portabilidad», se guarda como una portabilidad.',
          guarda: { tabla: 'SaleVerification', es: { venueId: mundo.m.venueId }, a: { isPortabilidad: true } },
        },
      ],
      cambio: {},
    })
  },
)

ensena(
  'record_serialized_sale',
  'la misma serie dada de alta en la organización y en la tienda',
  ['iccid', 'promoterName', 'storeName', 'saleDate', 'saleType', 'paymentForm', 'amount'],
  async () => {
    await prenderNumero(false)
    const item = await sim()
    const enLaTienda = await articulo({ serialNumber: item.serialNumber })
    return venta({
      pedir: { saleType: 'Línea nueva', paymentForm: 'Efectivo', amount: 250 },
      item,
      fichaDeLaTienda: enLaTienda.id,
      monto: 250,
      forma: '$250.00 (Efectivo)',
      method: 'CASH',
      tipo: 'Línea nueva',
      estado: 'COMPLETED',
      partes: [
        {
          dice: 'Esa serie está dada de alta dos veces: se vende la de la tienda, y la de la organización sigue contando como disponible.',
          sigueIgual: { tabla: 'SerializedItem', es: { id: item.id, status: 'AVAILABLE' } },
        },
      ],
      cambio: {},
    })
  },
)

it('🔴 la tienda da de alta la misma serie justo al guardar: no vende una ficha que no se anunció', async () => {
  await prenderNumero(false)
  const item = await sim()
  const tienda = await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId }, select: { name: true } })
  const v = await mundo.c.call('record_serialized_sale', {
    iccid: item.serialNumber,
    promoterName: await nombreDe(mundo.m.bea),
    storeName: tienda.name,
    saleDate: '2026-07-05',
    saleType: 'Línea nueva',
    paymentForm: 'Efectivo',
    amount: 10,
  })
  const ventas = () => prisma.order.count({ where: { venueId: mundo.m.venueId, type: 'MANUAL_ENTRY' } })
  const antes = await ventas()
  const contesta = await confirmarMientras(mundo.c, 'record_serialized_sale', v, async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeLaSim(mundo.m.orgId, item.serialNumber)}, 0))::text`
    await tx.serializedItem.create({
      data: { venueId: mundo.m.venueId, categoryId: categoria, serialNumber: item.serialNumber, createdBy: mundo.m.owner },
    })
  })
  expect(contesta).toMatchObject({ ok: false, stale: true, needsInput: true })
  expect(await ventas()).toBe(antes)
  expect(await prisma.serializedItem.count({ where: { serialNumber: item.serialNumber, status: 'AVAILABLE' } })).toBe(2)
})

it.each(['el nombre de la tienda ya es de otra', 'el nombre de quien vendió ya es de otra persona'])(
  '🔴 justo al guardar, %s: no registra la venta donde nadie confirmó',
  async caso => {
    await prenderNumero(false)
    const item = await sim()
    const { venueId, orgId, ana, bea } = mundo.m
    // Un nombre que no sea también su dirección web: por ella la seguiría encontrando aunque el nombre ya sea de otra.
    const { name: deAntes } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
    const tienda = await prisma.venue.update({ where: { id: venueId }, data: { name: `Tienda QA ${Date.now()}` } })
    const otra = await prisma.venue.create({ data: { name: 'Otra tienda QA', slug: `otra-${Date.now()}`, organizationId: orgId } })
    const v = await mundo.c.call('record_serialized_sale', {
      iccid: item.serialNumber,
      promoterName: await nombreDe(bea),
      storeName: tienda.name,
      saleDate: '2026-07-05',
      saleType: 'Línea nueva',
      paymentForm: 'Efectivo',
      amount: 10,
    })
    expect(v.requiresConfirmation).toBe(true)
    const ventas = () => prisma.order.count({ where: { venue: { organizationId: orgId }, type: 'MANUAL_ENTRY' } })
    const antes = await ventas()
    const intercambiar = async (db: Pick<typeof prisma, 'venue' | 'staff'>, deVuelta = false) => {
      if (caso.includes('tienda')) {
        await db.venue.update({ where: { id: venueId }, data: { name: deVuelta ? tienda.name : 'Tienda que cambió de nombre' } })
        await db.venue.update({ where: { id: otra.id }, data: { name: deVuelta ? 'Otra tienda QA' : tienda.name } })
      } else {
        await db.staff.update({ where: { id: bea }, data: { firstName: deVuelta ? 'bea' : 'ana' } })
        await db.staff.update({ where: { id: ana }, data: { firstName: deVuelta ? 'ana' : 'bea' } })
      }
    }
    try {
      const contesta = await confirmarMientras(mundo.c, 'record_serialized_sale', v, async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeLaSim(orgId, item.serialNumber)}, 0))::text`
        await intercambiar(tx as never)
      })
      expect(contesta).toMatchObject({ ok: false, stale: true, needsInput: true })
      expect(await ventas()).toBe(antes)
      expect((await prisma.serializedItem.findUniqueOrThrow({ where: { id: item.id } })).status).toBe('AVAILABLE')
    } finally {
      await intercambiar(prisma, true)
      await prisma.venue.delete({ where: { id: otra.id } })
      await prisma.venue.update({ where: { id: venueId }, data: { name: deAntes } })
    }
  },
)

it('falta el número que tu organización exige, o la fecha no existe: lo dice en vez de pedir el sí', async () => {
  await prenderNumero(true)
  const item = await sim()
  const tienda = await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId }, select: { name: true } })
  const base = {
    iccid: item.serialNumber,
    promoterName: await nombreDe(mundo.m.bea),
    storeName: tienda.name,
    saleDate: '2026-07-05',
    saleType: 'Línea nueva',
    paymentForm: 'Efectivo',
    amount: 10,
  }
  expect(await mundo.c.call('record_serialized_sale', base)).toEqual({ ok: false, error: 'Falta el número de vinculación' })
  await prenderNumero(false)
  expect(await mundo.c.call('record_serialized_sale', { ...base, saleDate: '2026-02-31' })).toEqual({
    ok: false,
    error: 'La fecha 2026-02-31 no existe.',
  })
})
