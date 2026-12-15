/**
 * hz:80ad6cb1:D2 (paso B): la tarjeta de la cuenta de una mesa la arma el SERVIDOR, con la misma aritmética con la que se cobra.
 *
 * Casos de la promesa (`docs/audit/2026-12-12-d2-mesas-tpv/b-promesa.md` del workspace, v3): la cortesía encima de un fijo dice lo
 * que de verdad rebajó (r3 #1), un cargo que la cabecera ya no cobra no se «cuadra» con un renglón inventado (b-r2 #3), el estado
 * sale del cierre guardado (b-r2 #4), y siempre Σ renglones = Total y Total − Ya pagado − En curso = Restante.
 */

import { Decimal } from '@prisma/client/runtime/library'
import { tarjetaDeLaCuenta, type TarjetaDeLaCuenta } from '@/services/tpv/tarjetaDeLaCuenta'
import { restanteDeLaMesa, type PagoParaElRestante } from '@/services/tpv/restanteDeLaMesa'

function cuenta(overrides: Record<string, any> = {}): any {
  return {
    originSystem: 'AVOQADO',
    source: 'TPV',
    externalId: null,
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    contratoDePrecio: 'IVA_INCLUIDO',
    subtotal: new Decimal('115.00'),
    discountAmount: new Decimal('0.00'),
    serviceChargeAmount: new Decimal('0.00'),
    taxAmount: new Decimal('0.00'),
    tipAmount: new Decimal('0.00'),
    total: new Decimal('115.00'),
    thirdPartyCashDue: null,
    cashTipDue: null,
    ...overrides,
  }
}

const t = (min: number) => new Date(Date.UTC(2026, 11, 13, 1, min))
const fila = (id: string, name: string, amount: string, min: number) => ({ id, name, amount: new Decimal(amount), createdAt: t(min) })

let n = 0
const pago = (amount: string, extra: Record<string, any> = {}): PagoParaElRestante =>
  ({
    id: `pay-${++n}`,
    amount: new Decimal(amount),
    tipAmount: new Decimal('0.00'),
    type: 'REGULAR',
    status: 'COMPLETED',
    reopenedAmount: null,
    reopenedTipAmount: null,
    ...extra,
  }) as any

const resumen = (tarjeta: TarjetaDeLaCuenta | null) => tarjeta?.renglones.map(r => `${r.etiqueta} ${r.importe}`)

/** Las dos sumas que la promesa garantiza; corre sobre cada tarjeta que sí sale. */
function cuadra(tarjeta: TarjetaDeLaCuenta) {
  expect(tarjeta.desglose).toBe(true)
  const suma = tarjeta.renglones.reduce((s, r) => s.plus(r.importe), new Decimal(0))
  expect(suma.toNumber()).toBe(tarjeta.total)
  if (tarjeta.estado === 'ABIERTA') {
    expect(tarjeta.restante).toBe(Math.max(0, new Decimal(tarjeta.total).minus(tarjeta.pagado).minus(tarjeta.enCurso).toNumber()))
  } else {
    expect(tarjeta.restante).toBe(0)
  }
}

describe('tarjetaDeLaCuenta (hz:80ad6cb1:D2)', () => {
  it('cuenta sin descuentos: Subtotal y Restante = Total', () => {
    const tarjeta = tarjetaDeLaCuenta(cuenta(), [], [], [])!
    expect(resumen(tarjeta)).toEqual(['Subtotal 115'])
    expect(tarjeta).toMatchObject({ estado: 'ABIERTA', total: 115, pagado: 0, enCurso: 0, restante: 115 })
    cuadra(tarjeta)
  })

  it('r3 #1: un fijo de $20 y luego una cortesía de toda la cuenta → la cortesía rebaja $95, no $115', () => {
    const orden = cuenta({ discountAmount: new Decimal('135.00'), total: new Decimal('0.00') })
    const descuentos = [fila('d-cortesia', 'Cortesía', '115.00', 2), fila('d-fijo', 'Fijo $20', '20.00', 1)]
    const tarjeta = tarjetaDeLaCuenta(orden, descuentos, [], [])!
    expect(resumen(tarjeta)).toEqual(['Subtotal 115', 'Fijo $20 -20', 'Cortesía -95'])
    expect(tarjeta.renglones.map(r => r.id)).toEqual([null, 'd-fijo', 'd-cortesia'])
    expect(tarjeta).toMatchObject({ total: 0, restante: 0 })
    cuadra(tarjeta)
  })

  it('mismo minuto: el orden lo desempata el id, no el orden en que llegan', () => {
    const orden = cuenta({ discountAmount: new Decimal('135.00') })
    const tarjeta = tarjetaDeLaCuenta(orden, [fila('b', 'Segundo', '115.00', 1), fila('a', 'Primero', '20.00', 1)], [], [])!
    expect(resumen(tarjeta)).toEqual(['Subtotal 115', 'Primero -20', 'Segundo -95'])
  })

  it('un descuento sólo en la cabecera (cuenta vieja, cortesía de un producto) sale como «Descuentos», sin id', () => {
    const tarjeta = tarjetaDeLaCuenta(cuenta({ discountAmount: new Decimal('30.00') }), [fila('d1', '10 %', '11.50', 1)], [], [])!
    expect(resumen(tarjeta)).toEqual(['Subtotal 115', '10 % -11.5', 'Descuentos -18.5'])
    expect(tarjeta.renglones[2].id).toBeNull()
    expect(tarjeta.total).toBe(85)
    cuadra(tarjeta)
  })

  it('las filas rebajan más de lo que la cabecera acredita → sólo los totales (desglose: false), nunca un renglón inventado', () => {
    const sinDesglose = tarjetaDeLaCuenta(cuenta(), [fila('d1', 'Fijo', '20.00', 1)], [], [])!
    expect(sinDesglose.desglose).toBe(false)
    expect(sinDesglose.renglones).toEqual([])
    expect(sinDesglose.total).toBe(115)
    expect(sinDesglose.restante).toBe(115)
  })

  it('cargos por servicio: su fila, o «Cobros por servicio» si sólo los trae la cabecera', () => {
    const conFila = tarjetaDeLaCuenta(
      cuenta({ serviceChargeAmount: new Decimal('15.00') }),
      [],
      [fila('c1', 'Servicio 10 %', '15.00', 1)],
      [],
    )!
    expect(resumen(conFila)).toEqual(['Subtotal 115', 'Servicio 10 % 15'])
    expect(conFila.total).toBe(130)
    cuadra(conFila)

    const soloCabecera = tarjetaDeLaCuenta(cuenta({ serviceChargeAmount: new Decimal('15.00') }), [], [], [])!
    expect(resumen(soloCabecera)).toEqual(['Subtotal 115', 'Cobros por servicio 15'])
    cuadra(soloCabecera)
  })

  it('b-r2 #3 / b-r3 #4: todo anulado deja la cabecera del cargo en 0 y su fila en $15 → sólo los totales, nunca «Cargo $15» con Total $0', () => {
    const orden = cuenta({ subtotal: new Decimal('0.00'), serviceChargeAmount: new Decimal('0.00'), total: new Decimal('0.00') })
    const sinDesglose = tarjetaDeLaCuenta(orden, [], [fila('c1', 'Servicio', '15.00', 1)], [])!
    expect(sinDesglose.desglose).toBe(false)
    expect(sinDesglose.renglones).toEqual([])
    expect(sinDesglose.total).toBe(0)
  })

  it('IVA aparte: su renglón; con IVA incluido no sale', () => {
    const aparte = tarjetaDeLaCuenta(cuenta({ contratoDePrecio: 'IVA_APARTE', taxAmount: new Decimal('18.40') }), [], [], [])!
    expect(resumen(aparte)).toEqual(['Subtotal 115', 'IVA 18.4'])
    expect(aparte.total).toBe(133.4)
    cuadra(aparte)

    const incluido = tarjetaDeLaCuenta(cuenta({ taxAmount: new Decimal('15.86') }), [], [], [])!
    expect(resumen(incluido)).toEqual(['Subtotal 115'])
  })

  it('abono con propina (el caso de D4): Propina sale, Ya pagado la trae y Restante es lo que falta de la cuenta', () => {
    const orden = cuenta({ subtotal: new Decimal('50.00'), paymentStatus: 'PARTIAL' })
    const pagos = [pago('25.00', { tipAmount: new Decimal('10.00') })]
    const tarjeta = tarjetaDeLaCuenta(orden, [], [], pagos)!
    expect(resumen(tarjeta)).toEqual(['Subtotal 50', 'Propina 10'])
    expect(tarjeta).toMatchObject({ total: 60, pagado: 35, restante: 25 })
    expect(tarjeta.restante).toBe(restanteDeLaMesa(orden, pagos))
    cuadra(tarjeta)
  })

  it('un cobro en curso (QR vigente) aparta su importe; uno fallido no', () => {
    const tarjeta = tarjetaDeLaCuenta(cuenta(), [], [], [pago('40.00', { status: 'PENDING' }), pago('30.00', { status: 'FAILED' })])!
    expect(tarjeta).toMatchObject({ pagado: 0, enCurso: 40, restante: 75 })
    cuadra(tarjeta)
  })

  it('b-r2 #4: el estado sale del cierre guardado', () => {
    const pagada = tarjetaDeLaCuenta(cuenta({ paymentStatus: 'PAID' }), [], [], [pago('114.99')])!
    expect(pagada).toMatchObject({ estado: 'SALDADA', restante: 0, enCurso: 0 })
    cuadra(pagada)

    const cerrada = tarjetaDeLaCuenta(cuenta({ status: 'COMPLETED' }), [], [], [])!
    expect(cerrada).toMatchObject({ estado: 'SALDADA', restante: 0 })

    const anulada = tarjetaDeLaCuenta(cuenta({ status: 'CANCELLED', paymentStatus: 'PAID' }), [], [], [pago('115.00')])!
    expect(anulada).toMatchObject({ estado: 'ANULADA', restante: 0 })
  })

  it('cuentas de otro sistema o de reparto en efectivo: no hay tarjeta (se quedan como hoy)', () => {
    expect(tarjetaDeLaCuenta(cuenta({ originSystem: 'SOFTRESTAURANT' }), [], [], [])).toBeNull()
    expect(tarjetaDeLaCuenta(cuenta({ source: 'POS', externalId: 'soft-1' }), [], [], [])).toBeNull()
    expect(tarjetaDeLaCuenta(cuenta({ thirdPartyCashDue: new Decimal('20.00') }), [], [], [])).toBeNull()
  })

  it('regresión: el Restante es siempre el amount_left que ya lee la TPV', () => {
    const orden = cuenta({ discountAmount: new Decimal('20.00'), paymentStatus: 'PARTIAL' })
    const pagos = [pago('30.00'), pago('5.00', { status: 'PROCESSING' })]
    const tarjeta = tarjetaDeLaCuenta(orden, [fila('d1', 'Fijo', '20.00', 1)], [], pagos)!
    expect(tarjeta.restante).toBe(restanteDeLaMesa(orden, pagos))
    expect(tarjeta).toMatchObject({ total: 95, pagado: 30, enCurso: 5, restante: 60 })
    cuadra(tarjeta)
  })
})
