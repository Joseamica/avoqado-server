/**
 * D679 · Codex código r1 #3 — una venta no entrega un Ilimitado sin vencimiento.
 *
 * La venta lee el paquete fuera del candado de la edición, en dos consultas (paquete y renglones). Si la gerente convierte un
 * paquete normal SIN vigencia en Ilimitado con 30 días justo en medio, la venta puede ver la vigencia vieja (vacía) y los renglones
 * nuevos (Ilimitados). La edición escribe las dos cosas juntas, así que al ver un renglón Ilimitado sin vigencia, la entrega
 * relee la vigencia vigente dentro de SU transacción.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

import { grantPackInTx } from '@/services/mobile/creditPack.mobile.service'
import { vigenciaAlEntregar } from '@/services/credits/ilimitado'

const D = 24 * 60 * 60 * 1000

function makeTx(vigenciaVigente: number | null, desdeLaPrimeraVigente = false) {
  return {
    creditPack: {
      findUnique: jest.fn().mockResolvedValue({ validityDays: vigenciaVigente, validityStartsOnFirstClass: desdeLaPrimeraVigente }),
    },
    // hz:95925cb6:D13: la entrega lee la ficha que quedó (aquí la clienta no está juntada con nadie).
    $queryRaw: jest.fn().mockResolvedValue([{ active: true, juntadaConId: null }]),
    creditPackPurchase: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({ id: 'purchase-1' }) },
    creditItemBalance: { create: jest.fn().mockResolvedValue({ id: 'bal-1' }) },
    // `renglonesVivos`: qué renglones del paquete siguen existiendo al entregar (aquí no importa el enlace).
    creditPackItem: { findMany: jest.fn().mockResolvedValue([]) },
    creditTransaction: { create: jest.fn().mockResolvedValue({}) },
    customer: { update: jest.fn().mockResolvedValue({}) },
  }
}
const vender = (tx: ReturnType<typeof makeTx>, validityDays: number | null, unlimited: boolean, validityStartsOnFirstClass?: boolean) =>
  grantPackInTx(tx as any, {
    pack: {
      id: 'pack-1',
      venueId: 'venue-1',
      price: 2500,
      active: true,
      validityDays,
      ...(validityStartsOnFirstClass !== undefined ? { validityStartsOnFirstClass } : {}),
      maxPerCustomer: null,
      items: [{ id: 'item-1', productId: 'prod-1', alsoProductIds: [], quantity: 99999, unlimited }],
    },
    venueId: 'venue-1',
    customerId: 'cust-1',
    amountPaid: 2500 as any,
  })

describe('D679 · la venta de un Ilimitado siempre vence', () => {
  it('lectura partida (vigencia vieja vacía + renglón ya Ilimitado): relee la vigencia en su transacción y vence en 30 días', async () => {
    const tx = makeTx(30)
    await vender(tx, null, true)
    // hz:79185340:D6: relee los dos campos juntos (los días y «desde la primera clase»).
    expect(tx.creditPack.findUnique).toHaveBeenCalledWith({
      where: { id: 'pack-1' },
      select: { validityDays: true, validityStartsOnFirstClass: true },
    })
    const { expiresAt } = tx.creditPackPurchase.create.mock.calls[0][0].data
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * D)
  })

  it('si aun releída no tiene vigencia, no entrega un Ilimitado eterno', async () => {
    const tx = makeTx(null)
    await expect(vender(tx, null, true)).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_NEEDS_VALIDITY' })
    expect(tx.creditPackPurchase.create).not.toHaveBeenCalled()
  })

  it('un paquete normal sin vigencia se entrega como hoy, sin releer nada', async () => {
    const tx = makeTx(null)
    await vender(tx, null, false)
    expect(tx.creditPack.findUnique).not.toHaveBeenCalled()
    expect(tx.creditPackPurchase.create.mock.calls[0][0].data.expiresAt).toBeNull()
  })
})

/** hz:79185340:D6: con «Contar los días desde la primera clase reservada», la compra nace sin estrenar (sin fecha, con sus días). */
describe('hz:79185340:D6 · la entrega del POS y de la tienda con vigencia desde la primera clase', () => {
  const creada = (tx: ReturnType<typeof makeTx>) => tx.creditPackPurchase.create.mock.calls[0][0].data

  it('con el interruptor y 30 días → expiresAt null y daysFromFirstClass 30', async () => {
    const tx = makeTx(null)
    await vender(tx, 30, false, true)
    expect(creada(tx)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
    expect(tx.creditPack.findUnique).not.toHaveBeenCalled()
  })

  it('apagado → como hoy: vence en 30 días y sin daysFromFirstClass', async () => {
    const tx = makeTx(null)
    const antes = Date.now()
    await vender(tx, 30, false, false)
    const data = creada(tx)
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(antes + 30 * D)
    expect(data).not.toHaveProperty('daysFromFirstClass')
  })

  it('lectura partida de un Ilimitado: la relectura trae los dos campos y manda «desde la primera clase»', async () => {
    const tx = makeTx(30, true)
    await vender(tx, null, true, false)
    expect(creada(tx)).toMatchObject({ expiresAt: null, daysFromFirstClass: 30 })
  })
})

describe('hz:79185340:D6 · vigenciaAlEntregar devuelve la fecha y los días', () => {
  const ahora = new Date('2027-01-10T15:00:00Z')
  it('normal → la fecha desde `ahora`; desde la primera clase → sin fecha y con sus días; sin vigencia → nada', async () => {
    const tx = makeTx(null)
    expect(await vigenciaAlEntregar(tx as any, { id: 'p', validityDays: 30, items: [] }, ahora)).toEqual({
      expiresAt: new Date('2027-02-09T15:00:00Z'),
      daysFromFirstClass: null,
    })
    expect(await vigenciaAlEntregar(tx as any, { id: 'p', validityDays: 30, validityStartsOnFirstClass: true, items: [] }, ahora)).toEqual({
      expiresAt: null,
      daysFromFirstClass: 30,
    })
    expect(
      await vigenciaAlEntregar(tx as any, { id: 'p', validityDays: null, validityStartsOnFirstClass: true, items: [] }, ahora),
    ).toEqual({ expiresAt: null, daysFromFirstClass: null })
  })
})
