/**
 * Planes libres E7 (R13, R23, R30, R36, R41, R43, R45 y la decisión 6): el barrido cierra lo de la tarjeta. Un contrato v2 vencido por
 * su periodo (aunque Stripe ya haya cancelado y no le quede ninguna concesión) se corta después de cerrar sus facturas sin pagar y
 * cancelar su suscripción, fuera de toda transacción; una factura pagada se entrega y no se corta; un cobro en proceso o una compra de
 * un apunte con `PAY_INVOICE` anotado hacen esperar con una prórroga de 2 h (hasta el plazo de esa compra + 1 h: después, caso de dinero y
 * el corte normal); en el corte, el apunte vivo pasa a VENCIDO y el equipo NO se recorta (lo hace el vigilante 24 h después, decisión 3
 * de D). Una factura pagada que no se puede entregar abre su caso de dinero. Stripe es una falsa en memoria y el diario de pasos
 * (`HybridBillingOperation`) sobrevive entre pasadas.
 * Lo que escriben los contratos, qué plan manda y la entrega se simulan (sus propias pruebas).
 */
import { prismaMock } from '@tests/__helpers__/setup'

const s = {
  subsRetrieve: jest.fn(),
  subsCancel: jest.fn(),
  invoiceList: jest.fn(),
  invoiceRetrieve: jest.fn(),
  invoiceUpdate: jest.fn(),
  invoiceFinalize: jest.fn(),
  invoiceVoid: jest.fn(),
}
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    subscriptions: {
      retrieve: (...a: unknown[]) => s.subsRetrieve(...a),
      cancel: (...a: unknown[]) => s.subsCancel(...a),
    },
    invoices: {
      list: (...a: unknown[]) => s.invoiceList(...a),
      retrieve: (...a: unknown[]) => s.invoiceRetrieve(...a),
      update: (...a: unknown[]) => s.invoiceUpdate(...a),
      finalizeInvoice: (...a: unknown[]) => s.invoiceFinalize(...a),
      voidInvoice: (...a: unknown[]) => s.invoiceVoid(...a),
    },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
}))
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: jest.fn(),
  tomarCandadosDelPlan: jest.fn(),
}))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  finDeLasConcesiones: jest.requireActual('@/services/planesLibres/contratoLocal.service').finDeLasConcesiones,
  terminarContratoLocal: jest.fn(),
  sincronizarTierDelNegocio: jest.fn(),
  crearContratoLocal: jest.fn(),
  moverFinDelContratoLocal: jest.fn(),
  ajustarEquipoEn: jest.fn(),
}))
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  diaLocal: jest.requireActual('@/services/planesLibres/avisosDelPlan.service').diaLocal,
  mandarAviso: jest.fn(),
  registrarAviso: jest.fn(),
  registrarAvisoDelDia: jest.fn(),
}))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn() }))
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridProvision.service'),
  cerrarCompraDeApunte: jest.fn(),
}))
jest.mock('@/services/launchCampaigns/hybridDelivery.service', () => ({ reconcileHybridInvoice: jest.fn() }))
jest.mock('@/services/launchCampaigns/hybridSources', () => ({ readHybridCreditSource: jest.fn() }))

import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { cerrarCompraDeApunte } from '@/services/launchCampaigns/hybridProvision.service'
import { barrerNegocio, barrerVencidos } from '@/services/planesLibres/barrido.service'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  moverFinDelContratoLocal,
  sincronizarTierDelNegocio,
  terminarContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'
import { LecturaIncompletaError, planQueManda, tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'

const HORA = 3_600_000
const DIA = 24 * HORA
const V = 'cvenue0000000000000000001'
const AHORA = new Date('2026-12-18T04:00:00.000Z')
/** El último periodo de la tarjeta terminó hace 4 días: sus 3 días de gracia acabaron hace uno. */
const FIN_DEL_PERIODO = new Date(AHORA.getTime() - 4 * DIA)
const FIN = new Date(FIN_DEL_PERIODO.getTime() + 3 * DIA)
const CONTRATO = { id: 'ccontrato0000000000000001', purchaseId: 'ccompra000000000000000001', stripeSubscriptionId: 'sub_1', planId: 'PRO' }
const APUNTE_COMPRA = 'ccompraapunte000000000001'
const FUNCIONES = ['ADVANCED_REPORTS', 'CFDI']

type Row = Record<string, any>
let ops: Record<string, Row>
let facturas: Row[]
let suscripcion: Row
let orden: string[]

const plan = (fuente: string, extra: Row = {}) => ({ fuente, ...extra }) as never
const sinPagar = (id: string, status: string, extra: Row = {}) => ({ id, status, auto_advance: true, ...extra })

beforeEach(() => {
  orden = []
  ops = {}
  // La renovación vieja ya entregada (pagada) y la que Stripe no pudo cobrar.
  facturas = [sinPagar('in_vieja', 'paid'), sinPagar('in_abierta', 'open')]
  suscripcion = { id: 'sub_1', status: 'past_due' }
  jest.spyOn(Date, 'now').mockReturnValue(AHORA.getTime())

  s.invoiceList.mockImplementation(async () => ({ data: facturas.map(f => ({ ...f })), has_more: false }))
  s.invoiceRetrieve.mockImplementation(async (id: string) => ({ ...facturas.find(f => f.id === id) }))
  s.invoiceUpdate.mockImplementation(async (id: string, data: Row) => {
    orden.push(`update:${id}`)
    Object.assign(facturas.find(f => f.id === id)!, data)
    return {}
  })
  s.invoiceFinalize.mockImplementation(async (id: string) => {
    orden.push(`finalize:${id}`)
    Object.assign(facturas.find(f => f.id === id)!, { status: 'open' })
    return {}
  })
  s.invoiceVoid.mockImplementation(async (id: string) => {
    orden.push(`void:${id}`)
    Object.assign(facturas.find(f => f.id === id)!, { status: 'void' })
    return {}
  })
  s.subsRetrieve.mockImplementation(async () => ({ ...suscripcion }))
  s.subsCancel.mockImplementation(async (id: string) => {
    orden.push(`cancel:${id}`)
    suscripcion.status = 'canceled'
    return { ...suscripcion }
  })

  // El diario de pasos, en memoria.
  prismaMock.hybridBillingOperation.upsert.mockImplementation((async ({ where, create }: any) => {
    const k = `${where.purchaseId_step.purchaseId}:${where.purchaseId_step.step}`
    ops[k] ??= { id: `cop${Object.keys(ops).length}`, providerId: null, status: 'PENDING', createdAt: AHORA, ...create }
    return ops[k]
  }) as never)
  prismaMock.hybridBillingOperation.update.mockImplementation((async ({ where, data }: any) => {
    const op = Object.values(ops).find(o => o.id === where.id)!
    return Object.assign(op, data)
  }) as never)
  prismaMock.hybridBillingOperation.findUnique.mockImplementation((async ({ where }: any) => {
    return ops[`${where.purchaseId_step.purchaseId}:${where.purchaseId_step.step}`] ?? null
  }) as never)
  ;(tomarCandadosDelPlan as jest.Mock).mockResolvedValue(true)
  // Justo antes del corte mandaba el plan de la tarjeta; ahora, nada.
  ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
    t.getTime() < AHORA.getTime()
      ? plan('HIBRIDO', { contratoId: CONTRATO.id, planId: 'PRO', featureCodes: FUNCIONES, seatCap: 5 })
      : plan('NINGUNO'),
  )
  ;(terminarContratoLocal as jest.Mock).mockResolvedValue(undefined)
  ;(sincronizarTierDelNegocio as jest.Mock).mockResolvedValue(undefined)
  ;(crearContratoLocal as jest.Mock).mockResolvedValue({})
  ;(moverFinDelContratoLocal as jest.Mock).mockResolvedValue({})
  ;(ajustarEquipoEn as jest.Mock).mockResolvedValue(0)
  ;(cerrarCompraDeApunte as jest.Mock).mockResolvedValue('CERRADA')
  ;(reconcileHybridInvoice as jest.Mock).mockResolvedValue({ status: 'ACTIVE' })
  ;(writeLegacyActivityAuditTx as jest.Mock).mockImplementation(async (_tx: unknown, a: Row) => void orden.push(`auditoria:${a.action}`))
  prismaMock.$transaction.mockImplementation(async (cb: any) => {
    const r = await cb(prismaMock)
    orden.push('commit')
    return r
  })

  // Un negocio sólo con el contrato de la tarjeta vencido: ningún local, ninguna compra de un apunte.
  prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([])
  prismaMock.contratoLocal.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.contratoLocal.groupBy.mockReset().mockResolvedValue([] as never)
  prismaMock.hybridContract.findMany.mockReset().mockResolvedValue([CONTRATO] as never)
  prismaMock.hybridContract.findUnique.mockReset().mockResolvedValue({ ofertaNumero: 3 } as never)
  prismaMock.hybridContract.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.hybridPaymentPeriod.groupBy
    .mockReset()
    .mockResolvedValue([{ stripeSubscriptionId: 'sub_1', _max: { endsAt: FIN_DEL_PERIODO } }] as never)
  prismaMock.hybridPaymentPeriod.findMany.mockReset().mockResolvedValue([{ stripeInvoiceId: 'in_vieja' }] as never)
  prismaMock.hybridPurchase.findMany.mockReset().mockResolvedValue([])
  prismaMock.hybridPurchase.findFirst.mockReset().mockResolvedValue(null)
  prismaMock.cobroAlVencer.findMany.mockReset().mockResolvedValue([])
  prismaMock.cobroAlVencer.updateMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.venue.findUnique.mockReset().mockResolvedValue({ timezone: 'America/Mexico_City' } as never)
  prismaMock.avisoDelPlan.createMany.mockReset().mockResolvedValue({ count: 1 })
  prismaMock.$queryRaw.mockReset().mockResolvedValue([] as never)
  // Ola r12 (C): algún negocio con la marca (sin ella, el barrido no lee contratos v2).
  prismaMock.venue.findFirst.mockReset().mockResolvedValue({ id: 'cmarca' } as never)
})

/** La compra de un apunte sin desenlace (aceptada, todavía sin entregar ni cerrar). */
const conCompraDeApunte = () => prismaMock.hybridPurchase.findMany.mockResolvedValue([{ id: APUNTE_COMPRA }] as never)
const conPagoAnotado = () => {
  ops[`${APUNTE_COMPRA}:PAY_INVOICE`] = { id: 'copcobro', providerId: null, status: 'UNKNOWN', createdAt: AHORA }
}

describe('el corte de un contrato v2 vencido por su periodo', () => {
  it('factura abierta al corte → anulada, suscripción cancelada (sin cobrar nada más) y el negocio en Gratis; el equipo no se recorta aquí (lo hace el vigilante)', async () => {
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    // La renovación vieja ya entregada no cuenta como «pagada»: sólo la abierta se anula.
    expect(s.invoiceVoid).toHaveBeenCalledTimes(1)
    expect(s.invoiceVoid).toHaveBeenCalledWith('in_abierta', {}, expect.anything())
    expect(reconcileHybridInvoice).not.toHaveBeenCalled()
    expect(s.subsCancel).toHaveBeenCalledWith(
      'sub_1',
      { invoice_now: false, prorate: false },
      expect.objectContaining({ idempotencyKey: expect.stringMatching(/^hybrid:/) }),
    )
    // Stripe antes de abrir la transacción del corte.
    expect(orden.indexOf('cancel:sub_1')).toBeLessThan(orden.indexOf('commit'))
    expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith({
      where: { id: CONTRATO.id, venueId: V, endedAt: null },
      data: { endedAt: FIN },
    })
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, V, AHORA)
    // Decisión 3 de D (rumbo A del founder, 14-dic): un solo escritor del recorte, el vigilante, 24 h después.
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_PASO_A_GRATIS',
        data: { contratos: [], hibridos: [CONTRATO.id], fin: FIN.toISOString(), planId: 'PRO' },
      }),
    )
    expect(prismaMock.avisoDelPlan.createMany).toHaveBeenCalledWith({
      data: [{ venueId: V, tipo: 'PASO_A_GRATIS', paraFecha: new Date('2026-12-16T00:00:00.000Z'), planId: 'PRO' }],
      skipDuplicates: true,
    })
  })

  it('Stripe ya había cancelado la suscripción y el plan no tenía ninguna concesión → igual se barre (por el periodo), sin cancelar otra vez', async () => {
    suscripcion.status = 'canceled'
    facturas = [sinPagar('in_vieja', 'paid'), sinPagar('in_abierta', 'uncollectible')]
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(s.invoiceVoid).toHaveBeenCalledWith('in_abierta', {}, expect.anything())
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.capabilityGrant.findMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { endedAt: FIN } }))
  })

  it('Stripe dice pagada (una renovación que se cobró a tiempo y no se ha entregado) → se entrega y NO se corta', async () => {
    facturas = [sinPagar('in_vieja', 'paid'), sinPagar('in_nueva', 'paid')]
    expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
    expect(reconcileHybridInvoice).toHaveBeenCalledWith(V, CONTRATO.purchaseId, 'in_nueva')
    expect(s.invoiceVoid).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 una factura pagada que no se puede entregar → caso de dinero por lo pagado (llave por factura), sin cortar ni cancelar', async () => {
    facturas = [sinPagar('in_vieja', 'paid'), sinPagar('in_nueva', 'paid', { amount_paid: 57884 })]
    const noCuadra = Object.assign(new Error('no cuadra'), { code: 'HYBRID_DELIVERY_UNVERIFIED' })
    ;(reconcileHybridInvoice as jest.Mock).mockRejectedValue(noCuadra)
    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    await expect(barrerNegocio(V, AHORA)).rejects.toBe(noCuadra)
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
          stripeEventId: 'factura-pagada-sin-entregar:in_nueva',
          venueId: V,
          amount: '578.84',
        }),
      ],
      skipDuplicates: true,
    })
    expect(s.invoiceVoid).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  // Ola r3 #2b (Codex b1e r2): una renovación pagada cuya entrega falla con CUALQUIER error abre el mismo caso pasada la misma espera
  // (1 h desde que Stripe la cobró): antes sólo la que «no cuadra»; las demás se reintentaban sin control para siempre.
  it('(ola r3 #2b) otra falla al entregar una renovación pagada hace más de 1 h → el mismo caso (llave por factura); pagada hace menos, no', async () => {
    const pagada = (haceMs: number) =>
      sinPagar('in_nueva', 'paid', { amount_paid: 57884, status_transitions: { paid_at: Math.floor((AHORA.getTime() - haceMs) / 1000) } })
    const falla = Object.assign(new Error('timeout'), { type: 'StripeConnectionError' })
    ;(reconcileHybridInvoice as jest.Mock).mockRejectedValue(falla)
    facturas = [sinPagar('in_vieja', 'paid'), pagada(30 * 60_000)]
    await expect(barrerNegocio(V, AHORA)).rejects.toBe(falla)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()

    prismaMock.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    facturas = [sinPagar('in_vieja', 'paid'), pagada(2 * 3_600_000)]
    await expect(barrerNegocio(V, AHORA)).rejects.toBe(falla)
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
          stripeEventId: 'factura-pagada-sin-entregar:in_nueva',
          venueId: V,
          amount: '578.84',
        }),
      ],
      skipDuplicates: true,
    })
    expect(s.invoiceVoid).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
  })

  // Codex P5 r6 #1: con más de 100 facturas se paraba en cada pasada y el negocio nunca se cortaba.
  describe('🔴 una suscripción con más de 100 facturas', () => {
    /** Stripe da la primera página, de la más nueva a la más vieja; la base, sin un orden pedido, los periodos como se escribieron. */
    const conHistoria = (entregadas: number, masNuevas: Row[] = []) => {
      const id = (i: number) => `in_mes_${String(i).padStart(3, '0')}`
      facturas = [...masNuevas, ...Array.from({ length: entregadas }, (_, i) => sinPagar(id(entregadas - 1 - i), 'paid'))]
      const periodos = Array.from({ length: entregadas }, (_, i) => ({
        id: `cper${i}`,
        stripeInvoiceId: id(i),
        endsAt: new Date(i * 30 * DIA),
      }))
      s.invoiceList.mockImplementation(async ({ limit }: { limit: number }) => ({
        data: facturas.slice(0, limit).map(f => ({ ...f })),
        has_more: facturas.length > limit,
      }))
      prismaMock.hybridPaymentPeriod.findMany.mockImplementation((async ({ orderBy, take }: Row) =>
        (orderBy?.[0]?.endsAt === 'desc' ? [...periodos].reverse() : periodos).slice(0, take)) as never)
    }

    it('la más nueva sin pagar y 100 entregadas → se anula sólo la pendiente, se cancela UNA vez y se corta', async () => {
      conHistoria(100, [sinPagar('in_abierta', 'open')])
      expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
      expect(s.invoiceVoid.mock.calls.map(c => c[0])).toEqual(['in_abierta'])
      expect(s.subsCancel).toHaveBeenCalledTimes(1)
      expect(reconcileHybridInvoice).not.toHaveBeenCalled()
      expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { endedAt: FIN } }))
    })

    it('101 periodos, todos pagados y entregados → ninguno se vuelve a entregar: se cancela UNA vez y se corta', async () => {
      conHistoria(101)
      expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
      expect(reconcileHybridInvoice).not.toHaveBeenCalled()
      expect(s.invoiceVoid).not.toHaveBeenCalled()
      expect(s.subsCancel).toHaveBeenCalledTimes(1)
    })
  })

  it('un borrador → se apaga, se finaliza sin avanzar y se anula, en ese orden; después se cancela', async () => {
    facturas = [sinPagar('in_vieja', 'paid'), sinPagar('in_borrador', 'draft')]
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(orden.slice(0, 4)).toEqual(['update:in_borrador', 'finalize:in_borrador', 'void:in_borrador', 'cancel:sub_1'])
    expect(s.invoiceUpdate).toHaveBeenCalledWith('in_borrador', { auto_advance: false }, expect.anything())
    expect(s.invoiceFinalize).toHaveBeenCalledWith('in_borrador', { auto_advance: false }, expect.anything())
  })

  it('el cobro de la factura está en proceso (Stripe no deja anularla) → COBRO_EN_PROCESO con la prórroga de 2 h, sin cancelar ni cortar', async () => {
    s.invoiceVoid.mockRejectedValue(Object.assign(new Error('procesando'), { type: 'StripeInvalidRequestError' }))
    expect(await barrerNegocio(V, AHORA)).toBe('COBRO_EN_PROCESO')
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(crearContratoLocal).toHaveBeenCalledWith(prismaMock, {
      venueId: V,
      tipo: 'PRORROGA',
      prorrogaDe: CONTRATO.id,
      planId: 'PRO',
      ofertaNumero: 3,
      featureCodes: FUNCIONES,
      seatCap: 5,
      startsAt: AHORA,
      endsAt: new Date(AHORA.getTime() + 2 * HORA),
    })
  })

  it('respuesta perdida al cancelar → la siguiente pasada la ve cancelada en Stripe y no la vuelve a mandar', async () => {
    s.subsCancel.mockImplementationOnce(async () => {
      suscripcion.status = 'canceled'
      throw Object.assign(new Error('se cortó la conexión'), { type: 'StripeConnectionError' })
    })
    await expect(barrerNegocio(V, AHORA)).rejects.toBeDefined()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(s.subsCancel).toHaveBeenCalledTimes(1)
  })
})

describe('las compras de un apunte (R36, R43, R45)', () => {
  it('COBRANDO con PAY_INVOICE anotado → espera (COBRANDO) con la prórroga, sin cerrar la compra ni tocar Stripe ni cortar', async () => {
    conCompraDeApunte()
    conPagoAnotado()
    expect(await barrerNegocio(V, AHORA)).toBe('COBRANDO')
    expect(cerrarCompraDeApunte).not.toHaveBeenCalled()
    expect(s.invoiceList).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(terminarContratoLocal).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(crearContratoLocal).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ tipo: 'PRORROGA', prorrogaDe: CONTRATO.id }))
  })

  it('(seguimiento r6) PAY_INVOICE con su resultado leído (OBSERVED: el rechazo del banco) → ya tuvo desenlace: cerrarCompraDeApunte y el corte, sin caso', async () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: APUNTE_COMPRA, cobroAlVencerId: 'capunte000000000000000001', paymentExpiresAt: new Date(AHORA.getTime() - 3 * 24 * HORA) },
    ] as never)
    ops[`${APUNTE_COMPRA}:PAY_INVOICE`] = { id: 'copcobro', providerId: 'in_rechazada', status: 'OBSERVED', createdAt: AHORA }
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(cerrarCompraDeApunte).toHaveBeenCalledWith(V, APUNTE_COMPRA, null, { venceSiDevuelta: true })
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('sin PAY_INVOICE → cerrarCompraDeApunte y sigue con el corte (R43)', async () => {
    conCompraDeApunte()
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(cerrarCompraDeApunte).toHaveBeenCalledWith(V, APUNTE_COMPRA, null, { venceSiDevuelta: true })
    expect(s.subsCancel).toHaveBeenCalled()
  })

  it('cerrarla dice que su cobro está en proceso → COBRO_EN_PROCESO con la prórroga, sin cortar', async () => {
    conCompraDeApunte()
    ;(cerrarCompraDeApunte as jest.Mock).mockResolvedValue('EN_PROCESO')
    expect(await barrerNegocio(V, AHORA)).toBe('COBRO_EN_PROCESO')
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
  })

  it('cerrarla la entregó (ya estaba pagada) → SIGUE, sin cortar en esta pasada', async () => {
    conCompraDeApunte()
    ;(cerrarCompraDeApunte as jest.Mock).mockResolvedValue('ENTREGADA')
    expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('una compra de un apunte aceptada entre la pasada y el candado → no se corta (COBRANDO) y nada se escribe', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: APUNTE_COMPRA } as never)
    expect(await barrerNegocio(V, AHORA)).toBe('COBRANDO')
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
  })

  it('apunte PENDIENTE (y uno FALLO de un ciclo anterior) → VENCIDO en la transacción del corte, cada uno con su bitácora', async () => {
    prismaMock.cobroAlVencer.findMany.mockResolvedValue([
      { id: 'capunte000000000000000001', estado: 'PENDIENTE', revision: 4 },
      { id: 'capunte000000000000000002', estado: 'FALLO', revision: 2 },
    ] as never)
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(prismaMock.cobroAlVencer.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: V, estado: { in: ['PENDIENTE', 'COBRANDO', 'REVISAR', 'FALLO'] } } }),
    )
    expect(prismaMock.cobroAlVencer.updateMany).toHaveBeenCalledWith({
      where: { id: 'capunte000000000000000001', venueId: V, revision: 4 },
      data: { estado: 'VENCIDO', revision: { increment: 1 } },
    })
    expect(prismaMock.cobroAlVencer.updateMany).toHaveBeenCalledWith({
      where: { id: 'capunte000000000000000002', venueId: V, revision: 2 },
      data: { estado: 'VENCIDO', revision: { increment: 1 } },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'COBRO_AL_VENCER_VENCIDO', entityId: 'capunte000000000000000001', staffId: null }),
    )
    expect(orden.indexOf('auditoria:COBRO_AL_VENCER_VENCIDO')).toBeLessThan(orden.indexOf('commit'))
  })

  it('si otro plan cubre al negocio, el apunte no se toca (lo sigue atendiendo el cobro al vencer)', async () => {
    ;(planQueManda as jest.Mock).mockResolvedValue(plan('CLASICO'))
    expect(await barrerNegocio(V, AHORA)).toBe('SIGUE')
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
  })
})

describe('🔴 una suscripción que vence entre la primera lectura y el candado (Codex P5 r5 #3)', () => {
  const PRUEBA = {
    id: 'cprueba00000000000000000a',
    tipo: 'PRUEBA',
    planId: 'PREMIUM',
    startsAt: new Date(AHORA.getTime() - 34 * DIA),
    endsAt: FIN_DEL_PERIODO,
    inicioProcesadoEn: AHORA,
  }
  const terminaEn = (endsAt: Date) => [{ stripeSubscriptionId: 'sub_1', _max: { endsAt } }] as never
  beforeEach(() => {
    prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
      where.tipo === 'PRORROGA' ? null : { id: PRUEBA.id }) as never)
    prismaMock.cobroAlVencer.findMany.mockResolvedValue([{ id: 'capunte000000000000000001', estado: 'PENDIENTE', revision: 0 }] as never)
    // Antes del candado todavía le queda gracia; bajo él, ya no.
    prismaMock.hybridPaymentPeriod.groupBy.mockResolvedValueOnce(terminaEn(new Date(AHORA.getTime() - 3 * DIA + 1)))
  })

  it.each([
    ['un plan local vencido', PRUEBA],
    ['un inicio pendiente', { ...PRUEBA, startsAt: AHORA, endsAt: new Date(AHORA.getTime() + 30 * DIA), inicioProcesadoEn: null }],
  ])('con %s: no se corta ni se escribe nada; queda para la siguiente pasada', async (_, local) => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([local] as never)
    expect(await barrerNegocio(V, AHORA)).toBe('LECTURA_INCOMPLETA')
    expect(terminarContratoLocal).not.toHaveBeenCalled()
    expect(prismaMock.contratoLocal.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
    expect(prismaMock.avisoDelPlan.createMany).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
  })
})

describe('el plazo de la compra del apunte (la prórroga no se renueva para siempre)', () => {
  const APUNTE = 'capunte000000000000000001'
  const compraConPlazo = (plazo: Date) =>
    prismaMock.hybridPurchase.findMany.mockResolvedValue([{ id: APUNTE_COMPRA, cobroAlVencerId: APUNTE, paymentExpiresAt: plazo }] as never)
  beforeEach(() => {
    prismaMock.cobroAlVencer.findUnique.mockReset().mockResolvedValue({ importeCents: 57884 } as never)
    prismaMock.moneyAnomaly.createMany.mockReset().mockResolvedValue({ count: 1 })
  })

  it.each([
    ['COBRANDO (con su PAY_INVOICE anotado)', () => conPagoAnotado()],
    ['COBRO_EN_PROCESO (cerrarla no puede)', () => (cerrarCompraDeApunte as jest.Mock).mockResolvedValue('EN_PROCESO')],
  ])(
    '🔴 %s pasado su plazo + 1 h → 🚨, caso de dinero por el importe del apunte y el corte normal, sin prórroga',
    async (_caso, preparar) => {
      compraConPlazo(new Date(AHORA.getTime() - HORA - 1))
      preparar()
      expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
      expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            category: 'PLAN_COBRO_SIN_DESENLACE',
            stripeEventId: `prorroga-sin-fin:${APUNTE_COMPRA}`,
            venueId: V,
            amount: '578.84',
          }),
        ],
        skipDuplicates: true,
      })
      expect(prismaMock.cobroAlVencer.findUnique).toHaveBeenCalledWith({ where: { id: APUNTE }, select: { importeCents: true } })
      expect(crearContratoLocal).not.toHaveBeenCalled()
      expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
      expect(s.subsCancel).toHaveBeenCalled()
      expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { endedAt: FIN } }))
      // Bajo el candado, la compra pasada de su plazo ya no detiene el corte.
      expect(prismaMock.hybridPurchase.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ paymentExpiresAt: null }, { paymentExpiresAt: { gt: new Date(AHORA.getTime() - HORA) } }],
          }),
        }),
      )
    },
  )

  it('dentro de su plazo + 1 h sigue esperando con la prórroga renovada, sin caso', async () => {
    compraConPlazo(new Date(AHORA.getTime() - HORA + 60_000))
    conPagoAnotado()
    prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
      where.tipo === 'PRORROGA'
        ? { id: 'cprorroga0000000000000001', revision: 2, endsAt: new Date(AHORA.getTime() + 30 * 60_000) }
        : null) as never)
    expect(await barrerNegocio(V, AHORA)).toBe('COBRANDO')
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(prismaMock, 'cprorroga0000000000000001', new Date(AHORA.getTime() + 2 * HORA), 2)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
  })
})

describe('la prórroga de la espera (decisión 6)', () => {
  const PRORROGA = { id: 'cprorroga0000000000000001', tipo: 'PRORROGA', planId: 'PRO', revision: 2 }

  it('una prórroga viva que vence en menos de 1 h se renueva a 2 h; con más tiempo no se toca', async () => {
    conCompraDeApunte()
    conPagoAnotado()
    prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
      where.tipo === 'PRORROGA' ? { ...PRORROGA, endsAt: new Date(AHORA.getTime() + 30 * 60_000) } : null) as never)
    expect(await barrerNegocio(V, AHORA)).toBe('COBRANDO')
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(prismaMock, PRORROGA.id, new Date(AHORA.getTime() + 2 * HORA), 2)
    expect(crearContratoLocal).not.toHaveBeenCalled()
    ;(moverFinDelContratoLocal as jest.Mock).mockClear()
    prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
      where.tipo === 'PRORROGA' ? { ...PRORROGA, endsAt: new Date(AHORA.getTime() + 90 * 60_000) } : null) as never)
    expect(await barrerNegocio(V, AHORA)).toBe('COBRANDO')
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('candado ocupado al esperar → CANDADO, sin prórroga', async () => {
    conCompraDeApunte()
    conPagoAnotado()
    ;(tomarCandadosDelPlan as jest.Mock).mockResolvedValue(false)
    expect(await barrerNegocio(V, AHORA)).toBe('CANDADO')
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('al resolverse, el corte termina también la prórroga viva (en este momento) junto con el contrato vencido', async () => {
    prismaMock.contratoLocal.findFirst.mockImplementation((async ({ where }: any) =>
      where.tipo === 'PRORROGA' ? { id: PRORROGA.id, planId: 'PRO' } : null) as never)
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, PRORROGA.id, AHORA, null, { sinTier: true })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_PASO_A_GRATIS',
        data: { contratos: [PRORROGA.id], hibridos: [CONTRATO.id], fin: AHORA.toISOString(), planId: 'PRO' },
      }),
    )
  })
})

describe('barrerVencidos', () => {
  it('también recorre los negocios con un contrato v2 vencido por su periodo, sin repetir uno que ya vio por sus contratos locales', async () => {
    const [a, b] = ['cvenue000000000000000000a', 'cvenue000000000000000000b']
    prismaMock.contratoLocal.groupBy.mockResolvedValueOnce([{ venueId: a }] as never)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ venueId: a }, { venueId: b }] as never)
    conCompraDeApunte()
    conPagoAnotado()
    const r = await barrerVencidos(AHORA)
    expect(r.revisados).toBe(2)
    expect(r.pospuestos).toEqual([
      { venueId: a, motivo: 'COBRANDO' },
      { venueId: b, motivo: 'COBRANDO' },
    ])
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('🔴 ola r12 (C, Codex r10 #3): sin ningún negocio con la marca (apagado, como hoy), no lee los contratos v2', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    expect(await barrerVencidos(AHORA)).toEqual({ revisados: 0, aGratis: [], inicios: [], pospuestos: [] })
    expect(prismaMock.venue.findFirst).toHaveBeenCalledWith({ where: { conContratosNuevos: true }, select: { id: true } })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

// Olas 11 a 13 de D sobre el corte con tarjeta: la lectura del plan es estricta; una incompleta pospone sin escribir nada y lo de Stripe
// que ya se hizo no se repite (cada paso anotado). El nombre del plan que terminó sólo da el texto: genérico, y el corte sigue.
describe('lectura incompleta del plan (olas 11-13 de D) en el corte con tarjeta', () => {
  const ilegibleSi = (cuando: (t: Date) => boolean) =>
    (planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) => {
      if (cuando(t)) throw new LecturaIncompletaError([V])
      return t.getTime() < AHORA.getTime() ? plan('HIBRIDO', { contratoId: CONTRATO.id, planId: 'PRO' }) : plan('NINGUNO')
    })

  it('la cobertura de ahora no se lee → LECTURA_INCOMPLETA sin commit ni aviso; la siguiente pasada corta sin cancelar otra vez', async () => {
    ilegibleSi(t => t.getTime() >= AHORA.getTime())
    expect(await barrerNegocio(V, AHORA)).toBe('LECTURA_INCOMPLETA')
    expect(s.subsCancel).toHaveBeenCalledTimes(1)
    expect(orden).not.toContain('commit')
    expect(prismaMock.avisoDelPlan.createMany).not.toHaveBeenCalled()
    ;(planQueManda as jest.Mock).mockImplementation(async (_v: string, t: Date) =>
      t.getTime() < AHORA.getTime() ? plan('HIBRIDO', { contratoId: CONTRATO.id, planId: 'PRO' }) : plan('NINGUNO'),
    )
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(s.subsCancel).toHaveBeenCalledTimes(1)
  })

  it('el plan que terminó no se lee → corta igual, con el nombre genérico (planId null) en la auditoría y el aviso', async () => {
    ilegibleSi(t => t.getTime() < AHORA.getTime())
    expect(await barrerNegocio(V, AHORA)).toBe('A_GRATIS')
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_PASO_A_GRATIS', data: expect.objectContaining({ planId: null }) }),
    )
    expect(prismaMock.avisoDelPlan.createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ tipo: 'PASO_A_GRATIS', planId: null })],
      skipDuplicates: true,
    })
  })

  it('esperando un cobro, el plan que copiaría la prórroga no se lee → LECTURA_INCOMPLETA, sin prórroga ni corte', async () => {
    ilegibleSi(t => t.getTime() < AHORA.getTime())
    s.invoiceVoid.mockRejectedValue(Object.assign(new Error('procesando'), { type: 'StripeInvalidRequestError' }))
    expect(await barrerNegocio(V, AHORA)).toBe('LECTURA_INCOMPLETA')
    expect(crearContratoLocal).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
  })
})
