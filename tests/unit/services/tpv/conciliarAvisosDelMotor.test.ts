/**
 * Qué dice el caso de dinero de una venta del MOTOR que Blumon aprobó y Avoqado no puede explicar (hz:4583764e:D3), y qué no dice
 * nunca: datos de la tarjeta, ni una sucursal que no venga del reporte de la terminal. Cuándo nace, contra Postgres real:
 * `tests/integration/payments/conciliarAvisosDelMotor.integration.test.ts`.
 */
import { Prisma } from '@prisma/client'
import { casoDelAviso, type AvisoSinCaso } from '@/services/tpv/avisoDelMotor'

const FOLIO = '0123456789abcdef0123456789abcdef'
const PIDE = '; confirma en el portal de Blumon y revisa que siga abierto antes de hablar con el negocio.'
/** Sin pago registrado, además dice qué pasa con la cuenta de la tablet. */
const APARTADA =
  ' Si fue de la tablet y su cuenta sigue apartada, se suelta al registrarse o al cerrar esto como «Devuelto». Si la terminal ya había dicho que no se cobró, está libre: revisa que no se haya cobrado otra vez.'

const aviso = ({ importe = '20.00', ...cambios }: Partial<AvisoSinCaso> & { importe?: string | null } = {}): AvisoSinCaso => ({
  id: 'aviso1',
  createdAt: new Date('2026-12-21T18:00:00.000Z'),
  payload: {
    amount: importe,
    serialNumber: '9900000001',
    authorizationCode: '123456',
    reference: FOLIO,
    operationNumber: 7002,
    dateTransaction: '21/12/2026 12:00:00',
    business: 'COMERCIO',
    codeResponse: '00',
    // Lo que nunca debe llegar al caso.
    lastFour: '1234',
    bank: 'BANCO',
    cardType: 'CREDITO',
    brand: 'VISA',
  },
  folio: FOLIO,
  operacion: '7002',
  codigo: '00',
  repetido: false,
  operacionAnterior: null,
  pagos: 0,
  cancelado: false,
  pagoVenueId: null,
  registrado: null,
  reporteVenueId: 'sucursal1',
  reporte: 'TX_008',
  posibles: 'Una (s1), Otra (s2)',
  ...cambios,
})
const motivo = (cambios: Parameters<typeof aviso>[0]) => (casoDelAviso(aviso(cambios)).expectedState as { motivo: string }).motivo

describe('casoDelAviso', () => {
  it('un aprobado sin pago ni reverso: el caso completo, con lo que reportó la terminal y sin nada de la tarjeta', () => {
    expect(casoDelAviso(aviso())).toEqual({
      category: 'BLUMON_CHARGE_WITHOUT_PAYMENT',
      key: 'blumon-huerfano:aviso1',
      venueId: 'sucursal1',
      amount: '20.00',
      expectedState: { motivo: `Blumon aprobó este cobro y no está en Avoqado ni consta su reverso${PIDE}${APARTADA}` },
      observedState: {
        eventLogId: 'aviso1',
        recibido: '2026-12-21T18:00:00.000Z',
        amount: '20.00',
        serialNumber: '9900000001',
        authorizationCode: '123456',
        reference: FOLIO,
        operationNumber: 7002,
        dateTransaction: '21/12/2026 12:00:00',
        business: 'COMERCIO',
        codeResponse: '00',
        detalle: 'Reverso de la terminal: TX_008',
      },
    })
  })

  it('Blumon canceló un cobro registrado: lo dice, aunque el pago sea por otro importe, y sin reporte su negocio es el del pago', () => {
    const cambios = { cancelado: true, pagos: 1, registrado: new Prisma.Decimal(15), reporteVenueId: null, pagoVenueId: 'sucursal2' }
    expect(motivo(cambios)).toBe(`Blumon canceló este cobro y en Avoqado sigue registrado: falta registrar su devolución${PIDE}`)
    expect(casoDelAviso(aviso(cambios)).venueId).toBe('sucursal2')
    expect(casoDelAviso(aviso({ reporteVenueId: null, pagoVenueId: 'sucursal2' })).venueId).toBeNull()
  })

  it.each([
    ['las dos con número', '7001', '7002', '7001 y 7002'],
    ['falta la primera', null, '7002', 'sin número y 7002'],
    ['falta la segunda', '7001', null, '7001 y sin número'],
  ])('el segundo aviso del mismo folio nombra las dos operaciones y queda marcado: %s', (_, operacionAnterior, operacion, dos) => {
    // Gana aunque también haya dos pagos, sea un aprobado parcial o el pago sea por otro importe.
    const cambios = { repetido: true, operacionAnterior, operacion, pagos: 2, codigo: '10', registrado: new Prisma.Decimal(15) }

    expect(motivo(cambios)).toBe(`Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones ${dos})${PIDE}`)
    expect(casoDelAviso(aviso(cambios)).observedState).toMatchObject({ repetido: true })
  })

  it('dos pagos con el mismo folio: lo dice, y gana sobre el aprobado parcial', () => {
    expect(motivo({ pagos: 2, codigo: '10' })).toBe(`Hay 2 pagos registrados con este folio${PIDE}`)
  })

  it.each([
    ['20.00', '$20.00'],
    ['1,234.50', '$1,234.50'],
    [null, '$?'],
  ])('aprobado parcial de %s: sin monto, con lo que dijo Blumon tal como llegó', (importe, dicho) => {
    const cambios = { codigo: '10', importe }

    expect(motivo(cambios)).toBe(`Blumon aprobó sólo una parte (Blumon dijo ${dicho}) y no consta su reverso${PIDE}${APARTADA}`)
    expect(casoDelAviso(aviso(cambios)).amount).toBeNull()
  })

  it.each([
    ['640.00', 600, 'Blumon cobró $640.00 y en Avoqado quedó registrado por $600.00'],
    ['1,234.50', 1234.5, 'Blumon cobró $1,234.50 y en Avoqado quedó registrado por $1234.50'],
    [null, 20, 'Blumon cobró $? y en Avoqado quedó registrado por $20.00'],
  ])('el pago está por otro importe (Blumon dijo %s): los dos, el de Blumon tal como llegó', (importe, registrado, dicho) => {
    expect(motivo({ importe, pagos: 1, registrado: new Prisma.Decimal(registrado) })).toBe(`${dicho}${PIDE}`)
  })

  it('un importe que no es un número limpio: sin monto y con su texto a la vista', () => {
    expect(casoDelAviso(aviso({ importe: '1,234.50' }))).toMatchObject({ amount: null, observedState: { amount: '1,234.50' } })
  })

  it.each([
    ['Una (s1), Otra (s2)', 'Una (s1), Otra (s2)'],
    [null, 'ninguna conocida'],
  ])('sin reporte de la terminal queda sin negocio, y las posibles (%s) son sólo una pista', (posibles, pista) => {
    const caso = casoDelAviso(aviso({ reporteVenueId: null, reporte: null, posibles }))

    expect(caso.venueId).toBeNull()
    expect(caso.observedState).toMatchObject({ detalle: `Sucursales posibles: ${pista}` })
    // El disparador de la base la copiaría como negocio del caso.
    expect(caso.observedState).not.toHaveProperty('venueId')
  })
})
