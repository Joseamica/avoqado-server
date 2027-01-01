import { Prisma } from '@prisma/client'
import { porQueNoSePuedeCambiar } from '@/services/workOrders/cambioDePrecio'

const D = (n: number) => new Prisma.Decimal(n)
const SE_PUEDE = null
const PAGADO = [
  'ALREADY_PAID',
  'Este encargo ya está pagado: su precio ya no baja. Si le vas a regresar dinero, hazlo en «Dinero» y quita este cambio.',
]
const devuelve = (recibido: string, cuanto: string) => [
  'REFUND_FIRST',
  `Ya recibiste ${recibido}. Devuelve ${cuanto} antes de bajar el precio.`,
]
const CORRIGE = ['REFUND_FIRST', 'Corrige primero lo recibido antes de usar Avoqado.']
const MENOS_QUE_ANTES = (cuanto: string) => [
  'REFUND_FIRST',
  `El precio no puede ser menor que los ${cuanto} que recibiste antes de usar Avoqado.`,
]
const POR_UN_CENTAVO = (deja: string) => ['ONE_CENT', `El precio no puede cambiar por sólo $0.01. Déjalo en ${deja}.`]
const FALTA_UN_CENTAVO = (deja: string) => ['ONE_CENT', `Con eso faltaría $0.01. Deja el precio en ${deja}.`]

/**
 * `vale` y `recibido` son de la cuenta sin cerrar; sin `vale`, no hay ninguna. `entro` es todo lo recibido, también lo de antes: si no se
 * dice, las cerradas se pagaron enteras.
 */
type Situacion = {
  antes: number | null
  vale?: number
  recibido?: number
  recibidoAntes?: number
  entro?: number
  huboCuenta?: boolean
  huboCobro?: boolean
}
const revisar = (s: Situacion, ahora: number) => {
  const no = porQueNoSePuedeCambiar({
    antes: s.antes === null ? null : D(s.antes),
    ahora: D(ahora),
    recibidoEnLaAbierta: D(s.recibido ?? 0),
    valeLaAbierta: s.vale === undefined ? null : D(s.vale),
    recibidoAntes: D(s.recibidoAntes ?? 0),
    recibido: D(s.entro ?? (s.antes ?? 0) - (s.vale ?? 0) + (s.recibido ?? 0)),
    huboCuenta: s.huboCuenta ?? s.vale !== undefined,
    huboCobro: s.huboCobro ?? !!s.recibido,
  })
  return no && [no.code, no.message]
}

describe('Encargos: por qué no se puede cambiar el precio', () => {
  const SIN_APROBAR: Situacion = { antes: null }
  const SIN_APROBAR_CON_ANTES: Situacion = { antes: null, recibidoAntes: 3000 }
  const SIN_CUENTA: Situacion = { antes: 1000 }
  const SIN_CUENTA_CON_ANTES: Situacion = { antes: 1000, recibidoAntes: 300 }
  const PRINCIPAL: Situacion = { antes: 1000, vale: 1000, recibido: 800 }
  const PRINCIPAL_SIN_ABONOS: Situacion = { antes: 1000, vale: 1000 }
  const PRINCIPAL_CON_ANTES: Situacion = { antes: 1000, vale: 700, recibido: 500, recibidoAntes: 300 }
  const PRINCIPAL_CON_ANTES_SIN_ABONOS: Situacion = { antes: 1000, vale: 700, recibidoAntes: 300 }
  const ADICIONAL: Situacion = { antes: 1200, vale: 200, recibido: 50 }
  const ADICIONAL_SIN_ABONOS: Situacion = { antes: 1200, vale: 200 }
  const PRINCIPAL_CON_ANTES_Y_DEVUELTO: Situacion = { ...PRINCIPAL_CON_ANTES_SIN_ABONOS, huboCobro: true }
  const ADICIONAL_TRAS_PERDONAR: Situacion = { antes: 1500, vale: 500, recibido: 300, entro: 1000 } // de los $1,000, se perdonaron $300
  const PAGADAS: Situacion = { antes: 1000, huboCuenta: true, huboCobro: true }
  const PAGADAS_CON_ANTES: Situacion = { ...PAGADAS, antes: 10_000, recibidoAntes: 3000 }

  it.each<[string, Situacion, number, unknown]>([
    ['sin aprobar, lo que sea', SIN_APROBAR, 800, SE_PUEDE],
    ['sin aprobar, de $0', SIN_APROBAR, 0, SE_PUEDE],
    ['sin aprobar, de $0.01: nadie podría cobrarlo', SIN_APROBAR, 0.01, FALTA_UN_CENTAVO('$0.00')],
    ['sin aprobar, por menos de lo recibido antes', SIN_APROBAR_CON_ANTES, 2500, CORRIGE],
    ['sin aprobar, justo lo recibido antes', SIN_APROBAR_CON_ANTES, 3000, SE_PUEDE],
    ['sin aprobar, $0.01 más que lo recibido antes', SIN_APROBAR_CON_ANTES, 3000.01, FALTA_UN_CENTAVO('$3,000.00')],

    ['sin cuenta, sube', SIN_CUENTA, 1200, SE_PUEDE],
    ['sin cuenta, baja', SIN_CUENTA, 800, SE_PUEDE],
    ['sin cuenta, igual', SIN_CUENTA, 1000, SE_PUEDE],
    ['sin cuenta, +$0.01', SIN_CUENTA, 1000.01, POR_UN_CENTAVO('$1,000.00')],
    ['sin cuenta, −$0.01', SIN_CUENTA, 999.99, POR_UN_CENTAVO('$1,000.00')],
    ['sin cuenta, baja justo a lo recibido antes', SIN_CUENTA_CON_ANTES, 300, SE_PUEDE],
    ['sin cuenta, baja más que lo recibido antes', SIN_CUENTA_CON_ANTES, 299, CORRIGE],
    ['sin cuenta, deja $0.01 sobre lo recibido antes', SIN_CUENTA_CON_ANTES, 300.01, FALTA_UN_CENTAVO('$300.00')],

    ['la principal, sube', PRINCIPAL, 1200, SE_PUEDE],
    ['la principal, baja dentro de lo que falta', PRINCIPAL, 900, SE_PUEDE],
    ['la principal, baja justo a lo pagado', PRINCIPAL, 800, SE_PUEDE],
    ['la principal, baja más', PRINCIPAL, 700, devuelve('$800.00', '$100.00')],
    ['la principal, igual', PRINCIPAL, 1000, SE_PUEDE],
    ['la principal, +$0.01', PRINCIPAL, 1000.01, POR_UN_CENTAVO('$1,000.00')],
    ['la principal, −$0.01', PRINCIPAL, 999.99, POR_UN_CENTAVO('$1,000.00')],
    ['la principal, deja $0.01', PRINCIPAL, 800.01, FALTA_UN_CENTAVO('$800.00')],
    ['la principal sin abonos, baja a $0', PRINCIPAL_SIN_ABONOS, 0, SE_PUEDE],
    ['la principal, baja justo a lo recibido antes y después', PRINCIPAL_CON_ANTES, 800, SE_PUEDE],
    ['la principal, baja más que lo recibido antes y después', PRINCIPAL_CON_ANTES, 700, devuelve('$800.00', '$100.00')],
    [
      'la principal con abonos, baja hasta de lo recibido antes, que ya no se corrige',
      PRINCIPAL_CON_ANTES,
      200,
      MENOS_QUE_ANTES('$300.00'),
    ],
    ['la principal con su abono ya regresado: tampoco se corrige', PRINCIPAL_CON_ANTES_Y_DEVUELTO, 200, MENOS_QUE_ANTES('$300.00')],
    ['la principal sin abonos, baja justo a lo recibido antes', PRINCIPAL_CON_ANTES_SIN_ABONOS, 300, SE_PUEDE],
    ['la principal sin abonos, baja más que lo recibido antes', PRINCIPAL_CON_ANTES_SIN_ABONOS, 200, CORRIGE],

    ['el Adicional, sube', ADICIONAL, 1300, SE_PUEDE],
    ['el Adicional, baja dentro de lo que falta', ADICIONAL, 1100, SE_PUEDE],
    ['el Adicional, baja justo a lo pagado', ADICIONAL, 1050, SE_PUEDE],
    ['el Adicional, baja más', ADICIONAL, 1040, devuelve('$1,050.00', '$10.00')],
    ['el Adicional, baja todo lo que vale', ADICIONAL, 1000, devuelve('$1,050.00', '$50.00')],
    ['el Adicional, baja más de lo que vale', ADICIONAL, 999, PAGADO],
    ['el Adicional, igual', ADICIONAL, 1200, SE_PUEDE],
    ['el Adicional, +$0.01', ADICIONAL, 1200.01, POR_UN_CENTAVO('$1,200.00')],
    ['el Adicional, −$0.01', ADICIONAL, 1199.99, POR_UN_CENTAVO('$1,200.00')],
    ['el Adicional, deja $0.01', ADICIONAL, 1050.01, FALTA_UN_CENTAVO('$1,050.00')],
    ['el Adicional, baja más tras perdonar: lo perdonado no se recibió', ADICIONAL_TRAS_PERDONAR, 1200, devuelve('$1,000.00', '$100.00')],
    ['el Adicional sin abonos, baja todo lo que vale', ADICIONAL_SIN_ABONOS, 1000, SE_PUEDE],

    ['todas pagadas, sube', PAGADAS, 1200, SE_PUEDE],
    ['todas pagadas, baja', PAGADAS, 900, PAGADO],
    ['todas pagadas, baja hasta de lo recibido antes', PAGADAS_CON_ANTES, 2500, MENOS_QUE_ANTES('$3,000.00')],
    ['todas pagadas, baja sin llegar a lo recibido antes', PAGADAS_CON_ANTES, 9000, PAGADO],
    ['todas pagadas, igual', PAGADAS, 1000, SE_PUEDE],
    ['todas pagadas, +$0.01', PAGADAS, 1000.01, POR_UN_CENTAVO('$1,000.00')],
    ['todas pagadas, −$0.01', PAGADAS, 999.99, POR_UN_CENTAVO('$1,000.00')],
  ])('%s', (_caso, situacion, ahora, esperado) => expect(revisar(situacion, ahora)).toEqual(esperado))
})
