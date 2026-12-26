/**
 * hz:fa9494ad:D14: el anticipo de una reserva, pagado en línea y aplicado a la cuenta de su llegada, no se devuelve por NINGUNA
 * entrada de la caja (POS, panel, terminal, MCP) ni por ningún medio: regresa a la tarjeta sólo por la reservación. La decisión
 * sale ANTES de pedir permiso o PIN, y es la misma que aplican los escritores.
 */
import {
  decidirDestinoDelReembolso,
  errorDeNoAdmitido,
  origenDelDinero,
  type EntradaDelReembolso,
} from '@/services/shared/destinoDelReembolso'
import { MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA } from '@/services/reservation/reservationPrepaymentPredicates'

const pagadoEnLinea = {
  method: 'OTHER',
  source: 'OTHER',
  externalSource: null,
  tenderSatFormaPago: null,
  fundsFlow: 'EXTERNAL_RECORDED',
  tenderTypeId: 'tender-linea',
  tenderCountsAsCash: false,
  tenderSystemKind: 'RESERVATION_PREPAYMENT',
}

const ENTRADAS: EntradaDelReembolso[] = ['POS', 'PANEL', 'TPV', 'MCP']
const MEDIOS = [undefined, 'CASH', 'BANK_TRANSFER', 'OTRO_DESCONOCIDO'] as const

describe('decidirDestinoDelReembolso · «Pagado en línea» sólo regresa por la reservación', () => {
  it.each(ENTRADAS.flatMap(entrada => MEDIOS.map(medio => [entrada, medio] as const)))(
    '🔴 %s · medio %s ⇒ no admitido, con el porqué',
    (entrada, medio) => {
      const decision = decidirDestinoDelReembolso({ entrada, origen: 'ORDINARIO', medio, esCreditoDeCambio: false, cobro: pagadoEnLinea })
      expect(decision).toEqual({
        admitido: false,
        codigo: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
        mensaje:
          'Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.',
        dondeIr: [],
      })
    },
  )

  it.each(ENTRADAS)('%s · el que pidió el personal manda a la cita, con «Devolver anticipo» (hz:0e9fdf20:D1)', entrada => {
    const cobro = { ...pagadoEnLinea, processorData: { reservationId: 'r1', depositRequestedAt: '2026-12-24T18:00:00.000Z' } }
    expect(decidirDestinoDelReembolso({ entrada, origen: 'ORDINARIO', medio: undefined, esCreditoDeCambio: false, cobro })).toEqual({
      admitido: false,
      codigo: 'NO_ADMITIDO_EN_ESTA_ENTRADA',
      mensaje:
        'Este anticipo se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver anticipo». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.',
      dondeIr: [],
    })
  })

  it('la decisión lee de la base quién lo pidió', async () => {
    const fila = { ...pagadoEnLinea, tenderType: { systemKind: 'RESERVATION_PREPAYMENT' }, processorData: { depositRequestedAt: 'x' } }
    const findFirst = jest.fn().mockResolvedValue(fila)
    const { cobro } = await origenDelDinero({ payment: { findFirst } } as any, 'v1', 'p1')
    expect(findFirst.mock.calls[0][0].select).toMatchObject({ processorData: true })
    expect(cobro).toMatchObject({ processorData: { depositRequestedAt: 'x' } })
  })

  it.each(ENTRADAS)('🔴 %s · a saldo a favor ⇒ el 422 de siempre (las apps publicadas lo reconocen), con su motivo', entrada => {
    const decision = decidirDestinoDelReembolso({
      entrada,
      origen: 'ORDINARIO',
      medio: 'STORE_CREDIT',
      esCreditoDeCambio: false,
      cobro: pagadoEnLinea,
    })
    expect(decision).toMatchObject({ admitido: false, codigo: 'STORE_CREDIT_NOT_ALLOWED', estado: 422, dondeIr: [] })
    expect((decision as { mensaje: string }).mensaje).toMatch(/reservación/)
  })

  it('un escritor que no trae el cobro completo lo declara con la bandera, y sale igual', () => {
    expect(
      decidirDestinoDelReembolso({
        entrada: 'TPV',
        origen: 'ORDINARIO',
        medio: undefined,
        esCreditoDeCambio: false,
        esPagadoEnLinea: true,
      }),
    ).toMatchObject({ admitido: false, mensaje: MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA })
  })

  it('el rechazo es un 400 con su código y sin «a dónde ir» dentro de la caja', () => {
    const decision = decidirDestinoDelReembolso({
      entrada: 'POS',
      origen: 'ORDINARIO',
      medio: undefined,
      esCreditoDeCambio: false,
      cobro: pagadoEnLinea,
    })
    if (decision.admitido) throw new Error('debía rechazar')
    const error = errorDeNoAdmitido(decision)
    expect(error.statusCode).toBe(400)
    expect(error.message).toBe(MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA)
  })

  it('regresión: el mismo cobro con un medio propio del negocio se sigue devolviendo por el mismo medio', () => {
    expect(
      decidirDestinoDelReembolso({
        entrada: 'POS',
        origen: 'ORDINARIO',
        medio: undefined,
        esCreditoDeCambio: false,
        cobro: { ...pagadoEnLinea, tenderSystemKind: null },
      }),
    ).toEqual({ admitido: true, destinoEfectivo: 'MISMO_MEDIO', permisoRequerido: 'payments:refund' })
  })
})
