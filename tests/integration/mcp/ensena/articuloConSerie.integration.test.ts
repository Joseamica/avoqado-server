/** hz:39ee10e9:D9 · `mark_serialized_item` y `record_serialized_sale`: de qué venta y de quién es el artículo, y qué se guarda de lo que se pidió. */
import prisma from '@/utils/prismaClient'
import { registerSerializedTools } from '@/mcp/tools/serialized'
import { registerManualSaleTools } from '@/mcp/tools/manualSale'
import { comprobarQueSeDetiene, type Efecto, ensena, type Parte } from '../../../__helpers__/ensenaLoQueGuarda'
import { orden } from '../../commission/_mundoComisiones'
import { mundoDelAsistente } from './_mundo'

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
    contesta: { ok: true, item: { status: 'DAMAGED' } },
  }
})

ensena('mark_serialized_item', 'dañado, sin vender', ['venueId', 'serialNumber', 'action=damaged'], async () => {
  const item = await articulo()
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
    contesta: { ok: true, item: { status: 'DAMAGED' } },
  }
})

it('🔴 si pasa a otra persona mientras se lee, no se marca', async () => {
  const item = await articulo({ custodyState: 'PROMOTER_HELD', assignedPromoterId: mundo.m.bea, assignedPromoterAt: new Date() })
  await comprobarQueSeDetiene(mundo.c, 'mark_serialized_item', {
    pedir: { venueId: mundo.m.venueId, serialNumber: item.serialNumber, action: 'damaged' },
    entretanto: () => prisma.serializedItem.update({ where: { id: item.id }, data: { assignedPromoterId: mundo.m.owner } }),
  })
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
  verificacion?: Record<string, unknown>
}) {
  const item = await sim()
  const vendedor = await nombreDe(mundo.m.bea)
  const tienda = await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId }, select: { name: true } })
  const de = { venueId: mundo.m.venueId }
  return {
    c: mundo.c,
    conocidos: conocidos(),
    interno: {
      Order: 'el folio y cómo se clasifica una venta hecha fuera de la terminal',
      OrderItem: 'el renglón de esa venta',
      Payment: 'cómo se clasifica ese pago',
      SaleVerification: 'quién la registró y cómo se clasifica',
      SerializedItemCustodyEvent: 'el historial de por dónde pasó el SIM',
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
          { tabla: 'Payment', es: de, a: { amount: o.monto, netAmount: o.monto, method: o.method, status: 'COMPLETED' } },
          {
            tabla: 'SaleVerification',
            es: de,
            a: { staffId: mundo.m.bea, serialNumbers: [item.serialNumber], isPortabilidad: o.tipo === 'Portabilidad' },
          },
        ],
      },
      {
        dice:
          o.estado === 'COMPLETED'
            ? 'El SIM queda como vendido y la venta, aprobada.'
            : 'El SIM queda como vendido, pero la venta queda RECHAZADA y no cuenta como buena. Motivo: «no se pudo vincular».',
        guarda: [
          cambia(item.id, { status: 'AVAILABLE', sellingVenueId: null }, { status: 'SOLD', sellingVenueId: mundo.m.venueId }),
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
    contesta: { ok: true, saleStatus: o.estado },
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
      cambio: { requestedLinkingNumber: '4421234567' },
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
