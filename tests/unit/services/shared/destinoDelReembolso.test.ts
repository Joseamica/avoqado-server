/**
 * Encargos, bloque 1a-3a: un abono se devuelve desde su encargo. Pagos del panel, el punto de venta y el asistente mandan ahí; la terminal
 * nunca se rechaza, porque cuando avisa el banco ya devolvió.
 */
import {
  decidirDestinoDelReembolso,
  destinoDeLosCobros,
  errorDeNoAdmitido,
  origenDelDinero,
  type EntradaDelReembolso,
} from '@/services/shared/destinoDelReembolso'

const COBRO = {
  method: 'BANK_TRANSFER',
  source: 'OTHER',
  externalSource: null,
  tenderSatFormaPago: null,
  fundsFlow: 'EXTERNAL_RECORDED',
  tenderTypeId: null,
  tenderCountsAsCash: null,
  tenderSystemKind: null,
  cashMachineRef: null,
}
const DE_SIEMPRE = { origen: 'ORDINARIO', medio: undefined, esCreditoDeCambio: false, cobro: COBRO } as const
const ADMITIDO = { admitido: true, destinoEfectivo: 'MISMO_MEDIO', permisoRequerido: 'payments:refund' }
const A_ENCARGOS = {
  admitido: false,
  codigo: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
  mensaje: 'Este cobro es de un encargo: se devuelve en Encargos, en E-0142.',
  dondeIr: [],
}

const CASILLAS = (['PANEL', 'POS', 'MCP', 'TPV'] as EntradaDelReembolso[]).flatMap(entrada =>
  ['E-0142', undefined].flatMap(esDeEncargo => [false, true].map(viaEncargo => ({ entrada, esDeEncargo, viaEncargo }))),
)

describe('decidirDestinoDelReembolso · el abono de un encargo', () => {
  it.each(CASILLAS)('$entrada · de encargo: $esDeEncargo · desde Encargos: $viaEncargo', casilla => {
    const { entrada, esDeEncargo, viaEncargo } = casilla
    expect(decidirDestinoDelReembolso({ ...DE_SIEMPRE, ...casilla })).toEqual(
      esDeEncargo && !viaEncargo && entrada !== 'TPV' ? A_ENCARGOS : ADMITIDO,
    )
  })

  it.each(['CASH', 'BANK_TRANSFER', 'OTRO'])('manda a Encargos antes de pedir otro permiso, también con medio %s', medio => {
    expect(decidirDestinoDelReembolso({ ...DE_SIEMPRE, entrada: 'POS', medio, esDeEncargo: 'E-0142' })).toEqual(A_ENCARGOS)
  })

  it('a saldo a favor contesta con el código que ya entienden los puntos de venta instalados', () => {
    const d = decidirDestinoDelReembolso({ ...DE_SIEMPRE, entrada: 'POS', medio: 'STORE_CREDIT', esDeEncargo: 'E-0142' })
    expect(d).toEqual({ ...A_ENCARGOS, codigo: 'STORE_CREDIT_NOT_ALLOWED', estado: 422 })
  })

  it('al personal le llega un 400 con el folio', () => {
    const d = decidirDestinoDelReembolso({ ...DE_SIEMPRE, entrada: 'PANEL', esDeEncargo: 'E-0142' })
    expect(!d.admitido && errorDeNoAdmitido(d)).toMatchObject({ statusCode: 400, code: A_ENCARGOS.codigo, message: A_ENCARGOS.mensaje })
  })
})

describe('origenDelDinero · de qué encargo es', () => {
  const db = (workOrder: { id: string; number: number } | null) =>
    ({ payment: { findFirst: jest.fn().mockResolvedValue({ ...COBRO, tenderType: null, order: { workOrder } }) } }) as any

  it('lee el folio de su cuenta, y lo que ya contestaba no cambia si no es de ninguno', async () => {
    expect(await origenDelDinero(db({ id: 'e1', number: 142 }), 'v1', 'p1')).toMatchObject({ origen: 'ORDINARIO', esDeEncargo: 'E-0142' })
    expect(await origenDelDinero(db(null), 'v1', 'p1')).toEqual({ origen: 'ORDINARIO', esCreditoDeCambio: false, cobro: expect.anything() })
  })

  it('también si lo pagó un crédito de Cambio', async () => {
    const cobro = { ...COBRO, tenderType: { systemKind: 'EXCHANGE_CREDIT' }, order: { workOrder: { id: 'e1', number: 142 } } }
    const base = { payment: { findFirst: jest.fn().mockResolvedValue(cobro) }, exchangeCreditLink: { findFirst: jest.fn() } } as any
    expect(await origenDelDinero(base, 'v1', 'p1')).toMatchObject({ esCreditoDeCambio: true, esDeEncargo: 'E-0142' })
  })

  it.each([
    ['POS', A_ENCARGOS],
    ['PANEL', A_ENCARGOS],
    ['MCP', A_ENCARGOS],
    ['TPV', ADMITIDO],
  ] as const)('el permiso de %s lo decide con ese folio', async (entrada, decision) => {
    const pedido = { venueId: 'v1', entrada, paymentIds: ['p1'], medio: undefined, repartida: false }
    expect(await destinoDeLosCobros(db({ id: 'e1', number: 142 }), pedido)).toEqual(decision)
  })
})
