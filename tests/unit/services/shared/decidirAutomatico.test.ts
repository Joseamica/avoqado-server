/**
 * 🔴 DINERO (hz:3d4be3d8:D3) · qué hace el SERVIDOR con el descuento que la caja puso sola en un renglón: una firma nuestra entra SIEMPRE con
 * el nombre y la rebaja (% o monto, hz:2eb4740a:D14) que vio el cliente; lo que hoy ya no cuadra sólo deja rastro. La única que no entra es
 * la que no firmamos.
 */
import { Prisma } from '@prisma/client'

import { firmarReglaDeCaja, type ReglaDeCaja } from '@/security'
import {
  anotarAutomaticosSinComprobarEnTx,
  conHoraDeLaVenta,
  decidirAutomaticos,
  desligarBorradosEnTx,
  filaDelAutomatico,
  grupoDelCliente,
  loQueRecuerda,
  soloDescuentosVivosEnTx,
  type AutoDiscountDelRenglon,
  type DecisionAutomatica,
} from '@/services/shared/decidirAutomatico'
import type { TxConReintento } from '@/utils/serializableRetry'
import { prismaMock } from '@tests/__helpers__/setup'

const ZONA = 'America/Mexico_City' // UTC-6
/** Lunes 28-dic-2026, 12:00 en el negocio. */
const EMITIDA = new Date('2026-12-28T18:00:00.000Z')
/** El mismo día a las 23:00 del negocio. */
const LLEGADA = new Date('2026-12-29T05:00:00.000Z')

const SIN_REBAJA = {
  id: 'd1',
  name: 'Tardes de café',
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
}
const REGLA: ReglaDeCaja = { ...SIN_REBAJA, value: 20 }
/** Cómo está HOY el descuento en la base (como lo regresa Prisma). */
const hoy = (cambio: object = {}) => ({
  id: 'd1',
  name: 'Tardes de café',
  active: true,
  autoApplyInPos: true,
  type: 'PERCENTAGE',
  value: new Prisma.Decimal('20.0000'),
  scope: 'ITEM',
  targetItemIds: ['p1'],
  targetCategoryIds: [],
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
  validFrom: null,
  validUntil: null,
  daysOfWeek: [],
  timeFrom: null,
  timeUntil: null,
  ...cambio,
})
const findMany = prismaMock.discount.findMany as jest.Mock

type Caso = {
  firmada?: Partial<ReglaDeCaja>
  addedAt?: unknown
  emitida?: Date
  llegada?: Date
  venue?: string
  producto?: object
  /** El grupo de hoy del cliente de la venta. */
  grupoId?: string | null
}
async function decidir({ firmada, addedAt, emitida = EMITIDA, llegada = LLEGADA, venue = 'venue-1', producto, grupoId = null }: Caso = {}) {
  const autoDiscount = {
    firma: firmarReglaDeCaja(venue, { ...REGLA, ...firmada }, emitida),
    ...(addedAt === undefined ? {} : { addedAt }),
  } as AutoDiscountDelRenglon
  const renglon = { llave: 'r1', autoDiscount, producto: { id: 'p1', categoryId: 'c1', ...producto } }
  return (await decidirAutomaticos(prismaMock as any, 'venue-1', ZONA, [renglon], llegada, grupoId)).get('r1')!
}

beforeEach(() => findMany.mockReset().mockResolvedValue([hoy()]))

const LIMPIO = { entra: true, discountId: 'd1', name: 'Tardes de café', rebaja: { value: 20 }, sinComprobar: null }

it('firma buena y todo igual: entra con lo firmado, sin rastro', async () => {
  expect(await decidir()).toMatchObject(LIMPIO)
})

describe('🔴 una firma nuestra entra siempre con lo que vio el cliente; lo que cambió sólo deja rastro', () => {
  it.each([
    ['el % bajó de 20 a 10', { value: new Prisma.Decimal(10) }],
    ['otro nombre', { name: 'Tardes' }],
    ['otros días', { daysOfWeek: [2] }],
    ['otra hora', { timeFrom: '17:00', timeUntil: '19:00' }],
    ['otra vigencia', { validUntil: new Date('2027-01-31T06:00:00.000Z') }],
    ['apagado', { active: false }],
    ['ya no se pone solo', { autoApplyInPos: false }],
    ['ahora tiene un cupón', { couponCodes: [{ id: 'c' }] }],
    ['ahora es de toda la cuenta', { scope: 'ORDER', targetItemIds: [] }],
  ])('%s ⇒ DESCUENTO_CAMBIO', async (_n, cambio) => {
    findMany.mockResolvedValue([hoy(cambio)])
    expect(await decidir()).toMatchObject({ ...LIMPIO, sinComprobar: 'DESCUENTO_CAMBIO' })
  })

  it('el dueño lo borró ⇒ entra sin liga, DESCUENTO_BORRADO', async () => {
    findMany.mockResolvedValue([])
    expect(await decidir()).toMatchObject({ ...LIMPIO, discountId: null, sinComprobar: 'DESCUENTO_BORRADO' })
  })

  it.each([
    ['de productos, y éste ya no está', { targetItemIds: ['p2'] }],
    ['de categorías, y el producto es de otra', { scope: 'CATEGORY', targetItemIds: ['p1'], targetCategoryIds: ['c2'] }],
  ])('%s ⇒ PRODUCTO_NO_PARTICIPA', async (_n, cambio) => {
    findMany.mockResolvedValue([hoy(cambio)])
    expect(await decidir()).toMatchObject({ ...LIMPIO, sinComprobar: 'PRODUCTO_NO_PARTICIPA' })
  })

  it.each([
    ['productos, lista vacía = todos', { targetItemIds: [] }],
    ['categorías, lista vacía = todas', { scope: 'CATEGORY', targetCategoryIds: [] }],
    ['la categoría de hoy del producto', { scope: 'CATEGORY', targetCategoryIds: ['c1'] }],
    ['los mismos días en otro orden', { daysOfWeek: [5, 1] }, { daysOfWeek: [1, 5] }],
    ['un % con más decimales que los que se firman', { value: new Prisma.Decimal('12.3456') }, { value: 12.35 }],
    ['una hora vacía es sin hora', { timeFrom: '', timeUntil: '' }],
  ])('participa y no cambió: %s ⇒ sin rastro', async (_n, cambio, firmada: Partial<ReglaDeCaja> = {}) => {
    findMany.mockResolvedValue([hoy(cambio)])
    expect(await decidir({ firmada })).toMatchObject({ entra: true, discountId: 'd1', sinComprobar: null })
  })

  it('con varios motivos queda uno: borrado, hora, producto, cambio', async () => {
    const fueraDeHora = { firmada: { timeFrom: '17:00', timeUntil: '18:00' }, addedAt: '2026-12-28T19:00:00.000Z' }
    findMany.mockResolvedValue([])
    expect(await decidir(fueraDeHora)).toMatchObject({ sinComprobar: 'DESCUENTO_BORRADO' })
    findMany.mockResolvedValue([hoy({ targetItemIds: ['p2'], name: 'Otro' })])
    expect(await decidir(fueraDeHora)).toMatchObject({ sinComprobar: 'HORA' })
    expect(await decidir()).toMatchObject({ sinComprobar: 'PRODUCTO_NO_PARTICIPA' })
  })

  it('el rastro dice qué se respetó y qué hay hoy', async () => {
    findMany.mockResolvedValue([hoy({ value: new Prisma.Decimal(10) })])
    expect((await decidir({ addedAt: '2026-12-28T19:30:00.000Z' })).rastro).toEqual({
      motivo: 'DESCUENTO_CAMBIO',
      discountId: 'd1',
      name: 'Tardes de café',
      value: 20,
      addedAt: '2026-12-28T19:30:00.000Z',
      emitidaEn: EMITIDA.toISOString(),
      hoy: { name: 'Tardes de café', value: 10, active: true },
    })
  })
})

describe('🔴 un monto por pieza (hz:2eb4740a:D14)', () => {
  const deHoy = (pesos: string, cambio: object = {}) => hoy({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(pesos), ...cambio })
  const decidirMonto = async (montoCents = 1000) => {
    const autoDiscount = {
      firma: firmarReglaDeCaja('venue-1', { ...SIN_REBAJA, montoCents }, EMITIDA),
      addedAt: '2026-12-28T19:30:00.000Z',
    }
    const renglon = { llave: 'r1', autoDiscount, producto: { id: 'p1', categoryId: 'c1' } }
    return (await decidirAutomaticos(prismaMock as any, 'venue-1', ZONA, [renglon], LLEGADA, null)).get('r1') as Extract<
      DecisionAutomatica,
      { entra: true }
    >
  }
  const RASTRO = {
    discountId: 'd1',
    name: 'Tardes de café',
    montoCents: 1000,
    addedAt: '2026-12-28T19:30:00.000Z',
    emitidaEn: EMITIDA.toISOString(),
  }

  it.each([
    ['$10', '10', 1000],
    ['$1.005, que se firmó como 101 centavos', '1.005', 101],
  ])('sigue en %s ⇒ entra, sin rastro', async (_n, pesos, montoCents) => {
    findMany.mockResolvedValue([deHoy(pesos)])
    const decision = await decidirMonto(montoCents)
    expect(decision).toMatchObject({ ...LIMPIO, rebaja: { montoCents } })
    expect(decision.rebaja).toEqual({ montoCents })
  })

  it.each([
    ['de $10 a $15', deHoy('15'), { type: 'FIXED_AMOUNT', value: 15 }],
    ['de $10 a 10 %', hoy({ value: new Prisma.Decimal(10) }), { type: 'PERCENTAGE', value: 10 }],
  ])('el dueño lo pasó %s ⇒ entra lo firmado, y el rastro dice de qué tipo es el de hoy', async (_n, enLaBase, esHoy) => {
    findMany.mockResolvedValue([enLaBase])
    const { rebaja, sinComprobar, rastro } = await decidirMonto()
    expect([rebaja, sinComprobar]).toEqual([{ montoCents: 1000 }, 'DESCUENTO_CAMBIO'])
    expect(rastro).toEqual({ ...RASTRO, motivo: 'DESCUENTO_CAMBIO', hoy: { name: 'Tardes de café', active: true, ...esHoy } })
  })

  it('el dueño lo pasó de 20 % a $20 ⇒ entra el 20 % que vio el cliente', async () => {
    findMany.mockResolvedValue([deHoy('20')])
    const decision = await decidir()
    expect(decision).toMatchObject({ ...LIMPIO, sinComprobar: 'DESCUENTO_CAMBIO' })
    expect(decision.rastro).toMatchObject({ value: 20, hoy: { type: 'FIXED_AMOUNT', value: 20 } })
  })

  it('lo borró ⇒ entra sin liga, con su monto', async () => {
    findMany.mockResolvedValue([])
    expect(await decidirMonto()).toMatchObject({
      discountId: null,
      rebaja: { montoCents: 1000 },
      sinComprobar: 'DESCUENTO_BORRADO',
      rastro: { ...RASTRO, motivo: 'DESCUENTO_BORRADO' },
    })
  })

  it('la fila de $10 × 3: el monto por pieza en `value`, lo que rebajó en `amount`', async () => {
    findMany.mockResolvedValue([deHoy('10')])
    const fila = filaDelAutomatico({ orderId: 'o1', itemId: 'oi1', decision: await decidirMonto(), pesos: 30 })
    expect(fila).toMatchObject({
      orderId: 'o1',
      discountId: 'd1',
      type: 'FIXED_AMOUNT',
      name: 'Tardes de café',
      value: 10,
      isAutomatic: true,
      isManual: false,
      isComp: false,
      appliedById: null,
      appliedToItemIds: ['oi1'],
      reparto: { alcance: 'DIRIGIDO', espejo: true, renglones: { oi1: 3000 } },
    })
    expect(Number(fila.amount)).toBe(30)
  })
})

describe('🔴 la regla de un grupo de clientes (hz:2eb4740a:D14)', () => {
  const deHoy = (cambio: object = {}) =>
    hoy({ value: new Prisma.Decimal(30), customerGroupId: 'grupo-a', customerGroup: { active: true }, ...cambio })
  const decidirDeGrupo = async (
    grupoId: string | null,
    { addedAt = '2026-12-28T19:30:00.000Z', ...firmada }: Record<string, unknown> = {},
  ) => {
    const regla = { ...SIN_REBAJA, customerGroupId: 'grupo-a', requiere: ['GRUPO'], porcentaje: 30, ...firmada } as ReglaDeCaja
    const autoDiscount = { firma: firmarReglaDeCaja('venue-1', regla, EMITIDA), addedAt } as AutoDiscountDelRenglon
    const renglon = { llave: 'r1', autoDiscount, producto: { id: 'p1', categoryId: 'c1' } }
    return (await decidirAutomaticos(prismaMock as any, 'venue-1', ZONA, [renglon], LLEGADA, grupoId)).get('r1') as Extract<
      DecisionAutomatica,
      { entra: true }
    >
  }
  beforeEach(() => findMany.mockResolvedValue([deHoy()]))

  it('la clienta es del grupo ⇒ entra con lo firmado, sin rastro', async () => {
    const decision = await decidirDeGrupo('grupo-a')
    expect(decision).toMatchObject({ ...LIMPIO, rebaja: { value: 30 } })
    expect(decision.rebaja).toEqual({ value: 30 })
  })

  it('con monto: entra con sus pesos por pieza, sin rastro', async () => {
    findMany.mockResolvedValue([deHoy({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(10) })])
    const { rebaja, sinComprobar } = await decidirDeGrupo('grupo-a', { porcentaje: undefined, montoCents: 1000 })
    expect([rebaja, sinComprobar]).toEqual([{ montoCents: 1000 }, null])
  })

  it.each([
    ['es de otro grupo', 'grupo-b'],
    ['no es de ningún grupo, o la venta no tiene cliente', null],
  ])('la clienta %s ⇒ entra igual (es lo que vio), CLIENTE_NO_ES_DEL_GRUPO', async (_n, grupoId) => {
    const decision = await decidirDeGrupo(grupoId)
    expect(decision).toMatchObject({ ...LIMPIO, rebaja: { value: 30 }, sinComprobar: 'CLIENTE_NO_ES_DEL_GRUPO' })
    expect(decision.rastro).toMatchObject({ motivo: 'CLIENTE_NO_ES_DEL_GRUPO', discountId: 'd1', value: 30 })
  })

  it.each([
    ['ahora es de otro grupo', { customerGroupId: 'grupo-b' }],
    ['ahora es para todos', { customerGroupId: null, customerGroup: null }],
    ['el grupo se eliminó', { customerGroup: { active: false } }],
    ['el % bajó', { value: new Prisma.Decimal(10) }],
  ])('el dueño lo cambió: %s ⇒ DESCUENTO_CAMBIO', async (_n, cambio) => {
    findMany.mockResolvedValue([deHoy(cambio)])
    expect(await decidirDeGrupo('grupo-a')).toMatchObject({ entra: true, rebaja: { value: 30 }, sinComprobar: 'DESCUENTO_CAMBIO' })
  })

  it('con varios motivos queda uno: borrado, hora, producto, cliente, cambio', async () => {
    const fueraDeHora = { timeFrom: '17:00', timeUntil: '18:00' }
    findMany.mockResolvedValue([])
    expect(await decidirDeGrupo('grupo-b', fueraDeHora)).toMatchObject({ sinComprobar: 'DESCUENTO_BORRADO' })
    findMany.mockResolvedValue([deHoy({ targetItemIds: ['p2'], name: 'Otro' })])
    expect(await decidirDeGrupo('grupo-b', fueraDeHora)).toMatchObject({ sinComprobar: 'HORA' })
    expect(await decidirDeGrupo('grupo-b')).toMatchObject({ sinComprobar: 'PRODUCTO_NO_PARTICIPA' })
    findMany.mockResolvedValue([deHoy({ name: 'Otro' })])
    expect(await decidirDeGrupo('grupo-b')).toMatchObject({ sinComprobar: 'CLIENTE_NO_ES_DEL_GRUPO' })
    expect(await decidirDeGrupo('grupo-a')).toMatchObject({ sinComprobar: 'DESCUENTO_CAMBIO' })
  })

  it('la que es para todos no mira de quién es la venta', async () => {
    findMany.mockResolvedValue([hoy()])
    expect(await decidir({ grupoId: 'grupo-b' })).toMatchObject(LIMPIO)
  })

  it.each<[string, () => Promise<DecisionAutomatica>, string | null, string | null]>([
    ['a otro grupo', () => decidirDeGrupo('grupo-a'), 'grupo-b', 'grupo-b'],
    ['a todos', () => decidirDeGrupo('grupo-a'), null, null],
    ['de todos a un grupo', () => decidir(), 'grupo-b', 'grupo-b'],
  ])('el dueño lo pasó %s ⇒ el rastro dice de qué grupo es hoy', async (_n, venta, customerGroupId, esHoy) => {
    findMany.mockResolvedValue([hoy({ customerGroupId })])
    expect((await venta()).rastro).toMatchObject({ hoy: { customerGroupId: esHoy } })
  })
})

describe('`grupoDelCliente`: el grupo de hoy (hz:2eb4740a:D14)', () => {
  const findFirst = prismaMock.customer.findFirst as jest.Mock
  const leer = (customerId: string | null | undefined) => grupoDelCliente(prismaMock as any, 'venue-1', customerId)
  beforeEach(() => findFirst.mockReset())

  it.each([
    ['es de uno', { customerGroup: { id: 'grupo-a' }, juntadaCon: null }, 'grupo-a'],
    ['no es de ninguno, o su grupo está eliminado', { customerGroup: null, juntadaCon: null }, null],
    [
      'su ficha se juntó con otra: el de la que quedó',
      { customerGroup: null, juntadaCon: { customerGroup: { id: 'grupo-b' } } },
      'grupo-b',
    ],
    ['se juntó y la que quedó no es de ninguno', { customerGroup: { id: 'grupo-a' }, juntadaCon: { customerGroup: null } }, null],
    ['no es de este negocio', null, null],
  ])('%s', async (_n, ficha, grupoId) => {
    findFirst.mockResolvedValue(ficha)
    expect(await leer('c1')).toBe(grupoId)
    const vivo = { where: { active: true }, select: { id: true } }
    expect(findFirst.mock.calls).toEqual([
      [{ where: { id: 'c1', venueId: 'venue-1' }, select: { customerGroup: vivo, juntadaCon: { select: { customerGroup: vivo } } } }],
    ])
  })

  it.each([null, undefined, ''])('sin cliente (%p) no pregunta nada', async customerId => {
    expect(await leer(customerId)).toBeNull()
    expect(findFirst).not.toHaveBeenCalled()
  })
})

describe('la hora en que se agregó, en la zona del negocio', () => {
  /** La base trae la misma ventana que la firma: aquí sólo se mide la hora. */
  const aLas = (addedAt: unknown, firmada: Partial<ReglaDeCaja>, caso: Caso = {}) => {
    const fecha = (f?: string | null) => (f ? new Date(f) : null)
    findMany.mockResolvedValue([hoy({ ...firmada, validFrom: fecha(firmada.validFrom), validUntil: fecha(firmada.validUntil) })])
    return decidir({ firmada, addedAt, ...caso })
  }
  const TARDE = { timeFrom: '17:00', timeUntil: '18:00' }
  /** Viernes de 22:00 a 02:00. */
  const NOCHE = { daysOfWeek: [5], timeFrom: '22:00', timeUntil: '02:00' }
  const SABADO = { llegada: new Date('2027-01-05T00:00:00.000Z') }

  it.each([
    ['18:00:59 en una regla que acaba a las 18:00', '2026-12-29T00:00:59.000Z', TARDE, {}],
    ['la 1:00 del sábado en una de viernes 22:00–02:00', '2027-01-02T07:00:00.000Z', NOCHE, SABADO],
    ['con una sola de las dos horas vale todo el día', '2026-12-28T18:30:00.000Z', { timeFrom: '17:00' }, {}],
    ['justo al terminar su vigencia', '2026-12-28T20:00:00.000Z', { validUntil: '2026-12-28T20:00:00.000Z' }, {}],
  ])('%s ⇒ sin rastro', async (_n, addedAt, firmada, caso) => {
    expect(await aLas(addedAt, firmada, caso)).toMatchObject({ entra: true, sinComprobar: null })
  })

  it.each([
    ['18:01 en una regla que acaba a las 18:00', '2026-12-29T00:01:00.000Z', TARDE, {}],
    ['la 1:00 del viernes en una de viernes 22:00–02:00', '2027-01-01T07:00:00.000Z', NOCHE, SABADO],
    ['antes de su vigencia', '2026-12-28T19:00:00.000Z', { validFrom: '2026-12-28T20:00:00.000Z' }, {}],
    ['después de su vigencia', '2026-12-28T20:00:01.000Z', { validUntil: '2026-12-28T20:00:00.000Z' }, {}],
  ])('%s ⇒ entra igual, HORA', async (_n, addedAt, firmada, caso) => {
    expect(await aLas(addedAt, firmada, caso)).toMatchObject({ entra: true, rebaja: { value: 20 }, sinComprobar: 'HORA' })
  })

  it.each([
    ['antes de que se emitiera la regla: cuenta cuando se emitió', '2026-12-20T18:00:00.000Z', EMITIDA],
    ['después de llegar: cuenta la llegada', '2027-05-01T18:00:00.000Z', LLEGADA],
    ['sin hora: la llegada', undefined, LLEGADA],
    ['hora vacía: la llegada', null, LLEGADA],
    ['un texto que no es fecha: la llegada', 'ayer', LLEGADA],
    ['algo que no es texto, aunque parezca fecha: la llegada', 123, LLEGADA],
  ])('%s', async (_n, addedAt, esperada) => {
    expect((await decidir({ addedAt })).rastro).toMatchObject({ addedAt: esperada.toISOString() })
  })

  it('`conHoraDeLaVenta`: sólo la que falta o no es fecha toma la hora de la venta', () => {
    const venta = new Date('2026-12-28T20:00:00.000Z')
    for (const addedAt of [undefined, null, 'ayer', '', 123, {}, true] as any[]) {
      expect(conHoraDeLaVenta({ firma: 'f', addedAt }, venta)).toEqual({ firma: 'f', addedAt: venta.toISOString() })
    }
    const buena = { firma: 'f', addedAt: '2026-12-28T19:00:00.000Z' }
    expect(conHoraDeLaVenta(buena, venta)).toBe(buena)
  })
})

describe('`loQueRecuerda`: qué se le quitó a mano y cuándo se agregó (hz:2eb4740a:D14)', () => {
  const antes = (ms: number) => new Date(LLEGADA.getTime() - ms).toISOString()
  const recuerda = (r: object) => loQueRecuerda(r, LLEGADA)

  it('hasta 20 ids, sin repetir y siempre en el mismo orden', () => {
    expect(recuerda({ removedAutoDiscounts: ['HF', 'auto-1', 'HF'] })).toEqual({ automaticosQuitados: ['HF', 'auto-1'] })
    const veinte = Array.from({ length: 20 }, (_, i) => `d${i}`)
    expect(recuerda({ removedAutoDiscounts: veinte }).automaticosQuitados).toHaveLength(20)
    expect(recuerda({ removedAutoDiscounts: ['x'.repeat(40)] })).toEqual({ automaticosQuitados: ['x'.repeat(40)] })
  })

  it.each<[string, unknown]>([
    ['no es una lista', 5],
    ['un texto suelto', 'HF'],
    ['ninguno', []],
    ['21', Array.from({ length: 21 }, (_, i) => `d${i}`)],
    ['uno de 41 letras', ['HF', 'x'.repeat(41)]],
    ['uno vacío', ['']],
    ['uno que no es texto', ['HF', 5]],
    // Postgres no guarda un NUL: tumbaría la venta.
    ['uno que no parece un id', ['HF\u0000']],
  ])('%s: ninguno', (_n, removedAutoDiscounts) => {
    expect(recuerda({ removedAutoDiscounts })).toEqual({})
  })

  it('la hora que dice la caja; si falta, la de su descuento automático', () => {
    const [seis58, siete] = [antes(180_000), antes(60_000)]
    expect(recuerda({ addedAt: seis58 })).toEqual({ agregadoEn: new Date(seis58) })
    expect(recuerda({ addedAt: seis58, autoDiscount: { firma: 'x', addedAt: siete } })).toEqual({ agregadoEn: new Date(seis58) })
    expect(recuerda({ addedAt: null, autoDiscount: { firma: 'x', addedAt: siete } })).toEqual({ agregadoEn: new Date(siete) })
  })

  it('nunca después de la llegada: el reloj del aparato puede ir adelantado', () => {
    expect(recuerda({ addedAt: antes(-3_600_000) })).toEqual({ agregadoEn: LLEGADA })
    expect(recuerda({ addedAt: '+275760-09-13T00:00:00.000Z' })).toEqual({ agregadoEn: LLEGADA })
  })

  it.each<[string, unknown]>([
    ['no es texto', 123],
    ['no es una fecha', 'ayer'],
    // `Date.parse('5')` es mayo de 2001, y el año −1 lo rechaza la base: tumbaría la venta.
    ['un número en texto', '5'],
    ['de antes de Cristo', '-000001-01-01T00:00:00.000Z'],
    ['un reloj sin poner', '1970-01-01T00:00:00.000Z'],
    ['ausente', undefined],
  ])('%s: ninguna', (_n, addedAt) => {
    expect(recuerda({ addedAt })).toEqual({})
  })

  it('una ronda que esperó días sin internet conserva la suya', () => {
    expect(recuerda({ addedAt: antes(20 * 86_400_000) })).toEqual({ agregadoEn: new Date(antes(20 * 86_400_000)) })
  })
})

describe('🔴 lo que no firmamos no entra', () => {
  it('la firma de otro negocio ⇒ FIRMA, y no pregunta por ningún descuento', async () => {
    expect(await decidir({ venue: 'venue-2' })).toEqual({ entra: false, motivo: 'FIRMA', rastro: { motivo: 'FIRMA' } })
    expect(findMany).not.toHaveBeenCalled()
  })

  it.each([
    ['texto', 'x'],
    ['número', 5],
    ['lista', []],
    ['sin firma', {}],
    ['firma que no es texto', { firma: 1 }],
    ['firma alterada', { firma: 'a.b.c' }],
  ])('mal formado (%s) ⇒ FIRMA, sin lanzar', async (_n, autoDiscount: any) => {
    const renglon = { llave: 'r1', autoDiscount, producto: { id: 'p1', categoryId: null } }
    const decisiones = await decidirAutomaticos(prismaMock as any, 'venue-1', ZONA, [renglon], LLEGADA, null)
    expect(decisiones.get('r1')).toMatchObject({ entra: false, motivo: 'FIRMA' })
  })
})

it('una sola lectura para todos los renglones, sólo de este negocio y sin repetir ids', async () => {
  const renglon = (llave: string, regla: Partial<ReglaDeCaja>) => ({
    llave,
    autoDiscount: { firma: firmarReglaDeCaja('venue-1', { ...REGLA, ...regla }, EMITIDA) },
    producto: { id: 'p1', categoryId: null },
  })
  findMany.mockResolvedValue([hoy()])
  const decisiones = await decidirAutomaticos(
    prismaMock as any,
    'venue-1',
    ZONA,
    [renglon('a', {}), renglon('b', { value: 30 }), renglon('c', { id: 'd2' })],
    LLEGADA,
    null,
  )
  expect(findMany).toHaveBeenCalledTimes(1)
  expect(findMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ['d1', 'd2'] }, venueId: 'venue-1' }, take: 2 })
  // Dos versiones del mismo descuento en la misma venta: cada renglón, la suya.
  expect([...decisiones.values()].map(d => d.entra && [d.rebaja, d.sinComprobar])).toEqual([
    [{ value: 20 }, null],
    [{ value: 30 }, 'DESCUENTO_CAMBIO'],
    [{ value: 20 }, 'DESCUENTO_BORRADO'],
  ])
})

it('la fila: automática, sin quien la aplicó, espejo y sólo de su renglón', async () => {
  const decision = (await decidir()) as Extract<DecisionAutomatica, { entra: true }>
  const fila = filaDelAutomatico({ orderId: 'o1', itemId: 'oi1', decision, pesos: 36 })
  expect(fila).toMatchObject({
    orderId: 'o1',
    discountId: 'd1',
    type: 'PERCENTAGE',
    name: 'Tardes de café',
    value: 20,
    isAutomatic: true,
    isManual: false,
    isComp: false,
    appliedById: null,
    appliedToItemIds: ['oi1'],
    reparto: { alcance: 'DIRIGIDO', espejo: true, renglones: { oi1: 3600 } },
  })
  expect(Number(fila.amount)).toBe(36)
  expect(fila).not.toHaveProperty('reason')
  expect(fila).not.toHaveProperty('authorizedById')
})

// La foto de antes de los montos (hz:2eb4740a:D14).
it('🔴 el rastro y la fila de un % no cambiaron, byte por byte', async () => {
  findMany.mockResolvedValue([hoy({ value: new Prisma.Decimal(10) })])
  const decision = (await decidir({ addedAt: '2026-12-28T19:30:00.000Z' })) as Extract<DecisionAutomatica, { entra: true }>
  expect(JSON.stringify(decision.rastro)).toBe(
    '{"motivo":"DESCUENTO_CAMBIO","discountId":"d1","name":"Tardes de café","value":20,"addedAt":"2026-12-28T19:30:00.000Z",' +
      '"emitidaEn":"2026-12-28T18:00:00.000Z","hoy":{"name":"Tardes de café","value":10,"active":true}}',
  )
  expect(JSON.stringify(filaDelAutomatico({ orderId: 'o1', itemId: 'oi1', decision, pesos: 36.25 }))).toBe(
    '{"orderId":"o1","discountId":"d1","type":"PERCENTAGE","name":"Tardes de café","value":20,"amount":"36.25","taxReduction":0,' +
      '"isComp":false,"isManual":false,"isAutomatic":true,"compReason":null,"appliedById":null,"appliedToItemIds":["oi1"],' +
      '"reparto":{"v":1,"alcance":"DIRIGIDO","conPromociones":null,"espejo":true,"renglones":{"oi1":3625},"descuentoId":"d1"}}',
  )
})

describe('`soloDescuentosVivosEnTx`', () => {
  const tx = prismaMock as unknown as TxConReintento

  it('regresa los que siguen en el negocio, tomados por id', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'd1' }])
    expect(await soloDescuentosVivosEnTx(tx, 'venue-1', ['d1', 'd2'])).toEqual(new Set(['d1']))
    const sql = prismaMock.$queryRaw.mock.calls.at(-1)![0].join('?')
    expect(sql).toMatch(/"venueId" = \?.*ORDER BY id\s+FOR KEY SHARE/s)
  })

  it('sin ids no pregunta nada', async () => {
    prismaMock.$queryRaw.mockClear()
    expect(await soloDescuentosVivosEnTx(tx, 'venue-1', [])).toEqual(new Set())
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })
})

it('`desligarBorradosEnTx`: el que borraron sale sin liga y con su motivo, en una copia; los demás, igual', async () => {
  prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'd1' }])
  const vivo = { item: 'a', decision: await decidir() }
  const { decision } = vivo
  if (!decision.entra) throw new Error('la firma es nuestra')
  const borrado = { item: 'b', decision: { ...decision, discountId: 'd2' } }
  const ajena = { item: 'c', decision: await decidir({ venue: 'venue-2' }) }

  const [a, b, c] = await desligarBorradosEnTx(prismaMock as unknown as TxConReintento, 'venue-1', [vivo, borrado, ajena])

  expect([a, c]).toEqual([vivo, ajena])
  expect(b).toEqual({
    item: 'b',
    decision: {
      ...decision,
      discountId: null,
      sinComprobar: 'DESCUENTO_BORRADO',
      rastro: { ...decision.rastro, motivo: 'DESCUENTO_BORRADO' },
    },
  })
  // Un reintento parte de lo que se decidió, no de lo que encontró el intento anterior.
  expect(borrado.decision).toEqual({ ...decision, discountId: 'd2' })
})

it('el rastro: UN renglón de bitácora por venta con los que no cuadran, y ninguno si todos cuadran', async () => {
  const create = prismaMock.activityLog.create as jest.Mock
  create.mockReset().mockResolvedValue({})
  const tx = prismaMock as unknown as TxConReintento
  const bueno = await decidir()
  findMany.mockResolvedValue([])
  const borrado = await decidir()
  const ajena = await decidir({ venue: 'venue-2' })
  const venta = { venueId: 'venue-1', orderId: 'o1', staffId: 's1', data: { enLaCola: true } }

  await anotarAutomaticosSinComprobarEnTx(tx, { ...venta, automaticos: [{ itemId: 'a', producto: 'Pan', decision: bueno, pesos: 10 }] })
  expect(create).not.toHaveBeenCalled()

  await anotarAutomaticosSinComprobarEnTx(tx, {
    ...venta,
    automaticos: [
      { itemId: 'a', producto: 'Pan', decision: bueno, pesos: 10 },
      { itemId: 'b', producto: 'Cerveza', decision: borrado, pesos: 5 },
      { itemId: 'c', producto: 'Té', decision: ajena, pesos: 0 },
    ],
  })
  expect(create).toHaveBeenCalledTimes(1)
  // El dueño lee de qué producto fue. El nombre ya lo trae quien guarda la venta: aquí no se consulta.
  expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
  expect(create.mock.calls[0][0].data).toMatchObject({
    action: 'ORDER_AUTO_DISCOUNT_UNVERIFIED',
    entity: 'Order',
    entityId: 'o1',
    venueId: 'venue-1',
    staffId: 's1',
    data: {
      enLaCola: true,
      renglones: [
        { itemId: 'b', producto: 'Cerveza', pesos: 5, motivo: 'DESCUENTO_BORRADO', discountId: 'd1' },
        { itemId: 'c', producto: 'Té', pesos: 0, motivo: 'FIRMA' },
      ],
    },
  })
})
