/**
 * hz:e255fb63:D1 · Se siembra UNA clienta con su teléfono y su correo en todo lo que los guarda y se piden TODAS las rutas GET del personal,
 * una por una, con quien tiene cada permiso MENOS «Ver teléfono y correo del cliente»: ninguna respuesta los trae. Una ruta nueva entra sola.
 * La misma vuelta con el permiso prueba que la siembra sí llega a las pantallas (si no, esta prueba no estaría mirando nada).
 */
import type { Server } from 'http'
import { randomUUID } from 'crypto'
import request from 'supertest'
import { Prisma, StaffRole } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { permisosConocidos } from '@/lib/permisosDelRol'
import prisma from '@/utils/prismaClient'

jest.unmock('@/services/dashboard/activity-log.service') // la bitácora también trae el contacto en sus cambios
jest.setTimeout(600_000)

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const TEL = '5543453965'
const CORREO = `dany-${RUN}@correo.test`
const contacto = { customerPhone: TEL, customerEmail: CORREO }
/** Aquí hay que poder llamarle a quien reservó o pidió (promesa del 29-dic). */
const EXENTAS = /\/(reservations|class-sessions|waitlist|online-ordering|online-orders)(\/|$)/

type Capa = {
  regexp: RegExp & { fast_slash?: boolean }
  keys: { name: string }[]
  handle: { stack?: Capa[] }
  route?: { path: string | string[]; methods: Record<string, boolean> }
}
/** Todas las rutas GET de la app, con sus `:parámetros`. */
function rutasGet(pila: Capa[], base = ''): string[] {
  return pila.flatMap(capa => {
    if (capa.route) return capa.route.methods.get ? [capa.route.path].flat().map(p => base + p) : []
    if (!capa.handle.stack) return []
    let i = 0
    const montado = capa.regexp.fast_slash
      ? ''
      : capa.regexp.source
          .replace('\\/?(?=\\/|$)', '')
          .replace(/^\^/, '')
          .replace(/\(\?:\\\/\(\[\^\\?\/\]\+\?\)\)/g, () => `/:${capa.keys[i++].name}`)
          .replace(/\\\//g, '/')
          .replace(/\\(.)/g, '$1')
    return rutasGet(capa.handle.stack, base + montado)
  })
}

let server: Server
let token: string
let orgId: string
let venueId: string
const staffIds: string[] = []
const ids: Record<string, string> = {}
const antes = process.env.CONTACTO_SE_PUEDE_OCULTAR
const antesEncargos = process.env.WORK_ORDERS_AVAILABLE

beforeAll(async () => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  process.env.WORK_ORDERS_AVAILABLE = 'true' // escondida, sus rutas dan 404 y aquí no se mirarían
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))

  const org = await prisma.organization.create({ data: { name: RUN, email: `o-${RUN}@x.test`, phone: '5500000000', seatCapExempt: true } })
  orgId = org.id
  const venue = await prisma.venue.create({
    data: { organizationId: orgId, name: RUN, slug: `ct-${RUN}`, status: 'ACTIVE', seatCapExempt: true, timezone: 'America/Mexico_City' },
  })
  venueId = venue.id
  const persona = await prisma.staff.create({
    data: {
      email: `s-${RUN}@x.test`,
      firstName: 'Gerente',
      lastName: 'Prueba',
      emailVerified: true,
      organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
      venues: { create: { venueId, role: StaffRole.MANAGER, active: true, pin: '481516' } },
    },
    include: { venues: true },
  })
  staffIds.push(persona.id)
  token = generateAccessToken(persona.id, orgId, venueId, StaffRole.MANAGER)

  const consumer = await prisma.consumer.create({ data: { email: CORREO, phone: TEL, firstName: 'Dany' } })
  const grupo = await prisma.customerGroup.create({ data: { venueId, name: 'VIP' } })
  const ficha = (data: Omit<Prisma.CustomerUncheckedCreateInput, 'venueId'>) => prisma.customer.create({ data: { venueId, ...data } })
  const dany = await ficha({
    firstName: 'Dany',
    lastName: 'Ruiz',
    phone: TEL,
    email: CORREO,
    consumerId: consumer.id,
    customerGroupId: grupo.id,
    totalVisits: 9,
    lastVisitAt: new Date(),
  })
  const amiga = await ficha({ firstName: TEL, email: `amiga-${CORREO}`, referredByCustomerId: dany.id })
  await prisma.customerTaxProfile.create({
    data: {
      venueId,
      customerId: dany.id,
      rfc: 'XAXX010101000',
      razonSocial: 'DANY',
      regimenFiscal: '616',
      codigoPostal: '01000',
      email: CORREO,
    },
  })
  const referido = await prisma.referral.create({
    data: { venueId, referrerCustomerId: dany.id, referredCustomerId: amiga.id, status: 'PENDING' },
  })

  const terminal = await prisma.terminal.create({
    data: { venueId, serialNumber: `S-${RUN}`, name: 'T1', type: 'TPV_ANDROID', status: 'ACTIVE' },
  })
  const turno = await prisma.shift.create({ data: { venueId, staffId: persona.id, startTime: new Date(), status: 'OPEN' } })
  const venta = (n: number, data: Partial<Prisma.OrderUncheckedCreateInput>) =>
    prisma.order.create({
      data: {
        venueId,
        orderNumber: `V${n}-${RUN}`,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        customerId: dany.id,
        customerName: TEL,
        ...contacto,
        createdById: persona.id,
        servedById: persona.id,
        shiftId: turno.id,
        terminalId: terminal.id,
        orderCustomers: { create: { customerId: dany.id, isPrimary: true } },
        ...data,
      },
    })
  const pagada = await venta(1, { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: 100, completedAt: new Date() })
  await venta(2, { status: 'CONFIRMED', paymentStatus: 'PENDING', remainingBalance: 100, payLater: true })
  const pago = await prisma.payment.create({
    data: {
      venueId,
      orderId: pagada.id,
      amount: 100,
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 100,
      processedById: persona.id,
      shiftId: turno.id,
      terminalId: terminal.id,
    },
  })
  const recibo = await prisma.digitalReceipt.create({
    data: {
      paymentId: pago.id,
      recipientEmail: CORREO,
      recipientPhone: TEL,
      status: 'SENT',
      dataSnapshot: { customer: { name: 'Dany Ruiz', phone: TEL, email: CORREO }, order: { id: pagada.id, ...contacto } },
    },
  })
  const resena = await prisma.review.create({
    data: { venueId, overallRating: 5, customerName: CORREO, customerEmail: CORREO, source: 'AVOQADO', paymentId: pago.id },
  })
  const presupuesto = await prisma.estimate.create({
    data: {
      venueId,
      estimateNumber: `E-${RUN}`,
      customerId: dany.id,
      customerName: 'Dany',
      ...contacto,
      subtotal: 1,
      total: 1,
      createdByName: 'x',
    },
  })
  const encargo = await prisma.workOrder.create({
    data: {
      venueId,
      number: 1,
      altaKey: randomUUID(),
      publicToken: randomUUID(),
      customerId: dany.id,
      customerName: TEL,
      customerPhone: TEL,
      ivaTratamiento: 'IVA_16',
      quotes: { create: { number: 1, ivaTratamiento: 'IVA_16', total: 100, depositAmount: 0, validUntil: new Date() } },
    },
  })
  const tarjeta = await prisma.giftCard.create({
    data: {
      venueId,
      organizationId: orgId,
      customerId: dany.id,
      codeHash: randomUUID(),
      codeEnc: 'enc',
      codeLast4: '1234',
      pageToken: randomUUID(),
      initialAmount: 300,
      balance: 300,
      status: 'ACTIVE',
      termsVersion: 'v1',
      deliveryChannel: 'EMAIL',
      purchaserName: 'Dany',
      purchaserContact: CORREO,
      recipientName: 'Dany',
      recipientEmail: CORREO,
      recipientPhone: TEL,
    },
  })
  const paquete = await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: 100 } })
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId: dany.id,
      creditPackId: paquete.id,
      amountPaid: 100,
      receiptSnapshot: { customer: { email: CORREO, phone: TEL } },
    },
  })
  const proveedor = await prisma.paymentProvider.upsert({
    where: { code: 'CONTACTO_TEST' },
    create: { code: 'CONTACTO_TEST', name: 'Prueba', type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  const canal = await prisma.ecommerceMerchant.create({
    data: {
      venueId,
      businessName: 'Liga',
      contactEmail: `n-${RUN}@x.test`,
      publicKey: `pk_test_${RUN}`,
      secretKeyHash: `h-${RUN}`,
      providerId: proveedor.id,
      providerCredentials: {},
    },
  })
  const liga = await prisma.paymentLink.create({
    data: {
      shortCode: RUN.slice(-10),
      venueId,
      ecommerceMerchantId: canal.id,
      createdById: persona.id,
      customerId: dany.id,
      title: 'Liga',
      amountType: 'FIXED',
      amount: 100,
    },
  })
  const sesion = await prisma.checkoutSession.create({
    data: {
      sessionId: `cs_${RUN}`,
      ecommerceMerchantId: canal.id,
      amount: 100,
      expiresAt: new Date(Date.now() + 86_400_000),
      paymentLinkId: liga.id,
      status: 'COMPLETED',
      completedAt: new Date(),
      customerName: 'Dany',
      attributedCustomerId: dany.id,
      ...contacto,
    },
  })
  const bitacora = await prisma.activityLog.create({
    data: {
      venueId,
      staffId: persona.id,
      action: 'CUSTOMER_UPDATED',
      entity: 'Customer',
      entityId: dany.id,
      data: { phone: TEL, email: CORREO, changes: { phone: { old: TEL, new: TEL } } },
    },
  })
  Object.assign(ids, {
    venueId,
    orgId,
    organizationId: orgId,
    slug: venue.slug,
    venueSlug: venue.slug,
    customerId: dany.id,
    groupId: grupo.id,
    customerGroupId: grupo.id,
    orderId: pagada.id,
    paymentId: pago.id,
    receiptId: recibo.id,
    accessKey: recibo.accessKey,
    reviewId: resena.id,
    estimateId: presupuesto.id,
    workOrderId: encargo.id,
    column: 'quoted', // del tablero de Encargos
    giftCardId: tarjeta.id,
    cardId: tarjeta.id,
    packId: paquete.id,
    creditPackId: paquete.id,
    purchaseId: compra.id,
    paymentLinkId: liga.id,
    linkId: liga.id,
    sessionId: sesion.sessionId,
    referralId: referido.id,
    shiftId: turno.id,
    terminalId: terminal.id,
    staffId: persona.id,
    staffVenueId: persona.venues[0].id,
    teamMemberId: persona.venues[0].id,
    logId: bitacora.id,
  })
})

afterAll(async () => {
  if (antes === undefined) delete process.env.CONTACTO_SE_PUEDE_OCULTAR
  else process.env.CONTACTO_SE_PUEDE_OCULTAR = antes
  if (antesEncargos === undefined) delete process.env.WORK_ORDERS_AVAILABLE
  else process.env.WORK_ORDERS_AVAILABLE = antesEncargos
  await new Promise<void>(listo => server.close(() => listo()))
})

/** `:id` a secas: el de la cosa que nombra el tramo de antes. */
const POR_TRAMO: Record<string, string> = {
  customers: 'customerId',
  'customer-groups': 'groupId',
  orders: 'orderId',
  payments: 'paymentId',
  reviews: 'reviewId',
  estimates: 'estimateId',
  'work-orders': 'workOrderId',
  'gift-cards': 'giftCardId',
  'payment-links': 'linkId',
  shifts: 'shiftId',
  venues: 'venueId',
}
const direccion = (ruta: string) => {
  const tramos = ruta.split('/')
  return tramos
    .map((t, i) => {
      const nombre = t.match(/^:([A-Za-z0-9_]+)/)?.[1]
      return nombre ? (ids[nombre] ?? ids[POR_TRAMO[tramos[i - 1]]] ?? 'x') : t
    })
    .join('/')
}
/** Los filtros que casi todas piden; una ruta que no los conoce los ignora. */
const hoy = new Date()
const dia = (d: number) => new Date(hoy.getTime() + d * 86_400_000).toISOString()
const FILTROS = [
  '',
  `?page=1&pageSize=20&limit=20&startDate=${dia(-2)}&endDate=${dia(2)}&from=${dia(-2).slice(0, 10)}&to=${dia(2).slice(0, 10)}`,
  `?startDate=${dia(-2).slice(0, 10)}&endDate=${dia(2).slice(0, 10)}`,
  `?q=${TEL}&search=${TEL}&phone=${TEL}&email=${encodeURIComponent(CORREO)}`,
]

async function ponerPermisos(conContacto: boolean) {
  const exactPermissions = [...permisosConocidos().filter(p => p !== PERMISO_VER_CONTACTO), ...(conContacto ? [PERMISO_VER_CONTACTO] : [])]
  await prisma.venueRolePermission.upsert({
    where: { venueId_role: { venueId, role: 'MANAGER' } },
    create: { venueId, role: 'MANAGER', exactPermissions, modifiedBy: staffIds[0] },
    update: { exactPermissions },
  })
}

/** Qué peticiones (ruta y filtro) enseñan el teléfono y cuáles el correo. Lo que no es texto (una imagen, un PDF) no cuenta aquí. */
async function lasQueLoEnsenan(rutas: string[]) {
  const ensenan = new Set<string>()
  /** Qué contestó cada petición: taparla no puede cambiar su resultado, y una que no contestó no prueba nada. */
  const estados: Record<string, number> = {}
  for (const ruta of rutas)
    for (const filtro of FILTROS) {
      const r = await request(server)
        .get(direccion(ruta) + filtro)
        .set({
          Authorization: `Bearer ${token}`,
          'X-Forwarded-For': `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.9`,
        })
        .timeout(15_000)
        .catch(error => ({ status: 0, text: String(error) }) as request.Response)
      estados[ruta + filtro] = r.status
      if (r.text?.includes(TEL)) ensenan.add(`${ruta}${filtro} teléfono`)
      if (r.text?.includes(CORREO)) ensenan.add(`${ruta}${filtro} correo`)
    }
  return { ensenan: [...ensenan].sort(), estados }
}

/** Lo que hoy enseña cada pantalla a quien sí ve el contacto. Una que deje de contestar o pierda el dato truena aquí (Codex código r5 y r6). */
const ENSENAN: [string, ...string[]][] = [
  ['dashboard/reports/pay-later-aging', 'teléfono'],
  ['dashboard/reports/venues/:venueId/pay-later-aging', 'teléfono'],
  ['dashboard/venues/:venueId/activity-log/', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/activity-log/export', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/credit-packs/purchases', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/credit-packs/purchases/:customerId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/customer-groups/:groupId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/customers', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/customers/:customerId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/customers/stats', 'teléfono'],
  ['dashboard/venues/:venueId/gift-cards/:giftCardId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/orders', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/orders/:orderId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/payment-links/', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/payment-links/:linkId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/payments', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/payments/:paymentId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/payments/:paymentId/receipts', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/receipts/:receiptId', 'teléfono', 'correo'],
  ['dashboard/venues/:venueId/referrals/', 'teléfono'],
  ['dashboard/venues/:venueId/referrals/customers/:customerId/referrals', 'teléfono'],
  ['dashboard/venues/:venueId/reviews', 'correo'],
  ['dashboard/venues/:venueId/work-orders/', 'teléfono'],
  ['dashboard/venues/:venueId/work-orders/:id', 'teléfono'],
  ['dashboard/venues/:venueId/work-orders/board', 'teléfono'],
  ['dashboard/venues/:venueId/work-orders/board/:column', 'teléfono'],
  ['mobile/venues/:venueId/customers', 'teléfono', 'correo'],
  ['mobile/venues/:venueId/customers/:customerId/credit-balance', 'teléfono', 'correo'],
  ['mobile/venues/:venueId/estimates', 'teléfono', 'correo'],
  ['mobile/venues/:venueId/estimates/:estimateId', 'teléfono', 'correo'],
  ['mobile/venues/:venueId/orders', 'teléfono'],
  ['mobile/venues/:venueId/orders/:orderId', 'teléfono'],
  ['mobile/venues/:venueId/transactions/:paymentId', 'teléfono'],
  ['tpv/venues/:venueId/cuentas-por-cobrar', 'teléfono'],
  ['tpv/venues/:venueId/customers/:customerId', 'teléfono', 'correo'],
  ['tpv/venues/:venueId/customers/recent', 'teléfono', 'correo'],
  ['tpv/venues/:venueId/customers/search', 'teléfono', 'correo'],
  ['tpv/venues/:venueId/orders/:orderId', 'teléfono', 'correo'],
  ['tpv/venues/:venueId/orders/:orderId/customers', 'teléfono', 'correo'],
  ['tpv/venues/:venueId/orders/pay-later', 'teléfono', 'correo'],
]

it('🔴 sin la casilla, ninguna respuesta del personal trae el teléfono ni el correo; con ella, las pantallas de siempre sí', async () => {
  const rutas = [...new Set(rutasGet((app as any)._router.stack))].filter(
    r => /^\/api\/v1\/(dashboard|mobile|tpv|organizations|me)\//.test(r) && !/superadmin|stream|\/auth\//.test(r),
  )
  expect(rutas.length).toBeGreaterThan(500)

  await ponerPermisos(true)
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '0'
  const apagado = await lasQueLoEnsenan(rutas)
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  const con = await lasQueLoEnsenan(rutas)
  await ponerPermisos(false)
  const sin = await lasQueLoEnsenan(rutas)
  if (process.env.VER_RUTAS) console.log(JSON.stringify({ total: rutas.length, apagado, con, sin }, null, 1))

  // Prenderlo no cambia el resultado de ninguna, con o sin la casilla, y todas contestan.
  const distintas = (otro: typeof con) => Object.keys(apagado.estados).filter(p => apagado.estados[p] !== otro.estados[p])
  expect(distintas(con)).toEqual([])
  expect(distintas(sin)).toEqual([])
  expect(Object.keys(sin.estados).filter(p => sin.estados[p] === 0)).toEqual([])
  // Un 500 en las tres también esconde lo que la pantalla enseña (Codex código r3 #4 y r4 #4). Éstas ya lo daban: no esperan una fecha con hora o un
  // `limit` en texto, que ninguna app les manda.
  // `provider-status` le pregunta al PAC, que aquí no está.
  const YA_TRONABAN = /\/(activity-log\/(export)?|credit-packs\/purchases\/:customerId)\?page=1|\/emisores\/:emisorId\/provider-status/
  expect(Object.keys(sin.estados).filter(p => sin.estados[p] >= 500 && !YA_TRONABAN.test(p))).toEqual([])
  expect(sin.ensenan.filter(r => !EXENTAS.test(r))).toEqual([])
  // Con la casilla se ve exactamente donde se ve hoy, petición por petición y dato por dato; y son bastantes: la siembra llegó.
  expect(con.ensenan).toEqual(apagado.ensenan)
  const deHoy = new Set(con.ensenan.map(r => r.replace(/\?\S*/, '')))
  expect(ENSENAN.flatMap(([ruta, ...datos]) => datos.map(d => `/api/v1/${ruta} ${d}`)).filter(r => !deHoy.has(r))).toEqual([])
  // Recorre más de 500 rutas tres veces: ~158 s normales; en una máquina lenta de GitHub pasó de 300 (30-dic).
}, 600_000)

describe('el recorrido de una cajera sin la casilla', () => {
  beforeAll(() => ponerPermisos(false))
  const comoElla = (r: request.Test) => r.set({ Authorization: `Bearer ${token}` })
  const enLaBase = () =>
    prisma.customer.findUniqueOrThrow({ where: { id: ids.customerId }, select: { phone: true, email: true, lastName: true } })

  it.each(['dashboard', 'mobile'])(
    '🔴 %s: corrige el apellido con el contacto vacío y no lo borra; cambiarlo se lo niega con su aviso',
    async app => {
      const ficha = `/api/v1/${app}/venues/${venueId}/customers/${ids.customerId}`
      const guardada = await comoElla(request(server).put(ficha)).send({
        firstName: 'Dany',
        lastName: `Ruiz ${app}`,
        phone: '',
        email: null,
      })
      expect([guardada.status, guardada.text.includes(TEL)]).toEqual([200, false])
      expect(await enLaBase()).toEqual({ phone: TEL, email: CORREO, lastName: `Ruiz ${app}` })

      const cambio = await comoElla(request(server).put(ficha)).send({ phone: '3312345678' })
      expect(cambio.status).toBe(403)
      expect(cambio.body).toMatchObject({ code: 'CONTACTO_OCULTO' })
      expect(cambio.body.message).toBe('Este cliente ya tiene un teléfono guardado. Pídele a un gerente que lo cambie.')
      expect((await enLaBase()).phone).toBe(TEL)
    },
  )

  it('la encuentra por su terminación o su número completo, nunca por un pedazo, y no lee ninguno', async () => {
    const buscar = async (q: string) =>
      (await comoElla(request(server).get(`/api/v1/dashboard/venues/${venueId}/customers`)).query({ search: q })).body.data.map(
        (c: any) => c.id,
      )
    expect(await buscar(TEL.slice(-4))).toContain(ids.customerId)
    expect(await buscar(`+52 1 ${TEL}`)).toContain(ids.customerId)
    for (const pedazo of [TEL.slice(0, 6), TEL.slice(-5), CORREO.slice(0, 8)]) expect(await buscar(pedazo)).toEqual([])
  })
})
