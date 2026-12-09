/**
 * Varias cajas (hz:de3ca3e4:D1, Task 8) contra Postgres REAL: «Cierre del día», `/current` y el desglose del corte por caja.
 *
 * La zona del negocio se elige para que AHORA sea mediodía en ella (como `variasCajas.red`): lo cobrado «hace 55 min» cae en el mismo
 * día de negocio que la apertura de ahora.
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { OrgRole, Prisma, StaffRole, type PaymentMethod } from '@prisma/client'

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
import { enqueuePaymentEffect } from '@/services/tpv/paymentEffects.service'
import { candadosDeLosPagos, llegoDespuesDe } from '@/services/shared/eventosDelCorte'
import { calcularFotoDelDesglose } from '@/services/shared/desgloseAlFirmar'
import { diaDeNegocioDe } from '@/utils/diaDeNegocio'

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

  // v12.3 B3: el pago se guardó DENTRO de la ventana del corte, pero su movimiento llegó después de firmar (posterior): no sale arriba en
  // «Métodos de pago» (sólo una vez, abajo en «Llegó después»).
  it('🔴 corte sin foto: la venta guardada dentro de la ventana con su movimiento posterior no sale en «Métodos de pago»', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 150, diferencia: 0 })
    await n.anotar(s.id, await n.cobro(50, hace(250), null))
    const tarde = await n.cobro(30, hace(240), null)
    await prisma.cashDrawerEvent.create({
      data: {
        sessionId: s.id,
        venueId: n.venueId,
        type: 'CASH_SALE',
        amount: d(30),
        staffId: n.staffId,
        staffName: 'Caja',
        localId: cashSaleDrawerLocalId(tarde.id),
        posteriorAlCierre: true,
      },
    })
    const r: any = await getTenderBreakdown(n.venueId, hace(400), new Date(), s.id)
    expect(r.tenderBreakdown).toEqual([{ method: 'CASH', total: 50, tips: 0 }])
  })

  // Codex v12 r1 #6: un corte viejo SIN foto arma «Métodos de pago» en vivo; un reembolso que llegó después (posterior) no entra.
  it('🔴 corte sin foto: el reembolso que llegó después de firmar no entra a «Métodos de pago»', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 150, diferencia: 0 })
    const venta = await n.cobro(50, hace(250), null)
    await n.anotar(s.id, venta)
    const devuelto = await n.cobro(30, hace(10), null)
    await prisma.payment.update({ where: { id: devuelto.id }, data: { type: 'REFUND', amount: d(-30) } })
    await prisma.cashDrawerEvent.create({
      data: {
        sessionId: s.id,
        venueId: n.venueId,
        type: 'PAY_OUT',
        amount: d(30),
        staffId: n.staffId,
        staffName: 'Caja',
        localId: `srv-refund:${devuelto.id}`,
        posteriorAlCierre: true,
      },
    })
    const r: any = await getTenderBreakdown(n.venueId, hace(400), new Date(), s.id)
    expect(r.tenderBreakdown).toEqual([{ method: 'CASH', total: 50, tips: 0 }])
  })

  // Codex v12 r1 #1 y #2: lo que ya se guardó PARA esta gaveta entra NORMAL al firmar: la devolución con `cajaAlGuardar`, el abono del
  // Cambio (su gaveta la guarda el Cambio) y la parte de Rappi que falta aunque la venta ya esté anotada.
  it('🔴 al firmar entran normales: devolución con cajaAlGuardar, abono del Cambio y la parte de Rappi que faltaba', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100)
    // El barrido de la firma lee desde que nació la fila de la gaveta: que sea de antes de los cobros.
    await prisma.cashDrawerSession.update({ where: { id: s.id }, data: { createdAt: hace(300) } })
    const devolucion = await n.cobro(30, hace(20), null)
    await prisma.payment.update({
      where: { id: devolucion.id },
      data: { type: 'REFUND', amount: d(-30), posRawData: { cajaAlGuardar: s.id } },
    })
    const rappi = await n.cobro(100, hace(19), null)
    await prisma.payment.update({ where: { id: rappi.id }, data: { thirdPartyCashAmount: d(20), posRawData: { cajaDeLaVenta: s.id } } })
    await n.anotar(s.id, rappi)
    const abono = await n.cobro(40, hace(18), null)
    await prisma.exchange.create({
      data: {
        venueId: n.venueId,
        idempotencyKey: randomUUID().slice(0, 32),
        requestHash: 'prueba',
        status: 'COMPLETED',
        originalOrderId: randomUUID(),
        originalPaymentId: randomUUID(),
        newOrderId: abono.orderId!,
        returnedAmount: d(60),
        takenAmount: d(100),
        differenceAmount: d(40),
        settlementKind: 'COLLECT',
        lines: [],
        staffId: n.staffId,
        cashDrawerSessionId: s.id,
      },
    })

    // Debe haber: 100 de fondo − 30 + 100 + 20 + 40 = 230.
    await closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 230, sessionId: s.id })

    const eventos = await prisma.cashDrawerEvent.findMany({
      where: { venueId: n.venueId },
      select: { sessionId: true, type: true, amount: true, posteriorAlCierre: true, localId: true },
    })
    const de = (llave: string) => eventos.filter(e => e.localId === llave).map(e => ({ ...e, amount: Number(e.amount) }))
    expect(de(`srv-refund:${devolucion.id}`)).toEqual([
      expect.objectContaining({ sessionId: s.id, type: 'PAY_OUT', amount: 30, posteriorAlCierre: false }),
    ])
    expect(de(`srv-third-party:${rappi.id}`)).toEqual([
      expect.objectContaining({ sessionId: s.id, type: 'PAY_IN', amount: 20, posteriorAlCierre: false }),
    ])
    expect(de(`srv-cash-sale:${rappi.id}`)).toHaveLength(1)
    expect(de(`srv-cash-sale:${abono.id}`)).toEqual([
      expect.objectContaining({ sessionId: s.id, type: 'CASH_SALE', amount: 40, posteriorAlCierre: false }),
    ])
    expect(Number((await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: s.id } })).overShort)).toBe(0)
  })

  // Codex v12 r1 #2: «Efectivo sin corte» por componente: la parte de Rappi es su propio renglón, con su llave.
  it('🔴 «Efectivo sin corte» con Rappi: venta y parte de Rappi aparte; si sólo falta la de Rappi, sólo ésa', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    const p = await n.cobro(100, hace(30), null)
    await prisma.payment.update({ where: { id: p.id }, data: { thirdPartyCashAmount: d(20) } })

    const antes = await listarEfectivoSinCorte(n.venueId)
    expect(antes).toMatchObject({ totalCents: 12000, cuenta: 2 })
    expect(antes.renglones.map(r => [r.llave, r.montoCents, r.porCuentaDeTercero ?? false]).sort()).toEqual(
      [
        [`srv-cash-sale:${p.id}`, 10000, false],
        [`srv-third-party:${p.id}`, 2000, true],
      ].sort(),
    )

    await n.anotar(s.id, p)
    const despues = await listarEfectivoSinCorte(n.venueId)
    expect(despues).toMatchObject({ totalCents: 2000, cuenta: 1 })
    expect(despues.renglones).toEqual([expect.objectContaining({ llave: `srv-third-party:${p.id}`, porCuentaDeTercero: true })])
    // El aviso dice lo que falta: los $20.
    await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
    const [aviso] = await prisma.notification.findMany({ where: { venueId: n.venueId, entityId: p.id }, select: { message: true } })
    expect(aviso.message).toContain('$20.00')
  })

  // Codex v12 r1 #8: el aparato sale con su nombre, sea la terminal del cobro (TPV) o el aparato del POS que lo mandó.
  it('🔴 aparato: la terminal del cobro (TPV) o el aparato del POS, con su nombre, en «Sin corte» y en «Llegó después»', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    const tpv = await n.aparato('TPV_ANDROID', 'PRINCIPAL')
    const pos = await n.aparato('POS_ANDROID', 'PRINCIPAL')
    const terminal = await prisma.terminal.findFirstOrThrow({ where: { serialNumber: tpv.serialNumber } })
    const deTpv = await n.cobro(10, hace(30), null)
    await prisma.payment.update({ where: { id: deTpv.id }, data: { terminalId: terminal.id } })
    const dePos = await n.cobro(20, hace(29), null)
    await prisma.payment.update({ where: { id: dePos.id }, data: { createdByDeviceUid: pos.deviceUid } })
    // Un aparato que no es una Terminal de la sucursal: null («Aparato no disponible»), nunca su identificador.
    const deNadie = await n.cobro(30, hace(28), null)
    await prisma.payment.update({ where: { id: deNadie.id }, data: { createdByDeviceUid: 'UID-sin-terminal' } })
    // v12.3 B4: la terminal del cobro es de OTRO negocio: su nombre no se enseña (null), nunca el de otro negocio.
    const otro = await negocio()
    const ajena = await otro.aparato('TPV_ANDROID', 'PRINCIPAL')
    const terminalAjena = await prisma.terminal.findFirstOrThrow({ where: { serialNumber: ajena.serialNumber } })
    const deAjena = await n.cobro(40, hace(27), null)
    await prisma.payment.update({ where: { id: deAjena.id }, data: { terminalId: terminalAjena.id } })

    const sinCorte = await listarEfectivoSinCorte(n.venueId)
    const nombre = (id: string) => sinCorte.renglones.find(r => r.paymentId === id)?.aparato
    expect(nombre(deTpv.id)).toBe('TPV_ANDROID PRINCIPAL')
    expect(nombre(dePos.id)).toBe('POS_ANDROID PRINCIPAL')
    expect(nombre(deNadie.id)).toBeNull()
    expect(nombre(deAjena.id)).toBeNull()
    // Aditivo: el folio de la orden del cobro.
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: deTpv.orderId! }, select: { orderNumber: true } })
    expect(sinCorte.renglones.find(r => r.paymentId === deTpv.id)?.folio).toBe(orden.orderNumber)

    const eventos: string[] = []
    for (const pago of [deTpv, dePos, deNadie, deAjena]) {
      const { id } = await prisma.cashDrawerEvent.create({
        data: {
          sessionId: s.id,
          venueId: n.venueId,
          type: 'CASH_SALE',
          amount: pago.amount,
          staffId: n.staffId,
          staffName: 'Caja',
          localId: cashSaleDrawerLocalId(pago.id),
          posteriorAlCierre: true,
        },
      })
      eventos.push(id)
    }
    const tardio = (await llegoDespuesDe(prisma, n.venueId, [{ id: s.id, status: 'CLOSED', overShort: 0 }])).get(s.id)!
    expect(tardio.llegoDespues.map(m => m.aparato)).toEqual(['TPV_ANDROID PRINCIPAL', 'POS_ANDROID PRINCIPAL', null, null])
    // Aditivo (ANDROID): cada renglón lleva el id de su movimiento.
    expect(tardio.llegoDespues.map(m => m.eventoId)).toEqual(eventos)
  })

  // Codex v12 r1 #13a y #11: «Llegó después» de varias sesiones en UNA lectura: total exacto y páginas de 200 con cursor.
  it('🔴 «Llegó después» con 201 movimientos: 200 + cursor, la página 2 trae el último, el total es de los 201', async () => {
    const n = await negocio()
    const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    const otra = await n.sesion(n.barraId, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    await prisma.cashDrawerEvent.createMany({
      data: Array.from({ length: 201 }, (_, i) => ({
        sessionId: s.id,
        venueId: n.venueId,
        type: 'PAY_IN' as const,
        amount: d(1),
        staffId: n.staffId,
        staffName: 'Caja',
        posteriorAlCierre: true,
        createdAt: new Date(Date.now() - 100_000 + i * 10),
      })),
    })
    const sesiones = [
      { id: s.id, status: 'CLOSED', overShort: 0 },
      { id: otra.id, status: 'CLOSED', overShort: 0 },
    ]
    const p1 = await llegoDespuesDe(prisma, n.venueId, sesiones)
    expect(p1.get(s.id)).toMatchObject({ totalLlegoDespues: 201, diferenciaConLoQueLlego: -201 })
    expect(p1.get(s.id)!.llegoDespues).toHaveLength(200)
    expect(p1.get(s.id)!.llegoDespuesSiguiente).toEqual(expect.any(String))
    // Como siempre: toda sesión cerrada trae su bloque, vacío si nada llegó después.
    expect(p1.get(otra.id)).toEqual({ llegoDespues: [], llegoDespuesSiguiente: null, totalLlegoDespues: 0, diferenciaConLoQueLlego: 0 })
    const p2 = await llegoDespuesDe(prisma, n.venueId, sesiones, { sesionId: s.id, cursor: p1.get(s.id)!.llegoDespuesSiguiente! })
    expect(p2.get(s.id)).toMatchObject({ totalLlegoDespues: 201, llegoDespuesSiguiente: null })
    expect(p2.get(s.id)!.llegoDespues).toHaveLength(1)
  })

  // Codex v12 r1 #5 (no se arregla: muy raro): un QR que se confirma después de la firma no entra a la foto de la SIGUIENTE gaveta.
  it('#5: un QR de la ventana de la gaveta anterior, confirmado tarde, no entra al corte siguiente', async () => {
    const n = await negocio()
    await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
    await n.cobro(70, hace(250), null, { method: 'CRYPTOCURRENCY' })
    const siguiente = await n.sesion(null, hace(100), 100)
    const foto = await calcularFotoDelDesglose(prisma, n.venueId, siguiente.id, new Date())
    expect(foto!.metodos.filter(m => m.method === 'CRYPTOCURRENCY')).toEqual([])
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
      const [a] = await prisma.notification.findMany({
        where: { venueId: n.venueId, entityId: sinCorte.id },
        select: { message: true, actionUrl: true, metadata: true },
      })
      expect(a.message).toContain(frase)
      // La campana abre Turnos en el día de negocio del cobro (no la orden); la orden queda en los datos del aviso.
      const { slug } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { slug: true } })
      expect(a.actionUrl).toBe(`/venues/${slug}/shifts?fecha=${diaDeNegocioDe(sinCorte.clientCreatedAt ?? sinCorte.createdAt, n.timezone)}`)
      expect(a.metadata).toEqual({ orderId: sinCorte.orderId })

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
          orderId: tarde.orderId,
          posteriorAlCierre: true,
        },
      })
      await drenar()
      const [b] = await prisma.notification.findMany({
        where: { venueId: n.venueId, entityId: e.id },
        select: { message: true, actionUrl: true, metadata: true },
      })
      expect(b.message).toContain(frase)
      expect(b.actionUrl).toBe(`/venues/${slug}/shifts?sesion=${s.id}`)
      expect(b.metadata).toEqual({ orderId: tarde.orderId })
    })

    // Codex v12 r1 #9: quien anota el movimiento de un pago toma el MISMO candado que el aviso. Si el movimiento entra mientras el barrido
    // espera, el barrido relee bajo el candado y ya no avisa «no entró a ninguna caja».
    it('🔴 #9: el barrido espera al que anota el movimiento y, al releer, ya no avisa', async () => {
      const n = await negocio()
      const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      const p = await n.cobro(80, hace(30), null)
      let tomado = false
      let soltar!: () => void
      const espera = new Promise<void>(r => (soltar = r))
      const escritor = prisma.$transaction(
        async tx => {
          await candadosDeLosPagos(tx, [cashSaleDrawerLocalId(p.id)])
          tomado = true
          await espera
          await tx.cashDrawerEvent.create({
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
        },
        { timeout: 30_000 },
      )
      while (!tomado) await new Promise(r => setTimeout(r, 20))
      const barrido = avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      await new Promise(r => setTimeout(r, 500))
      soltar()
      await escritor
      expect(await barrido).toBe(0)
      expect(await buzon(n.venueId, p.id)).toEqual([])
    })

    // Codex v12 r1 #10: un pago sale del barrido sólo cuando TODOS los destinatarios de hoy tienen su constancia; «ninguno» no cuenta.
    it('🔴 #10: una constancia de «ninguno» o de otra persona no da por avisado el pago; quien falta sí lo recibe', async () => {
      const n = await negocio()
      await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      const p = await n.cobro(80, hace(30), null)
      await prisma.paymentEffect.create({
        data: {
          venueId: n.venueId,
          paymentId: p.id,
          kind: 'CAJA_SIN_CORTE',
          dedupeKey: `CAJA_SIN_CORTE:${p.id}:ninguno`,
          payload: {},
          status: 'DONE',
          completedAt: new Date(),
        },
      })
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toEqual([{ recipientId: n.staffId }])

      // Llega otra ADMIN: el siguiente barrido le avisa sólo a ella.
      const admin = (
        await prisma.staff.create({ data: { email: `admin-${randomUUID()}@staff.test`, firstName: 'Ad', lastName: 'Min', active: true } })
      ).id
      await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: admin, role: StaffRole.ADMIN } })
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect((await buzon(n.venueId, p.id)).map(b => b.recipientId).sort()).toEqual([n.staffId, admin].sort())
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toHaveLength(2)
    })

    // Codex v12 r1 #13b: lotes del más viejo al más nuevo hasta acabar; con el tiempo gastado, lo que queda lo sigue el próximo barrido.
    it('🔴 #13b: más pagos que el lote ⇒ el mismo barrido los avisa todos; con el presupuesto gastado, deja el resto', async () => {
      const n = await negocio()
      await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      // Una ventana propia (hace ~2 semanas, al azar): el barrido es de toda la base y no debe ver los pagos de otras pruebas.
      const base = 20_000 + Math.floor(Math.random() * 5_000)
      const pagos = []
      for (let i = 0; i < 5; i++) pagos.push(await n.cobro(10 + i, hace(base - i), null))
      const desde = pagos[0].createdAt
      const hasta = pagos[4].createdAt
      // v12.3 B8: el tiempo se revisa antes de CADA aviso: sin presupuesto no avisa ninguno (antes se gastaba un lote entero).
      expect(await avisarEfectivoSinCorte(desde, hasta, 2, 0)).toBe(0)
      expect(await avisarEfectivoSinCorte(desde, hasta, 2)).toBe(5)
      for (const p of pagos) expect(await buzon(n.venueId, p.id)).toHaveLength(1)
    })

    const persona = async (venueId: string, role: StaffRole) => {
      const id = (
        await prisma.staff.create({ data: { email: `p-${randomUUID()}@staff.test`, firstName: 'Per', lastName: 'Sona', active: true } })
      ).id
      await prisma.staffVenue.create({ data: { venueId, staffId: id, role } })
      return id
    }
    /** El puesto en este negocio guardado como lista exacta (lo que el dueño marcó en «Roles y permisos»). */
    const puestoCon = (n: { venueId: string; staffId: string }, role: StaffRole, exactPermissions: string[]) =>
      prisma.venueRolePermission.create({
        data: {
          venueId: n.venueId,
          role,
          permissions: [],
          deniedPermissions: [],
          exactPermissions,
          exactSince: new Date(),
          modifiedBy: n.staffId,
        },
      })

    // v12.3 B7: el aviso sólo le llega a quien puede abrir su liga: «Llegó después» pide `shifts:read`; «Sin corte», además, `payments:read`.
    it('🔴 B7: quien firmó sin `shifts:read` no recibe «llegó después»; una ADMIN sin `payments:read` no recibe «sin corte»', async () => {
      const n = await negocio()
      const cajero = await persona(n.venueId, StaffRole.CASHIER)
      await puestoCon(n, StaffRole.CASHIER, ['orders:read'])
      const admin = await persona(n.venueId, StaffRole.ADMIN)
      await puestoCon(n, StaffRole.ADMIN, ['shifts:read'])
      const s = await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      await prisma.cashDrawerSession.update({ where: { id: s.id }, data: { closedByStaffId: cajero } })

      const p = await n.cobro(80, hace(30), null)
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toEqual([{ recipientId: n.staffId }])
      // Su constancia (sin aviso) saca el pago del barrido: el siguiente no lo vuelve a intentar.
      expect(await avisarEfectivoSinCorte(p.createdAt, p.createdAt)).toBe(0)

      const tarde = await n.cobro(30, hace(29), null)
      const e = await prisma.cashDrawerEvent.create({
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
      await drenar()
      expect((await buzon(n.venueId, e.id)).map(b => b.recipientId).sort()).toEqual([n.staffId, admin].sort())
    })

    // Codex v12 r3 B7: el permiso se resuelve EXACTAMENTE como la ruta: la dueña de la organización es OWNER aunque su ficha local
    // diga ADMIN y al puesto ADMIN le hayan quitado `payments:read` (puede abrir la liga, así que recibe el aviso).
    it('🔴 B7: la dueña de la organización con ficha local ADMIN sin `payments:read` SÍ recibe «sin corte»', async () => {
      const n = await negocio()
      const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { organizationId: true } })
      const duena = await persona(n.venueId, StaffRole.ADMIN)
      await prisma.staffOrganization.create({ data: { staffId: duena, organizationId, role: OrgRole.OWNER, isActive: true } })
      const otraAdmin = await persona(n.venueId, StaffRole.ADMIN)
      await puestoCon(n, StaffRole.ADMIN, ['shifts:read'])
      await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })

      const p = await n.cobro(80, hace(30), null)
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      const recibieron = (await buzon(n.venueId, p.id)).map(b => b.recipientId)
      expect(recibieron.sort()).toEqual([n.staffId, duena].sort())
      expect(recibieron).not.toContain(otraAdmin)
    })

    // Codex v12 r1 #10 (v12.3 #11): más de una tanda (200) de destinatarios: todos reciben el aviso, ninguno dos veces.
    it('🔴 más de 200 destinatarios: los 206 reciben «sin corte» una vez y el pago sale del barrido', async () => {
      const n = await negocio()
      await n.sesion(null, hace(300), 100, { closedAt: hace(200), contado: 100, diferencia: 0 })
      const ids = Array.from({ length: 205 }, () => randomUUID().replace(/-/g, '').slice(0, 24))
      await prisma.staff.createMany({
        data: ids.map(id => ({ id: `c${id}`, email: `m-${id}@staff.test`, firstName: 'Mu', lastName: 'Chos', active: true })),
      })
      await prisma.staffVenue.createMany({ data: ids.map(id => ({ venueId: n.venueId, staffId: `c${id}`, role: StaffRole.ADMIN })) })
      const p = await n.cobro(80, hace(30), null)
      expect(await avisarEfectivoSinCorte(p.createdAt, p.createdAt)).toBe(1)
      expect(await prisma.notification.count({ where: { venueId: n.venueId, entityId: p.id } })).toBe(206)
      expect(await avisarEfectivoSinCorte(p.createdAt, p.createdAt)).toBe(0)
      expect(await prisma.notification.count({ where: { venueId: n.venueId, entityId: p.id } })).toBe(206)
    })

    // v12.3 B5/B6: un solo emisor por pago. El efectivo con el aviso viejo (nació cuando la sucursal no tenía caja) no vuelve a avisar
    // por el barrido nuevo aunque después se abra la primera caja.
    it('🔴 B6: efectivo con el aviso viejo + una primera caja abierta después ⇒ el barrido nuevo no avisa', async () => {
      const n = await negocio()
      const p = await n.cobro(40, hace(30), null)
      await prisma.$transaction(tx =>
        enqueuePaymentEffect(tx, {
          venueId: n.venueId,
          paymentId: p.id,
          orderId: p.orderId,
          kind: 'AVISO_TURNO_CERRADO',
          dedupeKey: 'aviso-turno-cerrado:' + p.id,
          payload: { externalId: p.id, montoCents: 4000, orderId: p.orderId },
        }),
      )
      expect(await prisma.paymentEffect.count({ where: { paymentId: p.id, kind: 'AVISO_TURNO_CERRADO' } })).toBe(1)
      await n.sesion(null, hace(10), 100)
      await avisarEfectivoSinCorte(p.createdAt, p.createdAt)
      expect(await buzon(n.venueId, p.id)).toEqual([])
    })

    // v12.3 B5: una tarjeta apartada con el turno cerrado en una sucursal CON caja: el aviso nuevo no la cubre, así que nace el viejo.
    it('🔴 B5: tarjeta apartada en una sucursal con caja ⇒ nace `AVISO_TURNO_CERRADO`; efectivo ⇒ no', async () => {
      const n = await negocio()
      await n.sesion(null, hace(300), 100)
      const tarjeta = await n.cobro(50, hace(30), null, { method: 'CREDIT_CARD', fundsFlow: null })
      const efectivo = await n.cobro(50, hace(29), null)
      for (const p of [tarjeta, efectivo])
        await prisma.$transaction(tx =>
          enqueuePaymentEffect(tx, {
            venueId: n.venueId,
            paymentId: p.id,
            orderId: p.orderId,
            kind: 'AVISO_TURNO_CERRADO',
            dedupeKey: 'aviso-turno-cerrado:' + p.id,
            payload: { externalId: p.id, montoCents: 5000, orderId: p.orderId },
          }),
        )
      const nacidos = await prisma.paymentEffect.findMany({
        where: { venueId: n.venueId, kind: 'AVISO_TURNO_CERRADO' },
        select: { paymentId: true },
      })
      expect(nacidos).toEqual([{ paymentId: tarjeta.id }])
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
