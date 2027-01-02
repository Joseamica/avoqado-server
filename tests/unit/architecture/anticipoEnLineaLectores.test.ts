/**
 * hz:fa9494ad:D14 — el mapa de «quién lee ese dinero» no se hace de memoria.
 *
 * «Pagado en línea» (el anticipo de una reserva aplicado a su cuenta al llegar) es un `Payment` que no es dinero nuevo de ese día, y
 * su reverso («Deshacer llegada») no es una devolución de dinero. Tres rondas de auditoría seguían encontrando lectores que no lo
 * sabían. Por eso esta prueba detecta TODO archivo de `src/` que lee cobros (consultas de Prisma, SQL sobre "Payment" o la relación
 * `payments` de una cuenta), más todo el que trata aparte al crédito de un Cambio, y exige que cada uno diga qué hace con el anticipo:
 *
 * - `APARTE`: lo excluye, lo veta o lo rechaza; el archivo tiene que nombrarlo en su código (no sólo en un import).
 * - `NO-SUMA: <porqué>`: lee cobros sin sumar dinero (por id, existencia, candado, escritor).
 * - `IGUAL: <porqué>`: lo cuenta como cualquier cobro, a propósito (es venta, o el lector no lo alcanza).
 * - `PENDIENTE: <qué cuenta mal y a quién>`: está mal y anotado; la prueba lo deja pasar, pero lo imprime.
 *
 * Si esta prueba falla: un archivo empezó (o dejó) de leer cobros. Decide qué hace con «Pagado en línea» y anótalo abajo.
 */
import fs from 'fs'
import path from 'path'

const SRC = path.resolve(__dirname, '../../../src')
/**
 * «Lee cobros»: una consulta de Prisma sobre Payment (también por llave única), SQL sobre la tabla, o la relación `payments` de una
 * cuenta (en línea o con un selector con nombre, `payments: SELECT_ALGO`).
 */
const LEE_COBROS = [
  /\.payment\.(aggregate|groupBy|findMany|findFirst|findFirstOrThrow|findUnique|findUniqueOrThrow|count)\(/,
  /\b(FROM|JOIN)\s+"Payment"/,
  /"Payment"\s+[a-z]\w{0,2}\s+(CROSS|LEFT|INNER|JOIN|WHERE)\b/,
  /\bpayments:\s*(true|\{)/,
  /\bpayments:\s*[A-Z][A-Z0-9]*_[A-Z0-9_]*\b/,
]
const TRATA_APARTE_AL_CAMBIO =
  /isExchangeCreditTenderKind\(|sqlPaymentIsNotExchangeCredit\(|WHERE_PAYMENT_IS(_NOT)?_EXCHANGE_CREDIT|'EXCHANGE_CREDIT'/
/** Los módulos del propio Cambio, del saldo a favor y del anticipo tratan aparte a SU medio: no cuentan para el grep del Cambio. */
const DUEÑOS_DEL_MEDIO = ['services/exchanges/', 'services/storeCredit/', 'services/reservation/']
const NOMBRA_AL_ANTICIPO = /RESERVATION_PREPAYMENT|ReservationPrepayment|PagadoEnLinea|PAGADO_EN_LINEA|DEL_ANTICIPO|DelAnticipo/

const APARTE = 'APARTE'
type Decision = typeof APARTE | `NO-SUMA: ${string}` | `IGUAL: ${string}` | `PENDIENTE: ${string}`

const LECTORES: Record<string, Decision> = {
  // ── APARTE: lo excluye, lo veta o lo rechaza (el archivo lo nombra en su código) ──
  'jobs/nightly-sales-summary.job.ts': APARTE,
  'mcp/tools/orders.ts': APARTE,
  'mcp/tools/payments.ts': APARTE,
  'mcp/tools/reservations.ts': APARTE,
  'mcp/tools/sales.ts': APARTE,
  'services/dashboard/accounting.dashboard.service.ts': APARTE,
  'services/dashboard/availableBalance.dashboard.service.ts': APARTE,
  'services/dashboard/bankReconciliation.service.ts': APARTE,
  'services/dashboard/generalStats.dashboard.service.ts': APARTE,
  'services/dashboard/order.dashboard.service.ts': APARTE,
  'services/dashboard/paymentSummary.dashboard.service.ts': APARTE,
  'services/dashboard/reembolsoEnVariosCobros.service.ts': APARTE,
  'services/dashboard/refund.dashboard.service.ts': APARTE,
  'services/dashboard/refunds.dashboard.service.ts': APARTE,
  'services/dashboard/sales-summary.dashboard.service.ts': APARTE,
  'services/dashboard/salesSummaryCanales.ts': APARTE,
  'services/dashboard/tenderType.dashboard.service.ts': APARTE,
  'services/fiscal/autoPosting.service.ts': APARTE,
  'services/fiscal/cfdi.service.ts': APARTE,
  'services/fiscal/cfdiGlobal.service.ts': APARTE,
  'services/legacy/mergedPayments.service.ts': APARTE,
  'services/mobile/transaction.mobile.service.ts': APARTE,
  'services/moneyCases/anticiposSinAplicar.ts': APARTE,
  'services/moneyCases/dobleDevolucion.ts': APARTE,
  'services/negocios/cuentasPorSucursal.ts': APARTE,
  'services/negocios/porRevisar/ventas.ts': APARTE,
  'services/negocios/ventasPorSucursal.ts': APARTE,
  'services/organization/organization.service.ts': APARTE,
  'services/reservation/checkIn.service.ts': APARTE,
  'services/reservation/conQueEntro.ts': APARTE,
  'services/reservation/preguntaDelAnticipo.ts': APARTE,
  'services/reservation/reservationPrepaymentMarks.ts': APARTE,
  'services/shared/destinoDelReembolso.ts': APARTE,
  'services/shared/reasignarCobro.ts': APARTE,
  'services/superadmin/creditAssessment.service.ts': APARTE,
  'services/superadmin/dashboard.service.ts': APARTE,
  'services/tpv/refund.tpv.service.ts': APARTE,
  'services/reservation/anticipoDelPersonal.service.ts':
    'IGUAL: lo que falta cobrar de la cuenta de la cita; el anticipo baja el saldo y se dice aparte cuánto fue (hz:0e9fdf20:D1)',
  'services/reservation/loYaPagadoDeLaReserva.ts':
    'NO-SUMA: sólo mira si la cuenta de $0 de una cita pagada con paquete tiene algún cobro; con uno (también «Pagado en línea») es una cuenta como cualquiera',
  'services/reservation/createOrderFromReservation.ts':
    'IGUAL: lo que falta cobrar de la cuenta de la cita; el anticipo ya pagado baja el saldo (hz:97e5caff:D1)',
  // ── Sin PENDIENTE hoy (cuenta mal y está anotado: la prueba lo deja pasar, pero lo imprime). Los tres que lo fueron, decididos: ──
  // hz:433063d4:D18: los dos leen sólo cuentas con renglón de paquete, y ese renglón nace sólo en un folio de la tienda, que no lleva
  // reserva (el anticipo lo escribe sólo la llegada de SU reserva, y `reasignarCobro` no lo mueve a otra cuenta).
  'services/creditPacks/paqueteEnElFolio.ts': 'IGUAL: lo devuelto de un renglón de paquete; el anticipo no llega a esa cuenta',
  'services/creditPacks/puertaDelPaquete.ts':
    'IGUAL: los cobros y devoluciones del folio con paquete; el anticipo no llega a esa cuenta y `decidirDestinoDelReembolso` no le da destino',
  'services/crm/clients.service.ts':
    'IGUAL: «Cobrado» del CRM interno (equipo de ventas): el depósito de una reserva no es un cobro de esta tabla, así que su dinero cuenta UNA vez, el día de la llegada; es una aproximación del volumen del negocio, no un corte',
  'services/dashboard/shift.dashboard.service.ts':
    'IGUAL: el turno cuenta lo que se VENDIÓ (promesa, hallazgo 9): la cuenta de la llegada es venta de ese turno pagada con «Pagado en línea», sin tocar el cajón; deshecha, queda como cualquier venta devuelta entera (cuenta del turno en $0)',
  'services/tpv/shift.tpv.service.ts':
    'IGUAL: cierre del turno de la TPV: lo que se vendió (promesa, hallazgo 9); una llegada deshecha queda como cualquier venta devuelta entera (cuenta en $0); el efectivo esperado no la lee (EXTERNAL_RECORDED)',
  // ── NO-SUMA: lee cobros sin sumar dinero (por id, existencia, candado, escritor) ──
  'controllers/dashboard/payment.dashboard.controller.ts': 'NO-SUMA: busca el cobro por id para validar el negocio; el exporte delega',
  'controllers/superadmin/ecommerceMerchants.superadmin.controller.ts':
    'NO-SUMA: cuenta cobros del comercio en línea para frenar su borrado',
  'controllers/tpv/payment.tpv.controller.ts': 'NO-SUMA: busca el cobro por id para mandar su recibo',
  'controllers/tpv/b4bit-webhook.tpv.controller.ts': 'NO-SUMA: legacy: negocio de un cobro con cripto, por id',
  'jobs/abandoned-orders-cleanup.job.ts': 'NO-SUMA: ¿tiene cobros? para no borrar una cuenta vacía',
  'jobs/exchange-card-settlement.job.ts': 'NO-SUMA: existencia de cobro en la cuenta nueva de un Cambio',
  'jobs/playtelecomEventSimReassignment.job.ts': 'NO-SUMA: candado y reasignación de los cobros de una cuenta de SIM',
  'jobs/ventas-cobrar-abandonadas.job.ts': 'NO-SUMA: ¿tiene cobros? para anular ventas de Cobrar sin reserva',
  'mcp/tools/lateStamp.ts': 'NO-SUMA: busca la venta por id de cobro para elegirla',
  'mcp/tools/terminals.ts': 'NO-SUMA: cobros por id o llave de la solicitud a la terminal',
  'middlewares/checkTableOwnership.middleware.ts': 'NO-SUMA: ¿la llave ya cobró esta cuenta? (idempotencia por llave)',
  'routes/campo.tpv.routes.ts': 'NO-SUMA: busca el cobro por id para validar la sucursal',
  'routes/dashboard.routes.ts': 'NO-SUMA: no lee cobros (sólo un comentario de Swagger)',
  'routes/tpv.routes.ts': 'NO-SUMA: verificación de venta de SIM del cobro; el total sale de la cuenta',
  'services/creditPacks/devolucionPorFuera.ts':
    'NO-SUMA: busca el cobro por id; sólo registra sobre uno con tarjeta (`esCobroConTarjeta`) y el anticipo no lo es',
  'services/crm/realVenueSql.ts': 'NO-SUMA: existencia de un cobro mayor a 0',
  'services/crm/sweep.service.ts': 'NO-SUMA: fecha del primer cobro del negocio',
  'services/dashboard/cost-management.service.ts': 'NO-SUMA: sólo cuenta filas sin costo de cobro',
  'services/dashboard/ecommerceMerchant.service.ts': 'NO-SUMA: sólo si el canal tiene cobros, para no borrarlo',
  'services/dashboard/exchange.dashboard.service.ts': 'NO-SUMA: nombre del medio del cobro de un Cambio, por id',
  'services/dashboard/payment.dashboard.service.ts': 'NO-SUMA: listado y exporte de renglones; los totales los da paymentSummary',
  'services/dashboard/paymentByAmount.dashboard.service.ts': 'NO-SUMA: busca cobros por monto exacto; no suma',
  'services/dashboard/paymentLink.service.ts': 'NO-SUMA: cobro de una sesión de liga de pago',
  'services/dashboard/receipt.dashboard.service.ts': 'NO-SUMA: recibo de UN cobro, por id',
  'services/dashboard/reservationSettings.service.ts': 'NO-SUMA: no lee cobros: es un bloque de la configuración de reservas',
  'services/dashboard/testing.dashboard.service.ts': 'NO-SUMA: lista pagos de prueba y borra uno por id',
  'services/dashboard/venue.dashboard.service.ts': 'NO-SUMA: junta ids de cobros para borrar el negocio en cascada',
  'services/dashboard/badReviewNotification.service.ts': 'NO-SUMA: mesero y negocio de UN cobro por id para el aviso de mala reseña',
  'services/delivery-channels/core/deliveryOrderIngestion.service.ts':
    'NO-SUMA: conteo de idempotencia antes de crear el cobro de la plataforma',
  'services/exchanges/exchange.service.ts': 'NO-SUMA: cobro original del Cambio por id',
  'services/exchanges/exchangeAccountingAt.ts': 'NO-SUMA: sólo la hora del último cobro de la cadena',
  'services/exchanges/exchangeDetail.ts': 'NO-SUMA: detalle de UN cobro por id',
  'services/exchanges/exchangeMarks.ts': 'NO-SUMA: marcas y protección de cobros por id',
  'services/exchanges/exchangeTx.ts': 'NO-SUMA: escritor del Cambio: lecturas por id y candados',
  'services/fiscal/cogs.service.ts': 'NO-SUMA: liga insumos que regresaron con el reembolso; no suma su importe',
  'services/fiscal/deliveryFiscalDelta.ts': 'NO-SUMA: datos de devoluciones por id',
  'services/fiscal/fiscalConfig.service.ts': 'NO-SUMA: con qué cuentas y canales cobró la sucursal, para poder elegirlos; no suma importes',
  'services/giftCards/giftCardPayKey.ts': 'NO-SUMA: existencia de un cobro por su llave',
  'services/inventory/costoDelRegreso.ts': 'NO-SUMA: liga regresos de insumos con el reembolso; no suma importes',
  'services/inventory/regresoConImporte.ts': 'NO-SUMA: liga regresos de insumos con el reembolso; no suma importes',
  'services/kds/kitchenTicketAuthoring.service.ts': 'NO-SUMA: hora del primer cobro de una venta de la app pagada en partes',
  'services/liveDemo.service.ts': 'NO-SUMA: tope de cobros simulados de la demo',
  'services/marketing/metaConversions.service.ts': 'NO-SUMA: fecha del primer cobro del negocio (aviso «Primera venta» a Meta)',
  'services/mobile/avisoDeVentaSinRed.ts': 'NO-SUMA: datos del POS de un cobro por id',
  'services/mobile/cortesia-pendiente.mobile.service.ts': 'NO-SUMA: ¿la cuenta ya tiene pagos?',
  'services/mobile/separarCuenta/huellaDeLaCuenta.ts':
    'NO-SUMA: sólo cuenta cuántos cobros tiene la cuenta para su huella (Separar cuenta)',
  'services/mobile/stockCountBase.ts': 'NO-SUMA: hora del primer cobro de la venta para fechar el kardex',
  'services/mobile/sync-recovery.mobile.service.ts': 'NO-SUMA: ¿la cuenta tiene pagos?',
  'services/mobile/sync.mobile.service.ts': 'NO-SUMA: ¿el intento ya cobró esta cuenta? (idempotencia por llave)',
  'services/moneyCases/casosDelVigilante.ts':
    'NO-SUMA: id del último cobro como evidencia, existencia de REFUND, montos por id de cobros con tarjeta',
  'services/moneyCases/cobrosEnSucursalSinVentas.ts': 'NO-SUMA: monto por id del cobro del aviso; la llegada no escribe ese aviso',
  'services/negocios/avisosDelPanel.ts':
    'NO-SUMA: hora y número de cobros para saber si la sucursal se calló; la llegada de una reserva pagada también es estar atendiendo',
  'services/onboarding/correosDeLaPrueba.service.ts': 'NO-SUMA: existencia de una venta y de un cobro con tarjeta por Avoqado',
  'services/online-ordering/beneficiosDeLaCuenta.ts': 'NO-SUMA: sólo lee la hora del último cobro de folios en línea',
  'services/online-ordering/card/guards.ts': 'NO-SUMA: lectura por id del PaymentIntent del pedido',
  'services/online-ordering/card/refund.service.ts': 'NO-SUMA: busca el cobro de Stripe del pedido por su PaymentIntent',
  'services/online-ordering/card/refundDeLiga.service.ts': 'NO-SUMA: lee por id el cobro de una liga para saber si regresa a la tarjeta',
  'services/online-ordering/paidPickupSync.ts': 'NO-SUMA: existencia de REFUND en cuentas de pedidos para recoger',
  'services/online-ordering/salida/enEspera.ts': 'NO-SUMA: busca el cobro por id para saber de qué pedido en línea es',
  'services/organization-dashboard/orgInventoryByResponsible.service.ts':
    'NO-SUMA: JOIN sólo para leer el estado de verificación de un SIM',
  'services/partner/partner.service.ts': 'NO-SUMA: método y estado del cobro principal, sin sumas',
  'services/playtelecom/linkingNumber.duplicates.ts': 'NO-SUMA: verificaciones de venta de SIM; la fecha del cobro sólo ordena',
  'services/referrals/referralCapture.service.ts': 'NO-SUMA: ¿ya compró antes? (conteo)',
  'services/serialized-inventory/custody.service.ts': 'NO-SUMA: verificación de venta del cobro de una SIM',
  'services/shared/alcanceDeHistorial.ts': 'NO-SUMA: filtro de visibilidad por quien cobró',
  'services/shared/avisosDeCaja.ts': 'NO-SUMA: importe de un movimiento del cajón por id',
  'services/shared/cajaDelCobro.ts': 'NO-SUMA: caja de un cobro por id',
  'services/shared/candadosDelLote.ts': 'NO-SUMA: sólo candados por id',
  'services/shared/cobroDelProtocolo.ts': 'NO-SUMA: pertenencia al protocolo y candados por id',
  'services/shared/cuentaCancelada.ts': 'NO-SUMA: busca por llave y cuenta cobros de un folio en línea',
  'services/shared/cuentaUnida.ts': 'NO-SUMA: busca por llave en qué cuenta quedó un cobro',
  'services/shared/eventosDelCorte.ts': 'NO-SUMA: suma movimientos del cajón; el cobro sólo aporta hora y aparato',
  'services/shared/nombreDelPago.ts': 'NO-SUMA: el nombre de un reembolso, por id',
  'services/shared/orderCancelGuard.ts': 'NO-SUMA: ¿la cuenta tiene cobros?',
  'services/shared/paymentShiftClaim.ts': 'NO-SUMA: escritor del turno y candados',
  'services/shared/priorCompletedPayments.ts': 'NO-SUMA: ¿es el primer cobro de la cuenta? (conteo)',
  'services/shared/receiptForPayment.service.ts': 'NO-SUMA: cobro por id para la liga del recibo',
  'services/shared/vendedorDelMovimiento.ts': 'NO-SUMA: fragmento de atribución por vendedor',
  'services/shared/ventaDeCobrar.ts': 'NO-SUMA: sólo pide que no haya ningún cobro antes de corregir el tipo de pedido',
  'services/storeCredit/respaldoDeLaRaiz.ts': 'NO-SUMA: respaldo de la raíz de un crédito, por id',
  'services/storeCredit/storeCreditRefund.service.ts': 'NO-SUMA: lee un cobro por id; ya rechaza el anticipo',
  'services/storeCredit/terminalRefundMarker.ts': 'NO-SUMA: existencia contra marcas en memoria',
  'services/superadmin/merchantAccount.service.ts': 'NO-SUMA: existencia por cuenta de comercio para el borrado',
  'services/superadmin/paymentProvider.service.ts': 'NO-SUMA: existencia por canal para el borrado',
  'services/terminal-payment.service.ts': 'NO-SUMA: cobros por id, llave o solicitud a la terminal',
  'services/tpv/avisoDeCobroSinPermiso.ts': 'NO-SUMA: cobro con tarjeta por id',
  'services/tpv/campo/ventaDeCampo.service.ts': 'NO-SUMA: conteo y búsqueda por llave de la venta de campo',
  'services/tpv/clienteDelCobro.service.ts':
    'NO-SUMA: de quién es UN cobro, por id; con otro cobro (también el anticipo) no propone a nadie',
  'services/tpv/digitalReceipt.tpv.service.ts': 'NO-SUMA: recibo de un cobro por id',
  'services/tpv/no-instrument-resolution.service.ts': 'NO-SUMA: ¿existe cobro del intento?',
  'services/tpv/reembolsoRechazadoConCaso.ts': 'NO-SUMA: el cobro original de UNA devolución rechazada, por id, para abrir su caso',
  'services/tpv/sale-verification.service.ts': 'NO-SUMA: candado y lectura del cobro por id',
  'services/tpv/uncharged-reconciliation.service.ts': 'NO-SUMA: ¿existe cobro de la solicitud?',
  'services/tpv/ventaDeCobrarSinCobro.tpv.service.ts': 'NO-SUMA: cuenta cobros de la orden para no retirarla',
  'services/venuePaymentConfig.service.ts': 'NO-SUMA: existencia de un cobro con ese comercio',
  'services/venueSalesGuard.ts': 'NO-SUMA: existencia de actividad para apagar las ventas',
  'utils/aparatoDelPos.ts': 'NO-SUMA: escritor: estampa el aparato al crear cobros',
  // ── IGUAL: lo cuenta como cualquier cobro, a propósito ──
  'config/chatbot/tables/payment.table.ts': 'IGUAL: legacy: ejemplos SQL del chatbot text-to-SQL del dashboard',
  'jobs/blumon-payment-audit.job.ts': 'IGUAL: sólo cobros con tarjeta de la TPV y comercio de Blumon',
  'jobs/cash-close-pair-reconciler.job.ts': 'IGUAL: cobros de un turno; el anticipo nace sin turno',
  'jobs/cash-drawer-reconciler.job.ts': 'IGUAL: sólo efectivo del cajón; el anticipo es EXTERNAL_RECORDED',
  'jobs/giftCardReconciliation.job.ts': 'IGUAL: sólo saldo de regalo o cuentas de tarjetas de regalo',
  'jobs/money-integrity-watchdog.job.ts': 'IGUAL: invariantes por cuenta (pagado vs total); el anticipo es pago real de la cuenta',
  'jobs/venue-commission-settlement.job.ts': 'IGUAL: exige costo de cobro y comercio del agregador; el anticipo no tiene',
  'mcp/tools/overview.ts': 'IGUAL: ventas del día por cobro; el anticipo es venta de la llegada',
  'mcp/tools/trends.ts': 'IGUAL: ventas por cobro por periodo; el anticipo es venta',
  'services/b4bit/b4bit.service.ts': 'IGUAL: legacy: cobro con cripto B4Bit',
  'services/crm/clientFacts.ts': 'IGUAL: CRM interno: sólo suma tarjeta cobrada por Avoqado',
  'services/dashboard/assistant.dashboard.service.ts': 'IGUAL: legacy: chatbot de IA del dashboard',
  'services/dashboard/cashCloseout.dashboard.service.ts':
    'IGUAL: esperado del cajón por fundsFlow CASH_DRAWER; el anticipo es EXTERNAL_RECORDED',
  'services/dashboard/cashRoundingPreview.dashboard.service.ts': 'IGUAL: sólo efectivo (redondeo)',
  'services/dashboard/commission/commission-calculation.service.ts': 'IGUAL: es venta; comisiona, y su reverso la revierte',
  'services/dashboard/commission/commission-utils.ts': 'IGUAL: otros cobros de la cuenta para repartir la base; el anticipo es venta',
  'services/dashboard/commission/comisionPorRenglon.ts':
    'IGUAL: artículos de cada devolución para bajar sólo su comisión; el reverso de una llegada no trae artículos y usa la fracción de siempre',
  'services/dashboard/commission/sales-goal.service.ts': 'IGUAL: meta de ventas: la venta cuenta al llegar y el reverso la resta',
  'services/dashboard/customer.dashboard.service.ts': 'IGUAL: lo pagado de la cuenta para saber cuánto falta',
  'services/dashboard/devueltoDeLoCobradoDeMas.ts':
    'IGUAL: ¿la cuenta se cobró de más?; el anticipo es pago de la cuenta y su reverso lo quita completo',
  'services/dashboard/indicadoresDelTablero.service.ts': 'IGUAL: cuenta cuentas vendidas, y la de la llegada lo es',
  'services/dashboard/manualPayment.service.ts': 'IGUAL: cobros de la cuenta para su saldo; llaves de idempotencia',
  'services/dashboard/sale-verification.dashboard.service.ts': 'IGUAL: ventas de SIMs; esas tiendas no tienen reservas con anticipo',
  'services/dashboard/sale-verification.org.dashboard.service.ts': 'IGUAL: ventas de SIMs; sin reservas con anticipo',
  'services/dashboard/sales-by-item.dashboard.service.ts': 'IGUAL: ventas por artículo; el cobro sólo reparte la venta por método',
  'services/dashboard/salesSummaryCobradoPorAdelantado.ts':
    'IGUAL: sólo cuentas de encargo, que nunca nacen de una reserva, así que no llevan anticipo',
  'services/dashboard/salesSummaryPoblacion.ts': 'IGUAL: decide si la cuenta es venta con lo pagado; el anticipo es pago real de la cuenta',
  'services/dashboard/settlementCalendar.dashboard.service.ts': 'IGUAL: exige comercio y costo de cobro; el anticipo no tiene ninguno',
  'services/dashboard/settlementReport/settlementReport.service.ts': 'IGUAL: descarta lo que no deposita Avoqado (EXTERNAL_RECORDED)',
  'services/dashboard/settlementWeekByGroups.service.ts': 'IGUAL: exige comercio y costo de cobro; el anticipo no tiene ninguno',
  'services/dashboard/shared-query.service.ts':
    'IGUAL: ventas por persona (el anticipo es venta de la cuenta); lo demás sólo lo usa el chatbot legacy',
  'services/dashboard/staffPay/devolucionesPendientes.ts': 'IGUAL: sólo devoluciones de propina; anticipo y reverso llevan propina 0',
  'services/dashboard/staffPay/fuentesVenta.ts': 'IGUAL: propinas exigen propina ≠ 0; comisiones del personal',
  'services/dashboard/superadmin.service.ts': 'IGUAL: pantallas /superadmin del dashboard: legacy',
  'services/dashboard/team.dashboard.service.ts': 'IGUAL: sólo suma propina por quien cobró; anticipo y reverso traen propina 0',
  'services/dashboard/text-to-sql-assistant.service.ts': 'IGUAL: legacy (chatbot text-to-SQL)',
  'services/dashboard/tpv.dashboard.service.ts': 'IGUAL: agrupa por terminal y el anticipo nace sin terminal',
  'services/delivery-channels/core/applyDeliveryRefund.service.ts': 'IGUAL: pedido de reparto: busca la orden por el id de la plataforma',
  'services/delivery-channels/core/cancelDeliveryOrder.service.ts':
    'IGUAL: pedido de reparto cancelado por la plataforma; la suma sólo va a la bitácora',
  'services/delivery-channels/core/deliveryCashPending.service.ts': 'IGUAL: sólo pedidos con efectivo de reparto',
  'services/delivery-channels/core/deliveryReconciliation.service.ts': 'IGUAL: sólo cuentas de plataformas de reparto',
  'services/exchanges/exchangeCharge.ts': 'IGUAL: cobro de la diferencia en la cuenta nueva del Cambio; ahí nunca cae un anticipo',
  'services/exchanges/exchangeSale.ts': 'IGUAL: lo que se puede devolver de UNA venta; el medio del anticipo se veta en el destino',
  'services/exchanges/exchangeSettle.ts': 'IGUAL: cierra el cobro con tarjeta de la diferencia del Cambio',
  'services/exchanges/exchangeTerminalRefund.ts': 'IGUAL: sólo devoluciones a tarjeta y abonos a saldo a favor',
  'services/fiscal/abonosDevueltos.ts': 'IGUAL: lo que pagó UNA venta que se factura; la cuenta con anticipo se veta antes',
  'services/fiscal/archivoDelContador.service.ts':
    'IGUAL: el veto vive en el armado del ticket de la factura global; aquí esa venta sale en «Por revisar» con su motivo',
  'services/fiscal/cfdiCreditNote.service.ts': 'IGUAL: nota de UN reembolso pide su factura; la cuenta con anticipo nunca se factura',
  'services/fiscal/formaDePagoComprobada.service.ts':
    'NO-SUMA: busca el cobro de una app (Rappi, Uber, DiDi) para elegir la forma de la factura; no suma importes',
  'services/fiscal/facturaConDevolucion.ts': 'IGUAL: devoluciones de UNA venta al facturarla; la cuenta con anticipo se veta antes',
  'services/fiscal/globalPorTratamiento.ts': 'IGUAL: el veto vive en el armado del ticket de la factura global',
  'services/fiscal/librosDeOrdenes.ts': 'IGUAL: estado de resultados: el anticipo aplicado es venta (decidido en accounting)',
  'services/fiscal/tarjetasDeRegaloEnElIsr.ts': 'IGUAL: sus acumuladores son sólo de tarjetas de regalo',
  'services/giftCards/giftCardCancel.service.ts': 'IGUAL: sólo cuentas de venta de tarjetas de regalo',
  'services/giftCards/giftCardLedger.ts': 'IGUAL: dinero de una cuenta de tarjetas de regalo',
  'services/giftCards/giftCardReports.service.ts': 'IGUAL: sólo saldo de regalo, saldo a favor y cuentas de tarjetas',
  'services/inventory/reponerLoQueFalta.ts': 'IGUAL: ¿la venta quedó toda devuelta? para reponer inventario',
  'services/legacy/qrPayments.legacy.service.ts': 'IGUAL: legacy: base vieja de QR',
  'services/mobile/areaTicketV7.mobile.service.ts': 'IGUAL: saldo de UNA cuenta de vales por área',
  'services/mobile/categoriasDelCorte.service.ts':
    'IGUAL: ventas por categoría del corte: los mismos cobros que su desglose por método (la fila de abajo), para que sumen lo mismo',
  'services/mobile/cash-drawer.mobile.service.ts':
    'IGUAL: desglose por método del corte del POS: venta por método, como saldo de regalo y crédito de Cambio',
  'services/mobile/end-of-day.mobile.service.ts': 'IGUAL: cierre del día del POS: ventas por método; la venta cuenta el día de la llegada',
  // El saldo de UNA cuenta lo cuenta igual; en el detalle del POS viaja en `pagadoEnLineaCents`, fuera de `payments` (la caja instalada
  // no cobra una cuenta con un COMPLETED ahí).
  'services/mobile/order.mobile.service.ts': APARTE,
  'services/moneyCases/pagadosSinLlegada.ts': 'IGUAL: neto de la cuenta de un pedido en línea; una llegada nunca es folio',
  'services/moneyCases/ventaCobradaDosVeces.ts':
    'IGUAL: sólo el cobro de la caja que dijo de qué tarjeta dudaba y el de esa tarjeta, por id',
  'services/online-ordering/folios.service.ts': 'IGUAL: neto de la cuenta de un folio en línea; una llegada nunca es folio',
  'services/online-ordering/salida/tocaPreparar.ts': 'NO-SUMA: ¿la venta de un folio en línea trae el crédito de un Cambio?',
  'services/online-ordering/salida/ventaDevuelta.ts':
    'IGUAL: ¿la cuenta de un folio en línea se devolvió, toda o en parte? por su neto y sus reembolsos; una llegada nunca es folio',
  'services/online-ordering/transitions.service.ts': 'IGUAL: neto de la cuenta de un pedido en línea para decidir si vence',
  'services/organization-dashboard/organizationDashboard.service.ts':
    'IGUAL: efectivo por method CASH; lo demás, ventas por vendedor y lo pagado de la cuenta',
  'services/payments/comisionPorCalcular.ts': 'IGUAL: el anticipo nunca lleva costo pendiente',
  'services/payments/deferredTransactionCost.service.ts': 'IGUAL: EXTERNAL_RECORDED ya no genera obligación',
  'services/payments/devolucionesQueCompletan.ts': 'IGUAL: sólo decide la cuota fija de una comisión; el anticipo no tiene ninguna',
  'services/payments/transactionCost.service.ts':
    'IGUAL: costo de UN cobro por id; EXTERNAL_RECORDED no genera costo ni, sin él, su reverso',
  'services/payments/reclamoDeVenta.ts': 'NO-SUMA: busca de qué venta es un cobro de Stripe, por su PaymentIntent',
  'services/payments/reclamosAlBanco.ts': 'NO-SUMA: sólo si la cuenta de Stripe cobró algo en 540 días',
  'services/payments/settlementCalculation.service.ts': 'IGUAL: exige transacción y costo; el anticipo no tiene ninguno',
  'services/pos-sync/posSyncOrder.service.ts': 'IGUAL: legacy: SoftRestaurant',
  'services/referrals/referralReversalPolicy.service.ts': 'IGUAL: deshacer la llegada anula la cuenta y eso revierte el referido',
  'services/settlement-report.service.ts': 'IGUAL: exige costo de cobro y comercio del agregador',
  'services/shared/baseDeLealtad.ts':
    'IGUAL: lo cobrado de un pedido de plataforma da puntos y sello; un pedido de plataforma no lleva anticipo',
  'services/shared/cashDrawerPosting.ts': 'IGUAL: sólo efectivo del cajón; el anticipo es EXTERNAL_RECORDED',
  'services/shared/cuentaConAbono.ts': 'IGUAL: lo pagado de la cuenta decide si tiene abono',
  'services/shared/desgloseAlFirmar.ts': 'IGUAL: desglose por método del corte; sale como OTHER, como los medios hermanos',
  'services/shared/devolucionCompleta.ts': 'IGUAL: ¿la venta quedó toda devuelta?; lo cobrado incluye el anticipo',
  'services/shared/efectivoSinCorte.ts': 'IGUAL: sólo efectivo; el anticipo no es del cajón',
  'services/shared/ligaDeClienteEnVenta.ts': 'IGUAL: lo cobrado decide «venta cobrada»',
  'services/shared/loyaltyOnLateCustomer.ts': 'IGUAL: lealtad tardía: el pago de la venta da puntos',
  'services/shared/loyaltyOnPaidOrder.ts': 'IGUAL: es pago real de la venta; da puntos',
  'services/wallet/stampLedger.service.ts':
    'IGUAL: sólo cuenta devoluciones para decidir si el sello se queda, igual que `ventaTieneReembolso`; la venta nueva de un Cambio no lleva anticipo',
  'services/shared/pagadaPeroAbierta.ts': 'IGUAL: lo pagado que cubre la cuenta; el reverso la deja cancelada',
  'services/shared/puntosAlReembolsar.ts': 'IGUAL: su reverso quita los puntos que dio',
  'services/shared/saldoReabiertoAlReembolsar.ts':
    'IGUAL: el reverso del deshacer reabre el anticipo como cualquier abono devuelto (Codex c4 #1): un efectivo tardío no cierra la cuenta contándolo',
  'services/shared/setCajaDelAparato.ts': 'IGUAL: sólo efectivo del aparato',
  'services/shared/ticketTotals.ts': 'IGUAL: el anticipo es cobro de la venta en el ticket, como un abono',
  'services/shared/ventasDelTurno.ts': 'IGUAL: sólo cobros con turno; el anticipo nace sin turno',
  'services/superadmin/earnings.service.ts': 'IGUAL: sólo costos y cobros de pedidos en línea',
  'services/superadmin/paymentAnalytics.service.ts': 'IGUAL: parte de los costos de cobro; el anticipo no tiene costo',
  'services/superadmin/rateCorrection/rateCorrectionApply.ts': 'IGUAL: filtra un comercio y method no CASH',
  'services/superadmin/rateCorrection/rateCorrectionPreview.ts': 'IGUAL: filtra un comercio',
  'services/superadmin/settlementCalendar.superadmin.service.ts': 'IGUAL: filtra comercio no nulo y method no CASH',
  'services/tpv/angelpay-webhook.service.ts': 'IGUAL: empareja por llaves de AngelPay y comercio',
  'services/tpv/avisoDeCobroTardio.ts': 'IGUAL: importe por id; repetidos sólo con tarjeta',
  'services/tpv/avisoDelBancoComprobado.ts': 'IGUAL: sólo cobros con tarjeta del comercio',
  'services/tpv/avisoDelMotor.ts': 'IGUAL: busca el cobro por el folio del motor',
  'services/tpv/cuentasPorCobrar.service.ts':
    'IGUAL: lo que falta de cada cuenta en la lista de la terminal; el anticipo ya pagado lo baja',
  'services/tpv/devolucionDelMotor.ts': 'IGUAL: busca la venta con tarjeta del motor por su folio o su autorización',
  'services/tpv/blumon-webhook.service.ts': 'IGUAL: empareja por operación, referencia y comercio',
  'services/tpv/evidenciaPositivaSql.ts': 'IGUAL: sólo cobros con tarjeta de la solicitud',
  'services/tpv/historical-reports.service.ts': 'IGUAL: lo que se vendió, igual que el Resumen de la terminal (shift.tpv.service.ts)',
  'services/tpv/merchantRouting.service.ts': 'IGUAL: volumen por comercio; el anticipo no tiene comercio',
  'services/tpv/order.tpv.service.ts': 'IGUAL: lo pagado de la cuenta; el anticipo paga la venta',
  'services/tpv/payment.tpv.service.ts': 'IGUAL: saldo de la cuenta e historial paginado',
  'services/tpv/paymentEffects.service.ts': 'IGUAL: comisiona y premia; su reverso lo revierte',
  'services/tpv/registroRepetido.ts': 'IGUAL: sólo devoluciones con tarjeta; el reverso del anticipo es OTHER',
  'services/tpv/table.tpv.service.ts': 'IGUAL: lo que falta de cada cuenta en el plano; mismos números que «Ver cuenta»',
  'services/workOrders/abonar.service.ts': 'NO-SUMA: busca un abono por su llave, para no cobrarlo dos veces',
  'services/workOrders/contenido.ts': 'IGUAL: lo recibido de la cuenta de un encargo, que no nace de una reserva',
  'services/workOrders/cuenta.ts': 'IGUAL: lo que falta de la cuenta de un encargo; ninguna nace de una reserva, así que no lleva anticipo',
  'services/workOrders/devolver.service.ts': 'NO-SUMA: lee un abono de un encargo para regresarlo; ninguno nace de una reserva',
  'services/workOrders/dinero.ts': 'NO-SUMA: lista los movimientos de un encargo; las sumas las hace cuenta.ts',
  'services/workOrders/formasDeRegresar.ts': 'NO-SUMA: por dónde se puede regresar un abono de un encargo; no lee ninguna fila',
}

function archivosTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const ruta = path.join(dir, e.name)
    return e.isDirectory() ? archivosTs(ruta) : e.name.endsWith('.ts') ? [ruta] : []
  })
}

/** Sin imports, también los de varias líneas: un nombre importado no prueba que el archivo lo use. */
const sinImports = (codigo: string) => codigo.replace(/^\s*import\s+(type\s+)?[\w*{}\s,]+?\s+from\s+['"][^'"]+['"];?/gm, '')

describe('hz:fa9494ad:D14 — todo lector de cobros decide qué hace con «Pagado en línea»', () => {
  const archivos = archivosTs(SRC).map(ruta => ({
    rel: path.relative(SRC, ruta).split(path.sep).join('/'),
    codigo: sinImports(fs.readFileSync(ruta, 'utf8')),
  }))
  const detectados = archivos
    .filter(
      a =>
        LEE_COBROS.some(rx => rx.test(a.codigo)) ||
        (!DUEÑOS_DEL_MEDIO.some(d => a.rel.startsWith(d)) && TRATA_APARTE_AL_CAMBIO.test(a.codigo)),
    )
    .map(a => a.rel)
    .sort()

  it('la lista revisada es exactamente la de hoy (ni falta uno nuevo ni sobra uno que ya no lee cobros)', () => {
    expect(detectados).toEqual(Object.keys(LECTORES).sort())
  })

  const aparte = Object.entries(LECTORES).filter(([, d]) => d === APARTE)
  it.each(aparte)('%s nombra al anticipo en su código, no sólo en un import', rel => {
    expect(archivos.find(a => a.rel === rel)?.codigo).toMatch(NOMBRA_AL_ANTICIPO)
  })

  it('lo PENDIENTE se imprime para que nadie lo dé por hecho', () => {
    const pendientes = Object.entries(LECTORES).filter(([, d]) => d.startsWith('PENDIENTE:'))
    if (pendientes.length) console.warn(`«Pagado en línea» — pendientes:\n${pendientes.map(([r, d]) => `- ${r}: ${d}`).join('\n')}`)
    expect(pendientes.every(([r]) => detectados.includes(r))).toBe(true)
  })
})
