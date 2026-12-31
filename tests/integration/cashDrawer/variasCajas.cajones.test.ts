/**
 * Varias cajas (hz:de3ca3e4:D1, Task 5) contra Postgres REAL: cada cajón se busca por SU caja. El efectivo de Barra entra a la gaveta
 * de Barra, el de «Ninguna» no entra a ninguna, un reembolso sale de la caja que toca (D-M15) y cerrar una caja no toca la otra.
 *
 * Corre dentro de un contexto de petición (`runWithContext`), como lo abre `requestLogger`. El aparato se reconoce por su serial; para
 * que su caja cuente, la prueba sube `VERSION_MINIMA_VARIAS_CAJAS` de su tipo (sin mínima, todo va a la principal).
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import { Prisma, StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { postCashSaleToDrawer } from '@/services/shared/cashDrawerPosting'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { calculateExpectedAmount, closeSession } from '@/services/mobile/cash-drawer.mobile.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { listarEfectivoSinCorte } from '@/services/shared/efectivoSinCorte'
import mobileRouter from '@/routes/mobile.routes'

jest.setTimeout(90_000)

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

/** Un negocio con la principal y «Barra», cada una con su turno y su gaveta ($500 de fondo) abiertos y ligados. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Cajones ${s}`, email: `cajones-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Cajones ${s}`, slug: `cajones-${s}`, seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false } })
  const staffId = (
    await prisma.staff.create({ data: { email: `cajones-${s}@staff.test`, firstName: 'Caja', lastName: 'Cajones', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const barra = (await prisma.cashRegister.create({ data: { venueId, name: 'Barra' } })).id

  // 🔴 La principal abre DESPUÉS que Barra: un lector que todavía buscara «la abierta del negocio» (la más reciente) daría la principal
  // donde toca Barra.
  const abrir = async (cashRegisterId: string | null, minutos: number) => {
    const turno = (await prisma.shift.create({ data: { venueId, staffId, startTime: hace(minutos), status: 'OPEN', cashRegisterId } })).id
    const gaveta = (
      await prisma.cashDrawerSession.create({
        data: {
          venueId,
          cashRegisterId,
          shiftId: turno,
          openedByStaffId: staffId,
          openedByName: 'Caja',
          openedAt: hace(minutos),
          status: 'OPEN',
          startingAmount: d(500),
        },
      })
    ).id
    return { turno, gaveta }
  }
  const deBarra = await abrir(barra, 60)
  const principal = await abrir(null, 30)

  const aparato = async (tipo: 'TPV_ANDROID' | 'POS_ANDROID', caja: 'BARRA' | 'PRINCIPAL' | 'NINGUNA') => {
    const serialNumber = `SER-${randomUUID().slice(0, 12)}`
    await prisma.terminal.create({
      data: {
        venueId,
        serialNumber,
        name: `${tipo} ${caja}`,
        type: tipo,
        cashRegisterId: caja === 'BARRA' ? barra : null,
        sinCaja: caja === 'NINGUNA',
      },
    })
    return serialNumber
  }
  return { venueId, staffId, barra, principal, deBarra, aparato }
}

/** Corre `fn` como una petición del aparato `serial` (con `versionCode` su app entiende o no las varias cajas). */
const desde = <T>(serial: string | null, fn: () => Promise<T>, versionCode = VERSION) =>
  runWithContext(
    {
      correlationId: randomUUID(),
      source: 'http',
      entrypoint: 'POST /api/v1/prueba',
      ...(serial ? { terminalSerial: serial, cliente: { versionCode } } : {}),
    },
    fn,
  )

const cuenta = (venueId: string, staffId: string, total: number) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: `C-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: d(total),
      taxAmount: d(0),
      total: d(total),
      remainingBalance: d(total),
      createdById: staffId,
    },
  })

/** Un cobro en efectivo ya hecho (con su venta saldada), guardado en la caja `cashRegisterId`. */
async function cobroEnEfectivo(venueId: string, staffId: string, monto: number, cashRegisterId: string | null) {
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `R-${randomUUID().slice(0, 8)}`,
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
  return prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      cashRegisterId,
      amount: d(monto),
      tipAmount: d(0),
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      status: 'COMPLETED',
      type: 'REGULAR',
      source: 'TPV',
      processedById: staffId,
      feePercentage: 0,
      feeAmount: d(0),
      netAmount: d(monto),
    },
  })
}

const eventos = (sessionId: string) => prisma.cashDrawerEvent.findMany({ where: { sessionId }, orderBy: { createdAt: 'asc' }, take: 50 })
const esperado = async (sessionId: string) =>
  calculateExpectedAmount(await prisma.cashDrawerSession.findUniqueOrThrow({ where: { id: sessionId }, include: { events: true } }))
const gaveta = (id: string) => prisma.cashDrawerSession.findUniqueOrThrow({ where: { id } })

describe('varias cajas · el efectivo entra al cajón de SU caja', () => {
  it('el cobro en efectivo de un aparato de Barra deja su CASH_SALE en la gaveta de Barra', async () => {
    const n = await negocio()
    const deBarra = await n.aparato('POS_ANDROID', 'BARRA')
    const orden = await cuenta(n.venueId, n.staffId, 80)

    await desde(deBarra, () =>
      payCashOrder(n.venueId, orden.id, { amount: 8000, tip: 0, staffId: n.staffId, idempotencyKey: `vc5-${orden.id}` }),
    )

    expect((await eventos(n.deBarra.gaveta)).filter(e => e.type === 'CASH_SALE').map(e => Number(e.amount))).toEqual([80])
    expect((await eventos(n.principal.gaveta)).filter(e => e.type === 'CASH_SALE')).toEqual([])
  })

  it('«Ninguna» no entra a ningún cajón: NOT_DRAWER_CASH y ningún evento', async () => {
    const n = await negocio()
    const pago = await cobroEnEfectivo(n.venueId, n.staffId, 90, null)

    const r = await postCashSaleToDrawer({
      venueId: n.venueId,
      paymentId: pago.id,
      caja: { tipo: 'NINGUNA' },
      status: 'COMPLETED',
      type: 'REGULAR',
      amount: 90,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      staffId: n.staffId,
    })

    expect(r).toBe('NOT_DRAWER_CASH')
    expect(await prisma.cashDrawerEvent.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('regresión: sin aparato (una sola caja), la venta sigue entrando a la principal', async () => {
    const n = await negocio()
    const pago = await cobroEnEfectivo(n.venueId, n.staffId, 40, null)

    const r = await postCashSaleToDrawer({
      venueId: n.venueId,
      paymentId: pago.id,
      caja: { tipo: 'PRINCIPAL' },
      status: 'COMPLETED',
      type: 'REGULAR',
      amount: 40,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      staffId: n.staffId,
    })

    expect(r).toBe('POSTED')
    expect((await eventos(n.principal.gaveta)).map(e => e.type)).toEqual(['CASH_SALE'])
  })
})

describe('varias cajas · el reembolso en efectivo sale de la caja que toca (D-M15)', () => {
  it('desde un aparato de Barra: el PAY_OUT va a Barra aunque el cobro se hizo en la principal', async () => {
    const n = await negocio()
    const deBarra = await n.aparato('POS_ANDROID', 'BARRA')
    const pago = await cobroEnEfectivo(n.venueId, n.staffId, 100, null)

    await desde(deBarra, () => issueRefund({ venueId: n.venueId, paymentId: pago.id, amount: 3000, reason: 'OTHER', staffId: n.staffId }))

    expect((await eventos(n.deBarra.gaveta)).filter(e => e.type === 'PAY_OUT').map(e => Number(e.amount))).toEqual([30])
    expect((await eventos(n.principal.gaveta)).filter(e => e.type === 'PAY_OUT')).toEqual([])
  })

  it('desde el panel o el MCP (sin aparato; `issue_refund` pasa por `issueRefund`): un pago de Barra sale de Barra', async () => {
    const n = await negocio()
    const pago = await cobroEnEfectivo(n.venueId, n.staffId, 100, n.barra)

    await desde(null, () => issueRefund({ venueId: n.venueId, paymentId: pago.id, amount: 2500, reason: 'OTHER', staffId: n.staffId }))

    expect((await eventos(n.deBarra.gaveta)).filter(e => e.type === 'PAY_OUT').map(e => Number(e.amount))).toEqual([25])
    expect((await eventos(n.principal.gaveta)).filter(e => e.type === 'PAY_OUT')).toEqual([])
  })
})

describe('varias cajas · cerrar una caja no toca la otra', () => {
  it('cerrar la principal deja Barra abierta y con su esperado intacto', async () => {
    const n = await negocio()
    const dePrincipal = await n.aparato('POS_ANDROID', 'PRINCIPAL')
    const pagoBarra = await cobroEnEfectivo(n.venueId, n.staffId, 70, n.barra)
    await postCashSaleToDrawer({
      venueId: n.venueId,
      paymentId: pagoBarra.id,
      caja: { tipo: 'EXTRA', id: n.barra },
      status: 'COMPLETED',
      type: 'REGULAR',
      amount: 70,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      staffId: n.staffId,
    })
    const antes = await esperado(n.deBarra.gaveta)

    await desde(dePrincipal, () => closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 500 }))

    expect((await gaveta(n.principal.gaveta)).status).toBe('CLOSED')
    expect((await gaveta(n.deBarra.gaveta)).status).toBe('OPEN')
    expect(antes).toBe(570)
    expect(await esperado(n.deBarra.gaveta)).toBe(570)
  })

  it('🔴 cierra la sesión contada aunque el aparato cambió de caja (vc-r1 #6)', async () => {
    const n = await negocio()
    // El aparato contó la principal y, antes de que el cierre llegara, el dueño lo pasó a Barra.
    const yaEnBarra = await n.aparato('POS_ANDROID', 'BARRA')

    await desde(yaEnBarra, () =>
      closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 500, sessionId: n.principal.gaveta }),
    )

    expect((await gaveta(n.principal.gaveta)).status).toBe('CLOSED')
    expect((await gaveta(n.deBarra.gaveta)).status).toBe('OPEN')
    expect(await esperado(n.deBarra.gaveta)).toBe(500)
  })

  it('una app vieja sin `sessionId` (no entiende las varias cajas) cierra la principal', async () => {
    const n = await negocio()
    const viejoEnBarra = await n.aparato('POS_ANDROID', 'BARRA')

    await desde(viejoEnBarra, () => closeSession({ venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 500 }), 0)

    expect((await gaveta(n.principal.gaveta)).status).toBe('CLOSED')
    expect((await gaveta(n.deBarra.gaveta)).status).toBe('OPEN')
  })
})

/**
 * hz:d412f812:D4: la cajera ya contó y cerró en su aparato, el cierre sigue por subir y devuelve efectivo. Aquí esa caja todavía sale abierta: el
 * PAY_OUT entraba en ella y el corte ya contado decía un sobrante falso. Por la ruta de verdad (sin la sesión): es ella la que no leía la caja.
 */
describe('devolver en efectivo después de contar, con el cierre por subir', () => {
  const ruta = (mobileRouter as any).stack.find(
    (l: any) => l.route?.path === '/venues/:venueId/payments/:paymentId/refund' && l.route.methods.post,
  )

  async function devolver(n: Awaited<ReturnType<typeof negocio>>, paymentId: string, extra: Record<string, unknown>) {
    const req: any = {
      method: 'POST',
      originalUrl: `/api/v1/mobile/venues/${n.venueId}/payments/${paymentId}/refund`,
      params: { venueId: n.venueId, paymentId },
      headers: {},
      body: { amount: 5000, reason: 'RETURNED_GOODS', idempotencyKey: `d4-${paymentId}`, ...extra },
      authContext: { userId: n.staffId, venueId: n.venueId, role: StaffRole.OWNER },
    }
    const out: { status?: number; json?: any } = {}
    const res: any = { status: (s: number) => ((out.status = s), res), json: (j: unknown) => ((out.json = j), res) }
    await desde(await n.aparato('POS_ANDROID', 'PRINCIPAL'), async () => {
      // La primera capa es la sesión.
      for (const capa of ruta.route.stack.slice(1)) {
        let sigue = false
        await capa.handle(req, res, (error?: unknown) => {
          if (error) throw error
          sigue = true
        })
        if (!sigue) break
      }
    })
    return out
  }

  /** Fondo $500, una venta de $50 y lo que contó la cajera: $550. */
  async function contada() {
    const n = await negocio()
    const pago = await cobroEnEfectivo(n.venueId, n.staffId, 50, null)
    await postCashSaleToDrawer({
      venueId: n.venueId,
      paymentId: pago.id,
      caja: { tipo: 'PRINCIPAL' },
      status: 'COMPLETED',
      type: 'REGULAR',
      amount: 50,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      staffId: n.staffId,
    })
    const cerrar = async () => {
      await closeSession({ sessionId: n.principal.gaveta, venueId: n.venueId, staffId: n.staffId, staffName: 'Caja', actualAmount: 550 })
      return Number((await gaveta(n.principal.gaveta)).overShort)
    }
    return { n, pago, cerrar }
  }

  it('🔴 con «NINGUNA» no entra al corte contado: diferencia $0.00 y sale en «Efectivo sin corte»', async () => {
    const { n, pago, cerrar } = await contada()

    const r = await devolver(n, pago.id, { cajaDelCobro: 'NINGUNA' })

    expect(r.status).toBe(201)
    expect(await cerrar()).toBe(0)
    expect((await eventos(n.principal.gaveta)).filter(e => e.type === 'PAY_OUT')).toEqual([])
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: r.json.data.refundId }, select: { sinCaja: true } })).toEqual({
      sinCaja: true,
    })
    const sinCorte = await listarEfectivoSinCorte(n.venueId)
    expect({ total: sinCorte.totalCents, cuenta: sinCorte.cuenta }).toEqual({ total: -5000, cuenta: 1 })
  })

  it('la misma llave con otra caja es el mismo reembolso: no se hace dos veces', async () => {
    const { n, pago } = await contada()

    const primero = await devolver(n, pago.id, { cajaDelCobro: 'NINGUNA' })
    const otraVez = await devolver(n, pago.id, {})

    expect(otraVez.json.data.refundId).toBe(primero.json.data.refundId)
    expect(await prisma.payment.count({ where: { venueId: n.venueId, type: 'REFUND' } })).toBe(1)
  })

  it('sin el campo (apps de antes) sale de la caja del aparato, como siempre', async () => {
    const { n, pago } = await contada()

    await devolver(n, pago.id, {})

    expect((await eventos(n.principal.gaveta)).filter(e => e.type === 'PAY_OUT').map(e => Number(e.amount))).toEqual([50])
  })

  it('una caja mal escrita se rechaza sin devolver nada', async () => {
    const { n, pago } = await contada()

    await expect(devolver(n, pago.id, { cajaDelCobro: 'barra' })).rejects.toMatchObject({ statusCode: 400 })

    expect(await prisma.payment.count({ where: { venueId: n.venueId, type: 'REFUND' } })).toBe(0)
  })
})
