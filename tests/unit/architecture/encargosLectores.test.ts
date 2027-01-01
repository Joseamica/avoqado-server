/**
 * Encargos, bloque 1a-2: quién lee cuentas, y qué hace con las de un encargo.
 *
 * Un encargo se cobra en abonos: su cuenta (`Order.workOrderId`) existe semanas antes de ser venta. Quien lee cuentas sin saberlo enseña
 * como venta un anticipo, o como cuenta abierta un trabajo que va a tiempo. Esta prueba encuentra cada función de `src/` que las lee y
 * exige que diga, con su razón, qué hace con ellas. Si se puso roja, el error dice cómo.
 *
 * No molesta por lo que no se puede confundir: la cuenta que se pide por su id se reconoce sola, y los cobros no se clasifican (cada
 * abono es dinero del día en que entró: un reporte que se equivoque mueve la fecha, no el total).
 *
 * Lo que NO ve: lo que llega a la cuenta por un renglón o por un cobro (`orderItem.groupBy({ where: { order } })`) y las cuentas que se
 * piden por unos ids que otra consulta juntó, que van a mano en `A_MANO`; la segunda consulta de una función ya clasificada; y las nuevas
 * de un archivo o una carpeta con una sola razón. Tampoco `prisma['order']`, el delegado guardado en una variable, el SQL con coma
 * (`FROM "Venue", "Order"`), con esquema (`public."Order"`) o cortado con `+`, ni que el `id: variable` de una consulta pueda llegar vacío.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import { listTs, ROOT } from '../../__helpers__/tsGuard'

/**
 * De cada archivo, qué hace cada función (una llave puede llevar varias, separadas por un espacio), o el archivo entero. Una carpeta
 * (termina en `/`) sólo si ahí por construcción no entra un encargo. Gana lo más específico.
 */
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
const POR_SU_TURNO = 'COMPLETED: por el turno de la cuenta, que la de un encargo sólo recibe al quedar pagada (ventaDeEncargoEnSuTurnoTx)'

const PARA_EL_MODELO =
  'NO-APLICA: ejemplos de SQL del asistente; los que suman ventas dejan fuera la que no está pagada (text-to-sql-encargos.test.ts)'

const CUENTAS: Lista = {
  // Carpetas: leídas todas sus consultas el 30-dic.
  'services/delivery-channels/': EN_LINEA,
  'services/online-ordering/': EN_LINEA,
  'services/reservation/': 'NO-APLICA: sólo cuentas nacidas de una reserva o de la mesa que ocupa; la de un encargo no lleva ninguna',

  'config/chatbot/schema-context-generator.ts': {
    generateExamplesSection: 'COMPLETED: su consulta de ejemplo de ventas filtra status COMPLETED',
  },
  'config/chatbot/tables/order.table.ts': { 'ORDER_TABLE ORDER_ITEM_TABLE': PARA_EL_MODELO },
  'config/chatbot/tables/staff.table.ts': { STAFF_TABLE: PARA_EL_MODELO },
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
  'jobs/money-integrity-watchdog.job.ts': {
    buildWatchdogSql:
      'NO-APLICA: cuadra cada cuenta con sus cobros, sea venta o no; «pagada pero abierta» es la de criterioPagadaPeroAbiertaSql',
  },
  'jobs/nightly-sales-summary.job.ts': {
    getCategoryBreakdown: 'NO-VENTA: la mezcla de categorías del correo diario',
    getOrderSourcesBreakdown: 'NO-VENTA: de dónde vino cada venta en el correo diario, y lo que se le devolvió',
    warnOnClampedOrders: 'NO-VENTA: avisa de las cuentas dañadas que suma el correo diario',
  },
  'jobs/nightly-upsell-rules.job.ts': { findBasketPairs: SOLO_PAGADAS },
  'jobs/ventas-cobrar-abandonadas.job.ts': 'NO-APLICA: sólo ventas de «Cobrar» de la terminal o la caja, con su llave y sin cobros',
  'mcp/tools/cfdi.ts': {
    order_invoice_status: 'POR-ID: una cuenta, por su id o su folio; la de un encargo dice por qué no se factura (porQueNoSeFactura)',
  },
  'mcp/tools/customers.ts': { customer_history: 'NO-VENTA: las compras del cliente' },
  'mcp/tools/lateStamp.ts': { registerLateStampTools: 'NO-VENTA: a qué venta se le pone el sello que faltó' },
  'mcp/tools/orders.ts': {
    find_order: 'POR-ID: busca una cuenta por su id, su folio o el número de serie que lleva',
    open_orders: 'EN-CURSO: las cuentas abiertas del asistente, con openOrdersWhere',
    recent_orders: 'NO-VENTA: las últimas ventas, como la lista de Ventas',
    search_orders: 'NO-VENTA: busca y suma ventas',
  },
  'mcp/tools/overview.ts': { today_overview: 'EN-CURSO: cuántas cuentas abiertas y cuánto deben, con openOrdersWhere' },
  'mcp/tools/productVariants.ts': { familySales: CON_PRODUCTO },
  'mcp/tools/products.ts': { product_sales: CON_PRODUCTO },
  'mcp/tools/sales.ts': { daily_sales: DE_UNA_RESERVA },
  'mcp/tools/tables.ts': 'NO-APLICA: sólo la cuenta de una mesa, una ficha o una cita; la de un encargo no lleva',
  'mcp/tools/voidedItems.ts': { voided_items: 'NO-VENTA: lo anulado en la lista de Ventas, con buildOrdersWhereClause' },
  'middlewares/checkTableOwnership.middleware.ts': DE_UNA_MESA,
  'routes/tpv.routes.ts': { '(módulo)': 'NO-APLICA: sólo ventas con folio SN (líneas y equipos serializados) ya pagadas' },
  'services/command-center/commandCenter.service.ts': { 'getSummary getActivity getTopSellers getStockVsSales': SOLO_COMPLETED },
  'services/credits/llaveDelMovimiento.ts': {
    deSusPedidosDeHoy:
      'NO-APLICA: sólo sirve para hallar los movimientos de un paquete de clases; la cuenta de un encargo no gasta ninguno',
  },
  'services/crm/clientFacts.ts': {
    paidOrder: 'NO-APLICA: sólo ventas de la terminal o la caja (source TPV o AVOQADO_*); la de un encargo es DASHBOARD_MANUAL',
    reservationChargedFrom: DE_UNA_RESERVA,
  },
  'services/customers/eliminarCliente.ts': { revisarEliminacion: FIADA_O_VIEJA },
  'services/dashboard/assistant.dashboard.service.ts': {
    getAlertsData: 'EN-CURSO: las órdenes por atender del asistente',
    getStaffData:
      'NO-APLICA: el ranking pide cuentas sin encargo; la de uno es venta de quien cobró el saldo (cobroQueLaLiquido), ya pagada',
    getGeneralSummary: 'COMPLETED: sus ventas filtran paymentStatus PAID, y las cuentas abiertas que cuenta llevan mesa',
  },
  'services/dashboard/commission/commission-calculation.service.ts': {
    fijoPorReponer: 'POR-ID: las cuentas de un encargo, desde su id, para hallar las devoluciones que se deben en un Adicional',
  },
  'services/dashboard/commission/commission-milestone.service.ts': { calculateMilestoneProgress: 'NO-VENTA: la meta por número de ventas' },
  'services/dashboard/commission/idsDelNegocio.ts': { asegurarIdsDelNegocio: POR_SU_ID },
  'services/dashboard/commission/sales-goal.service.ts': { piezasDesde: SOLO_COMPLETED },
  'services/dashboard/customer.dashboard.service.ts': {
    getCustomerById: 'NO-VENTA: las últimas compras en la ficha del cliente',
    settleCustomerBalance: 'NO-APLICA: «Liquidar todo» las aparta, sólo dice cuánto suman, y bajo el candado pide cuentas sin encargo',
  },
  'services/dashboard/descuentosAplicados.service.ts': { listarDescuentosAplicados: 'NO-VENTA: los descuentos dados en ventas' },
  'services/dashboard/devueltoDeLoCobradoDeMas.ts': {
    sqlDevueltoDeLoCobradoDeMas:
      'POR-ID: la cuenta de UNA devolución. La de un abono antes de su venta la apartan sus seis lecturas, con sqlAdelantado',
  },
  'services/dashboard/discount.dashboard.service.ts': {
    getDiscountById: 'NO-VENTA: en cuántas ventas se usó',
    getDiscountStats: 'NO-VENTA: cuánto se descontó en ventas',
  },
  'services/dashboard/discountEngine.service.ts': CON_DESCUENTO,
  'services/dashboard/floorPlan/floorPlan.read.ts': DE_UNA_MESA,
  'services/dashboard/floorPlan/floorPlan.service.ts': DE_UNA_MESA,
  'services/dashboard/generalStats.dashboard.service.ts': {
    'aggregateProductQuantities generateTablePerformance generateProductProfitability generatePeakHoursData getRevenueTrendsData getAOVTrendsData getOrderFrequencyData getSalesByWeekdayData getCategoryMixData getCategoryMixConDato getChannelMixData getSalesHeatmapData getDiscountAnalysisData getStaffRankingData':
      'NO-VENTA: las gráficas de ventas, con orderScope',
    generateWeeklyTrendsData: 'NO-VENTA: compara las ventas de dos semanas',
    getBasicMetricsData: 'NO-VENTA: lo vendido en Inicio y cuántas ventas; las de encargos las suma encargosPorCubeta',
    getKitchenPerformanceData: CON_PRODUCTO,
  },
  'services/dashboard/historialDeCocina.service.ts': CON_COMANDA,
  'services/dashboard/indicadoresDelTablero.service.ts': {
    getIndicadoresDelTablero: 'NO-VENTA: las órdenes, piezas y comensales de Inicio, con sqlCuentaQueEsVenta',
  },
  'services/dashboard/juntarFichas.service.ts': {
    revisarEnTx: 'EN-CURSO: la cuenta abierta que no deja juntar dos fichas; la de un encargo pasa con él',
  },
  'services/dashboard/openOrders.service.ts': {
    listOpenOrdersBrief: 'EN-CURSO: las cuentas abiertas que ve el soporte, con openOrdersWhere',
  },
  'services/dashboard/order.dashboard.service.ts': {
    'getOrders countOrdersForExport fetchOrdersForExport countOrdersForExportHasta fetchOrdersExportPage':
      'NO-VENTA: la lista de Ventas y sus descargas, con buildOrdersWhereClause',
  },
  'services/dashboard/orderSummary.dashboard.service.ts': {
    'groupOrders getOrderFilterOptions': 'NO-VENTA: el resumen y los filtros de la lista de Ventas, con ordersSqlScope',
  },
  'services/dashboard/promotion-sales.dashboard.service.ts': {
    'getPromotionSales calculatePromotionPeriodMetrics': 'NO-VENTA: las ventas por promoción',
  },
  'services/dashboard/report.service.ts': { 'getPMIXReport getCostVarianceReport': SOLO_COMPLETED },
  'services/dashboard/reports.dashboard.service.ts': { getPayLaterAgingReport: FIADA_O_VIEJA },
  'services/dashboard/reservation.dashboard.service.ts': DE_UNA_RESERVA,
  'services/dashboard/sale-verification.org.dashboard.service.ts': {
    categoriaPorVentaSql: 'NO-APLICA: parte de verificaciones de venta de SIM; la cuenta sólo da sus renglones',
    getOrgSalesSummary: 'NO-APLICA: suma todos los cobros de la organización, no sólo los de SIM; la cuenta sólo da su sucursal',
  },
  'services/dashboard/sales-by-item.dashboard.service.ts': {
    'getSalesByItem getPromotionAttribution getUnitsInsidePackages calculateTimePeriodItemMetrics':
      'NO-VENTA: las ventas por artículo, con ordenesDelReporte',
  },
  'services/dashboard/sales-summary.dashboard.service.ts': {
    getSalesSummary: 'NO-VENTA: la cabecera del Resumen de ventas; lo adelantado de un encargo va aparte y se resta el día de su venta',
    calculateTimePeriodMetrics: 'NO-VENTA: la cabecera del Resumen de ventas, por barra',
    computeGiftCardFigures: CON_TARJETAS,
  },
  'services/dashboard/salesSummaryCanales.ts': {
    computeSalesByChannel: 'NO-VENTA: las ventas de la cabecera por canal y por tipo, con sqlLateralDeLaCuenta',
  },
  'services/dashboard/salesSummaryCobradoPorAdelantado.ts': {
    encargosPorCubeta: 'NO-VENTA: sólo encargos: los que ya son venta con sqlCuentaQueEsVenta, y aparte lo que recibieron antes',
    abonosPorFormaDePago:
      'NO-VENTA: sólo encargos: los abonos del que ya es venta con sqlCuentaQueEsVenta, y aparte los del que todavía no',
  },
  'services/dashboard/salesSummaryPoblacion.ts': {
    sqlComisionDeTerceros: 'NO-VENTA: la comisión de lo que ya es venta, con sqlCuentaQueEsVenta',
    sqlCobroDeCuentaSinCobrar: 'NO-VENTA: qué cobros no son de una venta; los adelantados de un encargo, nunca',
  },
  'services/dashboard/shared-query.service.ts': {
    getSalesForPeriod: 'NO-VENTA: cuántas ventas hubo y cuánto; las de encargos las suma encargosDelPeriodo',
    getSalesTimeSeries: 'NO-VENTA: la gráfica de ventas del asistente; las de encargos las suma encargosPorCubeta',
    getProductSalesByName: 'NO-VENTA: cuánto se vendió de un producto',
    compareProductSales: 'NO-VENTA: compara las ventas de dos productos',
    getStaffPerformance: 'NO-VENTA: las ventas de cada persona',
    getPendingOrders: 'EN-CURSO: las órdenes pendientes del asistente',
    getActiveShifts: POR_SU_TURNO,
    'getTopProducts getRecipeUsage getProfitAnalysis': CON_PRODUCTO,
  },
  'services/dashboard/shift.dashboard.service.ts': {
    leerElTurnoDelDetalle: 'POR-ID: las cuentas de los cobros del turno; cuáles son su venta lo dice getShiftById',
  },
  'services/dashboard/staffPay/fuentesVenta.ts': {
    propinasBase: 'POR-ID: parte de un cobro o una comisión y lee el folio o el mesero de su cuenta',
  },
  'services/dashboard/superadmin.service.ts': { getRevenueByPeriod: 'NO-APLICA: suma cobros; la cuenta sólo dice de qué sucursal son' },
  'services/dashboard/team.dashboard.service.ts': { 'getTeamMembers getTeamMember': SOLO_COMPLETED },
  'services/dashboard/text-to-sql-assistant.service.ts': {
    'MODEL_ANNOTATIONS RULES_AND_PATTERNS': PARA_EL_MODELO,
    validateTopDayResult: SOLO_COMPLETED,
    crossValidateTipPercentage: 'NO-VENTA: propinas entre ventas del mes, para revisar lo que contestó el modelo',
  },
  'services/dashboard/tpv.dashboard.service.ts': { deleteTpv: 'NO-APLICA: sólo pregunta si la terminal tiene historial, para no borrarla' },
  'services/dashboard/venue.dashboard.service.ts': { deleteVenue: 'NO-APLICA: junta las cuentas del negocio para borrarlas con él' },
  'services/exchanges/exchangeAccountingAt.ts': { exchangeAccountingAt: 'POR-ID: las cuentas de una cadena de cambios, desde sus ids' },
  'services/exchanges/exchangeDetail.ts': { loadExchangeLinksForOrders: POR_SU_ID },
  'services/exchanges/exchangeSale.ts': { loadSalesForExchange: POR_SU_ID },
  'services/exchanges/exchangeTx.ts': { prepareExchangeInTx: POR_SU_ID },
  'services/fiscal/abonosDevueltos.ts': {
    cobrosVueltosADeber:
      'NO-APLICA: busca abonos que se volvieron a deber; de la cuenta de un encargo sólo mira en qué periodo quedó pagada',
  },
  'services/fiscal/admisionIva.ts': { bloquearOrdenesParaFacturar: POR_SU_ID },
  'services/fiscal/archivoDelContador.service.ts': {
    paginaDelContador: 'COMPLETED: las PAID del mes; la de un encargo, en el de su venta (cobradaEnElPeriodo con conEncargos)',
  },
  'services/fiscal/autoPosting.service.ts': {
    generatePoliciesForVenue:
      'NO-APLICA: parte de pólizas ya hechas de pedidos de plataforma que se cancelaron; la de un encargo nunca se cancela',
  },
  'services/fiscal/cfdi.service.ts': { defaultDeps: POR_SU_ID },
  'services/fiscal/cfdiGlobal.service.ts': {
    'ventasQueEntranHoy motivosDeUnaPagina totalesDelListado listarExcluidasDeLaGlobal contarExcluidasPorConfiguracion capturarGlobal loadGlobalCandidates defaultDeps':
      'COMPLETED: las PAID del periodo o de una lista de ids; la de un encargo, en el de su venta (ventanaFiscal con conEncargos)',
  },
  'services/fiscal/encendidoIva.service.ts': { posYAparatosDe: 'NO-APLICA: sólo cuentas que llegaron de SoftRestaurant (originSystem)' },
  'services/fiscal/librosDeOrdenes.ts': {
    'sqlDeOrdenesDelPeriodo sqlDelConteo': 'NO-APLICA: parte de los cobros y devoluciones del periodo: el IVA de cada abono va en su día',
  },
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': CON_TARJETAS,
  'services/kds/kdsArchive.service.ts': CON_COMANDA,
  'services/kds/kitchenPreparation.service.ts': CON_COMANDA,
  'services/kds/kitchenTicketAuthoring.service.ts': { filasFueraDeSuCuenta: CON_COMANDA },
  'services/mobile/areaTicket.mobile.service.ts': CON_VALES,
  'services/mobile/areaTicketV7.mobile.service.ts': CON_VALES,
  'services/mobile/categoriasDelCorte.service.ts': {
    getCategoriasDelCorte: 'POR-ID: las cuentas de los cobros de la caja; lo cobrado de encargos va entero a su renglón',
  },
  'services/mobile/comandaCancelada.mobile.service.ts': CON_COMANDA,
  'services/mobile/end-of-day.mobile.service.ts': { getEndOfDaySummary: 'EN-CURSO: las cuentas por cerrar antes de cerrar el día' },
  'services/mobile/kdsOutOfStock.mobile.service.ts': EN_LINEA,
  'services/mobile/order.mobile.service.ts': { listOrders: 'EN-CURSO: «Cuentas abiertas» e «Historial de ventas» del POS' },
  'services/mobile/separarCuenta/juntarLoQueNoVio.ts': { juntarLoQueNoVioElCobro: POR_SU_ID },
  'services/mobile/stockCountBase.ts': {
    PAGO_DE_LA_VENTA: 'NO-APLICA: parte de movimientos de inventario por venta; un encargo no mueve existencias',
  },
  'services/mobile/sync-recovery.mobile.service.ts': {
    lookupSyncRecovery: 'POR-ID: busca ventas por la llave (externalId) que les puso el aparato',
  },
  'services/mobile/sync.mobile.service.ts': {
    'applyOpenTable applyClearTable nadaSuyoQueLiberar cuentaAparteDelAparatoSaldada': DE_UNA_MESA,
    cuentaAparteDeLaRonda: 'POR-ID: la cuenta que ya guarda los renglones de la ronda, por sus llaves',
  },
  'services/mobile/tablesVersion.service.ts': DE_UNA_MESA,
  'services/mobile/unirCuentas.mobile.service.ts': { cuentasUnidasEn: 'POR-ID: las que se juntaron en una cuenta, desde su id' },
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
  'services/moneyCases/ventaCobradaDosVeces.ts': {
    buscar: 'NO-APLICA: parte de los dos cobros de una venta de la caja; la cuenta sólo da su folio',
  },
  'services/negocios/avisosDelPanel.ts': { 'SIN_VENTAS ventasEn': 'EN-CURSO: abonar, abrir o mover la cuenta de un encargo no es vender' },
  'services/negocios/porRevisar/ventas.ts': {
    sqlVeces:
      'NO-APLICA: canceladas, anulados, cortesías y descuentos; la de un encargo no se cancela ni lleva cocina, cortesía o descuento',
    cancelaciones: 'NO-APLICA: las cuentas sólo dicen qué días trabajó cada persona, y abrir un encargo también es trabajar',
    reembolsos: 'POR-ID: la cuenta de cada reembolso; el de un abono antes de su venta lo aparta sqlAdelantado',
  },
  'services/negocios/productosDelPanel.ts': { sqlVendidoEnLaZona: 'NO-VENTA: lo más vendido del panel de negocios' },
  'services/negocios/ventasPorSucursal.ts': {
    ventasPorSucursal: 'NO-VENTA: las ventas del panel de negocios, copia de la cabecera del Resumen',
  },
  'services/onboarding/demoCleanup.service.ts': 'NO-APLICA: junta las cuentas de una demostración para borrarlas todas',
  'services/online-ordering/order.service.ts': { pickOrderNumber: 'NO-APLICA: sólo pregunta si un folio está en uso, para no repetirlo' },
  'services/organization-dashboard/organizationDashboard.service.ts': {
    'getVisionGlobalSummary getStorePerformance getManagerDashboard getActivityFeed getRevenueVsTarget getVolumeVsTarget getOrgManagers getTopPromoter getStaffSalesTrend getStaffSalesMix getClosingReportData':
      SOLO_COMPLETED,
  },
  'services/organization-dashboard/supervisorSalesExport.service.ts': { getSupervisorSalesExportPage: SOLO_COMPLETED },
  'services/organization/organization.service.ts': {
    'getOrganizationOverview getEnhancedOrganizationOverview getVenueBenchmarks getOrganizationVenues':
      'NO-VENTA: el número de ventas; el importe se queda en el día del cobro',
    getRevenueTrends: 'NO-VENTA: el número de ventas; el importe se queda en el día del cobro',
  },
  'services/payments/devolucionesPorFuera.ts': DE_UNA_RESERVA,
  'services/playtelecom/linkingNumber.duplicates.ts': 'NO-APLICA: parte de verificaciones de venta de SIM; la cuenta sólo da su folio',
  'services/pos-sync/posSyncOrderItem.service.ts': { applyPosOrderItemEvent: 'POR-ID: la cuenta de SoftRestaurant que trae el aviso' },
  'services/promoters/promoters.service.ts': { 'getPromotersList getPromoterDetail': SOLO_COMPLETED },
  'services/public/customerPortal.public.service.ts': {
    susCuentas: 'NO-APLICA: las cuentas de UNA clienta, y las dos consultas que la usan las cruzan con su pedido en línea',
    cteDeDescuentos: CON_DESCUENTO,
  },
  'services/referrals/referralCapture.service.ts': {
    validarCodigoEnTx: 'NO-APLICA: pregunta si la persona ya es cliente, no si hubo venta; quien dejó un abono ya lo es',
  },
  'services/shared/aplicacionDelDescuento.ts': CON_DESCUENTO,
  'services/shared/cashDrawerPosting.ts': { adoptarLoGuardadoParaLaGaveta: 'POR-ID: parte de un cobro y lee el folio de su cuenta' },
  'services/shared/cuentaCancelada.ts': { rechazarSiCuentaAnuladaEnTx: POR_SU_ID, citaQueYaTieneOtraCuenta: DE_UNA_RESERVA },
  'services/shared/cuponDeLaVenta.ts': { barrerCuponesSinCanje: CON_DESCUENTO },
  'services/shared/customerSearch.ts': { 'sqlDeFiltrosDeClientes sqlDeSaldosPendientesDeClientes': FIADA_O_VIEJA },
  'services/shared/efectivoSinCorte.ts': { listarEfectivoSinCorte: 'NO-APLICA: parte de cobros en efectivo; la cuenta sólo da su folio' },
  'services/shared/loyaltyOnLateCustomer.ts': { fotoDelBeneficiario: POR_SU_ID },
  'services/shared/lugarEsperado.ts': { exigirLugarEsperado: POR_SU_ID },
  'services/shared/pagadaPeroAbierta.ts': {
    findPaidButOpenOrders:
      'NO-APLICA: las que sus cobros ya cubren y siguen abiertas; la de un encargo que quedó en $0 no (criterioPagadaPeroAbiertaSql)',
    findPedidosDePlataformaPorCerrar: EN_LINEA,
  },
  'services/shared/paymentShiftClaim.ts': { lockExistingOrderForPayment: POR_SU_ID },
  'services/shared/tableOrderLock.ts': {
    snapshot: 'NO-APLICA: las cuentas de unas mesas, más las que llegan por su id; la de un encargo no lleva mesa',
    lockOrdersForUpdate: POR_SU_ID,
    lockOrdersOfReservation: DE_UNA_RESERVA,
  },
  'services/shared/usoDelDescuento.ts': CON_DESCUENTO,
  'services/tpv/avisoDeCobroTardio.ts': {
    avisarAprobadoTardioDeLaSolicitud: 'POR-ID: parte de los cobros de una solicitud y lee el folio de su cuenta',
  },
  'services/tpv/cuentasPorCobrar.service.ts': {
    filtroDeBusqueda: 'EN-CURSO: antes de su tope de 500, para que no escondan a las que sí deben; salvo la que se mandó a la terminal',
    cuentasPorCobrar:
      'NO-APLICA: pide una reserva, un cliente con NO_ES_COBRO_DEL_MOMENTO, o que Encargos la mande a la terminal: la demás en curso no sale',
  },
  'services/tpv/fichas.service.ts': DE_UNA_MESA,
  'services/tpv/historical-reports.service.ts': { queryPeriods: SOLO_COMPLETED },
  'services/tpv/order.tpv.service.ts': {
    getOrders: 'EN-CURSO: las cuentas abiertas de la terminal',
    'consultaDeLapidasDelNegocio consultaDeLlavesEnOtraCuenta consultaDeInstanciasEnOtraCuenta':
      'POR-ID: busca renglones o combos por la llave que les puso la terminal',
    sellSerializedItem: 'NO-APLICA: cuenta las cuentas del negocio sólo para armar el folio SN',
  },
  'services/tpv/payment.tpv.service.ts': { recordFastPayment: POR_SU_ID, findSesionesDeValesAtoradas: CON_VALES },
  'services/tpv/paymentEffects.service.ts': { runClaimedPaymentEffect: POR_SU_ID },
  'services/tpv/shift.tpv.service.ts': { getCurrentShift: POR_SU_TURNO, getShiftsSummary: SOLO_COMPLETED },
  'services/tpv/table.tpv.service.ts': {
    'getTablesWithStatus assignTable cadenaDeRondaTardia origenesDeRondaTardia clearTableInTransaction releaseTableIfSettled': DE_UNA_MESA,
  },
  'services/upsell/upsellImpression.service.ts': {
    getPerformance: 'NO-APLICA: parte de sugerencias de venta aceptadas en la terminal o el kiosco; un encargo no pasa por ahí',
  },
  'services/venueSalesGuard.ts': {
    exigirSucursalSinEstrenar: 'NO-APLICA: sólo pregunta si la sucursal ya tiene actividad, y un encargo lo es',
  },
  'services/workOrders/ajustes.service.ts': {
    leer: 'NO-APLICA: sólo pregunta si alguno entregado todavía debe, para no esconder Encargos al apagarlo',
  },
  'services/workOrders/cambioDePrecio.ts': {
    ajustarCuentaEnTx: 'NO-APLICA: sólo pregunta si UN encargo ya tuvo cuenta, para abrirle un Adicional y no otra principal',
  },
  'services/workOrders/cuenta.ts': 'NO-APLICA: sólo lee las cuentas de encargos, a propósito, para abrirla o decir cuánto falta',
  'services/workOrders/lista.service.ts': {
    POR_COBRAR: 'NO-APLICA: sólo las cuentas de encargos, a propósito: lo que deben los entregados, en la lista de Encargos',
  },
}

/**
 * Lectores que esta prueba no ve, o se salta porque piden sus cuentas por id. También aquí `NO-VENTA` y `EN-CURSO` piden su pieza. Es la
 * única lista en que una función que ya no existe la pone roja: con otro nombre, nadie más la encontraría.
 */
const A_MANO: Record<string, string> = {
  'controllers/public/cfdi.public.controller.ts#autofacturaController':
    'POR-ID: la cuenta de UN recibo; la de un encargo sin pagar contesta 400 (porQueNoSeFactura)',
  'services/dashboard/salesSummaryCanales.ts#canalDeLaCuenta':
    'POR-ID: el canal de UNA cuenta; la de un encargo es «Encargos» antes que cualquier otro',
  'services/dashboard/salesSummaryCanales.ts#sqlCanalDeLaCuenta': 'POR-ID: canalDeLaCuenta en SQL, con el mismo orden',
  'services/dashboard/shift.dashboard.service.ts#getShiftById': POR_SU_TURNO,
  'services/organization/organization.service.ts#getTopItems': 'NO-VENTA: suma los renglones de ORDENES_QUE_CUENTAN',
  'services/shared/paymentShiftClaim.ts#claimShiftForCapturedPayment':
    'NO-APLICA: no cuenta la de un encargo; ésa la suma ventaDeEncargoEnSuTurnoTx, y sólo ya pagada',
  'services/shared/ventasPorCategoria.ts#repartirPorCategoria':
    'POR-ID: reparte sólo las cuentas que le pasan; el corte le quita antes las de encargos',
  'services/tpv/shift.tpv.service.ts#contarOrdenesCobradas': POR_SU_TURNO,
}

/** `archivo#función` de lo que ya trae la pieza y otros la usan: quien nombra a una de éstas también cumple. */
const YA_LA_TRAEN: Record<Pieza, string[]> = {
  'NO-VENTA': [
    'services/dashboard/salesSummaryPoblacion.ts#sqlEsCuenta',
    'services/dashboard/salesSummaryPoblacion.ts#sqlCuentaQueEsVenta',
    'services/dashboard/salesSummaryPoblacion.ts#sqlLateralDeLaCuenta',
    'services/dashboard/salesSummaryCobradoPorAdelantado.ts#encargosPorCubeta',
    'services/dashboard/salesSummaryCobradoPorAdelantado.ts#encargosDelPeriodo',
    'services/dashboard/generalStats.dashboard.service.ts#orderScope',
    'services/dashboard/sales-by-item.dashboard.service.ts#ordenesDelReporte',
    'services/dashboard/promotion-sales.dashboard.service.ts#ORDER_SCOPE_SQL',
    'services/organization/organization.service.ts#ORDENES_QUE_CUENTAN',
    'services/dashboard/order.dashboard.service.ts#buildOrdersWhereClause',
    'services/dashboard/orderSummary.dashboard.service.ts#ordersSqlScope',
  ],
  'EN-CURSO': ['services/dashboard/openOrders.service.ts#openOrdersWhere'],
}

const COMO_SE_ARREGLA = `
Un encargo (trabajo a la medida) se cobra en abonos: su cuenta lleva \`workOrderId\` y existe semanas antes de ser venta. No lleva mesa,
reserva, pedido en línea ni producto del catálogo, y nace con \`source: DASHBOARD_MANUAL\`. Tu función lee cuentas (Order): di qué hace con
la de un encargo, y por qué, en la lista CUENTAS de tests/unit/architecture/encargosLectores.test.ts, con la ruta desde src/:

  'services/x.ts': { miFuncion: 'NO-APLICA: …' }

  NO-VENTA: …   cuenta o suma ventas (metas, reportes, historiales). Filtra con YA_ES_VENTA o sqlYaEsVenta(alias)
  EN-CURSO: …   enseña cuentas abiertas o por cobrar. Filtra con NO_ESTA_EN_CURSO o sqlNoEstaEnCurso(alias)
  COMPLETED: …  sólo lee cuentas COMPLETED o PAID (compruébalo en su filtro: la que se debe no llega ahí)
  POR-ID: …     la cuenta llega por su id. \`where: { id }\` y \`"id" = \${id}\` se reconocen solos; esto es para lo demás
  NO-APLICA: …  la de un encargo no puede salir ahí. Es la única que también vale para un archivo entero o una carpeta ('services/x/')

La razón se tiene que poder comprobar leyendo la función.

Las piezas están en src/services/shared/cuentaDeEncargo.ts y van dentro de \`AND: [...]\`, nunca con \`...\`: son un OR y se pisan con el de
una búsqueda. Si a tu función se la pone otra, apunta esa otra en YA_LA_TRAEN. Los cobros (Payment) no se clasifican: cada abono es dinero
del día en que entró.`

const ETIQUETAS = ['NO-VENTA', 'EN-CURSO', 'COMPLETED', 'POR-ID', 'NO-APLICA']
const PIEZAS: Record<Pieza, string[]> = {
  'NO-VENTA': ['YA_ES_VENTA', 'sqlYaEsVenta'],
  'EN-CURSO': ['NO_ESTA_EN_CURSO', 'sqlNoEstaEnCurso'],
}

const CONSULTAS = new Set(['findMany', 'findFirst', 'findFirstOrThrow', 'count', 'aggregate', 'groupBy'])
const EN_SQL = /\b(?:FROM|JOIN)\s+"Order"(?:\s+(?:AS\s+)?(?!(?:WHERE|ON|JOIN|LEFT|INNER|ORDER|GROUP|FOR|SET)\b)(\w+))?/i
/** Con qué nombre trae cada modelo sus cuentas (`orders`, `ordersCreated`…). Del esquema: una relación nueva se vigila sola. */
const SUS_CUENTAS = new Set(
  [...fs.readFileSync(path.join(ROOT, 'prisma/schema.prisma'), 'utf8').matchAll(/^\s+(\w+)\s+Order\[\]/gm)].map(m => m[1]),
)
/** Lo que no trae nada de esto no se analiza: es lo que hace rápida a la guardia. */
const VALE_LA_PENA = new RegExp(`\\.order\\b|\\b(?:${[...SUS_CUENTAS].join('|')}):|"Order"|ES_VENTA|EN_CURSO|EsVenta|EnCurso`)

/**
 * ¿El SQL trae la cuenta por su id? Sólo si se lee sin duda: una sola consulta, sin `OR`, y en su `WHERE` el `"id"` de la cuenta o un
 * `"orderId"` contra un parámetro (`§`). Pegado a otra cosa (`§"orderId"`) es el alias de una columna, no un valor.
 */
function sqlPorId(sql: string): boolean {
  if ((sql.match(/\bSELECT\b/gi) ?? []).length > 1 || /\bOR\b/i.test(sql)) return false
  const cuenta = EN_SQL.exec(sql)?.[1] ?? '"Order"'
  const donde = sql.slice(sql.search(/\bWHERE\b/i))
  return new RegExp(
    `\\b(?:WHERE|AND)\\s+(?:(?:${cuenta}\\.)?"?id"?|(?:\\w+\\.)?"orderId")\\s*(?:=|=\\s*ANY\\s*\\(|IN\\s*\\()\\s*§(?!["\\w.])`,
    'i',
  ).test(donde)
}

type Archivo = { ruta: string; codigo: string }
type Funcion = { lee?: number; nombra: Set<string> }
type Leido = { funciones: Map<string, Funcion>; importa: Set<string>; esparcidas: number[] }

/** Cada función del archivo (de primer nivel, de una clase, constante o herramienta del asistente): en qué renglón lee y qué nombra. */
function leer({ ruta, codigo }: Archivo): Leido {
  const sf = ts.createSourceFile(ruta, codigo, ts.ScriptTarget.Latest)
  const leido: Leido = { funciones: new Map(), importa: new Set(), esparcidas: [] }
  const renglon = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  const funcion = (nombre: string) => {
    if (!leido.funciones.has(nombre)) leido.funciones.set(nombre, { nombra: new Set() })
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
  /** Un nombre o `algo.id`. Con `?.` o una condición puede llegar vacío, y Prisma lee entonces todas. */
  const esValor = (n: ts.Node) => /^(?!undefined$)[\w$.!]+$|^'[^']+'$/.test(n.getText(sf))
  const suya = (n: ts.Node | undefined, llave: string) =>
    n && ts.isObjectLiteralExpression(n) ? n.properties.find(p => p.name?.getText(sf) === llave) : undefined
  /** `where: { id: x }` o `{ id: { in: … } }`, escrito ahí mismo y sin nada esparcido después que lo pueda pisar. */
  const porSuId = (consulta: ts.Node | undefined): boolean => {
    const where = suya(consulta, 'where')
    if (!where || !ts.isPropertyAssignment(where)) return false
    const id = suya(where.initializer, 'id')
    if (!id) return false
    const props = (where.initializer as ts.ObjectLiteralExpression).properties
    if (props.slice(props.indexOf(id)).some(ts.isSpreadAssignment)) return false
    if (ts.isShorthandPropertyAssignment(id)) return true
    if (!ts.isPropertyAssignment(id)) return false
    const varios = suya(id.initializer, 'in')
    if (!varios) return esValor(id.initializer)
    if ((id.initializer as ts.ObjectLiteralExpression).properties.length > 1) return false
    return ts.isPropertyAssignment(varios) && (ts.isArrayLiteralExpression(varios.initializer) || esValor(varios.initializer))
  }
  /** El SQL completo, con `§` donde va un valor y `¿` donde va otra cosa (un pedazo de SQL, una condición). */
  const sqlDe = (n: ts.Node): string | undefined => {
    if (ts.isStringLiteralLike(n)) return n.text
    if (!ts.isTemplateExpression(n)) return undefined
    const hueco = (e: ts.Node) => (esValor(e) || /^Prisma\.join\(/.test(e.getText(sf)) ? '§' : '¿')
    return n.head.text + n.templateSpans.map(s => hueco(s.expression) + s.literal.text).join('')
  }
  const recorrer = (n: ts.Node, padre: ts.Node, duena: Funcion | undefined) => {
    const nombre = nombreDe(n, padre)
    if (nombre) duena = funcion(nombre)
    const lee = () => ((duena ?? funcion('(módulo)')).lee ??= renglon(n))

    if (ts.isIdentifier(n)) duena?.nombra.add(n.text)
    else if (ts.isImportDeclaration(n)) leido.importa.add(path.basename((n.moduleSpecifier as ts.StringLiteral).text))
    else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(n.arguments[0]))
      leido.importa.add(path.basename(n.arguments[0].text))
    else if (ts.isSpreadAssignment(n)) {
      if (laEsparce(n.expression)) leido.esparcidas.push(renglon(n))
    } else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CONSULTAS.has(n.expression.name.text)) {
      const modelo = n.expression.expression
      if (ts.isPropertyAccessExpression(modelo) && modelo.name.text === 'order' && !porSuId(n.arguments[0])) lee()
    } else if (ts.isPropertyAssignment(n)) {
      const pide = SUS_CUENTAS.has(n.name.getText(sf)) && /^(\{|true$|[A-Z][A-Z0-9_]+$)/.test(n.initializer.getText(sf))
      if (pide && !porSuId(n.initializer)) lee()
    } else {
      const sql = sqlDe(n)
      if (sql && EN_SQL.test(sql) && !sqlPorId(sql)) lee()
    }

    if (padre === sf && ts.isVariableStatement(n))
      for (const d of n.declarationList.declarations) recorrer(d, n, funcion(d.name.getText(sf)))
    else ts.forEachChild(n, hijo => recorrer(hijo, n, duena))
  }
  ts.forEachChild(sf, n => recorrer(n, sf, undefined))
  return leido
}

type Listas = { cuentas?: Lista; aMano?: Record<string, string>; yaLaTraen?: Record<Pieza, string[]> }

/** Lo que está mal, un renglón por cosa y siempre en el mismo orden. Vacío: todo está clasificado. */
function problemas(archivos: Archivo[], { cuentas = {}, aMano = {}, yaLaTraen = { 'NO-VENTA': [], 'EN-CURSO': [] } }: Listas) {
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
    if (!valen.includes(etiqueta) || !/: \S.{14}/.test(decision))
      mal.push(`${ruta} › ${nombre}: «${decision}» no es una etiqueta de aquí con su razón`)
    else if (etiqueta in PIEZAS && !trae(etiqueta as Pieza, ruta, nombre))
      mal.push(`${ruta} › ${nombre}: dice ${etiqueta} y no nombra ${PIEZAS[etiqueta as Pieza].join(' ni ')}`)
  }

  /** Gana lo más específico: la función, luego el archivo entero, luego la carpeta de más adentro. */
  const carpetas = Object.keys(cuentas)
    .filter(k => k.endsWith('/'))
    .sort((a, b) => b.length - a.length)
  for (const [ruta, { funciones }] of leidos)
    for (const [nombre, f] of funciones) {
      if (!f.lee) continue
      const [archivo, carpeta] = [cuentas[ruta] ?? {}, cuentas[carpetas.find(c => ruta.startsWith(c)) ?? '']]
      const propia = typeof archivo === 'string' ? undefined : Object.entries(archivo).find(([k]) => k.split(' ').includes(nombre))?.[1]
      const comun = typeof archivo === 'string' ? archivo : typeof carpeta === 'string' ? carpeta : undefined
      if (propia) revisar(propia, ETIQUETAS, ruta, nombre)
      else if (comun) revisar(comun, ['NO-APLICA'], ruta, nombre)
      else mal.push(`${ruta}:${f.lee} › ${nombre}: lee cuentas y nadie ha dicho qué hace con las de un encargo`)
    }

  const existe = (donde: string) => {
    const [ruta, nombre] = donde.split('#')
    return leidos.get(ruta)?.funciones.has(nombre) ? ([ruta, nombre] as const) : undefined
  }
  for (const [donde, decision] of Object.entries(aMano)) {
    const esta = existe(donde)
    if (esta) revisar(decision, ETIQUETAS, ...esta)
    else mal.push(`${donde}: está en A_MANO y ya no existe. Si cambió de nombre o de archivo, corrígelo ahí; si se quitó, borra su renglón`)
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
    if (/avoqado\.encargo\b/.test(codigo) && ruta !== 'services/workOrders/contenido.ts')
      mal.push(`${ruta}: \`avoqado.encargo\` abre la cuenta de un encargo, y eso sólo lo hace workOrders/contenido.ts`)
  return mal.sort()
}

describe('Encargos: cada lector de cuentas dice qué hace con las de un encargo', () => {
  it('todo `src/` está clasificado', () => {
    const src = path.join(ROOT, 'src')
    const archivos = listTs(src).map(f => ({ ruta: path.relative(src, f).split(path.sep).join('/'), codigo: fs.readFileSync(f, 'utf8') }))
    const mal = problemas(archivos, { cuentas: CUENTAS, aMano: A_MANO, yaLaTraen: YA_LA_TRAEN })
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
    const alUsarlo = suma('AND: [alcance()]').replace('return', "const { alcance } = await import('./alcance'); return")
    expect(problemas([bien[0], { ruta: 'services/reporte.ts', codigo: alUsarlo }], listas)).toEqual([])
    expect(problemas([alcance('{}'), bien[1]], listas)).toEqual([
      'services/alcance.ts#alcance: está en YA_LA_TRAEN y no nombra YA_ES_VENTA ni sqlYaEsVenta',
    ])
  })

  it('ve cada forma de leer, en cualquier clase de función', () => {
    const codigo = `
      const LATERAL = Prisma.sql\`LEFT JOIN "Order" o ON true\`
      class Reportes { static async metodo() { return tx.order.count({}) } }
      server.tool('herramienta', {}, async () => prisma.venue.findMany({ include: { orders: { take: 1 } } }))
      router.get('/', () => db.order
        .findFirst({}))
      const cuantas = { _count: { select: { orders: true } } }
      const inocentes = { orders: [], sql: 'FROM "OrderItem"', uno: prisma.order.findUnique({}), cobros: prisma.payment.count({}) }`
    expect(de(codigo)).toEqual(
      ['2 › LATERAL', '3 › metodo', '4 › herramienta', '5 › (módulo)', '7 › cuantas'].map(
        x => `services/reporte.ts:${x}: lee cuentas y nadie ha dicho qué hace con las de un encargo`,
      ),
    )
  })

  it('ve todas las relaciones con cuentas que tiene el esquema, se llamen como se llamen', () => {
    expect([...SUS_CUENTAS]).toEqual(expect.arrayContaining(['orders', 'ordersCreated', 'ordersServed', 'claimedOrders']))
    for (const relacion of SUS_CUENTAS) {
      const codigo = `export const ventas = () => prisma.staff.findMany({ select: { ${relacion}: { select: { total: true } } } })`
      expect([relacion, de(codigo).length]).toEqual([relacion, 1])
    }
    // Un contador que se llama igual no es una consulta.
    expect(de('export const resumen = { ordersCreated: 0, ordersServed: hechas.length }')).toEqual([])
  })

  it('la cuenta que se pide por su id no se clasifica', () => {
    const porId = [
      'id: orderId, venueId',
      'venueId, id: input.orderId',
      'id',
      "...alcance, id: { in: [a, b] }, status: { not: 'CANCELLED' }",
      'id: { in: ids }, OR: [{ payLater: true }]',
    ]
    for (const where of porId) expect([where, de(suma(where))]).toEqual([where, []])
    const sql = (consulta: string) => `export const ventas = () => tx.$queryRaw\`${consulta}\``
    const porIdEnSql = [
      'SELECT id FROM "Order" WHERE id = ${orderId} AND "venueId" = ${venueId} FOR UPDATE',
      'SELECT o.total FROM "Order" o JOIN "Venue" v ON v.id = o."venueId" WHERE o."venueId" = ${v} AND o."id" IN (${Prisma.join(ids)})',
      'SELECT o.id FROM "Payment" p JOIN "Order" o ON o.id = p."orderId" WHERE p."orderId" = ANY(${ids}::text[])',
    ]
    for (const consulta of porIdEnSql) expect([consulta, de(sql(consulta))]).toEqual([consulta, []])
  })

  it('ante la duda, sí se clasifica', () => {
    const dudas = [
      'id: filtro?.orderId', // vacío, Prisma las lee todas
      'id: orderId || undefined',
      'id: undefined',
      'id: { not: orderId }',
      'id: { in: ids, not: otra }',
      'id: { in: ids?.lista }',
      'id: orderId, ...filtros', // lo de después lo puede pisar
      '...(orderId && { id: orderId })',
      'OR: [{ id: orderId }, { venueId }]',
      'venue: { id: venueId }',
      'reservationId: id',
    ]
    for (const where of dudas) expect([where, de(suma(where)).length]).toEqual([where, 1])
    expect(de('export const ventas = (where: any) => prisma.order.findMany({ where })')).toHaveLength(1)
    const sql = (consulta: string) => `export const ventas = () => tx.$queryRaw\`${consulta}\``
    const dudasEnSql = [
      'SELECT o.id FROM "Order" o JOIN "Venue" v ON v.id = o."venueId" WHERE v.id = ${venueId}', // el id es de la sucursal
      'SELECT 1 FROM "Order" o WHERE o.id = ${alias}"orderId"', // el alias de una columna
      'SELECT id FROM "Order" WHERE id = ${orderId} OR "venueId" = ${venueId}',
      'SELECT id FROM "Order" WHERE id = ${orderId} UNION SELECT id FROM "Order" WHERE "venueId" = ${venueId}',
      'SELECT id FROM "Order" WHERE id <> ${orderId}',
      'SELECT id FROM "Order" WHERE id NOT IN (${Prisma.join(ids)})',
      'SELECT id FROM "Order" WHERE id = ${uno ? orderId : Prisma.sql`id`}',
      'SELECT o.id FROM "Order" o LEFT JOIN "OrderItem" i ON i."orderId" = ${orderId}',
    ]
    for (const consulta of dudasEnSql) expect([consulta, de(sql(consulta)).length]).toEqual([consulta, 1])
  })

  it('la razón no puede faltar, ni la etiqueta ser de las que no existen', () => {
    for (const mala of ['NO-APLICA', 'NO-APLICA: no aplica', 'ABONO: aparta los abonos de las ventas'])
      expect(de(suma('venueId'), lista(mala))).toHaveLength(1)
  })

  it('un archivo entero o una carpeta sólo pueden decir NO-APLICA, y gana lo más específico', () => {
    const [RESERVA, POR_ID] = ['NO-APLICA: sólo cuentas de una reserva', 'POR-ID: busca la cuenta por su folio']
    const enCarpeta = (cuentas: Lista) => de(suma('venueId'), { cuentas }, 'services/citas/lista/reporte.ts')
    expect(de(suma('venueId'), { cuentas: { 'services/reporte.ts': RESERVA } })).toEqual([])
    expect(de(suma('venueId'), { cuentas: { 'services/reporte.ts': POR_ID } })).toHaveLength(1)
    expect(enCarpeta({ 'services/citas/': RESERVA })).toEqual([])
    expect(enCarpeta({ 'services/citas/': POR_ID })).toHaveLength(1)
    expect(enCarpeta({ 'services/cita/': RESERVA })).toHaveLength(1)
    // La de la función, la del archivo y la de la carpeta de adentro mandan sobre la de afuera: aquí, porque son las que están mal.
    expect(enCarpeta({ 'services/citas/': RESERVA, 'services/citas/lista/reporte.ts': { ventas: NO_VENTA } })).toHaveLength(1)
    expect(enCarpeta({ 'services/citas/': RESERVA, 'services/citas/lista/reporte.ts': POR_ID })).toHaveLength(1)
    expect(enCarpeta({ 'services/citas/': RESERVA, 'services/citas/lista/': POR_ID })).toHaveLength(1)
    // Lo que el archivo no menciona sigue con la de su carpeta.
    expect(enCarpeta({ 'services/citas/': RESERVA, 'services/citas/lista/reporte.ts': { otra: NO_VENTA } })).toEqual([])
  })

  it('quitar una función no la pone roja, salvo si está apuntada a mano', () => {
    const [razon, sinLeer] = ['POR-ID: busca la cuenta por su folio', 'export const nada = 1']
    expect(de(sinLeer, { cuentas: { 'services/reporte.ts': { ventas: razon }, 'services/ya/no/esta.ts': razon } })).toEqual([])
    expect(de(sinLeer, { yaLaTraen: { 'NO-VENTA': ['services/reporte.ts#ventas'], 'EN-CURSO': [] } })).toEqual([])
    const aMano = { 'services/reporte.ts#ventas': NO_VENTA, 'services/ya/no/esta.ts#ventas': NO_VENTA }
    expect(de(sinLeer, { aMano })).toEqual([
      expect.stringMatching(/^services\/reporte\.ts#ventas: está en A_MANO y ya no existe/),
      expect.stringMatching(/^services\/ya\/no\/esta\.ts#ventas: está en A_MANO y ya no existe/),
    ])
  })

  it('lo apuntado a mano también nombra su pieza', () => {
    const porRenglon = (filtro: string) => `export const ventas = () => prisma.orderItem.groupBy({ where: { order: { ${filtro} } } })`
    const aMano = { 'services/reporte.ts#ventas': NO_VENTA }
    expect(de(porRenglon('venueId'), { aMano })).toHaveLength(1)
    expect(de(porRenglon('AND: [YA_ES_VENTA]'), { aMano })).toEqual([])
  })

  it('`avoqado.encargo` sólo lo nombra workOrders/contenido.ts', () => {
    const codigo = "tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`"
    expect(de(codigo)).toHaveLength(1)
    expect(de(codigo, {}, 'services/workOrders/cuenta.ts')).toHaveLength(1)
    expect(de(codigo, {}, 'services/workOrders/contenido.ts')).toEqual([])
  })

  it('contesta lo mismo sin importar el orden de los archivos', () => {
    const archivos = ['a', 'b', 'c'].map(n => ({ ruta: `services/${n}.ts`, codigo: suma('...YA_ES_VENTA') }))
    expect(problemas(archivos, {})).toHaveLength(6)
    expect(problemas([...archivos].reverse(), {})).toEqual(problemas(archivos, {}))
  })
})
