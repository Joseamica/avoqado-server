/**
 * hz:126035cb:D20: a una función comprada aparte ya no se le apaga el acceso mientras Stripe cobra su renovación (~1 h), y si el banco la
 * rechaza la conserva 3 días y recibe su correo. Con Postgres de verdad (las concesiones, su trigger y sus candados) y Stripe en memoria.
 */
const mockStripe = jest.requireActual('./hybrid-suelta.stripe')
jest.mock('@/services/stripe.service', () => mockStripe.servicio)
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))

import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { avisarSiStripeLaRechazo, reconcileHybridPurchase, reconcileHybridBatch } from '@/services/launchCampaigns/hybridLifecycle.service'
import { getHybridContract } from '@/services/launchCampaigns/hybridManagement.service'
import { avisarRenovacionFallida, reintentarAvisosPendientes } from '@/services/planesLibres/avisosDelPlan.service'
import { handleStripeWebhookEvent } from '@/services/stripe.webhook.service'
import { cancelar, COMISIONES, compra, DIA, juntas, LEALTAD, type Compra } from './hybrid-suelta.fixture'
import { facturas, pedido } from './hybrid-suelta.stripe'

const TRES_DIAS = 3 * DIA * 1000
const mas3 = (d: Date) => new Date(d.getTime() + TRES_DIAS)
let envio: jest.SpyInstance

beforeEach(async () => {
  // Lo que dejó la prueba anterior no se vuelve a visitar.
  await prisma.hybridPurchase.updateMany({ data: { nextAttemptAt: new Date(Date.now() + 86400000) } })
  await prisma.avisoDelPlan.updateMany({ where: { estado: 'PENDIENTE' }, data: { estado: 'DESCARTADO' } })
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'duena@example.test',
    locale: 'es',
    venueName: 'Negocio de prueba',
  })
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
})
afterEach(() => envio.mockRestore())

const entregar = (c: Compra, factura: string = c.sub.latest_invoice) => reconcileHybridInvoice(c.venueId, c.purchaseId, factura)
const primera = (c: Compra) => `in_${c.sub.id.slice(4)}_${c.fin.getTime() / 1000 - 31 * DIA}`
/** Las concesiones de una función, de la más vieja a la más nueva. */
const concesiones = (c: Compra, code = 'COMMISSIONS') =>
  prisma.capabilityGrant.findMany({
    where: { venueId: c.venueId, featureCode: code },
    select: { startsAt: true, endsAt: true, revokedAt: true },
    orderBy: { startsAt: 'asc' },
  })
const fines = async (c: Compra, code?: string) => (await concesiones(c, code)).map(g => g.endsAt)
const puede = (c: Compra, code = 'COMMISSIONS') => venueHasFeatureAccess(c.venueId, code)
const sinCobrar = async (c: Compra, i = 0) => (await getHybridContract(c.venueId, c.ids[i])).unpaidRenewal
const avisos = (c: Compra) =>
  prisma.avisoDelPlan.findMany({
    where: { venueId: c.venueId },
    select: { tipo: true, paraFecha: true, estado: true },
    orderBy: { paraFecha: 'asc' },
  })
const correos = () => envio.mock.calls.map(([m]) => m)
/** El aviso de Stripe del rechazo, en la forma de hoy (`parent`) o en la de su endpoint de planes (2020-03-02). */
const avisoDeStripe = (c: Compra, vieja = false) => {
  const f = structuredClone(facturas.get(c.sub.latest_invoice))
  if (vieja) {
    const { subscription, metadata } = f.parent.subscription_details
    Object.assign(f, { subscription, subscription_details: { metadata }, parent: undefined })
    f.lines.data = f.lines.data.map(({ parent, ...l }: any) => ({ ...l, ...parent.subscription_item_details }))
  }
  return handleStripeWebhookEvent({
    id: `evt_${c.purchaseId}_${vieja}_${Math.random()}`,
    type: 'invoice.payment_failed',
    data: { object: f },
  } as never)
}

describe('el acceso mientras se cobra la renovación', () => {
  it('Stripe todavía no la cobra: la función sigue prendida; al cobrarse, un mes empieza donde acabó el otro', async () => {
    const c = await compra([COMISIONES], 'draft')
    expect(await puede(c)).toBe(true)
    expect(await fines(c)).toEqual([mas3(c.fin)])
    Object.assign(c.factura, { status: 'paid', amount_paid: c.factura.total, amount_remaining: 0 })
    await entregar(c)
    const [uno, dos] = await concesiones(c)
    expect(uno.endsAt).toEqual(c.fin)
    expect(dos).toMatchObject({ startsAt: c.fin, endsAt: mas3(c.finSiguiente) })
    expect(await puede(c)).toBe(true)
  })

  it('rechazada: la conserva 3 días y «Tus contratos» dice hasta cuándo; el día 3 se apaga sola', async () => {
    const c = await compra([COMISIONES])
    expect(await puede(c)).toBe(true)
    expect(await sinCobrar(c)).toEqual({ cancelsWith: [], accessUntil: mas3(c.fin) })
    const vencida = await compra([COMISIONES], 'open', { haceSegundos: 3 * DIA + 1 })
    expect(await puede(vencida)).toBe(false)
    expect(await sinCobrar(vencida)).toEqual({ cancelsWith: [], accessUntil: null })
  })

  it('la base acepta sus 3 días y ni un segundo más', async () => {
    const c = await compra([COMISIONES])
    const mover = (endsAt: Date) => prisma.capabilityGrant.updateMany({ where: { venueId: c.venueId }, data: { endsAt } })
    await expect(mover(new Date(mas3(c.fin).getTime() + 1000))).rejects.toThrow('CapabilityGrant paid origin mismatch')
    expect((await mover(mas3(c.fin))).count).toBe(1)
  })

  it('paga con un día de atraso: sin hueco, y el mes nuevo trae sus propios 3 días', async () => {
    const c = await compra([COMISIONES], 'open', { haceSegundos: DIA })
    c.elBancoCobra()
    await entregar(c)
    expect(await fines(c)).toEqual([c.fin, mas3(c.finSiguiente)])
  })

  it('la factura del mes anterior que se entrega después de la nueva no gana días', async () => {
    const c = await compra([COMISIONES], 'paid')
    await entregar(c)
    await prisma.capabilityGrant.deleteMany({ where: { venueId: c.venueId, startsAt: { lt: c.fin } } })
    await prisma.hybridPaymentPeriod.deleteMany({ where: { venueId: c.venueId, stripeInvoiceId: primera(c) } })
    await entregar(c, primera(c))
    expect(await fines(c)).toEqual([c.fin, mas3(c.finSiguiente)])
  })
})

describe('quien ya no espera otra renovación no gana días', () => {
  it('canceló con su mes al corriente: su acceso termina con lo pagado, exacto', async () => {
    const c = await compra([COMISIONES], 'vigente')
    expect(await fines(c)).toEqual([mas3(c.fin)])
    await cancelar(c)
    expect(await fines(c)).toEqual([c.fin])
  })

  it('una de dos: sólo la que canceló pierde sus 3 días', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    await cancelar(c)
    expect(await fines(c)).toEqual([c.fin])
    expect(await fines(c, 'LOYALTY_PROGRAM')).toEqual([mas3(c.fin)])
  })

  it('canceló durante los 3 días: se apaga en el acto', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    expect(await puede(c)).toBe(true)
    await cancelar(c, 0, juntas(c))
    expect([await puede(c), await puede(c, 'LOYALTY_PROGRAM')]).toEqual([false, false])
  })

  it('canceló y el banco ya había cobrado: conserva ese mes, exacto', async () => {
    const c = await compra([COMISIONES], 'paid')
    await cancelar(c)
    expect(await fines(c)).toEqual([c.fin, c.finSiguiente])
  })

  it('su baja quedó guardada en Stripe y la base no lo supo: el mes que empieza sin ella le quita los días que tenía', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    // La respuesta del último cambio del calendario se pierde.
    pedido.alTerminar = {
      'cambiar calendario': () => {
        throw Object.assign(new Error('se cortó'), { type: 'StripeConnectionError' })
      },
    }
    await expect(cancelar(c)).rejects.toBeTruthy()
    pedido.alTerminar = {}
    expect(await fines(c)).toEqual([mas3(c.fin)])
    const factura = c.renueva('paid', [LEALTAD])
    await entregar(c, factura.id)
    expect(await fines(c)).toEqual([c.fin])
    expect(await fines(c, 'LOYALTY_PROGRAM')).toEqual([c.fin, mas3(c.finSiguiente)])
  })

  it('una promoción que termina sola, comprada sola: se apaga con lo pagado y no se le pide nada', async () => {
    const c = await compra([{ ...COMISIONES, soloMeses: 1 }], 'ninguna')
    expect(await fines(c)).toEqual([c.fin])
    expect(await puede(c)).toBe(false)
    expect(await sinCobrar(c)).toBeNull()
  })

  it.each(['open', 'paid'] as const)(
    'la promoción acompañada termina sola; la otra, con la renovación %s, conserva los suyos',
    async renovacion => {
      const c = await compra([{ ...COMISIONES, soloMeses: 1 }, LEALTAD], 'vigente')
      expect(await fines(c)).toEqual([c.fin])
      expect(await fines(c, 'LOYALTY_PROGRAM')).toEqual([mas3(c.fin)])
      const factura = c.renueva(renovacion, [LEALTAD])
      if (renovacion === 'paid') await entregar(c, factura.id)
      expect(await fines(c)).toEqual([c.fin])
      expect(await fines(c, 'LOYALTY_PROGRAM')).toEqual(renovacion === 'paid' ? [c.fin, mas3(c.finSiguiente)] : [mas3(c.fin)])
    },
  )
})

describe('lo que entra y lo que sale con el mes', () => {
  it('cambió de función para el mes siguiente: la vieja termina cuando empieza la nueva, nunca las dos', async () => {
    const c = await compra([COMISIONES], 'vigente')
    // El cambio que deja programado «Cambiar funciones» (`scheduleHybridSelection`), sobre un contrato de una sola función.
    await prisma.hybridContract.update({
      where: { id: c.ids[0] },
      data: { pendingFeatureCodes: ['LOYALTY_PROGRAM'], pendingEffectiveAt: c.fin },
    })
    await entregar(c, c.renueva('paid').id)
    expect(await fines(c)).toEqual([c.fin])
    expect(await fines(c, 'LOYALTY_PROGRAM')).toEqual([mas3(c.finSiguiente)])
  })

  it('le devuelven el mes nuevo: se apaga; el anterior no la deja prendida 3 días', async () => {
    const c = await compra([COMISIONES], 'paid')
    await entregar(c)
    c.factura.devuelto = c.factura.total
    await entregar(c)
    expect(await puede(c)).toBe(false)
    expect(await fines(c)).toEqual([c.fin, mas3(c.finSiguiente)])
  })

  it('se lo devuelven antes de que llegue a entregarse: tampoco', async () => {
    const c = await compra([COMISIONES], 'paid')
    c.factura.devuelto = c.factura.total
    await entregar(c)
    expect(await puede(c)).toBe(false)
  })

  it('disputa del mes nuevo, y la gana: vuelve con su misma fecha, y el anterior sigue recortado', async () => {
    const c = await compra([COMISIONES], 'paid')
    await entregar(c)
    c.factura.disputada = 'needs_response'
    await entregar(c)
    expect(await puede(c)).toBe(false)
    expect(await sinCobrar(c)).toBeNull()
    c.factura.disputada = 'won'
    await entregar(c)
    expect(await puede(c)).toBe(true)
    expect(await fines(c)).toEqual([c.fin, mas3(c.finSiguiente)])
  })

  it('disputa o devolución de un mes VIEJO: el aviso no truena y el mes que corre no se toca', async () => {
    const c = await compra([COMISIONES], 'paid')
    await entregar(c)
    const vieja = facturas.get(primera(c))
    vieja.disputada = 'needs_response'
    await entregar(c, vieja.id)
    expect(await concesiones(c)).toMatchObject([
      { endsAt: c.fin, revokedAt: expect.any(Date) },
      { endsAt: mas3(c.finSiguiente), revokedAt: null },
    ])
    vieja.disputada = 'won'
    await entregar(c, vieja.id)
    expect(await concesiones(c)).toMatchObject([
      { endsAt: c.fin, revokedAt: null },
      { endsAt: mas3(c.finSiguiente), revokedAt: null },
    ])
  })

  it('disputa de un mes, renueva, y luego la gana: vuelve recortado, nunca encima del mes que corre', async () => {
    const c = await compra([COMISIONES], 'paid')
    const vieja = facturas.get(primera(c))
    vieja.disputada = 'needs_response'
    await entregar(c, vieja.id)
    await entregar(c)
    vieja.disputada = 'won'
    await entregar(c, vieja.id)
    expect(await concesiones(c)).toMatchObject([
      { endsAt: c.fin, revokedAt: null },
      { endsAt: mas3(c.finSiguiente), revokedAt: null },
    ])
  })

  it('disputa del mes que acaba de terminar, con la renovación rechazada: ya está apagada, y así lo dice', async () => {
    const c = await compra([COMISIONES])
    facturas.get(primera(c)).disputada = 'needs_response'
    await entregar(c, primera(c))
    expect(await puede(c)).toBe(false)
    expect(await sinCobrar(c)).toEqual({ cancelsWith: [], accessUntil: null })
  })
})

describe('un plan nuevo se queda idéntico', () => {
  /** El mismo contrato con `planId`: así lo guarda un plan nuevo, con sus 3 días de siempre. */
  const comoPlan = async (c: Compra) => {
    await prisma.hybridContract.updateMany({ where: { purchaseId: c.purchaseId }, data: { planId: 'PRO_2' } })
    return concesiones(c)
  }

  it('«Quitar tarjeta» usa la misma baja: sus concesiones no cambian', async () => {
    const c = await compra([COMISIONES], 'vigente')
    const antes = await comoPlan(c)
    await cancelar(c)
    expect((await c.contratos())[0].cancelAt).toEqual(c.fin)
    expect(await concesiones(c)).toEqual(antes)
  })

  it('al renovar, el mes anterior conserva sus 3 días', async () => {
    const c = await compra([COMISIONES], 'paid')
    await comoPlan(c)
    await entregar(c)
    expect(await fines(c)).toEqual([mas3(c.fin), mas3(c.finSiguiente)])
  })
})

describe('el correo del rechazo', () => {
  it.each([
    ['de hoy', false],
    ['vieja del endpoint de planes', true],
  ])('sale una vez aunque Stripe avise dos veces, con la forma %s', async (_, vieja) => {
    const c = await compra([COMISIONES])
    await avisoDeStripe(c, vieja)
    await avisoDeStripe(c, vieja)
    expect(correos()).toHaveLength(1)
    expect(await avisos(c)).toEqual([{ tipo: 'COBRO_FALLIDO_SUELTA', paraFecha: c.fin, estado: 'ENVIADO' }])
    // En cada rechazo se pide que la tarjeta con la que pague quede para el mes siguiente.
    expect(pedido.llamadas.filter(l => l === 'guardar la tarjeta')).toHaveLength(2)
  })

  it('dice qué función, hasta cuándo la conserva y dónde se paga, en la fecha del negocio', async () => {
    const c = await compra([COMISIONES])
    const dia = (d: Date) => {
      const [, m, dd] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(d).split('-')
      return `${Number(dd)}-${['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'][Number(m) - 1]}`
    }
    await avisoDeStripe(c)
    const [{ subject, text }] = correos()
    expect(subject).toBe('No pudimos cobrar tu tarjeta')
    expect(text).toContain(
      `No pudimos cobrar la renovación de Comisiones del ${dia(c.fin)}. La conservas hasta el ${dia(mas3(c.fin))}; si no se cobra antes, ese día se apaga.`,
    )
    expect(text).toContain('Puedes pagar con otra tarjeta en «Tus contratos».')
    expect(text).toMatch(/Ver mis contratos: .*\/settings\/billing\/subscriptions/)
  })

  it('compradas juntas: uno solo, con las dos', async () => {
    const c = await compra([LEALTAD, COMISIONES])
    await avisoDeStripe(c)
    expect(correos()).toHaveLength(1)
    expect(correos()[0].text).toMatch(/la renovación de Comisiones y Lealtad del .* Las conservas hasta .* ese día se apagan\./)
  })

  it('dos compras del mismo negocio que terminan el mismo día mandan los dos', async () => {
    const una = await compra([COMISIONES])
    const otra = await compra([LEALTAD], 'open', { venueId: una.venueId, haceSegundos: 60 })
    await avisoDeStripe(una)
    await avisoDeStripe(otra)
    expect(correos().map(m => m.text.match(/renovación de (\S+)/)[1])).toEqual(['Comisiones', 'Lealtad'])
    expect(new Set(correos().map(m => m.idempotencyKey)).size).toBe(2)
  })

  it('una promoción que terminó sola no se nombra, aunque la otra se haya rechazado', async () => {
    const c = await compra([{ ...COMISIONES, soloMeses: 1 }, LEALTAD])
    await avisoDeStripe(c)
    expect(correos()[0].text).toMatch(/la renovación de Lealtad del .* La conservas/)
  })

  it('el banco sí cobró antes de que saliera: no sale', async () => {
    const c = await compra([COMISIONES])
    c.elBancoCobra()
    await avisarRenovacionFallida(c.sub.id, new Date(), c.fin)
    expect(correos()).toHaveLength(0)
    expect(await avisos(c)).toMatchObject([{ estado: 'DESCARTADO' }])
  })

  it.each(['canceló', 'pasados los 3 días'])('%s: no sale', async caso => {
    const c = await compra([COMISIONES], 'open', caso === 'canceló' ? {} : { haceSegundos: 3 * DIA + 60 })
    if (caso === 'canceló') await cancelar(c)
    await avisarRenovacionFallida(c.sub.id, new Date(), c.fin)
    expect(correos()).toHaveLength(0)
  })

  it('Resend falla: el reintento manda ese mismo, con su misma llave', async () => {
    const c = await compra([COMISIONES])
    envio.mockResolvedValueOnce(false)
    await avisoDeStripe(c)
    expect(await avisos(c)).toMatchObject([{ paraFecha: c.fin, estado: 'PENDIENTE' }])
    await reintentarAvisosPendientes(new Date())
    expect(await avisos(c)).toMatchObject([{ paraFecha: c.fin, estado: 'ENVIADO' }])
    expect(new Set(correos().map(m => m.idempotencyKey)).size).toBe(1)
  })
})

describe('se perdió el aviso de Stripe', () => {
  const visitar = async (c: Compra) => {
    await prisma.hybridPurchase.update({ where: { id: c.purchaseId }, data: { nextAttemptAt: new Date(Date.now() - 1000) } })
    pedido.llamadas.length = 0
    await reconcileHybridBatch()
    return pedido.llamadas.length
  }

  it('sin ningún negocio con planes nuevos, el conciliador manda el correo, una vez y sin leer Stripe de más', async () => {
    await prisma.venue.updateMany({ where: { conContratosNuevos: true }, data: { conContratosNuevos: false } })
    const c = await compra([COMISIONES])
    pedido.llamadas.length = 0
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    const deSiempre = pedido.llamadas.length
    await visitar(c)
    expect(correos()).toHaveLength(1)
    expect(await avisos(c)).toMatchObject([{ tipo: 'COBRO_FALLIDO_SUELTA', estado: 'ENVIADO' }])
    // Ya avisada, cada vuelta lee lo mismo que antes.
    expect(await visitar(c)).toBe(deSiempre)
    expect(correos()).toHaveLength(1)
  })

  it('pasados los 3 días, o si el banco todavía no la intenta: nada, y sin leer Stripe', async () => {
    const c = await compra([COMISIONES], 'open', { haceSegundos: 3 * DIA + 60 })
    pedido.llamadas.length = 0
    expect(await avisarSiStripeLaRechazo(c.venueId, c.purchaseId)).toBe(false)
    expect(pedido.llamadas).toEqual([])
    const sinIntentar = await compra([COMISIONES], 'draft')
    expect(await avisarSiStripeLaRechazo(sinIntentar.venueId, sinIntentar.purchaseId)).toBe(false)
    expect(correos()).toHaveLength(0)
  })
})
