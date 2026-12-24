/**
 * Lo pagado antes y soltado a su hora (shake al salir de clase, hz:a5bfc2b4:D1): su edad en la pantalla de cocina cuenta desde que se soltó
 * (`liberadoEn`), no desde que se pagó. Lo demás de `planKitchenTickets` está en `kitchenTicketPlanning.test.ts`.
 */
import { KITCHEN_STALENESS_MS, planKitchenTickets, type KitchenLine } from '@/services/kds/kitchenTicketPlanning'

const AHORA = new Date('2026-12-22T15:00:00Z')
const hace = (horas: number) => new Date(AHORA.getTime() - horas * 3_600_000)

/** Los renglones que salen de una venta de mostrador, en una pantalla prendida desde `pantalla`. */
const salen = (renglon: Partial<KitchenLine>, o: { liberadoEn?: Date; pantalla?: Date; yaMandadas?: number } = {}) =>
  planKitchenTickets({
    order: { id: 'cuenta', externalId: 'guardado:1', tableId: null },
    lines: [
      {
        id: 'shake',
        productId: 'p',
        categoryId: null,
        productStationId: null,
        categoryStationId: null,
        productName: 'Shake',
        quantity: 1,
        modifiers: [],
        notes: null,
        externalId: null,
        sentToKitchenAt: null,
        createdAt: hace(20),
        ...renglon,
      },
    ],
    sentUnits: new Map(o.yaMandadas ? [['shake', o.yaMandadas]] : []),
    routing: { defaultStationId: 'barra', activeStationIds: new Set(['barra']) },
    screens: [{ id: 'barra', since: o.pantalla ?? hace(48) }],
    stampedAt: AHORA,
    soloSinEnviar: false,
    liberadoEn: o.liberadoEn,
  }).flatMap(p => p.lines.map(l => l.id))

describe('planKitchenTickets · liberadoEn', () => {
  it('pagado hace 20 h y soltado ahora: sale; sin soltar (como hoy), ya caducó', () => {
    expect(salen({}, { liberadoEn: AHORA })).toEqual(['shake'])
    expect(salen({})).toEqual([])
  })

  it('la pantalla se prendió después de pagar: sale si ya estaba prendida al soltarlo; si se prendió después, no', () => {
    const deHoy = { createdAt: hace(3) }
    expect(salen(deHoy, { liberadoEn: AHORA, pantalla: hace(1) })).toEqual(['shake'])
    expect(salen(deHoy, { liberadoEn: hace(2), pantalla: hace(1) })).toEqual([])
  })

  it('soltado hace más de 12 h: también caduca', () => {
    const doce = AHORA.getTime() - KITCHEN_STALENESS_MS
    expect(salen({}, { liberadoEn: new Date(doce) })).toEqual(['shake'])
    expect(salen({}, { liberadoEn: new Date(doce - 1) })).toEqual([])
  })

  it('manda la más nueva de las dos: lo agregado después de soltarlo tiene su propia edad', () => {
    expect(salen({ createdAt: AHORA }, { liberadoEn: hace(13) })).toEqual(['shake'])
  })

  it('el renglón que ya se había mandado conserva su edad: soltar el pedido no lo revive', () => {
    const mandado = { quantity: 2, sentToKitchenAt: hace(13) }
    expect(salen(mandado, { liberadoEn: AHORA, yaMandadas: 1 })).toEqual([])
    expect(salen({ ...mandado, sentToKitchenAt: hace(1) }, { liberadoEn: AHORA, yaMandadas: 1 })).toEqual(['shake'])
  })
})
