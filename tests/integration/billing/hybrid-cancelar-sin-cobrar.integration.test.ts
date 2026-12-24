/**
 * hz:126035cb:D19: cancelar una función suelta cuya renovación no se cobró. Con la base de verdad y el Stripe en memoria de
 * `hybrid-suelta.stripe.ts`.
 */
import prisma from '@/utils/prismaClient'

jest.mock('@/services/stripe.service', () => jest.requireActual('./hybrid-suelta.stripe').servicio)

import { grantedCapabilityCodes } from '@/services/access/capabilityGrants.service'
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { handleHybridStripeEvent, reconcileHybridBatch, reconcileHybridPurchase } from '@/services/launchCampaigns/hybridLifecycle.service'
import { cancelHybridContract, getHybridContract, listHybridContracts } from '@/services/launchCampaigns/hybridManagement.service'
import { cerrarLaSuscripcion } from '@/services/planesLibres/barrido.service'
import { cancelar, COMISIONES, compra, DIA, juntas, LEALTAD, staffId, type Compra, type Funcion } from './hybrid-suelta.fixture'
import { calendarios, cargos, pedido } from './hybrid-suelta.stripe'

/** Lo que tiene que quedar siempre que el banco NO cobró: nada vivo, nada por cobrar y un solo rastro por función. */
async function quedoCancelada(c: Compra) {
  expect(c.sub.status).toBe('canceled')
  expect(c.factura.status).toBe('void')
  expect(cargos).toEqual([])
  const contratos = await c.contratos()
  expect(contratos.every(k => k.endedAt)).toBe(true)
  expect(await grantedCapabilityCodes(c.venueId)).toEqual([])
  const bajas = await c.bajas()
  expect(bajas.map(b => b.entityId).sort()).toEqual([...c.ids].sort())
  for (const b of bajas)
    expect(b).toMatchObject({
      staffId,
      entity: 'HybridContract',
      data: { voidedInvoiceId: c.factura.id, featureCodes: [expect.any(String)] },
    })
  expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: c.sub.id })])
}
/** Lo que tiene que quedar siempre que el banco SÍ cobró: conserva el mes que pagó y Stripe no le vuelve a cobrar nada. */
async function conservaSuMes(c: Compra) {
  expect(c.sub.status).toBe('active')
  expect(cargos).toEqual([c.factura.id])
  for (const k of await c.contratos()) expect(k).toMatchObject({ endedAt: null, cancelAt: c.finSiguiente, paidThrough: c.finSiguiente })
  expect((await grantedCapabilityCodes(c.venueId)).length).toBe(c.ids.length)
  expect(c.cobroSiguiente()).toEqual([])
  expect((await c.bajas()).map(b => b.entityId).sort()).toEqual([...c.ids].sort())
  expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: null })])
}

describe('la dueña cancela una función cuya renovación rechazó el banco', () => {
  it.each(['open', 'draft'] as const)('una función, con su factura en «%s»: se anula, se cancela y se quita', async estado => {
    const c = await compra([COMISIONES], estado)
    const antes = Date.now()
    const r = await cancelar(c, 0, { reason: 'TOO_EXPENSIVE', comment: 'Muy cara' })
    expect(r).toMatchObject({ contractId: c.ids[0], revision: 1 })
    expect(new Date(r.cancelAt).getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(new Date(r.cancelAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    await quedoCancelada(c)
    expect((await c.bajas())[0].data).toMatchObject({ reason: 'TOO_EXPENSIVE', comment: 'Muy cara', featureCodes: ['COMMISSIONS'] })
  })

  it('dos juntas: sin confirmar la lista no se toca nada y se dicen sus nombres; confirmada, se quitan las dos', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_CANCEL_TOGETHER',
      message: 'Comisiones y Lealtad se cobran juntas y se cancelan juntas. Recarga la página y cancélalas en «Tus contratos».',
    })
    await expect(cancelar(c, 0, { alsoCancelContractIds: [c.ids[0]] })).rejects.toMatchObject({ code: 'HYBRID_CANCEL_TOGETHER' })
    expect(pedido.llamadas).toEqual([])
    expect(await c.pasos()).toEqual([])
    await cancelar(c, 0, juntas(c))
    await quedoCancelada(c)
  })

  it('lo que ve antes de tocar: cuál no se ha cobrado y con quién se cancela', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({
      unpaidRenewal: { cancelsWith: [{ id: c.ids[1], name: 'Lealtad' }] },
    })
    const { items } = await listHybridContracts(c.venueId, {})
    expect(items.map(i => i.unpaidRenewal?.cancelsWith.map(o => o.name)).sort()).toEqual([['Comisiones'], ['Lealtad']])
    const vigente = await compra([COMISIONES], 'vigente')
    expect(await getHybridContract(vigente.venueId, vigente.ids[0])).toMatchObject({ unpaidRenewal: null })
  })
})

describe('el banco sí cobró', () => {
  it.each([
    ['una función', [COMISIONES]],
    ['dos juntas: las dos dejan de renovarse', [COMISIONES, LEALTAD]],
  ])('justo antes, y el aviso no ha llegado · %s', async (_caso, funciones) => {
    const c = await compra(funciones, 'paid')
    await expect(cancelar(c, 0, juntas(c))).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    await conservaSuMes(c)
  })

  it('en medio del cierre, entre leer sus facturas y anularlas', async () => {
    const c = await compra([COMISIONES])
    pedido.alTerminar['listar facturas'] = () => {
      pedido.alTerminar = {}
      c.elBancoCobra()
    }
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    await conservaSuMes(c)
  })

  it('en medio del cierre, y el conciliador ya lo entregó: no se cancela un mes pagado', async () => {
    const c = await compra([COMISIONES])
    // Justo después de que el cierre leyó hasta cuándo estaba pagado y antes de que lea qué facturas ya se entregaron.
    const periodos = prisma.hybridPaymentPeriod.findMany.bind(prisma.hybridPaymentPeriod)
    const espia = jest.spyOn(prisma.hybridPaymentPeriod, 'findMany').mockImplementationOnce((async (args: any) => {
      c.elBancoCobra()
      await reconcileHybridInvoice(c.venueId, c.purchaseId, c.factura.id)
      return periodos(args)
    }) as any)
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    expect(espia).toHaveBeenCalled()
    espia.mockRestore()
    await conservaSuMes(c)
  })

  it('el cierre con el mes ya entregado: sin `hasta` lo daba por cerrado; con él, contesta que se entregó', async () => {
    const c = await compra([COMISIONES], 'paid')
    await reconcileHybridInvoice(c.venueId, c.purchaseId, c.factura.id)
    const h = { id: c.ids[0], purchaseId: c.purchaseId, stripeSubscriptionId: c.sub.id }
    await expect(cerrarLaSuscripcion(c.venueId, h, c.fin)).resolves.toBe('ENTREGADA')
    expect(c.sub.status).toBe('active')
  })

  it('y ya se le devolvió: no hay mes que conservar, se cancela', async () => {
    const c = await compra([COMISIONES], 'paid')
    c.factura.devuelto = c.factura.total
    const r = await cancelar(c)
    expect(new Date(r.cancelAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    expect(c.sub.status).toBe('canceled')
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
    // No se anuló ninguna factura: la bitácora no lo dice.
    expect((await c.bajas())[0].data).not.toHaveProperty('voidedInvoiceId')
  })
})

describe('el banco todavía procesa', () => {
  it('se le pide esperar, no se toca nada y nadie la cancela después por su cuenta', async () => {
    const c = await compra([COMISIONES])
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_RENEWAL_PROCESSING',
      message: 'El banco todavía está procesando tu pago. No cancelamos nada: espera unos minutos y vuelve a intentarlo.',
    })
    expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: null })])
    // El banco cobra, llega el aviso, y al mes siguiente vuelve a fallar: esa intención vieja no cancela nada.
    c.factura.enProceso = false
    c.elBancoCobra()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos())[0]).toMatchObject({ cancelAt: null, endedAt: null, paidThrough: c.finSiguiente })
    expect(c.cobroSiguiente()).toHaveLength(1)
    c.renueva('open')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(c.sub.status).toBe('past_due')
  })

  it('si al final lo rechaza y ella vuelve a tocar, el mismo paso se reabre y termina', async () => {
    const c = await compra([COMISIONES])
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PROCESSING' })
    c.factura.enProceso = false
    await cancelar(c)
    await quedoCancelada(c)
  })
})

describe('se corta a media baja', () => {
  // Cuántas llamadas a Stripe hace una baja completa: se corta en cada una, antes de que llegue y después de hecha.
  const LLAMADAS = 10
  const cortes = Array.from({ length: LLAMADAS }, (_, i) => i + 1).flatMap(en => [
    [en, false],
    [en, true],
  ]) as Array<[number, boolean]>

  it(`la baja más larga son ${LLAMADAS} llamadas a Stripe (si cambia, los cortes de abajo ya no las cubren todas)`, async () => {
    const cuantas: number[] = []
    for (const estado of ['open', 'draft'] as const) {
      const c = await compra([COMISIONES, LEALTAD], estado)
      await cancelar(c, 0, juntas(c))
      cuantas.push(pedido.llamadas.length)
      expect(pedido.llamadas).toContain('anular')
    }
    expect(Math.max(...cuantas)).toBe(LLAMADAS)
  })

  it.each(cortes)('en la llamada %i (¿Stripe la alcanzó a hacer? %s): el conciliador la termina igual', async (en, hecha) => {
    const c = await compra([COMISIONES, LEALTAD], 'draft')
    pedido.falla = { en, hecha }
    const respuesta = await cancelar(c, 0, juntas(c)).then(
      () => 'LISTO',
      e => e.code,
    )
    // Ni un 500 ni un «Listo» con algo pendiente.
    expect(['LISTO', 'HYBRID_PROVIDER_UNKNOWN']).toContain(respuesta)
    if (respuesta === 'LISTO') return quedoCancelada(c)
    pedido.falla = null
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoCancelada(c)
  })

  it.each(cortes)('en la llamada %i (hecha: %s) y el banco cobra antes de retomarla: conserva su mes y no paga otro', async (en, hecha) => {
    const c = await compra([COMISIONES, LEALTAD])
    pedido.falla = { en, hecha }
    const respuesta = await cancelar(c, 0, juntas(c)).then(
      () => 'LISTO',
      e => e.code,
    )
    pedido.falla = null
    if (respuesta === 'LISTO' || c.factura.status !== 'open') {
      // Ya estaba anulada: el banco no puede cobrarla.
      await reconcileHybridPurchase(c.venueId, c.purchaseId)
      return quedoCancelada(c)
    }
    c.elBancoCobra()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await conservaSuMes(c)
  })

  it('el banco cobró y se corta entre la baja de una y la de la otra: «Listo» sólo con las dos', async () => {
    for (let en = 1; en <= 30; en++) {
      const c = await compra([COMISIONES, LEALTAD], 'paid')
      pedido.falla = { en, hecha: false }
      const primera = await cancelar(c, 0, juntas(c)).then(
        () => 'LISTO',
        e => e.code,
      )
      pedido.falla = null
      if (primera !== 'LISTO') {
        expect(primera).toBe('HYBRID_PROVIDER_UNKNOWN')
        // Ella vuelve a tocar la misma, aunque la suya ya haya quedado.
        const segunda = await cancelar(c, 0, juntas(c))
        expect(segunda.cancelAt).toBe(c.finSiguiente.toISOString())
      }
      await conservaSuMes(c)
      if (primera === 'LISTO') return
      cargos.length = 0
    }
    throw new Error('La baja nunca terminó: hay más de 30 llamadas a Stripe')
  })

  it('ella vuelve a tocar en lugar de esperar al conciliador: termina y contesta «Listo»', async () => {
    const c = await compra([COMISIONES])
    pedido.falla = { en: 2, hecha: true }
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_PROVIDER_UNKNOWN',
      message: 'No pudimos confirmar la cancelación. Seguimos intentándolo: revisa «Tus contratos» en unos minutos.',
    })
    pedido.falla = null
    await cancelar(c)
    await quedoCancelada(c)
  })
})

describe('dos veces', () => {
  it('dos toques a la vez dan lo mismo que uno', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    const [a, b] = await Promise.all([cancelar(c, 0, juntas(c)), cancelar(c, 0, juntas(c))])
    expect(a).toEqual(b)
    await quedoCancelada(c)
    expect(pedido.llamadas.filter(l => l === 'cancelar')).toHaveLength(1)
    expect(pedido.llamadas.filter(l => l === 'anular')).toHaveLength(1)
  })

  it('se perdió la respuesta y el panel la repite: la misma respuesta', async () => {
    const c = await compra([COMISIONES])
    const primera = await cancelar(c)
    await expect(cancelar(c)).resolves.toEqual(primera)
    await quedoCancelada(c)
  })

  it('el aviso que Stripe manda al anular llega a media baja: no estorba', async () => {
    const c = await compra([COMISIONES])
    let aviso: Promise<unknown> | undefined
    pedido.alTerminar.anular = () => {
      aviso ??= handleHybridStripeEvent({ type: 'customer.subscription.updated', data: { object: structuredClone(c.sub) } } as any)
    }
    await cancelar(c)
    await expect(aviso).resolves.toBe(true)
    await quedoCancelada(c)
    expect(pedido.llamadas.filter(l => l === 'cancelar')).toHaveLength(1)
  })
})

describe('lo que no cambia', () => {
  it('con el mes pagado y vigente: termina al final de lo pagado, sin pasar por el cierre', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    await expect(cancelar(c)).resolves.toEqual({ contractId: c.ids[0], revision: 2, cancelAt: c.fin.toISOString() })
    expect(await c.pasos()).toEqual([])
    expect(c.cobroSiguiente()).toEqual([c.sub.items.data[1].price.id])
    expect((await c.contratos())[1]).toMatchObject({ cancelAt: null, endedAt: null })
  })

  it('un plan nuevo con la renovación sin cobrar: el mismo 409 de hoy', async () => {
    const c = await compra([COMISIONES])
    await prisma.hybridContract.update({ where: { id: c.ids[0] }, data: { planId: 'PRO' } })
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ unpaidRenewal: null })
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PENDING' })
    expect(await c.pasos()).toEqual([])
  })

  it('una que ya se reemplazó, desde una pestaña vieja: «El contrato cambió», no «Listo»', async () => {
    const c = await compra([COMISIONES])
    // Un intento que se soltó (el banco procesaba) no vuelve suya la terminación de otro.
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PROCESSING' })
    await prisma.hybridContract.update({ where: { id: c.ids[0] }, data: { endedAt: new Date() } })
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_CONTRACT_STALE' })
    await expect(cancelHybridContract(c.venueId, c.ids[0], staffId, { expectedRevision: 9 })).rejects.toMatchObject({
      code: 'HYBRID_CONTRACT_STALE',
    })
  })

  it('una promoción que terminó sola y la otra sin cobrarse: sólo se cancela la que se renovaba, y no pide confirmar la otra', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 1 }, COMISIONES], 'ninguna')
    c.renueva('open', [COMISIONES])
    expect((await c.contratos()).map(k => k.paidThrough)).toEqual([c.fin, c.fin])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ endedAt: null, unpaidRenewal: null })
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({ unpaidRenewal: { cancelsWith: [] } })
    await cancelar(c, 1)
    expect((await c.bajas()).map(b => b.entityId)).toEqual([c.ids[1]])
    expect(c.sub.status).toBe('canceled')
    for (const k of await c.contratos()) expect(k.endedAt).not.toBeNull()
  })

  it('una promoción a la que le quedan meses sí se renueva: se cancela con la otra', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 2 }, COMISIONES])
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({
      unpaidRenewal: { cancelsWith: [{ id: c.ids[0], name: 'Lealtad' }] },
    })
    await cancelar(c, 1, { alsoCancelContractIds: [c.ids[0]] })
    await quedoCancelada(c)
  })

  it('una promoción que terminó sola junto a otra viva: no se da por impaga ni arrastra a la que sí se paga', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 1 }, COMISIONES], 'ninguna')
    const mes = c.renueva('paid', [COMISIONES])
    await reconcileHybridInvoice(c.venueId, c.purchaseId, mes.id)
    expect((await c.contratos()).map(k => k.paidThrough)).toEqual([c.fin, c.finSiguiente])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ endedAt: null, unpaidRenewal: null })
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({ unpaidRenewal: null })
    await expect(cancelar(c, 0)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PENDING' })
    await expect(cancelar(c, 1)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    expect(await c.pasos()).toEqual([])
  })
})

afterEach(() => jest.useRealTimers())
/** Sólo el reloj: los temporizadores siguen de verdad (Prisma y los candados los usan). */
const pasa = (fecha: Date) =>
  jest.useFakeTimers({
    now: fecha.getTime() + 3600_000,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })

describe('una baja normal que se quedó a medias antes del corte', () => {
  /**
   * Con el mes pagado, la baja de una se corta (antes de que Stripe la guarde, o ya guardada y sin que el SERVIDOR lo sepa) y termina lo
   * pagado. Sus llamadas: 1 y 2 leen, 3 crea el calendario, 4 lo lee y 5 lo cambia.
   */
  async function aMedias(funciones: Funcion[], stripeLaGuardo: boolean, i = 0) {
    const c = await compra(funciones, 'vigente')
    pedido.falla = stripeLaGuardo ? { en: 5, hecha: true } : { en: 3, hecha: false }
    await expect(cancelar(c, i)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(pedido.llamadas.at(-1)).toBe(stripeLaGuardo ? 'cambiar calendario' : 'crear calendario')
    pedido.falla = null
    pasa(c.fin)
    return c
  }

  it('una sola, y Stripe ya terminó la suscripción: el conciliador la cierra sin dar vueltas', async () => {
    const c = await aMedias([COMISIONES], true)
    expect(c.cobroSiguiente()).toEqual([])
    Object.assign(c.sub, { status: 'canceled', schedule: null })
    pedido.llamadas.length = 0
    for (let vuelta = 0; vuelta < 2; vuelta++) await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
    expect(pedido.llamadas.length).toBeLessThan(20)
    expect(await c.bajas()).toHaveLength(1)
  })

  it('una sola, sin que Stripe la guardara, y la renovación se rechaza: el conciliador anula el cobro y la cierra', async () => {
    const c = await aMedias([COMISIONES], false)
    const factura = c.renueva('open')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(factura.status).toBe('void')
    expect(c.sub.status).toBe('canceled')
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
  })

  it('una de dos: se termina sólo ésa, como hoy, y la otra sigue por cobrarse', async () => {
    const c = await aMedias([COMISIONES, LEALTAD], true)
    expect(c.cobroSiguiente()).toEqual([c.sub.items.data[1].price.id])
    const factura = c.renueva('open', [LEALTAD])
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    const [comisiones, lealtad] = await c.contratos()
    expect(comisiones).toMatchObject({ cancelAt: c.fin, endedAt: expect.any(Date) })
    expect(lealtad).toMatchObject({ cancelAt: null, endedAt: null })
    expect(factura.status).toBe('open')
    expect(await c.pasos()).toEqual([])
  })

  it('una de dos, y el banco cobró el mes con su aviso perdido: el mes se entrega y la vuelta siguiente termina la baja', async () => {
    const c = await aMedias([COMISIONES, LEALTAD], false)
    const factura = c.renueva('paid')
    await expect(reconcileHybridPurchase(c.venueId, c.purchaseId)).resolves.toMatchObject({ status: 'ACTIVE' })
    for (const k of await c.contratos()) expect(k).toMatchObject({ paidThrough: c.finSiguiente, cancelAt: null, endedAt: null })
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos()).map(k => k.cancelAt)).toEqual([c.finSiguiente, null])
    expect(c.cobroSiguiente()).toEqual([c.sub.items.data[1].price.id])
    expect(factura.status).toBe('paid')
    expect(await c.bajas()).toHaveLength(1)
  })

  it('una de dos, luego cancela las dos y el banco cobró: se dan de baja las dos, primero la que ya iba', async () => {
    const c = await aMedias([COMISIONES, LEALTAD], false, 1)
    const factura = c.renueva('paid')
    await expect(cancelar(c, 0, juntas(c))).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    for (const k of await c.contratos()) expect(k).toMatchObject({ endedAt: null, cancelAt: c.finSiguiente })
    expect(factura.status).toBe('paid')
    expect(c.cobroSiguiente()).toEqual([])
  })
})

// hz:126035cb:D19 (código r2): un paso vale mientras su calendario siga puesto. Pasado el mes, la baja que no quedó vuelve a empezar.
describe('una baja que no quedó y su mes ya se volvió a cobrar', () => {
  const pasosDeLaBaja = (c: Compra) =>
    prisma.hybridBillingOperation.findMany({
      where: {
        purchaseId: c.purchaseId,
        OR: [{ step: { startsWith: 'SCHEDULE_CONFIGURE:' } }, { step: { startsWith: 'SCHEDULE_CANCEL' } }],
      },
      orderBy: { createdAt: 'asc' },
    })
  /** Se corta en esa llamada, Stripe cobra otro mes y su aviso lo entrega. */
  async function otroMes(funciones: Funcion[], falla = { en: 5, hecha: false }, planId?: string) {
    const c = await compra(funciones, 'vigente', { planCotizado: planId })
    if (planId) await prisma.hybridContract.updateMany({ where: { purchaseId: c.purchaseId }, data: { planId } })
    pedido.falla = falla
    await expect(cancelar(c, 0, { reason: 'UNUSED' })).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = null
    pasa(c.fin)
    await reconcileHybridInvoice(c.venueId, c.purchaseId, c.renueva('paid').id)
    pedido.llamadas.length = 0
    return c
  }
  /** Sólo la suya, una vez, con su motivo, al final del mes que ya pagó; y nada a medias. */
  async function quedoUnaSolaVez(c: Compra, fin = c.finSiguiente) {
    const [suya, ...otras] = await c.contratos()
    expect(suya).toMatchObject({ cancelAt: fin, paidThrough: fin, endedAt: null, revision: 2 })
    for (const otra of otras) expect(otra).toMatchObject({ cancelAt: null, endedAt: null, revision: 1 })
    expect(c.cobroSiguiente()).toEqual(c.sub.items.data.slice(1).map((i: any) => i.price.id))
    const bajas = await c.bajas()
    expect(bajas).toHaveLength(1)
    expect(bajas[0]).toMatchObject({ entityId: c.ids[0], data: { reason: 'UNUSED' } })
    expect((await pasosDeLaBaja(c)).filter(p => !p.resultHash)).toEqual([])
  }

  it.each([
    ['una sola, el conciliador', [COMISIONES], false],
    ['una de dos, el conciliador', [COMISIONES, LEALTAD], false],
    ['una de dos, ella vuelve a tocar', [COMISIONES, LEALTAD], true],
  ] as const)('Stripe creó su calendario y no lo cambió: termina en la misma llamada · %s', async (_quien, funciones, ella) => {
    const c = await otroMes([...funciones])
    expect(c.sub.schedule).toBeNull()
    if (ella) await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    else await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c)
    // Los pasos del intento que no quedó siguen ahí, cerrados: son la evidencia.
    expect(await pasosDeLaBaja(c)).toHaveLength(4)
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c)
  })

  it('«Quitar tarjeta» de un plan nuevo, igual', async () => {
    const c = await otroMes([COMISIONES], undefined, 'PRO')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c)
  })

  it('con una promoción su calendario sigue puesto: no se quita hoy lo que acaba de pagar', async () => {
    const promo = (f: Funcion) => ({ ...f, price: 100, soloMeses: 3, luego: f.price })
    const c = await otroMes([promo(COMISIONES), promo(LEALTAD)])
    expect(c.sub.schedule).not.toBeNull()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c)
  })

  it('se perdió la respuesta al crear su calendario y ya pasó la hora de repetirla: también', async () => {
    const c = await otroMes([COMISIONES, LEALTAD], { en: 3, hecha: true })
    pasa(new Date(c.fin.getTime() + 2 * DIA * 1000))
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    // La base fecha el paso nuevo con su propio reloj, no con el movido: de vuelta en el suyo, está recién anotado.
    jest.useRealTimers()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c)
    // Con un intento nuevo, no repitiendo la llave que Stripe ya olvidó: el viejo quedó cerrado sin saber qué calendario le tocaba.
    expect((await pasosDeLaBaja(c)).filter(p => p.resultHash === 'NO_QUEDO')).toMatchObject([{ providerId: null }])
  })

  it('Stripe contestó 500 al cambiar su calendario y lo repite un día: pasado el día se vuelve a empezar', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'ninguna', { haceSegundos: -10 * DIA })
    const enDuda = () => expect(cancelar(c, 0, { reason: 'UNUSED' })).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = { en: 5, hecha: false, con500: true }
    await enDuda()
    pedido.falla = null
    await enDuda()
    expect(await pasosDeLaBaja(c)).toMatchObject([{ resultHash: null }, { resultHash: null }])
    pasa(new Date(Date.now() + DIA * 1000))
    await enDuda()
    // Igual que arriba: el paso nuevo está recién anotado en el reloj de la base.
    jest.useRealTimers()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoUnaSolaVez(c, c.fin)
  })

  it('contestó 500 y sí lo cambió: pasado el día se reconoce por su marca, sin empezar otra', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'ninguna', { haceSegundos: -10 * DIA })
    pedido.falla = { en: 5, hecha: true, con500: true }
    await expect(cancelar(c, 0, { reason: 'UNUSED' })).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = null
    pasa(new Date(Date.now() + DIA * 1000))
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.fin.toISOString() })
    await quedoUnaSolaVez(c, c.fin)
    expect(await pasosDeLaBaja(c)).toHaveLength(2)
  })

  it('mientras no se pueda terminar, el mes se entrega y su causa queda anotada; al terminar se borra', async () => {
    const c = await otroMes([COMISIONES, LEALTAD])
    const visitar = async () => {
      await prisma.hybridPurchase.update({ where: { id: c.purchaseId }, data: { nextAttemptAt: new Date(0) } })
      await reconcileHybridBatch()
      return (await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: c.purchaseId } })).lastIssue
    }
    c.sub.aMano = { discounts: ['di_a_mano'] }
    expect(await visitar()).toBe('HYBRID_CUSTOM_SUBSCRIPTION')
    expect((await grantedCapabilityCodes(c.venueId)).length).toBe(2)
    // No se cerró su intento sin poder empezar otro: la petición sigue anotada.
    expect((await pasosDeLaBaja(c)).every(p => !p.resultHash)).toBe(true)
    delete c.sub.aMano
    expect(await visitar()).toBeNull()
    await quedoUnaSolaVez(c)
  })

  // Volver a empezar: 1 y 2 leen, 3 crea, 4 lee y 5 cambia.
  it.each(
    [1, 2, 3, 4, 5].flatMap((en): [number, boolean][] =>
      en === 3 || en === 5
        ? [
            [en, false],
            [en, true],
          ]
        : [[en, false]],
    ),
  )(
    'al volver a empezar se corta otra vez, en la llamada %i (hecha: %s): la vuelta siguiente la termina una sola vez',
    async (en, hecha) => {
      const c = await otroMes([COMISIONES, LEALTAD])
      pedido.falla = { en, hecha }
      await expect(cancelar(c)).rejects.toThrow()
      expect((await c.contratos())[0].cancelAt).toBeNull()
      pedido.falla = null
      await reconcileHybridPurchase(c.venueId, c.purchaseId)
      await quedoUnaSolaVez(c)
    },
  )

  it('la que sí quedó se reconoce aunque Stripe ya haya soltado su calendario: termina en su fecha, no un mes después', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    pedido.falla = { en: 5, hecha: true }
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = null
    pasa(c.finSiguiente)
    for (let mes = 0; mes < 2; mes++) await reconcileHybridInvoice(c.venueId, c.purchaseId, c.renueva('paid', [LEALTAD]).id)
    expect(c.sub.schedule).toBeNull()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    const [comisiones, lealtad] = await c.contratos()
    expect(comisiones).toMatchObject({ cancelAt: c.fin, endedAt: expect.any(Date) })
    expect(lealtad).toMatchObject({ cancelAt: null, endedAt: null })
    expect(await c.bajas()).toHaveLength(1)
    expect(await pasosDeLaBaja(c)).toHaveLength(2)
  })

  it('una de dos que no quedó, y ahora el banco rechazó el mes: se cancelan juntas, como cualquiera sin cobrar', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    pedido.falla = { en: 5, hecha: false }
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = null
    pasa(c.fin)
    const factura = c.renueva('open')
    await cancelar(c, 0, juntas(c))
    expect(factura.status).toBe('void')
    expect(c.sub.status).toBe('canceled')
    for (const k of await c.contratos()) expect(k.endedAt).toBeInstanceOf(Date)
  })
})

// Medido en Stripe de prueba (24-dic): terminadas sus fases, suelta el calendario; el de la siguiente baja es otro.
describe('Stripe ya soltó el calendario anterior', () => {
  const AJUSTE = {
    code: 'HYBRID_CUSTOM_SUBSCRIPTION',
    message: 'Tu suscripción tiene un ajuste especial. Escríbenos y la cancelamos contigo.',
  }
  /** Comprada con un mes a $100 y luego a $230: ya corre el tercero, pagado y entregado. */
  async function terminadaLaPromocion() {
    const c = await compra([{ ...COMISIONES, price: 100, soloMeses: 1, luego: 230 }], 'ninguna', { haceSegundos: 40 * DIA })
    const meses = [c.renueva('paid'), c.renueva('paid')]
    expect(meses.map(f => f.total)).toEqual([23000, 23000])
    for (const f of meses) await reconcileHybridInvoice(c.venueId, c.purchaseId, f.id)
    expect(c.sub.schedule).toBeNull()
    return c
  }
  /** Conserva lo que ya pagó y Stripe no le vuelve a cobrar. */
  async function seCancela(c: Compra) {
    const hasta = (await c.contratos())[0].paidThrough!
    expect(hasta.getTime()).toBeGreaterThan(Date.now())
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: hasta.toISOString() })
    expect((await c.contratos())[0]).toMatchObject({ cancelAt: hasta, endedAt: null })
    expect(c.cobroSiguiente()).toEqual([])
  }

  // «Quitar tarjeta» de un plan nuevo pasa por la misma baja.
  it.each([null, 'PRO'])('terminada la promoción se puede cancelar (planId %s)', async planId => {
    const c = await terminadaLaPromocion()
    if (planId) await prisma.hybridContract.updateMany({ where: { purchaseId: c.purchaseId }, data: { planId } })
    await seCancela(c)
  })

  it('más de un mes después de cancelar otra de la misma compra, también', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'ninguna', { haceSegundos: 40 * DIA })
    pasa(new Date(c.fin.getTime() - 2 * 3600_000))
    await cancelar(c, 1)
    jest.useRealTimers()
    for (let mes = 0; mes < 2; mes++) await reconcileHybridInvoice(c.venueId, c.purchaseId, c.renueva('paid', [COMISIONES]).id)
    expect(c.sub.schedule).toBeNull()
    await seCancela(c)
  })

  it.each([
    [
      'un precio que no es de sus contratos',
      (c: Compra) => (c.sub.items.data[0].price = { id: 'price_a_mano' }),
      (c: Compra) => (c.sub.items.data[0].price = { id: `${c.sub.id.replace('sub_', 'price_')}_0_luego` }),
    ],
    ['un descuento', (c: Compra) => (c.sub.aMano = { discounts: ['di_a_mano'] }), (c: Compra) => delete c.sub.aMano],
    ['un impuesto', (c: Compra) => (c.sub.aMano = { default_tax_rates: [{ id: 'txr_a_mano' }] }), (c: Compra) => delete c.sub.aMano],
    ['el impuesto automático', (c: Compra) => (c.sub.aMano = { automatic_tax: { enabled: true } }), (c: Compra) => delete c.sub.aMano],
    [
      'un descuento en su renglón',
      (c: Compra) => (c.sub.items.data[0].aMano = { discounts: ['di_a_mano'] }),
      (c: Compra) => delete c.sub.items.data[0].aMano,
    ],
  ])('con %s puesto a mano lo dice antes de tocar nada; quitado, se cancela', async (_que, ponle, quitale) => {
    const c = await terminadaLaPromocion()
    ponle(c)
    pedido.llamadas.length = 0
    await expect(cancelar(c)).rejects.toMatchObject(AJUSTE)
    expect(pedido.llamadas).toEqual(['leer suscripción'])
    expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: { startsWith: 'SCHEDULE_CA' } } })).toBe(0)
    expect((await c.contratos())[0].cancelAt).toBeNull()
    quitale(c)
    await seCancela(c)
  })

  it('la que ya había chocado con un descuento copiado a su calendario: sale sola cuando se lo quitan y pasa el mes', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    pedido.falla = { en: 3, hecha: true }
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    pedido.falla = null
    calendarios.get(c.sub.schedule).phases[0].discounts = [{ coupon: 'a_mano' }]
    await expect(cancelar(c)).rejects.toMatchObject(AJUSTE)
    pasa(c.fin)
    await reconcileHybridInvoice(c.venueId, c.purchaseId, c.renueva('paid').id)
    c.sub.aMano = { discounts: ['di_a_mano'] }
    await expect(cancelar(c)).rejects.toMatchObject(AJUSTE)
    delete c.sub.aMano
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos()).map(k => k.cancelAt)).toEqual([c.finSiguiente, null])
    expect(await c.bajas()).toHaveLength(1)
  })

  it('con el calendario de la promoción todavía puesto se compara contra su recibo: igual se cancela; cambiado a mano, no', async () => {
    const promo = () => compra([{ ...COMISIONES, price: 100, soloMeses: 2, luego: 230 }], 'vigente')
    await seCancela(await promo())
    const c = await promo()
    calendarios.get(c.sub.schedule).phases[1].items[0].price = c.sub.items.data[0].price.id
    await expect(cancelar(c)).rejects.toMatchObject(AJUSTE)
    expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: c.purchaseId, step: { startsWith: 'SCHEDULE_CA' } } })).toBe(0)
  })
})
