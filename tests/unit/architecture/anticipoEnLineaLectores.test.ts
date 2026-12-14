/**
 * hz:fa9494ad:D14 — el mapa de «quién lee ese dinero» no se hace de memoria.
 *
 * «Pagado en línea» (el anticipo de una reserva aplicado a su cuenta) es, como el crédito de un Cambio, un `Payment` que no es
 * dinero nuevo. Dos rondas de auditoría seguían encontrando lectores que no lo sabían. El mapa completo sale de un grep: todo
 * archivo que trata aparte al crédito del Cambio tiene que decir aquí qué hace con el anticipo.
 *
 * Si esta prueba falla: tu archivo empezó (o dejó) de tratar aparte al crédito del Cambio. Decide qué hace con «Pagado en línea»
 * y anótalo abajo: `APARTE` (lo excluye, lo veta o lo rechaza: el archivo debe nombrarlo) o `IGUAL` con su porqué en una línea.
 */
import fs from 'fs'
import path from 'path'

const SRC = path.resolve(__dirname, '../../../src')
const TRATA_APARTE_AL_CAMBIO =
  /isExchangeCreditTenderKind\(|sqlPaymentIsNotExchangeCredit\(|WHERE_PAYMENT_IS(_NOT)?_EXCHANGE_CREDIT|'EXCHANGE_CREDIT'/
const NOMBRA_AL_ANTICIPO = /RESERVATION_PREPAYMENT|ReservationPrepayment|PagadoEnLinea|PAGADO_EN_LINEA|DEL_ANTICIPO/
/** Los módulos del propio Cambio, del saldo a favor y del anticipo no son lectores: son los dueños. */
const DUEÑOS = ['services/exchanges/', 'services/storeCredit/', 'services/reservation/']

const APARTE = 'APARTE'
type Decision = typeof APARTE | `IGUAL: ${string}`

const LECTORES: Record<string, Decision> = {
  // «¿Entró dinero nuevo?» ⇒ el anticipo no cuenta.
  'mcp/tools/payments.ts': APARTE,
  // «Bancos y cajas»: fuera del dinero que llega ese día; el estado de resultados lo sigue contando como ingreso por ventas.
  'services/dashboard/accounting.dashboard.service.ts': APARTE,
  'services/dashboard/generalStats.dashboard.service.ts': APARTE,
  'services/dashboard/sales-summary.dashboard.service.ts': APARTE,
  'services/fiscal/autoPosting.service.ts': APARTE,
  'services/fiscal/cfdi.service.ts': APARTE,
  'services/fiscal/cfdiGlobal.service.ts': APARTE,
  'services/legacy/mergedPayments.service.ts': APARTE,
  'services/superadmin/creditAssessment.service.ts': APARTE,
  // Devolver, mover o escoger ese pago: sólo por la reservación.
  'services/dashboard/refund.dashboard.service.ts': APARTE,
  'services/dashboard/refunds.dashboard.service.ts': APARTE,
  'services/dashboard/tenderType.dashboard.service.ts': APARTE,
  'services/shared/destinoDelReembolso.ts': APARTE,
  'services/shared/reasignarCobro.ts': APARTE,
  'services/tpv/refund.tpv.service.ts': APARTE,
  // «¿Qué se vendió?» y lo que no lo alcanza ⇒ igual que cualquier cobro.
  'jobs/exchange-card-settlement.job.ts': 'IGUAL: la cuenta nueva de un Cambio nunca es la de una llegada',
  'services/dashboard/commission/commission-calculation.service.ts': 'IGUAL: es venta; comisiona, y su reverso la revierte',
  'services/dashboard/indicadoresDelTablero.service.ts': 'IGUAL: cuenta cuentas vendidas, y la de la llegada lo es',
  'services/fiscal/globalPorTratamiento.ts': 'IGUAL: el veto vive en el armado del ticket de la factura global',
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': 'IGUAL: sus acumuladores son sólo de tarjetas de regalo',
  'services/payments/comisionPorCalcular.ts': 'IGUAL: nadie procesó ese pago; nunca trae costo por calcular',
  'services/payments/deferredTransactionCost.service.ts': 'IGUAL: EXTERNAL_RECORDED ya no genera obligación',
  'services/referrals/referralReversalPolicy.service.ts': 'IGUAL: deshacer la llegada anula la cuenta y eso revierte el referido',
  'services/shared/loyaltyOnPaidOrder.ts': 'IGUAL: es pago real de la venta; da puntos',
  'services/shared/puntosAlReembolsar.ts': 'IGUAL: su reverso quita los puntos que dio',
  'services/tpv/paymentEffects.service.ts': 'IGUAL: comisiona y premia; su reverso lo revierte',
  'services/tpv/registroRepetido.ts': 'IGUAL: sólo ve devoluciones con tarjeta; el reverso del anticipo es OTHER',
}

/**
 * Lectores de «¿entró o salió dinero?» que el grep del Cambio NO ve (no tratan aparte a su crédito) y que sí apartan al anticipo.
 * Lista cerrada a mano (Codex c1): si uno empieza a tratar aparte al Cambio, pasa a `LECTORES`.
 */
const LECTORES_QUE_EL_GREP_NO_VE = [
  'services/dashboard/bankReconciliation.service.ts', // depósitos esperados en el banco
  'services/dashboard/paymentSummary.dashboard.service.ts', // tarjetas de «Pagos» (las pestañas sí cuentan el renglón)
  'services/dashboard/salesSummaryCanales.ts', // dinero por canal del Resumen de ventas
]

function archivosTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const ruta = path.join(dir, e.name)
    return e.isDirectory() ? archivosTs(ruta) : e.name.endsWith('.ts') ? [ruta] : []
  })
}

const sinImports = (codigo: string) =>
  codigo
    .split('\n')
    .filter(l => !/^\s*import\s/.test(l))
    .join('\n')

describe('hz:fa9494ad:D14 — todo lector que trata aparte al crédito del Cambio decide qué hace con «Pagado en línea»', () => {
  const encontrados = archivosTs(SRC)
    .map(ruta => ({ rel: path.relative(SRC, ruta).split(path.sep).join('/'), codigo: fs.readFileSync(ruta, 'utf8') }))
    .filter(a => !DUEÑOS.some(d => a.rel.startsWith(d)) && TRATA_APARTE_AL_CAMBIO.test(sinImports(a.codigo)))

  it('la lista revisada es exactamente la de hoy (ni falta uno nuevo ni sobra uno que ya no aplica)', () => {
    expect(encontrados.map(a => a.rel).sort()).toEqual(Object.keys(LECTORES).sort())
  })

  it.each(Object.entries(LECTORES).filter(([, d]) => d === APARTE))('%s nombra al anticipo', rel => {
    expect(fs.readFileSync(path.join(SRC, rel), 'utf8')).toMatch(NOMBRA_AL_ANTICIPO)
  })

  it.each(LECTORES_QUE_EL_GREP_NO_VE)('%s (fuera del grep del Cambio) aparta al anticipo en su código, no sólo en un import', rel => {
    expect(encontrados.map(a => a.rel)).not.toContain(rel)
    expect(sinImports(fs.readFileSync(path.join(SRC, rel), 'utf8'))).toMatch(NOMBRA_AL_ANTICIPO)
  })
})
