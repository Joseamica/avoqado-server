/**
 * 🔴 DINERO (hz:2eb4740a:D14) · lo ya enviado de una mesa sigue a su cliente: a qué producto guardado se le cambia su descuento y por cuál.
 * Sin base: las filas son las que arma la ronda. Lo que se escribe se prueba en `tests/integration/mobile/grupoEnMesas.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import tabla from '../../../fixtures/descuentoAlCambiarDeCliente.json'
import { filaDelAutomatico } from '@/services/shared/decidirAutomatico'
import { buildItemDiscountRow, filaDeCortesias } from '@/services/shared/discount.service'
import { rebajaDe, rebajaDelAutomaticoCents, type Cantidad, type Rebaja } from '@/services/shared/descuentoSoloEnLaCaja'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
import type { ReglaConAlcance } from '@/services/shared/reglasDeCaja'
import { moverLoEnviadoAlClienteEnTx, queSeMueve } from '@/services/shared/automaticosDelGrupoTx'

type Entrada = Parameters<typeof queSeMueve>[0]
type Renglon = Entrada['renglones'][number]
type Fila = Entrada['filas'][number]
const D = (n: number) => new Prisma.Decimal(n)
const reglas = tabla.reglas as unknown as ReglaConAlcance[]
const HORA_FELIZ = new Date('2026-12-29T00:58:00.000Z') // 18:58 en México
const DESPUES = new Date('2026-12-29T01:03:00.000Z')

/** Un café de $50 ya enviado, sin ningún descuento. */
const cafe = (cambio: object = {}): Renglon =>
  ({
    id: 'r1',
    productId: 'cafe',
    product: { categoryId: 'bebidas' },
    quantity: 1,
    weightQuantity: null,
    unitPrice: D(50),
    total: D(50),
    discountAmount: D(0),
    isCortesia: false,
    orderPromotionId: null,
    areaTicketLineId: null,
    releasedAreaTicketLineId: null,
    giftCardId: null,
    creditPackId: null,
    automaticosQuitados: [],
    agregadoEn: DESPUES,
    sentAt: null,
    createdAt: DESPUES,
    ...cambio,
  }) as unknown as Renglon
const guardada = ({ value, amount, ...fila }: Record<string, any>, grupo: string | null | undefined, cambio: object = {}): Fila =>
  ({
    id: 'f1',
    isComp: false,
    loyaltyTransactionId: null,
    aplicacionId: null,
    taxReduction: D(0),
    usoContado: true,
    discount: grupo === undefined ? null : { customerGroupId: grupo },
    ...fila,
    // Como los devuelve la base.
    value: D(Number(value)),
    amount: D(Number(amount)),
    ...cambio,
  }) as unknown as Fila
/** La fila que la caja puso sola en ese café. `grupo`: el de su descuento hoy; `undefined`, el dueño ya borró el descuento. */
const automatica = (discountId: string, rebaja: Rebaja, pesos: number, grupo: string | null | undefined, cambio: object = {}): Fila =>
  guardada(
    filaDelAutomatico({
      orderId: 'o1',
      itemId: 'r1',
      pesos,
      decision: {
        entra: true,
        discountId: grupo === undefined ? null : discountId,
        name: discountId,
        rebaja,
        sinComprobar: null,
        rastro: { discountId },
      },
    }),
    grupo,
    cambio,
  )
const mover = (renglones: Renglon[], filas: Fila[], grupoId: string | null) =>
  queSeMueve({ renglones, filas, reglas, zona: tabla.zona, grupoId }).map(({ renglon, sale, entra }) => ({
    renglon: renglon.id,
    sale: sale?.id ?? null,
    entra: entra ? [entra.regla.id, entra.pesos] : null,
  }))

type Caso = {
  nombre: string
  hora: string
  renglon: { baseCents: number } & Cantidad
  trae: ({ id: string; grupoId: string | null } & Rebaja) | null
  quitadas: string[]
  grupo: string | null
  queda: string | null
}
describe('la tabla que comparten las cajas, sobre productos guardados', () => {
  it.each((tabla.casos as unknown as Caso[]).map(c => [c.nombre, c] as const))('%s', (_nombre, c) => {
    const { baseCents, piezas, gramos } = c.renglon
    const { id = null, grupoId = null, ...rebaja } = c.trae ?? {}
    const pesos = id ? rebajaDelAutomaticoCents(rebaja as Rebaja, baseCents, c.renglon) / 100 : 0
    const renglon = cafe({
      quantity: piezas,
      weightQuantity: gramos == null ? null : D(gramos / 1000),
      total: D(baseCents / 100),
      discountAmount: D(pesos),
      automaticosQuitados: c.quitadas,
      agregadoEn: new Date(c.hora),
    })
    const filas = id ? [automatica(id, rebaja as Rebaja, pesos, grupoId)] : []
    const cambios = mover([renglon], filas, c.grupo)
    if (c.queda === id) return expect(cambios).toEqual([])
    const regla = reglas.find(r => r.id === c.queda)
    const cents = regla && rebajaDelAutomaticoCents(rebajaDe(regla), baseCents, c.renglon)
    expect(cambios).toEqual([{ renglon: 'r1', sale: id && 'f1', entra: c.queda ? [c.queda, cents! / 100] : null }])
  })
})

describe('de qué grupo es lo que trae', () => {
  it('del grupo que su descuento tiene HOY: el dueño lo pasó de «A» a «B» y eligen a alguien de «B»', () => {
    const conA30 = cafe({ discountAmount: D(15) })
    expect(mover([conA30], [automatica('A30', { value: 30 }, 15, 'B')], 'B')).toEqual([])
    expect(mover([conA30], [automatica('A30', { value: 30 }, 15, 'B')], null)).toEqual([{ renglon: 'r1', sale: 'f1', entra: ['G10', 5] }])
  })

  it('si el dueño ya lo borró cuenta como general y se queda, aunque quiten al cliente', () => {
    expect(mover([cafe({ discountAmount: D(15) })], [automatica('A30', { value: 30 }, 15, undefined)], null)).toEqual([])
  })
})

describe('a qué hora se agregó', () => {
  const conHora = (horas: object) => cafe({ discountAmount: D(15), ...horas })
  const vuelve = (horas: object) => mover([conHora(horas)], [automatica('A30', { value: 30 }, 15, 'A')], null)[0].entra?.[0]
  it.each<[string, object, string]>([
    ['la que dijo la caja', { agregadoEn: HORA_FELIZ, sentAt: DESPUES, createdAt: DESPUES }, 'HF'],
    ['sin ella, cuando se envió', { agregadoEn: null, sentAt: HORA_FELIZ, createdAt: DESPUES }, 'HF'],
    ['sin ninguna, cuando llegó', { agregadoEn: null, sentAt: null, createdAt: DESPUES }, 'G10'],
  ])('%s', (_que, horas, regla) => expect(vuelve(horas)).toBe(regla))
})

describe('🔴 qué producto entra', () => {
  const treinta = [{ renglon: 'r1', sale: null, entra: ['A30', 15] }]
  it('uno sin ninguna rebaja', () => expect(mover([cafe()], [], 'A')).toEqual(treinta))

  it.each<[string, object]>([
    ['un importe libre o un producto ya borrado', { productId: null }],
    ['una cortesía', { isCortesia: true }],
    ['parte de un paquete o un 2x1', { orderPromotionId: 'p1' }],
    ['un vale', { areaTicketLineId: 'v1' }],
    ['un vale que se soltó', { releasedAreaTicketLineId: 'v1' }],
    ['una tarjeta de regalo', { giftCardId: 'g1' }],
    ['un paquete de clases', { creditPackId: 'c1' }],
    ['uno rebajado que ninguna fila explica', { discountAmount: D(5) }],
  ])('no: %s', (_que, cambio) => expect(mover([cafe(cambio)], [], 'A')).toEqual([]))

  const aMano = buildItemDiscountRow({
    orderId: 'o1',
    itemId: 'r1',
    discount: { id: 'd9', type: 'PERCENTAGE', name: 'A mano', value: 10 },
    discountAmountPesos: 5,
    appliedById: 'sv1',
  })
  const dirigido = (id: string, pesos: number, o: Parameters<typeof nuevoRepartoDirigido>[2], cambio: object = {}) => ({
    type: 'PERCENTAGE',
    value: D(10),
    amount: D(pesos),
    appliedToItemIds: [],
    name: id,
    discountId: id,
    reparto: nuevoRepartoDirigido(pesos, { r1: pesos }, o),
    ...cambio,
  })
  it.each<[string, number, Fila[]]>([
    ['rebajado a mano', 5, [guardada(aMano, null)]],
    [
      'la cortesía de la terminal',
      50,
      [guardada(filaDeCortesias({ orderId: 'o1', renglones: [{ id: 'r1', brutoPesos: 50, motivo: 'x' }], appliedById: null }), null)],
    ],
    [
      'el automático de OTRO grupo y además uno a mano',
      20,
      [automatica('A30', { value: 30 }, 15, 'B'), guardada(aMano, null, { id: 'f2' })],
    ],
    ['una parte de una cuenta separada', 0, [guardada(dirigido('d1', 5, { espejo: false }), null, { aplicacionId: 'a1' })]],
    ['el automático de otro grupo, en una parte separada', 15, [automatica('A30', { value: 30 }, 15, 'B', { aplicacionId: 'a1' })]],
    ['el producto gratis de un premio', 0, [guardada(dirigido('d1', 50, { espejo: false, regalo: true }), null)]],
    ['un importe fijo repartido a ese producto', 0, [guardada(dirigido('d1', 5, { espejo: false }, { type: 'FIXED_AMOUNT' }), null)]],
  ])('no: %s', (_que, pesos, filas) => {
    expect(mover([cafe({ discountAmount: D(pesos) })], filas, 'A')).toEqual([])
  })

  const deCategoria = (id: string) => dirigido(id, 5, { espejo: false, ambito: { productos: [], categorias: ['bebidas'] } } as any)
  it('un % de su categoría puesto a mano no lo estorba: cada uno rebaja lo suyo, como en una ronda', () => {
    expect(mover([cafe()], [guardada(deCategoria('d1'), null)], 'A')).toEqual(treinta)
  })
  it('si ese % ES el del grupo, ya lo tiene: no entra otra vez', () => {
    expect(mover([cafe()], [guardada(deCategoria('A30'), 'A')], 'A')).toEqual([])
  })
  it('… y el de todos que traía se queda: elegir al cliente nunca sube el precio', () => {
    const filas = [automatica('G10', { value: 10 }, 5, null), guardada(deCategoria('A30'), 'A', { id: 'f2' })]
    expect(mover([cafe({ discountAmount: D(5) })], filas, 'A')).toEqual([])
  })

  it('cada producto por su lado: el de otro grupo se va, el sin descuento lo recibe y la cortesía ni se mira', () => {
    const filas = [automatica('B15', { value: 15 }, 7.5, 'B')]
    const renglones = [cafe({ discountAmount: D(7.5) }), cafe({ id: 'r2' }), cafe({ id: 'r3', isCortesia: true })]
    expect(mover(renglones, filas, 'A')).toEqual([
      { renglon: 'r1', sale: 'f1', entra: ['A30', 15] },
      { renglon: 'r2', sale: null, entra: ['A30', 15] },
    ])
  })
})

describe('🔴 nada que mover: ninguna escritura', () => {
  /** Sólo sabe leer: cualquier otra cosa que se le pida truena con su nombre. */
  const soloLee = (respuestas: Record<string, unknown>) => {
    const pedidas: string[] = []
    const tx = new Proxy(
      {},
      {
        get: (_t, modelo: string) =>
          new Proxy(
            {},
            {
              get: (_m, metodo: string) => async () => {
                const llave = `${modelo}.${metodo}`
                pedidas.push(llave)
                if (!(llave in respuestas)) throw new Error(`No se esperaba ${llave}`)
                return respuestas[llave]
              },
            },
          ),
      },
    )
    return { tx: tx as any, pedidas }
  }
  const cuenta = (orderDiscounts: Fila[]) => ({ paymentStatus: 'PENDING', orderDiscounts })
  const deGrupo = (id: string | null) => ({ customerGroup: id && { id }, juntadaCon: null })
  const v = (cliente: string | null) => ({ venueId: 'v1', orderId: 'o1', cliente, quien: null })
  const NADA = { puestos: [], quitados: [], seQuedoIgual: null }

  it('ni grupo de quien llega ni descuento de un grupo en la cuenta: sólo dos lecturas', async () => {
    const { tx, pedidas } = soloLee({
      'customer.findFirst': deGrupo(null),
      'order.findFirst': cuenta([automatica('HF', { value: 20 }, 10, null)]),
    })
    expect(await moverLoEnviadoAlClienteEnTx(tx, v('beto'))).toEqual(NADA)
    expect(pedidas).toEqual(['customer.findFirst', 'order.findFirst'])
  })

  it('cerrada, cobrada, importada, en línea o de tarjetas: la lectura ya no la trae', async () => {
    const { tx, pedidas } = soloLee({ 'customer.findFirst': deGrupo('A'), 'order.findFirst': null })
    expect(await moverLoEnviadoAlClienteEnTx(tx, v('lupita'))).toEqual(NADA)
    expect(pedidas).toEqual(['customer.findFirst', 'order.findFirst'])
  })

  it('a otra del mismo grupo: lee y no escribe', async () => {
    const { tx, pedidas } = soloLee({
      'customer.findFirst': deGrupo('A'),
      'order.findFirst': cuenta([automatica('A30', { value: 30 }, 15, 'A')]),
      'orderItem.findMany': [cafe({ discountAmount: D(15) })],
      'discount.findMany': [],
      'venue.findUnique': { timezone: tabla.zona },
    })
    expect(await moverLoEnviadoAlClienteEnTx(tx, v('rosa'))).toEqual(NADA)
    expect(pedidas.every(p => /\.find/.test(p))).toBe(true)
  })
})
