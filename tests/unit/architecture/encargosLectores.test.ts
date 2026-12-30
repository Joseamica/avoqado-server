/**
 * Encargos, bloque 1a-2: quién lee cuentas y cobros, y qué hace con los de un encargo.
 *
 * Un encargo se cobra en abonos: su cuenta (`Order.workOrderId`) existe semanas antes de ser venta y cada abono es un cobro del día en
 * que entró. Quien lee cuentas sin saberlo enseña como venta un anticipo, o como cuenta abierta un trabajo que va a tiempo. Esta prueba
 * encuentra cada función de `src/` que las lee y exige que diga, con su razón, qué hace con ellas. Si se puso roja, el error dice cómo.
 *
 * Lo que NO ve: `findUnique` (es por id); lo que llega a la cuenta por un renglón o por un cobro (`orderItem.groupBy({ where: { order } })`),
 * que va a mano en `A_MANO`; la segunda consulta de una función ya clasificada; y las nuevas de un archivo que se clasificó entero.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import { listTs, ROOT } from '../../__helpers__/tsGuard'

type Lee = 'cuentas' | 'cobros'
/** De cada archivo, qué hace cada función (una llave puede llevar varias, separadas por un espacio), o el archivo entero. */
type Lista = Record<string, string | Record<string, string>>
type Pieza = 'NO-VENTA' | 'EN-CURSO'

const POR_SU_ID = 'POR-ID: la cuenta llega por su id'
const DE_UNA_RESERVA = 'NO-APLICA: sólo cuentas nacidas de una reserva; la de un encargo no lleva'
const EN_LINEA = 'NO-APLICA: sólo pedidos en línea o de una plataforma de reparto; un encargo no nace ahí'
const DE_UNA_MESA = 'NO-APLICA: sólo cuentas de una mesa o una ficha; la de un encargo no lleva'
const CON_COMANDA = 'NO-APLICA: sólo cuentas con comanda de cocina; un encargo no manda'
const CON_DESCUENTO = 'NO-APLICA: parte de renglones de descuento o cupón; la cuenta de un encargo no lleva'
const CON_TARJETAS = 'NO-APLICA: sólo cuentas de tarjetas de regalo o cobradas con su saldo'
const CON_VALES = 'NO-APLICA: sólo cuentas con vales de área o su sesión de caja; un encargo no lleva'
const CON_PRODUCTO = 'NO-APLICA: une cada renglón con su producto del catálogo, y los de un encargo no llevan'
const FIADA_O_VIEJA = 'NO-APLICA: exige NO_ES_COBRO_DEL_MOMENTO: la que está en curso no sale, y la entregada debiendo sí debe'
const SOLO_COMPLETED = 'COMPLETED: filtra status COMPLETED, y la de un encargo llega ahí pagada completa'
const SOLO_PAGADAS = 'COMPLETED: filtra paymentStatus PAID'

const CUENTAS: Lista = {
  'config/chatbot/schema-context-generator.ts': {
    generateExamplesSection: 'COMPLETED: su consulta de ejemplo de ventas filtra status COMPLETED',
  },
  'config/chatbot/tables/order.table.ts': { ORDER_TABLE: 'PENDIENTE: T11 · L64' },
  'config/chatbot/tables/staff.table.ts': { STAFF_TABLE: 'PENDIENTE: T11 · L64' },
  'controllers/tpv/payment.tpv.controller.ts': { recordPayment: POR_SU_ID },
  'jobs/abandoned-orders-cleanup.job.ts': {
    runOnce: 'NO-APLICA: borra ventas vacías, sin renglones ni cobros; la de un encargo nace con su renglón',
    consultaDelCombo: 'NO-APLICA: sólo cuentas con un premio de combo canjeado',
  },
  'jobs/blumon-payment-audit.job.ts': 'NO-APLICA: parte de cobros con tarjeta; la cuenta sólo dice de qué sucursal son',
  'jobs/delivery-line-action-reconciler.job.ts': EN_LINEA,
  'jobs/giftCardReconciliation.job.ts': {
    'buscarCuentasPagadasConPendientesEnDb buscarCandidatasSinRespaldoEnDb buscarCandidatasEnCeroEnDb': CON_TARJETAS,
    buscarFoliosConPaquetePorEntregarEnDb: EN_LINEA,
  },
  'jobs/kitchen-tickets-reconciliation.job.ts': CON_COMANDA,
  'jobs/loyalty-reconciliation.job.ts': { runNow: 'COMPLETED: filtra loyaltyEligibleAt, que sólo se pone al quedar pagada' },
  'jobs/money-integrity-watchdog.job.ts': { buildWatchdogSql: 'PENDIENTE: T11 · L63' },
  'jobs/nightly-sales-summary.job.ts': {
    getCategoryBreakdown: 'PENDIENTE: T7 · L05',
    getOrderSourcesBreakdown: 'PENDIENTE: T7 y T11 · L06 y L57',
    warnOnClampedOrders: 'PENDIENTE: T7 · L25',
  },
  'jobs/nightly-upsell-rules.job.ts': { findBasketPairs: SOLO_PAGADAS },
  'jobs/playtelecomEventSimReassignment.job.ts': { reassignEventSimSalesForRule: POR_SU_ID },
  'jobs/ventas-cobrar-abandonadas.job.ts': 'NO-APLICA: sólo ventas de «Cobrar» de la terminal o la caja, con su llave y sin cobros',
  'mcp/tools/cfdi.ts': { order_invoice_status: 'PENDIENTE: T11 · L62' },
  'mcp/tools/customers.ts': { customer_history: 'PENDIENTE: T7 · L21' },
  'mcp/tools/exchanges.ts': { list_exchanges: POR_SU_ID },
  'mcp/tools/inventory.ts': { inventory_postings: POR_SU_ID },
  'mcp/tools/lateStamp.ts': { loQueSeAcredito: POR_SU_ID, registerLateStampTools: 'PENDIENTE: T11 · L62' },
  'mcp/tools/orders.ts': {
    'cancel_unpaid_order find_order': 'POR-ID: busca una cuenta por su id, su folio o el número de serie que lleva',
    open_orders: 'PENDIENTE: T6 · L28',
    recent_orders: 'PENDIENTE: T7 · L39',
    search_orders: 'PENDIENTE: T7 · L40',
  },
  'mcp/tools/overview.ts': { today_overview: 'PENDIENTE: T6 · L27' },
  'mcp/tools/payments.ts': { 'loQueDejoElPago record_manual_payment': POR_SU_ID },
  'mcp/tools/productVariants.ts': { familySales: CON_PRODUCTO },
  'mcp/tools/products.ts': { product_sales: CON_PRODUCTO },
  'mcp/tools/sales.ts': { daily_sales: DE_UNA_RESERVA },
  'mcp/tools/service-charges.ts': { apply_service_charge: POR_SU_ID },
  'mcp/tools/tables.ts': 'NO-APLICA: sólo la cuenta de una mesa, una ficha o una cita; la de un encargo no lleva',
  'mcp/tools/terminals.ts': { release_terminal_payment: POR_SU_ID },
  'mcp/tools/voidedItems.ts': { voided_items: 'PENDIENTE: T7 · L41' },
  'middlewares/checkTableOwnership.middleware.ts': DE_UNA_MESA,
  'routes/tpv.routes.ts': { '(módulo)': 'NO-APLICA: sólo ventas con folio SN (líneas y equipos serializados) ya pagadas' },
  'services/command-center/commandCenter.service.ts': {
    'getSummary getActivity getTopSellers getStockVsSales': SOLO_COMPLETED,
  },
  'services/creditPacks/entregaDelFolio.ts': { entregarPaquetesSiProcedeEnTx: POR_SU_ID },
  'services/creditPacks/paqueteEnElFolio.ts': { leerApartado: POR_SU_ID },
  'services/creditPacks/puertaDelPaquete.ts': { estadoDelPaqueteEnElFolio: POR_SU_ID },
  'services/credits/llaveDelMovimiento.ts': {
    deSusPedidosDeHoy:
      'NO-APLICA: sólo sirve para hallar los movimientos de un paquete de clases; la cuenta de un encargo no gasta ninguno',
  },
  'services/credits/paqueteDelPedido.ts': { regresarPaqueteEnTx: POR_SU_ID },
  'services/crm/clientFacts.ts': {
    paidOrder: 'NO-APLICA: sólo ventas de la terminal o la caja (source TPV o AVOQADO_*); la de un encargo es DASHBOARD_MANUAL',
    reservationChargedFrom: DE_UNA_RESERVA,
  },
  'services/customers/eliminarCliente.ts': { revisarEliminacion: FIADA_O_VIEJA },
  'services/dashboard/assistant.dashboard.service.ts': {
    getAlertsData: 'PENDIENTE: T6 · L33',
    getGeneralSummary: 'COMPLETED: sus ventas filtran paymentStatus PAID, y las cuentas abiertas que cuenta llevan mesa',
  },
  'services/dashboard/commission/commission-calculation.service.ts': {
    'createCommissionForPayment createRefundCommission anularComision createSplitCommissionForPayment freezePaymentCommissionInTx':
      POR_SU_ID,
  },
  'services/dashboard/commission/commission-milestone.service.ts': { calculateMilestoneProgress: 'PENDIENTE: T7 · L19' },
  'services/dashboard/commission/idsDelNegocio.ts': { asegurarIdsDelNegocio: POR_SU_ID },
  'services/dashboard/commission/sales-goal.service.ts': { piezasDesde: SOLO_COMPLETED },
  'services/dashboard/customer.dashboard.service.ts': { getCustomerById: 'PENDIENTE: T7 · L20', settleCustomerBalance: POR_SU_ID },
  'services/dashboard/descuentosAplicados.service.ts': { listarDescuentosAplicados: 'PENDIENTE: T7 · L22' },
  'services/dashboard/discount.dashboard.service.ts': {
    getDiscountById: 'PENDIENTE: T7 · L23',
    getDiscountStats: 'PENDIENTE: T7 · L24',
  },
  'services/dashboard/discountEngine.service.ts': CON_DESCUENTO,
  'services/dashboard/exchange.dashboard.service.ts': { addReviewLabels: POR_SU_ID },
  'services/dashboard/floorPlan/floorPlan.read.ts': DE_UNA_MESA,
  'services/dashboard/floorPlan/floorPlan.service.ts': DE_UNA_MESA,
  'services/dashboard/generalStats.dashboard.service.ts': {
    'aggregateProductQuantities generateTablePerformance generateProductProfitability generatePeakHoursData getRevenueTrendsData getAOVTrendsData getOrderFrequencyData getSalesByWeekdayData getCategoryMixData getCategoryMixConDato getChannelMixData getSalesHeatmapData getDiscountAnalysisData getStaffRankingData':
      'PENDIENTE: T7 · L09',
    generateWeeklyTrendsData: 'PENDIENTE: T7 · L10',
    getBasicMetricsData: 'PENDIENTE: T10 · L47',
    getKitchenPerformanceData: CON_PRODUCTO,
  },
  'services/dashboard/historialDeCocina.service.ts': CON_COMANDA,
  'services/dashboard/indicadoresDelTablero.service.ts': { getIndicadoresDelTablero: 'PENDIENTE: T10 · L07' },
  'services/dashboard/juntarFichas.service.ts': { revisarEnTx: 'PENDIENTE: T6 · L35' },
  'services/dashboard/loyalty.dashboard.service.ts': { acreditarPuntosTrasElSello: POR_SU_ID },
  'services/dashboard/manualPayment.service.ts': { createManualPayment: POR_SU_ID },
  'services/dashboard/openOrders.service.ts': { listOpenOrdersBrief: 'PENDIENTE: T6 · L26' },
  'services/dashboard/order.dashboard.service.ts': {
    'getOrders countOrdersForExport fetchOrdersForExport countOrdersForExportHasta fetchOrdersExportPage': 'PENDIENTE: T7 · L37',
    'fechaYFolioActuales getOrderById updateOrder exigirQueNoSeaDeMesaNiEnLinea settleOrder': POR_SU_ID,
  },
  'services/dashboard/orderSummary.dashboard.service.ts': { 'groupOrders getOrderFilterOptions': 'PENDIENTE: T7 · L38' },
  'services/dashboard/promotion-sales.dashboard.service.ts': {
    'getPromotionSales calculatePromotionPeriodMetrics': 'PENDIENTE: T7 · L12',
  },
  'services/dashboard/report.service.ts': { 'getPMIXReport getCostVarianceReport': SOLO_COMPLETED },
  'services/dashboard/reports.dashboard.service.ts': { getPayLaterAgingReport: FIADA_O_VIEJA },
  'services/dashboard/reservation.dashboard.service.ts': DE_UNA_RESERVA,
  'services/dashboard/sale-verification.org.dashboard.service.ts': {
    'categoriaPorVentaSql getOrgSalesSummary':
      'NO-APLICA: parte de cobros y verificaciones de venta de SIM; la cuenta sólo da su sucursal o sus renglones',
    'cuentaQueSigueAlCobro editOrgSaleVerification': POR_SU_ID,
  },
  'services/dashboard/sales-by-item.dashboard.service.ts': {
    getSalesByItem: 'PENDIENTE: T7 y T11 · L11 y L57',
    'getPromotionAttribution getUnitsInsidePackages calculateTimePeriodItemMetrics': 'PENDIENTE: T7 · L11',
  },
  'services/dashboard/sales-summary.dashboard.service.ts': {
    getSalesSummary: 'PENDIENTE: T7 y T8 · L01 y L49 a L52',
    calculateTimePeriodMetrics: 'PENDIENTE: T7 y T8 · L02 y L49 a L52',
    computeGiftCardFigures: CON_TARJETAS,
  },
  'services/dashboard/salesSummaryCanales.ts': { computeSalesByChannel: 'PENDIENTE: T7, T8 y T11 · L03, L52 y L57' },
  'services/dashboard/salesSummaryPoblacion.ts': {
    sqlComisionDeTerceros: 'PENDIENTE: T7 · L01',
    sqlCobroDeCuentaSinCobrar: 'PENDIENTE: T8 · L49',
  },
  'services/dashboard/shared-query.service.ts': {
    getSalesForPeriod: 'PENDIENTE: T7 · L15',
    getProductSalesByName: 'PENDIENTE: T7 · L16',
    compareProductSales: 'PENDIENTE: T7 · L17',
    getStaffPerformance: 'PENDIENTE: T7 · L18',
    getPendingOrders: 'PENDIENTE: T6 · L34',
    getActiveShifts: 'PENDIENTE: T10 · L45',
    'getTopProducts getRecipeUsage getProfitAnalysis': CON_PRODUCTO,
  },
  'services/dashboard/shift.dashboard.service.ts': { 'leerElTurnoDelDetalle getShiftById': 'PENDIENTE: T10 · L44' },
  'services/dashboard/staffPay/fuentesVenta.ts': {
    'ordenDe propinasBase': 'POR-ID: parte de un cobro o una comisión y lee el folio o el mesero de su cuenta',
  },
  'services/dashboard/superadmin.service.ts': { getRevenueByPeriod: 'NO-APLICA: suma cobros; la cuenta sólo dice de qué sucursal son' },
  'services/dashboard/team.dashboard.service.ts': { 'getTeamMembers getTeamMember': SOLO_COMPLETED },
  'services/dashboard/text-to-sql-assistant.service.ts': {
    'MODEL_ANNOTATIONS RULES_AND_PATTERNS': 'PENDIENTE: T11 · L64',
    validateTopDayResult: SOLO_COMPLETED,
    crossValidateTipPercentage: 'PENDIENTE: T11 · el mapa no la vio: si la pregunta no dice «completed», suma todas las cuentas del mes',
  },
  'services/dashboard/tpv.dashboard.service.ts': { deleteTpv: 'NO-APLICA: sólo pregunta si la terminal tiene historial, para no borrarla' },
  'services/dashboard/venue.dashboard.service.ts': { deleteVenue: 'NO-APLICA: junta las cuentas del negocio para borrarlas con él' },
  'services/delivery-channels/core/applyDeliveryRefund.service.ts': EN_LINEA,
  'services/delivery-channels/core/cancelDeliveryOrder.service.ts': EN_LINEA,
  'services/delivery-channels/core/deliveryCashPending.service.ts': EN_LINEA,
  'services/delivery-channels/core/deliverySummary.service.ts': EN_LINEA,
  'services/delivery-channels/core/releaseScheduledOrder.service.ts': EN_LINEA,
  'services/delivery-channels/core/respondToDeliveryOrder.service.ts': { 'proveedorDeLaOrden contexto denyDeliveryOrder': POR_SU_ID },
  'services/delivery-channels/providers/rappi/rappi.pedidosEnCurso.ts': EN_LINEA,
  'services/exchanges/exchange.service.ts': { 'runExchangePostCommit cancelExchange': POR_SU_ID },
  'services/exchanges/exchangeAccountingAt.ts': { exchangeAccountingAt: 'POR-ID: las cuentas de una cadena de cambios, desde sus ids' },
  'services/exchanges/exchangeDetail.ts': { loadExchangeLinksForOrders: POR_SU_ID },
  'services/exchanges/exchangeSale.ts': { 'loadSalesForExchange loadSaleForExchange': POR_SU_ID },
  'services/exchanges/exchangeSettle.ts': { prepareCardSettlementInTx: POR_SU_ID },
  'services/exchanges/exchangeTx.ts': { 'prepareExchangeInTx finishExchangeInTx': POR_SU_ID },
  'services/fiscal/admisionIva.ts': { 'bloquearOrdenParaFacturar bloquearOrdenesParaFacturar': POR_SU_ID },
  'services/fiscal/autoPosting.service.ts': {
    generatePoliciesForVenue:
      'NO-APLICA: parte de pólizas ya hechas de pedidos de plataforma que se cancelaron; la de un encargo nunca se cancela',
  },
  'services/fiscal/cfdi.service.ts': { defaultDeps: POR_SU_ID },
  'services/fiscal/cfdiGlobal.service.ts': {
    'ventasQueEntranHoy motivosDeUnaPagina totalesDelListado listarExcluidasDeLaGlobal contarExcluidasPorConfiguracion capturarGlobal loadGlobalCandidates defaultDeps':
      'PENDIENTE: T11 · L59',
  },
  'services/fiscal/cobradoDeLaOrden.ts': { leerCobradoDeLasOrdenes: POR_SU_ID },
  'services/fiscal/confirmarContratoDePrecio.service.ts': { 'vistaPreviaContrato confirmarContratoIvaIncluido': POR_SU_ID },
  'services/fiscal/encendidoIva.service.ts': { posYAparatosDe: 'NO-APLICA: sólo cuentas que llegaron de SoftRestaurant (originSystem)' },
  'services/fiscal/librosDeOrdenes.ts': {
    'sqlDeOrdenesDelPeriodo sqlDelConteo recorrerLibros':
      'NO-APLICA: parte de los cobros y devoluciones del periodo: el IVA de cada abono va en su día',
  },
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': CON_TARJETAS,
  'services/giftCards/giftCardCancel.service.ts': { 'ventaPagada evaluarCancelacionDeVenta iniciarCancelacionDeVenta': POR_SU_ID },
  'services/giftCards/giftCardCuenta.service.ts': {
    'llaveDeLaVentaDeTarjetas getCuentaDeTarjetasPos revelarCodigosDeLaCuenta': POR_SU_ID,
  },
  'services/inventory/inventoryPosting.service.ts': { existenciasPorRevisar: POR_SU_ID },
  'services/kds/kdsArchive.service.ts': CON_COMANDA,
  'services/kds/kitchenDisplayStations.ts': { esperaAlCobroEnLaCita: POR_SU_ID },
  'services/kds/kitchenPreparation.service.ts': CON_COMANDA,
  'services/kds/kitchenTicketAuthoring.service.ts': {
    'authorKitchenTickets ponerComandasConSuCuenta': POR_SU_ID,
    filasFueraDeSuCuenta: CON_COMANDA,
  },
  'services/loyalty/promotions/promoDeLaVenta.ts': { lineasDeLaVenta: POR_SU_ID },
  'services/mobile/areaTicket.mobile.service.ts': CON_VALES,
  'services/mobile/areaTicketV7.mobile.service.ts': CON_VALES,
  'services/mobile/categoriasDelCorte.service.ts': { getCategoriasDelCorte: 'PENDIENTE: T11 · L53' },
  'services/mobile/comandaCancelada.mobile.service.ts': CON_COMANDA,
  'services/mobile/end-of-day.mobile.service.ts': { getEndOfDaySummary: 'PENDIENTE: T6 · L30' },
  'services/mobile/http-operation.mobile.service.ts': { verifyReceiptRefs: POR_SU_ID },
  'services/mobile/kds.mobile.service.ts': { createKdsOrder: POR_SU_ID },
  'services/mobile/kdsCapacidades.ts': { ventasDeComandas: POR_SU_ID },
  'services/mobile/kdsOutOfStock.mobile.service.ts': EN_LINEA,
  'services/mobile/loyalty.mobile.service.ts': {
    'previaDelCanjeEnCuenta getCustomerLoyalty redeemPointsToOrderInTransaction': POR_SU_ID,
  },
  'services/mobile/order.mobile.service.ts': {
    listOrders: 'PENDIENTE: T6 · L29',
    'crearVentaDeMostradorEnTx updateOrderDetailsInTransaction applyOrderDiscountInTransaction removeOrderDiscountInTransaction descuentosDeOtraClientaPorQuitar splitOrderItemsInTransaction splitOrderBySeatInTransaction mergeOrdersInTransaction payGiftCardBalanceOnOrder attachCustomerToOrder cancelOrderInTransaction':
      POR_SU_ID,
  },
  'services/mobile/separarCuenta/juntarLoQueNoVio.ts': { juntarLoQueNoVioElCobro: POR_SU_ID },
  'services/mobile/separarCuenta/separacionCuadra.ts': { exigirQueLaSeparacionCuadre: POR_SU_ID },
  'services/mobile/separarCuenta/separarEnLaCola.ts': { adoptarSeparacionSinLlave: POR_SU_ID },
  'services/mobile/separarCuenta/unirPartes.ts': { 'laParejaSeparadaEnTx separadaDe exigirQueNadaCambioEnTx': POR_SU_ID },
  'services/mobile/service-charge.mobile.service.ts': {
    'listOrderServiceCharges requireOpenOrder cargoPuestoEnTx rechazarSiLaMesaEsDeOtro syncAutomaticServiceChargesInTransaction': POR_SU_ID,
  },
  'services/mobile/stockCountBase.ts': {
    PAGO_DE_LA_VENTA: 'NO-APLICA: parte de movimientos de inventario por venta; un encargo no mueve existencias',
  },
  'services/mobile/sync-recovery.mobile.service.ts': {
    lookupSyncRecovery: 'POR-ID: busca ventas por la llave (externalId) que les puso el aparato',
  },
  'services/mobile/sync.mobile.service.ts': {
    'ackDesdeHuella mesaAjenaDe applyAddItems ackSiLaRondaYaEstaba cuentaAparteDelCobroTardio cuentaAparteDeLaComanda desciendePorRondaTardia applyOrderMutation cuentaQueQuisoSoltar cuentaDeLaSucursal applyMergeOrders ackDeUnion ackDelToqueYaHecho':
      POR_SU_ID,
    'applyOpenTable applyClearTable nadaSuyoQueLiberar cuentaAparteDelAparatoSaldada': DE_UNA_MESA,
    cuentaAparteDeLaRonda: 'POR-ID: la cuenta que ya guarda los renglones de la ronda, por sus llaves',
  },
  'services/mobile/tablesVersion.service.ts': DE_UNA_MESA,
  'services/mobile/unirCuentas.mobile.service.ts': { cuentasUnidasEn: 'POR-ID: las que se juntaron en una cuenta, desde su id' },
  'services/mobile/void-item.mobile.service.ts': { voidOrderItem: POR_SU_ID },
  'services/moneyCases/anticiposSinAplicar.ts': DE_UNA_RESERVA,
  'services/moneyCases/anticiposSinRespuesta.ts': DE_UNA_RESERVA,
  'services/moneyCases/casosDelVigilante.ts': {
    'buildAbrirCasosSql leerVigentes': 'POR-ID: las cuentas que ya señaló el vigilante, por su id',
  },
  'services/moneyCases/clientesEliminadosConDinero.ts': { abrirCasosDeClientesEliminadosConDineroEn: FIADA_O_VIEJA },
  'services/moneyCases/dobleDevolucion.ts': {
    abrirCasosDeDoblesDevolucionesEn: 'NO-APLICA: parte de dos devoluciones del mismo cobro; la cuenta sólo da su folio',
  },
  'services/moneyCases/pagadosSinLlegada.ts': EN_LINEA,
  'services/negocios/avisosDelPanel.ts': { SIN_VENTAS: 'PENDIENTE: T6 · L36' },
  'services/negocios/productosDelPanel.ts': { sqlVendidoEnLaZona: 'PENDIENTE: T7 · L08' },
  'services/negocios/ventasPorSucursal.ts': { ventasPorSucursal: 'PENDIENTE: T7, T8 y T10 · L04, L52 y L48' },
  'services/onboarding/demoCleanup.service.ts': 'NO-APLICA: junta las cuentas de una demostración para borrarlas todas',
  'services/online-ordering/alLlegar/entregadoSinLlegada.ts': EN_LINEA,
  'services/online-ordering/alLlegar/yaLlego.service.ts': EN_LINEA,
  'services/online-ordering/alLlegar/yaLlegoPagado.service.ts': EN_LINEA,
  'services/online-ordering/beneficios.service.ts': EN_LINEA,
  'services/online-ordering/folios.service.ts': EN_LINEA,
  'services/online-ordering/order.service.ts': { pickOrderNumber: 'NO-APLICA: sólo pregunta si un folio está en uso, para no repetirlo' },
  'services/online-ordering/presence.service.ts': EN_LINEA,
  'services/online-ordering/salida/lugarEnLaBarra.ts': EN_LINEA,
  'services/online-ordering/salida/tocaPreparar.ts': EN_LINEA,
  'services/online-ordering/transitions.service.ts': EN_LINEA,
  'services/organization-dashboard/organizationDashboard.service.ts': {
    'getVisionGlobalSummary getStorePerformance getManagerDashboard getActivityFeed getRevenueVsTarget getVolumeVsTarget getOrgManagers getTopPromoter getStaffSalesTrend getStaffSalesMix getClosingReportData':
      SOLO_COMPLETED,
  },
  'services/organization-dashboard/supervisorSalesExport.service.ts': { getSupervisorSalesExportPage: SOLO_COMPLETED },
  'services/organization/organization.service.ts': {
    'getOrganizationOverview getEnhancedOrganizationOverview getVenueBenchmarks getOrganizationVenues': 'PENDIENTE: T7 · L13',
    getRevenueTrends: 'PENDIENTE: T7 · L14',
  },
  'services/payments/devolucionesPorFuera.ts': DE_UNA_RESERVA,
  'services/playtelecom/linkingNumber.duplicates.ts': 'NO-APLICA: parte de verificaciones de venta de SIM; la cuenta sólo da su folio',
  'services/pos-sync/posSyncOrder.service.ts': { processPosOrderEvent: 'POR-ID: la cuenta de SoftRestaurant que trae el aviso' },
  'services/pos-sync/posSyncOrderItem.service.ts': { applyPosOrderItemEvent: 'POR-ID: la cuenta de SoftRestaurant que trae el aviso' },
  'services/promoters/promoters.service.ts': { 'getPromotersList getPromoterDetail': SOLO_COMPLETED },
  'services/promotions/promotion.service.ts': { applyPromotionInTransaction: POR_SU_ID },
  'services/public/customerPortal.public.service.ts': { susCuentas: EN_LINEA, cteDeDescuentos: CON_DESCUENTO },
  'services/referrals/referralCapture.service.ts': {
    validarCodigoEnTx: 'PENDIENTE: T7 · el mapa no lo decide: hoy un abono cuenta como «ya había comprado» y le quita el referido',
    'resolveIntendedOrderId calificarSiYaSePago captureReferral': POR_SU_ID,
  },
  'services/referrals/referralQualification.service.ts': { onOrderPaid: POR_SU_ID },
  'services/referrals/referralRefund.service.ts': { revertQualifiedReferral: POR_SU_ID },
  'services/reservation/anticipoDelPersonal.service.ts': DE_UNA_RESERVA,
  'services/reservation/checkIn.service.ts': DE_UNA_RESERVA,
  'services/reservation/conQueEntro.ts': DE_UNA_RESERVA,
  'services/reservation/createOrderFromReservation.ts': DE_UNA_RESERVA,
  'services/reservation/cuantosSon.ts': DE_UNA_RESERVA,
  'services/reservation/loYaPagadoDeLaReserva.ts': DE_UNA_RESERVA,
  'services/reservation/preguntaDelAnticipo.ts': DE_UNA_RESERVA,
  'services/reservation/salonDeMesas.ts': DE_UNA_MESA,
  'services/reservation/undoNoShow.service.ts': DE_UNA_RESERVA,
  'services/shared/aplicacionDelDescuento.ts': CON_DESCUENTO,
  'services/shared/cashDrawerPosting.ts': {
    'postCashSaleToDrawer adoptarLoGuardadoParaLaGaveta': 'POR-ID: parte de un cobro y lee el folio de su cuenta',
  },
  'services/shared/creditPacksOnPaidOrder.ts': { retenerRenglonDePaqueteEnTx: POR_SU_ID },
  'services/shared/cuentaCancelada.ts': {
    'rechazarSiCuentaAnuladaEnTx notarDineroEnFolioCerradoEnTx': POR_SU_ID,
    citaQueYaTieneOtraCuenta: DE_UNA_RESERVA,
  },
  'services/shared/cuentaUnida.ts': { 'cuentaDondeQuedo cuentaDeLoQueYaPaso': POR_SU_ID },
  'services/shared/cuponDeLaVenta.ts': { finalizeCouponsForOrder: POR_SU_ID, barrerCuponesSinCanje: CON_DESCUENTO },
  'services/shared/customerSearch.ts': { 'sqlDeFiltrosDeClientes sqlDeSaldosPendientesDeClientes': FIADA_O_VIEJA },
  'services/shared/efectivoSinCorte.ts': { listarEfectivoSinCorte: 'NO-APLICA: parte de cobros en efectivo; la cuenta sólo da su folio' },
  'services/shared/ligaDeClienteEnVenta.ts': {
    'bloquearVentaParaLiga ventaYaCobradaBajoCandado assertCustomerAttributionUnderLock sePuedeQuitarElCliente': POR_SU_ID,
  },
  'services/shared/loyaltyOnLateCustomer.ts': { 'leerVenta fotoDelBeneficiario': POR_SU_ID },
  'services/shared/lugarEsperado.ts': { exigirLugarEsperado: POR_SU_ID },
  'services/shared/pagadaPeroAbierta.ts': { findPaidButOpenOrders: 'PENDIENTE: T11 · L63', findPedidosDePlataformaPorCerrar: EN_LINEA },
  'services/shared/paymentShiftClaim.ts': { 'turnoDeLaVentaQueSeRespeta lockExistingOrderForPayment': POR_SU_ID },
  'services/shared/porCobrar.ts': { apartarClientesDelFiado: POR_SU_ID },
  'services/shared/puntosAlReembolsar.ts': { reversaEnTx: POR_SU_ID },
  'services/shared/saldoReabiertoAlReembolsar.ts': { fijarSaldoReabiertoEnTx: POR_SU_ID },
  'services/shared/tableOrderLock.ts': {
    snapshot: 'NO-APLICA: las cuentas de unas mesas, más las que llegan por su id; la de un encargo no lleva mesa',
    lockOrdersForUpdate: POR_SU_ID,
    lockOrdersOfReservation: DE_UNA_RESERVA,
  },
  'services/shared/usoDelDescuento.ts': CON_DESCUENTO,
  'services/storeCredit/storeCreditRefund.service.ts': { reembolsoDelPos: POR_SU_ID },
  'services/terminal-payment.service.ts': { sendPaymentToTerminal: POR_SU_ID },
  'services/tpv/avisoDeCobroTardio.ts': {
    avisarAprobadoTardioDeLaSolicitud: 'POR-ID: parte de los cobros de una solicitud y lee el folio de su cuenta',
  },
  'services/tpv/cuentasPorCobrar.service.ts': {
    filtroDeBusqueda: 'PENDIENTE: T6 · L32',
    cuentasPorCobrar: 'NO-APLICA: pide una reserva, o un cliente con NO_ES_COBRO_DEL_MOMENTO: la que está en curso no sale',
  },
  'services/tpv/fastPaymentCustomer.ts': { readOrderAttribution: POR_SU_ID },
  'services/tpv/fichas.service.ts': DE_UNA_MESA,
  'services/tpv/historical-reports.service.ts': { queryPeriods: SOLO_COMPLETED },
  'services/tpv/no-instrument-resolution.service.ts': { resolveNoInstrument: POR_SU_ID },
  'services/tpv/order.tpv.service.ts': {
    getOrders: 'PENDIENTE: T6 · L31',
    'consultaDeLapidasDelNegocio consultaDeLlavesEnOtraCuenta consultaDeInstanciasEnOtraCuenta':
      'POR-ID: busca renglones o combos por la llave que les puso la terminal',
    sellSerializedItem: 'NO-APLICA: cuenta las cuentas del negocio sólo para armar el folio SN',
  },
  'services/tpv/payment.tpv.service.ts': {
    'settleStandalonePaymentInTx updateOrderTotalsForStandalonePayment recordFastPayment': POR_SU_ID,
    findSesionesDeValesAtoradas: CON_VALES,
  },
  'services/tpv/paymentEffects.service.ts': { runClaimedPaymentEffect: POR_SU_ID },
  'services/tpv/shift.tpv.service.ts': { getCurrentShift: 'PENDIENTE: T10 · L42', getShiftsSummary: SOLO_COMPLETED },
  'services/tpv/table.tpv.service.ts': {
    'getTablesWithStatus assignTable cadenaDeRondaTardia origenesDeRondaTardia clearTableInTransaction releaseTableIfSettled': DE_UNA_MESA,
    'cuentaAparteParaRondaTardia moveOrderToTableInTransaction reconcileTableAfterOrderRemoved assignOrderWaiterInTransaction': POR_SU_ID,
  },
  'services/tpv/uncharged-reconciliation.service.ts': { reconcileUncharged: POR_SU_ID },
  'services/tpv/ventaDeCobrarSinCobro.tpv.service.ts': { 'exigirYAnotarEnTx anularVentaDeCobrarSinCobro': POR_SU_ID },
  'services/upsell/upsellImpression.service.ts': {
    convertImpression: POR_SU_ID,
    getPerformance: 'NO-APLICA: parte de sugerencias de venta aceptadas en la terminal o el kiosco; un encargo no pasa por ahí',
  },
  'services/venueSalesGuard.ts': {
    exigirSucursalSinEstrenar: 'NO-APLICA: sólo pregunta si la sucursal ya tiene actividad, y un encargo lo es',
  },
  'services/wallet/redeemStampReward.service.ts': { 'leerElCanjeEnTx vistaPreviaDelCanjeEnTx premiosEnLaCuentaEnTx': POR_SU_ID },
  'services/wallet/stampLedger.service.ts': { 'ventaCalificaParaSello grantStamp': POR_SU_ID },
  'services/wallet/ventaConCombo.ts': { ventaConComboSinPagarEnTx: POR_SU_ID },
}

const EN_SU_DIA = 'DINERO-DEL-DÍA: cada cobro cuenta el día en que entró, y el abono es uno más'
const DEL_TURNO = 'DINERO-DEL-DÍA: el dinero del turno o de la caja donde entró, y el abono es uno más'
const PLATAFORMA = 'DINERO-DEL-DÍA: lo que pasó por la plataforma (volumen, comisión o depósito), abonos incluidos'
const DE_QUIEN_VENDE_SIM = 'DINERO-DEL-DÍA: los cobros de un negocio que vende SIM, con o sin su verificación, en su fecha'
const UNO_O_SU_CUENTA = 'NO-APLICA: busca cobros por su id o los de una sola cuenta; no suma los de un periodo'
const DENTRO_DE_CUENTAS = 'NO-APLICA: van dentro de la lectura de sus cuentas; cuáles salen lo dice la lista CUENTAS'
const TIENE_COBROS = 'NO-APLICA: sólo pregunta si hay algún cobro, sin sumarlos'
const DEL_BANCO = 'NO-APLICA: busca el cobro de un aviso del banco o de una solicitud a la terminal, por su llave'
const DE_UN_CAMBIO = 'NO-APLICA: los cobros de un cambio de producto, desde sus ids'
const POR_DEVOLUCION = 'NO-APLICA: liga la devolución con lo que regresó al inventario; un encargo no mueve existencias'
const COMISION_YA_HECHA = 'NO-APLICA: parte de comisiones ya calculadas y lee su cobro o su devolución'

const COBROS: Lista = {
  'config/chatbot/tables/payment.table.ts': {
    PAYMENT_TABLE: 'PENDIENTE: T11 · L64, el mapa no vio éste: sus ejemplos suman cobros como ventas',
  },
  'controllers/dashboard/payment.dashboard.controller.ts': { 'getPaymentReceipts updatePayment deletePayment': UNO_O_SU_CUENTA },
  'controllers/superadmin/ecommerceMerchants.superadmin.controller.ts': TIENE_COBROS,
  'controllers/tpv/payment.tpv.controller.ts': { 'sendPaymentReceipt sendPaymentReceiptWhatsApp': UNO_O_SU_CUENTA },
  'jobs/abandoned-orders-cleanup.job.ts': TIENE_COBROS,
  'jobs/blumon-payment-audit.job.ts': 'DINERO-DEL-DÍA: coteja cada cobro con tarjeta con el aviso de su banco',
  'jobs/cash-close-pair-reconciler.job.ts': DEL_TURNO,
  'jobs/cash-drawer-reconciler.job.ts': DEL_TURNO,
  'jobs/exchange-card-settlement.job.ts': DE_UN_CAMBIO,
  'jobs/giftCardReconciliation.job.ts': CON_TARJETAS,
  'jobs/money-integrity-watchdog.job.ts': { buildWatchdogSql: 'PENDIENTE: T11 · L63' },
  'jobs/nightly-sales-summary.job.ts': { getOrderSourcesBreakdown: 'PENDIENTE: T7, T8 y T11 · L06, L52 y L57' },
  'jobs/playtelecomEventSimReassignment.job.ts': { reassignEventSimSalesForRule: UNO_O_SU_CUENTA },
  'jobs/ventas-cobrar-abandonadas.job.ts': TIENE_COBROS,
  'jobs/venue-commission-settlement.job.ts': PLATAFORMA,
  'mcp/tools/lateStamp.ts': { registerLateStampTools: 'PENDIENTE: T11 · L62' },
  'mcp/tools/orders.ts': { 'recent_orders find_order': DENTRO_DE_CUENTAS },
  'mcp/tools/overview.ts': { today_overview: 'PENDIENTE: T10 · L56' },
  'mcp/tools/payments.ts': {
    'CUENTA_QUE_DEVUELVE loQueDejoLaDevolucion issue_refund refund_order_items refund_payment_link_to_card record_manual_payment':
      UNO_O_SU_CUENTA,
    payments_by_device: EN_SU_DIA,
    'list_payments list_refunds': 'PENDIENTE: T11 · L58',
  },
  'mcp/tools/reservations.ts': { suCuentaAlLlegar: UNO_O_SU_CUENTA },
  'mcp/tools/sales.ts': { daily_sales: 'PENDIENTE: T10 · L54' },
  'mcp/tools/terminals.ts': { 'terminal_payment_requests refund_card_on_terminal': UNO_O_SU_CUENTA },
  'mcp/tools/trends.ts': {
    sales_comparison: 'PENDIENTE: T10 · L55',
    revenue_by_venue: 'PENDIENTE: T10 · el mapa no lo vio: suma cobros por sucursal como ventas',
  },
  'routes/campo.tpv.routes.ts': { evidenciaDeEstaSucursal: UNO_O_SU_CUENTA },
  'routes/tpv.routes.ts': { '(módulo)': DENTRO_DE_CUENTAS },
  'services/b4bit/b4bit.service.ts': {
    'lockB4BitPaymentRow settleOrderForConfirmedCryptoPayment cancelCryptoPayment': UNO_O_SU_CUENTA,
  },
  'services/creditPacks/devolucionPorFuera.ts': { registrarDevolucionPorFuera: UNO_O_SU_CUENTA },
  'services/creditPacks/paqueteEnElFolio.ts': { 'devueltoPorRenglon reembolsoTocaElPaquete': UNO_O_SU_CUENTA },
  'services/creditPacks/puertaDelPaquete.ts': { 'estadoDelPaqueteEnElFolio devolverPaquete': UNO_O_SU_CUENTA },
  'services/crm/clientFacts.ts': {
    reservationChargedFrom: DE_UNA_RESERVA,
    'cobroEnLaVentana pagosPorAvoqado clientFactsLateral': PLATAFORMA,
  },
  'services/crm/clients.service.ts': PLATAFORMA,
  'services/crm/realVenueSql.ts': 'DINERO-DEL-DÍA: ¿el negocio ya cobró algo? Un abono es dinero de verdad',
  'services/crm/sweep.service.ts': 'DINERO-DEL-DÍA: la fecha del primer cobro del negocio, aunque sea un abono',
  'services/dashboard/accounting.dashboard.service.ts': EN_SU_DIA,
  'services/dashboard/assistant.dashboard.service.ts': {
    getSalesData: 'PENDIENTE: T10 · el mapa no la vio: suma cobros y los contesta como «ventas»',
    getAlertsData: 'NO-APLICA: sólo cuenta los cobros FAILED de ayer a hoy',
  },
  'services/dashboard/availableBalance.dashboard.service.ts': PLATAFORMA,
  'services/dashboard/bankReconciliation.service.ts': 'DINERO-DEL-DÍA: cada cobro se busca en el banco en su fecha',
  'services/dashboard/cashCloseout.dashboard.service.ts': DEL_TURNO,
  'services/dashboard/cashRoundingPreview.dashboard.service.ts': 'DINERO-DEL-DÍA: cuánto habría redondeado cada cobro en efectivo',
  'services/dashboard/commission/comisionPorRenglon.ts': { devueltoPorArticulo: UNO_O_SU_CUENTA },
  'services/dashboard/commission/commission-calculation.service.ts': {
    'revertidoPorLasOtras createRefundCommission anularComision originalDelReverso cobroOriginalDelReverso': UNO_O_SU_CUENTA,
  },
  'services/dashboard/commission/commission-utils.ts': { otrosCobros: UNO_O_SU_CUENTA },
  'services/dashboard/commission/sales-goal.service.ts': {
    'ventasDeLaPersonaDesde calculateCurrentSales':
      'PENDIENTE: T7 · el mapa no las vio: la meta en dinero suma cobros, y el abono la adelanta',
    'sqlRenglonDe piezasDesde': 'NO-APLICA: los cobros de cada cuenta sólo dicen de quién son sus piezas; cuáles cuentan lo dice CUENTAS',
  },
  'services/dashboard/cost-management.service.ts': PLATAFORMA,
  'services/dashboard/customer.dashboard.service.ts': { settleCustomerBalance: UNO_O_SU_CUENTA },
  'services/dashboard/ecommerceMerchant.service.ts': TIENE_COBROS,
  'services/dashboard/exchange.dashboard.service.ts': { getExchangeForDashboard: DE_UN_CAMBIO },
  'services/dashboard/generalStats.dashboard.service.ts': {
    'getGeneralStatsData getBasicMetricsDetailsPage fetchLegacyBasicMetricPayments': EN_SU_DIA,
    getBasicMetricsData: 'PENDIENTE: T10 · L47',
    'getRevenueTrendsData getAOVTrendsData': DENTRO_DE_CUENTAS,
  },
  'services/dashboard/indicadoresDelTablero.service.ts': { getIndicadoresDelTablero: 'PENDIENTE: T10 · L07' },
  'services/dashboard/manualPayment.service.ts': {
    createManualPayment: UNO_O_SU_CUENTA,
    getExternalSources: 'NO-APLICA: sólo junta los nombres de otras formas de cobro que ya usó el negocio',
  },
  'services/dashboard/order.dashboard.service.ts': { getOrders: DENTRO_DE_CUENTAS, 'getOrderById settleOrder': UNO_O_SU_CUENTA },
  'services/dashboard/payment.dashboard.service.ts': {
    'getPaymentsData fetchPaymentsForExport fetchPaymentsExportPage': 'PENDIENTE: T11 · L58',
    'llavesEnSql contarEnSql countPaymentsForExport countPaymentsForExportHasta':
      'DINERO-DEL-DÍA: cuántos cobros salen en Pagos, y ahí sale cada abono',
    'getPaymentById updatePayment deletePayment': UNO_O_SU_CUENTA,
  },
  'services/dashboard/paymentByAmount.dashboard.service.ts': 'DINERO-DEL-DÍA: busca cobros por su importe, y ahí sale cada abono',
  'services/dashboard/paymentLink.service.ts': {
    'ligaYaPagada getSessionStatus sendPaymentLinkReceiptWhatsapp sendPaymentLinkReceiptEmail':
      'NO-APLICA: el cobro de una sesión de liga de pago, por su llave',
  },
  'services/dashboard/paymentSummary.dashboard.service.ts': 'DINERO-DEL-DÍA: los totales de Pagos, y ahí cuenta cada abono',
  'services/dashboard/receipt.dashboard.service.ts': { generateAndStoreReceipt: UNO_O_SU_CUENTA },
  'services/dashboard/reembolsoEnVariosCobros.service.ts': {
    'repartirEnTx cuentaDelCobro previewRefund refundPayment': UNO_O_SU_CUENTA,
  },
  'services/dashboard/refund.dashboard.service.ts': {
    'refundedItemsOfOrder devolucionesDeLaCuentaEnTx devolucionesDelFolioDelCobro rechazarSiAcabaDeDevolverseEnTx bloquearCobroParaReembolso centavosQueLeQuedanAlCobro exigirImporteSinAjusteDeLaApp devolucionesATarjetaSinRenglon writeRefundInTx devolverUnCobroEnTx issueRefund listRefundsForPayment':
      UNO_O_SU_CUENTA,
  },
  'services/dashboard/refunds.dashboard.service.ts': { getRefundsReport: 'PENDIENTE: T11 · L58' },
  'services/dashboard/reservationSettings.service.ts': 'NO-APLICA: `payments` es aquí un bloque de la configuración de reservas, no cobros',
  'services/dashboard/sale-verification.dashboard.service.ts': DE_QUIEN_VENDE_SIM,
  'services/dashboard/sale-verification.org.dashboard.service.ts': {
    'listOrgSaleVerifications getOrgSalesSummary': DE_QUIEN_VENDE_SIM,
    'completedSalesFromWhere categoriaPorVentaSql': 'NO-APLICA: sólo cobros con su verificación de venta de SIM',
    'cuentaQueSigueAlCobro editOrgSaleVerification': UNO_O_SU_CUENTA,
  },
  'services/dashboard/sales-by-item.dashboard.service.ts': { sqlFormaDePagoDeLaCuenta: UNO_O_SU_CUENTA },
  'services/dashboard/sales-summary.dashboard.service.ts': {
    'getSalesSummary calculateTimePeriodMetrics': 'PENDIENTE: T8 · L49 a L52',
    computeSettlementProjection: PLATAFORMA,
    computeGiftCardFigures: CON_TARJETAS,
    'countSalesSummaryDetailRows fetchSalesSummaryDetailRows fetchSalesSummaryDetailPage countSalesSummaryDetailRowsHasta':
      'DINERO-DEL-DÍA: el detalle del Resumen es la lista de cobros, y ahí sale cada abono',
  },
  'services/dashboard/salesSummaryCanales.ts': {
    marcasDe: 'PENDIENTE: T11 · L57',
    computeSalesByChannel: 'PENDIENTE: T8 · L52',
  },
  'services/dashboard/salesSummaryPoblacion.ts': {
    'sqlCuentaCobrada sqlEsCuenta':
      'NO-APLICA: los cobros de UNA cuenta, para decidir si cuenta; lo que aún no es venta lo saca la T7 en CUENTAS',
  },
  'services/dashboard/settlementCalendar.dashboard.service.ts': PLATAFORMA,
  'services/dashboard/settlementReport/settlementReport.service.ts': PLATAFORMA,
  'services/dashboard/settlementWeekByGroups.service.ts': PLATAFORMA,
  'services/dashboard/shared-query.service.ts': {
    getSalesForPeriod: 'PENDIENTE: T7 y T10 · L15',
    getSalesTimeSeries: 'PENDIENTE: T10 · el mapa no la vio: la gráfica de «ventas» del asistente suma cobros',
    getProfitAnalysis: 'PENDIENTE: T10 · el mapa no la vio: su «ingreso total» suma cobros y su costo sale de los productos',
    getStaffPerformance: DENTRO_DE_CUENTAS,
    getPaymentMethodBreakdown: EN_SU_DIA,
  },
  'services/dashboard/shift.dashboard.service.ts': {
    'ORDEN_DEL_DETALLE leerElTurnoDelDetalle': 'PENDIENTE: T10 · L44',
    'efectivoPorLugarDelTurno updateShift': DEL_TURNO,
  },
  'services/dashboard/staffPay/devolucionesPendientes.ts': COMISION_YA_HECHA,
  'services/dashboard/staffPay/fuentesVenta.ts': {
    'originalDelReverso comisionBarrible detalleComisiones': COMISION_YA_HECHA,
    propinasBase: 'DINERO-DEL-DÍA: la propina de cada cobro, el día en que entró',
  },
  'services/dashboard/superadmin.service.ts': PLATAFORMA,
  'services/dashboard/team.dashboard.service.ts': { 'getTeamMembers getTeamMember': 'DINERO-DEL-DÍA: las propinas que cobró cada persona' },
  'services/dashboard/tenderType.dashboard.service.ts': EN_SU_DIA,
  'services/dashboard/testing.dashboard.service.ts': 'NO-APLICA: sólo los pagos de prueba del equipo de Avoqado',
  'services/dashboard/text-to-sql-assistant.service.ts': { RULES_AND_PATTERNS: 'PENDIENTE: T11 · L64' },
  'services/dashboard/tpv.dashboard.service.ts': {
    getTerminalsData: 'DINERO-DEL-DÍA: lo que cobró cada terminal',
    deleteTpv: TIENE_COBROS,
  },
  'services/dashboard/venue.dashboard.service.ts': { deleteVenue: 'NO-APLICA: junta los cobros del negocio para borrarlos con él' },
  'services/dashboard/venueCheckout.service.ts': { getVenueCheckoutSessionStatus: UNO_O_SU_CUENTA },
  'services/delivery-channels/core/applyDeliveryRefund.service.ts': EN_LINEA,
  'services/delivery-channels/core/cancelDeliveryOrder.service.ts': EN_LINEA,
  'services/delivery-channels/core/deliveryCashPending.service.ts': EN_LINEA,
  'services/delivery-channels/core/deliveryOrderIngestion.service.ts': EN_LINEA,
  'services/delivery-channels/core/deliveryReconciliation.service.ts': EN_LINEA,
  'services/exchanges/exchange.service.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeAccountingAt.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeCharge.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeDetail.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeMarks.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeSale.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeSettle.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeTerminalRefund.ts': DE_UN_CAMBIO,
  'services/exchanges/exchangeTx.ts': DE_UN_CAMBIO,
  'services/fiscal/abonosDevueltos.ts': { 'sinAbonosDevueltos cobrosVueltosADeber': UNO_O_SU_CUENTA },
  'services/fiscal/autoPosting.service.ts': 'DINERO-DEL-DÍA: la póliza asienta cada cobro en su fecha',
  'services/fiscal/cfdi.service.ts': {
    'conSusNotasPendientes ventaConDevolucion': UNO_O_SU_CUENTA,
    loadOrderForCfdiFromDb: 'PENDIENTE: T11 · L60',
  },
  'services/fiscal/cfdiCreditNote.service.ts': {
    'facturacionApagada ventaDevueltaCompletaDe loadRefundForCreditNoteFromDb': UNO_O_SU_CUENTA,
  },
  'services/fiscal/cfdiGlobal.service.ts': {
    'rangoDeUltimosCobros listarExcluidasDeLaGlobal sobreCobros ORDER_SELECT': 'PENDIENTE: T11 · L59',
  },
  'services/fiscal/cogs.service.ts': POR_DEVOLUCION,
  'services/fiscal/deliveryFiscalDelta.ts': { processorDataDeDevoluciones: UNO_O_SU_CUENTA },
  'services/fiscal/facturaConDevolucion.ts': { 'devolucionesFiscales devueltasCompletas': UNO_O_SU_CUENTA },
  'services/fiscal/formaDePagoComprobada.service.ts': { cobrosDeApp: UNO_O_SU_CUENTA },
  'services/fiscal/librosDeOrdenes.ts': 'DINERO-DEL-DÍA: el IVA y el ingreso de cada cobro van en su fecha',
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': CON_TARJETAS,
  'services/giftCards/giftCardCancel.service.ts': CON_TARJETAS,
  'services/giftCards/giftCardLedger.ts': CON_TARJETAS,
  'services/giftCards/giftCardReports.service.ts': CON_TARJETAS,
  'services/inventory/costoDelRegreso.ts': POR_DEVOLUCION,
  'services/inventory/regresoConImporte.ts': POR_DEVOLUCION,
  'services/inventory/reponerLoQueFalta.ts': POR_DEVOLUCION,
  'services/kds/kitchenTicketAuthoring.service.ts': { authorKitchenTickets: UNO_O_SU_CUENTA },
  'services/legacy/mergedPayments.service.ts': EN_SU_DIA,
  'services/legacy/qrPayments.legacy.service.ts': 'NO-APLICA: cobros de la base anterior de un cliente, que no tiene encargos',
  'services/liveDemo.service.ts': 'NO-APLICA: sólo los cobros simulados de una demostración',
  'services/marketing/metaConversions.service.ts': 'DINERO-DEL-DÍA: el primer cobro del negocio, aunque sea un abono',
  'services/mobile/areaTicketV7.mobile.service.ts': CON_VALES,
  'services/mobile/avisoDeVentaSinRed.ts': { cierreDeLaVentaApartada: UNO_O_SU_CUENTA },
  'services/mobile/cash-drawer.mobile.service.ts': DEL_TURNO,
  'services/mobile/categoriasDelCorte.service.ts': { 'cobrosDeLaFoto COBRO_QUE_LO_PAGO getCategoriasDelCorte': 'PENDIENTE: T11 · L53' },
  'services/mobile/cortesia-pendiente.mobile.service.ts': TIENE_COBROS,
  'services/mobile/end-of-day.mobile.service.ts': DEL_TURNO,
  'services/mobile/order.mobile.service.ts': {
    listOrders: DENTRO_DE_CUENTAS,
    'getOrder registrarAbonoEnTx esLaMismaVentaConSaldo respuestaGuardadaDelCombo returnGiftBalanceAndCancelOrder attachCustomerToPayment':
      UNO_O_SU_CUENTA,
    attachCustomerToLatestPayment: 'NO-APLICA: el último cobro de esa persona por ese importe, para ligarle su cliente',
  },
  'services/mobile/separarCuenta/huellaDeLaCuenta.ts': { huellaDeLaCuentaEnTx: UNO_O_SU_CUENTA },
  'services/mobile/stockCountBase.ts': { PAGO_DE_LA_VENTA: 'NO-APLICA: la hora del primer cobro de una venta que movió inventario' },
  'services/mobile/sync-recovery.mobile.service.ts': TIENE_COBROS,
  'services/mobile/transaction.mobile.service.ts': { 'getTransactions getTransactionDetail': 'PENDIENTE: T11 · L58' },
  'services/moneyCases/anticiposSinAplicar.ts': DE_UNA_RESERVA,
  'services/moneyCases/casosDelVigilante.ts': {
    'ultimoCobroSql cuentaDelSobrepagoSql leerVigentes abrirCasosDeAprobadosTardios': UNO_O_SU_CUENTA,
    abrirCasosDeCobrosBlumonSinAviso: 'DINERO-DEL-DÍA: coteja cada cobro con tarjeta con el aviso de su banco',
  },
  'services/moneyCases/cobrosEnSucursalSinVentas.ts': { abrirCasosDeCobrosEnSucursalSinVentasEn: UNO_O_SU_CUENTA },
  'services/moneyCases/dobleDevolucion.ts': 'NO-APLICA: dos devoluciones del mismo cobro, comparadas entre ellas',
  'services/moneyCases/pagadosSinLlegada.ts': EN_LINEA,
  'services/negocios/avisosDelPanel.ts': {
    SIN_VENTAS: 'PENDIENTE: T6 · L36',
    'semanaAnterior SIN_CONEXION': 'DINERO-DEL-DÍA: cuándo cobró cada sucursal o terminal, y el abono es un cobro',
  },
  'services/negocios/ventasPorSucursal.ts': {
    ventasPorSucursal: 'PENDIENTE: T8 y T10 · L52 y L48',
    ultimaVentaPorSucursal: 'DINERO-DEL-DÍA: la hora del último cobro, y el abono es un cobro',
  },
  'services/onboarding/correosDeLaPrueba.service.ts': 'DINERO-DEL-DÍA: ¿el negocio ya cobró en su prueba?, y el abono es un cobro',
  'services/online-ordering/beneficiosDeLaCuenta.ts': { HORA_DEL_PAGO_SELECT: UNO_O_SU_CUENTA },
  'services/online-ordering/card/guards.ts': { assertCardRefundGoesThroughOnlineOrders: UNO_O_SU_CUENTA },
  'services/online-ordering/card/refund.service.ts': EN_LINEA,
  'services/online-ordering/card/refundDeLiga.service.ts': { buscarCobro: UNO_O_SU_CUENTA },
  'services/online-ordering/folios.service.ts': EN_LINEA,
  'services/online-ordering/paidPickupSync.ts': EN_LINEA,
  'services/online-ordering/salida/enEspera.ts': EN_LINEA,
  'services/online-ordering/salida/tocaPreparar.ts': EN_LINEA,
  'services/online-ordering/salida/ventaDevuelta.ts': EN_LINEA,
  'services/online-ordering/transitions.service.ts': EN_LINEA,
  'services/organization-dashboard/orgInventoryByResponsible.service.ts': 'NO-APLICA: sólo el cobro con que se vendió cada SIM',
  'services/organization-dashboard/organizationDashboard.service.ts': {
    'cashSalesPerTimeEntry getStaffAttendance getSalesHeatmap getVisionGlobalSummary':
      'DINERO-DEL-DÍA: el efectivo o los cobros de cada persona en su día',
    'getActivityFeed getClosingReportData': DENTRO_DE_CUENTAS,
  },
  'services/organization/organization.service.ts': {
    'cobrosPorSucursal getOrganizationOverview getEnhancedOrganizationOverview getVenueBenchmarks getOrganizationVenues':
      'PENDIENTE: T7 · L13: su importe suma cobros; decidir si es dinero en su día, como Inicio',
    getRevenueTrends: 'PENDIENTE: T7 · L14: su importe suma cobros; decidir si es dinero en su día, como Inicio',
  },
  'services/partner/partner.service.ts': 'NO-APLICA: parte de equipos con número de serie ya vendidos',
  'services/payments/comisionPorCalcular.ts': { comisionesPorCalcular: UNO_O_SU_CUENTA },
  'services/payments/deferredTransactionCost.service.ts': {
    'convergerCostoDeTransaccion sqlReembolsosConTrabajoPendiente': UNO_O_SU_CUENTA,
  },
  'services/payments/reclamoDeVenta.ts': DEL_BANCO,
  'services/payments/reclamosAlBanco.ts': TIENE_COBROS,
  'services/payments/settlementCalculation.service.ts': PLATAFORMA,
  'services/playtelecom/linkingNumber.duplicates.ts': 'NO-APLICA: sólo cobros con su verificación de venta de SIM',
  'services/pos-sync/posSyncOrder.service.ts': { processPaymentsForOrder: UNO_O_SU_CUENTA },
  'services/referrals/referralCapture.service.ts': {
    validarCodigoEnTx: 'PENDIENTE: T7 · el mapa no lo decide: hoy un abono cuenta como «ya había comprado» y le quita el referido',
  },
  'services/referrals/referralReversalPolicy.service.ts': { isOrderFullyReversed: UNO_O_SU_CUENTA },
  'services/reservation/anticipoDelPersonal.service.ts': DE_UNA_RESERVA,
  'services/reservation/checkIn.service.ts': DE_UNA_RESERVA,
  'services/reservation/conQueEntro.ts': DE_UNA_RESERVA,
  'services/reservation/createOrderFromReservation.ts': DE_UNA_RESERVA,
  'services/reservation/preguntaDelAnticipo.ts': DE_UNA_RESERVA,
  'services/reservation/reservationPrepaymentMarks.ts': {
    SQL_LATERAL_DEL_ANTICIPO: 'NO-APLICA: de una cuenta, sólo el cobro que nació del anticipo de su reserva',
  },
  'services/serialized-inventory/custody.service.ts': 'NO-APLICA: parte de los SIM que trae cada promotor',
  'services/settlement-report.service.ts': PLATAFORMA,
  'services/shared/alcanceDeHistorial.ts': {
    whereCuentaPropia: 'NO-APLICA: ¿esta persona cobró la cuenta?, para dejarla ver en su historial',
  },
  'services/shared/avisosDeCaja.ts': { avisarLoQueLlegoDespues: UNO_O_SU_CUENTA },
  'services/shared/baseDeLealtad.ts': { baseDeLealtadDeLaVenta: UNO_O_SU_CUENTA },
  'services/shared/cajaDelCobro.ts': { precedencia: UNO_O_SU_CUENTA },
  'services/shared/candadosDelLote.ts': { 'bloquearSinEsperar bloquearLoteConOriginales': UNO_O_SU_CUENTA },
  'services/shared/cashDrawerPosting.ts': DEL_TURNO,
  'services/shared/cobroDelProtocolo.ts': {
    'cobrosDelProtocolo efectivoManualEditable bloquearConSuOriginal bloquearPayments': UNO_O_SU_CUENTA,
  },
  'services/shared/cuentaCancelada.ts': { cobradoATiempoEnTx: UNO_O_SU_CUENTA },
  'services/shared/cuentaConAbono.ts': { cobroDeLaCuentaEnTx: UNO_O_SU_CUENTA },
  'services/shared/desgloseAlFirmar.ts': DEL_TURNO,
  'services/shared/destinoDelReembolso.ts': { origenDelDinero: UNO_O_SU_CUENTA },
  'services/shared/devolucionCompleta.ts': { devolucionCubreLaVenta: UNO_O_SU_CUENTA },
  'services/shared/eventosDelCorte.ts': DEL_TURNO,
  'services/shared/ligaDeClienteEnVenta.ts': { 'ventaTieneReembolso assertCustomerAttributionUnderLock': UNO_O_SU_CUENTA },
  'services/shared/loyaltyOnLateCustomer.ts': { 'VENTA_SELECT describeSaleStampForPayment': UNO_O_SU_CUENTA },
  'services/shared/loyaltyOnPaidOrder.ts': { premioDeLaVenta: UNO_O_SU_CUENTA },
  'services/shared/nombreDelPago.ts': { conNombreDelCobro: UNO_O_SU_CUENTA },
  'services/shared/orderCancelGuard.ts': { rechazarSiNoSePuedeCancelar: UNO_O_SU_CUENTA },
  'services/shared/pagadaPeroAbierta.ts': {
    'pagadoQueCubreSql baseQueDebeCubrirseSql': 'NO-APLICA: lo pagado de UNA cuenta, la que le pasa quien la llama',
    'criterioPagadaPeroAbiertaSql findPaidButOpenOrders': 'PENDIENTE: T11 · L63',
  },
  'services/shared/paymentShiftClaim.ts': { lockExistingOrderForPayment: UNO_O_SU_CUENTA },
  'services/shared/priorCompletedPayments.ts': { countPriorCompletedPayments: UNO_O_SU_CUENTA },
  'services/shared/puntosAlReembolsar.ts': {
    'reversaEnTx ventaDeLosPuntos quitarPuntosPorReembolso quitarDevolucionesDelCambioEnTx': UNO_O_SU_CUENTA,
  },
  'services/shared/receiptForPayment.service.ts': { getReceiptForPayment: UNO_O_SU_CUENTA },
  'services/shared/saldoReabiertoAlReembolsar.ts': { 'fijarSaldoReabiertoEnTx cobradoQueCubreEnTx': UNO_O_SU_CUENTA },
  'services/shared/setCajaDelAparato.ts': DEL_TURNO,
  'services/shared/ticketTotals.ts': { 'contarCobrosDeVenta cargarTotalesDelTicket': UNO_O_SU_CUENTA },
  'services/shared/vendedorDelMovimiento.ts': {
    SQL_COBRO_ORIGINAL_DE_LA_DEVOLUCION: 'NO-APLICA: sólo une una devolución con su cobro original',
  },
  'services/shared/ventaDeCobrar.ts': TIENE_COBROS,
  'services/shared/ventasDelTurno.ts': DEL_TURNO,
  'services/storeCredit/respaldoDeLaRaiz.ts': { respaldoVigenteDeLaRaiz: UNO_O_SU_CUENTA },
  'services/storeCredit/storeCreditRefund.service.ts': { cobroParaDevolver: UNO_O_SU_CUENTA },
  'services/storeCredit/terminalRefundMarker.ts': { rechazarSiLaTerminalEstaDevolviendo: UNO_O_SU_CUENTA },
  'services/superadmin/creditAssessment.service.ts': PLATAFORMA,
  'services/superadmin/dashboard.service.ts': PLATAFORMA,
  'services/superadmin/earnings.service.ts': EN_LINEA,
  'services/superadmin/merchantAccount.service.ts': TIENE_COBROS,
  'services/superadmin/paymentAnalytics.service.ts': PLATAFORMA,
  'services/superadmin/paymentProvider.service.ts': TIENE_COBROS,
  'services/superadmin/rateCorrection/rateCorrectionApply.ts': PLATAFORMA,
  'services/superadmin/rateCorrection/rateCorrectionPreview.ts': PLATAFORMA,
  'services/superadmin/settlementCalendar.superadmin.service.ts': PLATAFORMA,
  'services/terminal-payment.service.ts': DEL_BANCO,
  'services/tpv/angelpay-webhook.service.ts': DEL_BANCO,
  'services/tpv/avisoDeCobroSinPermiso.ts': { escribirAvisoDeCobroSinPermiso: UNO_O_SU_CUENTA },
  'services/tpv/avisoDeCobroTardio.ts': DEL_BANCO,
  'services/tpv/avisoDelBancoComprobado.ts': DEL_BANCO,
  'services/tpv/avisoDelMotor.ts': DEL_BANCO,
  'services/tpv/blumon-webhook.service.ts': DEL_BANCO,
  'services/tpv/campo/ventaDeCampo.service.ts': TIENE_COBROS,
  'services/tpv/cuentasPorCobrar.service.ts': { cuentasPorCobrar: DENTRO_DE_CUENTAS },
  'services/tpv/devolucionDelMotor.ts': DEL_BANCO,
  'services/tpv/digitalReceipt.tpv.service.ts': { generateDigitalReceipt: UNO_O_SU_CUENTA },
  'services/tpv/evidenciaPositivaSql.ts': DEL_BANCO,
  'services/tpv/historical-reports.service.ts': {
    queryPeriods: 'PENDIENTE: T10 · el mapa no lo vio: `total_sales` suma cobros y las cuentas exigen COMPLETED',
  },
  'services/tpv/merchantRouting.service.ts': PLATAFORMA,
  'services/tpv/no-instrument-resolution.service.ts': { resolveNoInstrument: DEL_BANCO },
  'services/tpv/order.tpv.service.ts': {
    getOrders: DENTRO_DE_CUENTAS,
    'createOrder getOrder fetchOrderForTpvResponse CUENTA_DE_LA_RONDA updateGuestInfo removeOrderItem compItems voidItems applyDiscount addSerializedItemToOrder sellSerializedItem':
      UNO_O_SU_CUENTA,
  },
  'services/tpv/payment.tpv.service.ts': {
    getPayments: 'PENDIENTE: T11 · L58',
    'buscarRegistroPorReferencia retomarCobroDeValesAtorado recordOrderPayment snapshotOrderPaymentIds verifyDelegatedPaymentLanded':
      UNO_O_SU_CUENTA,
    findSesionesDeValesAtoradas: CON_VALES,
  },
  'services/tpv/paymentEffects.service.ts': { 'enqueuePaymentEffect runClaimedPaymentEffect': UNO_O_SU_CUENTA },
  'services/tpv/reembolsoRechazadoConCaso.ts': { abrirCasoSiLaTerminalYaDevolvio: UNO_O_SU_CUENTA },
  'services/tpv/refund.tpv.service.ts': { recordRefund: UNO_O_SU_CUENTA },
  'services/tpv/registroRepetido.ts': { consolidarRegistroRepetidoDetallado: UNO_O_SU_CUENTA },
  'services/tpv/sale-verification.service.ts': { 'lockPaymentAuthority createSaleVerification createOrUpdateProofOfSale': UNO_O_SU_CUENTA },
  'services/tpv/shift.tpv.service.ts': {
    'getShiftsSummary readShiftPaymentsForClose': 'PENDIENTE: T10 · L43',
    'getCurrentShift rollupDeCobrosPorTurno getShifts': DEL_TURNO,
    yaTerminadasAl: DENTRO_DE_CUENTAS,
  },
  'services/tpv/table.tpv.service.ts': { getTablesWithStatus: DE_UNA_MESA },
  'services/tpv/uncharged-reconciliation.service.ts': { hayPagoDeLaSolicitud: DEL_BANCO },
  'services/tpv/ventaDeCobrarSinCobro.tpv.service.ts': { exigirYAnotarEnTx: TIENE_COBROS },
  'services/venuePaymentConfig.service.ts': TIENE_COBROS,
  'services/venueSalesGuard.ts': TIENE_COBROS,
  'services/wallet/stampLedger.service.ts': { 'cadenaDelCambioDevuelta ningunaDevolucionQuitaLealtad': UNO_O_SU_CUENTA },
}

/** Lectores que esta prueba no ve (arriba dice por qué). Sólo comprueba que sigan existiendo con ese nombre. */
const A_MANO: Record<string, string> = {
  'config/chatbot/tables/order.table.ts#ORDER_ITEM_TABLE':
    'PENDIENTE: T11 · L64, el mapa no vio éste: su ejemplo suma renglones de todas las cuentas',
  'controllers/public/cfdi.public.controller.ts#autofacturaController': 'PENDIENTE: T11 · L61',
  'mcp/tools/compareSalesPeriods.ts#compare_sales_periods': 'PENDIENTE: T10 · el mapa no lo vio: compara dos Resúmenes de ventas',
  'mcp/tools/salesByChannel.ts#sales_by_channel': 'PENDIENTE: T10 · el mapa no lo vio: enseña el Resumen de ventas por canal',
  'services/dashboard/salesSummaryCanales.ts#canalDeLaCuenta': 'PENDIENTE: T11 · L57',
  'services/dashboard/salesSummaryCanales.ts#sqlCanalDeLaCuenta': 'PENDIENTE: T11 · L57',
  'services/dashboard/salesSummaryCobradoPorAdelantado.ts#computePrepaidOutsideSales': 'PENDIENTE: T8 · L51',
  'services/organization/organization.service.ts#getTopItems': 'PENDIENTE: T7 · L13: suma los renglones de ordersInPeriod',
  'services/shared/paymentShiftClaim.ts#claimShiftForCapturedPayment': 'PENDIENTE: T10 · L46',
  'services/shared/ventasPorCategoria.ts#repartirPorCategoria': 'PENDIENTE: T11 · L53',
  'services/tpv/shift.tpv.service.ts#contarOrdenesCobradas': 'PENDIENTE: T10 · L43',
}

/** `archivo#función` de lo que ya trae la pieza y otros la usan: quien nombra a una de éstas también cumple. */
const YA_LA_TRAEN: Record<Pieza, string[]> = { 'NO-VENTA': [], 'EN-CURSO': [] }

const COMO_SE_ARREGLA = `
Un encargo (trabajo a la medida) se cobra en abonos: su cuenta lleva \`workOrderId\` y existe semanas antes de ser venta. No lleva mesa,
reserva, pedido en línea ni producto del catálogo, y nace con \`source: DASHBOARD_MANUAL\`. Di qué hace tu función con ella, con una razón
que se pueda comprobar leyéndola, en tests/unit/architecture/encargosLectores.test.ts:

  CUENTAS (lee Order)
    NO-VENTA: …   suma ventas, metas o reportes. Filtra con YA_ES_VENTA o sqlYaEsVenta(alias)
    EN-CURSO: …   enseña cuentas abiertas o por cobrar. Filtra con NO_ESTA_EN_CURSO o sqlNoEstaEnCurso(alias)
    COMPLETED: …  sólo lee cuentas COMPLETED o PAID (compruébalo en su filtro: la que se debe no llega ahí)
    POR-ID: …     la cuenta llega por su id
    NO-APLICA: …  la de un encargo no puede salir ahí, y por qué
  COBROS (lee Payment)
    DINERO-DEL-DÍA: …  suma cada cobro el día en que entró: el abono cuenta
    ABONO: …           aparta los abonos de las ventas
    NO-APLICA: …       no suma cobros de varias cuentas, y por qué

  PENDIENTE: T<n> · …  sólo mientras se construye Encargos; no lo uses para algo nuevo.

Las piezas están en src/services/shared/cuentaDeEncargo.ts y van dentro de \`AND: [...]\`, nunca con \`...\`: son un OR y se pisan con el de
una búsqueda. Si a tu función se la pone otra, apunta esa otra en YA_LA_TRAEN.`

const ETIQUETAS: Record<Lee, string[]> = {
  cuentas: ['NO-VENTA', 'EN-CURSO', 'COMPLETED', 'POR-ID', 'NO-APLICA', 'PENDIENTE'],
  cobros: ['ABONO', 'DINERO-DEL-DÍA', 'NO-APLICA', 'PENDIENTE'],
}
/** Las únicas que valen para un archivo entero: una consulta nueva ahí sale con la misma razón sin que nadie la mire. */
const DE_ARCHIVO_ENTERO = ['NO-APLICA', 'DINERO-DEL-DÍA']
const PIEZAS: Record<Pieza, string[]> = {
  'NO-VENTA': ['YA_ES_VENTA', 'sqlYaEsVenta'],
  'EN-CURSO': ['NO_ESTA_EN_CURSO', 'sqlNoEstaEnCurso'],
}

const CONSULTAS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy'])
const DE_QUE: Record<string, Lee> = {
  order: 'cuentas',
  orders: 'cuentas',
  Order: 'cuentas',
  payment: 'cobros',
  payments: 'cobros',
  Payment: 'cobros',
}
const EN_SQL = /\b(?:FROM|JOIN)\s+"(Order|Payment)"/gi
/** Lo que no trae nada de esto no se analiza: es lo que hace rápida a la guardia. */
const VALE_LA_PENA = /\.(order|payment)\b|\b(orders|payments):|"(Order|Payment)"|ES_VENTA|EN_CURSO|EsVenta|EnCurso/

type Archivo = { ruta: string; codigo: string }
type Funcion = { lee: Partial<Record<Lee, number>>; nombra: Set<string> }
type Leido = { funciones: Map<string, Funcion>; importa: Set<string>; esparcidas: number[] }

/** Cada función del archivo (de primer nivel, de una clase, constante o herramienta del asistente): en qué renglón lee y qué nombra. */
function leer({ ruta, codigo }: Archivo): Leido {
  const sf = ts.createSourceFile(ruta, codigo, ts.ScriptTarget.Latest)
  const leido: Leido = { funciones: new Map(), importa: new Set(), esparcidas: [] }
  const renglon = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const funcion = (nombre: string) => {
    if (!leido.funciones.has(nombre)) leido.funciones.set(nombre, { lee: {}, nombra: new Set() })
    return leido.funciones.get(nombre)!
  }
  /** `...YA_ES_VENTA`, también detrás de una condición; dentro de otro objeto o de una lista ya no es esparcirla. */
  const laEsparce = (n: ts.Node): boolean => {
    if (ts.isObjectLiteralExpression(n) || ts.isArrayLiteralExpression(n)) return false
    return (ts.isIdentifier(n) && Object.values(PIEZAS).flat().includes(n.text)) || !!ts.forEachChild(n, laEsparce)
  }
  const nombreDe = (n: ts.Node, padre: ts.Node): string | undefined => {
    if (ts.isCallExpression(n) && /server\.tool$/.test(n.expression.getText(sf)) && ts.isStringLiteral(n.arguments[0]))
      return n.arguments[0].text
    if (ts.isClassDeclaration(padre) && ts.isConstructorDeclaration(n)) return 'constructor'
    if (ts.isClassDeclaration(padre) && ts.isClassElement(n)) return n.name?.getText(sf)
    return padre === sf && ts.isFunctionDeclaration(n) ? n.name?.text : undefined
  }
  const recorrer = (n: ts.Node, padre: ts.Node, duena: Funcion | undefined) => {
    const nombre = nombreDe(n, padre)
    if (nombre) duena = funcion(nombre)
    const lee = (que: string) => ((duena ?? funcion('(módulo)')).lee[DE_QUE[que]] ??= renglon(n))

    if (ts.isIdentifier(n)) duena?.nombra.add(n.text)
    else if (ts.isImportDeclaration(n)) leido.importa.add(path.basename((n.moduleSpecifier as ts.StringLiteral).text))
    else if (ts.isSpreadAssignment(n)) {
      if (laEsparce(n.expression)) leido.esparcidas.push(renglon(n))
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CONSULTAS.has(n.expression.name.text)) {
      const modelo = n.expression.expression
      if (ts.isPropertyAccessExpression(modelo) && /^(order|payment)$/.test(modelo.name.text)) lee(modelo.name.text)
    } else if (ts.isPropertyAssignment(n)) {
      const relacion = n.name.getText(sf)
      if (/^(orders|payments)$/.test(relacion) && /^(\{|true$|[A-Z][A-Z0-9_]+$)/.test(n.initializer.getText(sf))) lee(relacion)
    } else if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n)) {
      for (const [, tabla] of n.text.matchAll(EN_SQL)) lee(tabla)
    }

    if (padre === sf && ts.isVariableStatement(n))
      for (const d of n.declarationList.declarations) recorrer(d, n, funcion(d.name.getText(sf)))
    else ts.forEachChild(n, hijo => recorrer(hijo, n, duena))
  }
  ts.forEachChild(sf, n => recorrer(n, sf, undefined))
  return leido
}

type Listas = { cuentas?: Lista; cobros?: Lista; aMano?: Record<string, string>; yaLaTraen?: Record<Pieza, string[]> }

/** Lo que está mal, un renglón por cosa y siempre en el mismo orden. Vacío: todo está clasificado. */
function problemas(archivos: Archivo[], { cuentas = {}, cobros = {}, aMano = {}, yaLaTraen = { 'NO-VENTA': [], 'EN-CURSO': [] } }: Listas) {
  const mal: string[] = []
  const aFuerza = new Set([...Object.keys(aMano), ...Object.values(yaLaTraen).flat()].map(donde => donde.split('#')[0]))
  const leidos = new Map(archivos.filter(a => VALE_LA_PENA.test(a.codigo) || aFuerza.has(a.ruta)).map(a => [a.ruta, leer(a)]))

  /** ¿La función nombra la pieza, o a una de las primeras `hasta` que ya la traen? */
  const trae = (pieza: Pieza, ruta: string, nombre: string, hasta = Infinity) => {
    const { funciones, importa } = leidos.get(ruta)!
    const nombra = funciones.get(nombre)!.nombra
    return (
      PIEZAS[pieza].some(p => nombra.has(p)) ||
      yaLaTraen[pieza].slice(0, hasta).some(donde => {
        const [archivo, otra] = donde.split('#')
        return nombra.has(otra) && (archivo === ruta || importa.has(path.basename(archivo, '.ts')))
      })
    )
  }
  const revisar = (decision: string, valen: string[], ruta: string, nombre: string) => {
    const etiqueta = decision.split(':')[0]
    const forma = etiqueta === 'PENDIENTE' ? /: T(6|7|8|10|11)((, | y )T(6|7|8|10|11))* · \S/ : /: \S.{14}/
    if (!valen.includes(etiqueta) || !forma.test(decision))
      mal.push(`${ruta} › ${nombre}: «${decision}» no es una etiqueta de aquí con su razón`)
    else if (etiqueta in PIEZAS && !trae(etiqueta as Pieza, ruta, nombre))
      mal.push(`${ruta} › ${nombre}: dice ${etiqueta} y no nombra ${PIEZAS[etiqueta as Pieza].join(' ni ')}`)
  }

  for (const [que, lista] of [
    ['cuentas', cuentas],
    ['cobros', cobros],
  ] as const) {
    const leen = (ruta: string) => [...(leidos.get(ruta)?.funciones ?? [])].filter(([, f]) => f.lee[que])
    for (const ruta of leidos.keys()) {
      const entrada = lista[ruta] ?? {}
      const decisiones = new Map(
        typeof entrada === 'string' ? [] : Object.entries(entrada).flatMap(([k, d]) => k.split(' ').map(nombre => [nombre, d] as const)),
      )
      for (const [nombre, f] of leen(ruta)) {
        const decision = typeof entrada === 'string' ? entrada : decisiones.get(nombre)
        const suyos = que === 'cuentas' ? 'las' : 'los'
        if (!decision) mal.push(`${ruta}:${f.lee[que]} › ${nombre}: lee ${que} y nadie ha dicho qué hace con ${suyos} de un encargo`)
        else revisar(decision, typeof entrada === 'string' ? DE_ARCHIVO_ENTERO : ETIQUETAS[que], ruta, nombre)
        decisiones.delete(nombre)
      }
      for (const nombre of decisiones.keys()) mal.push(`${ruta} › ${nombre}: ya no lee ${que}; quítala de la lista`)
    }
    for (const ruta of Object.keys(lista)) if (leen(ruta).length === 0) mal.push(`${ruta}: ya no lee ${que}; quítalo de la lista`)
  }

  const existe = (donde: string) => {
    const [ruta, nombre] = donde.split('#')
    const hay = !!leidos.get(ruta)?.funciones.has(nombre)
    if (!hay) mal.push(`${donde}: ya no existe con ese nombre`)
    return hay && ([ruta, nombre] as const)
  }
  for (const [donde, decision] of Object.entries(aMano)) {
    const esta = existe(donde)
    if (esta) revisar(decision, [...ETIQUETAS.cuentas, ...ETIQUETAS.cobros], ...esta)
  }
  for (const pieza of Object.keys(PIEZAS) as Pieza[])
    yaLaTraen[pieza].forEach((donde, i) => {
      const esta = existe(donde)
      // Sólo las de antes en la lista: así dos que se nombran entre ellas no se avalan.
      if (esta && !trae(pieza, ...esta, i)) mal.push(`${donde}: está en YA_LA_TRAEN y no nombra ${PIEZAS[pieza].join(' ni ')}`)
    })

  for (const [ruta, { esparcidas }] of leidos)
    for (const r of esparcidas) mal.push(`${ruta}:${r}: la pieza va dentro de AND, nunca con \`...\``)
  for (const { ruta, codigo } of archivos)
    if (/avoqado\.encargo\b/.test(codigo) && !/(^|\/)workOrders\//.test(ruta))
      mal.push(`${ruta}: \`avoqado.encargo\` abre la cuenta de un encargo, y eso sólo lo hace workOrders/`)
  return mal.sort()
}

describe('Encargos: cada lector de cuentas y de cobros dice qué hace con los de un encargo', () => {
  it('todo `src/` está clasificado', () => {
    const src = path.join(ROOT, 'src')
    const archivos = listTs(src).map(f => ({ ruta: path.relative(src, f).split(path.sep).join('/'), codigo: fs.readFileSync(f, 'utf8') }))
    const mal = problemas(archivos, { cuentas: CUENTAS, cobros: COBROS, aMano: A_MANO, yaLaTraen: YA_LA_TRAEN })
    if (mal.length > 0) throw new Error(`${mal.length} por arreglar:\n${mal.join('\n')}\n${COMO_SE_ARREGLA}`)
  }, 60_000)
})

describe('la guardia, contra textos inventados', () => {
  const de = (codigo: string, listas: Listas = {}, ruta = 'services/reporte.ts') => problemas([{ ruta, codigo }], listas)
  const suma = (filtro: string) => `export async function ventas() { return prisma.order.aggregate({ where: { ${filtro} } }) }`
  const lista = (ventas: string) => ({ cuentas: { 'services/reporte.ts': { ventas } } })
  const NO_VENTA = 'NO-VENTA: suma las ventas del mes'

  it('sin clasificar: roja, con archivo, renglón y función', () => {
    expect(de(suma('venueId'))).toEqual(['services/reporte.ts:1 › ventas: lee cuentas y nadie ha dicho qué hace con las de un encargo'])
  })

  it('esparcida: roja, aunque esté clasificada', () => {
    const mal = ['services/reporte.ts:1: la pieza va dentro de AND, nunca con `...`']
    expect(de(suma('venueId, ...YA_ES_VENTA'), lista(NO_VENTA))).toEqual(mal)
    expect(de(suma('venueId, ...(todo ? {} : YA_ES_VENTA)'), lista(NO_VENTA))).toEqual(mal)
    expect(de(suma('venueId, AND: [...(todo ? [] : [YA_ES_VENTA])]'), lista(NO_VENTA))).toEqual([])
  })

  it('NO-VENTA o EN-CURSO sin nombrar su pieza: roja, también si nombra la otra', () => {
    expect(de(suma('venueId'), lista(NO_VENTA))).toEqual([
      'services/reporte.ts › ventas: dice NO-VENTA y no nombra YA_ES_VENTA ni sqlYaEsVenta',
    ])
    expect(de(suma('AND: [NO_ESTA_EN_CURSO]'), lista(NO_VENTA))).toHaveLength(1)
    expect(de(suma('AND: [YA_ES_VENTA]'), lista('EN-CURSO: cuentas por cobrar'))).toHaveLength(1)
    expect(de(suma('AND: [YA_ES_VENTA]'), lista(NO_VENTA))).toEqual([])
    // En otra función del mismo archivo no cuenta.
    expect(de(`${suma('venueId')}\nconst otra = { AND: [YA_ES_VENTA] }`, lista(NO_VENTA))).toHaveLength(1)
  })

  it('la pieza puede venir de otra función, si está apuntada, la trae de verdad y es ésa la que se usa', () => {
    const alcance = (cuerpo: string) => ({ ruta: 'services/alcance.ts', codigo: `export const alcance = () => (${cuerpo})` })
    const lector = (de: string) => ({ ruta: 'services/reporte.ts', codigo: `import { alcance } from '${de}'\n${suma('AND: [alcance()]')}` })
    const listas = { ...lista(NO_VENTA), yaLaTraen: { 'NO-VENTA': ['services/alcance.ts#alcance'], 'EN-CURSO': [] } }
    const bien = [alcance('{ AND: [YA_ES_VENTA] }'), lector('./alcance')]
    expect(problemas(bien, listas)).toEqual([])
    expect(problemas(bien, lista(NO_VENTA))).toHaveLength(1)
    expect(problemas([bien[0], lector('./otroAlcance')], listas)).toHaveLength(1)
    expect(problemas([alcance('{}'), bien[1]], listas)).toEqual([
      'services/alcance.ts#alcance: está en YA_LA_TRAEN y no nombra YA_ES_VENTA ni sqlYaEsVenta',
    ])
  })

  it('ve cada forma de leer, en cualquier clase de función', () => {
    const codigo = `
      const LATERAL = Prisma.sql\`LEFT JOIN "Order" o ON true\`
      class Reportes { static async metodo() { return tx.payment.count({}) } }
      server.tool('herramienta', {}, async () => prisma.venue.findMany({ include: { orders: { take: 1 }, payments: { take: 1 } } }))
      router.get('/', () => db.order
        .findFirst({}))
      const cuantas = { _count: { select: { orders: true } }, include: { payments: COBROS_VIVOS } }
      const inocentes = { orders: [], payments: cobros, sql: 'FROM "OrderItem"', uno: prisma.order.findUnique({}) }`
    expect(de(codigo)).toEqual(
      [
        '3 › metodo: lee cobros',
        '4 › herramienta: lee cobros',
        '2 › LATERAL: lee cuentas',
        '4 › herramienta: lee cuentas',
        '5 › (módulo): lee cuentas',
        '7 › cuantas: lee cobros',
        '7 › cuantas: lee cuentas',
      ]
        .map(x => `services/reporte.ts:${x} y nadie ha dicho qué hace con ${x.endsWith('cobros') ? 'los' : 'las'} de un encargo`)
        .sort(),
    )
  })

  it('la razón no puede faltar, ni la etiqueta ser de la otra lista o de una tarea que no existe', () => {
    for (const mala of [
      'NO-APLICA',
      'NO-APLICA: no aplica',
      'ABONO: aparta los abonos de las ventas',
      'PENDIENTE: después',
      'PENDIENTE: T9 · L01',
    ])
      expect(de(suma('venueId'), lista(mala))).toHaveLength(1)
    expect(de(suma('venueId'), lista('PENDIENTE: T7 y T11 · L06'))).toEqual([])
  })

  it('un archivo entero sólo si la razón es de todo el archivo', () => {
    expect(de(suma('venueId'), { cuentas: { 'services/reporte.ts': 'NO-APLICA: sólo cuentas de una mesa' } })).toEqual([])
    expect(de(suma('id'), { cuentas: { 'services/reporte.ts': 'POR-ID: la cuenta llega por su id' } })).toHaveLength(1)
  })

  it('lo que ya no lee, o ya no existe, se quita de su lista', () => {
    const [razon, sinLeer] = ['POR-ID: la cuenta llega por su id', 'export const nada = 1']
    expect(de(suma('id'), { cuentas: { 'services/reporte.ts': { 'ventas otra': razon } } })).toHaveLength(1)
    expect(de(sinLeer, { cuentas: { 'services/reporte.ts': { ventas: razon } } })).toHaveLength(1)
    expect(de(sinLeer, { aMano: { 'services/reporte.ts#nada': razon } })).toEqual([])
    expect(de(sinLeer, { aMano: { 'services/reporte.ts#otra': razon } })).toHaveLength(1)
  })

  it('`avoqado.encargo` sólo lo nombra workOrders/', () => {
    const codigo = "tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`"
    expect(de(codigo)).toHaveLength(1)
    expect(de(codigo, {}, 'services/workOrders/cuenta.service.ts')).toEqual([])
  })

  it('contesta lo mismo sin importar el orden de los archivos', () => {
    const archivos = ['a', 'b', 'c'].map(n => ({ ruta: `services/${n}.ts`, codigo: suma('...YA_ES_VENTA') }))
    expect(problemas(archivos, {})).toHaveLength(6)
    expect(problemas([...archivos].reverse(), {})).toEqual(problemas(archivos, {}))
  })
})
