/**
 * A qué cuenta se cobró, todas las sucursales juntas (REAL PostgreSQL): cada destino y cada cuenta, iguales AL CENTAVO a la suma de lo que
 * el Resumen de ventas (`getSalesSummary`) dice de cada sucursal. Los totales de «ayer» también están escritos a mano: sin ellos, dos
 * ceros iguales pasarían por una comparación. Si esta prueba truena porque cambió el Resumen, cambia igual `cuentasPorSucursal.ts`.
 *
 * Reloj fijo: el viernes 13-jun-2025 a las 16:20 de la CDMX.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern cuentasPorSucursal --ci
 */
import type { PaymentFundsFlow, PaymentMethod, TenderSystemKind } from '@prisma/client'
import { DateTime } from 'luxon'

import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import type { PanelAccounts } from '@/services/negocios/cuentasPorSucursal'
import { armarPanel } from '@/services/negocios/panelDeNegocios.service'
import { normalizarPeriodo, periodoDelPanel, type PeriodoPedido } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'

jest.setTimeout(120000)

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana' // una hora menos que la CDMX en junio
const reloj = (s: string, zona = MX) => DateTime.fromISO(s, { zone: zona }).toJSDate()
const T = reloj('2025-06-13T16:20')
const AYER: PeriodoPedido = { period: 'yesterday' }
const JUNIO: PeriodoPedido = { period: 'custom', from: '2025-06-01', to: '2025-06-30' }

const suffix = `cuentas-${Date.now()}`
const cents = (n: number) => Math.round(n * 100)

let org: { id: string; name: string }
let providerId: string
let ecommerceId: string
let norte: SucursalDelPanel, sur: SucursalDelPanel, linea: SucursalDelPanel
let seq = 0
const cuentasCreadas: string[] = []

async function sucursal(timezone = MX, currency = 'MXN'): Promise<SucursalDelPanel> {
  const nombre = `v${++seq}-${suffix}`
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: nombre, slug: nombre, timezone, currency },
    select: { id: true, name: true, slug: true, status: true },
  })
  return { ...venue, organizationId: org.id, organizationName: org.name, timezone, currency }
}

async function cuenta(datos: { displayName?: string; alias?: string; active?: boolean; angelpayAffiliation?: string }): Promise<string> {
  const { id } = await prisma.merchantAccount.create({
    data: { providerId, externalMerchantId: `m${++seq}-${suffix}`, credentialsEncrypted: {}, ...datos },
    select: { id: true },
  })
  cuentasCreadas.push(id)
  return id
}

async function tipoDePago(
  s: SucursalDelPanel,
  name: string,
  extra: { countsAsPhysicalCash?: boolean; systemKind?: TenderSystemKind } = {},
) {
  const deSistema = extra.systemKind && { isSystem: true, showOnPos: false }
  const { id } = await prisma.venueTenderType.create({
    data: { venueId: s.id, name, normalizedName: name.toLowerCase(), baseMethod: 'OTHER', ...extra, ...deSistema },
    select: { id: true },
  })
  return id
}

async function emisor(s: SucursalDelPanel, merchantAccountId: string, legalName: string) {
  const { id } = await prisma.fiscalEmisor.create({
    data: { venueId: s.id, rfc: `RFC${++seq}-${suffix}`, legalName, regimenFiscal: '601', lugarExpedicion: '01000' },
    select: { id: true },
  })
  await prisma.merchantFiscalConfig.create({ data: { venueId: s.id, merchantAccountId, fiscalEmisorId: id } })
}

interface Cobro {
  amount: number
  tip?: number
  method?: PaymentMethod
  cuenta?: string
  fundsFlow?: PaymentFundsFlow
  tipo?: string
  cuentaComoEfectivo?: boolean
  redondeo?: number
  enLinea?: true
  processorId?: string
  /** El cobro que devuelve; sin él, un importe negativo es una devolución suelta. */
  de?: string
  status?: 'PENDING'
  /** Hora en que lo hizo el aparato, si llegó después. */
  hecho?: string
}
/** Tarjeta por default. `cuando` es la hora local de la sucursal. */
async function cobro(s: SucursalDelPanel, cuando: string, c: Cobro): Promise<string> {
  const createdAt = reloj(cuando, s.timezone)
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId: s.id,
      orderNumber: `C-${++seq}-${suffix}`,
      createdAt,
      subtotal: Math.abs(c.amount),
      discountAmount: 0,
      taxAmount: 0,
      total: Math.abs(c.amount),
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
    select: { id: true },
  })
  const { id } = await prisma.payment.create({
    data: {
      venueId: s.id,
      orderId,
      amount: c.amount,
      tipAmount: c.tip ?? 0,
      method: c.method ?? (c.tipo ? 'OTHER' : 'CREDIT_CARD'),
      type: c.amount < 0 ? 'REFUND' : 'REGULAR',
      status: c.status ?? 'COMPLETED',
      merchantAccountId: c.cuenta,
      ecommerceMerchantId: c.enLinea && ecommerceId,
      fundsFlow: c.fundsFlow,
      tenderTypeId: c.tipo,
      tenderCountsAsCash: c.cuentaComoEfectivo,
      cashRoundingAmount: c.redondeo ?? 0,
      processorId: c.processorId,
      processorData: c.de ? { originalPaymentId: c.de } : undefined,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: c.amount,
      createdAt,
      clientCreatedAt: c.hecho ? reloj(c.hecho, s.timezone) : undefined,
    },
    select: { id: true },
  })
  return id
}

/** La sesión pagada de una liga en otra moneda, por cualquiera de los tres enlaces que se han escrito. */
const liga = (currency: string, enlace: { paymentId?: string; blumonCheckoutId?: string; metadata?: { stripePaymentIntentId: string } }) =>
  prisma.checkoutSession.create({
    data: {
      sessionId: `cs${++seq}-${suffix}`,
      ecommerceMerchantId: ecommerceId,
      amount: 1,
      currency,
      status: 'COMPLETED',
      expiresAt: T,
      ...enlace,
    },
  })

/** Lo que el Resumen de cada sucursal dice del mismo periodo, sumado en centavos. */
async function sumaDeLosResumenes(sucursales: SucursalDelPanel[], p: PeriodoPedido) {
  const suma = { cash: 0, cashRounding: 0, online: 0, other: 0, terminal: 0 }
  const cuentas: Record<string, { collected: number; transactions: number; venueIds: string[] }> = {}
  const foreign: Record<string, number> = {}
  for (const s of sucursales) {
    const { actual } = periodoDelPanel(normalizarPeriodo(p, MX, T), s.timezone, T)!
    const r = await getSalesSummary(s.id, {
      startDate: actual.desde.toISOString(),
      endDate: actual.hasta.toISOString(),
      timezone: s.timezone,
      groupBy: 'paymentMethod',
      includeMerchantBreakdown: true,
    })
    const d = r.statementDestinations!
    suma.cash += cents(d.drawer.collected) + cents(d.drawer.cashRounding!)
    suma.cashRounding += cents(d.drawer.cashRounding!)
    suma.online += cents(d.online.collected)
    suma.other += cents(d.other.collected)
    suma.terminal += cents(d.terminal.collected)
    for (const f of d.foreignCurrency ?? []) foreign[f.currency] = (foreign[f.currency] ?? 0) + cents(f.net)
    for (const m of r.byMerchantAccount!) {
      const deLaCuenta = (cuentas[m.merchantAccountId] ??= { collected: 0, transactions: 0, venueIds: [] })
      deLaCuenta.collected += cents(m.collectedOnCard)
      // Allá sus transacciones cuentan también las devoluciones; aquí sólo cobros.
      deLaCuenta.transactions += m.transactionCount - m.refundCount!
      deLaCuenta.venueIds.push(s.id)
    }
  }
  return { suma, cuentas, foreign }
}

async function cuadraConElResumen(sucursales: SucursalDelPanel[], p: PeriodoPedido): Promise<PanelAccounts> {
  const accounts = (await armarPanel(sucursales, p, T)).accounts!
  const { suma, cuentas, foreign } = await sumaDeLosResumenes(sucursales, p)
  const { terminal, ...destinos } = suma
  for (const k of ['cash', 'cashRounding', 'online', 'other'] as const) expect([k, cents(accounts[k])]).toEqual([k, destinos[k]])
  expect(
    Object.fromEntries(
      accounts.accounts.map(a => [
        a.id,
        {
          collected: cents(a.collected),
          transactions: a.transactions,
          venueIds: sucursales.map(s => s.id).filter(id => a.venueIds.includes(id)),
        },
      ]),
    ),
  ).toEqual(cuentas)
  expect(Object.fromEntries(accounts.foreign.map(f => [f.currency, cents(f.collected)]))).toEqual(foreign)
  expect(cents(accounts.total)).toBe(terminal + suma.cash + suma.online + suma.other)
  return accounts
}

/** Truena sólo la lectura de las cuentas. */
async function sinCuentas<R>(hacer: () => Promise<R>): Promise<R> {
  const original = prisma.$queryRawUnsafe.bind(prisma) as (sql: string, ...params: unknown[]) => Promise<unknown>
  const espia = jest
    .spyOn(prisma, '$queryRawUnsafe')
    .mockImplementation(((sql: string, ...params: unknown[]) =>
      sql.includes('sesiones_extranjeras') ? Promise.reject(new Error('conexión perdida')) : original(sql, ...params)) as never)
  try {
    return await hacer()
  } finally {
    espia.mockRestore()
  }
}

const c = {} as Record<'uno' | 'dos' | 'dosBis' | 'inactiva' | 'devuelta' | 'soloDevolvio' | 'enCero', string>
const todas = () => [norte, sur, linea]
const nombres = (a: PanelAccounts) => Object.fromEntries(a.accounts.map(x => [x.id, x.legalName]))

beforeAll(async () => {
  org = await prisma.organization.create({
    data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
    select: { id: true, name: true },
  })
  providerId = (await prisma.paymentProvider.create({ data: { code: suffix, name: suffix, type: 'PAYMENT_PROCESSOR' } })).id
  norte = await sucursal()
  sur = await sucursal(TIJUANA)
  linea = await sucursal()
  ecommerceId = (
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: linea.id,
        businessName: 'En línea',
        contactEmail: `${suffix}@example.test`,
        publicKey: `pk_test_${suffix}`,
        secretKeyHash: suffix,
        providerId,
        providerCredentials: {},
      },
    })
  ).id
  c.uno = await cuenta({ displayName: 'Terminal 1', alias: 'no se usa', angelpayAffiliation: '1234567' })
  c.dos = await cuenta({ displayName: 'Terminal 2' })
  c.dosBis = await cuenta({ displayName: 'Terminal 2' })
  c.inactiva = await cuenta({ alias: 'La de antes', active: false })
  c.devuelta = await cuenta({})
  c.soloDevolvio = await cuenta({})
  c.enCero = await cuenta({ displayName: 'Sólo cortesías' })

  const propio = await tipoDePago(norte, 'Transferencia de la app')
  const vale = await tipoDePago(norte, 'Vale de despensa', { countsAsPhysicalCash: true })
  const regalo = await tipoDePago(norte, 'Tarjeta de regalo', { systemKind: 'GIFT_CARD' })
  const cambio = await tipoDePago(norte, 'Cambio', { systemKind: 'EXCHANGE_CREDIT' })
  const aFavor = await tipoDePago(norte, 'Saldo a favor', { systemKind: 'STORE_CREDIT' })
  const anticipo = await tipoDePago(norte, 'Pagado en línea', { systemKind: 'RESERVATION_PREPAYMENT' })

  // ── Ayer (jueves 12) · norte ──
  await cobro(norte, '2025-06-12T10:00', { amount: 100.1, tip: 10.01, cuenta: c.uno })
  await cobro(norte, '2025-06-12T10:10', { amount: -30.05, tip: -3, cuenta: c.uno })
  await cobro(norte, '2025-06-12T10:20', { amount: 200.2, cuenta: c.dos, fundsFlow: 'AVOQADO_PROCESSED' })
  // El mismo folio que una liga en euros de OTRA sucursal: ésta es en pesos.
  await cobro(norte, '2025-06-12T10:30', { amount: 9.09, cuenta: c.dos, processorId: `blm-${suffix}` })
  await cobro(norte, '2025-06-12T10:40', { amount: 50.35, method: 'CASH' })
  await cobro(norte, '2025-06-12T10:50', { amount: 40.45, method: 'CASH', cuenta: c.uno }) // la terminal guarda su cuenta también en efectivo
  await cobro(norte, '2025-06-12T11:00', { amount: 39.92, method: 'CASH', fundsFlow: 'CASH_DRAWER', redondeo: 0.08 })
  await cobro(norte, '2025-06-12T11:10', { amount: 15.25, tipo: vale, cuentaComoEfectivo: true })
  await cobro(norte, '2025-06-12T11:20', { amount: 25.15, tipo: propio, cuentaComoEfectivo: false })
  await cobro(norte, '2025-06-12T11:30', { amount: 60.6, cuenta: c.uno, fundsFlow: 'EXTERNAL_RECORDED' }) // la terminal de otro banco
  await cobro(norte, '2025-06-12T11:40', { amount: 7.07 }) // tarjeta vieja, sin cuenta
  // Efectivo que no entró al cajón: su redondeo no es de «Ya en tu mano».
  await cobro(norte, '2025-06-12T11:45', { amount: 12.12, method: 'CASH', fundsFlow: 'EXTERNAL_RECORDED', redondeo: 0.03 })
  await cobro(norte, '2025-06-12T11:50', { amount: 0, cuenta: c.enCero })
  // Nada de esto es dinero de ayer.
  await cobro(norte, '2025-06-12T12:00', { amount: 500, tipo: regalo, fundsFlow: 'AVOQADO_PROCESSED' })
  await cobro(norte, '2025-06-12T12:10', { amount: 600, tipo: cambio })
  await cobro(norte, '2025-06-12T12:20', { amount: 650, tipo: aFavor })
  await cobro(norte, '2025-06-12T12:30', { amount: 700, tipo: anticipo, fundsFlow: 'EXTERNAL_RECORDED' })
  await cobro(norte, '2025-06-12T12:40', { amount: 900, cuenta: c.uno, status: 'PENDING' })
  await cobro(norte, '2025-06-12T03:59', { amount: 77.77, cuenta: c.uno }) // la madrugada es del miércoles

  // ── Ayer · sur (Tijuana) ──
  await cobro(sur, '2025-06-12T10:00', { amount: 300.3, tip: 5.05, cuenta: c.uno })
  await cobro(sur, '2025-06-13T03:30', { amount: 11.11, cuenta: c.uno }) // 4:30 en la CDMX: aquí sigue siendo jueves
  await cobro(sur, '2025-06-12T10:10', { amount: 80.8, cuenta: c.dosBis })
  await cobro(sur, '2025-06-12T10:20', { amount: 20.2, method: 'CASH', redondeo: -0.2 })
  await cobro(sur, '2025-06-13T09:00', { amount: 13.13, method: 'CASH', hecho: '2025-06-12T20:00' }) // esperó internet
  await cobro(sur, '2025-06-12T10:30', { amount: -5.05, method: 'CASH' })

  // ── Ayer · linea ──
  const enLinea = { enLinea: true, fundsFlow: 'AVOQADO_PROCESSED' } as const
  const pedido = await cobro(linea, '2025-06-12T10:00', { amount: 200.2, ...enLinea })
  await cobro(linea, '2025-06-12T10:10', { amount: -50.1, de: pedido })
  await liga('484', { paymentId: await cobro(linea, '2025-06-12T10:20', { amount: 25.25, ...enLinea }) }) // `484` es el peso
  const dolares = await cobro(linea, '2025-06-12T10:30', { amount: 100, ...enLinea })
  await liga('usd', { paymentId: dolares })
  await cobro(linea, '2025-06-12T10:40', { amount: -20, de: dolares })
  await liga('eur', { metadata: { stripePaymentIntentId: `pi-${suffix}` } })
  await cobro(linea, '2025-06-12T10:50', { amount: 50, processorId: `pi-${suffix}`, ...enLinea })
  await liga(' EUR ', { blumonCheckoutId: `blm-${suffix}` })
  await cobro(linea, '2025-06-12T11:00', { amount: 31, processorId: `blm-${suffix}` })
  await cobro(linea, '2025-06-12T11:10', { amount: 45.45, cuenta: c.inactiva })
  await cobro(linea, '2025-06-12T11:20', { amount: 90.9, cuenta: c.devuelta })
  await cobro(linea, '2025-06-12T11:30', { amount: -90.9, cuenta: c.devuelta })
  await cobro(linea, '2025-06-12T11:40', { amount: -70.7, cuenta: c.soloDevolvio })

  // ── Otros días de junio ──
  await cobro(norte, '2025-06-02T10:00', { amount: 1000.01, cuenta: c.uno })
  await cobro(sur, '2025-06-05T10:00', { amount: 17.17, method: 'CASH' })
  await cobro(linea, '2025-06-13T10:00', { amount: 55.55, cuenta: c.dos })

  await emisor(norte, c.uno, 'Uno Norte')
  await emisor(sur, c.uno, 'Uno Sur')
  await emisor(norte, c.dos, 'Dos')
  await emisor(sur, c.dos, 'Dos en otra sucursal') // ahí esa cuenta no cobró
})

afterAll(async () => {
  if (!org) return
  const deEstas = { venue: { organizationId: org.id } }
  await prisma.checkoutSession.deleteMany({ where: { ecommerceMerchantId: ecommerceId } })
  await prisma.payment.deleteMany({ where: deEstas })
  await prisma.order.deleteMany({ where: deEstas })
  await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccountId: { in: cuentasCreadas } } })
  await prisma.fiscalEmisor.deleteMany({ where: deEstas })
  await prisma.venueTenderType.deleteMany({ where: deEstas })
  await prisma.ecommerceMerchant.deleteMany({ where: { id: ecommerceId } })
  await prisma.venue.deleteMany({ where: { organizationId: org.id } })
  await prisma.merchantAccount.deleteMany({ where: { id: { in: cuentasCreadas } } })
  await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
  await prisma.organization.deleteMany({ where: { id: org.id } })
  await prisma.$disconnect()
})

describe('cuadra con el Resumen de cada sucursal', () => {
  it('ayer: cada destino, cada cuenta y lo de otra moneda, y las cifras escritas a mano', async () => {
    const accounts = await cuadraConElResumen(todas(), AYER)
    expect(accounts).toMatchObject({
      cash: 174.13, // 50.35 + 40.45 + 39.92 + 0.08 + 15.25 · 20.20 − 0.20 + 13.13 − 5.05
      cashRounding: -0.12,
      online: 175.35, // 200.20 − 50.10 + 25.25
      other: 104.94, // 25.15 + 60.60 + 7.07 + 12.12
      total: 1112.78,
      foreign: [
        { currency: 'EUR', collected: 81 },
        { currency: 'USD', collected: 80 },
      ],
    })
    // De la que más cobró a la que menos. La que sólo tuvo un cobro de $0 no sale; la inactiva y la que devolvió todo, sí.
    const base = { affiliation: null, legalName: null }
    expect(accounts.accounts).toEqual([
      { ...base, id: c.uno, name: 'Terminal 1', affiliation: '1234567', collected: 393.52, transactions: 3, venueIds: [norte.id, sur.id] },
      { ...base, id: c.dos, name: 'Terminal 2', legalName: 'Dos', collected: 209.29, transactions: 2, venueIds: [norte.id] },
      { ...base, id: c.dosBis, name: 'Terminal 2', collected: 80.8, transactions: 1, venueIds: [sur.id] },
      { ...base, id: c.inactiva, name: 'La de antes', collected: 45.45, transactions: 1, venueIds: [linea.id] },
      { ...base, id: c.devuelta, name: 'Comercio', collected: 0, transactions: 1, venueIds: [linea.id] },
      { ...base, id: c.soloDevolvio, name: 'Comercio', collected: -70.7, transactions: 0, venueIds: [linea.id] },
    ])
  })

  it('un mes también, y hoy', async () => {
    const junio = await cuadraConElResumen(todas(), JUNIO)
    expect(junio.accounts[0]).toMatchObject({ id: c.uno, collected: 1471.3 }) // 393.52 + 77.77 + 1,000.01
    const hoy = await cuadraConElResumen(todas(), { period: 'today' })
    expect(hoy).toMatchObject({ total: 55.55, cash: 0, foreign: [], accounts: [{ id: c.dos, collected: 55.55, venueIds: [linea.id] }] })
  })

  it('sin un solo cobro: ceros de verdad y ninguna cuenta', async () => {
    const accounts = await cuadraConElResumen([await sucursal()], AYER)
    expect(accounts).toEqual({ accounts: [], cash: 0, cashRounding: 0, online: 0, other: 0, total: 0, foreign: [] })
  })
})

it('una sucursal que no cobra en pesos va entera a su moneda, sin redondeo ni cuentas', async () => {
  const dolares = await sucursal(MX, 'USD')
  await cobro(dolares, '2025-06-12T10:00', { amount: 10.1, tip: 1, cuenta: c.uno })
  await cobro(dolares, '2025-06-12T11:00', { amount: 5.05, method: 'CASH', redondeo: 0.05 })
  await cobro(dolares, '2025-06-12T12:00', { amount: 0, method: 'CASH' })
  const { accounts } = await armarPanel([dolares, norte], AYER, T)
  expect(accounts!.foreign).toEqual([{ currency: 'USD', collected: 16.15 }])
  expect(accounts!.accounts.map(a => [a.id, a.venueIds])).toEqual([
    [c.dos, [norte.id]],
    [c.uno, [norte.id]],
  ])
  expect(accounts!.cash).toBe(146.05)
})

describe('la razón social pide `cfdi:view` en su sucursal', () => {
  const conPermisoEn =
    (...venueIds: string[]) =>
    (permiso: string, id: string) =>
      permiso === 'cfdi:view' && venueIds.includes(id)

  it('el dueño las ve; con dos nombres distintos en la misma cuenta, ninguno', async () => {
    const accounts = (await armarPanel(todas(), AYER, T)).accounts!
    expect(nombres(accounts)).toMatchObject({ [c.uno]: null, [c.dos]: 'Dos' })
  })

  it('la que cobró en dos sucursales sólo lo dice si las dos dan el mismo: con una sin ligar, ninguno', async () => {
    const deDos = async () => nombres((await armarPanel(todas(), JUNIO, T)).accounts!)[c.dos] // en junio cobró en norte y en linea
    expect(await deDos()).toBeNull()
    await emisor(linea, c.dos, 'Dos')
    expect(await deDos()).toBe('Dos')
  })

  it('con permiso en una sola sale el de la cuenta que sólo cobró ahí; sin permiso en ninguna, ninguno, y el dinero es el mismo', async () => {
    const delDueno = (await armarPanel(todas(), AYER, T)).accounts!
    const soloNorte = (await armarPanel(todas(), AYER, T, { puede: conPermisoEn(norte.id) })).accounts!
    expect(nombres(soloNorte)).toMatchObject({ [c.uno]: null, [c.dos]: 'Dos' }) // «uno» también cobró en sur: «Uno Norte» sería de una parte
    const sinPermiso = (await armarPanel(todas(), AYER, T, { puede: conPermisoEn() })).accounts!
    expect(new Set(Object.values(nombres(sinPermiso)))).toEqual(new Set([null]))
    const sinNombres = (a: PanelAccounts) => ({ ...a, accounts: a.accounts.map(x => ({ ...x, legalName: null })) })
    expect(sinNombres(soloNorte)).toEqual(sinNombres(delDueno))
    expect(sinPermiso).toEqual(sinNombres(delDueno))
  })
})

describe('lo que no se pudo leer, o no se pidió', () => {
  it('si truena, `accounts` es null y lo demás del panel sale', async () => {
    const completo = await armarPanel(todas(), AYER, T)
    const panel = await sinCuentas(() => armarPanel(todas(), AYER, T))
    expect(panel).toEqual({ ...completo, accounts: null })
    expect(panel.incomplete).toEqual([])
  })

  it('el correo de la mañana no las pide: no se leen ni viajan', async () => {
    const panel = await sinCuentas(() => armarPanel(todas(), AYER, T, { sinCuentas: true }))
    expect(panel).not.toHaveProperty('accounts')
  })
})
