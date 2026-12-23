/**
 * hz:a3cf9914:D15: una cortesía del catálogo dada SIN red en Mesas viaja con los renglones que la caja veía (`baseItemIds` →
 * `soloRenglones`). Al llegar, «Cortesía en la cuenta» regala sólo esos (por id del SERVIDOR o por el `externalId` de lo que se mandó
 * sin red) que sigan en la cuenta y sin cortesía; lo que otra caja agregó mientras tanto se cobra. Si no queda ninguno, rechaza.
 * Sin la lista, regala todo lo que hay, como siempre (botón, el COMP_ORDER de una app vieja, MCP y la ruta en línea).
 *
 * Permisos 4e-5 (hz:1c2e2347:D7): «Cortesía en la cuenta» sin red (`COMP_ORDER`) también trae su lista. Si nada queda pendiente en ella
 * porque ESA cortesía ya había entrado, el rechazo lleva `CUENTA_YA_DE_CORTESIA` y la cola lo da por hecho. Y si algo suyo se debe en otra
 * cuenta (la separaron), no se regala sólo una parte.
 */
import { CUENTA_YA_DE_CORTESIA, compWholeOrderInTransaction } from '@/services/mobile/comp-item.mobile.service'
import { CORTESIA_EN_OTRA_CUENTA } from '@/services/shared/llaveDelDescuentoDeMesa'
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
  discountAmount?: number
  /** La cuenta en que está; sin ella, `o1`. */
  orderId?: string
  cuentaCancelada?: boolean
}

/** La cuenta `o1` (y lo que se separó de ella) en memoria: el primer `findMany` es el de los renglones por regalar; los demás, los del recálculo. */
function cuenta(renglones: Renglon[]) {
  const comoFila = (r: Renglon) => ({ orderId: 'o1', discountAmount: 0, ...r, quantity: 1, unitPrice: r.total, isPromotion: false })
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
        if (where.orderId) filas = filas.filter(r => (r.orderId ?? 'o1') === where.orderId)
        if (where.order?.status.notIn.includes('CANCELLED')) filas = filas.filter(r => !r.cuentaCancelada)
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
    expect(tx.orderItem.findMany.mock.calls[0][0].where).toMatchObject({ creditPackId: null, order: { venueId: 'v1' } })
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

  describe('Permisos 4e-5: la cortesía de la cuenta que llega por la cola', () => {
    const MOTIVO = ' Se equivocó la cocina '
    const tacos: Renglon = { id: 'r-tacos', externalId: null, total: 0, isCortesia: true, cortesiaReason: MOTIVO.trim() }
    const agua: Renglon = { id: 'r-agua', externalId: 'sync:intent-7:0', total: 0, isCortesia: true, cortesiaReason: MOTIVO.trim() }
    const postre: Renglon = { id: 'r-postre', externalId: 'sync:intent-9:0', total: 90, isCortesia: false }
    const paquete: Renglon = { id: 'r-paquete', externalId: null, total: 800, isCortesia: false, creditPackId: 'pack-1' }
    const tacosPorRegalar: Renglon = { id: 'r-tacos', externalId: null, total: 300, isCortesia: false }
    /** El agua, sin regalar, en la cuenta que se separó. */
    const aguaAparte: Renglon = { id: 'r-agua', externalId: 'sync:intent-7:0', total: 200, isCortesia: false, orderId: 'o2' }
    const LISTA = ['r-tacos', 'sync:intent-7:0']

    const YA_NO_ESTAN = { message: 'Los productos de la cortesía ya no están en la cuenta', code: undefined }
    // El texto es el de hoy; el código, el que la cola ya toma como hecho.
    const YA_ENTRO = { ...YA_NO_ESTAN, code: CUENTA_YA_DE_CORTESIA }
    const EN_OTRA_CUENTA = { message: CORTESIA_EN_OTRA_CUENTA, code: undefined }

    it.each<[string, Renglon[], string[], typeof YA_NO_ESTAN | typeof YA_ENTRO]>([
      ['todos aquí, ya regalados', [tacos, agua, postre], LISTA, YA_ENTRO],
      ['el motivo guardado con sus espacios (la TPV)', [tacos, agua].map(r => ({ ...r, cortesiaReason: MOTIVO })), LISTA, YA_ENTRO],
      ['quitaron uno', [tacos, postre], LISTA, YA_ENTRO],
      ['separaron uno que ya estaba regalado', [tacos, { ...agua, orderId: 'o2' }, postre], LISTA, YA_ENTRO],
      ['separaron el único, ya regalado', [{ ...agua, orderId: 'o2' }, postre], ['sync:intent-7:0'], YA_ENTRO],
      ['basta con uno por ESTE motivo', [tacos, { ...agua, cortesiaReason: 'Otro' }], LISTA, YA_ENTRO],
      ['un paquete de clases en la lista: no se regala y no estorba', [tacos, paquete], ['r-tacos', 'r-paquete'], YA_ENTRO],
      ['todo de cortesía por OTRO motivo', [tacos, agua].map(r => ({ ...r, cortesiaReason: 'Otro' })), LISTA, YA_NO_ESTAN],
      ['quitaron los de la lista; lo regalado por este motivo no era suyo', [tacos, postre], ['sync:intent-7:0'], YA_NO_ESTAN],
      ['sólo un paquete en la lista: no hay nada regalado', [paquete], ['r-paquete'], YA_NO_ESTAN],
      ['lista vacía', [tacos, agua], [], YA_NO_ESTAN],
      ['lo de aquí ya regalado y el agua se debe en otra cuenta', [tacos, aguaAparte, postre], LISTA, EN_OTRA_CUENTA],
      [
        '🔴 los tacos por regalar y el agua se debe en otra cuenta: no se regala sólo una parte',
        [tacosPorRegalar, aguaAparte],
        LISTA,
        EN_OTRA_CUENTA,
      ],
    ])('no escribe nada · %s', async (_caso, renglones, soloRenglones, esperado) => {
      const { tx } = cuenta(renglones.map(r => ({ ...r })))

      const rechazo = await compWholeOrderInTransaction(tx as any, { ...BASE, reason: MOTIVO, soloRenglones }).catch(e => e)

      expect(rechazo).toMatchObject({ statusCode: 400, message: esperado.message })
      expect(rechazo.code).toBe(esperado.code)
      expect(tx.orderItem.update).not.toHaveBeenCalled()
      expect(tx.order.update).not.toHaveBeenCalled()
      // Con la lista manda dónde está cada renglón, no la bitácora de separar.
      expect(tx.activityLog.count).not.toHaveBeenCalled()
    })

    it.each<[string, Partial<Renglon>]>([
      ['esa cuenta ya se canceló', { cuentaCancelada: true }],
      ['es un paquete de clases', { creditPackId: 'pack-1' }],
      ['vale $0', { total: 0 }],
      ['ya quedó en $0 por su propio descuento', { discountAmount: 200 }],
      ['ya está regalado', { isCortesia: true }],
    ])('lo que pasó a otra cuenta no frena si ahí no se debe: %s', async (_caso, cambio) => {
      const { tx, renglones } = cuenta([{ ...tacosPorRegalar }, { ...aguaAparte, ...cambio }, { ...postre }])

      const r = await compWholeOrderInTransaction(tx as any, { ...BASE, reason: MOTIVO, soloRenglones: LISTA })

      expect([r.items.map(i => i.id), r.compedAmount, r.totals.total]).toEqual([['r-tacos'], 300, 90])
      expect(renglones[1]).toEqual({ ...aguaAparte, ...cambio })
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
