// tests/integration/commission/ligasDePago.integration.test.ts
/**
 * Fase 3 de pago por servicio (A5; spec §9-7, Codex r3-12; caso 23 del §13): la comisión de una liga de pago nace como
 * efecto durable EN la transacción del cobro. Si el proceso muere después del commit, el worker la crea; si la venta se
 * devuelve antes de que aparezca, el reverso la encuentra y el neto queda en $0.
 *
 * Correr: TZ=UTC TEST_DATABASE_URL="$PAGO_F3_DB" npx jest --selectProjects integration \
 *   --runTestsByPath tests/integration/commission/ligasDePago.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { finalizePaymentLinkCheckout } from '@/services/dashboard/paymentLink.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { createSalesGoal } from '@/services/dashboard/commission/sales-goal.service'
import { enqueuePaymentCommissionInTx, enqueueRefundPaymentEffectsInTx } from '@/services/tpv/paymentEffects.service'
import {
  asegurarBaseDePrueba,
  barreraDeFila,
  borrarMundoComisiones,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  netoVivo,
  orden,
  planear,
  procesarEfectos,
} from './_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  // hz:de3ca3e4:D1 (v12.1 B2): el reembolso guarda su caja al guardarse; sin gaveta abierta = la regla de hoy.
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const PROVEEDOR = 'PAGO_F3_PRUEBA'
let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('liga')
})
afterEach(() => borrarMundoComisiones(m))
afterAll(() => prisma.paymentProvider.deleteMany({ where: { code: PROVEEDOR } }))

/** Una liga atribuida a estas personas, pagada por Stripe (webhook). Devuelve el cobro que creó. */
async function ligaPagada(staffIds: string[], monto = 200, antesDePagar: () => Promise<void> = async () => {}) {
  const proveedor = await prisma.paymentProvider.upsert({
    where: { code: PROVEEDOR },
    create: { code: PROVEEDOR, name: 'Pago F3 (prueba)', type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  const canal = await prisma.ecommerceMerchant.create({
    data: {
      venueId: m.venueId,
      businessName: 'Liga F3',
      contactEmail: `${m.key}-canal@example.test`,
      publicKey: `pk_test_${m.key}`,
      secretKeyHash: `hash-${m.key}`,
      providerId: proveedor.id,
      providerCredentials: {},
    },
  })
  const liga = await prisma.paymentLink.create({
    data: {
      shortCode: Math.random().toString(36).slice(2, 10),
      venueId: m.venueId,
      ecommerceMerchantId: canal.id,
      createdById: m.owner,
      title: 'Clase muestra',
      amountType: 'FIXED',
      purpose: 'PAYMENT',
      attributions: { create: staffIds.map(staffId => ({ staffId })) },
    },
  })
  const sessionId = `cs_test_${m.key}`
  await prisma.checkoutSession.create({
    data: {
      sessionId,
      ecommerceMerchantId: canal.id,
      amount: new Prisma.Decimal(monto),
      expiresAt: new Date(Date.now() + 86_400_000),
      paymentLinkId: liga.id,
      metadata: { tipAmount: 0 },
    },
  })
  await antesDePagar()
  await finalizePaymentLinkCheckout({ stripeSessionId: sessionId, paymentIntentId: `pi_${m.key}` })
  return prisma.payment.findFirstOrThrow({ where: { venueId: m.venueId, processor: 'stripe' } })
}

describe('A5 · la comisión de una liga de pago se congela con el cobro (spec §9-7)', () => {
  it('🔴 dividida entre dos: al volver del cobro ya está en cola para las dos personas, y el worker la crea', async () => {
    const pago = await ligaPagada([m.ana, m.bea])
    const planes = await prisma.paymentEffect.findMany({ where: { venueId: m.venueId, paymentId: pago.id, kind: 'COMMISSION' }, take: 10 })
    expect(planes.map(p => (p.payload as { staffId: string }).staffId).sort()).toEqual([m.ana, m.bea].sort())
    await procesarEfectos(m)
    const filas = await prisma.commissionCalculation.findMany({ where: { venueId: m.venueId, paymentId: pago.id }, take: 10 })
    expect(filas.map(f => f.netCommission.toFixed(2))).toEqual(['10.00', '10.00'])
    // A5 r1: congelada, cada fila lleva la fecha del COBRO (como la terminal), no la de cuando el worker la materializó.
    expect(filas.map(f => f.calculatedAt.getTime())).toEqual([pago.createdAt.getTime(), pago.createdAt.getTime()])
  })

  it('🔴 dividida entre TRES: las filas suman exacto lo cobrado, con el centavo de más en orden estable (plan r1-4)', async () => {
    const pago = await ligaPagada([m.owner, m.bea, m.ana], 100)
    await procesarEfectos(m)
    const filas = await prisma.commissionCalculation.findMany({
      where: { venueId: m.venueId, paymentId: pago.id },
      orderBy: { staffId: 'asc' },
      take: 10,
    })
    expect(filas.map(f => [f.baseAmount.toFixed(2), f.netCommission.toFixed(2)])).toEqual([
      ['33.34', '3.34'],
      ['33.33', '3.33'],
      ['33.33', '3.33'],
    ])
    const suma = (k: 'baseAmount' | 'netCommission') => filas.reduce((t, f) => t.add(f[k]), new Prisma.Decimal(0)).toFixed(2)
    expect([suma('baseAmount'), suma('netCommission')]).toEqual(['100.00', '10.00'])
  })

  it('una sola persona: el esquema decide a quién (como la terminal) y se lleva la comisión completa', async () => {
    const pago = await ligaPagada([m.bea])
    await procesarEfectos(m)
    const fila = await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: pago.id } })
    expect([fila.staffId, fila.netCommission.toFixed(2)]).toEqual([m.bea, '20.00'])
    expect(fila.calculatedAt.getTime()).toBe(pago.createdAt.getTime())
  })

  it('🔴 F1: con la fila de la persona bloqueada, el cobro se registra y su comisión queda para revisión sin esperar el candado', async () => {
    // Codex bloque A r1 [P1]: congelar la comisión esperaba el `FOR UPDATE` de StaffVenue SIN tope; pasados los 10 s de la
    // transacción se perdían el cobro y la orden con la tarjeta ya cobrada. Aquí el candado se suelta solo a los 4 s: sin el
    // tope, la congelación lo espera, termina después y no deja efecto de revisión.
    const fila = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.bea }, select: { id: true } })
    const barrera = await barreraDeFila('StaffVenue', fila.id)
    const soltarSola = setTimeout(() => void barrera.soltar(), 4_000)
    try {
      const inicio = Date.now()
      const pago = await ligaPagada([m.bea])
      expect(Date.now() - inicio).toBeLessThan(4_000)
      const efectos = await prisma.paymentEffect.findMany({
        where: { venueId: m.venueId, paymentId: pago.id, kind: 'COMMISSION' },
        take: 10,
      })
      expect(efectos.map(e => [e.dedupeKey, e.lastError])).toEqual([
        [`commission:${pago.id}:policy-error:v1`, 'COMMISSION_SNAPSHOT_REQUIRES_REVIEW'],
      ])
    } finally {
      clearTimeout(soltarSola)
      await barrera.soltar()
    }
  })

  it('dividida entre dos sin niveles: aunque la fila de una esté ocupada, las dos comisiones quedan en cola sin esperar', async () => {
    const fila = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.bea }, select: { id: true } })
    const barrera = await barreraDeFila('StaffVenue', fila.id)
    try {
      const pago = await ligaPagada([m.ana, m.bea])
      const efectos = await prisma.paymentEffect.findMany({
        where: { venueId: m.venueId, paymentId: pago.id, kind: 'COMMISSION' },
        take: 10,
      })
      expect(efectos.map(e => e.lastError)).toEqual([null, null])
    } finally {
      await barrera.soltar()
    }
  })

  it('🔴 venta devuelta ANTES de que se materialice su comisión: el neto queda en $0', async () => {
    const pago = await ligaPagada([m.ana, m.bea])
    await issueRefund({ venueId: m.venueId, paymentId: pago.id, amount: 20_000, reason: 'RETURNED_GOODS', staffId: m.owner })
    await procesarEfectos(m)
    expect(await netoVivo({ venueId: m.venueId, orderId: pago.orderId! })).toBe('0.00')
  })
})

describe('hz:db4e970e:D5 · la liga repartida paga a cada persona con SU nivel', () => {
  const hoy = () => new Date()
  /** La regla del mundo pasa a ser por niveles: base 1 %, Bronce 2 % y, desde $100 vendidos en el mes, Oro 4 %. */
  const porNiveles = (extra: Prisma.CommissionConfigUpdateInput = {}) =>
    prisma.commissionConfig.update({
      where: { id: m.configId },
      data: {
        calcType: 'TIERED',
        defaultRate: new Prisma.Decimal(0.01),
        tiers: {
          create: [
            {
              tierLevel: 1,
              tierName: 'Bronce',
              tierType: 'BY_AMOUNT',
              tierPeriod: 'MONTHLY',
              minThreshold: 0,
              maxThreshold: 100,
              rate: 0.02,
            },
            {
              tierLevel: 2,
              tierName: 'Oro',
              tierType: 'BY_AMOUNT',
              tierPeriod: 'MONTHLY',
              minThreshold: 100,
              maxThreshold: null,
              rate: 0.04,
            },
          ],
        },
        ...extra,
      },
    })
  /** Lo que la persona ya llevaba vendido este mes. */
  const yaVendio = async (staffId: string, monto: number) => {
    await planear(await cobro(m, await orden(m, { subtotal: monto }), monto, { createdAt: hoy(), staffId }))
    await procesarEfectos(m)
  }
  const pagadoPor = async (paymentId: string) => {
    await procesarEfectos(m)
    const filas = await prisma.commissionCalculation.findMany({ where: { venueId: m.venueId, paymentId }, take: 10 })
    return Object.fromEntries(filas.map(f => [f.staffId, [Number(f.effectiveRate), f.netCommission.toFixed(2), f.tier, f.tierName]]))
  }

  it('🔴 Ana ya va en Oro y Bea en Bronce: a cada una se le paga la tasa de su nivel, no la base', async () => {
    await porNiveles()
    await yaVendio(m.ana, 150)
    const pago = await ligaPagada([m.ana, m.bea])
    expect(await pagadoPor(pago.id)).toEqual({ [m.ana]: [0.04, '4.00', 2, 'Oro'], [m.bea]: [0.02, '2.00', 1, 'Bronce'] })
  })

  it('su parte de la liga cuenta para su avance: con $100 de una liga de $200, las dos suben a Oro en la siguiente venta', async () => {
    await porNiveles()
    await ligaPagada([m.ana, m.bea])
    // Sin procesar: lo que sigue en cola también cuenta, como en una venta de una sola persona.
    const siguiente = await cobro(m, await orden(m, { subtotal: 100 }), 100, { createdAt: hoy(), staffId: m.bea })
    await planear(siguiente)
    expect((await pagadoPor(siguiente))[m.bea]).toEqual([0.04, '4.00', 2, 'Oro'])
  })

  it('🔴 «Meta como escalón»: quien ya pasó su meta del mes cobra la tasa alta y la otra la base', async () => {
    await prisma.commissionConfig.update({
      where: { id: m.configId },
      data: { useGoalAsTier: true, goalBonusRate: new Prisma.Decimal(0.2) },
    })
    for (const staffId of [m.ana, m.bea]) await createSalesGoal(m.venueId, { staffId, goal: 100, period: 'MONTHLY', goalType: 'AMOUNT' })
    await yaVendio(m.ana, 150)
    const pago = await ligaPagada([m.ana, m.bea])
    expect(await pagadoPor(pago.id)).toEqual({
      [m.ana]: [0.2, '20.00', 2, 'Meta superada'],
      [m.bea]: [0.1, '10.00', 1, 'Base (bajo meta)'],
    })
  })

  it('devuelta completa: a cada persona se le resta lo que cobró con su nivel y el neto queda en $0', async () => {
    await porNiveles()
    await yaVendio(m.ana, 150)
    const pago = await ligaPagada([m.ana, m.bea])
    await procesarEfectos(m)
    await issueRefund({ venueId: m.venueId, paymentId: pago.id, amount: 20_000, reason: 'RETURNED_GOODS', staffId: m.owner })
    await procesarEfectos(m)
    const filas = await prisma.commissionCalculation.findMany({ where: { venueId: m.venueId, orderId: pago.orderId! }, take: 10 })
    expect(filas.map(f => f.netCommission.toFixed(2)).sort()).toEqual(['-2.00', '-4.00', '2.00', '4.00'])
  })

  it('🔴 la liga y una venta suya se pagan a la vez, justo al cruzar a Oro: una de las dos ya cuenta para la otra (Opus r1)', async () => {
    await porNiveles()
    await yaVendio(m.ana, 90)
    const venta = await cobro(m, await orden(m, { subtotal: 50 }), 50, { createdAt: hoy(), staffId: m.ana })
    const fila = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.ana }, select: { id: true } })
    const barrera = await barreraDeFila('StaffVenue', fila.id)
    try {
      // La venta llega primero a la fila de Ana; la liga, un instante después.
      let laVenta: Promise<void> | undefined
      const laLiga = ligaPagada([m.ana, m.bea], 100, async () => {
        laVenta = planear(venta)
        await barrera.esperarA(1)
      })
      await barrera.esperarA(2)
      await barrera.soltar()
      await Promise.all([laLiga, laVenta])
    } finally {
      await barrera.soltar()
    }
    await procesarEfectos(m)
    const deAna = await prisma.commissionCalculation.findMany({ where: { venueId: m.venueId, staffId: m.ana }, take: 10 })
    expect(deAna.map(f => f.tierName).sort()).toEqual(['Bronce', 'Bronce', 'Oro'])
  })

  it('la excepción de una persona sigue mandando sobre su nivel, y la otra cobra el suyo', async () => {
    await porNiveles()
    await prisma.commissionOverride.create({
      data: {
        configId: m.configId,
        venueId: m.venueId,
        staffId: m.ana,
        customRate: 0.5,
        effectiveFrom: new Date('2020-01-01T00:00:00Z'),
        createdById: m.owner,
      },
    })
    const pagado = await pagadoPor((await ligaPagada([m.ana, m.bea])).id)
    expect([pagado[m.ana].slice(0, 2), pagado[m.bea].slice(0, 2)]).toEqual([
      [0.5, '50.00'],
      [0.02, '2.00'],
    ])
  })
})

describe('hz:866db0a4:D4 · devolver una liga con la caja abierta', () => {
  it('🔴 cobrada por su camino real, la liga nace con su canal y sin turno, y su devolución deja el turno igual', async () => {
    const turno = await prisma.shift.create({
      data: { venueId: m.venueId, staffId: m.owner, startTime: new Date(), status: 'OPEN', startingCash: 0, totalSales: 1000 },
    })
    const pago = await ligaPagada([m.ana])
    expect(pago).toMatchObject({ shiftId: null, ecommerceMerchantId: expect.any(String) })
    const { refundId } = await issueRefund({ venueId: m.venueId, paymentId: pago.id, amount: 20_000, reason: 'OTHER', staffId: m.owner })
    expect(await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ type: 'REFUND', shiftId: null })
    expect(await prisma.shift.findUniqueOrThrow({ where: { id: turno.id } })).toEqual(turno)
  })
})

describe('F1 · la espera acotada de la congelación no se queda en la transacción del cobro', () => {
  /** El commit de la terminal con su propia espera de candados (la de `candadoDeIntento`); devuelve la que quedó al final. */
  async function congelarConEspera(pagoId: string): Promise<string> {
    return prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '7s'`)
      await enqueuePaymentCommissionInTx(tx, pagoId)
      const [{ espera }] = await tx.$queryRaw<Array<{ espera: string }>>`SELECT current_setting('lock_timeout') AS espera`
      return espera
    })
  }

  it('congelada bien: la transacción recupera su espera de candados', async () => {
    const pago = await cobro(m, await orden(m, { subtotal: 100 }), 100)
    expect(await congelarConEspera(pago)).toBe('7s')
    const efectos = await prisma.paymentEffect.findMany({ where: { venueId: m.venueId, paymentId: pago, kind: 'COMMISSION' }, take: 10 })
    expect(efectos.map(e => e.lastError)).toEqual([null])
  })

  it('🔴 candado vencido (camino de la terminal): efecto de revisión y la transacción recupera su espera', async () => {
    const pago = await cobro(m, await orden(m, { subtotal: 100 }), 100)
    const fila = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: m.venueId, staffId: m.ana }, select: { id: true } })
    const barrera = await barreraDeFila('StaffVenue', fila.id)
    try {
      expect(await congelarConEspera(pago)).toBe('7s')
    } finally {
      await barrera.soltar()
    }
    const efectos = await prisma.paymentEffect.findMany({ where: { venueId: m.venueId, paymentId: pago, kind: 'COMMISSION' }, take: 10 })
    expect(efectos.map(e => [e.dedupeKey, e.lastError])).toEqual([
      [`commission:${pago}:policy-error:v1`, 'COMMISSION_SNAPSHOT_REQUIRES_REVIEW'],
    ])
  })

  it('el reverso de una devolución también restaura la espera de la transacción', async () => {
    const orderId = await orden(m, { subtotal: 100 })
    const pago = await cobro(m, orderId, 100)
    await planear(pago)
    const espera = await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '7s'`)
      const refund = await tx.payment.create({
        data: {
          venueId: m.venueId,
          orderId,
          amount: new Prisma.Decimal(-100),
          tipAmount: new Prisma.Decimal(0),
          method: 'CASH',
          status: 'COMPLETED',
          type: 'REFUND',
          processedById: m.owner,
          feePercentage: 0,
          feeAmount: new Prisma.Decimal(0),
          netAmount: new Prisma.Decimal(-100),
          processorData: { originalPaymentId: pago },
        },
      })
      await enqueueRefundPaymentEffectsInTx(tx, refund.id, pago)
      const [{ espera }] = await tx.$queryRaw<Array<{ espera: string }>>`SELECT current_setting('lock_timeout') AS espera`
      return espera
    })
    expect(espera).toBe('7s')
    await procesarEfectos(m)
    expect(await netoVivo({ venueId: m.venueId, orderId })).toBe('0.00')
  })
})
