/**
 * hz:126035cb:D21: Stripe agotó sus intentos y canceló la suscripción de una función suelta, con su factura abierta. Con la base de verdad y
 * el Stripe en memoria de `hybrid-suelta.stripe.ts`.
 */
import prisma from '@/utils/prismaClient'

jest.mock('@/services/stripe.service', () => jest.requireActual('./hybrid-suelta.stripe').servicio)

import { grantedCapabilityCodes } from '@/services/access/capabilityGrants.service'
import { handleHybridStripeEvent, reconcileHybridPurchase } from '@/services/launchCampaigns/hybridLifecycle.service'
import { COMISIONES, compra, DIA, LEALTAD, type Compra, type Funcion } from './hybrid-suelta.fixture'
import { pedido } from './hybrid-suelta.stripe'

/** El último intento de Stripe: 21 días después de terminar lo pagado. */
async function agotada(funciones: Funcion[] = [COMISIONES], renovacion: 'open' | 'draft' = 'open') {
  const c = await compra(funciones, renovacion, { haceSegundos: 21 * DIA })
  c.sub.status = 'canceled'
  return c
}
/** Cobrada con la suscripción ya cancelada: Stripe no la revive. */
const pagan = (c: Compra) => {
  c.elBancoCobra()
  c.sub.status = 'canceled'
}
const aviso = (c: Compra, type: string) =>
  handleHybridStripeEvent({ type, data: { object: type.startsWith('invoice.') ? c.factura : c.sub } } as any)
const casos = (c: Compra) =>
  prisma.moneyAnomaly.findMany({ where: { venueId: c.venueId }, select: { category: true, stripeEventId: true, amount: true } })
const fines = (c: Compra) => prisma.activityLog.count({ where: { venueId: c.venueId, action: 'HYBRID_ACCESS_ENDED' } })

/** Terminada: nada vivo, nada que se pueda pagar y un solo rastro. */
async function termino(c: Compra, factura: 'void' | 'paid') {
  expect(c.factura.status).toBe(factura)
  expect((await c.contratos()).every(k => k.endedAt)).toBe(true)
  expect(await grantedCapabilityCodes(c.venueId)).toEqual([])
  expect(await fines(c)).toBe(1)
  expect(await casos(c)).toEqual(
    factura === 'void'
      ? []
      : [
          {
            category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
            stripeEventId: `factura-pagada-sin-entregar:${c.factura.id}`,
            amount: expect.objectContaining({}),
          },
        ],
  )
  if (factura === 'paid') expect(Number((await casos(c))[0].amount)).toBe(c.factura.total / 100)
}

describe('Stripe canceló la suscripción sin poder cobrar', () => {
  it.each([
    ['una función', [COMISIONES], 'open'],
    ['dos juntas', [COMISIONES, LEALTAD], 'open'],
    ['con la factura todavía en borrador', [COMISIONES], 'draft'],
  ] as const)('su factura se anula y no se puede pagar · %s', async (_caso, funciones, renovacion) => {
    const c = await agotada([...funciones], renovacion)
    await aviso(c, 'customer.subscription.deleted')
    await termino(c, 'void')
  })

  it('una sola lectura de sus facturas, y ninguna cuando ya terminó', async () => {
    const c = await agotada()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await aviso(c, 'customer.subscription.deleted')
    await aviso(c, 'invoice.voided')
    expect(pedido.llamadas.filter(l => l === 'listar facturas')).toHaveLength(1)
    await termino(c, 'void')
  })
})

describe('Stripe no contesta', () => {
  const LLAMADAS = 5
  it(`cerrarla son ${LLAMADAS} llamadas (si cambia, los cortes de abajo ya no las cubren todas)`, async () => {
    const c = await agotada()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(pedido.llamadas).toHaveLength(LLAMADAS)
  })

  it.each([...Array.from({ length: LLAMADAS }, (_, i): [number, boolean] => [i + 1, false]), [LLAMADAS, true]] as [number, boolean][])(
    'se cae en la llamada %i (hecha en Stripe: %s): el acceso ya se acabó solo y la vuelta siguiente termina',
    async (en, hecha) => {
      const c = await agotada()
      pedido.falla = { en, hecha }
      await expect(reconcileHybridPurchase(c.venueId, c.purchaseId)).rejects.toThrow('connection to Stripe')
      expect((await c.contratos())[0].endedAt).toBeNull()
      expect(await grantedCapabilityCodes(c.venueId)).toEqual([])
      pedido.falla = null
      await reconcileHybridPurchase(c.venueId, c.purchaseId)
      await termino(c, 'void')
    },
  )
})

describe('la pagó en ese momento', () => {
  it.each([
    ['primero llega el aviso del pago', ['invoice.payment_succeeded', 'customer.subscription.deleted']],
    ['primero llega el de la cancelación', ['customer.subscription.deleted', 'invoice.payment_succeeded']],
  ])('justo antes: no se anula y queda un solo caso por lo cobrado · %s', async (_caso, avisos) => {
    const c = await agotada()
    pagan(c)
    for (const a of [...avisos, ...avisos]) await aviso(c, a)
    await termino(c, 'paid')
  })

  it('entre leer sus facturas y anularla', async () => {
    const c = await agotada()
    pedido.alTerminar['listar facturas'] = () => {
      pedido.alTerminar = {}
      pagan(c)
    }
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await termino(c, 'paid')
  })

  it.each(['void', 'paid'] as const)('el banco todavía procesa: espera, sin acceso, y al final queda «%s»', async final => {
    const c = await agotada()
    c.factura.enProceso = true
    await expect(reconcileHybridPurchase(c.venueId, c.purchaseId)).resolves.toMatchObject({ status: 'RENEWAL_PENDING' })
    expect((await c.contratos())[0].endedAt).toBeNull()
    expect(await grantedCapabilityCodes(c.venueId)).toEqual([])
    c.factura.enProceso = false
    if (final === 'paid') pagan(c)
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await termino(c, final)
  })

  // Lo que hace hoy, a propósito: un caso de más se cierra «Explicado»; uno que falta es dinero perdido.
  it('la pagó y ya se le devolvió completa antes de entregarse: igual queda su caso', async () => {
    const c = await agotada()
    pagan(c)
    c.factura.devuelto = c.factura.total
    await aviso(c, 'customer.subscription.deleted')
    await termino(c, 'paid')
  })

  it('una que terminó antes de este arreglo, con su factura abierta, y la pagan hoy: queda su caso', async () => {
    const c = await agotada()
    await prisma.hybridContract.updateMany({ where: { purchaseId: c.purchaseId }, data: { endedAt: new Date() } })
    await prisma.activityLog.create({ data: { venueId: c.venueId, action: 'HYBRID_ACCESS_ENDED' } })
    pagan(c)
    await aviso(c, 'invoice.payment_succeeded')
    await aviso(c, 'invoice.payment_succeeded')
    await termino(c, 'paid')
  })
})

describe('lo que no cambia', () => {
  it('terminó con todo pagado (la dueña la canceló antes): sin caso y sin anular nada', async () => {
    const c = await compra([COMISIONES], 'ninguna')
    c.renueva('paid')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    c.sub.status = 'canceled'
    pedido.llamadas.length = 0
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(pedido.llamadas.filter(l => l === 'listar facturas')).toHaveLength(1)
    expect(pedido.llamadas).not.toContain('anular')
    expect((await c.contratos()).every(k => k.endedAt)).toBe(true)
    expect(await casos(c)).toEqual([])
  })
})
