/**
 * Planes libres B4 · P6 T1: el caso de una factura pagada que no respalda un plan. Una sola regla (`llaveDelCaso`), que compara lo que el
 * periodo decía antes con lo que acaba de escribir la entrega: cada evidencia es su propio caso, y lo que no trae dinero nuevo no abre nada.
 */
import { Prisma } from '@prisma/client'
import {
  casoDeDisputaGanada,
  casoDeFacturaSinEntregar,
  casoDeSaldoSinRespaldo,
  llaveDelCaso,
} from '@/services/moneyCases/facturaPagadaSinEntregar'

const SELLO = new Date('2026-12-01T10:00:00.000Z')
const AHORA = new Date('2026-12-05T12:00:00.123Z')
const FACTURA = 'factura-pagada-sin-entregar:in_1'
const CON_HORA = `${FACTURA}:2026-12-05T12:00:00.123Z`

type Lectura = { valido?: boolean; pagado?: number; devuelto?: number; disputa?: boolean }
/** Un periodo de $578.84; sin decir otra cosa, sellado, sin devolución ni disputa. */
const periodo = ({ valido = false, pagado = 578.84, devuelto = 0, disputa = false }: Lectura = {}) => ({
  stripeInvoiceId: 'in_1',
  revertidoAt: valido ? null : SELLO,
  fundedAmount: new Prisma.Decimal(pagado),
  refundedAmount: new Prisma.Decimal(devuelto),
  disputed: disputa,
  updatedAt: AHORA,
})

describe('llaveDelCaso: una evidencia, un caso', () => {
  it.each<[string, Lectura | null, Lectura, string | null]>([
    // El periodo respalda el plan, o no queda dinero de la dueña: nunca hay caso.
    ['la primera entrega, válida', null, { valido: true }, null],
    ['válido, con una devolución parcial que no lo apaga', { valido: true }, { valido: true, devuelto: 100 }, null],
    ['sellado que vuelve a respaldar el plan', { disputa: true }, { valido: true }, null],
    ['devuelto entero', { valido: true }, { devuelto: 578.84 }, null],
    ['devuelto entero antes de entregarse', null, { devuelto: 578.84 }, null],
    ['pagado $0: todo era un crédito que se perdió', { valido: true }, { pagado: 0 }, null],
    ['la disputa se gana y ya estaba devuelto entero', { disputa: true }, { devuelto: 578.84 }, null],
    // Nunca se había entregado: la llave de la factura (la misma del barrido).
    ['nunca se entregó: su contrato terminó en medio', null, {}, FACTURA],
    ['nunca se entregó: en disputa desde antes', null, { disputa: true }, FACTURA],
    // Acaba de perder su plan: su propio caso, con la hora.
    ['pierde el crédito', { valido: true }, { pagado: 378.84 }, CON_HORA],
    ['se abre una disputa', { valido: true }, { disputa: true }, CON_HORA],
    ['pierde el crédito con una parte devuelta', { valido: true }, { pagado: 378.84, devuelto: 100 }, CON_HORA],
    // Ya lo había perdido: sólo si volvió dinero a Avoqado.
    ['sellado sin cambio (el mismo aviso, otra vuelta del conciliador)', {}, {}, null],
    ['la disputa sigue abierta o se pierde', { disputa: true }, { disputa: true }, null],
    ['sellado y ahora en disputa: el dinero lo tiene el banco', {}, { disputa: true }, null],
    ['sellado y se devuelve una parte', {}, { devuelto: 100 }, null],
    ['la disputa se gana', { disputa: true }, {}, CON_HORA],
    ['la disputa se gana con una parte devuelta', { disputa: true, devuelto: 100 }, { devuelto: 100 }, CON_HORA],
    ['la devolución entera falla', { devuelto: 578.84 }, {}, CON_HORA],
    ['falla una de sus dos devoluciones', { devuelto: 578.84 }, { devuelto: 300 }, CON_HORA],
    ['vuelve una parte del crédito', { pagado: 378.84 }, { pagado: 478.84 }, CON_HORA],
  ])('%s', (_caso, antes, ahora, llave) => {
    expect(llaveDelCaso(antes && periodo(antes), periodo(ahora))).toBe(llave)
  })
})

describe('casoDeFacturaSinEntregar: el mismo caso lo abra quien lo abra', () => {
  const textos = {
    esperado: 'Una factura pagada respalda un plan o funciones',
    visto:
      'Stripe cobró esta factura y hoy no respalda su plan ni las funciones que compró: no se pudo entregar, o lo perdió por una devolución, una disputa o un crédito. Si sigue sin lo que compró, primero cancela su suscripción en Stripe, de inmediato, si no lo está. Luego revisa cuánto sigue con Avoqado: devuélvelo o dale una cortesía. Lo que pagó con crédito de su plan o función anterior sólo se le debe si eso ya no le da acceso; si todavía se lo da, no lo devuelvas y quita de Stripe el saldo a favor que le haya sobrado. El saldo a favor que ya tenía y usó aquí, regrésaselo. Si después cambió de plan, revisa antes si su crédito paga el de hoy: devolverlo se lo apagaría.',
  }

  it('el de la entrega: su contrato, su llave y lo que pagó la factura', () => {
    expect(
      casoDeFacturaSinEntregar(
        { venueId: 'venue', contrato: 'contrato', suscripcion: 'sub_1', factura: 'in_1' },
        new Prisma.Decimal('378.84'),
        CON_HORA,
      ),
    ).toEqual({
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      key: CON_HORA,
      venueId: 'venue',
      amount: '378.84',
      expectedState: { texto: textos.esperado, contrato: 'contrato', suscripcion: 'sub_1' },
      observedState: { texto: textos.visto, factura: 'in_1' },
    })
  })

  it('el del conciliador: la compra y el problema, con la llave de la factura; sin leer la factura, sin monto', () => {
    expect(
      casoDeFacturaSinEntregar({ venueId: 'venue', compra: 'compra', suscripcion: null, factura: 'in_1', problema: 'CODIGO' }, null),
    ).toEqual({
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      key: FACTURA,
      venueId: 'venue',
      amount: null,
      expectedState: { texto: textos.esperado, compra: 'compra', suscripcion: null },
      observedState: { texto: textos.visto, factura: 'in_1', problema: 'CODIGO' },
    })
  })

  it('el de la disputa que se gana con su compra ya terminada: su propia llave y lo que volvió, en pesos', () => {
    expect(
      casoDeDisputaGanada({ venueId: 'venue', compra: 'compra', suscripcion: 'sub_1', factura: 'in_1' }, { id: 'dp_1', amount: 57884 }),
    ).toEqual({
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      key: 'disputa-ganada:dp_1',
      venueId: 'venue',
      amount: '578.84',
      expectedState: { texto: textos.esperado, compra: 'compra', suscripcion: 'sub_1' },
      observedState: {
        texto:
          'Avoqado ganó la disputa y ese dinero volvió, pero su compra ya había terminado: hoy no respalda un plan. Revisa en Stripe cuánto sigue con Avoqado: devuélvelo o dale una cortesía.',
        factura: 'in_1',
        disputa: 'dp_1',
      },
    })
  })

  it('el del saldo a favor cuyo pago ya no tiene Avoqado: la llave de ese estado del saldo, lo que hay que quitar y todo lo que tiene', () => {
    expect(
      casoDeSaldoSinRespaldo('venue', 'cus_1', {
        nominal: new Prisma.Decimal('4766.4'),
        valid: new Prisma.Decimal('1815.72'),
        ultimo: 'cbtxn_1',
      }),
    ).toEqual({
      category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
      key: 'saldo-sin-respaldo:cbtxn_1',
      venueId: 'venue',
      amount: '2950.68',
      expectedState: { texto: 'Su saldo a favor en Stripe viene de un pago que sigue con Avoqado' },
      observedState: {
        texto:
          'Le sobró saldo a favor al cambiar de plan o de funciones, y el pago de donde salió ya se devolvió o está en disputa. Quítale de su saldo en Stripe, en la página de su cliente, el importe de este caso, antes de su siguiente cobro: si se queda, ese cobro no le da lo que contrató y no puede contratar nada más. No cierres el caso antes de quitárselo. Si ya se quedó sin lo que contrató, cancela además en Stripe la suscripción de lo que perdió y avísale, para que vuelva a contratar. Si su saldo en Stripe ya no es el que dice este caso, no le quites nada y ciérralo: lo que falte por quitarle saldrá en un caso más nuevo. Si era una disputa y Avoqado la gana, regrésaselo.',
        cliente: 'cus_1',
        saldoAFavor: '4766.40',
      },
    })
  })
})
