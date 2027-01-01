/**
 * «Para revisar», las ventas de ayer (REAL PostgreSQL): cancelaciones y reembolsos fuera de lo normal (hz:fefe1a4f:D11).
 *
 * Cada caso va en su propia sucursal. El que no debe avisar trae su control en la misma: con lo que le falta, sí avisa, y el conteo
 * prueba que lo de antes no contaba.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern porRevisarVentas --ci
 */

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { avisosDeVentas, type AvisoDeVentas } from '@/services/negocios/porRevisar/ventas'
import { voidItems } from '@/services/tpv/order.tpv.service'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { cuentaDeEncargo } from '../../__helpers__/encargos'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
// Lo que se lee aquí se escribe en la transacción de la venta, no con ésta.
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.setTimeout(120000)

const ZONA = 'America/Mexico_City'
const DIA = '2025-06-10'
const HORA = 60 * 60 * 1000
const MINUTO = 60 * 1000
const suffix = `porrevisar-${Date.now()}`

const diaDe = (dia: string) => ({ dia, zona: ZONA, desde: inicioDelDiaDeNegocio(dia, ZONA), hasta: finDelDiaDeNegocio(dia, ZONA) })
const AYER = diaDe(DIA)
/** `h` horas después de las 4:00 de ayer; con `dias`, de ese día antes. */
const a = (h: number, dias = 0) => new Date(AYER.desde.getTime() + (h - 24 * dias) * HORA)
const masTarde = (d: Date, ms: number) => new Date(d.getTime() + ms)
const dias = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

let orgId: string
let seq = 0
const siguiente = () => `${(seq += 1)}-${suffix}`
const venues: string[] = []
const staff: string[] = []

interface Persona {
  staffId: string
  /** `StaffVenue.id`: con ése se firma un descuento, no con `Staff.id`. */
  membresia: string
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  if (!orgId) return
  const deEstas = { venueId: { in: venues } }
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.workOrder.deleteMany({ where: deEstas })
  await prisma.giftCard.deleteMany({ where: deEstas })
  await prisma.activityLog.deleteMany({ where: deEstas })
  await prisma.customer.deleteMany({ where: deEstas })
  await prisma.product.deleteMany({ where: deEstas })
  await prisma.menuCategory.deleteMany({ where: deEstas })
  await prisma.staffVenue.deleteMany({ where: deEstas })
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})
afterAll(() => prisma.$disconnect())

async function sucursal(): Promise<string> {
  const nombre = `suc-${siguiente()}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, timezone: ZONA },
    select: { id: true },
  })
  venues.push(id)
  return id
}

async function persona(venueId: string, firstName = 'Uno', lastName = 'Alfa Beta'): Promise<Persona> {
  const { id } = await prisma.staff.create({
    data: { email: `s-${siguiente()}@example.test`, firstName, lastName },
    select: { id: true },
  })
  staff.push(id)
  return { staffId: id, membresia: await contratar(venueId, id) }
}

const contratar = async (venueId: string, staffId: string) =>
  (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' }, select: { id: true } })).id

type Orden = Partial<Omit<Prisma.OrderCreateManyInput, 'id' | 'venueId' | 'orderNumber' | 'total'>>

/** `n` ventas de `total` pesos, abiertas ayer a las 6 horas de empezado el día; sus ids. */
async function ventas(venueId: string, n: number, total: number, o: Orden = {}): Promise<string[]> {
  const ids = Array.from({ length: n }, () => `o-${siguiente()}`)
  await prisma.order.createMany({
    data: ids.map(id => ({
      id,
      venueId,
      orderNumber: id,
      subtotal: total,
      taxAmount: 0,
      total,
      status: 'COMPLETED',
      createdAt: a(6),
      ...o,
    })),
  })
  return ids
}

type Fila = Partial<Omit<Prisma.ActivityLogCreateManyInput, 'venueId' | 'entityId'>>

const bitacora = (venueId: string, staffId: string | null, action: string, entityIds: string[], f: Fila = {}) =>
  prisma.activityLog.createMany({
    data: entityIds.map(entityId => ({ venueId, staffId, action, entity: 'Order', entityId, createdAt: a(8), ...f })),
  })

/** `n` ventas de `total` pesos canceladas por `p`, dos horas después de abrirlas. */
async function canceladas(venueId: string, p: Persona, n: number, total: number, o: Orden = {}, f: Fila = {}): Promise<string[]> {
  const ids = await ventas(venueId, n, total, { status: 'CANCELLED', ...o })
  await bitacora(venueId, p.staffId, 'ORDER_CANCELLED', ids, { data: { reason: 'Se equivocó' }, ...f })
  return ids
}

const canceladasEl = (venueId: string, p: Persona, n: number, total: number, diasAntes: number) =>
  canceladas(venueId, p, n, total, { createdAt: a(6, diasAntes) }, { createdAt: a(8, diasAntes) })

/** Un día trabajado sin cobrar nada: las cuentas que atendió. */
const atendio = async (venueId: string, p: Persona, cuales: number[]) => {
  for (const d of cuales) await ventas(venueId, 1, 50, { createdAt: a(6, d), servedById: p.staffId })
}

const descuento = (orderId: string, appliedById: string | null, amount: number, d: Partial<Prisma.OrderDiscountCreateManyInput> = {}) => ({
  orderId,
  appliedById,
  type: 'FIXED_AMOUNT' as const,
  name: 'Descuento',
  value: amount,
  amount,
  isManual: true,
  createdAt: a(7),
  ...d,
})

const descuentos = async (
  venueId: string,
  p: Persona,
  n: number,
  amount: number,
  d: Partial<Prisma.OrderDiscountCreateManyInput> = {},
  o: Orden = {},
) => {
  const ids = await ventas(venueId, n, 1000, o)
  await prisma.orderDiscount.createMany({ data: ids.map(id => descuento(id, p.membresia, amount, d)) })
  return ids
}

const avisos = (venueIds: string | string[], ayer = AYER) => avisosDeVentas([venueIds].flat(), ayer)

const SIN_NADA = { cancelled: 0, voided: 0, comped: 0, discounted: 0 }
const aviso = (
  venueId: string,
  p: Persona,
  count: number,
  amount: number,
  kinds: Partial<NonNullable<AvisoDeVentas['kinds']>>,
): AvisoDeVentas => ({
  type: 'VOIDS',
  venueId,
  day: DIA,
  staffId: p.staffId,
  staffName: 'Uno Alfa',
  count,
  amount,
  kinds: { ...SIN_NADA, ...kinds },
})

describe('cancelaciones · los mínimos', () => {
  it('5 canceladas por $600 avisan', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('4 por $900 no; con la quinta, sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 4, 225)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 1, 225)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 1125, { cancelled: 5 })])
  })

  it('5 por $400 no; al llegar a $500, sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 5, 80)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 1, 100)
    expect(await avisos(v)).toEqual([aviso(v, p, 6, 500, { cancelled: 6 })])
  })

  it('la mesa que se abrió, no pidió nada y se canceló no cuenta; con importe, sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 4, 0)
    await canceladas(v, p, 1, 600)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 4, 100)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 1000, { cancelled: 5 })])
  })

  it('sin sucursales no lee nada', async () => {
    expect(await avisos([])).toEqual([])
  })
})

describe('cancelaciones · la venta soltada en la pantalla de cobro', () => {
  const ALTO_AL_COBRO = { reason: 'Cobro con tarjeta cancelado en el POS' }

  it.each<[string, Date, Prisma.InputJsonObject, Orden]>([
    ['la terminal, con «Atrás»', a(8), { camino: 'TPV_COBRAR_ATRAS_SIN_COBRO', reason: 'La cajera regresó en Cobrar antes de cobrar' }, {}],
    ['ANDROID y WINDOWS, al dejar el cobro con tarjeta', a(8), ALTO_AL_COBRO, { source: 'AVOQADO_ANDROID' }],
    ['las demás: antes de 10 minutos y sin mandar nada', masTarde(a(6), 10 * MINUTO - 1), { reason: null }, {}],
  ])('%s: 200 no avisan ni cuentan', async (_nombre, createdAt, data, orden) => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 200, 100, orden, { createdAt, data })
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it.each<[string, Orden, Date | null]>([
    ['una cuenta de la terminal', { source: 'TPV' }, null],
    ['una cuenta de ANDROID con algo ya enviado', { source: 'AVOQADO_ANDROID' }, a(6)],
  ])('teclear ese motivo en %s no la esconde', async (_nombre, orden, sentToKitchenAt) => {
    const v = await sucursal()
    const p = await persona(v)
    const ids = await canceladas(v, p, 5, 120, orden, { data: ALTO_AL_COBRO })
    await prisma.orderItem.createMany({
      data: ids.map(orderId => ({ orderId, productName: 'Café', quantity: 1, unitPrice: 120, taxAmount: 0, total: 120, sentToKitchenAt })),
    })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('a los 10 minutos, o antes si ya se había mandado algo, sí es una cancelación', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 2, 100, {}, { createdAt: masTarde(a(6), 10 * MINUTO) })
    for (const sello of ['sentToKitchenAt', 'sentAt', 'printedAt'] as const) {
      const [orderId] = await canceladas(v, p, 1, 100, {}, { createdAt: masTarde(a(6), 5 * MINUTO) })
      await prisma.orderItem.create({
        data: { orderId, productName: 'Café', quantity: 1, unitPrice: 100, taxAmount: 0, total: 100, [sello]: a(6) },
      })
    }
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 500, { cancelled: 5 })])
  })

  it('las cortesías de una venta soltada tampoco cuentan; las mismas en ventas que siguieron, sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const regala = async (ids: string[]) => {
      await bitacora(v, p.staffId, 'ITEM_COMPED', ids.slice(0, 2), { createdAt: a(6), data: { itemIds: ['x'], amount: 120 } })
      for (const orderId of ids.slice(2))
        await bitacora(v, p.staffId, 'ITEM_COMPED', [`i-${siguiente()}`], {
          entity: 'OrderItem',
          createdAt: a(6),
          data: { orderId, lineSubtotalGivenAway: 120 },
        })
    }
    await regala(await canceladas(v, p, 5, 0, { source: 'AVOQADO_ANDROID' }, { data: ALTO_AL_COBRO }))
    expect(await avisos(v)).toEqual([])
    await regala(await ventas(v, 5, 0))
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { comped: 5 })])
  })
})

describe('cancelaciones · contra lo normal de esa persona', () => {
  it('trabajó 20 días y canceló 60 veces: ayer 6 no, 7 sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (const d of dias(20)) await canceladasEl(v, p, 3, 100, d)
    await canceladas(v, p, 6, 100)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 1, 100)
    expect(await avisos(v)).toEqual([aviso(v, p, 7, 700, { cancelled: 7 })])
  })

  it('un solo día con 4 en 20 trabajados y ayer 8: sí, también si es un mesero que nunca cobra', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladasEl(v, p, 4, 100, 3)
    await canceladas(v, p, 8, 100)
    // Control: si ese día fuera el único que trabajó, 8 no es más del doble de 4.
    expect(await avisos(v)).toEqual([])
    await atendio(v, p, dias(20))
    expect(await avisos(v)).toEqual([aviso(v, p, 8, 800, { cancelled: 8 })])
  })

  it.each([
    ['un cobro suyo', (v: string, p: Persona, d: number) => cobro(v, d, { processedById: p.staffId })],
    ['una cuenta que abrió', (v: string, p: Persona, d: number) => ventas(v, 1, 50, { createdAt: a(6, d), createdById: p.staffId })],
    [
      'cualquier fila suya en la bitácora',
      (v: string, p: Persona, d: number) => bitacora(v, p.staffId, 'STAFF_LOGIN', ['x'], { entity: 'Staff', createdAt: a(6, d) }),
    ],
  ])('también es día trabajado el de %s', async (_nombre, trabajo) => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladasEl(v, p, 4, 100, 3)
    await canceladas(v, p, 8, 100)
    await trabajo(v, p, 3)
    expect(await avisos(v)).toEqual([])
    await trabajo(v, p, 28)
    expect(await avisos(v)).toEqual([aviso(v, p, 8, 800, { cancelled: 8 })])
  })

  it('las mesas vacías que cancela a diario no suben lo normal', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (const d of dias(28)) await canceladasEl(v, p, 5, 0, d)
    await canceladas(v, p, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('sólo trabaja sábados y cancela 6 cada uno: no; 13 sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (const d of [7, 14, 21, 28]) await canceladasEl(v, p, 6, 100, d)
    await canceladas(v, p, 6, 100)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 7, 100)
    expect(await avisos(v)).toEqual([aviso(v, p, 13, 1300, { cancelled: 13 })])
  })

  it('lo de antes de los 28 días no cuenta como historia', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 5, 120)
    await canceladasEl(v, p, 5, 120, 28)
    expect(await avisos(v)).toEqual([])
    await prisma.activityLog.updateMany({ where: { venueId: v, createdAt: a(8, 28) }, data: { createdAt: a(8, 29) } })
    await prisma.order.updateMany({ where: { venueId: v, createdAt: a(6, 28) }, data: { createdAt: a(6, 29) } })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })
})

describe('cancelaciones · la primera vez que la venta quedó cancelada', () => {
  it('cambiar el estado a Cancelada en el panel cuenta; cambiarlo a otro, no', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await bitacora(v, p.staffId, 'ORDER_UPDATED', await ventas(v, 5, 120), { data: { status: 'CONFIRMED' } })
    expect(await avisos(v)).toEqual([])
    const estado = (status: string, n: number) =>
      ventas(v, n, 120, { status: 'CANCELLED' }).then(ids => bitacora(v, p.staffId, 'ORDER_UPDATED', ids, { data: { status } }))
    await estado('CANCELLED', 3)
    await estado('DELETED', 2)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  const editar = async (v: string, p: Persona, ids: string[]) =>
    bitacora(v, p.staffId, 'ORDER_UPDATED', ids, { createdAt: a(9), data: { status: 'CANCELLED' } })

  it.each([
    [
      'ya la había cancelado otra persona',
      async (v: string) => canceladasEl(v, await persona(v, 'Dos'), 1, 120, 3),
      // Otra vez en el panel: `ORDER_UPDATED` tampoco es la primera.
    ],
    [
      'ya la habían cancelado en el panel',
      async (v: string) => {
        const ids = await ventas(v, 1, 120, { status: 'CANCELLED', createdAt: a(6, 3) })
        await editar(v, await persona(v, 'Dos'), ids)
        await prisma.activityLog.updateMany({ where: { entityId: { in: ids } }, data: { createdAt: a(8, 3) } })
        return ids
      },
    ],
    [
      'la había retirado el sistema',
      async (v: string) => {
        const ids = await ventas(v, 1, 120, { status: 'CANCELLED', createdAt: a(6, 3) })
        await bitacora(v, null, 'ORDER_CANCELLED', ids, { createdAt: a(8, 3), data: { camino: 'LIMPIEZA' } })
        return ids
      },
    ],
    [
      'la había cancelado la app de reparto',
      async (v: string) => {
        const ids = await ventas(v, 1, 120, { status: 'CANCELLED', createdAt: a(6, 3) })
        await bitacora(v, null, 'DELIVERY_ORDER_CANCELLED', ids, { createdAt: a(8, 3) })
        return ids
      },
    ],
    [
      'se soltó en la pantalla de cobro',
      async (v: string) =>
        canceladas(
          v,
          await persona(v, 'Dos'),
          1,
          120,
          { source: 'AVOQADO_ANDROID' },
          { data: { reason: 'Cobro con tarjeta cancelado en el POS' }, createdAt: a(7) },
        ),
    ],
    [
      'le habían anulado todos los productos',
      async (v: string) => {
        const ids = await ventas(v, 1, 120, { status: 'CANCELLED', createdAt: a(6, 3) })
        const otra = await persona(v, 'Dos')
        await prisma.orderAction.createMany({
          data: ids.map(orderId => ({
            orderId,
            actionType: 'VOID',
            performedById: otra.staffId,
            createdAt: a(8, 3),
            metadata: { voidAmount: 120, sentToKitchen: false, voidedAllItems: true },
          })),
        })
        return ids
      },
    ],
  ])('editar una que %s no cuenta', async (_nombre, yaCancelada) => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 4, 120)
    await editar(v, p, await yaCancelada(v))
    expect(await avisos(v)).toEqual([])
    await editar(v, p, await ventas(v, 1, 120, { status: 'CANCELLED' }))
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('la que se juntó con otra, la venta de tarjetas devuelta y lo que nadie firmó no cuentan', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const [destino] = await ventas(v, 1, 600)
    await canceladas(v, p, 5, 120, { mergedIntoOrderId: destino })
    await canceladas(v, p, 5, 120, {}, { data: { status: 'CANCELLED', motivo: 'VENTA_DE_TARJETAS_DEVUELTA' } })
    await canceladas(v, { ...p, staffId: null as unknown as string }, 5, 120)
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('sin internet: la canceló antier y llegó ayer; sale una sola vez, en el día en que llegó', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 5, 120, { clientCreatedAt: a(6, 1), createdAt: a(1) }, { createdAt: a(1) })
    expect(await avisos(v, diaDe('2025-06-09'))).toEqual([])
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
    expect(await avisos(v, diaDe('2025-06-11'))).toEqual([])
  })

  it('el día va de 4:00:00.000 a 3:59:59.999', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const alas = (d: Date) => canceladas(v, p, 2, 120, { createdAt: masTarde(d, -2 * HORA) }, { createdAt: d })
    await alas(masTarde(AYER.desde, -1))
    await alas(AYER.desde)
    await alas(AYER.hasta)
    await alas(masTarde(AYER.hasta, 1))
    expect(await avisos(v)).toEqual([])
    await canceladas(v, p, 1, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })
})

describe('anulados, cortesías y descuentos', () => {
  const anulados = (ids: string[], p: Persona, metadata: Prisma.InputJsonValue) =>
    prisma.orderAction.createMany({
      data: ids.map(orderId => ({ orderId, actionType: 'VOID' as const, performedById: p.staffId, createdAt: a(8), metadata })),
    })

  it('lo anulado ya enviado cuenta; lo quitado antes de enviarse, no, y una fila malformada no tumba la lectura', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await anulados(await ventas(v, 5, 0), p, { voidAmount: 120, sentToKitchen: false })
    await anulados(await ventas(v, 5, 0), p, { voidAmount: 120, sentToKitchen: 'quién sabe' })
    expect(await avisos(v)).toEqual([])
    const ids = await ventas(v, 5, 0)
    await anulados([...ids, ids[0]], p, { voidAmount: 120.1, sentToKitchen: true })
    await anulados([ids[0]], p, { voidAmount: 'mucho', sentToKitchen: true })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 720.6, { voided: 5 })])
  })

  it('cada forma de dar una cortesía cuenta una vez, con su importe', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const [mostrador, cobrar, producto, cuenta, enTerminal, delCatalogo, conTope] = await ventas(v, 7, 0)
    const espejo = (orderId: string, d: Partial<Prisma.OrderDiscountCreateManyInput> = {}) =>
      descuento(orderId, p.membresia, 100, { type: 'COMP', name: 'Cortesía', isComp: true, reparto: { v: 1, espejo: true }, ...d })
    const enRenglon = { entity: 'OrderItem' }
    // POS de mostrador: un renglón de bitácora por producto, con otro nombre para el importe, y su fila de descuento.
    await bitacora(v, p.staffId, 'ITEM_COMPED', ['i-1'], { ...enRenglon, data: { orderId: mostrador, lineSubtotalGivenAway: 100 } })
    // Terminal, «Cobrar» y Mesas: una por venta, y su fila de descuento.
    await bitacora(v, p.staffId, 'ITEM_COMPED', [cobrar], { data: { itemIds: ['i-2'], amount: 100 } })
    await prisma.orderDiscount.createMany({ data: [espejo(mostrador), espejo(cobrar)] })
    // POS, un producto de la mesa y toda la cuenta.
    await bitacora(v, p.staffId, 'ORDER_ITEM_COMPED', ['i-3'], { ...enRenglon, data: { orderId: producto, amount: 100 } })
    await bitacora(v, p.staffId, 'ORDER_COMPED', [cuenta], { data: { items: 2, amount: 100 } })
    expect(await avisos(v)).toEqual([])
    // Terminal, «Descuento › Cortesía» de toda la cuenta: su bitácora dice DISCOUNT_APPLIED y sólo la fila dice que es cortesía.
    await bitacora(v, p.staffId, 'DISCOUNT_APPLIED', [enTerminal], { data: { type: 'COMP', amount: 100, source: 'manual' } })
    await prisma.orderDiscount.createMany({ data: [espejo(enTerminal, { reparto: { v: 1, espejo: false } })] })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 500, { comped: 5 })])
    // Un descuento del catálogo de tipo cortesía, a un producto: es espejo, pero no deja bitácora de cortesía.
    const { id: discountId } = await prisma.discount.create({
      data: { venueId: v, name: 'Cortesía de la casa', type: 'COMP', value: 100 },
      select: { id: true },
    })
    await prisma.orderDiscount.createMany({ data: [espejo(delCatalogo, { discountId })] })
    expect(await avisos(v)).toEqual([aviso(v, p, 6, 600, { comped: 6 })])
    // La del catálogo con tope, en la mesa del POS: la fila no lleva la marca `isComp`.
    await prisma.orderDiscount.createMany({ data: [espejo(conTope, { discountId, isComp: false, reparto: { v: 1, espejo: false } })] })
    expect(await avisos(v)).toEqual([aviso(v, p, 7, 700, { comped: 7 })])
  })

  /** `n` ventas de mostrador con un producto de `total` pesos de cortesía: la bitácora es de quien subió la venta y la fila, de quien cobró. */
  const regalos = async (v: string, sube: Persona, cobra: Persona | null, n: number, total: number, diasAntes = 0) => {
    for (const orderId of await ventas(v, n, 0, { createdAt: a(6, diasAntes) })) {
      const renglon = `i-${siguiente()}`
      const fila = { type: 'COMP' as const, isComp: true, appliedToItemIds: [renglon], reparto: { v: 1, espejo: true } }
      await prisma.orderDiscount.createMany({
        data: [descuento(orderId, cobra && cobra.membresia, total, { ...fila, createdAt: a(7, diasAntes) })],
      })
      const data = { orderId, lineSubtotalGivenAway: total }
      await bitacora(v, sube.staffId, 'ITEM_COMPED', [renglon], { entity: 'OrderItem', data, createdAt: a(8, diasAntes) })
    }
  }

  it('la cortesía de mostrador hecha sin internet es de quien cobró, no de quien subió la venta', async () => {
    const v = await sucursal()
    const [cobra, sube] = [await persona(v), await persona(v, 'Dos', 'Gama Delta')]
    await regalos(v, sube, cobra, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, cobra, 5, 600, { comped: 5 })])
    // Sin la firma de quien cobró, la de la bitácora.
    await regalos(v, sube, null, 5, 130)
    expect(await avisos(v)).toEqual([
      { ...aviso(v, sube, 5, 650, { comped: 5 }), staffName: 'Dos Gama' },
      aviso(v, cobra, 5, 600, { comped: 5 }),
    ])
  })

  it('lo normal de esa persona también cuenta las que cobró y subió otra: 60 en 20 días, ayer 6 no, 7 sí', async () => {
    const v = await sucursal()
    const [cobra, sube] = [await persona(v), await persona(v, 'Dos', 'Gama Delta')]
    for (const d of dias(20)) await regalos(v, sube, cobra, 3, 100, d)
    await regalos(v, sube, cobra, 6, 100)
    expect(await avisos(v)).toEqual([])
    await regalos(v, sube, cobra, 1, 100)
    expect(await avisos(v)).toEqual([aviso(v, cobra, 7, 700, { comped: 7 })])
  })

  it('la fila de otra cortesía de la misma cuenta no cambia de quién es ni la suma dos veces; en una mesa manda la bitácora', async () => {
    const v = await sucursal()
    const [p, gerente] = [await persona(v), await persona(v, 'Dos', 'Gama Delta')]
    for (const orderId of await ventas(v, 5, 0)) {
      const [vendido, agregado, enMesa] = [`i-${siguiente()}`, `i-${siguiente()}`, `i-${siguiente()}`]
      const firmada = (renglon: string, createdAt: Date) =>
        descuento(orderId, gerente.membresia, 60, {
          type: 'COMP',
          isComp: true,
          appliedToItemIds: [renglon],
          reparto: { v: 1, espejo: true },
          createdAt,
        })
      await bitacora(v, p.staffId, 'ITEM_COMPED', [vendido], { entity: 'OrderItem', data: { orderId, lineSubtotalGivenAway: 60 } })
      await bitacora(v, p.staffId, 'ITEM_COMPED', [orderId], { data: { itemIds: [agregado], amount: 60 } })
      await bitacora(v, p.staffId, 'ORDER_ITEM_COMPED', [enMesa], { entity: 'OrderItem', data: { orderId, amount: 60 } })
      // La del producto vendido se quitó y la volvió a dar el gerente, después.
      await prisma.orderDiscount.createMany({ data: [firmada(agregado, a(7)), firmada(enMesa, a(7)), firmada(vendido, a(9))] })
    }
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 900, { comped: 5 })])
  })

  it('con los servicios de verdad: una cortesía de mostrador subida por otra persona y un producto anulado ya enviado', async () => {
    const v = await sucursal()
    const [p, sube] = [await persona(v), await persona(v, 'Dos', 'Gama Delta')]
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: v, name: 'Todo', slug: siguiente() } })
    const { id: productId } = await prisma.product.create({
      data: { venueId: v, categoryId, name: 'Producto', sku: siguiente(), price: 130 },
    })
    await createOrderWithItems(v, {
      items: [{ productId, quantity: 1, isCortesia: true, cortesiaReason: 'Tardó' }],
      staffId: sube.staffId,
      performedBy: sube.staffId,
      canCompItems: true,
      operadorId: p.staffId,
      isOfflineReplay: true,
      externalId: siguiente(),
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
    })
    const mesa = await prisma.order.create({
      data: {
        venueId: v,
        orderNumber: siguiente(),
        subtotal: 220,
        taxAmount: 0,
        total: 220,
        items: {
          create: [170, 50].map(x => ({ productId, quantity: 1, unitPrice: x, taxAmount: 0, total: x, sentToKitchenAt: new Date() })),
        },
      },
      include: { items: true },
    })
    await voidItems(v, mesa.id, {
      itemIds: mesa.items.filter(i => Number(i.total) === 170).map(i => i.id),
      reason: 'Se equivocó',
      staffId: sube.staffId,
      actorId: p.staffId,
      expectedVersion: mesa.version,
    })
    // Con tres canceladas pasa los mínimos sólo si se leen los dos importes.
    const ahora = Date.now()
    await canceladas(v, p, 3, 70, { createdAt: new Date(ahora - HORA) }, { createdAt: new Date(ahora) })
    const hoy = { dia: DIA, zona: ZONA, desde: new Date(ahora - HORA), hasta: new Date(ahora + HORA) }
    expect(await avisos(v, hoy)).toEqual([aviso(v, p, 5, 510, { cancelled: 3, voided: 1, comped: 1 })])
  })

  it('una venta con 5 cortesías cuenta 1; una con cortesía y descuento, 1 y una de cada tipo', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const [una] = await ventas(v, 1, 0)
    for (let i = 0; i < 5; i++)
      await bitacora(v, p.staffId, 'ORDER_ITEM_COMPED', [`i-${siguiente()}`], { entity: 'OrderItem', data: { orderId: una, amount: 120 } })
    await prisma.orderDiscount.createMany({ data: [descuento(una, p.membresia, 10)] })
    expect(await avisos(v)).toEqual([])
    await bitacora(v, p.staffId, 'ORDER_COMPED', await ventas(v, 4, 0), { data: { amount: 120 } })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 1090, { comped: 5, discounted: 1 })])
  })

  it('el descuento del cliente, el automático, un cupón, los puntos, un beneficio regresado y el de $0 no cuentan', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const customer = await prisma.customer.create({ data: { venueId: v, firstName: 'Clienta' }, select: { id: true } })
    // El del cliente y el automático son la misma marca: se ponen solos, y el del cliente lleva la firma de la sesión.
    await descuentos(v, p, 5, 120, { isAutomatic: true, isManual: false })
    await descuentos(v, p, 5, 0)
    const cupon = await prisma.couponCode.create({
      data: { code: siguiente(), discount: { create: { venueId: v, name: 'Cupón', type: 'FIXED_AMOUNT', value: 120 } } },
      select: { id: true, discountId: true },
    })
    await descuentos(v, p, 5, 120, { couponCodeId: cupon.id, discountId: cupon.discountId, isManual: false })
    await descuentos(v, p, 5, 120, { isComp: true, compReason: 'Beneficio regresado al anular' })
    for (const id of await ventas(v, 5, 1000)) {
      const puntos = await prisma.loyaltyTransaction.create({ data: { customerId: customer.id, type: 'REDEEM', points: -10, orderId: id } })
      await prisma.orderDiscount.createMany({ data: [descuento(id, p.membresia, 120, { loyaltyTransactionId: puntos.id })] })
    }
    expect(await avisos(v)).toEqual([])
    await descuentos(v, p, 5, 120)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { discounted: 5 })])
  })

  it('el descuento de una venta cancelada no se suma otra vez a la cancelación', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const ids = await canceladas(v, p, 5, 120)
    await prisma.orderDiscount.createMany({ data: ids.map(id => descuento(id, p.membresia, 30)) })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { cancelled: 5 })])
  })

  it('un descuento en una cuenta separada en 5 cuenta 1, con la suma de sus partes', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const ids = await ventas(v, 5, 200)
    await prisma.orderDiscount.createMany({
      data: ids.map(id => descuento(id, p.membresia, 120, { aplicacionId: `ap-${suffix}`, nacioEnOrderId: ids[0] })),
    })
    expect(await avisos(v)).toEqual([])
    await descuentos(v, p, 4, 100)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 1000, { discounted: 5 })])
  })

  it('el descuento de una cuenta abierta 29 días antes cuenta', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await descuentos(v, p, 5, 120, {}, { createdAt: a(6, 29) })
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 600, { discounted: 5 })])
  })

  it('los cuatro tipos se juntan por persona', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await canceladas(v, p, 1, 200)
    await anulados(await ventas(v, 1, 0), p, { voidAmount: 100, sentToKitchen: true })
    await bitacora(v, p.staffId, 'ORDER_COMPED', await ventas(v, 1, 0), { data: { amount: 100 } })
    await descuentos(v, p, 1, 100)
    expect(await avisos(v)).toEqual([])
    await descuentos(v, p, 1, 50.5)
    expect(await avisos(v)).toEqual([aviso(v, p, 5, 550.5, { cancelled: 1, voided: 1, comped: 1, discounted: 2 })])
  })
})

type Cobro = Partial<Omit<Prisma.PaymentUncheckedCreateInput, 'venueId' | 'orderId'>>

/** Un cobro de $50 de una venta de $50, `d` días antes de ayer. */
async function cobro(venueId: string, d: number, p: Cobro) {
  const [orderId] = await ventas(venueId, 1, 50, { createdAt: a(6, d) })
  await pago(venueId, orderId, 50, { createdAt: a(6, d), ...p })
}

const pago = (venueId: string, orderId: string, amount: number, p: Cobro = {}) =>
  prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount,
      method: 'CASH',
      status: 'COMPLETED',
      type: amount < 0 ? 'REFUND' : 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: amount,
      createdAt: a(amount < 0 ? 9 : 6),
      ...p,
    },
  })

/** Una venta pagada de $1,000 y lo que se le devolvió. */
async function reembolso(venueId: string, p: Persona | null, amount: number, r: Cobro = {}) {
  const [orderId] = await ventas(venueId, 1, 1000)
  await pago(venueId, orderId, 1000)
  await pago(venueId, orderId, -amount, { processedById: p?.staffId, ...r })
  return orderId
}

/** Un encargo de $1,000 al que se le devolvieron $300 sin que vuelvan a deberse: pagado completo ayer, o cancelado a medias. */
async function devueltoDeEncargo(venueId: string, p: Persona, pagado: boolean) {
  const { id: customerId } = await prisma.customer.create({ data: { venueId, firstName: 'Cliente' }, select: { id: true } })
  const llave = siguiente()
  const deEste = await prisma.workOrder.create({
    data: {
      venueId,
      customerId,
      number: seq,
      customerName: 'Cliente',
      altaKey: `a-${llave}`,
      publicToken: `p-${llave}`,
      ivaTratamiento: 'IVA_16',
    },
  })
  const abonos = [{ importe: pagado ? 1000 : 400, cuando: a(6) }]
  const cuenta = await cuentaDeEncargo(deEste, { total: 1000, abonos, ...(pagado && { pagadaEn: a(6) }) })
  await pago(venueId, cuenta.id, -300, { processedById: p.staffId })
}

const deReembolsos = (venueId: string, p: Persona | null, count: number, amount: number): AvisoDeVentas => ({
  type: 'REFUNDS',
  venueId,
  day: DIA,
  staffId: p?.staffId ?? null,
  staffName: p && 'Uno Alfa',
  count,
  amount,
})

describe('reembolsos', () => {
  it('dos de $300 avisan, con la sesión si fue la misma', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await reembolso(v, p, 300)
    expect(await avisos(v)).toEqual([])
    await reembolso(v, p, 300)
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
  })

  it('de dos sesiones: se suman por sucursal y salen sin nombre', async () => {
    const v = await sucursal()
    await reembolso(v, await persona(v), 300)
    await reembolso(v, await persona(v, 'Dos'), 300)
    expect(await avisos(v)).toEqual([deReembolsos(v, null, 2, 600)])
  })

  it('dos por menos de $500 no; el que llega a $500, sí', async () => {
    const v = await sucursal()
    const p = await persona(v)
    await reembolso(v, p, 200)
    await reembolso(v, p, 200)
    expect(await avisos(v)).toEqual([])
    await reembolso(v, p, 100)
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 3, 500)])
  })

  it('uno de $600 repartido en dos cobros es uno', async () => {
    const v = await sucursal()
    const p = await persona(v)
    const [orderId] = await ventas(v, 1, 600)
    const partes = [await pago(v, orderId, 300), await pago(v, orderId, 300)]
    const refundGroup = {
      routePaymentId: partes[0].id,
      totalCents: 60000,
      routeRemainingAfterCents: 0,
      parts: partes.map(({ id }) => ({ paymentId: id, saleCents: 30000, tipCents: 0 })),
    }
    for (const { id } of partes)
      await pago(v, orderId, -300, { processedById: p.staffId, processorData: { originalPaymentId: id, refundGroup } })
    expect(await avisos(v)).toEqual([])
    await reembolso(v, p, 100)
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 700)])
  })

  it.each<[string, (v: string, p: Persona) => Promise<unknown>]>([
    ['el que no salió', (v, p) => reembolso(v, p, 300, { status: 'FAILED' })],
    ['el contracargo de la app de reparto', (v, p) => reembolso(v, p, 300, { source: 'DELIVERY_PLATFORM' })],
    ['el que nadie firmó', v => reembolso(v, null, 300)],
    [
      'el que registró el sistema porque Blumon canceló el cobro',
      (v, p) => reembolso(v, p, 300, { referenceNumber: 'folio', processorData: { refundReason: 'Blumon canceló el cobro' } }),
    ],
    ['el ajuste de la app de reparto', (v, p) => reembolso(v, p, 300, { processorData: { provenance: 'PROVIDER_ADJUSTMENT' } })],
    ['el crédito de un Cambio', (v, p) => reembolso(v, p, 300, { processorData: { exchange: { id: 'x', role: 'CREDIT' } } })],
    ['la diferencia de un Cambio', (v, p) => reembolso(v, p, 300, { processorData: { exchange: { id: 'x', role: 'DIFFERENCE' } } })],
    ['el abono que volvió a deberse', (v, p) => reembolso(v, p, 300, { reopenedAmount: 300 })],
    [
      'el cobro repetido que se regresó',
      async (v, p) => {
        const [orderId] = await ventas(v, 1, 300)
        await pago(v, orderId, 300)
        await pago(v, orderId, 300)
        await pago(v, orderId, -300, { processedById: p.staffId })
      },
    ],
    [
      'el de una venta de tarjetas de regalo',
      async (v, p) => {
        const orderId = await reembolso(v, p, 300)
        const { id: giftCardId } = await prisma.giftCard.create({
          data: {
            venueId: v,
            organizationId: orgId,
            codeHash: `h-${siguiente()}`,
            codeEnc: 'fixture',
            codeLast4: '1234',
            pageToken: `t-${siguiente()}`,
            initialAmount: 1000,
            balance: 1000,
            termsVersion: 'v1',
            deliveryChannel: 'PRINTED',
          },
          select: { id: true },
        })
        await prisma.orderItem.create({
          data: { orderId, productName: 'Tarjeta', quantity: 1, unitPrice: 1000, taxAmount: 0, total: 1000, giftCardId },
        })
      },
    ],
    [
      'el del anticipo que se pagó en línea al reservar',
      async (v, p) => {
        const medio = { venueId: v, systemKind: 'RESERVATION_PREPAYMENT' as const }
        const { id: tenderTypeId } =
          (await prisma.venueTenderType.findFirst({ where: medio, select: { id: true } })) ??
          (await prisma.venueTenderType.create({
            data: { ...medio, name: 'En línea', normalizedName: 'en línea', baseMethod: 'OTHER', isSystem: true, showOnPos: false },
            select: { id: true },
          }))
        await reembolso(v, p, 300, { method: 'OTHER', tenderTypeId })
      },
    ],
    // hz:57ef22f9: un abono todavía no es venta; el Resumen tampoco lo resta.
    ['el anticipo de un encargo que se canceló', (v, p) => devueltoDeEncargo(v, p, false)],
    [
      'el de una venta cancelada',
      async (v, p) => prisma.order.update({ where: { id: await reembolso(v, p, 300) }, data: { status: 'CANCELLED' } }),
    ],
  ])('%s no cuenta', async (_nombre, siembra) => {
    const v = await sucursal()
    const p = await persona(v)
    await siembra(v, p)
    await siembra(v, p)
    await reembolso(v, p, 300)
    expect(await avisos(v)).toEqual([])
    await reembolso(v, p, 300)
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
  })

  it('el de un encargo ya pagado sí cuenta', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (let i = 0; i < 2; i++) await devueltoDeEncargo(v, p, true)
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
  })

  it('teclear ese mismo motivo en un reembolso sin venta no lo esconde', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (let i = 0; i < 2; i++) await reembolso(v, p, 300, { processorData: { refundReason: 'Blumon canceló el cobro' } })
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
  })

  it('devolver de verdad la compra de un Cambio sí cuenta', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (let i = 0; i < 2; i++) await reembolso(v, p, 300, { processorData: { exchange: { id: 'x', role: 'CHAIN' } } })
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
  })

  it('sin internet: lo hizo antier y llegó ayer; sale una sola vez, en el día en que llegó', async () => {
    const v = await sucursal()
    const p = await persona(v)
    for (let i = 0; i < 2; i++) await reembolso(v, p, 300, { clientCreatedAt: a(6, 1), createdAt: a(1) })
    expect(await avisos(v, diaDe('2025-06-09'))).toEqual([])
    expect(await avisos(v)).toEqual([deReembolsos(v, p, 2, 600)])
    expect(await avisos(v, diaDe('2025-06-11'))).toEqual([])
  })
})

describe('varias sucursales y nombres', () => {
  it('una sucursal no se mezcla con otra, ni en lo de ayer ni en lo normal de la persona', async () => {
    const [una, dos] = [await sucursal(), await sucursal()]
    const p = await persona(una)
    const enDos = { ...p, membresia: await contratar(dos, p.staffId) }
    await canceladas(una, p, 3, 120)
    await canceladas(dos, enDos, 3, 120)
    await reembolso(una, p, 300)
    await reembolso(dos, enDos, 300)
    expect(await avisos([una, dos])).toEqual([])
    await canceladas(una, p, 2, 120)
    await canceladas(dos, enDos, 2, 120)
    // En `dos` cancela 6 al día y en `una` nada: 5 es lo normal en una y no en la otra.
    await atendio(una, p, dias(5))
    for (const d of dias(5)) await canceladasEl(dos, enDos, 6, 100, d)
    expect(await avisos([una, dos])).toEqual([aviso(una, p, 5, 600, { cancelled: 5 })])
  })

  it('salen de mayor a menor importe y, si empatan, por sucursal', async () => {
    const [una, dos, tres] = [await sucursal(), await sucursal(), await sucursal()].sort()
    for (const [v, total] of [
      [dos, 120],
      [una, 120],
      [tres, 200],
    ] as const)
      await canceladas(v, await persona(v), 5, total)
    const q = await persona(una)
    await reembolso(una, q, 400)
    await reembolso(una, q, 400)
    const salen = (await avisos([dos, tres, una])).map(x => [x.type, x.venueId, x.amount])
    expect(salen).toEqual([
      ['VOIDS', tres, 1000],
      ['REFUNDS', una, 800],
      ['VOIDS', una, 600],
      ['VOIDS', dos, 600],
    ])
  })

  it('nombre y primer apellido; con los dos si alguien más de esa sucursal se llama igual', async () => {
    const [una, dos] = [await sucursal(), await sucursal()]
    const compuesto = await persona(una, 'Tres', 'De la Alfa Beta')
    const repetido = await persona(una, 'Cuatro', 'Alfa Beta')
    await persona(una, 'cuatro', 'Álfa Gama')
    const enOtra = await persona(dos, 'Cuatro', 'Alfa Delta')
    // Sin puesto en ninguna de las dos (la dueña de la organización): sale con su nombre.
    const sinPuesto = await persona(await sucursal(), 'Cinco', '')
    for (const [v, p, total] of [
      [una, compuesto, 104],
      [una, repetido, 103],
      [dos, enOtra, 102],
      [una, sinPuesto, 101],
    ] as const)
      await canceladas(v, p, 5, total)
    expect((await avisos([una, dos])).map(x => x.staffName)).toEqual(['Tres De la Alfa', 'Cuatro Alfa Beta', 'Cuatro Alfa', 'Cinco'])
  })
})
