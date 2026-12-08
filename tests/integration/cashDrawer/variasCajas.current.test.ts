/**
 * Varias cajas (hz:de3ca3e4:D1, Task 8) contra Postgres REAL: «Cierre del día», `/current` y el desglose del corte por caja.
 *
 * La zona del negocio se elige para que AHORA sea mediodía en ella (como `variasCajas.red`): lo cobrado «hace 55 min» cae en el mismo
 * día de negocio que la apertura de ahora.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma, StaffRole, type PaymentMethod } from '@prisma/client'

const mockDifusion = { broadcastNewNotification: jest.fn() }
const mockSocket = { conDifusion: false }
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => (mockSocket.conDifusion ? mockDifusion : null)), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { type Caja, VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { cashSaleDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { abrirTurnoDeCaja } from '@/services/shared/turnoDeCaja'
import { closeSession, getCajaActual, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import { cajasDelDia, getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import { listarEfectivoSinCorte } from '@/services/shared/efectivoSinCorte'
import { avisarEfectivoSinCorte, avisarLoQueLlegoDespues } from '@/services/shared/avisosDeCaja'

jest.setTimeout(120_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const VERSION = 900
const minimasOriginales = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeAll(() => {
  VERSION_MINIMA_VARIAS_CAJAS.TPV_ANDROID = 1
  VERSION_MINIMA_VARIAS_CAJAS.POS_ANDROID = 1
})
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, minimasOriginales))

const hace = (min: number) => new Date(Date.now() - min * 60_000)
const d = (v: number) => new Prisma.Decimal(v)

function zonaAlMediodia(): string {
  let desfase = 12 - new Date().getUTCHours()
  if (desfase > 14) desfase -= 24
  if (desfase < -12) desfase += 24
  return desfase === 0 ? 'Etc/GMT' : `Etc/GMT${desfase > 0 ? '-' : '+'}${Math.abs(desfase)}`
}

async function negocio(timezone = zonaAlMediodia()) {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Actual ${s}`, email: `actual-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (
    await prisma.venue.create({ data: { organizationId, name: `Actual ${s}`, slug: `actual-${s}`, seatCapExempt: true, timezone } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `actual-${s}@staff.test`, firstName: 'Caja', lastName: 'Actual', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barraId = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id
  const barra: Caja = { tipo: 'EXTRA', id: barraId }

  /** Un cobro COMPLETED: `hora` = hora segura del aparato (null = desconocida), `llega` = createdAt. */
  const cobro = async (
    monto: number,
    llega: Date,
    caja: string | null,
    extra: { hora?: Date | null; sinCaja?: boolean; method?: PaymentMethod; tenderCountsAsCash?: boolean; fundsFlow?: null } = {},
  ) => {
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `A-${randomUUID().slice(0, 8)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'COMPLETED',
        paymentStatus: 'PAID',
        subtotal: d(monto),
        taxAmount: d(0),
        tipAmount: d(0),
        total: d(monto),
        paidAmount: d(monto),
        remainingBalance: d(0),
        createdById: staffId,
      },
    })
    const { hora = null, sinCaja = false, method = 'CASH', ...resto } = extra
    return prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        cashRegisterId: caja,
        sinCaja,
        amount: d(monto),
        tipAmount: d(0),
        method,
        fundsFlow: 'fundsFlow' in resto ? null : method === 'CASH' ? 'CASH_DRAWER' : null,
        ...('tenderCountsAsCash' in resto ? { tenderCountsAsCash: resto.tenderCountsAsCash } : {}),
        status: 'COMPLETED',
        type: 'REGULAR',
        source: 'TPV',
        processedById: staffId,
        feePercentage: 0,
        feeAmount: d(0),
        netAmount: d(monto),
        horaDelCobro: hora,
        createdAt: llega,
      },
    })
  }

  /** Una sesión con su hora; cerrada si trae `cierre` (contado y diferencia firmados). */
  const sesion = (
    cashRegisterId: string | null,
    openedAt: Date,
    fondo: number,
    cierre?: { closedAt: Date; contado: number; diferencia: number },
  ) =>
    prisma.cashDrawerSession.create({
      data: {
        venueId,
        cashRegisterId,
        openedByStaffId: staffId,
        openedByName: 'Caja',
        openedAt,
        startingAmount: d(fondo),
        status: cierre ? 'CLOSED' : 'OPEN',
        ...(cierre ? { closedAt: cierre.closedAt, actualAmount: d(cierre.contado), overShort: d(cierre.diferencia) } : {}),
      },
    })

  /** El CASH_SALE que el servidor anota por un cobro (su llave `srv-cash-sale:`). */
  const anotar = (sessionId: string, pago: { id: string; amount: Prisma.Decimal; createdAt: Date }) =>
    prisma.cashDrawerEvent.create({
      data: {
        sessionId,
        venueId,
        type: 'CASH_SALE',
        amount: pago.amount,
        staffId,
        staffName: 'Caja',
        localId: cashSaleDrawerLocalId(pago.id),
        createdAt: pago.createdAt,
      },
    })

  const aparato = async (tipo: 'TPV_ANDROID' | 'POS_ANDROID', caja: 'BARRA' | 'PRINCIPAL' | 'NINGUNA') => {
    const serialNumber = `SER-${randomUUID().slice(0, 12)}`
    const deviceUid = `UID-${randomUUID().slice(0, 12)}`
    await prisma.terminal.create({
      data: {
        venueId,
        serialNumber,
        deviceUid,
        name: `${tipo} ${caja}`,
        type: tipo,
        cashRegisterId: caja === 'BARRA' ? barraId : null,
        sinCaja: caja === 'NINGUNA',
      },
    })
    return { serialNumber, deviceUid }
  }

  return { venueId, staffId, barraId, barra, timezone, cobro, sesion, anotar, aparato }
}

/** Corre `fn` como una petición de la TPV (`serial`) o del POS (`pos`), o sin aparato. */
const desde = <T>(quien: { serial?: string; pos?: string; versionCode?: number } | null, fn: () => Promise<T>) =>
  runWithContext(
    {
      correlationId: randomUUID(),
      source: 'http',
      entrypoint: 'GET /api/v1/prueba',
      ...(quien?.serial ? { terminalSerial: quien.serial } : {}),
      ...(quien?.pos ? { aparatoDelPos: quien.pos } : {}),
      ...(quien ? { cliente: { versionCode: quien.versionCode ?? VERSION } } : {}),
    },
    fn,
  )

/** El desglose de HOY (antes de varias cajas), tal cual: todos los pagos COMPLETED del rango por llegada. */
async function comoHoy(venueId: string, from: Date, to: Date) {
  const grupos = await prisma.payment.groupBy({
    by: ['method'],
    where: { venueId, status: 'COMPLETED', createdAt: { gte: from, lte: to } },
    _sum: { amount: true, tipAmount: true },
  })
  return grupos
    .map(g => {
      const total = Number(g._sum.amount ?? 0) + Number(g._sum.tipAmount ?? 0)
      return { method: g.method || 'OTHER', total: Number(total.toFixed(2)), tips: Number(Number(g._sum.tipAmount ?? 0).toFixed(2)) }
    })
    .sort((a, b) => b.total - a.total)
}

const efectivo = (r: { tenderBreakdown: Array<{ method: string; total: number }> }) =>
  r.tenderBreakdown.find(t => t.method === 'CASH')?.total ?? 0

describe('varias cajas · /current por caja', () => {
  it('desde Barra cerrada con $326 sin anotar hoy → efectivoAntesDeAbrir 32600 desde la hora del cobro; ultimaCerradaId = su último cierre', async () => {
    const n = await negocio()
    const cerrada = await n.sesion(n.barraId, hace(300), 100, { closedAt: hace(120), contado: 100, diferencia: 0 })
    const h = hace(55)
    await n.cobro(326, h, n.barraId, { hora: h })
    const { serialNumber } = await n.aparato('TPV_ANDROID', 'BARRA')

    const r = await desde({ serial: serialNumber }, () => getCajaActual(n.venueId, true))

    expect(r.sesion).toBeNull()
    expect(r.caja).toEqual({ id: n.barraId, nombre: 'Barra', ninguna: false })
    expect(r.efectivoAntesDeAbrir).toEqual({ cents: 32600, desde: h.toISOString() })
    expect(r.ultimaCerradaId).toBe(cerrada.id)
  })

  it('?caja=PRINCIPAL desde un aparato en Barra → la sesión de la principal', async () => {
    const n = await negocio()
    const principal = await n.sesion(null, hace(60), 500)
    await n.sesion(n.barraId, hace(30), 200)
    const { serialNumber } = await n.aparato('TPV_ANDROID', 'BARRA')

    const r = await desde({ serial: serialNumber }, () => getCajaActual(n.venueId, true, 'PRINCIPAL'))

    expect(r.sesion?.id).toBe(principal.id)
    expect(r.caja).toEqual({ id: null, nombre: 'Caja principal', ninguna: false })
  })

  it('?caja=<id> de otra sucursal → 404', async () => {
    const n = await negocio()
    const otra = await negocio()
    await expect(desde(null, () => getCajaActual(n.venueId, true, otra.barraId))).rejects.toMatchObject({ statusCode: 404 })
  })

  // Revisión de ANDROID (Task 13): un ?caja= que no es de este negocio nunca contesta la sesión de OTRA caja (su cola reintentaría
  // para siempre). La principal es `cashRegisterId = null`, no una fila de CashRegister.
  it('🔴 ?caja=<id> que no existe (cuid válido o texto cualquiera) → 404 CAJA_NO_EXISTE, aunque la principal esté abierta', async () => {
    const n = await negocio()
    await n.sesion(null, hace(60), 500)
    for (const pedida of ['cnoexiste000000000000000a1', 'NINGUNA', 'barra']) {
      await expect(desde(null, () => getCajaActual(n.venueId, true, pedida))).rejects.toMatchObject({
        statusCode: 404,
        code: 'CAJA_NO_EXISTE',
      })
    }
  })

  it('🔴 ?caja=<id> de otra sucursal con su sesión abierta → 404 CAJA_NO_EXISTE (ni su sesión ni la principal)', async () => {
    const n = await negocio()
    const otra = await negocio()
    await n.sesion(null, hace(60), 500)
    await otra.sesion(otra.barraId, hace(30), 200)
    await expect(desde(null, () => getCajaActual(n.venueId, true, otra.barraId))).rejects.toMatchObject({
      statusCode: 404,
      code: 'CAJA_NO_EXISTE',
    })
  })

  it('🔴 ?caja=<id> archivada → «ninguna sesión» con la principal abierta; si tiene su sesión abierta, la suya', async () => {
    const n = await negocio()
    await n.sesion(null, hace(60), 500)
    await prisma.cashRegister.update({ where: { id: n.barraId }, data: { archivedAt: new Date() } })

    const sin = await desde(null, () => getCajaActual(n.venueId, true, n.barraId))
    expect(sin.sesion).toBeNull()
    expect(sin.caja).toEqual({ id: n.barraId, nombre: 'Barra', ninguna: false })

    const suya = await n.sesion(n.barraId, hace(30), 200)
    const con = await desde(null, () => getCajaActual(n.venueId, true, n.barraId))
    expect(con.sesion?.id).toBe(suya.id)
    expect(con.sesion?.cashRegisterId).toBe(n.barraId)
  })

  it('sin parámetro y sin aparato: la principal, como hoy (la sesión abierta en `sesion`)', async () => {
    const n = await negocio()
    const principal = await n.sesion(null, hace(60), 500)
    const r = await desde(null, () => getCajaActual(n.venueId, true))
    expect(r.sesion?.id).toBe(principal.id)
    expect(r.caja.ninguna).toBe(false)
  })
})

describe('varias cajas · tender-breakdown por caja', () => {
  it('🔴 sin parámetros desde la TPV → la misma respuesta de hoy (todas las cajas)', async () => {
    const n = await negocio()
    await n.cobro(100, hace(50), null)
    await n.cobro(50, hace(40), n.barraId)
    await n.cobro(90, hace(30), null, { sinCaja: true })
    await n.cobro(70, hace(20), null, { method: 'CREDIT_CARD' })
    const { serialNumber } = await n.aparato('TPV_ANDROID', 'BARRA')
    const from = hace(120)
    const to = new Date()

    const r = await desde({ serial: serialNumber }, () => getTenderBreakdown(n.venueId, from, to))

    expect(r.tenderBreakdown).toEqual(await comoHoy(n.venueId, from, to))
    expect(efectivo(r)).toBe(240)
  })

  it('🔴 sin parámetros desde un POS viejo con un aparato nuevo en «Ninguna» que cobró $90 → el desglose no trae esos $90', async () => {
    const n = await negocio()
    await n.cobro(100, hace(50), null)
    await n.cobro(90, hace(30), null, { sinCaja: true })
    const viejo = await n.aparato('POS_ANDROID', 'PRINCIPAL')

    const r = await desde({ pos: viejo.deviceUid, versionCode: 0 }, () => getTenderBreakdown(n.venueId, hace(120), new Date()))

    expect(efectivo(r)).toBe(100)
  })

  it('con una sola caja y nadie en «Ninguna» → idéntico a hoy (POS y sin aparato)', async () => {
    const n = await negocio()
    await n.cobro(100, hace(50), null)
    await n.cobro(70, hace(20), null, { method: 'CREDIT_CARD' })
    const pos = await n.aparato('POS_ANDROID', 'PRINCIPAL')
    const from = hace(120)
    const to = new Date()
    const hoy = await comoHoy(n.venueId, from, to)

    expect((await desde({ pos: pos.deviceUid }, () => getTenderBreakdown(n.venueId, from, to))).tenderBreakdown).toEqual(hoy)
    expect((await desde(null, () => getTenderBreakdown(n.venueId, from, to))).tenderBreakdown).toEqual(hoy)
  })

  it('🔴 ?sesionId=<principal> desde un aparato que ya está en Barra → sólo la principal', async () => {
    const n = await negocio()
    const principal = await n.sesion(null, hace(100), 500, { closedAt: hace(10), contado: 600, diferencia: 0 })
    await n.cobro(100, hace(50), null)
    await n.cobro(50, hace(40), n.barraId)
    const { serialNumber } = await n.aparato('TPV_ANDROID', 'BARRA')

    const r = await desde({ serial: serialNumber }, () => getTenderBreakdown(n.venueId, hace(120), new Date(), principal.id))

    expect(efectivo(r)).toBe(100)
    expect(r.from).toBe(principal.openedAt.toISOString())
  })

  it('🔴 un pago manual de Barra entre el primer cobro adoptado y la apertura de la principal → no sale en el desglose de la principal', async () => {
    const n = await negocio()
    const h = hace(55)
    await n.cobro(326, h, null, { hora: h })
    await n.cobro(40, hace(30), n.barraId)
    await abrirTurnoDeCaja({
      venueId: n.venueId,
      staffId: n.staffId,
      staffName: 'Caja',
      startingCash: 1000,
      source: 'CAJA_MOVIL',
      localId: randomUUID(),
    })
    const principal = await prisma.cashDrawerSession.findFirstOrThrow({
      where: { venueId: n.venueId, status: 'OPEN', cashRegisterId: null },
    })

    const r = await desde(null, () => getTenderBreakdown(n.venueId, hace(120), new Date(), principal.id))

    // `adoptado antes de abrir`: los $326 de antes de abrir salen UNA vez; los $40 de Barra, nunca.
    expect(r.tenderBreakdown).toEqual([{ method: 'CASH', total: 326, tips: 0 }])
  })

  it('🔴 retiro manual: ventas $1,000 en efectivo y un «Retiro de efectivo» de $300 → el efectivo del desglose sigue en $1,000', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500)
    const venta = await n.cobro(1000, hace(50), null)
    await n.anotar(s.id, venta)
    await prisma.cashDrawerEvent.create({
      data: { sessionId: s.id, venueId: n.venueId, type: 'PAY_OUT', amount: d(300), staffId: n.staffId, staffName: 'Caja', note: 'Retiro' },
    })

    const r = await desde(null, () => getTenderBreakdown(n.venueId, hace(120), new Date(), s.id))

    expect(efectivo(r)).toBe(1000)
  })

  it('🔴 vale que cuenta en el cajón: $200 con tenderCountsAsCash sale una vez, en su método, y no se suma al efectivo', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500)
    await n.cobro(100, hace(60), null)
    await n.cobro(200, hace(50), null, { method: 'OTHER', tenderCountsAsCash: true, fundsFlow: null })

    const r = await desde(null, () => getTenderBreakdown(n.venueId, hace(120), new Date(), s.id))

    expect(r.tenderBreakdown).toEqual([
      { method: 'OTHER', total: 200, tips: 0 },
      { method: 'CASH', total: 100, tips: 0 },
    ])
  })

  it('con una sola caja, nadie en «Ninguna» y sin cobros antes de abrir → idéntico a la respuesta por horario de esa ventana', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500, { closedAt: hace(5), contado: 670, diferencia: 0 })
    await n.cobro(100, hace(50), null)
    await n.cobro(70, hace(20), null, { method: 'CREDIT_CARD' })

    const r = await desde(null, () => getTenderBreakdown(n.venueId, hace(500), new Date(), s.id))

    expect(r.tenderBreakdown).toEqual(await comoHoy(n.venueId, s.openedAt, s.closedAt!))
  })

  it('🔴 M-2a: un cobro sin red hecho ANTES de abrir que la sesión no adoptó no entra en su desglose aunque llegue con ella abierta', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500)
    await n.cobro(100, hace(50), null, { hora: hace(50) })
    // Cobrado hace 2 h sin red (antes de abrir), llegó hace 40 min; nadie lo adoptó.
    await n.cobro(80, hace(40), null, { hora: hace(120) })

    const r = await desde(null, () => getTenderBreakdown(n.venueId, hace(120), new Date(), s.id))

    expect(efectivo(r)).toBe(100)
  })

  it('?sesionId= de otra sucursal → 404', async () => {
    const n = await negocio()
    const otra = await negocio()
    const ajena = await otra.sesion(null, hace(100), 500)
    await expect(desde(null, () => getTenderBreakdown(n.venueId, hace(120), new Date(), ajena.id))).rejects.toMatchObject({
      statusCode: 404,
    })
  })
})

describe('varias cajas · «Cierre del día» por caja (SQL real)', () => {
  // Codex vc-codigo-r1 #5: la venta de $326 se anota en la principal JUSTO entre las lecturas: cuenta una vez, nunca dos.
  it('🔴 una venta que se anota mientras se consulta cuenta UNA vez: «Sin caja» y la caja salen de la misma foto', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500)
    const venta = await n.cobro(326, hace(5), null)
    const desde = hace(24 * 60)
    const hasta = hace(-5)

    const r = await cajasDelDia(n.venueId, desde, hasta, false, true, async () => {
      await n.anotar(s.id, venta)
    })

    const total = (r.porCaja[0]?.debeHaberCents ?? 0) + (r.sinCajaCents ?? 0)
    expect(total).toBe(82600)
  })

  it('🔴 «Sin caja» = el efectivo del día que no entró a ninguna caja: el aparato en «Ninguna» ($90); lo anotado no cuenta', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(100), 500)
    await n.anotar(s.id, await n.cobro(100, hace(50), null))
    await n.cobro(90, hace(30), null, { sinCaja: true })
    await n.cobro(70, hace(20), null, { method: 'CREDIT_CARD' })
    // v12.1 B3: la venta tardía de un turno ya cerrado SIN gaveta ligada a ese turno es «sin corte» ($40): no entra a la caja de hoy.
    const tardia = await n.cobro(40, hace(15), null)
    await prisma.payment.update({ where: { id: tardia.id }, data: { posRawData: { ventaDeTurnoCerrado: true } } })
    // I-1: el efectivo que entra de SoftRestaurant lleva su propia caja: tampoco es «Sin caja».
    const soft = await n.cobro(55, hace(12), null)
    await prisma.payment.update({ where: { id: soft.id }, data: { originSystem: 'POS_SOFTRESTAURANT' } })

    const r = await getEndOfDaySummary(n.venueId, undefined, true)

    expect(r.sinCajaCents).toBe(13000)
    expect(r.porCaja).toEqual([
      {
        cajaId: null,
        nombre: 'Caja principal',
        abierta: true,
        debeHaberCents: 60000,
        contadoCents: null,
        diferenciaCents: null,
        enCursoCents: 60000,
      },
    ])
    expect(r.porCajaTotal).toEqual({ debeHaberCents: 73000, contadoCents: 0, diferenciaCents: null })
  })

  // hz:de3ca3e4:D1 (v12.1 B1): una sesión cuenta en UN solo día, el de su apertura. Antes salía en los dos y se sumaba dos veces.
  it('🔴 cruza la medianoche: Barra abre a las 23:00, cobra después de las 0:00 y cierra a la 01:00 → su fila sólo en el día en que abrió; sus cobros no son «Sin caja»', async () => {
    const n = await negocio('Etc/GMT')
    const hoy = new Date()
    hoy.setUTCHours(0, 0, 0, 0)
    const medianoche = new Date(hoy.getTime() - 24 * 60 * 60_000) // la de ayer: todo queda en el pasado
    const referencia = new Date(medianoche.getTime() + 12 * 60 * 60_000)
    const diaDeApertura = new Date(medianoche.getTime() - 12 * 60 * 60_000)
    const s = await n.sesion(n.barraId, new Date(medianoche.getTime() - 60 * 60_000), 100)
    const venta = await n.cobro(250, new Date(medianoche.getTime() + 30 * 60_000), n.barraId)
    await n.anotar(s.id, venta)

    expect((await getEndOfDaySummary(n.venueId, referencia, true)).porCaja).toEqual([])
    const abierta = await getEndOfDaySummary(n.venueId, diaDeApertura, true)
    expect(abierta.porCaja).toEqual([
      {
        cajaId: n.barraId,
        nombre: 'Barra',
        abierta: true,
        debeHaberCents: 35000,
        contadoCents: null,
        diferenciaCents: null,
        enCursoCents: 35000,
      },
    ])
    expect((await getEndOfDaySummary(n.venueId, referencia, true)).sinCajaCents).toBe(0)

    await prisma.cashDrawerSession.update({
      where: { id: s.id },
      data: { status: 'CLOSED', closedAt: new Date(medianoche.getTime() + 60 * 60_000), actualAmount: d(350), overShort: d(0) },
    })
    const cerrada = await getEndOfDaySummary(n.venueId, diaDeApertura, true)
    expect((await getEndOfDaySummary(n.venueId, referencia, true)).porCaja).toEqual([])
    expect(cerrada.porCaja).toEqual([
      {
        cajaId: n.barraId,
        nombre: 'Barra',
        abierta: false,
        debeHaberCents: 35000,
        contadoCents: 35000,
        diferenciaCents: 0,
        enCursoCents: null,
      },
    ])
    expect((await getEndOfDaySummary(n.venueId, referencia, true)).sinCajaCents).toBe(0)
  })

  // hz:de3ca3e4:D1 (plan v12 §4, B6): la lista de «Efectivo sin corte» con la SQL real: anti-join por llave, total exacto, cursor.
  it('🔴 «Efectivo sin corte»: lista lo que no entró a ninguna caja, con su total exacto y cursor; lo anotado (aunque tarde) no sale', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    const a = await n.cobro(10, hace(50), null)
    const b = await n.cobro(20, hace(40), null)
    const c = await n.cobro(30, hace(30), null)
    const anotado = await n.cobro(99, hace(20), null)
    await n.anotar(s.id, anotado)

    const p1 = await listarEfectivoSinCorte(n.venueId, { limite: 2 })
    expect(p1).toMatchObject({ totalCents: 6000, cuenta: 3 })
    expect(p1.renglones.map(r => r.paymentId)).toEqual([c.id, b.id])
    expect(p1.renglones[0]).toMatchObject({ tipo: 'VENTA', montoCents: 3000, cobradoPor: 'Caja Actual', llave: `srv-cash-sale:${c.id}` })
    const p2 = await listarEfectivoSinCorte(n.venueId, { limite: 2, cursor: p1.siguiente! })
    expect(p2.renglones.map(r => r.paymentId)).toEqual([a.id])
    expect(p2.siguiente).toBeNull()
    // Otro día no trae nada.
    expect((await listarEfectivoSinCorte(n.venueId, { fecha: '2001-01-01' })).cuenta).toBe(0)
  })

  // hz:de3ca3e4:D1 (plan v12 §6, B8): «Métodos de pago» = la foto que se tomó al firmar, con la SQL real.
  it('🔴 B8: al firmar se guarda la foto (gaveta sólo con su movimiento normal, otros de la ventana); lo que llega después no la mueve', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100)
    const efectivo = await n.cobro(50, hace(100), null)
    await n.anotar(s.id, efectivo)
    await n.cobro(200, hace(90), null, { method: 'CREDIT_CARD' })

    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 150, sessionId: s.id })
    const firmada = await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id }, select: { desgloseAlFirmar: true } })
    expect((firmada.desgloseAlFirmar as any).metodos).toEqual(
      expect.arrayContaining([
        { method: 'CASH', destino: 'GAVETA', total: 50, tips: 0 },
        { method: 'CREDIT_CARD', destino: 'OTRO', total: 200, tips: 0 },
      ]),
    )

    // Llega un efectivo tarde, debajo del corte, y una tarjeta con fecha de la ventana: el desglose firmado no cambia.
    const tarde = await n.cobro(80, hace(1), null)
    await prisma.cashDrawerEvent.create({
      data: {
        sessionId: s.id,
        venueId: n.venueId,
        type: 'CASH_SALE',
        amount: tarde.amount,
        staffId: n.staffId,
        staffName: 'Caja',
        localId: cashSaleDrawerLocalId(tarde.id),
        posteriorAlCierre: true,
      },
    })
    await n.cobro(999, hace(80), null, { method: 'CREDIT_CARD' })
    const r: any = await getTenderBreakdown(n.venueId, hace(400), new Date(), s.id)
    expect(r.tenderBreakdown).toEqual([
      { method: 'CREDIT_CARD', total: 200, tips: 0 },
      { method: 'CASH', total: 50, tips: 0 },
    ])
  })

  // hz:de3ca3e4:D1 (plan v12 §8, B4): avisos con constancia por persona, con la base real (transacción + candado).
  describe('avisos de caja', () => {
    const drenar = async () => {
      while ((await avisarLoQueLlegoDespues(500)) > 0) {
        /* cada vuelta marca lo que avisó */
      }
    }
    const buzon = (venueId: string, entityId: string) =>
      prisma.notification.findMany({ where: { venueId, entityId }, select: { recipientId: true }, orderBy: { recipientId: 'asc' } })

    it('🔴 «sin corte» avisa una vez a OWNER/ADMIN con constancia; si después llega debajo del corte, sólo le falta al que cerró', async () => {
      const n = await negocio()
      const cajero = (
        await prisma.staff.create({
          data: { email: `cajero-${randomUUID()}@staff.test`, firstName: 'Cobra', lastName: 'Caja', active: true },
        })
      ).id
      await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: cajero, role: StaffRole.CASHIER } })
      const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      await prisma.cashDrawerSession.update({ where: { id: s.id }, data: { closedByStaffId: cajero } })
      const p = await n.cobro(80, hace(30), null)

      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt) // el segundo barrido no repite
      expect(await buzon(n.venueId, p.id)).toEqual([{ recipientId: n.staffId }])
      expect(await prisma.paymentEffect.findMany({ where: { paymentId: p.id }, select: { dedupeKey: true, status: true } })).toEqual([
        { dedupeKey: `CAJA_SIN_CORTE:${p.id}:${n.staffId}`, status: 'DONE' },
      ])

      // Llega su movimiento debajo del corte: la dueña ya lo sabía; el cajero que firmó, no.
      const e = await prisma.cashDrawerEvent.create({
        data: {
          sessionId: s.id,
          venueId: n.venueId,
          type: 'CASH_SALE',
          amount: p.amount,
          staffId: n.staffId,
          staffName: 'Caja',
          localId: cashSaleDrawerLocalId(p.id),
          posteriorAlCierre: true,
        },
      })
      await drenar()
      expect(await buzon(n.venueId, e.id)).toEqual([{ recipientId: cajero }])
      const marcado = await prisma.cashDrawerEvent.findUniqueOrThrow({ where: { id: e.id }, select: { avisadosA: true, avisadoAt: true } })
      expect([...marcado.avisadosA].sort()).toEqual([n.staffId, cajero].sort())
      expect(marcado.avisadoAt).not.toBeNull()
      await drenar()
      expect(await buzon(n.venueId, e.id)).toHaveLength(1)
    })

    it('B6: una sucursal que nunca tuvo caja no recibe el aviso de «sin corte» (la lista sí lo trae)', async () => {
      const n = await negocio()
      const p = await n.cobro(40, hace(30), null)
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toEqual([])
      expect((await listarEfectivoSinCorte(n.venueId)).renglones.map(r => r.paymentId)).toContain(p.id)
    })

    it('🔴 un aparato en «Ninguna» (sin caja a propósito): su cobro sale en la lista de «sin corte», pero no avisa', async () => {
      const n = await negocio()
      await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      const p = await n.cobro(90, hace(30), null, { sinCaja: true })
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toEqual([])
      expect((await listarEfectivoSinCorte(n.venueId)).renglones.map(r => r.paymentId)).toContain(p.id)
    })

    it('🔴 con redondeo, los dos avisos conservan la frase de siempre («incluye redondeo +$0.08»)', async () => {
      const n = await negocio()
      const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      const conRedondeo = async () => {
        const p = await n.cobro(39.92, hace(30), null)
        return prisma.payment.update({ where: { id: p.id }, data: { cashRoundingAmount: d(0.08) } })
      }
      const sinCorte = await conRedondeo()
      await avisarEfectivoSinCorte(sinCorte.createdAt, sinCorte.createdAt)
      const frase = 'por $39.92 ($40.00 en efectivo, incluye redondeo +$0.08)'
      const [a] = await prisma.notification.findMany({ where: { venueId: n.venueId, entityId: sinCorte.id }, select: { message: true } })
      expect(a.message).toContain(frase)

      const tarde = await conRedondeo()
      const e = await prisma.cashDrawerEvent.create({
        data: {
          sessionId: s.id,
          venueId: n.venueId,
          type: 'CASH_SALE',
          amount: d(40),
          staffId: n.staffId,
          staffName: 'Caja',
          localId: cashSaleDrawerLocalId(tarde.id),
          posteriorAlCierre: true,
        },
      })
      await drenar()
      const [b] = await prisma.notification.findMany({ where: { venueId: n.venueId, entityId: e.id }, select: { message: true } })
      expect(b.message).toContain(frase)
    })

    it('🔴 después del commit, el aviso sale en vivo a la campana (socket), como `sendNotification`', async () => {
      mockSocket.conDifusion = true
      mockDifusion.broadcastNewNotification.mockClear()
      try {
        const n = await negocio()
        await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
        const p = await n.cobro(80, hace(30), null)
        await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
        const [fila] = await prisma.notification.findMany({ where: { venueId: n.venueId, entityId: p.id }, select: { id: true } })
        expect(mockDifusion.broadcastNewNotification).toHaveBeenCalledWith(
          expect.objectContaining({ notificationId: fila.id, recipientId: n.staffId, venueId: n.venueId }),
        )
      } finally {
        mockSocket.conDifusion = false
      }
    })
  })
})
