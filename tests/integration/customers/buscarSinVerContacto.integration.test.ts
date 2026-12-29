/**
 * hz:e255fb63:D1 · Quien no ve el teléfono ni el correo del cliente lo busca con la regla EXACTA en todas las pantallas que buscan
 * clientes. Contra Postgres REAL: la regla vive en SQL. Lo que se prueba en cada una: el número completo (como venga escrito), sus 4
 * últimos, el correo completo y el nombre SÍ encuentran; cualquier otro pedazo, NO; y quien sí lo ve busca como siempre.
 */
import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getCustomers, updateCustomer } from '@/services/dashboard/customer.dashboard.service'
import { findCustomerByEmail, findCustomerByPhone, searchCustomers } from '@/services/tpv/customer.tpv.service'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { getCustomerPurchases, getTransactionHistory } from '@/services/dashboard/creditPack.dashboard.service'
import { listEstimates } from '@/services/mobile/estimate.mobile.service'
import { getReviewsPage } from '@/services/dashboard/review.dashboard.service'
import { buscandoSinContacto, getOrders } from '@/services/dashboard/order.dashboard.service'
import { getOrdersSummary } from '@/services/dashboard/orderSummary.dashboard.service'
import { listGiftCards } from '@/services/giftCards/giftCardReports.service'
import { LIMITE_DE_COINCIDENCIAS, sinCallarLoQueFalta } from '@/services/shared/customerSearch'
import { conNombreRepetido } from '@/services/customers/nombreRepetido'
import { conContactoDeLaFicha, contactoParaElRecibo } from '@/services/customers/contactoDeLaFicha'

const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string
let otro: string
const id: Record<string, string> = {}

const TEL = '+52 55 4345 3965'
const CORREO = 'dany.ruiz@correo.mx'

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `D1 ${RUN}`, email: `d1-${RUN}@example.test`, phone: '5550000000' } })).id
  const venue = async (n: number) =>
    (
      await prisma.venue.create({
        data: { name: `D1 ${n} ${RUN}`, slug: `d1-${n}-${RUN}`, organizationId: orgId!, address: 'X', city: 'X', state: 'X', country: 'MX', zipCode: '0', timezone: 'America/Mexico_City' }, // prettier-ignore
      })
    ).id
  venueId = await venue(1)
  otro = await venue(2)
  const ficha = async (llave: string, data: Omit<Prisma.CustomerUncheckedCreateInput, 'venueId'>, en = venueId) =>
    (id[llave] = (await prisma.customer.create({ data: { venueId: en, ...data } })).id)
  await ficha('dany', { firstName: 'Dany', lastName: 'Ruiz', phone: TEL, email: CORREO })
  await ficha('dany2', { firstName: 'DANY ', lastName: 'Ruíz', phone: '3312345678' })
  await ficha('ana', { firstName: 'Ana', phone: '5511112222' })
  // Su nombre ES un teléfono: quien no lo ve lee «Cliente».
  await ficha('sinNombre', { firstName: '55 9876 5432' })
  await ficha('cliente', { firstName: 'Cliente' })
  await ficha('deBaja', { firstName: 'Ana', active: false })
  await ficha('deOtro', { firstName: 'Ana' }, otro)

  const venta = (data: Partial<Prisma.OrderUncheckedCreateInput>) =>
    prisma.order.create({ data: { venueId, orderNumber: `V-${RUN}-${Math.random().toString(36).slice(2, 8)}`, subtotal: 77, taxAmount: 0, total: 77, ...data } }) // prettier-ignore
  id.venta = (await venta({ status: 'COMPLETED', paymentStatus: 'PAID', orderCustomers: { create: { customerId: id.dany } } })).id
  const debe = { status: 'CONFIRMED', paymentStatus: 'PENDING', remainingBalance: 77 } as const
  id.cuenta = (await venta({ ...debe, orderCustomers: { create: { customerId: id.dany } } })).id
  const reserva = await prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `R-${RUN}`,
      startsAt: new Date(),
      endsAt: new Date(),
      blockedEndsAt: new Date(),
      duration: 30,
      guestName: 'X',
    },
  })
  // La de una invitada sin ficha: su contacto está escrito en la cuenta.
  id.cuentaInvitada = (await venta({ ...debe, reservationId: reserva.id, customerName: '55 9999 8888', customerPhone: '5577776666' })).id

  const pack = await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: 100 } })
  const compra = await prisma.creditPackPurchase.create({
    data: { venueId, customerId: id.dany, creditPackId: pack.id, amountPaid: 100, expiresAt: null },
  })
  id.compra = compra.id
  id.presupuesto = (
    await prisma.estimate.create({
      data: { venueId, estimateNumber: 'EST-20261229-001', customerName: 'Dany Ruiz', customerEmail: CORREO, subtotal: 1, total: 1, createdById: 'x', createdByName: 'x' } as any, // prettier-ignore
    })
  ).id
  id.resena = (
    await prisma.review.create({ data: { venueId, overallRating: 5, customerName: '55 4345 3965', source: 'AVOQADO' } as any })
  ).id
})

afterAll(async () => {
  if (!orgId || !venueId || !otro) return
  const where = { venueId: { in: [venueId, otro] } }
  await prisma.review.deleteMany({ where })
  await prisma.estimate.deleteMany({ where })
  await prisma.creditPackPurchase.deleteMany({ where })
  await prisma.creditPack.deleteMany({ where })
  await prisma.order.deleteMany({ where })
  await prisma.reservation.deleteMany({ where })
  await prisma.customer.deleteMany({ where })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otro] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

const clientes = async (q: string, sinContacto = true) =>
  (await getCustomers(venueId, 1, 50, q, undefined, undefined, undefined, undefined, undefined, undefined, { sinContacto })).data
const SI = ['55.4345.3965', '55\u00a04345\u00a03965', '5543453965', '+52 1 55 4345 3965', '3965', CORREO.toUpperCase()]
const NO = ['43453965', '554345396', '4345', '55434', 'dany.ruiz@correo', '@correo.mx', 'correo']

/** Cada pantalla que busca: ¿esta búsqueda trae lo de Dany? */
const PANTALLAS: Record<string, (q: string, sinContacto: boolean) => Promise<boolean>> = {
  'clientes (panel y caja)': async (q, s) => (await clientes(q, s)).some(c => c.id === id.dany),
  'clientes (terminal)': async (q, s) => (await searchCustomers(venueId, q, 10, s)).some(c => c.id === id.dany),
  'por cobrar': async (q, s) => (await cuentasPorCobrar(venueId, { q, sinContacto: s })).cuentas.some(c => c.id === id.cuenta),
  paquetes: async (q, s) =>
    (await getCustomerPurchases(venueId, { search: q }, { sinContacto: s })).purchases.some((p: any) => p.id === id.compra),
}

describe.each(Object.keys(PANTALLAS))('%s', pantalla => {
  const trae = PANTALLAS[pantalla]
  it.each([...SI, 'Dany', 'ruiz'])('sin ver el contacto, «%s» la encuentra', async q => expect(await trae(q, true)).toBe(true))
  it.each(NO)('sin ver el contacto, «%s» no encuentra a nadie por su contacto', async q => expect(await trae(q, true)).toBe(false))
  it('quien sí lo ve busca por pedazos, como siempre', async () => {
    expect(await trae('43453965', false)).toBe(true)
    expect(await trae('dany.ruiz@correo', false)).toBe(true)
  })
})

describe('ventas (lista y resumen)', () => {
  const lista = async (search: string, sinContacto: boolean) => {
    const f = sinContacto ? await buscandoSinContacto(venueId, { search }) : { search }
    const [{ data }, resumen] = await Promise.all([getOrders(venueId, 1, 50, f), getOrdersSummary(venueId, f)])
    expect(resumen.total).toBe(data.length) // el espejo en SQL dice lo mismo
    return data.some((o: any) => o.id === id.venta)
  }
  it.each(['5543453965', '3965', 'Dany', 'dany ruiz'])('«%s» la encuentra', async q => expect(await lista(q, true)).toBe(true))
  it.each(['43453965', '5543453', '4345'])('«%s» no', async q => {
    expect(await lista(q, true)).toBe(false)
  })
  it('quien sí ve el contacto, como siempre', async () => expect(await lista('4345 3965', false)).toBe(true))
  it('sin texto no se busca nada', async () => expect(await buscandoSinContacto(venueId, { search: '  ' })).toEqual({ search: '  ' }))
})

it('la terminal: «por teléfono» no sirve para buscar nombres ni «por correo» para pedazos', async () => {
  const ids = (r: { id: string }[]) => r.map(c => c.id)
  expect(ids(await findCustomerByPhone(venueId, '55 4345 3965', 5, true))).toEqual([id.dany])
  expect(ids(await findCustomerByPhone(venueId, '3965', 5, true))).toEqual([id.dany])
  expect(await findCustomerByPhone(venueId, '434539', 5, true)).toEqual([])
  expect(await findCustomerByPhone(venueId, 'dany', 5, true)).toEqual([])
  expect(ids(await findCustomerByEmail(venueId, CORREO, 5, true))).toEqual([id.dany])
  expect(await findCustomerByEmail(venueId, 'dany', 5, true)).toEqual([])
  expect(ids(await findCustomerByEmail(venueId, 'dany', 5))).toEqual([id.dany])
})

it('un nombre que ES un teléfono no se descubre por pedazos: se busca como se ve, «Cliente»', async () => {
  const con = async (q: string) => (await clientes(q)).map(c => c.id)
  expect(await con('987')).toEqual([])
  expect((await con('cliente')).sort()).toEqual([id.sinNombre, id.cliente].sort())
  expect((await clientes('987', false)).map(c => c.id)).toEqual([id.sinNombre])
  // Lo mismo donde el nombre va escrito en la venta o en la reseña.
  const cuentas = async (q: string) => (await cuentasPorCobrar(venueId, { q, sinContacto: true })).cuentas.map(c => c.id)
  expect(await cuentas('999')).toEqual([])
  expect(await cuentas('5577776666')).toEqual([id.cuentaInvitada])
  expect(await cuentas('6666')).toEqual([id.cuentaInvitada])
  expect(await cuentas('77776666')).toEqual([])
  const resenas = async (search: string, sinContacto: boolean) =>
    (await getReviewsPage(venueId, { page: 1, pageSize: 10, sort: 'newest', search } as any, { sinContacto })).reviews.map(r => r.id)
  expect(await resenas('4345', true)).toEqual([])
  expect(await resenas('4345', false)).toEqual([id.resena])
})

it('presupuestos: el correo sólo completo; el folio y el nombre, como siempre', async () => {
  const con = async (search: string, sinContacto = true) =>
    (await listEstimates(venueId, 1, 10, { search, sinContacto })).estimates.map((e: any) => e.id)
  for (const q of [CORREO, 'dany', '20261229']) expect(await con(q)).toEqual([id.presupuesto])
  expect(await con('@correo.mx')).toEqual([])
  expect(await con('@correo.mx', false)).toEqual([id.presupuesto])
})

it('tarjetas de regalo y movimientos de paquetes: la consulta corre con cada clase de búsqueda', async () => {
  for (const search of [...SI, ...NO, 'AB12', "o'neil 50%"]) {
    expect((await listGiftCards(venueId, { search, sinContacto: true })).items).toEqual([])
    expect((await getTransactionHistory(venueId, { search }, { sinContacto: true })).total).toBe(0)
  }
})

it('`nombreRepetido` cuenta en TODO el negocio, sin los de baja ni otros negocios, y sólo para quien no ve el contacto', async () => {
  const uno = async (q: string, sinContacto = true) => (await clientes(q, sinContacto))[0]
  // «Dany Ruiz» y «DANY  Ruíz» se leen igual, aunque la otra no esté en esta página.
  expect(await uno('5543453965')).toMatchObject({ id: id.dany, nombreRepetido: true })
  expect(await uno('5511112222')).toMatchObject({ id: id.ana })
  expect(await uno('5511112222')).not.toHaveProperty('nombreRepetido')
  // El que se llama como su teléfono se ve igual que «Cliente».
  expect((await clientes('cliente')).every(c => c.nombreRepetido)).toBe(true)
  expect(await uno('5543453965', false)).not.toHaveProperty('nombreRepetido')
  expect(await conNombreRepetido(venueId, [])).toEqual([])
})

describe('editar sin ver el contacto', () => {
  const editar = (llave: string, data: object, sinContacto = true) =>
    updateCustomer(venueId, id[llave], data as any, undefined, { sinContacto })
  const guardado = (llave: string) =>
    prisma.customer.findUniqueOrThrow({ where: { id: id[llave] }, select: { firstName: true, phone: true, email: true } })
  const ficha = async (llave: string, data: object) =>
    (id[llave] = (await prisma.customer.create({ data: { venueId, firstName: llave, ...data } })).id)

  it('no reemplaza ni borra el que hay; cambiar otra cosa, o llenar el que falta, sí', async () => {
    await ficha('eva', { phone: '+52 55 1000 2000' })
    await expect(editar('eva', { phone: '5599990000' })).rejects.toMatchObject({ statusCode: 403, code: 'CONTACTO_OCULTO' })
    await editar('eva', { firstName: 'Eva', phone: '', email: null })
    await editar('eva', { phone: '5510002000', email: 'Eva@correo.mx' })
    expect(await guardado('eva')).toEqual({ firstName: 'Eva', phone: '+52 55 1000 2000', email: 'eva@correo.mx' })
  })

  it('dos personas llenan a la vez el teléfono que faltaba: la segunda no pisa a la primera', async () => {
    await ficha('luz', {})
    const r = await Promise.allSettled([editar('luz', { phone: '5510003000' }), editar('luz', { phone: '5510004000' })])
    const fallida = r.find(x => x.status === 'rejected') as PromiseRejectedResult
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    expect(fallida.reason).toMatchObject({ statusCode: 403, code: 'CONTACTO_OCULTO' })
  })

  it('quien sí lo ve lo cambia, como siempre', async () => {
    await ficha('sol', { phone: '5510005000' })
    await editar('sol', { phone: '5510006000' }, false)
    expect((await guardado('sol')).phone).toBe('5510006000')
  })
})

describe('el contacto de la ficha elegida', () => {
  it('recibo: al de esa ficha; sin contacto, de baja, de otro negocio o con un filtro en lugar del id, error claro', async () => {
    expect(await contactoParaElRecibo(venueId, id.dany, 'phone')).toBe(TEL)
    expect(await contactoParaElRecibo(venueId, id.dany, 'email')).toBe(CORREO)
    await expect(contactoParaElRecibo(venueId, id.cliente, 'phone')).rejects.toThrow('Este cliente no tiene teléfono guardado.')
    await expect(contactoParaElRecibo(venueId, id.ana, 'email')).rejects.toThrow('Este cliente no tiene correo guardado.')
    for (const ajeno of [id.deBaja, id.deOtro, { not: '' }])
      await expect(contactoParaElRecibo(venueId, ajeno, 'phone')).rejects.toMatchObject({ statusCode: 404 })
  })

  it('reserva: completa lo que no viene y no toca lo que sí', async () => {
    const con = (r: object) => conContactoDeLaFicha(venueId, r as any)
    expect(await con({ customerId: id.dany })).toEqual({ customerId: id.dany, guestPhone: TEL, guestEmail: CORREO })
    expect(await con({ customerId: id.dany, guestPhone: '33' })).toEqual({ customerId: id.dany, guestPhone: '33', guestEmail: CORREO })
    for (const r of [{ guestName: 'X' }, { customerId: id.deBaja }, { customerId: id.deOtro }]) expect(await con(r)).toEqual(r)
  })
})

it('🔴 con más de 5,000 clientes y tarjetas que coinciden, ni la venta ni la tarjeta de siempre desaparecen (Codex código r1 #4, r2 #5)', async () => {
  const nuevos = Array.from({ length: 5002 }, (_, i) => ({ venueId, firstName: 'Danya', createdAt: new Date(Date.now() + 60_000 + i) }))
  await prisma.customer.createMany({ data: nuevos })
  const tarjeta = (n: number, data: object) => ({
    ...{ venueId, organizationId: orgId!, codeHash: `h-${RUN}-${n}`, pageToken: `p-${RUN}-${n}`, codeEnc: 'x', codeLast4: 'ZZ99' },
    ...{ initialAmount: 1, balance: 1, termsVersion: '1', deliveryChannel: 'PRINTED', recipientName: 'Danya' },
    ...data,
  })
  try {
    const f = await buscandoSinContacto(venueId, { search: 'dany' })
    expect((await getOrders(venueId, 1, 50, f)).data.map((o: any) => o.id)).toContain(id.venta)
    await prisma.giftCard.createMany({
      data: [
        tarjeta(0, { status: 'ACTIVE', createdAt: new Date('2026-01-01') }),
        ...Array.from({ length: 5001 }, (_, i) => tarjeta(i + 1, { status: 'DEACTIVATED' })),
      ] as any,
    })
    await prisma.giftCard.updateMany({ where: { venueId }, data: { purchaserContact: 'compras@empresa.mx' } })
    for (const search of ['dany', 'compras@empresa.mx'])
      expect((await listGiftCards(venueId, { search, status: ['ACTIVE'], sinContacto: true } as any)).items).toHaveLength(1)
  } finally {
    await prisma.giftCard.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId, firstName: 'Danya' } })
  }
}, 60_000)

it('ventas: un cliente que se llama como su teléfono o su correo no se descubre por pedazos', async () => {
  const extra = await prisma.customer.create({ data: { venueId, firstName: 'maria.luz@correo.mx', lastName: '5588887777' } })
  const venta = await prisma.order.create({
    data: { venueId, orderNumber: `V-${RUN}-pedazos`, subtotal: 31, taxAmount: 0, total: 31, status: 'COMPLETED', customerId: extra.id },
  })
  const trae = async (search: string, sin: boolean) => {
    const f = sin ? await buscandoSinContacto(venueId, { search }) : { search }
    const [{ data }, resumen] = await Promise.all([getOrders(venueId, 1, 50, f), getOrdersSummary(venueId, f)])
    expect(resumen.total).toBe(data.length)
    return data.some((o: any) => o.id === venta.id)
  }
  for (const q of ['maria', '558', 'maria 558', 'luz@correo']) expect([q, await trae(q, true)]).toEqual([q, false])
  expect(await trae('maria', false)).toBe(true)
})

it('🔴 un nombre con números («Estudio 54») se encuentra igual esté en el nombre o en el apellido, en ventas y en tarjetas (Codex código r3 #1)', async () => {
  const fichas = [{ firstName: 'Estudio 54' }, { firstName: 'Estudio', lastName: '54' }, { firstName: '55 5400 1122' }]
  const ids = await Promise.all(fichas.map(async f => (await prisma.customer.create({ data: { venueId, ...f } })).id))
  // El folio también se busca: sin «54» en él ni en el resto de la siembra (Codex código r4 #5).
  for (const [i, customerId] of ids.entries())
    await prisma.order.create({
      data: { venueId, orderNumber: `ESTUDIO-${'ABC'[i]}`, subtotal: 33, taxAmount: 0, total: 33, status: 'COMPLETED', customerId },
    })
  for (const search of ['Estudio 54', '54']) {
    const f = await buscandoSinContacto(venueId, { search })
    const { data } = await getOrders(venueId, 1, 50, f)
    const folios = data.map((o: any) => o.orderNumber)
    expect(folios.filter((n: string) => n.startsWith('ESTUDIO')).sort()).toEqual(['ESTUDIO-A', 'ESTUDIO-B']) // la que se llama como su teléfono, no
    expect((await getOrdersSummary(venueId, f)).total).toBe(data.length)
  }
  const tarjeta = { venueId, organizationId: orgId!, codeEnc: 'x', codeLast4: 'ZZ99', initialAmount: 1, balance: 1, termsVersion: '1' }
  await prisma.giftCard.create({
    data: { ...tarjeta, codeHash: `e-${RUN}`, pageToken: `e-${RUN}`, deliveryChannel: 'PRINTED', recipientName: 'Estudio 54' },
  })
  for (const search of ['Estudio 54', '54']) expect((await listGiftCards(venueId, { search, sinContacto: true })).items).toHaveLength(1)
  await prisma.giftCard.deleteMany({ where: { venueId } })
})

it('pasarse del límite se dice, no se calla (Codex código r3 #2 y #3)', () => {
  expect(sinCallarLoQueFalta(Array(LIMITE_DE_COINCIDENCIAS - 1))).toHaveLength(LIMITE_DE_COINCIDENCIAS - 1)
  expect(() => sinCallarLoQueFalta(Array(LIMITE_DE_COINCIDENCIAS))).toThrow('Hay demasiadas coincidencias')
})

it('🔴 `nombreRepetido` también si el otro nombre trae una tabulación o dos espacios en medio (Codex código r2 #4)', async () => {
  const [una] = await Promise.all(['Rosa  Inés', 'Rosa\tInés'].map(firstName => prisma.customer.create({ data: { venueId, firstName } })))
  const [fila] = await conNombreRepetido(venueId, [{ id: una.id }])
  expect(fila).toMatchObject({ nombreRepetido: true })
})
