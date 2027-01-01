/**
 * hz:be9ff982:D1 — quién lee cuentas y qué hace con una pagada que se prepara AL LLEGAR.
 *
 * Esa cuenta es venta desde el pago y no existe para quien prepara, reimprime o cuenta existencias hasta «Ya llegó». La regla vive en
 * `src/services/online-ordering/alLlegar/visibilidad.ts`; esta prueba detecta TODO archivo de `src/` que lista o suma cuentas y exige que
 * cada uno diga qué es:
 *
 * - `FINANCIERO: <porqué>`: cuenta ventas o dinero; la ve desde el pago, como cualquier venta.
 * - `OPERATIVO: <porqué>` / `INVENTARIO: <porqué>`: no la ve hasta que llega; su código NOMBRA la regla (no basta un import).
 * - `CUBIERTO: <qué otra condición lo protege>`: es operativo, pero otra condición suya ya la deja fuera.
 * - `NO-APLICA: <porqué>`: no puede toparse con ella, o la lee por id sin enseñarla ni prepararla.
 *
 * Los archivos MIXTOS se clasifican por función. Si esta prueba falla, un archivo empezó (o dejó) de leer cuentas: decide y anótalo.
 *
 * 🔴 Lo que NO atrapa: una consulta operativa nueva en CUALQUIER archivo clasificado entero (no sólo en los `FINANCIERO`: los `NO-APLICA`,
 * `CUBIERTO` u `OPERATIVO` tampoco avisan); `findFirst` y `findUnique`; lecturas por `Payment`,
 * `OrderItem` u `OnlineOrder` con `order:` anidado (las de hoy que importan van en `A_MANO`); y SQL con el nombre de la tabla dinámico.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'

const SRC = path.resolve(__dirname, '../../../src')
const LEE_CUENTAS = [/\.order\s*\.\s*(findMany|count|aggregate|groupBy)\s*\(/g, /\b(FROM|JOIN)\s+"Order"(?!\w)/g]
/** Los nombres de la regla, y la llamada (no la declaración) a las dos funciones que ya la traen dentro, también revisadas. */
const NOMBRA_LA_REGLA =
  /\b(NO_ESPERA_LLEGADA|sqlNoEsperaLlegada|esperaLlegada|NO_RETENIDA_HASTA_LLEGADA|comandaRetenida|sqlLlegadaDeLaVenta|sqlDebeSuVale)\b|\bretenidaHastaLlegada\(|(?<!function )\b(openOrdersWhere|retenidaHastaSuHora)\(/

type Decision = `${'FINANCIERO' | 'OPERATIVO' | 'INVENTARIO' | 'CUBIERTO' | 'NO-APLICA'}: ${string}`
type Inventario = Record<string, Decision | Record<string, Decision>>

const LECTORES: Inventario = {
  'config/chatbot/schema-context-generator.ts': 'NO-APLICA: ejemplos de SQL para el modelo',
  'config/chatbot/tables/order.table.ts':
    'NO-APLICA: ejemplos de SQL para el modelo; llama abiertas a PENDING…READY, que sólo importa mientras el banco confirma. Chatbot legacy: no se arregla',
  'config/chatbot/tables/staff.table.ts': 'NO-APLICA: ejemplos de SQL para el modelo',
  'controllers/tpv/payment.tpv.controller.ts': 'NO-APLICA: ¿la cuenta que se cobró se juntó con otra?, por id',
  'jobs/abandoned-orders-cleanup.job.ts': 'CUBIERTO: sólo cuentas vacías, sin renglones; un pedido en línea siempre trae',
  'jobs/blumon-payment-audit.job.ts': 'FINANCIERO: audita cobros con terminal',
  'jobs/delivery-line-action-reconciler.job.ts': 'NO-APLICA: sólo pedidos de reparto de terceros',
  'jobs/giftCardReconciliation.job.ts': 'FINANCIERO: ventas de tarjetas de regalo y paquetes',
  'jobs/kitchen-tickets-reconciliation.job.ts': 'CUBIERTO: por `kitchenPendingAt`, y el autor de comandas frena todo AWAITING_ARRIVAL',
  'jobs/loyalty-reconciliation.job.ts': 'FINANCIERO: puntos y sellos de lo pagado',
  'jobs/money-integrity-watchdog.job.ts': 'INVENTARIO: «orden sin vale» no marca la que espera ni la devuelta que nunca llegó',
  'jobs/nightly-sales-summary.job.ts': 'FINANCIERO: el correo de ventas del día',
  'jobs/nightly-upsell-rules.job.ts': 'FINANCIERO: qué se vende junto',
  'jobs/playtelecomEventSimReassignment.job.ts': 'NO-APLICA: ventas de artículos con número de serie',
  'jobs/ventas-cobrar-abandonadas.job.ts': 'CUBIERTO: excluye las cuentas con pedido en línea',
  'mcp/tools/cfdi.ts': 'FINANCIERO: ventas por facturar',
  'mcp/tools/customers.ts': 'FINANCIERO: compras de la clienta',
  'mcp/tools/exchanges.ts': 'NO-APLICA: folios de un cambio, por id',
  'mcp/tools/inventory.ts': 'NO-APLICA: folios de movimientos ya escritos, por id',
  'mcp/tools/lateStamp.ts': 'FINANCIERO: timbrado tardío',
  'mcp/tools/orders.ts': {
    recent_orders: 'FINANCIERO: las últimas ventas, con su estado de pago',
    find_order: 'FINANCIERO: busca una venta por folio',
    search_orders: 'FINANCIERO: busca ventas',
    open_orders: 'OPERATIVO: cuentas abiertas',
  },
  'mcp/tools/overview.ts': 'OPERATIVO: cuentas abiertas del resumen',
  'mcp/tools/productVariants.ts': 'FINANCIERO: ventas por variante',
  'mcp/tools/products.ts': 'FINANCIERO: ventas por producto',
  'mcp/tools/sales.ts': 'FINANCIERO: ventas',
  'mcp/tools/tables.ts':
    'NO-APLICA: la cuenta de una cita, y las dos de una separación, por id; quien separa o junta revisa que no sea un pedido en línea',
  'mcp/tools/voidedItems.ts': 'FINANCIERO: cancelaciones',
  'middlewares/checkTableOwnership.middleware.ts': 'NO-APLICA: cuentas de una mesa',
  'routes/tpv.routes.ts': 'NO-APLICA: ventas de la vertical de artículos con número de serie',
  'services/command-center/commandCenter.service.ts': 'FINANCIERO: ventas de la organización',
  'services/credits/llaveDelMovimiento.ts':
    'NO-APLICA: «¿Es otro?» busca los pedidos de hoy de la clienta, por id; cuenta también el que espera',
  'services/crm/clientFacts.ts': 'FINANCIERO: volumen de cada negocio',
  'services/customers/eliminarCliente.ts': 'FINANCIERO: ¿la clienta debe un fiado?',
  'services/dashboard/assistant.dashboard.service.ts': {
    getAlertsData: 'OPERATIVO: cuentas pendientes de completar',
    getGeneralSummary: 'FINANCIERO: ventas y mesas del periodo',
  },
  'services/dashboard/commission/commission-calculation.service.ts': 'FINANCIERO: comisiones',
  'services/dashboard/commission/commission-milestone.service.ts': 'FINANCIERO: comisiones',
  'services/dashboard/commission/idsDelNegocio.ts': 'NO-APLICA: comprueba ids del negocio',
  'services/dashboard/commission/sales-goal.service.ts': 'FINANCIERO: metas de venta',
  'services/dashboard/descuentosAplicados.service.ts': 'FINANCIERO: descuentos aplicados del periodo',
  'services/dashboard/devueltoDeLoCobradoDeMas.ts': 'FINANCIERO: lo que una devolución regresó de más, por id de la cuenta',
  'services/dashboard/discount.dashboard.service.ts': 'FINANCIERO: usos y ahorro de un descuento',
  'services/dashboard/discountEngine.service.ts': 'FINANCIERO: usos de un descuento',
  'services/dashboard/exchange.dashboard.service.ts': 'FINANCIERO: cambios de producto',
  'services/dashboard/floorPlan/floorPlan.read.ts': 'NO-APLICA: cuentas con mesa',
  'services/dashboard/floorPlan/floorPlan.service.ts': 'NO-APLICA: cuentas con mesa',
  'services/dashboard/generalStats.dashboard.service.ts': 'FINANCIERO: tablero de ventas',
  'services/dashboard/historialDeCocina.service.ts':
    'NO-APLICA: comandas que ya existen; la cuenta sólo dice su mesa, su cliente y si se canceló',
  'services/dashboard/indicadoresDelTablero.service.ts': 'FINANCIERO: tablero de ventas',
  'services/dashboard/juntarFichas.service.ts': 'NO-APLICA: freno para juntar dos fichas; que la cuente sólo lo hace esperar',
  'services/dashboard/openOrders.service.ts': 'OPERATIVO: la definición de «cuenta abierta»',
  'services/dashboard/order.dashboard.service.ts': 'FINANCIERO: Órdenes del panel, donde el dueño ve la venta desde el pago',
  'services/dashboard/orderSummary.dashboard.service.ts': 'FINANCIERO: totales de Órdenes del panel',
  'services/dashboard/payment.dashboard.service.ts': 'NO-APLICA: qué cobro dejó pagado un encargo, por su id; no lleva pedido en línea',
  'services/dashboard/promotion-sales.dashboard.service.ts': 'FINANCIERO: ventas con promoción',
  'services/dashboard/report.service.ts': 'FINANCIERO: reportes de ventas',
  'services/dashboard/reports.dashboard.service.ts': 'FINANCIERO: antigüedad de los fiados',
  'services/dashboard/sale-verification.org.dashboard.service.ts': 'FINANCIERO: ventas por verificar',
  'services/dashboard/sales-by-item.dashboard.service.ts': 'FINANCIERO: ventas por artículo',
  'services/dashboard/sales-summary.dashboard.service.ts': 'FINANCIERO: resumen de ventas',
  'services/dashboard/salesSummaryCanales.ts': 'FINANCIERO: ventas por canal',
  'services/dashboard/salesSummaryCobradoPorAdelantado.ts': 'FINANCIERO: encargos del periodo; un encargo no lleva pedido en línea',
  'services/dashboard/salesSummaryPoblacion.ts': 'FINANCIERO: la población del resumen de ventas',
  'services/dashboard/shared-query.service.ts': {
    getSalesForPeriod: 'FINANCIERO: ventas',
    getSalesTimeSeries: 'FINANCIERO: gráfica de ventas; de la cuenta sólo mira si es de un encargo',
    getTopProducts: 'FINANCIERO: ventas por producto',
    getProductSalesByName: 'FINANCIERO: ventas por producto',
    compareProductSales: 'FINANCIERO: ventas por producto',
    getStaffPerformance: 'FINANCIERO: ventas por persona',
    getActiveShifts: 'FINANCIERO: ventas del turno',
    getProfitAnalysis: 'FINANCIERO: utilidad',
    getRecipeUsage: 'FINANCIERO: uso teórico según lo vendido; no toca existencias',
    getPendingOrders: 'OPERATIVO: cuentas pendientes',
  },
  'services/dashboard/shift.dashboard.service.ts': 'FINANCIERO: ventas del turno',
  'services/dashboard/staffPay/fuentesVenta.ts': 'FINANCIERO: pago al personal',
  'services/dashboard/superadmin.service.ts': 'FINANCIERO: volumen de la plataforma',
  'services/dashboard/team.dashboard.service.ts': 'FINANCIERO: ventas por persona',
  'services/dashboard/text-to-sql-assistant.service.ts':
    'FINANCIERO: ventas que contesta el asistente; su prompt llama abiertas a PENDING…READY, que sólo importa mientras el banco confirma. Chatbot legacy: no se arregla',
  'services/dashboard/tpv.dashboard.service.ts': 'NO-APLICA: ¿la terminal tiene historial?',
  'services/dashboard/venue.dashboard.service.ts': 'NO-APLICA: borrar una sucursal',
  'services/delivery-channels/core/deliveryCashPending.service.ts': 'NO-APLICA: sólo pedidos de reparto de terceros',
  'services/delivery-channels/core/deliverySummary.service.ts': 'NO-APLICA: sólo pedidos de reparto de terceros',
  'services/delivery-channels/core/respondToDeliveryOrder.service.ts': 'NO-APLICA: sólo pedidos de reparto de terceros, por id',
  'services/delivery-channels/providers/rappi/rappi.pedidosEnCurso.ts': 'NO-APLICA: sólo pedidos de reparto de terceros',
  'services/exchanges/exchangeAccountingAt.ts': 'FINANCIERO: fecha contable de un cambio',
  'services/exchanges/exchangeDetail.ts': 'FINANCIERO: detalle de un cambio',
  'services/exchanges/exchangeSale.ts': 'FINANCIERO: la venta de un cambio',
  'services/exchanges/exchangeTx.ts': 'NO-APLICA: candado de las cuentas de un cambio, por id',
  'services/fiscal/abonosDevueltos.ts': 'FINANCIERO: abonos que se volvieron a deber, para la factura global',
  'services/fiscal/admisionIva.ts': 'FINANCIERO: IVA',
  'services/fiscal/archivoDelContador.service.ts': 'FINANCIERO: ventas del mes para la factura global del contador',
  'services/fiscal/autoPosting.service.ts': 'FINANCIERO: pólizas',
  'services/fiscal/cfdiGlobal.service.ts': 'FINANCIERO: factura global',
  'services/fiscal/cobradoDeLaOrden.ts': 'FINANCIERO: lo cobrado de una venta',
  'services/fiscal/librosDeOrdenes.ts': 'FINANCIERO: libros',
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': 'FINANCIERO: ISR',
  'services/kds/kdsArchive.service.ts': 'NO-APLICA: comandas que ya existen',
  'services/kds/kitchenPreparation.service.ts': 'NO-APLICA: comandas que ya existen; si la cuenta sigue abierta, por id',
  'services/kds/kitchenTicketAuthoring.service.ts':
    'CUBIERTO: su propio freno, más ancho que la regla: ningún AWAITING_ARRIVAL, tampoco los de salida',
  'services/loyalty/promotions/promoDeLaVenta.ts': 'FINANCIERO: promoción de lo pagado',
  'services/mobile/areaTicket.mobile.service.ts': 'CUBIERTO: sólo cuentas con vale de área',
  'services/mobile/areaTicketV7.mobile.service.ts': 'NO-APLICA: cuentas con vale de área',
  'services/mobile/categoriasDelCorte.service.ts': 'FINANCIERO: ventas por categoría del corte, desde sus cobros',
  'services/mobile/comandaCancelada.mobile.service.ts': 'NO-APLICA: comandas que ya existen',
  'services/mobile/end-of-day.mobile.service.ts':
    'OPERATIVO: las cuentas abiertas que frenan el cierre del día; tampoco mientras el banco confirma',
  'services/mobile/kdsCapacidades.ts': 'NO-APLICA: comandas que ya existen',
  'services/mobile/kdsOutOfStock.mobile.service.ts': 'NO-APLICA: sólo pedidos de reparto de terceros',
  'services/mobile/order.mobile.service.ts': {
    listOrders: 'OPERATIVO: «Pedidos», con reimpresión; se le esconde a la caja que no la conoce y a las demás se les marca',
    getOrder: 'OPERATIVO: el detalle de la caja, con «Reimprimir comanda»',
    cancelOrderInTransaction: 'NO-APLICA: una cuenta por id, para cancelarla',
  },
  'services/mobile/separarCuenta/juntarLoQueNoVio.ts': 'NO-APLICA: cuentas que salieron de una separación, por id',
  'services/mobile/separarCuenta/separacionCuadra.ts': 'NO-APLICA: las dos cuentas de una separación, por id',
  'services/mobile/separarCuenta/separarEnLaCola.ts': 'NO-APLICA: ¿la cuenta separada sigue viva?, por id',
  'services/mobile/separarCuenta/unirPartes.ts': 'NO-APLICA: las dos cuentas de una separación, por id',
  'services/mobile/stockCountBase.ts': 'INVENTARIO: la hora en que salió la mercancía',
  'services/mobile/sync-recovery.mobile.service.ts': 'NO-APLICA: cuentas de la cola sin red de la caja',
  'services/mobile/sync.mobile.service.ts': 'NO-APLICA: cuentas de la cola sin red de la caja',
  'services/mobile/tablesVersion.service.ts': 'NO-APLICA: cuentas con mesa',
  'services/mobile/unirCuentas.mobile.service.ts': 'NO-APLICA: cuentas que se juntan, por id',
  'services/moneyCases/anticiposSinAplicar.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/anticiposSinRespuesta.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/casosDelVigilante.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/clientesEliminadosConDinero.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/dobleDevolucion.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/pagadosSinLlegada.ts': 'FINANCIERO: casos de dinero',
  'services/moneyCases/ventaCobradaDosVeces.ts': 'FINANCIERO: casos de dinero',
  'services/negocios/avisosDelPanel.ts': 'FINANCIERO: ¿llegó o se movió una cuenta desde el último cobro?; la pagada ya es venta',
  'services/negocios/porRevisar/ventas.ts':
    'FINANCIERO: cancelaciones y reembolsos de ayer fuera de lo normal; de Order, sólo importes ya hechos',
  'services/negocios/productosDelPanel.ts':
    'FINANCIERO: lo más vendido de varias sucursales, con el importe de «Ventas por artículo», sólo de cuentas cobradas',
  'services/negocios/ventasPorSucursal.ts': 'FINANCIERO: ventas de varias sucursales, iguales al Inicio y al Resumen de ventas',
  'services/onboarding/demoCleanup.service.ts': 'NO-APLICA: borra datos de demostración',
  'services/online-ordering/folios.service.ts':
    'CUBIERTO: por estado (PENDING_ACCEPTANCE, ACCEPTED, READY); de AWAITING_ARRIVAL, los de salida y, en su sección, los pagados para la caja que los abre',
  'services/online-ordering/presence.service.ts': 'NO-APLICA: candado de los pedidos por aceptar',
  'services/online-ordering/salida/lugarEnLaBarra.ts': 'NO-APLICA: sólo pedidos de salida',
  'services/online-ordering/salida/tocaPreparar.ts': 'NO-APLICA: sólo pedidos de salida',
  'services/organization/organization.service.ts': 'FINANCIERO: ventas de la organización',
  'services/organization-dashboard/organizationDashboard.service.ts': 'FINANCIERO: ventas de la organización',
  'services/organization-dashboard/supervisorSalesExport.service.ts': 'FINANCIERO: ventas de la organización',
  'services/playtelecom/linkingNumber.duplicates.ts': 'NO-APLICA: ventas de artículos con número de serie',
  'services/promoters/promoters.service.ts': 'FINANCIERO: ventas por promotor',
  'services/public/customerPortal.public.service.ts': 'FINANCIERO: las compras de la clienta',
  'services/referrals/referralCapture.service.ts': 'FINANCIERO: ¿ya compró?',
  'services/referrals/referralQualification.service.ts': 'FINANCIERO: ¿ya compró?',
  'services/referrals/referralRefund.service.ts': 'FINANCIERO: ¿lo devolvió?',
  'services/reservation/checkIn.service.ts': 'NO-APLICA: cuentas de una reserva',
  'services/reservation/conQueEntro.ts': 'NO-APLICA: la cuenta de una reserva, por id; sólo dice con qué pagó su clase',
  'services/reservation/cuantosSon.ts': 'NO-APLICA: cuántos hay sentados, en la cuenta original de la comida, por id',
  'services/reservation/loYaPagadoDeLaReserva.ts': 'NO-APLICA: la cuenta de $0 de una reserva que su paquete ya pagó',
  'services/reservation/salonDeMesas.ts': 'NO-APLICA: cuentas con mesa',
  'services/shared/aplicacionDelDescuento.ts': 'FINANCIERO: usos de un descuento o cupón y su ahorro',
  'services/shared/cashDrawerPosting.ts': 'FINANCIERO: efectivo de la caja',
  'services/shared/cuentaCancelada.ts': 'NO-APLICA: busca una cuenta por llave; al conciliar el dinero, ningún AWAITING_ARRIVAL se mueve',
  'services/shared/cuponDeLaVenta.ts': 'FINANCIERO: canjes de cupón de ventas ya pagadas',
  'services/shared/customerSearch.ts': 'FINANCIERO: saldo de la clienta',
  'services/shared/efectivoSinCorte.ts': 'FINANCIERO: efectivo de la caja',
  'services/shared/ligaDeClienteEnVenta.ts': 'NO-APLICA: la clienta de una venta, por id',
  'services/shared/loyaltyOnLateCustomer.ts': 'FINANCIERO: puntos y sellos de lo pagado',
  'services/shared/lugarEsperado.ts': 'NO-APLICA: cuentas con mesa, por id',
  'services/shared/pagadaPeroAbierta.ts': 'OPERATIVO: el barrido de pagadas abiertas no cierra una que espera',
  'services/shared/paymentShiftClaim.ts': 'FINANCIERO: el turno de un cobro',
  'services/shared/puntosAlReembolsar.ts': 'FINANCIERO: puntos de lo devuelto',
  'services/shared/tableOrderLock.ts': 'NO-APLICA: cuentas con mesa',
  'services/shared/usoDelDescuento.ts': 'FINANCIERO: usos de un descuento',
  'services/terminal-payment.service.ts': 'FINANCIERO: solicitudes de cobro a la terminal',
  'services/tpv/avisoDeCobroTardio.ts': 'FINANCIERO: avisos de dinero',
  'services/tpv/cuentasPorCobrar.service.ts': 'CUBIERTO: excluye las cuentas con pedido en línea',
  'services/tpv/fichas.service.ts': 'NO-APLICA: cuentas con ficha de barra',
  'services/tpv/historical-reports.service.ts': 'FINANCIERO: reportes de la terminal',
  'services/tpv/no-instrument-resolution.service.ts': 'NO-APLICA: una cuenta por id, por su cobro con terminal',
  'services/tpv/order.tpv.service.ts': {
    getOrders: 'CUBIERTO: excluye todo CARD_ONLINE',
    sellSerializedItem: 'NO-APLICA: venta de un artículo con número de serie',
    consultaDeLapidasDelNegocio: 'NO-APLICA: renglones borrados, por llave',
    consultaDeLlavesEnOtraCuenta: 'NO-APLICA: renglones, por llave',
    consultaDeInstanciasEnOtraCuenta: 'NO-APLICA: renglones, por llave',
  },
  'services/tpv/payment.tpv.service.ts': 'NO-APLICA: sesiones de vales de área atoradas',
  'services/tpv/paymentEffects.service.ts': 'FINANCIERO: comisión, puntos y sellos de lo pagado',
  'services/tpv/shift.tpv.service.ts': 'FINANCIERO: ventas del turno',
  'services/tpv/table.tpv.service.ts': 'NO-APLICA: cuentas con mesa',
  'services/tpv/uncharged-reconciliation.service.ts': 'NO-APLICA: una cuenta por id, por su cobro con terminal',
  'services/upsell/upsellImpression.service.ts': 'FINANCIERO: lo vendido por una sugerencia',
  'services/venueSalesGuard.ts': 'NO-APLICA: ¿la sucursal ya vendió algo?',
  'services/wallet/ventaConCombo.ts': 'NO-APLICA: ¿la venta trae un combo?, por id',
  'services/workOrders/cambioDePrecio.ts': 'NO-APLICA: si un encargo ya tuvo cuenta; ninguna es un pedido en línea',
  'services/workOrders/cuenta.ts': 'NO-APLICA: cuántas cuentas lleva un encargo; ninguna es un pedido en línea',
  'services/workOrders/dinero.ts': 'NO-APLICA: cuáles cuentas de un encargo ya tienen factura, por id; ninguna es un pedido en línea',
  'services/workOrders/lista.service.ts': 'NO-APLICA: lo que deben los encargos entregados; ninguno es un pedido en línea',
}

/** Leen la cuenta por otro camino (por id, o desde el cobro o el pedido): el detector no los agarra, y varios ofrecen reimprimir. */
const A_MANO: Record<string, Decision> = {
  'services/online-ordering/salida/enEspera.ts#retenidaHastaSuHora': 'OPERATIVO: si el detalle de la caja ofrece la comanda',
  'services/dashboard/openOrders.service.ts#openOrdersWhere':
    'OPERATIVO: la definición de «cuenta abierta»; listOpenOrdersBrief sólo la llama',
  'services/dashboard/salesSummaryPoblacion.ts#sqlEsCuenta':
    'FINANCIERO: qué cuenta es venta o está «Sin cobrar»; mientras el banco confirma, ninguna de las dos',
  'services/tpv/order.tpv.service.ts#getOrder': 'OPERATIVO: el detalle de la terminal, con reimpresión',
  'services/mobile/transaction.mobile.service.ts#getTransactions':
    'FINANCIERO: Ventas del POS; el cobro cuenta desde que se pagó y aquí no se reimprimen comandas',
  'services/mobile/transaction.mobile.service.ts#getTransactionDetail':
    'FINANCIERO: el detalle de una venta; aquí no se reimprime su comanda',
  'services/tpv/payment.tpv.service.ts#getPayments': 'FINANCIERO: la terminal suma estos cobros en su resumen de pagos',
  'services/online-ordering/printClaim.service.ts': 'CUBIERTO: AWAITING_ARRIVAL no es un estado que se imprima',
  'services/online-ordering/alLlegar/listaDeLaCaja.ts':
    'CUBIERTO: «Se prepara al llegar» enseña los pagados como en espera, sólo a la caja que los pide; no los prepara ni imprime',
  'services/online-ordering/inbox.service.ts':
    'CUBIERTO: la bandeja lista por estado, sin AWAITING_ARRIVAL de tarjeta; los pagados en espera van aparte, sólo al panel',
}

type Archivo = { rel: string; codigo: string }

function archivosTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const ruta = path.join(dir, e.name)
    return e.isDirectory() ? archivosTs(ruta) : e.name.endsWith('.ts') ? [ruta] : []
  })
}

/** Sin comentarios ni imports: nombrar la regla en uno de ellos no prueba que el archivo la use. */
const limpio = (codigo: string) =>
  codigo
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/^\s*import\s+(type\s+)?[\w*{}\s,]+?\s+from\s+['"][^'"]+['"];?/gm, '')

/** Las funciones de módulo, los métodos de clase y las herramientas del MCP (`server.tool('nombre', …)`) de un archivo. */
function funciones(codigo: string): Array<{ nombre: string; desde: number; hasta: number }> {
  const sf = ts.createSourceFile('x.ts', codigo, ts.ScriptTarget.Latest, true)
  const r: Array<{ nombre: string; desde: number; hasta: number }> = []
  const visitar = (n: ts.Node) => {
    const nombre =
      (ts.isFunctionDeclaration(n) && ts.isSourceFile(n.parent)) || (ts.isMethodDeclaration(n) && ts.isClassDeclaration(n.parent))
        ? n.name?.getText()
        : ts.isVariableDeclaration(n) && ts.isSourceFile(n.parent.parent.parent)
          ? n.name.getText()
          : ts.isCallExpression(n) && n.expression.getText() === 'server.tool' && ts.isStringLiteral(n.arguments[0])
            ? n.arguments[0].text
            : undefined
    if (nombre) r.push({ nombre, desde: n.getStart(), hasta: n.end })
    ts.forEachChild(n, visitar)
  }
  visitar(sf)
  return r
}

/** Todo lo que está mal entre el código y las dos listas. Vacío = la lista es exacta y cada operativo nombra la regla. */
function problemas(archivos: Archivo[], lectores: Inventario, aMano: Record<string, Decision>): string[] {
  const mal: string[] = []
  const nombra = (llave: string, d: Decision, codigo: string) => {
    if (/^(OPERATIVO|INVENTARIO):/.test(d) && !NOMBRA_LA_REGLA.test(codigo))
      mal.push(`${llave}: es ${d.split(':')[0]} y no nombra la regla`)
  }
  const comparar = (llave: string, hay: Set<string>, anotadas: string[]) => {
    for (const f of hay) if (!anotadas.includes(f)) mal.push(`${llave}${f}: lee cuentas y no está clasificado`)
    for (const f of anotadas) if (!hay.has(f)) mal.push(`${llave}${f}: está en la lista y ya no lee cuentas`)
  }
  const detectados = new Set<string>()
  for (const { rel, codigo } of archivos) {
    const lecturas = LEE_CUENTAS.flatMap(rx => [...codigo.matchAll(rx)].map(m => m.index))
    if (lecturas.length === 0) continue
    detectados.add(rel)
    const d = lectores[rel]
    if (typeof d === 'string') nombra(rel, d, codigo)
    else if (d) {
      const fns = funciones(codigo)
      const duena = (i: number) => fns.filter(f => f.desde <= i && i < f.hasta).at(-1)?.nombre ?? '(módulo)'
      comparar(`${rel}#`, new Set(lecturas.map(duena)), Object.keys(d))
      for (const [fn, decision] of Object.entries(d)) {
        nombra(
          `${rel}#${fn}`,
          decision,
          fns
            .filter(f => f.nombre === fn)
            .map(f => codigo.slice(f.desde, f.hasta))
            .join('\n'),
        )
      }
    }
  }
  comparar('', detectados, Object.keys(lectores))
  for (const [llave, d] of Object.entries(aMano)) {
    const [rel, fn] = llave.split('#')
    const codigo = archivos.find(a => a.rel === rel)?.codigo
    const trozo =
      codigo && fn
        ? funciones(codigo)
            .filter(f => f.nombre === fn)
            .map(f => codigo.slice(f.desde, f.hasta))
            .join('\n')
        : codigo
    if (!trozo) mal.push(`${llave}: ya no existe`)
    else nombra(llave, d, trozo)
  }
  return mal
}

describe('hz:be9ff982:D1 — todo lector de cuentas decide qué hace con una pagada que se prepara al llegar', () => {
  const archivos = archivosTs(SRC).map(ruta => ({
    rel: path.relative(SRC, ruta).split(path.sep).join('/'),
    codigo: limpio(fs.readFileSync(ruta, 'utf8')),
  }))

  it('la lista es exacta (ni falta ni sobra) y cada operativo nombra la regla en su código', () => {
    expect(problemas(archivos, LECTORES, A_MANO)).toEqual([])
  })

  it('la guardia truena sola: un archivo sin clasificar, uno que sobra y un operativo que sólo importa o comenta la regla', () => {
    const lee = 'export async function lista(db: any) {\n  return db.order\n    .findMany({})\n}\n'
    const deMentira = (codigo: string): Archivo[] => [{ rel: 'x.ts', codigo: limpio(codigo) }]
    expect(problemas(deMentira(lee), {}, {})).toEqual(['x.ts: lee cuentas y no está clasificado'])
    expect(problemas(deMentira('db.$queryRaw`SELECT 1 FROM\n  "Order" o`'), {}, {})).toHaveLength(1)
    expect(problemas(deMentira('// prisma.order.findMany(\n/* FROM "Order" */ const x = \'FROM "OrderItem"\''), {}, {})).toEqual([])
    expect(problemas(deMentira('const x = 1'), { 'x.ts': 'NO-APLICA: x' }, {})).toEqual(['x.ts: está en la lista y ya no lee cuentas'])

    const sinNombrar = `import { NO_ESPERA_LLEGADA } from './visibilidad'\n// NO_ESPERA_LLEGADA\n${lee}`
    const falta = (llave: string) => [`${llave}: es OPERATIVO y no nombra la regla`]
    expect(problemas(deMentira(sinNombrar), { 'x.ts': 'OPERATIVO: x' }, {})).toEqual(falta('x.ts'))
    expect(problemas(deMentira(lee.replace('{}', '{ where: { ...NO_ESPERA_LLEGADA } }')), { 'x.ts': 'OPERATIVO: x' }, {})).toEqual([])
    // Por función: que otra función del archivo la nombre no cubre a ésta, y una función nueva truena.
    const mixto = `${lee}export const otra = (db: any) => db.order.count({ where: NO_ESPERA_LLEGADA })\n`
    expect(problemas(deMentira(mixto), { 'x.ts': { lista: 'OPERATIVO: x', otra: 'OPERATIVO: x' } }, {})).toEqual(falta('x.ts#lista'))
    expect(problemas(deMentira(mixto), { 'x.ts': { otra: 'OPERATIVO: x' } }, {})).toEqual(['x.ts#lista: lee cuentas y no está clasificado'])
    expect(problemas(deMentira('const x = 1'), {}, { 'x.ts': 'OPERATIVO: x', 'y.ts#z': 'CUBIERTO: x' })).toEqual([
      ...falta('x.ts'),
      'y.ts#z: ya no existe',
    ])
  })

  it('cada decisión dice su porqué', () => {
    const planas = Object.entries({ ...LECTORES, ...A_MANO }).flatMap(
      ([rel, d]): Array<[string, string]> => (typeof d === 'string' ? [[rel, d]] : Object.entries(d).map(([fn, v]) => [`${rel}#${fn}`, v])),
    )
    expect(planas.every(([, d]) => /^[A-Z-]+: \S/.test(d))).toBe(true)
  })
})
