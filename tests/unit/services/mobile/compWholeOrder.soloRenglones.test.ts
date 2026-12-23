/**
 * hz:a3cf9914:D15: una cortesía del catálogo dada SIN red en Mesas viaja con los renglones que la caja veía (`baseItemIds` →
 * `soloRenglones`). Al llegar, «Cortesía en la cuenta» regala sólo esos (por id del SERVIDOR o por el `externalId` de lo que se mandó
 * sin red) que sigan en la cuenta y sin cortesía; lo que otra caja agregó mientras tanto se cobra. Si no queda ninguno, rechaza.
 * Sin la lista, regala todo lo que hay, como siempre (botón, el COMP_ORDER de una app vieja, MCP y la ruta en línea).
 *
 * Permisos 4e-5 (hz:1c2e2347:D7): «Cortesía en la cuenta» sin red (`COMP_ORDER`) también trae su lista. Si nada queda pendiente en ella
 * porque ESA cortesía ya había entrado, el rechazo lleva `CUENTA_YA_DE_CORTESIA` y la cola lo da por hecho.
 */
import { CUENTA_YA_DE_CORTESIA, compWholeOrderInTransaction } from '@/services/mobile/comp-item.mobile.service'
import { recortarDescuentosDeRenglones } from '@/services/shared/repartoDescuentoTx'

jest.mock('@/services/shared/cuentaCancelada', () => ({
  ...jest.requireActual('@/services/shared/cuentaCancelada'),
  bloquearCuentaParaEditar: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/shared/repartoDescuentoTx', () => ({
  ...jest.requireActual('@/services/shared/repartoDescuentoTx'),
  conservarDescuentoHistorico: jest.fn().mockResolvedValue(undefined),
  recortarDescuentosDeRenglones: jest.fn().mockResolvedValue({ recortadoPesos: 0, retiradas: [], benefits: [] }),
  sincronizarRepartos: jest.fn().mockResolvedValue(undefined),
}))

type Renglon = {
  id: string
  externalId: string | null
  total: number
  isCortesia: boolean
  cortesiaReason?: string
  creditPackId?: string
}

/** Una cuenta en memoria: el primer `findMany` es el de los renglones por regalar; los demás, los del recálculo. */
function cuenta(renglones: Renglon[]) {
  const comoFila = (r: Renglon) => ({ ...r, quantity: 1, unitPrice: r.total, discountAmount: 0, isPromotion: false })
  const tx = {
    order: {
      findUnique: jest.fn(async ({ select }: any) =>
        select?.paymentStatus
          ? { id: 'o1', paymentStatus: 'PENDING', discountAmount: 0, paidAmount: 0, orderNumber: 'M-7', originSystem: null }
          : { contratoDePrecio: null, taxAmount: 0, status: 'PENDING' },
      ),
      update: jest.fn(async ({ data }: any) => ({
        subtotal: data.subtotal,
        discountAmount: 0,
        serviceChargeAmount: 0,
        total: data.total,
        version: 2,
      })),
    },
    orderItem: {
      findMany: jest.fn(async ({ where }: any) => {
        let filas = renglones.filter(r => where.isCortesia === undefined || r.isCortesia === where.isCortesia)
        if (where.creditPackId === null) filas = filas.filter(r => !r.creditPackId)
        if (where.OR) {
          const ids: string[] = where.OR.flatMap((c: any) => c.id?.in ?? [])
          const ext: string[] = where.OR.flatMap((c: any) => c.externalId?.in ?? [])
          filas = filas.filter(r => ids.includes(r.id) || (r.externalId != null && ext.includes(r.externalId)))
        }
        return filas.map(comoFila)
      }),
      count: jest.fn(async () => 0),
      update: jest.fn(async ({ where, data }: any) => {
        const r = renglones.find(x => x.id === where.id)!
        Object.assign(r, { isCortesia: data.isCortesia, total: data.total })
        return r
      }),
    },
    orderDiscount: { findMany: jest.fn().mockResolvedValue([]) },
    orderServiceCharge: { findMany: jest.fn().mockResolvedValue([]) },
    // Sin cobros registrados ni terminal cobrando esta cuenta (D1/D3 «como Square»).
    payment: { groupBy: jest.fn().mockResolvedValue([]) },
    terminalPaymentRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    activityLog: { count: jest.fn().mockResolvedValue(0) },
  }
  return { tx, renglones }
}

const BASE = { venueId: 'v1', orderId: 'o1', reason: 'Cortesía de la casa', staffId: 's1' }

describe('compWholeOrderInTransaction · soloRenglones (D15)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('con la lista regala sólo esos renglones (id del SERVIDOR o externalId de lo enviado sin red); lo agregado después se cobra', async () => {
    const { tx, renglones } = cuenta([
      { id: 'r-tacos', externalId: null, total: 300, isCortesia: false },
      { id: 'r-agua', externalId: 'sync:intent-7:0', total: 200, isCortesia: false },
      { id: 'r-ronda', externalId: 'sync:intent-9:0', total: 200, isCortesia: false }, // otra caja, mientras no había red
    ])

    const r = await compWholeOrderInTransaction(tx as any, { ...BASE, soloRenglones: ['r-tacos', 'sync:intent-7:0'] })

    expect(r.compedAmount).toBe(500)
    expect(r.items.map(i => i.id).sort()).toEqual(['r-agua', 'r-tacos'])
    expect(renglones.find(x => x.id === 'r-ronda')).toMatchObject({ isCortesia: false, total: 200 })
    expect(r.totals.total).toBe(200)
    // hz:433063d4:D18: con la lista también se salta el renglón de un paquete (se cobra a su precio).
    expect(tx.orderItem.findMany.mock.calls[0][0].where).toMatchObject({ orderId: 'o1', isCortesia: false, creditPackId: null })
    // El recorte de descuentos dirigidos se limita a lo que se regala.
    expect((recortarDescuentosDeRenglones as jest.Mock).mock.calls[0][2].renglones.sort()).toEqual(['r-agua', 'r-tacos'])
  })

  it('un renglón de la lista que ya es cortesía o que otra caja quitó no se cuenta; si no queda ninguno, rechaza sin regalar nada', async () => {
    const { tx } = cuenta([
      { id: 'r-cafe', externalId: null, total: 40, isCortesia: true },
      { id: 'r-ronda', externalId: 'sync:intent-9:0', total: 200, isCortesia: false },
    ])

    await expect(compWholeOrderInTransaction(tx as any, { ...BASE, soloRenglones: ['r-cafe', 'r-borrado'] })).rejects.toThrow(
      'Los productos de la cortesía ya no están en la cuenta',
    )
    expect(tx.orderItem.update).not.toHaveBeenCalled()
    expect(tx.order.update).not.toHaveBeenCalled()
  })

  it('Codex r1 #1: con la lista VACÍA (la caja no veía productos) no regala nada y rechaza', async () => {
    const { tx } = cuenta([{ id: 'r-tacos', externalId: null, total: 300, isCortesia: false }])
    await expect(compWholeOrderInTransaction(tx as any, { ...BASE, soloRenglones: [] })).rejects.toThrow(
      'Los productos de la cortesía ya no están en la cuenta',
    )
    expect(tx.orderItem.update).not.toHaveBeenCalled()
  })

  describe('Permisos 4e-5: nada pendiente en la lista, ¿esta cortesía ya había entrado?', () => {
    const MOTIVO = ' Se equivocó la cocina '
    const tacos: Renglon = { id: 'r-tacos', externalId: null, total: 0, isCortesia: true, cortesiaReason: MOTIVO.trim() }
    const agua: Renglon = { id: 'r-agua', externalId: 'sync:intent-7:0', total: 0, isCortesia: true, cortesiaReason: MOTIVO.trim() }
    const postre: Renglon = { id: 'r-postre', externalId: 'sync:intent-9:0', total: 90, isCortesia: false }
    const paquete: Renglon = { id: 'r-paquete', externalId: null, total: 800, isCortesia: false, creditPackId: 'pack-1' }
    const LISTA = ['r-tacos', 'sync:intent-7:0']

    it.each<[string, Renglon[], string[], { separada: boolean }, boolean]>([
      ['todos aquí, la cuenta nunca se separó', [tacos, agua, postre], LISTA, { separada: false }, true],
      ['todos aquí, la cuenta se había separado', [tacos, agua, postre], LISTA, { separada: true }, true],
      [
        'el motivo guardado con sus espacios (la TPV)',
        [tacos, agua].map(r => ({ ...r, cortesiaReason: MOTIVO })),
        LISTA,
        { separada: true },
        true,
      ],
      ['quitaron uno y la cuenta nunca se separó', [tacos, postre], LISTA, { separada: false }, true],
      ['falta uno y la cuenta se separó: lo separado se sigue debiendo', [tacos, postre], LISTA, { separada: true }, false],
      ['basta con uno por ESTE motivo', [tacos, { ...agua, cortesiaReason: 'Otro' }], LISTA, { separada: true }, true],
      ['todo de cortesía por OTRO motivo', [tacos, agua].map(r => ({ ...r, cortesiaReason: 'Otro' })), LISTA, { separada: false }, false],
      [
        'quitaron los de la lista; lo regalado por este motivo no era suyo',
        [tacos, postre],
        ['sync:intent-7:0'],
        { separada: false },
        false,
      ],
      ['un paquete de clases en la lista sigue en la cuenta', [tacos, paquete], ['r-tacos', 'r-paquete'], { separada: true }, true],
      ['sólo un paquete en la lista: no hay nada regalado', [paquete], ['r-paquete'], { separada: false }, false],
      ['lista vacía', [tacos, agua], [], { separada: false }, false],
    ])('%s', async (_caso, renglones, soloRenglones, { separada }, yaEntro) => {
      const { tx } = cuenta(renglones.map(r => ({ ...r })))
      tx.activityLog.count.mockResolvedValue(separada ? 1 : 0)

      const rechazo = await compWholeOrderInTransaction(tx as any, { ...BASE, reason: MOTIVO, soloRenglones }).catch(e => e)

      // El texto es el de hoy; el código, el que la cola ya toma como hecho.
      expect(rechazo).toMatchObject({ statusCode: 400, message: 'Los productos de la cortesía ya no están en la cuenta' })
      expect(rechazo.code).toBe(yaEntro ? CUENTA_YA_DE_CORTESIA : undefined)
      expect(tx.orderItem.update).not.toHaveBeenCalled()
      expect(tx.order.update).not.toHaveBeenCalled()
    })
  })

  it('regresión: sin la lista regala todo lo que no es cortesía, como siempre', async () => {
    const { tx } = cuenta([
      { id: 'r-tacos', externalId: null, total: 300, isCortesia: false },
      { id: 'r-ronda', externalId: 'sync:intent-9:0', total: 200, isCortesia: false },
    ])

    const r = await compWholeOrderInTransaction(tx as any, BASE)

    expect(r.compedAmount).toBe(500)
    expect(tx.orderItem.findMany.mock.calls[0][0].where).toEqual({ orderId: 'o1', isCortesia: false, creditPackId: null })
  })

  it('regresión: sin la lista y sin platillos, el mismo rechazo de hoy', async () => {
    const { tx } = cuenta([{ id: 'r-cafe', externalId: null, total: 40, isCortesia: true }])
    await expect(compWholeOrderInTransaction(tx as any, BASE)).rejects.toThrow('La cuenta no tiene productos por dar de cortesía')
  })
})
