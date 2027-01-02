import { ANTICIPO_DE_LA_CITA, cerrarLigaViva } from '@/services/reservation/anticipoDelPersonal.service'
import { decirCuantosSonEnTx, juntarCuantosSonEnTx } from '@/services/reservation/cuantosSon'
import {
  esCuentaDeUnaLlegada,
  isReservationPrepaymentTenderKind,
  sinReversoDelAnticipo,
  MENSAJE_LA_RESERVA_TRAE_ANTICIPO,
  RESERVATION_PREPAYMENT_NEEDS_CHECK_IN,
  DEPOSIT_ALREADY_SETTLED,
  MENSAJE_LA_CITA_YA_SE_COBRO,
  MOTIVO_OTRO_COBRO_DE_LA_CITA,
  reservaTraeAnticipoPorAplicar,
} from '@/services/reservation/reservationPrepaymentPredicates'
import { corregirElTipoDeCobrar } from '../shared/ventaDeCobrar'
import { bloquearCuentaParaEditar, MENSAJE_CUENTA_JUNTADA, rechazarSiCuentaAnuladaEnTx } from '../shared/cuentaCancelada'
import { exigirQueNoSeaDeEncargo, NO_ESTA_EN_CURSO } from '../shared/cuentaDeEncargo'
import { declararVersionPropia } from '../shared/versionDeLaCuenta'
import { AlcanceDeHistorial, whereOrdenesVisibles } from '@/services/shared/alcanceDeHistorial'
import { etiquetaDeFicha } from '../../utils/etiquetaDeCuenta'
import { nombreDeLaClienta } from '../../utils/nombreDeLaClienta'
import { filtroPorFolio } from '@/services/shared/filtroPorFolio'
import { inventarioDelExtra, type InventarioDelExtra } from '@/services/inventory/inventarioDelExtra'
import type { ValesSoltados } from './areaTicketV7.mobile.service'
import { NO_ES_FOLIO_POR_PAGAR, type FolioCambiado } from '../online-ordering/constants'
import { publicarFolioCambiado } from '../online-ordering/traySocket'
import type { HttpEnvelope } from './http-operation.mobile.service'
import { prepareExchangeInTx, finishExchangeInTx, type ExchangeTxOutcome, type ExchangeTxEarly } from '../exchanges/exchangeTx'
import { ExchangeGenerationChanged, type ExchangeSettleTxInput } from '../exchanges/exchangeSettle'
import { ExchangeError } from '../exchanges/exchangeErrors'
import { rechazarLlaveDeCambio, WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO } from '../exchanges/exchangeMarks'
import { esLlaveDeRonda } from './llaveDeRonda'
import { candadoDeLaLlave, dejarloComoFiado, deOtroCliente, rechazarSiLaLlaveSeCerroEnTx, type DeOtroCliente } from './pagarDespuesLlave'
import type { ExchangeTxInput } from '../exchanges/exchange.service'
import { lockTableOrderScope, OrderTableTopologyChanged } from '@/services/shared/tableOrderLock'
import {
  ALIVE_ORDER_EXCLUDED_STATUSES,
  cuentaUnidaDeLaLlegada,
  errorDeCitaUnida,
  leerReservaDeHoy,
  rechazoPorLaCuentaDeLaCita,
  RESERVATION_ORDER_EXISTS,
  RESERVATION_ORDER_MERGED,
  tomarReservaDeHoy,
  UNICO_CUENTA_DE_LA_RESERVA,
} from '@/services/reservation/createOrderFromReservation'
import { citasYaPagadas, NO_ES_CITA_YA_PAGADA } from '@/services/reservation/loYaPagadoDeLaReserva'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import type { AutomaticServiceChargeCapture } from './service-charge.mobile.service'
/**
 * Mobile Order Service
 *
 * Order management for mobile apps (iOS, Android).
 * Creates orders with items for the dual-mode payment flow:
 * - Quick Payment (FastPayment): No order, just amount
 * - Order Payment: Create order first, then pay via TPV
 */

import { createHash } from 'crypto'
import cuid from 'cuid'
import { OrderSource, OrderType, PaymentFundsFlow, PaymentMethod, Prisma } from '@prisma/client'
import type { ContratoDePrecio, OrderStatus, OriginSystem, PaymentStatus, PaymentType } from '@prisma/client'
import socketManager from '../../communication/sockets'
import { SocketEventType } from '../../communication/sockets/types'
import logger from '../../config/logger'
import { taparLoEscrito } from '@/observability/contactosTapados'
import type { DejarHuella } from './sync.mobile.service'
import { desenlaceDeLaLlave } from './separarCuenta/desenlaceDeLaLlave'
import {
  COLUMNAS_DEL_ESPEJO,
  mudarDeCuentaEnTx,
  noRebajarDosVecesEnTx,
  recordarQueSeQuitoEnTx,
  renglonDelEspejo,
  sinDescuentosDeCuenta,
} from './separarCuenta/espejoDeUnRenglon'
import { huellaDeLaCuentaEnTx } from './separarCuenta/huellaDeLaCuenta'
import { exigirQueSePuedaSeparar, noSePuedeSeparar } from './separarCuenta/noSePuedeSeparar'
import { partesDeLosRenglones } from './separarCuenta/parteDelRenglon'
import { partirCargo, partirDescuento } from './separarCuenta/partirAplicacion'
import { baseDelCargo, cobrosQueNoVuelvenEnTx, SE_LEE_COMO_AUTOMATICO, seRetiraSolo } from '../shared/cargoPorRenglones'
import { exigirQueLaSeparacionCuadre, TOPE_DE_FILAS_AL_SEPARAR } from './separarCuenta/separacionCuadra'
import {
  adoptarSeparacionSinLlave,
  conRechazoEnSuReserva,
  llaveConOtrosProductos,
  respuestaGuardada,
  resultadoDeSeparar,
  tomarLlaveDeSeparar,
  type CerrarRechazo,
} from './separarCuenta/separarEnLaCola'
import { exigirSeparacionesRevisadasEnTx, juntarLoQueNoVioElCobro, SeSeparoLaCuenta } from './separarCuenta/juntarLoQueNoVio'
import {
  exigirQueNadaCambioEnTx,
  fundirPartesEnTx,
  laParejaSeparadaEnTx,
  partesQueSeJuntanEnTx,
  reglasDeSusSeparacionesEnTx,
  reponerLoDeAntesEnTx,
  SEPARACION_CON_ABONO,
  separadaDe,
  type PedidoDeUnir,
} from './separarCuenta/unirPartes'
import { anotarCobroEnCuentaJuntada, cuentaDeLoQueYaPaso, juntadaCon, SeJuntoLaCuenta } from '../shared/cuentaUnida'
import { leerCobradoDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { tasaDelRenglon } from '../fiscal/ivaDeOrden'
import AppError, {
  BadRequestError,
  ConflictError,
  DescuentoDeCuentaSinPermisoError,
  ForbiddenError,
  GerenteQueAutorizoNoActivoError,
  InternalServerError,
  NotFoundError,
  RegaloSinPermisoError,
  ServiceUnavailableError,
} from '../../errors/AppError'
import { operationHash } from '../../utils/operationHash'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import type { CustomerAttributionActor } from '../shared/customerAttributionPolicy'
import { assertCustomerAttributionUnderLock } from '../shared/ligaDeClienteEnVenta'
import { esSentenciaVencida } from '../shared/lockWait'
import { validateStaffVenue } from '../../utils/staff-venue.util'
import { anotarVendedorDeBajaEnTx, validarVendedor, type VendedorDeBaja } from '../shared/vendedorDadoDeBaja'
import { avisarQueCambioLaCuenta } from '../shared/avisoDeCuentaCambiada'
import { generateAndStoreReceipt } from '../dashboard/receipt.dashboard.service'
import { DESCUENTO_SOLO_CON_CODIGO, PREMIO_DE_OTRO_CLIENTE, getCustomerDiscounts } from '../dashboard/discountEngine.service'
import {
  resolveTenderForCharge,
  computeTenderCommission,
  normalizeTenderName,
  type ResolvedTenderCharge,
} from '../dashboard/tenderType.dashboard.service'
import { deliveryTenderLabel } from '../delivery-channels/core/deliveryTenderProvisioning.service'
import { avisarDineroDeRappi, type AvisoDeRappiEfectivo } from '../shared/avisoDeRappiEfectivo'
import { copiaQueCuadra, copiaSinProductos } from '../shared/lineasDelTicket'
import { tarjetaPorConfirmarParaGuardar } from '../moneyCases/ventaCobradaDosVeces'
import { cargosDeAppVigentes, NOMBRE_DEL_DESCUENTO_SELECT, nombreParaElCliente } from '../shared/ticketTotals'
import { importePorPesoDeLaPeticionCents } from '../shared/importePorPeso'
import { rechazarAccionDeCobroSobreRappiEnEfectivo } from '../shared/rappiEfectivoGuard'
import { assertCardOrderMoneyFrozenInTx, assertNotCardOnlineOrderInTx, assertNotFolioInTx } from '../online-ordering/card/guards'
import { despertarPasesTrasCommit, sellarToqueDePersonaAlAnularEnTx } from '../online-ordering/cortesiaDeFolio'
import { NO_RETENIDA_HASTA_LLEGADA } from '../online-ordering/alLlegar/visibilidad'
import { marcasDeRetenida, notaMientrasEspera, retenidaHastaSuHora } from '../online-ordering/salida/enEspera'
// Reuse the SAME helpers the TPV order/fast endpoints use so the mobile cash
// response carries an identical `digitalReceipt` shape — mobile and TPV never
// drift on how the receipt QR (accessKey + receiptUrl + autofactura) is built.
import {
  mapDigitalReceiptResponse,
  resolveAutofacturaAvailable,
  resolveTerminalIdFromSerial,
  type OrderInventoryWarning,
} from '../tpv/payment.tpv.service'
import {
  asegurarAvisoDeVentaApartada,
  enqueuePaymentCommissionInTx,
  enqueuePaymentEffect,
  enqueueRefundPaymentEffectsInTx,
} from '../tpv/paymentEffects.service'
import { agruparPorMotivo, motivoDelDescuento, type MotivoDeDescuento } from '../shared/motivoDelDescuento'
import {
  accionDeCortesia,
  filaDeAjustesDePrecio,
  filaDeCortesias,
  buildItemDiscountRow,
  calcularDescuentoExactoCents,
  calculateDiscountCents,
  calculateDiscountPesos,
  filaDeDescuentoDeCatalogoEnCuenta,
  filaDeDescuentoDeCuenta,
  validateDiscountActive,
  validateDiscountScopeForItem,
} from '../shared/discount.service'
import { descuentosBorrados, estadoDelDescuentoQuitado } from '../shared/descuentoBorrado'
import {
  anotarAutomaticosSinComprobarEnTx,
  AUTO_DISCOUNT_INVALIDO,
  conHoraDeLaVenta,
  decidirAutomaticos,
  desligarBorradosEnTx,
  filaDelAutomatico,
  grupoDelCliente,
  idsDeAutomaticos,
  loQueRecuerda,
  type AutoDiscountDelRenglon,
  type AutomaticoDelRenglon,
  type LoQueDiceElRenglon,
} from '../shared/decidirAutomatico'
import { rebajaDelAutomaticoCents } from '../shared/descuentoSoloEnLaCaja'
import { zonaDelNegocio } from '../exports/horaDelNegocio'
import {
  apartarUsoDeMesaEnTx,
  devolverUsoDeLaFilaQueSeQuitaEnTx,
  etiquetarFilaDelImporteLibreEnTx,
  sumarUsosDeVentaEnTx,
  tomarDescuentoEnTx,
  tomarFilas,
} from '../shared/usoDelDescuento'
import { moverLoEnviadoAlClienteEnTx, type Movidos } from '../shared/automaticosDelGrupoTx'
import { laMesaSinLoDeOtraClientaEnTx, reponerLoTapadoEnTx, tomarLaMesaEnTx } from '../shared/descuentoTapado'
import {
  anotarCortesiaEnTx,
  anotarEnvioEnTx,
  cortesiaYaDadaEnTx,
  DESCUENTO_YA_APLICADO,
  exigirAlgoPendienteEnTx,
  nadaPendiente,
  envioYaHechoEnTx,
  firmaDelManual,
  type DescuentoManualDeMesa,
} from '../shared/llaveDelDescuentoDeMesa'
import { apartarCupon, cuponDeLaVenta, ligarCupon, montoDelCupon, textoDeRechazoDeCupon } from '../shared/cuponDeLaVenta'
import { esRenglonDePaquete } from '../shared/baseSinPaquete'
import { CON_PAQUETE, baseSinPaqueteDeLaCuentaEnTx, libreSinPaquete } from '../shared/baseSinPaqueteTx'
import {
  aCentavos,
  basesDeLosPorcentajes,
  comoJson,
  esFilaDeValeV7,
  leerReparto,
  nuevoRepartoDeCuenta,
  porcentajeEnCentavos,
  repartirConTopes,
  seRecalculaComoPorcentajeDeCuenta,
} from '../shared/repartoDescuento'
import { descuentoComoLoCobroLaTpvVieja } from '../shared/descuentoDeTpvVieja'
import {
  conservarDescuentoHistorico,
  guardarLaMesaEnTx,
  revertirDescuentoDelRenglon,
  sincronizarRepartos,
  type ResultadoDeRecorte,
} from '../shared/repartoDescuentoTx'
import { applyPromotionToOrder, type PromotionSelection } from '../promotions/promotion.service'
import { assertVenueSalesEnabled } from '../venueSalesGuard'
import { assertVenueSalesEnabledInTx } from '../../utils/ventasApagadas'
import { avisarDineroEnSucursalSinVentas, declararSinVentaNuevaEnTx } from '../shared/dineroYaRecibido'
import { paymentCountsAsDrawerCash, TENDER_SEMANTICS_SELECT } from '../shared/tenderSemantics'
import { esChoqueDelUnico, turnoAbiertoDeLaCaja, type UnicoParcial } from '../shared/turnoDeCaja'
import {
  clienteYaLigadoALaVenta,
  esChoqueDeUnico,
  etiquetaDeReintento,
  motivoDeReintentoDeLiga,
  asegurarCambioDeClienteBajoCandado,
  esVentaYaCobrada,
} from '../shared/ligaDeClienteEnVenta'
import {
  assertNoLiveTerminalCharge,
  assertOrderCancellableUnderLock,
  avisarOrdenCancelada,
  devolverCanjesDeVentaAnuladaEnTx,
  rechazarCancelacionLocalDeRappi,
  type OrderCancelGuardOptions,
} from '../shared/orderCancelGuard'
import { combinarContratos } from '../fiscal/contratoDePrecio'
import {
  CAMBIO_DE_CLIENTA_CON_ABONO,
  DESCUENTO_DEL_CLIENTE_SIN_AUTORIZACION,
  TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO,
  descuentoDeOtraClientaWhere,
  textoDelDescuentoSinPermiso,
} from '../shared/descuentoDelCliente.service'
import {
  AutorizacionNoSirveError,
  cubreElImporte,
  exigirPinDeOperacionEnTx,
  leerAutorizacionDelDescuentoConTope,
  membresiasVivasEnTx,
  reclamarPinDeCuentaEnTx,
  type AutorizacionAtada,
  type ReclamoDelPinDeCuenta,
  type ValorDelPin,
} from './permission-override.mobile.service'
import { llaveDeLaCuentaConSaldo } from './llaveDeLaCuentaConSaldo'
import { membresiaDeQuienLlama } from '../tpv/discount.tpv.service'
import { comensalesParaLaApp, FICHA_SOLO_SE_ABRE, nombreDeFicha, rechazarSiEsFicha, rechazarUnionDePosViejo } from '../tpv/fichas.service'
import { exigirLugarEsperado, juzgarFalloDelCandado, type EsperadoDeAnular } from '../shared/lugarEsperado'
import {
  apartarClientesDelFiado,
  clienteDelFiado,
  combinarPayLater,
  duenoDeLaCuenta,
  exigirClientesApartados,
  exigirUnSoloCliente,
  metodoNormalizado,
  seCocinaConElPrimerPago,
} from '../shared/porCobrar'
import {
  ORDER_LOCK_WAIT_BUDGET,
  claimShiftForCapturedPayment,
  marcaDeCajaDeLaVenta,
  guardarLaCajaDelCobroEnTx,
  marcasDeLaVenta,
  marcasDeVentaApartada,
  turnoDeLaOrdenQueNace,
  ventaDeLaColaEnTx,
  entradaDelClaim,
  lockExistingOrderForPayment,
  recordPendingPaymentShiftReconciliation,
  resolvePaymentShiftReconciliationEnabled,
  type CapturedPaymentChannel,
  ventaDeEncargoEnSuTurnoTx,
} from '../shared/paymentShiftClaim'
import { avisarVentaSinRed, type AvisoVentaSinRed, type DatosDelAviso } from './avisoDeVentaSinRed'
import { faltasDeLosExtrasDeLaVenta, marcarExtrasFueraDeReglaEnTx } from '../menus/extrasDeLaVenta'
// La aritmética canónica del saldo: UNA sola definición de "cuánto se lleva
// pagado y cuánto falta" para los cuatro caminos de cobro. Se extrajo de este
// mismo archivo; volver a llamarla es lo que impide que se separen otra vez.
import {
  claseDeEstado,
  computeOrderBalance,
  PAGO_PARA_SALDO_SELECT,
  saldoDeCobroDeReparto,
  saldoPorCobrar,
  esVentaCerrada,
  estadoDeCobroAlRecibirDinero,
  estadoParaCalcular,
  hayDineroQueSeGuarda,
  impuestoQueSeCobraAparte,
  summarizeRefunds,
  type RefundState,
} from '../shared/orderBalance'
import {
  ajusteEfectivoCents,
  efectivoFisicoCents,
  esRedondeoValido,
  redondearEfectivo,
  type CashRoundingModeTS,
} from '../shared/redondeoDeEfectivo'
import { avisarEfectivoConTarjetaEnDuda } from '../shared/avisoDeEfectivoConTarjetaEnDuda'
import { avisarSobrepago } from '../shared/avisoDeSobrepago'
import { rechazarSiEsImportada } from '../shared/ordenImportada'
import { rechazarSiLaCuentaTieneVales, rechazarSiQuitaUnDescuentoDeVale } from '../shared/cuentaConVales'
import { rechazarSiAlgunoTieneTope } from '../shared/descuentoConTopeEnVales'
import { traeVales } from '../shared/renglonDeVale'
import { desactivarSobresPendientesDeCuentaEnTx, esCuentaDeTarjetasEnTx, rechazarSiEsCuentaDeTarjetas } from '../giftCards/cuentaDeTarjetas'
import {
  canjearSobresEnTx,
  lockGiftCardsForUpdate,
  rechazarSiRegresaASobreDesactivado,
  revertirCanjeEnTx,
  saldoUsable,
  sobresDelCanje,
  type LockedGiftCard,
} from '../giftCards/giftCardLedger'
import { alQuedarPagadaEnTx } from '../creditPacks/entregaDelFolio'
import { resolverPrueba, sobreDeLaPrueba, type PruebaDePosesion, type PruebaResuelta } from '../giftCards/giftCardProof'
import { cerrarLlaveDeCobro, rechazoSellado, sellarSiEsDefinitivo, tomarLlaveDeCobro } from '../giftCards/giftCardPayKey'
import { GiftCardError } from '../giftCards/giftCardErrors'
import { MAX_SOBRES_POR_CUENTA, formatoPesos } from '../giftCards/giftCardLimits'
import { ensureGiftCardTender, isGiftCardTenderKind, resolveGiftCardTenderForChargeInTx } from '../giftCards/giftCardTender'
import { WHERE_RENGLON_DE_TARJETA } from '../giftCards/giftCardMarks'
import { tieneRenglonDeTarjeta } from '../giftCards/giftCardPredicados'
import { RECIBO_CANONICO } from '../shared/reciboCanonico'
import { MAX_TERMINAL_PAYMENT_CENTS } from '../shared/inputCaps'
import type { SaleStampOutcome } from '../shared/loyaltyOnLateCustomer'
import type { CalculoDelPremio, OpcionesDelCanje, OrigenDelCanje, StampRewardCanjeado } from '../wallet/redeemStampReward.service'
import { textoDeFaltantes, tieneVariasPartes, type ParteDelPremio, type ParteSinUsar } from '../wallet/partesDelPremio'
import { STAMP_COMBO_ONE_PAYMENT } from '../wallet/ventaConCombo'
import {
  CobroYaRegistrado,
  MesaAjenaSoloRecuperacion,
  assertLlaveEsEsteCobro,
  cierreAutomaticoPermitido,
  esCobroCompletadoDeLaOrden,
  esCobroNuevo,
  notarDineroEnFolioCerradoEnTx,
  reabrirSiRecibeDinero,
  rechazarCobroNuevoSobreCancelada,
  salirSiLaLlaveYaTienePago,
  CATEGORIA_DINERO_DE_CITA_CON_CUENTA,
  CATEGORIA_DINERO_DE_CITA_CON_OTRAS_PERSONAS,
} from '../shared/cuentaCancelada'
import { consultarCocina, debeMarcarCocina, assertPreparationAuthoringAccess } from '../kds/kitchenDisplayStations'
import { notasDeLasPartes } from '../kds/kdsModifierLabels'
import {
  armarComandasTrasCommit,
  cuentasDeSusComandas,
  ponerComandasConSuCuenta,
  retirarComandasDeVentaAnulada,
} from '../kds/kitchenTicketAuthoring.service'
import { parseServiceCourseSnapshot, legacyCourseForSnapshot, type ServiceCourseSnapshot } from '../service-courses/serviceCourseContract'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import {
  CODIGO_PRECIO_CAMBIADO,
  cambiosDeOrdenExistente,
  decidirPrecios,
  horaDeLaVenta,
  precioMostradoValido,
  rastroDePreciosRespetados,
  seVendioPorPeso,
  type CambioDePrecio,
  type PrecioRespetado,
} from './precioQueVioElCliente'
import { capturadaAntesDeLlegar, conHoraRealDelAparato, horaRealDelAparato, llegadaDeLaPeticion } from '../shared/horaRealDelAparato'
import { cajaDelCobroDeLaPeticion, prepararCajaDelCobro } from '../shared/cajaDelCobro'
import { cajaDelPago } from '../shared/cajaDelAparato'
import { conNombreDelCobro, nombreDelPago } from '../shared/nombreDelPago'
import { fichaVigenteEnTx, idVigente } from '../customer/fichaVigente'
import { CUENTA_YA_POR_PUESTO } from './yaEstabaHecho'
import {
  CUENTA_CON_ABONO,
  CUENTA_CON_ABONO_SIN_DESCUENTOS,
  CUENTA_CON_ABONO_SIN_QUITAR_DESCUENTO,
  CUENTA_CON_COBRO_SIN_DIVIDIR,
  CUENTA_DEVUELTA_SIN_QUITAR_DESCUENTO,
  abonoDeLaCuentaEnTx,
  alBajarElTotalEnTx,
  cabeceraConPago,
  propinaCobradaEnTx,
  rechazarSiHayCobroEnLaTerminal,
  textoDeCuentaConAbono,
  totalSinPropinaDeLaCabecera,
} from '../shared/cuentaConAbono'

/**
 * «Cobrar sin red» (S6): una venta de la cola de una TERMINAL que sube más de estos minutos después de cobrarse no manda comanda a
 * la cocina (el mostrador ya la entregó). Perilla del servidor.
 */
export const MINUTOS_PARA_COMANDA_DE_LA_COLA = 10

/** El serial del token de la terminal → su `terminalId` en ESTE negocio (la misma búsqueda que `/tpv`), o `null`. */
const terminalDelToken = (venueId: string, serial: string | null | undefined) =>
  serial ? resolveTerminalIdFromSerial(venueId, serial) : Promise.resolve(null)

const TREINTA_DIAS_MS = 30 * 86_400_000

/**
 * Cuánto tiempo pasó entre la venta y su llegada, SÓLO si la terminal lo midió con su reloj monótono (`edadDeLaVentaMs` válido).
 * 🔴 Codex servidor r1 #8: sin ese dato (tras reiniciar el aparato no lo hay) no se adivina con el reloj de pared (`createdAtLocal`):
 * uno atrasado hacía parecer vieja una venta de hace un minuto y su comanda no llegaba a cocina. Sin edad confiable cuenta la llegada
 * (§4.D): la comanda sale como hoy, porque perder la de una venta reciente es peor que mandar la de una vieja.
 */
function edadConfiableDeLaVenta(edadDeLaVentaMs: unknown): number | null {
  const e = edadDeLaVentaMs
  return typeof e === 'number' && Number.isFinite(e) && e >= 0 && e <= TREINTA_DIAS_MS ? e : null
}

// MARK: - Types

export interface CreateOrderItemInput extends LoQueDiceElRenglon {
  serviceCourse?: ServiceCourseSnapshot | null
  externalId?: string | null
  // Product items set productId; custom items (e.g. "Otro importe") set name + unitPrice.
  productId?: string | null
  name?: string | null
  unitPrice?: number | null // cents — only used for custom items
  quantity: number
  notes?: string | null
  modifierIds?: string[]
  /**
   * D40: la nota de cada parte del renglón, `{ modifierId: nota }` (todas las veces de esa opción llevan la misma). Opcional: las
   * apps viejas no la mandan y lo que no cuadre se ignora (`notasDeLasPartes`), nunca un 400.
   */
  modifierNotes?: Record<string, unknown> | null
  /** Item/category-scoped Discount row id, mirroring TPV's `itemDiscountId`
   *  (order.tpv.service.ts). Validated the same way: must exist, belong to
   *  this venue, and be currently active/within its validity window. */
  discountId?: string | null
  /** D27: el código del gerente para el descuento que la caja puso A MANO en este renglón (`juzgarDescuentosDeRenglonEnTx`). */
  autorizacionDelDescuento?: string | null
  /** D27: la caja dice que este descuento lo trajo una sugerencia de «¿Algo más?» que se aceptó, no una persona. */
  descuentoSugerido?: boolean
  /**
   * hz:3d4be3d8:D3: el descuento que la caja puso SOLA en este renglón, con la regla que firmó el SERVIDOR (`decidirAutomatico.ts`). Sólo
   * cuenta en un producto sin otra rebaja (`discountId`, cortesía, «Ajuste de precio», promoción): si la hay, manda la otra.
   */
  autoDiscount?: AutoDiscountDelRenglon | null
  isCortesia?: boolean
  cortesiaReason?: string | null
  /** Venta por peso: kilos pesados (0.001–99.999) — REQUIRED when the product
   *  has soldByWeight=true (quantity must be 1), REJECTED otherwise. The server
   *  computes total = round(product.price × weightQuantity, 2); the client
   *  never dictates the price. Spec: 2026-07-18-venta-por-peso-bascula.md */
  weightQuantity?: number | null
  /**
   * «Se cobra el precio que vio el cliente»: `unitPrice` de catálogo con que la tablet agregó la línea, en centavos enteros
   * (sin extras; por kg en venta por peso). Sólo cuenta en la creación de mostrador; basura ⇒ se ignora, nunca un 400.
   */
  displayedUnitPrice?: number | null
  /** El `catalogAt` del catálogo con que se agregó ESTA línea, tal cual lo dio el servidor. */
  catalogAt?: string | null
  /**
   * El precio de cada extra de la línea que mostró la tablet: `{ [modifierId]: centavos enteros ≥ 0 }`, por unidad. Sólo
   * cuenta si la línea trae `catalogAt`; cada extra se decide con la misma regla que el producto. Basura ⇒ se ignora.
   */
  displayedModifierPrices?: Record<string, number> | null
  /**
   * «Ajuste de precio» (D12): el precio que la caja escribió a mano para ESTE producto, en centavos enteros por unidad (por kg
   * en venta por peso), SIN extras. Sólo cuenta en la creación de mostrador, en renglones con `productId` y sin cortesía. El
   * servidor lo guarda como descuento del renglón (`discountAmount` + una fila «Ajuste de precio»). Basura (misma validación
   * que `displayedUnitPrice`) o un ajuste que no baja el precio decidido por el servidor ⇒ se ignora, nunca un 400.
   */
  adjustedUnitPrice?: number | null
  /**
   * 🔴 D7 v16 (hz:ca384958:D7): lo que el cliente vio que cuesta ESTE renglón ya con su descuento (centavos enteros, sin el premio ni el
   * descuento de cuenta). Sólo cuenta junto con `stampRewardExpectedTotal` (venta con premio que se revisa): un renglón que el SERVIDOR
   * valora distinto rechaza la venta con el 409 `ORDER_TOTAL_CHANGED` aunque la suma cuadre. Basura ⇒ se ignora, nunca un 400.
   */
  displayedLineTotal?: number | null
  /**
   * Encargo f998c8: el motivo que eligió la caja para el descuento de ESTE renglón (el de catálogo y/o su «Ajuste de precio»), y un
   * comentario libre. Opcionales; se recortan y se copian como texto a la fila del descuento. Nunca rechazan una venta.
   */
  discountReason?: string | null
  discountReasonComment?: string | null
  /**
   * Promoción tocada en el POS. OPCIONAL y sin precios: lleva QUÉ promoción y
   * QUÉ eligió la persona; la aritmética la hace el server (mismo contrato que
   * `items[].promotionRef` del reducer de ADD_ITEMS — deben permanecer iguales,
   * un nombre distinto entre los dos caminos falla en silencio).
   */
  promotionRef?: {
    promotionId: string
    promotionInstanceId: string
    selections: PromotionSelection[]
    /** hz:afea9bc6:D8: cuándo se agregó a la venta (ISO, reloj del aparato). Si entonces valía, conserva su precio. Basura ⇒ se ignora. */
    addedAt?: string
  }
}

export interface CreateOrderInput {
  items: CreateOrderItemInput[]
  staffId: string
  /** Server-owned: permiso y actor de la sesión, nunca del body ni del vendedor elegido. */
  canCompItems?: boolean
  performedBy?: string
  /** D13 (server-owned): la sesión del token. Una venta de la cola con un vendedor dado de baja queda a su nombre. */
  sesionStaffId?: string
  /** hz:20d9a92c:D1: quién tenía la sesión en la caja al cobrar una venta de la cola. Lo dice el aparato: sólo para «Lo aplicó», nunca para permisos. */
  operadorId?: string
  /** hz:e0b12f00:D2 (server-owned): la membresía de quien autorizó el descuento de cuenta que regala (el gerente del PIN o quien llama). */
  regaloAutorizadoPor?: string
  /**
   * hz:e0b12f00:D2: la app pide el PIN de gerente ANTES de mandar un descuento de cuenta que regala (ANDROID/WINDOWS nuevos). Sólo a
   * ella se le exige `orders:comp` en línea; sin la marca (app vieja, iOS) o desde una cola, la venta se registra con bitácora y aviso.
   * Como `stampRewardAware`: una marca de capacidad del cuerpo, porque WINDOWS no manda el número de compilación de Play.
   */
  cortesiaDeCuentaConPin?: boolean
  /**
   * D27 (hz:2d85d6fc:D27): «esta caja pide el código del gerente al poner un descuento a un producto». Sólo con ella se rechaza en línea uno
   * sin permiso ni código; una caja sin actualizar entra y queda marcada (`DESCUENTO_SIN_PERMISO`).
   */
  descuentoDeRenglonConPin?: boolean
  orderType?: 'DINE_IN' | 'TAKEOUT' | 'DELIVERY' | 'PICKUP'
  source?: 'AVOQADO_IOS' | 'AVOQADO_ANDROID' | 'TPV' | 'KIOSK' | 'QR' | 'WEB' | 'APP' | 'PHONE' | 'POS'
  tableId?: string | null
  customerId?: string | null
  /** «Pagar después» elegido por el cajero (true), cobro del momento (false) o no se sabe (null). Ver `shared/porCobrar.ts`. */
  payLater?: boolean | null
  customerName?: string | null
  customerPhone?: string | null
  specialRequests?: string | null
  discount?: number // cents
  /**
   * Descuento de catálogo de la CUENTA, como `orderDiscountId` de `/tpv/with-items`: se calcula sobre lo que queda tras los
   * descuentos de artículo y las cortesías, y con él `discount` no se suma (en `/tpv` sólo repetía ese mismo importe).
   * Todavía no se combina con promociones (400).
   */
  orderDiscountId?: string | null
  /** Encargo f998c8: el motivo (y comentario) del descuento de la CUENTA. Opcionales; nunca rechazan una venta. */
  orderDiscountReason?: string | null
  orderDiscountReasonComment?: string | null
  /**
   * D5: el cupón que la caja validó. En línea el servidor lo revalida y calcula (el `discount` de la app no manda); una venta de la
   * cola «ya ocurrió» y nunca se rechaza por él: las apps no encolan ventas con cupón, y si llega una, su `discount` queda como libre.
   */
  couponCode?: string | null
  /**
   * Descuento del cliente (fase 2, spec B4-B9): `discount` ES el descuento del cliente (mismo monto) y esto es su etiqueta. El servidor
   * no lo recalcula ni compara tarifas para admitirlo; lo acota la autorización: `descuentoConPermisoPropio` o un
   * `autorizacionDelDescuento` del cliente y el descuento con tope ≥ `montoCents`. Igual en línea y en la cola.
   */
  descuentoDelCliente?: { discountId: string; montoCents: number } | null
  /**
   * Server-owned: la SESIÓN tiene `discounts:apply` en este negocio (lo comprobó el controlador o el guard de ESTE request). Nunca del
   * cuerpo. Lo leen el descuento del cliente y, D6 · B, el juez del descuento de cuenta del escritor (`juzgarDescuentoDeCuentaEnTx`).
   */
  descuentoConPermisoPropio?: boolean
  /**
   * D4 (server-owned): la sesión puede aplicar un % o fijo con «Requiere aprobación»: tiene `tpv-orders:discount` (`{}`) o la
   * aprobó un gerente con su PIN (`porPin`, su membresía). Sólo lo pone la ruta (`aprobacionDelDescuento(req)`); nunca del cuerpo.
   */
  aprobacionDelDescuento?: { porPin?: string }
  /**
   * D6 (server-owned, nunca del cuerpo): la membresía del gerente cuyo PIN por encabezado (`X-Permission-Override`) dio
   * `discounts:apply` en ESTE request (lo gastó `checkPermission` en la ruta o en `conPermisoDelDescuentoDeCuenta`).
   */
  descuentoDeCuentaAutorizadoPor?: string
  /**
   * D4: la etiqueta del descuento de CUENTA del catálogo que la caja manda como importe libre (`discount`). No cambia el dinero:
   * sólo hace que se revise su aprobación y que la fila guarde quién la dio.
   */
  descuentoDeCatalogoId?: string | null
  /**
   * El token del PIN de gerente que autoriza un descuento, del CUERPO (no del `X-Permission-Override`). El del cliente se lee sin
   * gastar (atado a su tope); el de un descuento de cuenta (D6) lo gasta la venta que lo aplica (`reclamarPinDeCuentaEnTx`).
   */
  autorizacionDelDescuento?: string | null
  /** D21: el carrito de la caja que pidió el PIN del descuento de cuenta (`descuento-venta:…:<carrito>:…`). Sólo lo mandan las cajas nuevas. */
  ventaDelDescuento?: string
  /** D21: el subtotal BRUTO que vio la caja (centavos, el `subtotal` del cuerpo). Sólo mide si el % del PIN cubre el importe libre. */
  subtotalDeLaCaja?: number
  tip?: number // cents
  note?: string | null
  splitType?: string | null
  /** Links the sale to a class/appointment reservation (walk-in flow).
   *  Validated against the venue before use; ignored if it doesn't belong. */
  reservationId?: string | null
  /**
   * hz:539f3754:D1 (aditivo): con cuántas personas se armó el carrito de esa reserva. Si la reserva ya dice otras y el carrito no se
   * ajustó, la venta no nace (en la cola entra y abre un caso de dinero). Sin él (apps viejas) no se revisa.
   */
  personasDeLaCita?: number | null
  /** Client-generated idempotency key for offline retries. Mirrors the TPV
   *  pattern (order.tpv.service.ts createOrder): a repeated venueId+externalId
   *  returns the existing order instead of creating a duplicate. */
  externalId?: string | null
  /**
   * Premio de cartilla de sellos a aplicar EN LA CREACIÓN.
   *
   * 🔴 Va aquí y no en una segunda llamada porque el punto de venta cobra el total
   * que devuelve el servidor: si el descuento llegara después, quedaría una ventana
   * con la cuenta al total completo y el cliente podría pagar de más.
   *
   * Aditivo y opcional: sin él, el cuerpo y la respuesta quedan idénticos.
   */
  stampRewardId?: string | null
  /**
   * Cuánto descontó la caja por el premio al COBRAR (centavos). Si el servidor no lo
   * aplica o lo aplica por otro monto, queda en la bitácora: pasa al reconectar una
   * venta cobrada sin red, y la cuenta quedaría debiendo la diferencia en silencio.
   * Con `stampRewardPartsAware: true` además lo EXIGE el canje (Codex código r1 · H2): otro monto ⇒ el premio no se aplica y la caja
   * recibe `STAMP_REWARD_AMOUNT_CHANGED` con el monto nuevo.
   */
  stampRewardExpectedDiscount?: number | null
  /**
   * D7 B (hz:ca384958:D7): el total que vio el cliente (centavos, la venta ENTERA, sin propina). Con premio y en línea, el canje va en
   * la MISMA transacción que crea la venta y, si lo que falta cobrar no es igual al centavo, se deshace todo y sale 409
   * `ORDER_TOTAL_CHANGED` con los números nuevos (`canjearYRevisarTotalEnTx`). Sin el campo (cajas de hoy), como siempre.
   */
  stampRewardExpectedTotal?: number | null
  /**
   * Tarjeta de sellos fase 1: «esta caja estima el premio con su PARTE» (ANDROID nueva). Sin la marca, el canje calcula como hoy
   * («lo más caro de la cuenta»), que es lo que estimó la caja vieja: los dos dan el mismo número. Sólo el `true` literal.
   */
  stampRewardPartsAware?: boolean
  /**
   * S4 (hz:ca384958:D3): «esta caja sabe canjear un premio combo». Sin la marca (sólo el `true` literal), un combo no se canjea y la
   * venta nace sin él (`STAMP_REWARD_UPDATE_APP`).
   */
  stampRewardComboAware?: boolean
  /**
   * S4: la generación del premio que escaneó la caja (`version` del escaneo, su `createdAt` en ISO). La caja la manda sólo al canjear
   * un combo; si viene, el premio de HOY tiene que ser ese combo, o `STAMP_REWARD_CHANGED`.
   */
  stampRewardVersion?: string
  /**
   * S4: el método de cobro del momento, normalizado por el controlador (`metodoNormalizado`): `CASH`, `CARD` o null (fiado, nada o un
   * texto desconocido). Un combo sólo se canjea con uno de los dos.
   */
  metodoDePago?: 'CASH' | 'CARD' | null
  /**
   * S4: con un combo y `CASH`, lo que recibió la caja (centavos enteros) y su modo de redondeo. Si no alcanza `min(T, T + r)` con
   * `T` = lo que se debe + la propina, 409 `STAMP_COMBO_CASH_SHORT` y la venta no nace. Sin el campo, el combo no se canjea en efectivo.
   */
  stampRewardCash?: { receivedCents: number; tipCents: number; roundingMode?: CashRoundingModeTS | null }
  /**
   * S5 (hz:ca384958:D3, «Usar sin …»): las partes del combo que la clienta deja. `'INVALIDA'`: la caja mandó una forma mala (lo decide
   * `leerVentaDeMostrador`); el premio no se aplica y la venta sigue. Sin el campo, el combo completo.
   */
  stampRewardSkipParts?: ParteSinUsar[] | 'INVALIDA'
  /** Cola sin red / reserva del efectivo: «la venta ya ocurrió». Nunca recibe el 409 de precio cambiado. */
  isOfflineReplay?: boolean
  /**
   * D2 · B (server-owned: sólo con el token de una TERMINAL): la TPV 2.14.0–2.16.1 truncó el % de catálogo y no conocía el tope. En su
   * venta sin red (`source: 'TPV'` + `isOfflineReplay`) se registra lo que cobró (`descuentoComoLoCobroLaTpvVieja`) si su versión lo dice
   * (`truncaPorVersion`) o si el total que cobró (`totalCents`, del cuerpo) es el truncado y no el exacto: una venta guardada por la 2.16.1
   * puede subir ya actualizada a 2.16.2 (Codex r2 #2).
   */
  ventaDeTerminal?: { truncaPorVersion: boolean; totalCents: number | null }
  /**
   * D652 (server-owned: sólo con el token de una TERMINAL y `isOfflineReplay`): la TPV 2.14.0–2.16.1 cobró sin red con un cupón que no
   * sabe identificar (`orderDiscountId: ""`). La venta entra a precio lleno, el cobro se registra tal cual y la cuenta queda debiendo
   * la diferencia (founder, 13-nov: «por cobrar»). `totalCents` es lo que cobró la terminal (del cuerpo, > 0), sólo para el aviso.
   */
  cuponSinIdentificar?: { totalCents: number }
  /** Epoch ms del aparato al CAPTURAR la venta (número o texto de dígitos); sólo cuenta con `isOfflineReplay`. */
  createdAtLocal?: number | string | null
  /**
   * «Cobrar sin red» (D4): el turno en que se VENDIÓ, sólo de la cola de la terminal. Si ya no es el vivo, la orden nace SIN
   * turno (nunca en el nuevo); si lo es, o no viene, como hoy. Nunca se estampa: sólo puede quitar el turno.
   */
  shiftIdDeLaVenta?: string | null
  /** S3: la caja que el POS tenía abierta al vender (sólo en un replay de la cola). El servicio la convierte en el turno de la venta. */
  cashDrawerSessionId?: string | null
  /** Máquina de efectivo (server-owned, nunca del cuerpo): la venta nace sin turno, por conciliar (`ventaDeLaColaEnTx`). */
  turnoPorConciliar?: boolean
  /** Máquina de efectivo (server-owned, Codex r1 #11): `shiftIdDeLaVenta` lo validó el servidor; se respeta aunque desaparezca. */
  turnoDelServidor?: boolean
  /**
   * «Cobrar sin red» (S6): el serial de la terminal del TOKEN (`authContext.terminalSerialNumber`, nunca del body). Si es de una
   * terminal de este negocio, la orden lleva su `terminalId` y la fuente `TPV`, como `/tpv`; si no, como hoy.
   */
  terminalSerialNumber?: string | null
}

export interface CreatedOrderResponse {
  /**
   * Líneas que se cobraron a un precio distinto del que mostró la tablet (por `externalId` de línea). Ausente si ninguna.
   * También en los reintentos, reconstruido de la orden guardada.
   */
  priceChanges?: CambioDePrecio[]
  /**
   * Qué pasó con el premio, si venía uno. Ausente cuando no venía.
   *
   * 🔴 Se devuelve aunque NO se haya aplicado: el cajero tiene que poder ver por qué
   * el cliente no recibió su descuento, en vez de descubrirlo cuando reclame.
   */
  stampReward?: StampRewardOnOrderResult
  id: string
  orderNumber: string
  /** Sólo al reintentar una venta que ya existía y que debe OTRO cliente que el mandado ahora (hz:f240839f:D14). */
  otherCustomer?: DeOtroCliente
  /** Sólo al volver como «Pagar después» una venta que ya existía (hz:ec8ddb18:D3): ver `ComoQuedoElFiado`. */
  saleTotal?: number
  payLater?: boolean
  juntadaCon?: { orderId: string; orderNumber: string }
  status: string
  paymentStatus: string
  subtotal: number
  taxAmount: number
  discountAmount: number
  total: number
  items: Array<{
    id: string
    externalId?: string | null
    isCortesia?: boolean
    cortesiaReason?: string | null
    productId: string | null
    productName: string | null
    quantity: number
    unitPrice: number
    total: number
    discountAmount: number
    appliedDiscountId: string | null
    /** Ata la línea a la promoción que la creó. null = línea normal. */
    orderPromotionId: string | null
    modifiers: Array<{
      id: string
      name: string
      price: number
      /** D40: la nota de esta parte; sólo viene si la tiene. */
      notes?: string
    }>
  }>
  /** Promociones vendidas en esta orden — el POS las usa para agrupar sus
   *  líneas y etiquetarlas (p.ej. "Combo del día"). El nombre sale del
   *  SNAPSHOT (lo que se cobró), nunca de la promoción viva, que pudo
   *  editarse después. netCents/discountCents son centavos internos del
   *  contrato — se exponen tal cual, no en pesos. */
  promotions: Array<{
    id: string
    instanceId: string
    name: string
    netCents: number
    discountCents: number
    needsReview: boolean
  }>
  createdAt: Date
}

// MARK: - Helper Functions

function customerDisplayName(customer: {
  firstName?: string | null
  lastName?: string | null
  email?: string | null
  phone?: string | null
}): string | null {
  const fullName = `${customer.firstName || ''} ${customer.lastName || ''}`.trim()
  return fullName || customer.email || customer.phone || null
}

/**
 * Helper function to flatten OrderItemModifier structure for mobile compatibility
 */
function flattenOrderModifiers(order: any): any {
  if (!order) return order

  return {
    ...order,
    ...(order.covers === 0 ? { covers: null } : {}), // «Sin comensales» (`comensalesParaLaApp`)
    items:
      order.items?.map((item: any) => ({
        ...item,
        modifiers:
          item.modifiers?.map((om: any) => ({
            id: om.modifier?.id || om.id,
            name: om.modifier?.name || om.name,
            // Lo COBRADO (guardado en la línea), no el precio vivo del extra: pudo cambiar, o cobrarse el que vio el cliente.
            price: Number(om.price ?? om.modifier?.price ?? 0),
            // D40: la nota de esta parte, sólo si la tiene (sin nota la respuesta queda idéntica a la de antes).
            ...(om.notes ? { notes: om.notes } : {}),
          })) || [],
      })) || [],
  }
}

// MARK: - List Orders Types

export interface ListOrdersInput {
  page: number
  pageSize: number
  search?: string
  status?: string // comma-separated: "COMPLETED,CONFIRMED"
  paymentStatus?: string
  /** «Ver el historial de ventas de todo el equipo»: sin él, lo que aún debe de todos y, del historial, sólo lo propio. */
  alcance?: AlcanceDeHistorial
  /** La caja conoce las pagadas que se preparan al llegar (`pideLosPagados`). Sin esto no recibe las que nunca llegaron. */
  pagadosAlLlegar?: boolean
}

export interface OrderSummaryResponse {
  id: string
  orderNumber: string
  status: string
  paymentStatus: string
  type: string
  source: string
  subtotal: number
  taxAmount: number
  discountAmount: number
  total: number
  itemCount: number
  staffName: string | null
  /** El nombre escrito en la cuenta o el de su cliente. */
  customerName: string | null
  /** hz:15ec4b14:D20 (aditivo): la hora de la cita que abrió la cuenta; null si no es de una cita. */
  citaAt?: Date | null
  /** Aditivo: esa hora es la de una clase (la caja le dice «reserva», no «cita»). */
  citaDeClase?: true
  /** hz:15ec4b14:D22 (aditivo): la cita que su paquete ya pagó. No hay nada que cobrar ni que cerrar. */
  pagadaConPaquete?: true
  createdAt: Date
  /**
   * ADITIVO — el carril del reembolso (founder, 2026-08-18). Una venta devuelta
   * queda CERRADA y MARCADA: el saldo ya no se reabre, así que sin esto se ve
   * idéntica a una cobrada. Espejo de `Payment.refundStatus` de Toast.
   */
  refundState: RefundState
  /** Lo devuelto, en PESOS y POSITIVO. 0 cuando no hay reembolsos. */
  refundedAmount: number
  /** 1b S-1 (aditivo): algún renglón es de tarjeta de regalo. Las apps deciden por esto, nunca por el texto del renglón. */
  esCuentaDeTarjetas?: boolean
  /** 1b Q27 (aditivo): cobros con saldo vivos (COMPLETED, no REFUND, del tender de regalo); 0 si la cuenta está CANCELLED. */
  cobrosConSaldo?: number
  /** Permisos 4e-2 (aditivo): importe + propina de esos mismos cobros, en CENTAVOS; el tope del PIN de «Regresar el saldo». */
  saldoConTarjetasCents?: number
  /** 1b Q49 (aditivo): la cuenta tiene mesa (`tableId`). `Order.type` no sirve: su default es DINE_IN también en mostrador. */
  esDeMesa?: boolean
  /** D12, aditivo: lo que falta, en CENTAVOS (≥ 0), la misma cuenta que `preBillBalance.remainingBalanceCents`. */
  saldoPendienteCents?: number
  /** D12, aditivo: cuántos pagos COMPLETED tiene la cuenta, devoluciones incluidas (espejo de la compuerta de abonos de ANDROID). */
  pagosCompletados?: number
  /** D12, aditivo: la cuenta es de vales por área (`areaDeliveryCode` o `areaTicketCode`). */
  esDeVales?: boolean
  /** D39 (aditivo): `Order.payLater`, el mismo del detalle. La copia sin red de Pedidos lo guarda; null = no se sabe. */
  payLater?: boolean | null
  /** Aditivo: la misma marca del detalle; su comanda todavía no se ofrece. */
  retenidaHastaLlegada?: true
}

export interface OrderDetailResponse {
  id: string
  orderNumber: string
  status: string
  paymentStatus: string
  type: string
  source: string
  subtotal: number
  taxAmount: number
  /** IVA que la orden SUMA aparte (IVA por producto, plan 7, r2 R2-13). 0 = el precio ya lo traía. */
  addedTaxAmount: number
  discountAmount: number
  tipAmount: number
  total: number
  /** Aditivo: saldo canónico para precuenta, en CENTAVOS enteros; no reemplaza los importes legacy en pesos. */
  preBillBalance?: {
    orderTotalCents: number
    totalPaidCents: number
    remainingBalanceCents: number
    tipAmountCents: number
    /**
     * Rappi 2b (aditivo, sólo en pedidos con repartidor propio en efectivo): lo que falta, por partes. `remainingBalanceCents`
     * ya es la suma de las tres. La parte de terceros no es venta: entra al cajón como «cobrado por cuenta de Rappi».
     */
    deliveryCashBreakdown?: { saleCents: number; tipCents: number; thirdPartyCents: number; thirdPartyLabel: string }
  }
  staffName: string | null
  /** Additive: dueño del cheque (servedById) — el POS lo compara contra su
   *  staffId para pintar read-only cuando enforceTableOwnership está encendido. */
  waiter: { id: string; name: string } | null
  customerName: string | null
  /** Aditivo: cómo se llama la mesa de la cuenta (la ficha de barra enseña el nombre de la cuenta); null sin mesa. */
  etiqueta?: string | null
  /** Attached customer (Cliente tab) — needed to read their loyalty balance. */
  customerId: string | null
  /**
   * Aditivo (hz:d8f737a3:D6): el NOMBRE de la clienta ligada (`customerId`), aparte de la etiqueta `customerName`. Sólo el nombre: el
   * detalle lo lee quien tiene `orders:read`, no `customers:read`. null sin clienta o si no tiene nombre.
   */
  customerDisplayName?: string | null
  /** Aditivo (hz:2eb4740a:D14): el grupo de la clienta ligada. null sin clienta, sin grupo o con el grupo eliminado. */
  customerGroup?: { id: string; name: string } | null
  specialRequests: string | null
  /** TABLE_SERVICE: comensales — editable from the check panel. */
  covers: number | null
  /** Cumplimiento: DINE_IN | TAKEOUT | DELIVERY | PICKUP. */
  orderType: string
  /**
   * Applied ORDER-level discounts (check panel Descuentos). D15: `congeladoPorVales` = quedó fija al cobrar vales (no se quita).
   * hz:39c8d06e:D2: `discountId` = el del catálogo (null en el manual); la caja lo quita de «Disponibles».
   * hz:3d4be3d8:D3, aditivos: `isAutomatic` = se puso solo; `itemId` = el único renglón que rebaja. null = no supongas que es de la cuenta: puede
   * ser de toda ella, de varios renglones, de un vale, la cortesía del catálogo de un producto, un canje de lealtad o la parte de una cuenta
   * separada.
   */
  discounts: Array<{
    id: string
    discountId: string | null
    name: string
    amount: number
    congeladoPorVales: boolean
    itemId: string | null
    isAutomatic: boolean
  }>
  /** Cobros por servicio aplicados — SUMAN al total (ingreso gravable). */
  serviceChargeAmount: number
  /** hz:c17d3715:D7, aditivo: los cargos vigentes de un pedido de app (bolsa, envío), que ya van dentro de `total`. 0 = no lleva. */
  deliveryFee: number
  serviceCharges: Array<{ id: string; serviceChargeId: string | null; name: string; amount: number; isAutomatic: boolean }>
  /** Optimistic concurrency del add-round: el POS refresca su sesión con esto. */
  version: number
  createdAt: Date
  /** hz:b7db38c8:D2: ids de las cuentas que se juntaron en ésta («Fusionar cuentas»), también en cadena. */
  cuentasUnidas: string[]
  /**
   * Shake al salir (hz:a5bfc2b4:D1), aditivo: ya se pagó y se prepara a la hora en que termina su clase; mientras tanto no se ofrece
   * «Reimprimir comanda». Igual el pagado con tarjeta que se prepara al llegar, hasta «Ya llegó» (hz:be9ff982:D1). Sólo viene en `true`.
   */
  retenidaHastaLlegada?: true
  items: Array<{
    id: string
    productId: string | null
    productName: string | null
    quantity: number
    unitPrice: number
    total: number
    /** Venta por peso: kilos pesados (unitPrice = precio por kg). Null on normal lines. */
    weightQuantity: number | null
    /** hz:a5bfa5e4:D6 (aditivo): categoría vigente del producto (la del ruteo de la comanda). null = importe libre. */
    categoryId?: string | null
    notes: string | null
    modifiers: Array<{
      id: string
      name: string
      price: number
      /** D40: la nota de esta parte; sólo viene si la tiene. */
      notes?: string
    }>
    /** TABLE_SERVICE: course/tiempo and send time — the check panel groups sent
     *  items by course and labels each group "Enviado a la cocina a las HH:MM"
     *  (createdAt == fire time in the table flow). */
    course: string | null
    serviceCourse?: { id: string; label: string; kind: 'IMMEDIATE' | 'STANDARD' } | null
    orderPromotionId?: string | null
    externalId?: string | null
    /** TABLE_SERVICE: asiento/comensal de la línea. */
    seat: number | null
    createdAt: Date
    isCortesia: boolean
    cortesiaReason: string | null
    /**
     * hz:14c40593:D4 (aditivo): lo que vale este producto en su cuenta, en CENTAVOS, con su parte de los descuentos y de los cargos por
     * servicio: lo que se cobraría si se separa solo. null (en todos) = no se puede decir al centavo.
     */
    parteCents?: number | null
    /** hz:97e5caff:D4 (aditivo): se agregó a la cuenta de una cita desde el POS y todavía se puede cancelar (`voidOrderItem`). */
    sePuedeCancelar?: boolean
    /** hz:4e5813dd:D2 (aditivo): lo retiró la app de reparto (`OrderItem.removedAt`); sólo viene si es así. Su importe no cambia. */
    retirado?: true
  }>
  /** hz:14c40593:D4 (aditivo): por qué esta cuenta no se puede separar, con el texto que contestaría separar; null = se puede. */
  noSePuedeSeparar?: string | null
  /**
   * hz:14c40593:D4 (aditivo): de qué cuenta se separó ésta y con qué llave, para ofrecer «Deshacer separación» en cualquier aparato; null = de
   * ninguna. `noSePuedeDeshacer`: por qué ya no, con el texto que contestaría deshacer (la otra ya se cobró o se cerró, o una de las dos tiene
   * un abono); null = se puede.
   */
  separadaDe?: { orderId: string; orderNumber: string; newLocalOrderId: string | null; noSePuedeDeshacer: string | null } | null
  /** hz:14c40593:D4 (aditivo): la cuenta donde hoy se cobra lo de ésta, si se juntó con otra; null = no se juntó. */
  juntadaCon?: { orderId: string; orderNumber: string } | null
  payments: Array<{
    id: string
    amount: number
    tipAmount: number
    method: string
    status: string
    createdAt: Date
    processedBy: string | null
    /** 1b Q28 (aditivo): el cobro es saldo de tarjeta de regalo (las apps lo nombran «Tarjeta de regalo»). */
    esSaldoDeTarjeta?: boolean
    /** hz:89bb2e77:D1 (aditivo): el nombre de la forma de pago del negocio («Vales»), como en Ventas; null = basta con `method`. */
    tenderLabel?: string | null
  }>
  /**
   * Promociones vendidas en esta cuenta — ADITIVO (2026-08-18).
   *
   * El nombre del combo no es opcional en ningún POS del mercado: Fudo imprime
   * "el nombre del combo y, debajo, cada producto asociado"; Square marca el
   * refresco como "part of the Burger Combo"; Maitre'D lo lleva a "reports,
   * order screen, guest checks and receipts". El detalle de la cuenta sólo
   * mostraba un descuento anónimo aunque el dato ya estaba guardado.
   *
   * El nombre sale del SNAPSHOT (lo que se cobró), nunca de la promoción viva.
   * `itemIds` deja al POS anidar las líneas bajo el nombre del combo.
   *
   * 🔴 Centavos, NO pesos: mismo contrato que `CreatedOrderResponse.promotions`,
   * que Android e iOS ya parsean. Dos formas para el mismo objeto en el mismo
   * namespace sería peor que la inconsistencia con el resto de los campos.
   */
  promotions: Array<{
    id: string
    instanceId: string
    name: string
    type: string | null
    pricingMode: string | null
    grossCents: number
    discountCents: number
    netCents: number
    needsReview: boolean
    itemIds: string[]
  }>
  /**
   * ADITIVO — el carril del reembolso (founder, 2026-08-18). Tras un reembolso
   * la cuenta queda CERRADA (`status COMPLETED`, `paymentStatus PAID`) y el
   * dinero devuelto vive AQUÍ, nunca restando del saldo. Es lo que permite
   * pintar "Reembolsada" / "Reembolso parcial $X" y ocultar "cobrar saldo" —
   * espejo de `Payment.refundStatus` de Toast y de `refunded_money` de Square.
   */
  refundState: RefundState
  /** Lo devuelto, en PESOS y POSITIVO (como el resto de importes de esta respuesta). */
  refundedAmount: number
  /** 1b S-1, Q27, Q49 (aditivos): los mismos de `OrderSummaryResponse`. */
  esCuentaDeTarjetas?: boolean
  /**
   * hz:fa9494ad:D14, aditivo: lo «Pagado en línea» al reservar que esta cuenta trae aplicado, en CENTAVOS (0 si no trae o si la llegada se
   * deshizo). Ese pago NO viaja en `payments`: la caja instalada sólo ofrece «Cobrar» si ahí no hay ningún COMPLETED, y el saldo
   * (`preBillBalance`) ya lo descuenta. No se devuelve ni se cobra desde la caja.
   */
  pagadoEnLineaCents?: number
  /** hz:0e9fdf20:D24, aditivo: cómo se llama ese pago: «Pagado en línea» o, si se dejó en la caja, «Anticipo en efectivo». */
  pagadoEnLineaEtiqueta?: string | null
  cobrosConSaldo?: number
  /** Permisos 4e-2 (aditivo): importe + propina de los cobros con saldo vivos, en CENTAVOS; 0 si la cuenta está CANCELLED. */
  saldoConTarjetasCents?: number
  esDeMesa?: boolean
  /** hz:0dc01bdd:D14 (aditivo): el número de su mesa; la hoja «LIBERAR» que se pide fuera de la mesa la nombra con él. null = sin mesa. */
  tableNumber?: string | null
  /** hz:0dc01bdd:D14 (aditivo): trae vales de área: su TAKEOUT lo puso el SERVIDOR, no una persona. El mismo de la lista. */
  esDeVales?: boolean
  /** D39 (aditivo): `Order.payLater` — la cuenta se mandó a «Pagar después» a propósito; null = no se sabe. */
  payLater?: boolean | null
  /**
   * hz:nube0000:na59c6c6 (aditivo): el POS puede agregarle productos desde «Cuentas» y cobrar su resto aunque ya traiga un abono. Sólo la
   * cuenta abierta que nació al llegar a una cita: la venta de una caja puede tener su resto en el carrito de otra (Q67).
   */
  aceptaProductos?: boolean
  /** hz:15ec4b14:D22 (aditivo): el mismo de la lista. */
  pagadaConPaquete?: true
  /**
   * hz:a5bfa5e4:D6 (aditivo): `Order.externalId`. Una venta que nació de un abono con saldo trae `giftpay:<llave>`: la caja que la deja
   * pagada manda su comanda con el folio que arma este SERVIDOR al liquidar (`sale:<externalId>`).
   */
  externalId?: string | null
}

/**
 * 1b Q27: cobros con saldo VIVOS sobre lo que la cuenta ya leyó (sin consulta nueva ni N+1): COMPLETED, no REFUND, del tender
 * de regalo (`isGiftCardTenderKind`, el gemelo en memoria de `WHERE_COBRO_ES_SALDO_DE_REGALO`); 0 si la cuenta está CANCELLED.
 */
type PagoLeido = {
  status?: string
  type?: string | null
  amount?: unknown
  tipAmount?: unknown
  tenderType?: { systemKind: string | null } | null
}
const cobrosDeSaldoVivos = <P extends PagoLeido>(orden: { status: string }, pagos: ReadonlyArray<P>): P[] =>
  orden.status === 'CANCELLED'
    ? []
    : pagos.filter(p => p.status === 'COMPLETED' && p.type !== 'REFUND' && isGiftCardTenderKind(p.tenderType?.systemKind))

function cobrosConSaldoVivos(orden: { status: string }, pagos: ReadonlyArray<PagoLeido>): number {
  return cobrosDeSaldoVivos(orden, pagos).length
}

/** Permisos 4e-2 (hz:1c2e2347:D7): importe + propina de esos MISMOS cobros, en centavos (el tope que el gerente autoriza). */
function saldoConTarjetasCents(orden: { status: string }, pagos: ReadonlyArray<PagoLeido>): number {
  return cobrosDeSaldoVivos(orden, pagos).reduce(
    (suma, p) => suma + pesosToCents(Number(p.amount ?? 0)) + pesosToCents(Number(p.tipAmount ?? 0)),
    0,
  )
}

/** hz:fa9494ad:D14: ¿el pago es el anticipo «Pagado en línea» de la reserva (o su reverso de «Deshacer llegada»)? */
const esAnticipoEnLinea = (p: { tenderType?: { systemKind: string | null } | null }): boolean =>
  isReservationPrepaymentTenderKind(p.tenderType?.systemKind)

// MARK: - Service Functions

function saldoPorCobrarCents(orden: any, completados: any[]): number {
  // D4: la misma respuesta que lee la terminal (`amount_left` de la mesa), de un solo lugar.
  return Math.max(0, pesosToCents(saldoPorCobrar(orden, completados).toNumber()))
}

/**
 * List orders for a venue with pagination, search, and filters
 *
 * @param venueId Venue ID (tenant isolation)
 * @param input Pagination and filter parameters
 * @returns Paginated list of order summaries
 */
export async function listOrders(venueId: string, input: ListOrdersInput) {
  logger.info(`📱 [ORDER.MOBILE] Listing orders | venue=${venueId} | page=${input.page} | search=${taparLoEscrito(input.search || 'none')}`)

  const skip = (input.page - 1) * input.pageSize
  const take = input.pageSize

  // Build where clause
  const where: any = {
    venueId,
    status: { not: 'DELETED' },
    // Cambio de producto: la cuenta apartada de un cambio se cobra sólo por la diferencia, desde el cambio (exchangeMarks.ts).
    // Pedidos en línea fase 2 (S2, Codex plan r1 #1): una tarjeta en línea apartada sin cobrar no sale en «Cuentas abiertas»: desde
    // aquí la caja podría encolar efectivo sin red que el cliente ya pagó con tarjeta (también en las apps publicadas). Ya cobrada,
    // la cuenta está PAID y sale como siempre. La bandeja «Pedidos en línea» la muestra.
    AND: [
      WHERE_NO_ES_CUENTA_APARTADA_DE_CAMBIO,
      { NOT: { onlineOrder: { is: { paymentMode: 'CARD_ONLINE', charge: { isNot: { status: 'CAPTURED' } } } } } },
      // Tienda híbrida (T11): un folio por pagar se cobra desde la lista de folios de la caja, no desde aquí.
      NO_ES_FOLIO_POR_PAGAR,
      NO_ESTA_EN_CURSO,
      // hz:be9ff982:D1: una caja sin actualizar reimprimiría la comanda de la pagada que nunca llegó. Lista y conteo, igual que `getOrder`.
      ...(input.pagadosAlLlegar ? [] : [NO_RETENIDA_HASTA_LLEGADA]),
    ],
  }

  // Filter by status if provided
  if (input.status) {
    const statuses = input.status.split(',').map(s => s.trim())
    where.status = { in: statuses }
    // hz:15ec4b14:D22: «Abiertas» y «Pendientes» son lo que falta cobrar. Buscándola por su folio, o en «Todos», sí sale.
    if (!statuses.includes('COMPLETED') && !input.search) where.AND.push(NO_ES_CITA_YA_PAGADA)
  }

  // Filter by payment status if provided
  if (input.paymentStatus) {
    const paymentStatuses = input.paymentStatus.split(',').map(s => s.trim())
    where.paymentStatus = { in: paymentStatuses }
  }

  // Search by order number
  if (input.search) {
    where.AND = [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []), filtroPorFolio(input.search)]
  }

  // Historial de ventas de todo el equipo (`orders:read-all`): en el MISMO `AND` que el folio, así que buscar una cuenta pagada
  // ajena no la saca.
  if (input.alcance && !input.alcance.todo) {
    where.AND = [...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []), whereOrdenesVisibles(input.alcance)]
  }

  const [orders, total] = await prisma.$transaction([
    prisma.order.findMany({
      where,
      include: {
        servedBy: {
          select: { firstName: true, lastName: true },
        },
        // Un combo cuenta como un producto, igual que en el detalle y en el carrito (hz:2d85d6fc:D24).
        _count: {
          select: { items: { where: { orderPromotionId: null } }, promotions: { where: { items: { some: {} } } } },
        },
        // hz:15ec4b14:D20: de quién es la cuenta, como en «Cuentas por cobrar» de la terminal. Sólo el nombre.
        customer: { select: { firstName: true, lastName: true } },
        orderCustomers: {
          select: { customer: { select: { firstName: true, lastName: true } } },
          orderBy: { isPrimary: 'desc' },
          take: 1,
        },
        reservation: { select: { startsAt: true, classSessionId: true } },
        // ADITIVO (reembolso): sólo los COMPLETED y pocas columnas; el array NO sale en la respuesta.
        payments: {
          where: { status: 'COMPLETED' },
          select: {
            amount: true,
            tipAmount: true,
            type: true,
            reopenedAmount: true,
            reopenedTipAmount: true,
            status: true,
            thirdPartyCashAmount: true,
            tenderType: { select: { systemKind: true } },
          },
        },
        // Marcas de la lista (tarjeta 1b S-1; D12: vale por `areaTicketLineId`, el INMEDIATO no guarda código): 2 bastan, no se mezclan.
        items: {
          where: { OR: [WHERE_RENGLON_DE_TARJETA, { areaTicketLineId: { not: null } }, { releasedAreaTicketLineId: { not: null } }] },
          select: { giftCardId: true, areaTicketLineId: true, releasedAreaTicketLineId: true },
          take: 2,
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
    }),
    prisma.order.count({ where }),
  ])
  const marca = await marcasDeRetenida(prisma, venueId, orders, new Date())
  const yaPagadas = await citasYaPagadas(prisma, venueId, orders)

  const data: OrderSummaryResponse[] = orders.map((order: any) => {
    // Mismo resumen que usan los cuatro canales de cobro: una sola definición de
    // "cuánto se devolvió" para que la lista no pueda contradecir al detalle.
    // hz:fa9494ad:D14 (c3 #5): el reverso de «Deshacer llegada» no es una devolución (el saldo de abajo sí cuenta todas las filas).
    const refunds = summarizeRefunds(sinReversoDelAnticipo<any>(order.payments ?? []))
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
      type: order.type,
      source: order.source,
      subtotal: Number(order.subtotal),
      taxAmount: Number(order.taxAmount),
      discountAmount: Number(order.discountAmount),
      total: Number(order.total),
      itemCount: order._count.items + order._count.promotions,
      staffName: order.servedBy ? `${order.servedBy.firstName} ${order.servedBy.lastName}`.trim() : null,
      customerName:
        order.customerName?.trim() || nombreDeLaClienta(order.customer) || nombreDeLaClienta(order.orderCustomers?.[0]?.customer),
      citaAt: order.reservation?.startsAt ?? null,
      ...(order.reservation?.classSessionId ? { citaDeClase: true as const } : {}),
      ...(yaPagadas.has(order.id) ? { pagadaConPaquete: true as const } : {}),
      createdAt: order.createdAt,
      refundState: refunds.refundState,
      refundedAmount: Number(refunds.refundedAmount),
      esCuentaDeTarjetas: (order.items ?? []).some((i: any) => i.giftCardId != null),
      cobrosConSaldo: cobrosConSaldoVivos(order, order.payments ?? []),
      saldoConTarjetasCents: saldoConTarjetasCents(order, order.payments ?? []),
      esDeMesa: order.tableId != null,
      saldoPendienteCents: saldoPorCobrarCents(order, order.payments ?? []),
      pagosCompletados: (order.payments ?? []).length, // la consulta sólo trae los COMPLETED
      esDeVales: traeVales(order),
      // D39 (Codex r2 #5): sin red, Pedidos arma la cuenta con esta fila; con `payLater` enseña «Recompensas» en gris con su texto.
      payLater: order.payLater ?? null,
      ...marca(order.id),
    }
  })

  logger.info(`✅ [ORDER.MOBILE] Listed ${data.length} orders (total: ${total})`)

  return {
    data,
    meta: {
      total,
      page: input.page,
      pageSize: input.pageSize,
      pageCount: Math.ceil(total / input.pageSize),
    },
  }
}

/** Include needed to build a CreatedOrderResponse from an Order row. */
const createdOrderInclude = {
  items: {
    include: {
      product: {
        select: {
          id: true,
          name: true,
          price: true,
        },
      },
      modifiers: {
        include: {
          modifier: true,
        },
      },
    },
  },
  // Las promociones vendidas en esta orden. El POS las usa para agrupar sus
  // líneas y etiquetarlas; el nombre sale del SNAPSHOT (lo que se cobró), no
  // de la promoción viva, que pudo editarse después.
  promotions: { select: { id: true, instanceId: true, snapshotJson: true, netCents: true, discountCents: true, needsReview: true } },
} as const

function toCreatedOrderResponse(order: any): CreatedOrderResponse {
  const flattenedOrder = flattenOrderModifiers(order)
  return {
    id: flattenedOrder.id,
    orderNumber: flattenedOrder.orderNumber,
    status: flattenedOrder.status,
    paymentStatus: flattenedOrder.paymentStatus,
    subtotal: Number(flattenedOrder.subtotal),
    taxAmount: Number(flattenedOrder.taxAmount),
    discountAmount: Number(flattenedOrder.discountAmount),
    total: Number(flattenedOrder.total),
    items: flattenedOrder.items.map((item: any) => ({
      id: item.id,
      externalId: item.externalId ?? null,
      isCortesia: item.isCortesia ?? false,
      cortesiaReason: item.cortesiaReason ?? null,
      productId: item.productId,
      productName: item.productName || item.product?.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      total: Number(item.total),
      discountAmount: Number(item.discountAmount || 0),
      appliedDiscountId: item.appliedDiscountId || null,
      /** Ata la línea a la promoción que la creó. null = línea normal. */
      orderPromotionId: item.orderPromotionId ?? null,
      modifiers: item.modifiers || [],
    })),
    promotions: (flattenedOrder.promotions ?? []).map((p: any) => ({
      id: p.id,
      instanceId: p.instanceId,
      name: (p.snapshotJson as any)?.name ?? '',
      netCents: p.netCents,
      discountCents: p.discountCents,
      needsReview: p.needsReview,
    })),
    createdAt: flattenedOrder.createdAt,
  }
}

function normalizeExternalId(externalId?: string | null): string | null {
  if (!externalId) return null
  const trimmed = externalId.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * hz:bdd815fd:D2 (Codex r5 #1): ¿el cobro de la cola llegó EN VIVO? La TPV manda el efectivo de Mesas por la cola y lo reproduce
 * enseguida: con red llega en segundos. Se mide la hora del aparato al cobrar (`horaDelAparato`, sin recortar) contra la llegada de
 * la petición, MENOS de 2 min. Es el reloj de la terminal: un desfase mueve la ventana (Codex r7 #1) y uno de más de 2 min cuenta como
 * «sin red» y avisa como antes. Aun dentro de la ventana, sólo calla si el saldo es el que la terminal esperaba. Sin alguna, no.
 */
const EN_VIVO_MS = 2 * 60 * 1000
function llegoEnVivo(input: { horaDelAparato?: number | string | null; llegada?: Date }): boolean {
  if (input.horaDelAparato === undefined || input.horaDelAparato === null || !input.llegada) return false
  const crudo = input.horaDelAparato
  const hora = typeof crudo === 'number' || /^\d+$/.test(crudo) ? Number(crudo) : Date.parse(crudo)
  return Number.isFinite(hora) && Math.abs(input.llegada.getTime() - hora) < EN_VIVO_MS
}

/**
 * S7 («Cobrar sin red»): la venta de la cola de una terminal SÍ se registró, pero con problema ⇒ aviso al gerente, después del
 * commit y sin esperarlo (nunca toca la respuesta; `avisarVentaSinRed` no lanza). Sólo con `isOfflineReplay` y el serial del
 * token: la cola de Android no avisa.
 */
function avisarSiEsDeLaColaDeTerminal(
  venueId: string,
  input: { isOfflineReplay?: boolean; terminalSerialNumber?: string | null },
  aviso: AvisoVentaSinRed,
  data: Omit<DatosDelAviso, 'terminalSerial'>,
): void {
  if (input.isOfflineReplay !== true || !input.terminalSerialNumber) return
  void avisarVentaSinRed(venueId, aviso, { ...data, terminalSerial: input.terminalSerialNumber })
}

/**
 * S7: el precio que vio el cliente no se reconoció (`priceChanges`): la orden quedó con el precio de hoy, no con lo cobrado. Sin
 * monto: lo cobrado no viaja al crear, y el total de la orden no es lo que se cobró.
 */
function avisarPrecioNoReconocido(venueId: string, input: CreateOrderInput, orden: { id: string }, cambios: unknown[]) {
  if (cambios.length === 0) return
  avisarSiEsDeLaColaDeTerminal(venueId, input, 'PRECIO_CAMBIADO', {
    externalId: normalizeExternalId(input.externalId) ?? orden.id,
    orderId: orden.id,
    motivo: `${cambios.length === 1 ? 'un precio' : `${cambios.length} precios`} que vio el cliente no se reconoció y la orden quedó con el precio de hoy`,
    pagarDespues: input.payLater === true,
  })
}

/**
 * hz:e0b12f00:D2 (como `descuentoLibreRegala` de `/tpv/with-items`, D1): un descuento de cuenta LIBRE (sin catálogo ni cupón en línea)
 * que, con el importe y la base del SERVIDOR y en centavos, deja en $0 lo que queda de los productos. La propina, el cargo por servicio
 * y los abonos no cuentan (D1 r1 #2). Base en $0 (todo regalado por renglón, que ya pidió su permiso) no es esto. Ojo: ANDROID manda
 * su descuento de cuenta SIEMPRE como `discount` libre, también el del catálogo.
 */
function descuentoDeCuentaRegala(esLibre: boolean, montoPesos: number, basePesos: number): boolean {
  return esLibre && montoPesos > 0 && basePesos > 0 && Math.round(montoPesos * 100) >= Math.round(basePesos * 100)
}

/** `SIN_PERMISO`: se registra sin autorizador, con bitácora y aviso. */
type AutorizacionDelRegalo = { authorizedById?: string } | 'SIN_PERMISO'

/**
 * hz:e0b12f00:D2: quién autoriza ese regalo. Con `orders:comp` (o el PIN) de la SESIÓN, la fila lleva al autorizador. La app que pide
 * el PIN antes (`cortesiaDeCuentaConPin`) y llega EN LÍNEA sin él recibe `RegaloSinPermisoError` (el controlador pide el PIN). Una venta
 * de la cola, o de una app que no sabe pedir el PIN (vieja, iOS), «ya ocurrió»: se registra igual, sin autorizador, con bitácora en la
 * transacción y aviso al dueño (como «A24»). Rechazarla la dejaría sin registrar en el servidor (D1 r1 #4).
 */
function autorizarRegaloDeCuenta(input: CreateOrderInput): AutorizacionDelRegalo {
  if (input.canCompItems === true && input.performedBy) {
    return input.regaloAutorizadoPor ? { authorizedById: input.regaloAutorizadoPor } : {}
  }
  if (input.isOfflineReplay === true || input.cortesiaDeCuentaConPin !== true) return 'SIN_PERMISO'
  throw new RegaloSinPermisoError()
}

const autorizadorDelRegalo = (a: AutorizacionDelRegalo | null): { authorizedById?: string } => (a && a !== 'SIN_PERMISO' ? a : {})

/**
 * D22: aviso al dueño (campanita, OWNER y ADMIN) de una venta de la cola con un descuento que pedía aprobación y entró sin ella. La
 * marca de la cola la manda el cliente, así que quien la finge EN LÍNEA para saltarse el PIN también cae aquí: el dueño se entera.
 * Todo es de mejor esfuerzo y fuera de la transacción, también leer el nombre de quien la subió (Codex r2: dentro, su falla revertía
 * la venta); nunca lanza. Lo que no se pierde es el rastro `DESCUENTO_SIN_APROBACION_SIN_RED`, escrito en la transacción.
 */
function avisarDescuentoSinAprobacion(
  venueId: string,
  input: CreateOrderInput,
  orderId: string,
  descuentos: Array<{ nombre: string; importeCents: number }>,
  llegada: Date,
): void {
  void (async () => {
    let quien = ''
    try {
      const sesion = input.performedBy
        ? await prisma.staff.findUnique({ where: { id: input.performedBy }, select: { firstName: true, lastName: true } })
        : null
      quien = sesion ? `${sesion.firstName} ${sesion.lastName}`.trim() : ''
    } catch {
      // Sin el nombre, el aviso sale igual (dice la llave y la orden; la bitácora tiene a la sesión).
    }
    const declarada = horaQueDeclaraElAparato(input.createdAtLocal)
    await avisarVentaSinRed(venueId, 'DESCUENTO_SIN_APROBACION', {
      externalId: normalizeExternalId(input.externalId) ?? orderId,
      orderId,
      staffId: input.performedBy,
      ...(input.terminalSerialNumber ? { terminalSerial: input.terminalSerialNumber } : {}),
      montoCents: descuentos.reduce((suma, d) => suma + d.importeCents, 0),
      descuentos,
      ...(quien ? { quien } : {}),
      ...(declarada ? { horaDelAparato: declarada.toISOString() } : {}),
      llegada: llegada.toISOString(),
    })
  })().catch(error => logger.error(`[D22] no se pudo avisar el descuento sin aprobación de ${orderId}: ${(error as Error).message}`))
}

/**
 * D22: la hora que el aparato DICE que hizo la venta (`createdAtLocal` en epoch ms, número o texto de dígitos), sin recortarla a la
 * llegada como `horaDeLaVenta` (Codex r1 #2): sólo se muestra a una persona, nunca decide nada. `null` si falta o no se entiende.
 */
function horaQueDeclaraElAparato(createdAtLocal: CreateOrderInput['createdAtLocal']): Date | null {
  const v = createdAtLocal
  const hora = new Date(typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : Number.NaN)
  return Number.isNaN(hora.getTime()) ? null : hora
}

/** D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación». Una COMP la cubre `orders:comp` (D1). */
export const pideAprobacionDeGerente = (d: { readonly [key: string]: unknown } | null | undefined): boolean =>
  d?.requiresApproval === true && d.type !== 'COMP'

/** D4: el 403 del servicio cuando falta la acreditación de la ruta (el de la ruta, con PIN, sale antes de llegar aquí). */
const sinAprobacionDelDescuento = () =>
  new ForbiddenError('Este descuento necesita la aprobación de un gerente (permiso «Aplicar descuentos en TPV»).', 'PERMISSION_DENIED')

/** Encargo 1afe04: el 403 del servicio para un «Ajuste de precio» sin la acreditación de la ruta. */
const sinAprobacionDelAjuste = () =>
  new ForbiddenError(
    'El ajuste de precio necesita la aprobación de un encargado (permiso «Aplicar descuentos en TPV»).',
    'PERMISSION_DENIED',
  )

/** D4: la membresía activa de la sesión (quien aplica y, sin PIN, quien aprueba con su propio permiso). */
export async function membresiaDeLaSesion(
  tx: Prisma.TransactionClient,
  venueId: string,
  sesion: string | undefined,
): Promise<string | null> {
  if (!sesion) return null
  return (await tx.staffVenue.findFirst({ where: { venueId, staffId: sesion, active: true }, select: { id: true } }))?.id ?? null
}

/** hz:e0b12f00:D2: el rastro de un regalo sin permiso, en la MISMA transacción. `avisarVentaSinRed` lo encuentra y no lo repite. */
async function anotarRegaloSinPermisoEnTx(
  tx: TxConReintento,
  venueId: string,
  input: CreateOrderInput,
  orderId: string,
  vendedor: string | null,
  montoPesos: number,
): Promise<void> {
  await writeLegacyActivityAuditTx(tx, {
    staffId: vendedor,
    venueId,
    action: `VENTA_SIN_RED_${AVISO_DESCUENTO_SIN_PERMISO}`,
    entity: 'VentaSinRed',
    entityId: normalizeExternalId(input.externalId) ?? orderId,
    data: {
      orderId,
      montoCents: Math.round(montoPesos * 100),
      origen: input.isOfflineReplay === true ? 'COLA_SIN_RED' : 'APP_SIN_PIN',
      subidaPor: input.performedBy ?? null,
      source: input.source ?? null,
    },
  })
}

/**
 * D6: quién puso el descuento de cuenta (membresía), quién lo autorizó con su PIN y si entró de la cola sin permiso. `comboSinPermiso`
 * (B v2, Codex B r2 #6): la venta de la cola trae combo sin permiso propio ni PIN por encabezado; el PIN del cuerpo cubre sólo la cuenta.
 */
type AutoridadDeLaCuenta = { aplico?: string | null; autorizadoPor?: string; sinPermiso?: true; comboSinPermiso?: true }

/** D6: el PIN del cuerpo ya lo usó otra venta, o su gerente ya no existe. En línea es un 403: la venta no nace. */
export const DESCUENTO_DE_CUENTA_SIN_AUTORIZACION = 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION'

/**
 * D6 · B: lo que la venta ESCRIBE y pide `discounts:apply`: `etiqueta` = la llave del PIN del descuento de cuenta que aplica de
 * verdad (el id del catálogo o `manual`), o null si no hay o lo juzga otro candado aquí mismo; `combos` = aplica promociones.
 */
type LoQueSeJuzga = {
  etiqueta: string | null
  combos: boolean
  cuadra?: (valor: ValorDelPin) => boolean
  /**
   * Publicar 6-dic (Codex compat r1 #1; la regla de D13, founder 6-dic «A»): en línea, el importe libre trae la etiqueta de un descuento
   * que AHORA no es de toda la cuenta (el dueño lo cambió con el carrito abierto: a productos, categorías o grupo de clientes). Su nombre, para decirlo en vez del 403 con teclado que ningún
   * PIN resuelve.
   */
  etiquetaQueCambioDeAlcance?: string | null
}

/**
 * 🔴 DINERO (D6 · B, hz:1d10e3f9:D6, founder 5-dic: «el escritor es el único juez»). En la transacción de la venta, con el descuento de
 * cuenta que la venta APLICA (nunca lo que diga el cuerpo, Codex r3 #3, r4 #1 #2 #4): pasa con el permiso de la sesión; o con el PIN
 * del cuerpo de ESE descuento, vigente y libre, que la venta gasta para su orden (lo puso quien lo pidió, Codex r3 #7); o con el
 * gerente de un PIN por encabezado de este request. Si no: de la cola entra marcada (ya se cobró, D4 r5); en línea, 403 — el
 * específico si su PIN ya lo gastó otra venta, o `DescuentoDeCuentaSinPermisoError`, que el controlador convierte en el 403 canónico
 * con teclado. Los combos en línea los juzga la ruta; de la cola, sin permiso, también entran marcados (Codex r1 #8).
 */
async function juzgarDescuentoDeCuentaEnTx(
  tx: TxConReintento,
  venueId: string,
  input: CreateOrderInput,
  orderId: string,
  enLaCola: boolean,
  juzga: LoQueSeJuzga,
  /** hz:ca384958:D3 (S2c): la cotización del combo no comprueba ni gasta el PIN; la condición que ningún PIN resuelve, sí. */
  sinFirma = false,
): Promise<AutoridadDeLaCuenta> {
  const comboDeLaCola = enLaCola && juzga.combos
  if ((juzga.etiqueta === null && !comboDeLaCola) || input.descuentoConPermisoPropio === true) return {}
  if (sinFirma) {
    if (juzga.etiquetaQueCambioDeAlcance != null) throw descuentoQueCambioDeAlcance(juzga.etiquetaQueCambioDeAlcance)
    return {}
  }
  const sesion = () => membresiaDeLaSesion(tx, venueId, input.performedBy)
  // Codex B r1 #2: el PIN por encabezado de este request (ya gastado por la ruta o el controlador) va PRIMERO: con él no se gasta
  // además el del cuerpo. Su gerente, con la fila tomada (#5): si lo borraron, no autoriza.
  const porEncabezado = input.descuentoDeCuentaAutorizadoPor
  if (porEncabezado && (await membresiasVivasEnTx(tx, venueId, [porEncabezado])).has(porEncabezado)) {
    return { aplico: await sesion(), autorizadoPor: porEncabezado }
  }
  // B v2 (Codex código r1 #3): sin descuento de cuenta que juzgar (no hay, o lo cubrió otro candado: D4, cortesía, cupón, el del
  // cliente), lo único que entra sin permiso es el combo de la cola: su marca va aparte y la cuenta conserva su DISCOUNT_APPLIED.
  if (juzga.etiqueta === null) return { aplico: await sesion(), comboSinPermiso: true }
  const token = input.autorizacionDelDescuento?.trim()
  let yaUsado = false
  let gerenteNoActivo = false
  let noCuadra = false
  if (token) {
    // D21: la llave atada de las cajas nuevas sólo sirve a su carrito y si su valor cubre lo que se escribe.
    const pin = await reclamarPinDeCuentaEnTx(tx, venueId, token, juzga.etiqueta, orderId, undefined, {
      venta: input.ventaDelDescuento ?? null,
      cuadra: juzga.cuadra ?? (() => false),
    })
    if (pin.reclamado) {
      // B v2 (Codex B r2 #6): el PIN de la cuenta no autoriza el combo: de la cola, sin permiso, el combo queda marcado.
      const combo = enLaCola && juzga.combos ? { comboSinPermiso: true as const } : {}
      return { aplico: pin.pidio ?? (await sesion()), autorizadoPor: pin.autorizadoPor, ...combo }
    }
    yaUsado = pin.yaUsado
    gerenteNoActivo = pin.gerenteNoActivo === true
    noCuadra = pin.noCuadra === true
  }
  if (enLaCola) return { aplico: await sesion(), sinPermiso: true }
  // D21: el PIN es de ESE descuento, pero lo pidió otro carrito o el valor ya no es el que vio el gerente.
  if (noCuadra) {
    throw new ForbiddenError(
      'El descuento cambió o es de otro carrito: el código del gerente no lo cubre. Quita el descuento y vuelve a ponerlo para que el gerente lo autorice otra vez.',
      DESCUENTO_DE_CUENTA_SIN_AUTORIZACION,
    )
  }
  // B v2 (QA en API, 5-dic): el gerente dado de baja no es «ya se usó»; ANDROID #444 muestra este texto tal cual.
  if (gerenteNoActivo) {
    throw new ForbiddenError(
      'El gerente que autorizó este descuento ya no está activo en el negocio. Quita el descuento y vuelve a ponerlo para que otro gerente lo autorice.',
      DESCUENTO_DE_CUENTA_SIN_AUTORIZACION,
    )
  }
  if (yaUsado) {
    throw new ForbiddenError(
      'El código del gerente para este descuento ya se usó en otra venta (también si se canceló). Quita el descuento y vuelve a ponerlo para que el gerente lo autorice otra vez.',
      DESCUENTO_DE_CUENTA_SIN_AUTORIZACION,
    )
  }
  // Publicar 6-dic: el descuento cambió de alcance con el carrito abierto. Como D13 (Mesas): se rechaza con el porqué y la salida, nunca
  // con el teclado del gerente (su PIN sería de la llave vieja). ANDROID muestra este texto tal cual (mismo código que el de arriba).
  if (juzga.etiquetaQueCambioDeAlcance != null) throw descuentoQueCambioDeAlcance(juzga.etiquetaQueCambioDeAlcance)
  throw new DescuentoDeCuentaSinPermisoError()
}

/** El valor de la llave, como lo arma la caja (`valorDelPinDeCuenta`): % en diezmilésimas hacia arriba, monto en centavos half-up. */
const elValorDe =
  (d: { [key: string]: any }) =>
  (v: ValorDelPin): boolean => {
    const valor = new Prisma.Decimal(d.value.toString())
    if (d.type === 'PERCENTAGE') return v.tipo === 'p' && valor.mul(10000).toDecimalPlaces(0, Prisma.Decimal.ROUND_CEIL).eq(v.n)
    if (d.type === 'FIXED_AMOUNT') return v.tipo === 'm' && valor.mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).eq(v.n)
    return false
  }

/** D27: por descuento (su id), quién pidió el código y qué gerente lo dio; y los que entraron sin permiso ni código. */
export type JuicioDeRenglones = {
  firmas: Map<string, { aplico: string | null; autorizadoPor: string }>
  sinPermiso: Set<string>
}

/**
 * 🔴 DINERO (D27, hz:2d85d6fc:D27, founder 4-dic «A», como Square). El descuento del catálogo que alguien puso A MANO en un producto pide
 * `discounts:apply`, como el de toda la cuenta (`juzgarDescuentoDeCuentaEnTx`): pasa con el permiso de la sesión, o con el código del gerente
 * que trae ESE renglón, atado al descuento, al carrito y al valor, que la venta gasta. Si no: de la cola entra marcado (ya se cobró); en
 * línea, 403 a la caja que ya pide el código; una sin actualizar entra marcada. Se mira el `discountId` del cuerpo, nunca el
 * `appliedDiscountId` guardado, que también llevan los que la caja pone sola.
 *
 * No juzga lo que ya juzgó otro candado (COMP: `orders:comp`; «Requiere aprobación»: D4) ni lo que se aceptó en «¿Algo más?» (founder 4-dic:
 * lo que se pone solo no pide permiso): la caja lo dice (`descuentoSugerido`) y el negocio tiene esa sugerencia activa para ESE producto.
 * Una caja sin actualizar no sabe decirlo, así que le basta la sugerencia.
 * ponytail: la firma va por descuento, no por renglón: si dos gerentes autorizan el mismo en dos productos, firma el último; cada código
 * conserva el suyo.
 */
export async function juzgarDescuentosDeRenglonEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  input: Pick<CreateOrderInput, 'descuentoConPermisoPropio' | 'descuentoDeRenglonConPin' | 'ventaDelDescuento' | 'performedBy'>,
  ventaId: string,
  enLaCola: boolean,
  renglones: ReadonlyArray<Pick<CreateOrderItemInput, 'productId' | 'discountId' | 'autorizacionDelDescuento' | 'descuentoSugerido'>>,
  discounts: ReadonlyArray<{ id: string; [key: string]: any }>,
): Promise<JuicioDeRenglones> {
  const juicio: JuicioDeRenglones = { firmas: new Map(), sinPermiso: new Set() }
  if (input.descuentoConPermisoPropio === true) return juicio
  const aMano = renglones.flatMap(renglon => {
    const discount = discounts.find(d => d.id === renglon.discountId)
    return discount && discount.type !== 'COMP' && !pideAprobacionDeGerente(discount) ? [{ renglon, discount }] : []
  })
  if (aMano.length === 0) return juicio
  const sugeridos = await tx.upsellRule.groupBy({
    by: ['suggestedProductId', 'linkedDiscountId'],
    where: {
      venueId,
      OR: aMano.flatMap(({ renglon, discount }) => {
        if (!renglon.productId) return []
        // Vendida sin red: la regla pudo apagarse antes de que subiera, y la cajera cumplió. Basta que haya existido.
        const yaTermino = enLaCola && renglon.descuentoSugerido === true
        return [
          { suggestedProductId: renglon.productId, linkedDiscountId: discount.id, ...(yaTermino ? {} : { status: 'ACTIVE' as const }) },
        ]
      }),
    },
  })
  // Un renglón partido lleva el mismo código en sus dos mitades: se reclama una vez.
  const reclamos = new Map<string, ReclamoDelPinDeCuenta>()
  for (const { renglon, discount } of aMano) {
    const puedeSerSugerido = renglon.descuentoSugerido === true || input.descuentoDeRenglonConPin !== true
    if (puedeSerSugerido && sugeridos.some(s => s.suggestedProductId === renglon.productId && s.linkedDiscountId === discount.id)) continue
    const token = typeof renglon.autorizacionDelDescuento === 'string' ? renglon.autorizacionDelDescuento.trim() : ''
    const llave = `${discount.id}:${token}`
    if (token && !reclamos.has(llave)) {
      const venta = { venta: input.ventaDelDescuento ?? null, cuadra: elValorDe(discount), soloAtada: true as const }
      reclamos.set(llave, await reclamarPinDeCuentaEnTx(tx, venueId, token, discount.id, ventaId, undefined, venta))
    }
    const pin = reclamos.get(llave)
    if (pin?.reclamado) {
      const aplico = pin.pidio ?? (await membresiaDeLaSesion(tx, venueId, input.performedBy))
      juicio.firmas.set(discount.id, { aplico, autorizadoPor: pin.autorizadoPor })
      continue
    }
    if (!enLaCola && input.descuentoDeRenglonConPin === true) throw descuentoDeRenglonSinCodigo(discount.name, pin)
    juicio.sinPermiso.add(discount.id)
  }
  return juicio
}

/** D27: el 403 en línea; ANDROID muestra este texto tal cual (mismo código que el de la cuenta). Siempre dice la salida. */
const descuentoDeRenglonSinCodigo = (nombre: string, pin: ReclamoDelPinDeCuenta | undefined) => {
  const razon =
    !pin || pin.reclamado
      ? 'necesita la autorización de un gerente'
      : pin.gerenteNoActivo
        ? 'lo autorizó un gerente que ya no está activo'
        : pin.noCuadra
          ? 'cambió o es de otro carrito, y el PIN del gerente no lo cubre'
          : pin.yaUsado
            ? 'se autorizó con un PIN que ya se usó en otra venta (también si se canceló)'
            : 'necesita otra vez la autorización de un gerente'
  return new ForbiddenError(
    `El descuento «${nombre}» ${razon}. Quita el producto que lo lleva y vuelve a agregarlo sin descuento, o con él para pedir el PIN.`,
    DESCUENTO_DE_CUENTA_SIN_AUTORIZACION,
  )
}

/** D27: el rastro del descuento de un producto que entró sin permiso ni código (de la cola, o de una caja sin actualizar). */
export async function anotarRenglonSinPermisoEnTx(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    entity: 'Order' | 'AreaTicket'
    entityId: string
    staffId: string | null
    aplicadoPor: string | null
    discount: { id: string; [key: string]: any }
    pesos: number
    enLaCola: boolean
    externalId?: string | null
  },
): Promise<void> {
  await writeLegacyActivityAuditTx(tx, {
    staffId: p.staffId,
    venueId: p.venueId,
    action: p.enLaCola ? 'DESCUENTO_SIN_PERMISO_SIN_RED' : 'DESCUENTO_SIN_PERMISO',
    entity: p.entity,
    entityId: p.entityId,
    data: {
      ...(p.entity === 'Order' ? { orderId: p.entityId } : {}),
      discountId: p.discount.id,
      nombre: p.discount.name,
      amount: p.pesos,
      aplicadoPor: p.aplicadoPor,
      autorizadoPor: null,
      externalId: p.externalId ?? null,
    },
  })
}

const descuentoQueCambioDeAlcance = (nombre: string) =>
  new ForbiddenError(
    `El descuento «${nombre}» cambió mientras lo aplicabas: ya no se puede usar en toda la cuenta. Quítalo de la cuenta para cobrar.`,
    DESCUENTO_DE_CUENTA_SIN_AUTORIZACION,
  )

/**
 * D6: el rastro del descuento de cuenta (libre o del catálogo; no el cupón ni el del cliente, que tienen el suyo), en la MISMA
 * transacción: `DISCOUNT_APPLIED` con quién lo puso y quién lo autorizó, como el de Mesas. Si entró de la cola sin permiso ni PIN,
 * `DESCUENTO_SIN_PERMISO_SIN_RED` (también sin fila: una promoción).
 */
async function anotarDescuentoDeCuentaEnTx(
  tx: TxConReintento,
  venueId: string,
  input: CreateOrderInput,
  orderId: string,
  fila: Prisma.OrderDiscountUncheckedCreateInput | null,
  autoridad: AutoridadDeLaCuenta,
  /** La etiqueta del catálogo que la fila del importe libre lleva (su id se escribe después de confirmar el uso, D17 v2). */
  etiquetaDeLaFila?: string,
  /** hz:2eb4740a:D1: de la cola, el descuento por id que el dueño ya había quitado y cómo estaba (uno borrado deja la fila sin liga). */
  quitado?: { discountId: string; sinRed: boolean; estado: string } | null,
): Promise<void> {
  if (!fila && !autoridad.sinPermiso && !autoridad.comboSinPermiso) return
  // Codex r4 #8: en la bitácora, quien lo puso es quien lo hizo (la sesión o quien pidió el PIN), no el vendedor elegido de la fila.
  const aplico = autoridad.aplico ?? (await membresiaDeLaSesion(tx, venueId, input.performedBy)) ?? fila?.appliedById ?? null
  // B v2 (Codex B r2 #6, plan r1 #6): el combo sin permiso lleva SU marca, aparte de la cuenta que sí autorizó el PIN (la misma que
  // deja una venta de la cola con puro combo).
  if (autoridad.comboSinPermiso) {
    await writeLegacyActivityAuditTx(tx, {
      staffId: input.performedBy ?? null,
      venueId,
      action: 'DESCUENTO_SIN_PERMISO_SIN_RED',
      entity: 'Order',
      entityId: orderId,
      data: {
        orderId,
        discountId: null,
        nombre: null,
        amount: 0,
        aplicadoPor: aplico,
        autorizadoPor: null,
        externalId: input.externalId ?? null,
      },
    })
  }
  if (!fila && !autoridad.sinPermiso) return
  await writeLegacyActivityAuditTx(tx, {
    staffId: input.performedBy ?? null,
    venueId,
    action: autoridad.sinPermiso ? 'DESCUENTO_SIN_PERMISO_SIN_RED' : 'DISCOUNT_APPLIED',
    entity: 'Order',
    entityId: orderId,
    data: {
      orderId,
      // B v2 (Codex código r1 #3): el descuento que la fila de verdad lleva; una fila manual no hereda el id que pidió el cuerpo.
      discountId: fila ? (fila.discountId ?? etiquetaDeLaFila ?? null) : (input.descuentoDeCatalogoId ?? input.orderDiscountId ?? null),
      nombre: fila?.name ?? null,
      amount: fila ? Number(fila.amount) : 0,
      aplicadoPor: aplico,
      // Codex código r2 #4: quien firma la fila (el del regalo manda sobre el PIN de cuenta, `firmasDelDescuentoLibre`), el mismo aquí.
      autorizadoPor: fila?.authorizedById ?? autoridad.autorizadoPor ?? null,
      ...(autoridad.sinPermiso ? { externalId: input.externalId ?? null } : {}),
      ...quitado,
    },
  })
}

const AVISO_DESCUENTO_SIN_PERMISO = 'DESCUENTO_SIN_PERMISO' satisfies AvisoVentaSinRed
const AVISO_PRECIO_CAMBIADO = 'PRECIO_CAMBIADO' satisfies AvisoVentaSinRed

/**
 * D652: el rastro del cupón que la TPV vieja no identificó, en la MISMA transacción que la orden (si falla, la venta no se guarda).
 * Es el de «precio cambiado sin red» con su propio motivo; `avisarVentaSinRed` lo encuentra por la llave y no lo repite (tampoco el
 * aviso de «saldo pendiente» del pago, que llega con la misma llave). Nunca inventa el descuento: sólo dice cuánto falta.
 */
async function anotarCuponSinIdentificarEnTx(
  tx: TxConReintento,
  venueId: string,
  input: CreateOrderInput,
  orderId: string,
  vendedor: string | null,
): Promise<Omit<DatosDelAviso, 'terminalSerial'>> {
  const cobradoCents = input.cuponSinIdentificar!.totalCents
  const orden = await tx.order.findUnique({ where: { id: orderId }, select: { total: true } })
  const faltanCents = orden ? aCentavos(orden.total) - cobradoCents : null
  const motivo =
    'se cobró con un cupón sin conexión que la terminal no pudo identificar y la orden quedó a precio lleno' +
    (faltanCents !== null && faltanCents > 0 ? `: revisa los $${(faltanCents / 100).toFixed(2)} que faltan` : '')
  const externalId = normalizeExternalId(input.externalId) ?? orderId
  await writeLegacyActivityAuditTx(tx, {
    staffId: vendedor,
    venueId,
    action: `VENTA_SIN_RED_${AVISO_PRECIO_CAMBIADO}`,
    entity: 'VentaSinRed',
    entityId: externalId,
    data: {
      terminalSerial: input.terminalSerialNumber ?? null,
      montoCents: cobradoCents,
      motivo,
      orderId,
      origen: 'CUPON_SIN_IDENTIFICAR',
      faltanCents,
    },
  })
  return { externalId, orderId, motivo, montoCents: cobradoCents }
}

/** El índice `@@unique([venueId, externalId])` de `Order`. Forma del P2002 medida contra Postgres (Task 4). */
export const UNICO_LLAVE_DE_LA_ORDEN: UnicoParcial = { indice: 'Order_venueId_externalId_key', columnas: ['venueId', 'externalId'] }

/**
 * La llave de línea es `@@unique([orderId, externalId])`: repetida en el MISMO pedido, el alta truena con un P2002 que no
 * es la carrera de la orden (sin ganadora ⇒ 500, y la cola reintentaría para siempre). La primera la conserva; las
 * repetidas viajan sin ella: su precio se decide igual, sólo pierden la correlación del reintento.
 */
function sinLlavesDeLineaRepetidas(items: CreateOrderItemInput[]): CreateOrderItemInput[] {
  const vistas = new Set<string>()
  return items.map(item => {
    if (typeof item.externalId !== 'string' || !item.externalId) return item
    if (!vistas.has(item.externalId)) {
      vistas.add(item.externalId)
      return item
    }
    return { ...item, externalId: undefined }
  })
}

/**
 * Construye las filas de `OrderItem` de una lista de items del cliente, con TODA la
 * aritmética de dinero: precio del producto, modificadores, venta por peso
 * (cuantizada a 3 decimales ANTES del redondeo a centavos) y descuentos por línea.
 *
 * 🔴 EXTRAÍDO PARA COMPARTIR, NO PARA REESCRIBIR. `createOrderWithItems` y los vales
 * por área (`areaTicket.mobile.service.ts`) DEBEN producir importes idénticos al
 * centavo: el cliente de Culiacán migra desde un sistema cuyos totales ya cuadran con
 * los nuestros (0.224 × 164.00 → 36.74), y dos implementaciones paralelas divergen
 * en cuanto alguien toque una. Una sola función, un solo redondeo.
 *
 * @param fulfillmentAreaId área que estampa cada línea (vales por área §5.3). Lo
 *   resuelve el SERVER desde `Terminal.fulfillmentAreaId`; `null`/undefined deja las
 *   líneas sin área ("se entrega en la caja, al momento"), que es el caso de todos
 *   los flujos que no son vales.
 * @param precioMostrado activa «se cobra el precio que vio el cliente» (la venta de mostrador, emitir un vale y los sueltos de una venta de
 *   vales). SIN él, todo queda como siempre: `displayedUnitPrice`/`catalogAt` se ignoran aunque vengan (vale de caja externa,
 *   presupuestos), no se consulta el historial y no hay 409. Lo mismo `adjustedUnitPrice` (D12): sin él, se ignora.
 * @param db cliente de la transacción de quien llama; sin él, `prisma`. Quien lo pasa ya hizo el chequeo de preparación
 *   antes de abrir su transacción (ese chequeo consulta con su propio cliente).
 */
export async function buildOrderItemsData(
  venueId: string,
  items: CreateOrderItemInput[],
  fulfillmentAreaId?: string | null,
  precioMostrado?: { horaDeLaVenta: Date; llegada?: Date; rechazarSiNoSeReconoce: boolean; revisaPorRenglon?: boolean },
  db?: Prisma.TransactionClient,
  /** `customerId`: para saber si el descuento automático de un grupo es de esta persona (hz:2eb4740a:D14). */
  compAuthority?: Pick<CreateOrderInput, 'canCompItems' | 'performedBy' | 'aprobacionDelDescuento' | 'isOfflineReplay' | 'customerId'>,
  /**
   * D11: en una venta con vales no entra un descuento con tope de usos (`descuentoConTopeEnVales.ts`); `VALE` = área, `CAJA` = suelto.
   * hz:3d4be3d8:D3: con `VALE`, `autoDiscount` también se ignora: un vale nunca lleva el descuento que la caja pone sola.
   */
  opciones?: {
    sinDescuentosConTope?: 'VALE' | 'CAJA'
    /**
     * hz:5fad4f26:D13: revisa los límites de cada grupo de extras del producto (`extrasDeLaVenta.ts`) y devuelve las faltas en
     * `faltasDeExtras`. NUNCA rechaza: el POS de ANDROID cobra el efectivo antes de crear la orden y sus casillas no respetan el máximo
     * del grupo, así que un 400 aquí dejaría dinero sin venta. Quien llama las marca en la bitácora. Sin la opción no se revisa (vales).
     */
    revisarExtras?: boolean
  },
): Promise<{
  /** D13: lo que no cumple los límites de los grupos de extras, en español; vacío si cumple o si no se pidió revisar. Sólo informa. */
  faltasDeExtras: string[]
  itemsData: any[]
  subtotal: number
  itemDiscountTotal: number
  discounts: Array<{ id: string; [key: string]: any }>
  modifierSkus: Record<string, string | null>
  /** Vales por área: qué descuenta cada extra AL EMITIR (la foto de `modifiersSnapshot.inventario`, encargo 27771e). */
  modifierInventory: Record<string, InventarioDelExtra>
  cambiosDePrecio: CambioDePrecio[]
  preciosRespetados: PrecioRespetado[]
  /** D12: los renglones con «Ajuste de precio» (su `id` ya viaja en `itemsData`) y los pesos que cada uno descuenta. */
  ajustesDePrecio: Array<{ itemId: string; pesos: number }>
  /** Encargo f998c8: el motivo de cada renglón con descuento o ajuste que lo trajo (su `id` ya viaja en `itemsData`). */
  motivosPorRenglon: Map<string, MotivoDeDescuento>
  /** hz:2eb4740a:D1: de la cola, el descuento ya borrado de cada renglón (su `id` ya viaja en `itemsData`; no queda liga que seguir). */
  borradosPorRenglon: Map<string, any>
  /** hz:2eb4740a:D1: de la cola, los descuentos que hoy ya no entrarían en su renglón (a qué aplica, compra mínima). Para la bitácora. */
  yaNoEntrarian: Set<string>
  /** D7 v16: los renglones que el cliente vio a otro importe (sólo con `precioMostrado.revisaPorRenglon`). Vacío = todos cuadran. */
  renglonesDistintos: RenglonDistinto[]
  /** hz:3d4be3d8:D3: los renglones que la caja rebajó sola (su `id` ya viaja en `itemsData`), y los de la cola cuya firma no es nuestra. */
  automaticos: AutomaticoDelRenglon[]
}> {
  // Validate items array
  if (!items || items.length === 0) {
    throw new BadRequestError('At least one item is required')
  }

  if (!db) await assertPreparationAuthoringAccess(venueId, items)
  const cliente = db ?? prisma

  let subtotal = 0
  let itemDiscountTotal = 0
  const ajustesDePrecio: Array<{ itemId: string; pesos: number }> = []
  const motivosPorRenglon = new Map<string, MotivoDeDescuento>()
  /** hz:2eb4740a:D1: el renglón de la cola cuyo descuento ya no existe: sin liga en el renglón, su fila de descuento sale de aquí. */
  const borradosPorRenglon = new Map<string, any>()
  const yaNoEntrarian = new Set<string>()
  const renglonesDistintos: RenglonDistinto[] = []
  const automaticos: AutomaticoDelRenglon[] = []
  // D7 v16 (r17 #2): el importe del renglón ya con su descuento contra el que vio el cliente; la cortesía se valora después (fuera).
  const compararRenglon = (item: CreateOrderItemInput, total: number, descuento: number) => {
    const vistoCents = precioMostrado?.revisaPorRenglon && !item.isCortesia ? precioMostradoValido(item.displayedLineTotal) : null
    const valoradoCents = Math.round((total - descuento) * 100)
    if (vistoCents !== null && vistoCents !== valoradoCents)
      renglonesDistintos.push({ externalId: typeof item.externalId === 'string' ? item.externalId : null, vistoCents, valoradoCents })
  }

  const productInputs = items.filter(
    (item): item is CreateOrderItemInput & { productId: string } => typeof item.productId === 'string' && item.productId.length > 0,
  )
  const customInputs = items.filter(item => !item.productId)

  // Fetch products and validate
  const uniqueProductIds = [...new Set(productInputs.map(item => item.productId))]
  const products =
    uniqueProductIds.length > 0
      ? await cliente.product.findMany({
          where: {
            id: { in: uniqueProductIds },
            venueId,
          },
          include: {
            category: {
              select: { name: true },
            },
          },
        })
      : []

  if (products.length !== uniqueProductIds.length) {
    const foundIds = products.map(p => p.id)
    const missingIds = uniqueProductIds.filter(id => !foundIds.includes(id))
    throw new BadRequestError(`Products not found: ${missingIds.join(', ')}`, 'PRODUCT_NOT_FOUND', { productIds: missingIds })
  }

  // Fetch all modifiers if any items have modifiers
  const allModifierIds = productInputs.flatMap(item => item.modifierIds || [])
  const modifiers =
    allModifierIds.length > 0
      ? await cliente.modifier.findMany({
          where: {
            id: { in: allModifierIds },
            group: {
              venueId, // Security: Only fetch modifiers that belong to this venue
            },
          },
        })
      : []
  // 🔴 Codex servidor r2 (P2): un extra que ya no está (el dueño lo borró —borrado físico— o es de otro negocio) es un 400 explícito
  // ANTES de leer su nombre o su precio. Antes era un TypeError ⇒ 500: la cola de la terminal reintentaba para siempre y el gerente no
  // recibía aviso. Un 400 es definitivo para la terminal y su aviso (RECHAZADA) pide registrarla a mano. Vale para todo llamador.
  const extrasQueNoEstan = [...new Set(allModifierIds)].filter(id => !modifiers.some(m => m.id === id))
  if (extrasQueNoEstan.length > 0) {
    throw new BadRequestError('Un extra de esta venta ya no existe en el catálogo', 'MODIFIER_NOT_FOUND', { modifierIds: extrasQueNoEstan })
  }

  // hz:5fad4f26:D13: los límites de cada grupo de extras del producto, con la misma lectura de extras de arriba. Sólo se informan.
  const faltasDeExtras = opciones?.revisarExtras
    ? await faltasDeLosExtrasDeLaVenta(
        cliente,
        venueId,
        productInputs.map(item => ({
          productId: item.productId,
          productName: products.find(p => p.id === item.productId)?.name ?? 'Producto',
          modifierIds: item.modifierIds || [],
        })),
        modifiers,
      )
    : []

  logger.info(`📱 [ORDER.MOBILE] Validated ${products.length} products, ${modifiers.length} modifiers, ${customInputs.length} custom items`)

  // Fetch + validate per-item discounts (mirrors order.tpv.service.ts createOrderWithItems:
  // discount must exist, belong to this venue, and be active/within its validity window +
  // usage cap — see src/services/shared/discount.service.ts). TPV rejects the whole order
  // on any invalid/foreign discountId rather than silently ignoring it; mobile mirrors that.
  const discountIds = [...new Set(items.map(item => item.discountId).filter((id): id is string => !!id))]
  const discounts = discountIds.length
    ? await cliente.discount.findMany({
        where: {
          id: { in: discountIds },
          venueId,
        },
      })
    : []

  // hz:2eb4740a:D1: la venta de la cola ya se cobró en efectivo con ese descuento. Que el dueño lo haya borrado, apagado, vencido o
  // cambiado a qué aplica mientras tanto no la rechaza (el dinero ya está en el cajón): entra y queda dicho en la bitácora.
  const enLaCola = precioMostrado?.llegada != null
  const exigir = (discount: { id: string }, regla: () => unknown) => {
    try {
      regla()
    } catch (e) {
      if (!enLaCola) throw e
      yaNoEntrarian.add(discount.id)
    }
  }
  if (enLaCola && discounts.length !== discountIds.length) {
    const borrados = await descuentosBorrados(
      cliente,
      venueId,
      discountIds.filter(id => !discounts.some(discount => discount.id === id)),
    )
    discounts.push(...(borrados as unknown as typeof discounts))
  }

  if (discounts.length !== discountIds.length) {
    const foundIds = discounts.map(discount => discount.id)
    const missingIds = discountIds.filter(id => !foundIds.includes(id))
    throw new BadRequestError(`Descuento no encontrado o no pertenece a esta sucursal: ${missingIds.join(', ')}`)
  }

  // 🔴 D11: con la MISMA lectura que calcula la rebaja y antes de `validateDiscountActive`, la aprobación y la cortesía (un descuento ya
  // agotado recibe este texto). Promesa v3.2: NO se adelanta la lectura (Codex r6 #1: cambiaba qué descuento aceptaban Mostrador y la caja
  // externa si el dueño lo editaba en ese instante); un producto, un extra o un descuento que ya no está frena antes, sin guardar nada.
  if (opciones?.sinDescuentosConTope) rechazarSiAlgunoTieneTope(discounts, opciones.sinDescuentosConTope)
  if (!enLaCola) discounts.forEach(discount => validateDiscountActive(discount))
  // Estos son los descuentos que se van a calcular, no la foto previa del middleware. También protege a los cuatro callers de vales.
  if (discounts.some(discount => discount.type === 'COMP') && (compAuthority?.canCompItems !== true || !compAuthority.performedBy)) {
    throw new ForbiddenError('No tienes permiso para dar cortesías')
  }

  // D4: un % o fijo que pide aprobación, con la acreditación de la ruta (PIN o `tpv-orders:discount`); también en los vales. D4 r5:
  // una venta de la cola ya se cobró y entra sin ella (la creación la registra sin aprobador y con rastro).
  if (discounts.some(pideAprobacionDeGerente) && !compAuthority?.aprobacionDelDescuento && compAuthority?.isOfflineReplay !== true) {
    throw sinAprobacionDelDescuento()
  }

  // hz:3d4be3d8:D3: los renglones que la caja rebajó sola. En línea, uno que no se puede comprobar se quita antes de cobrar; de la cola ya
  // se cobró: entra sin él y con rastro. Un vale de área nunca lo lleva.
  const esVale = opciones?.sinDescuentosConTope === 'VALE'
  const conAutomatico = productInputs.flatMap(({ autoDiscount, discountId, isCortesia, adjustedUnitPrice, promotionRef, productId }, k) =>
    !esVale && autoDiscount != null && !discountId && !isCortesia && adjustedUnitPrice == null && !promotionRef
      ? [{ llave: String(k), autoDiscount, producto: products.find(p => p.id === productId)! }]
      : [],
  )
  const llegada = precioMostrado?.llegada ?? new Date()
  const decisiones =
    conAutomatico.length > 0
      ? await decidirAutomaticos(
          cliente,
          venueId,
          await zonaDelNegocio(venueId, cliente),
          conAutomatico.map(r => ({ ...r, autoDiscount: conHoraDeLaVenta(r.autoDiscount, precioMostrado?.horaDeLaVenta ?? llegada) })),
          llegada,
          await grupoDelCliente(cliente, venueId, compAuthority?.customerId?.trim()),
        )
      : null
  if (compAuthority?.isOfflineReplay !== true && [...(decisiones?.values() ?? [])].some(d => !d.entra)) {
    throw new BadRequestError('Un descuento de esta venta no se pudo comprobar. Quítalo y vuelve a cobrar.', AUTO_DISCOUNT_INVALIDO)
  }

  // «Se cobra el precio que vio el cliente» (`decidirPrecios`): el precio de cada línea es el de la base, salvo que la tablet haya
  // mostrado uno MENOR que fue real en su ventana; cada extra de la línea, igual. Sin activación, `precios` es `null`: cada línea va a
  // `product.price`, los extras a su `price`, y nada más cambia.
  const precios = precioMostrado ? await decidirPrecios(venueId, productInputs, { products, modifiers }, precioMostrado, cliente) : null
  const cambiosDePrecio: CambioDePrecio[] = precios?.cambios ?? []
  // En línea el cajero todavía no cobra: se le dice el total nuevo antes de tomar el dinero. Desde la cola, nunca.
  if (precioMostrado?.rechazarSiNoSeReconoce && precios?.sinReconocer) {
    throw new ConflictError('El precio de algunos productos cambió. Revisa el total antes de cobrar.', CODIGO_PRECIO_CAMBIADO, {
      priceChanges: cambiosDePrecio,
    })
  }

  // Calculate totals and prepare items data.
  // NOTE: Prices are treated as tax-inclusive (Mexico: IVA is already in price).
  // taxAmount is stored as 0 on items and order. Tax is not added on top of the price.
  // Item/order totals stay gross; discount reductions live in `discountAmount`
  // (same convention as TPV's Cobrar V1 flow — see order.tpv.service.ts).
  const productItemsData = productInputs.map((item, k) => {
    const serviceCourse = parseServiceCourseSnapshot(item.serviceCourse)
    if (item.externalId != null && (typeof item.externalId !== 'string' || item.externalId.length < 1 || item.externalId.length > 256))
      throw new BadRequestError('Identificador de producto inválido')
    const product = products.find(p => p.id === item.productId)!
    const itemModifierIds = item.modifierIds || []
    const notasDelRenglon = notasDeLasPartes(item.modifierNotes, itemModifierIds)

    // Calculate modifier total — cada extra a su precio decidido (el que vio el cliente, si se respetó).
    const decidido = precios?.decididas[k]
    const precioDelExtra = (modifierId: string) => decidido?.extras.get(modifierId) ?? modifiers.find(m => m.id === modifierId)?.price
    const modifierTotal = itemModifierIds.reduce((sum, modifierId) => {
      const precio = precioDelExtra(modifierId)
      return sum + (precio ? Number(precio) : 0)
    }, 0)

    // ─── Venta por peso (soldByWeight) ───────────────────────────────────────
    // Weighted lines carry weightQuantity (kg); the SERVER computes the money:
    // base = round(price/kg × weightKg, 2). quantity must be 1. Weight on a
    // non-weighted product (or missing weight on a weighted one) is a 400 —
    // explicit over silent (spec D4, pregunta 2).
    const rawWeightKg = item.weightQuantity != null ? Number(item.weightQuantity) : null
    const porPeso = seVendioPorPeso(product.soldByWeight, item.weightQuantity, enLaCola)
    if (porPeso) {
      if (rawWeightKg == null || !Number.isFinite(rawWeightKg) || rawWeightKg <= 0) {
        throw new BadRequestError(`El producto "${product.name}" se vende por peso: captura los kilos.`)
      }
      if (rawWeightKg < 0.001 || rawWeightKg > 99.999) {
        throw new BadRequestError(`El peso para "${product.name}" está fuera de rango (0.001–99.999 kg).`)
      }
      if (item.quantity !== 1) {
        throw new BadRequestError(`Las líneas por peso llevan cantidad 1 — cada pesada es una línea (producto "${product.name}").`)
      }
    } else if (rawWeightKg != null) {
      throw new BadRequestError(`El producto "${product.name}" no se vende por peso: agrégalo por pieza.`)
    }
    // Quantize to the PERSISTED precision (weightQuantity is Decimal(12,3)) BEFORE
    // the money math, so total == round(price × stored weight) always holds — a
    // reprint or a >3-decimal scale reading can't diverge by a cent (review
    // 2026-07-19, fix #3). Mirrors order.tpv.service.ts.
    const weightKg = rawWeightKg != null ? Math.round(rawWeightKg * 1000) / 1000 : null

    // Calculate item total: (product price + modifiers) * quantity.
    // Weighted: base = la cuenta de las apps, round(kg × centavos/kg), + modifiers (quantity is 1); iOS < 1.15.2 y la TPV,
    // la vieja (`importePorPesoDeLaPeticionCents`).
    // El precio es el de la LÍNEA (el respetado o el de la base); peso, extras y descuento de línea no cambian.
    const precio = decidido?.producto ?? product.price
    const lineBase = porPeso ? importePorPesoDeLaPeticionCents(Number(precio), weightKg!) / 100 : Number(precio) * item.quantity
    const itemTotal = lineBase + modifierTotal * item.quantity
    subtotal += itemTotal

    const appliedDiscount = item.discountId ? discounts.find(discount => discount.id === item.discountId)! : null
    if (appliedDiscount) {
      exigir(appliedDiscount, () =>
        validateDiscountScopeForItem(appliedDiscount, { productId: product.id, categoryId: product.categoryId }),
      )
    }
    const automatico = decisiones?.get(String(k))

    // «Ajuste de precio» (D12): la caja bajó a mano el precio del producto. Se guarda como descuento del renglón; sin
    // cortesía, y sólo si baja el precio que decidió el servidor (si no, o si es 0, se ignora, nunca un 400). Todo en centavos enteros:
    // por peso `round(kg × ajuste)`, nunca pasando por pesos ($100.05/kg × 0.300 kg = $30.02 en las tres apps).
    const ajusteCents = precioMostrado && !item.isCortesia ? precioMostradoValido(item.adjustedUnitPrice) : null
    const lineaAjustadaCents =
      ajusteCents !== null && ajusteCents >= 1 && ajusteCents < Math.round(Number(precio) * 100)
        ? porPeso
          ? Math.round(weightKg! * ajusteCents)
          : ajusteCents * item.quantity
        : null
    const ajuste = lineaAjustadaCents !== null ? roundPesos(Math.max(0, lineBase - lineaAjustadaCents / 100)) : 0
    // Encargo 1afe04 (founder «A», 15-nov): un ajuste que sí baja el precio pide la acreditación de la ruta (`tpv-orders:discount` o
    // el PIN del encargado), como un descuento con «Requiere aprobación». Falla cerrado. Una venta de la cola ya se cobró: entra
    // (la creación la registra sin aprobador, con rastro y aviso al dueño).
    if (ajuste > 0 && !compAuthority?.aprobacionDelDescuento && compAuthority?.isOfflineReplay !== true) {
      throw sinAprobacionDelAjuste()
    }

    let lineDiscount = 0
    // Con el ajuste honrado (`lineaAjustadaCents`), el catálogo va en centavos aunque el descuento manual redondee a 0 (peso): las apps igual.
    if (appliedDiscount && lineaAjustadaCents !== null) {
      // El mínimo de compra se juzga contra la línea SIN ajuste (como hoy: una venta sin red no puede quedar sin crearse por un
      // 400); el monto pega sobre la línea ajustada, armada desde centavos enteros (100 − 19.71 daría 80.2899…, un centavo menos).
      exigir(appliedDiscount, () => calculateDiscountPesos(appliedDiscount, itemTotal)) // sólo para que lance si no llega al mínimo
      // El monto, en centavos enteros y redondeando como las apps (`calculateDiscountCents`): en pesos flotantes difiere un centavo.
      const baseAjustadaCents = lineaAjustadaCents + Math.round(modifierTotal * 100) * item.quantity
      lineDiscount = calculateDiscountCents(appliedDiscount, baseAjustadaCents) / 100
    } else if (appliedDiscount) {
      // «El centavo» (30-oct): también sin ajuste, el monto en centavos enteros como las apps ($21.35 al 10 %: 2.14, no 2.13);
      // en pesos flotantes una venta sin red de tres renglones así quedaba PARCIAL. El mínimo de compra se sigue exigiendo.
      // hz:2790c379:D8: en un VALE se juzga con los precios de HOY, como antes de respetar el que vio el cliente: el más bajo de cada parte
      // puede quedar abajo del mínimo aunque ni lo visto ni lo de hoy lo estén, y un vale no se rechaza por precio.
      const deHoy = () =>
        (product.soldByWeight
          ? importePorPesoDeLaPeticionCents(Number(product.price), weightKg!) / 100
          : Number(product.price) * item.quantity) +
        itemModifierIds.reduce((sum, modifierId) => sum + Number(modifiers.find(m => m.id === modifierId)?.price ?? 0), 0) * item.quantity
      exigir(appliedDiscount, () => calculateDiscountPesos(appliedDiscount, esVale ? deHoy() : itemTotal)) // sólo para que lance si no llega al mínimo
      lineDiscount = calculateDiscountCents(appliedDiscount, Math.round(itemTotal * 100)) / 100
    } else if (automatico?.entra) {
      const cantidad = { piezas: item.quantity, gramos: weightKg != null ? Math.round(weightKg * 1000) : null }
      lineDiscount = rebajaDelAutomaticoCents(automatico.rebaja, Math.round(itemTotal * 100), cantidad) / 100
    }
    // Una rebaja de 0 centavos no es descuento: el renglón queda como si nada.
    const quedaElAutomatico = automatico !== undefined && (!automatico.entra || lineDiscount > 0)
    const discountAmount = ajuste > 0 ? roundPesos(ajuste + lineDiscount) : lineDiscount
    itemDiscountTotal += discountAmount
    compararRenglon(item, itemTotal, discountAmount)
    // Encargo f998c8: un renglón con descuento o ajuste y motivo lleva id propio, para que su fila de descuento lo copie.
    const motivo = appliedDiscount || ajuste > 0 ? motivoDelDescuento(item.discountReason, item.discountReasonComment) : {}
    const tieneMotivo = Object.keys(motivo).length > 0
    const borrado = (appliedDiscount as { borrado?: true } | null)?.borrado === true
    const id = ajuste > 0 || tieneMotivo || borrado || quedaElAutomatico ? cuid() : null
    if (id && borrado) borradosPorRenglon.set(id, appliedDiscount)
    if (id && ajuste > 0) ajustesDePrecio.push({ itemId: id, pesos: ajuste })
    if (id && quedaElAutomatico) automaticos.push({ itemId: id, producto: product.name, decision: automatico, pesos: lineDiscount })
    if (id && tieneMotivo) motivosPorRenglon.set(id, motivo)

    return {
      ...(id ? { id } : {}),
      productId: item.productId,
      ...(serviceCourse ? { serviceCourse: serviceCourse as Prisma.InputJsonValue, course: legacyCourseForSnapshot(serviceCourse) } : {}),
      ...(item.externalId ? { externalId: item.externalId } : {}),
      productName: product.name,
      productSku: product.sku,
      categoryName: product.category?.name || null,
      quantity: item.quantity,
      unitPrice: new Prisma.Decimal(Number(precio)),
      weightQuantity: porPeso ? new Prisma.Decimal(weightKg!) : null,
      weightUnit: porPeso ? ('KILOGRAM' as const) : null,
      discountAmount: new Prisma.Decimal(discountAmount),
      appliedDiscountId: borrado ? null : appliedDiscount?.id || (quedaElAutomatico && automatico.entra ? automatico.discountId : null),
      ...loQueRecuerda(item, llegada),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(itemTotal),
      notes: item.notes || null,
      fulfillmentAreaId: fulfillmentAreaId || null,
      modifiers: {
        create: itemModifierIds.map(modifierId => {
          const modifier = modifiers.find(m => m.id === modifierId)!
          return {
            modifierId,
            name: modifier.name,
            quantity: 1,
            price: precioDelExtra(modifierId)!,
            // D40: la nota de esta parte (la misma en cada vez que se eligió); sin nota la fila queda como siempre.
            ...(notasDelRenglon.has(modifierId) ? { notes: notasDelRenglon.get(modifierId) } : {}),
          }
        }),
      },
    }
  })

  const preciosRespetados = precios ? rastroDePreciosRespetados(productInputs, precios.decididas, { products, modifiers }) : []

  // Custom line items ("Otro importe"): no productId, client-provided name + unitPrice (cents).
  const customItemsData = customInputs.map(item => {
    const unitPrice = (item.unitPrice ?? 0) / 100 // cents -> decimal
    const itemTotal = unitPrice * item.quantity
    subtotal += itemTotal

    const appliedDiscount = item.discountId ? discounts.find(discount => discount.id === item.discountId)! : null
    if (appliedDiscount) exigir(appliedDiscount, () => validateDiscountScopeForItem(appliedDiscount, { productId: null, categoryId: null }))
    // «El centavo» (30-oct): en centavos enteros como las apps; el mínimo de compra se sigue exigiendo.
    if (appliedDiscount) exigir(appliedDiscount, () => calculateDiscountPesos(appliedDiscount, itemTotal))
    const lineDiscount = appliedDiscount ? calculateDiscountCents(appliedDiscount, Math.round(itemTotal * 100)) / 100 : 0
    itemDiscountTotal += lineDiscount
    compararRenglon(item, itemTotal, lineDiscount)
    // Tarjeta na24531d (Codex r6 #3): el «Otro importe» con descuento y motivo también lleva id propio, como el renglón de producto,
    // para que su fila de descuento copie el motivo (antes salía «Sin motivo» aunque llegara).
    const motivo = appliedDiscount ? motivoDelDescuento(item.discountReason, item.discountReasonComment) : {}
    const borrado = (appliedDiscount as { borrado?: true } | null)?.borrado === true
    const id = Object.keys(motivo).length > 0 || borrado ? cuid() : null
    if (id) motivosPorRenglon.set(id, motivo)
    if (id && borrado) borradosPorRenglon.set(id, appliedDiscount)

    return {
      ...(id ? { id } : {}),
      productId: null,
      // La llave de línea también en la línea libre (la terminal correlaciona su venta guardada). Basura ⇒ sin llave, como hoy.
      ...(typeof item.externalId === 'string' && item.externalId.length >= 1 && item.externalId.length <= 256
        ? { externalId: item.externalId }
        : {}),
      productName: item.name || 'Otro importe',
      productSku: null,
      categoryName: null,
      quantity: item.quantity,
      unitPrice: new Prisma.Decimal(unitPrice),
      discountAmount: new Prisma.Decimal(lineDiscount),
      appliedDiscountId: borrado ? null : appliedDiscount?.id || null,
      ...loQueRecuerda(item, llegada),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(itemTotal),
      notes: item.notes || null,
      fulfillmentAreaId: fulfillmentAreaId || null,
    }
  })

  const itemsData = [...productItemsData, ...customItemsData]
  // Caja externa: el SKU de cada extra, para que el vale lo congele SIN meterlo en
  // `modifiers.create` (OrderItemModifier no tiene esa columna y Prisma rechazaría la orden).
  const modifierSkus: Record<string, string | null> = Object.fromEntries(modifiers.map(modifier => [modifier.id, modifier.sku ?? null]))
  const modifierInventory: Record<string, InventarioDelExtra> = Object.fromEntries(
    modifiers.map(modifier => [modifier.id, inventarioDelExtra(modifier)]),
  )
  return {
    faltasDeExtras,
    itemsData,
    subtotal,
    itemDiscountTotal,
    discounts,
    modifierSkus,
    modifierInventory,
    cambiosDePrecio,
    preciosRespetados,
    ajustesDePrecio,
    motivosPorRenglon,
    borradosPorRenglon,
    yaNoEntrarian,
    renglonesDistintos,
    automaticos,
  }
}

/** D7 v16: un renglón que el cliente vio a un importe y el SERVIDOR valoró a otro (centavos, ya con su descuento). */
export interface RenglonDistinto {
  externalId: string | null
  vistoCents: number
  valoradoCents: number
}

function roundPesos(value: number): number {
  return Math.round(value * 100) / 100
}

/** Enums del body validados ANTES de tocar la DB (la creación de mostrador y `pay-new-order`). */
function validarOrigenYTipoDeVenta(input: Pick<CreateOrderInput, 'source' | 'orderType'>): void {
  // Enums del body validados ANTES de tocar la DB: un `source`/`orderType` inventado llegaba a
  // `tx.order.create()` y Prisma reventaba con 500 + ruta absoluta del servicio en el body
  // (hallazgo de /full-testing 2026-08-18). Es un dato inválido del cliente → 400 en español.
  if (input.source && !Object.values(OrderSource).includes(input.source as OrderSource)) {
    throw new BadRequestError(`Origen de la orden inválido: ${String(input.source)}`)
  }
  if (input.orderType && !Object.values(OrderType).includes(input.orderType as OrderType)) {
    throw new BadRequestError(`Tipo de orden inválido: ${String(input.orderType)}`)
  }
}

/** Lo que la venta de mostrador resuelve ANTES de su transacción: vence la liga del anticipo en Stripe (hz:0e9fdf20:D1). */
export interface PreparacionDeVenta {
  precioMostrado: { horaDeLaVenta: Date; llegada: Date | undefined; rechazarSiNoSeReconoce: boolean; revisaPorRenglon: boolean }
  enLaCola: boolean
  externalId: string | null
  validatedStaffId: string | undefined
  /** D13: el vendedor que mandó el aparato estaba dado de baja y la venta quedó a nombre de la sesión (deja nota). */
  vendedorDeBaja: VendedorDeBaja | null
  terminalId: string | null
  fuente: NonNullable<CreateOrderInput['source']>
  itemsNormales: CreateOrderItemInput[]
  promocionesUnicas: Array<NonNullable<CreateOrderItemInput['promotionRef']>>
  tipDecimal: number
  normalizedCustomerId: string | null
  resolvedCustomerName: string | null
  resolvedCustomerPhone: string | null
  linkedReservationId: string | null
  /** El descuento del cliente ya AUTORIZADO (si la venta lo trae): su etiqueta y quién firma su fila. */
  descuentoDelCliente: DescuentoDelClienteAutorizado | null
}

/** Lo que la fila y la bitácora del descuento del cliente necesitan, resuelto antes de la transacción. */
export interface DescuentoDelClienteAutorizado {
  /** El del catálogo si existe en el negocio; si no, `null` y el nombre genérico. */
  discountId: string | null
  name: string
  /** El descuento del catálogo, sólo para anotar `fueraDeTarifa` en la bitácora (nunca decide el monto). */
  catalogo: Parameters<typeof calcularDescuentoExactoCents>[0] | null
  /** La membresía de la SESIÓN (`performedBy ?? staffId`, D5), no la del vendedor elegido. */
  appliedById: string | null
  /** El gerente del PIN; `null` si lo autorizó el permiso propio. */
  authorizedById: string | null
  /** Quien firma la bitácora: la sesión. */
  actorId: string
}

/** La orden como la devuelve la creación (con `createdOrderInclude`). */
export type OrdenCreada = Prisma.OrderGetPayload<{ include: typeof createdOrderInclude }>
/** El dinero de la venta tal como lo calculó la creación (pesos). */
export interface VentaCalculada {
  subtotal: number
  discountDecimal: number
  total: number
  discounts: Array<{ id: string; [key: string]: any }>
  cambiosDePrecio: CambioDePrecio[]
  /** D7 v16: los renglones que el cliente vio a otro importe (`buildOrderItemsData`). */
  renglonesDistintos: RenglonDistinto[]
  /** D7 v16 (r17 #4): las definiciones de los descuentos de renglón con que se valoró la venta (la MISMA lectura). */
  descuentosDeRenglon: Array<{ id: string; [key: string]: any }>
}
export interface TotalesDePromocion {
  subtotal: number
  discount: number
  total: number
}
/** `existente`: la llave de la venta ya tenía su orden (el reintento sale con ella). */
export type VentaDeMostradorEnTx =
  | { existente: OrdenCreada }
  | {
      order: OrdenCreada
      promotionTotals: TotalesDePromocion | null
      venta: VentaCalculada
      /** hz:e0b12f00:D2: el descuento de cuenta que regala y se registró SIN permiso (cola o app vieja), en pesos: pide aviso. */
      regaloSinPermisoPesos?: number
      /** D22: los descuentos que pedían aprobación y entraron de la cola sin ella (pide aviso al dueño), con su importe en centavos. */
      sinAprobacion?: Array<{ nombre: string; importeCents: number }>
      /** Descuento del cliente (fase 2): lo que se registró, para su `DISCOUNT_APPLIED` después del commit. */
      descuentoDelCliente?: { montoPesos: number; fueraDeTarifa: boolean }
      /** D652: el cupón sin identificar ya quedó en la bitácora de la transacción; esto es su aviso, después del commit. */
      cuponSinIdentificar?: Omit<DatosDelAviso, 'terminalSerial'>
      /** D7 B: el premio ya se canjeó en la transacción y el total cuadró con el que vio el cliente (`canjearYRevisarTotalEnTx`). */
      revisado?: TotalRevisado
      /** S4: el combo se rechazó en la transacción (savepoint): la venta nace sin él y la caja recibe este resultado. */
      comboRechazado?: StampRewardOnOrderResult
      /** S5: con un combo canjeado, lo que falta cobrar (centavos, sin propina), leído en la transacción que crea la venta. */
      amountDueCents?: number
      /**
       * D19 (encargo 5b78aa): los descuentos de catálogo cuyo uso gasta esta venta y quién la subió. Se suman DESPUÉS del commit, en su
       * propia transacción corta (`terminarVentaDeMostrador`): la venta nunca toma la fila `Discount` (Codex r3 #3–#5, r4 #4–#6).
       */
      usosPorSumar: {
        ids: string[]
        quien: string | null
        /** hz:b0c28cec:D17 v2: la fila del importe libre que recibe el id de su etiqueta en la MISMA transacción que suma su uso. */
        etiqueta?: { discountId: string; orderDiscountId: string }
      }
    }
/** La venta recién creada (no la de una llave que ya existía). */
export type VentaDeMostradorCreada = Exclude<VentaDeMostradorEnTx, { existente: OrdenCreada }>

/** Las reglas de una cortesía de producto en una venta nueva: razón, sin descuento ni combo, y el permiso de la sesión. También los vales. */
export function validarCortesias(items: CreateOrderItemInput[], autoridad: Pick<CreateOrderInput, 'canCompItems' | 'performedBy'>): void {
  for (const item of items) {
    if (item.isCortesia !== undefined && typeof item.isCortesia !== 'boolean') {
      throw new BadRequestError('isCortesia debe ser un booleano')
    }
    if (!item.isCortesia) continue
    if (typeof item.cortesiaReason !== 'string' || !item.cortesiaReason.trim()) {
      throw new BadRequestError('La razón de cortesía es requerida')
    }
    if (item.externalId != null && (typeof item.externalId !== 'string' || !item.externalId || item.externalId.length > 256)) {
      throw new BadRequestError('Identificador de producto inválido')
    }
    if (item.discountId) throw new BadRequestError('Un producto no puede tener cortesía y descuento al mismo tiempo')
    if (item.promotionRef) throw new BadRequestError('Una promoción no puede darse de cortesía al crear la cuenta')
    if (autoridad.canCompItems !== true || !autoridad.performedBy) throw new ForbiddenError('No tienes permiso para dar cortesías')
  }
}

/**
 * Pone la cortesía en los renglones de `buildOrderItemsData`, sobre el bruto ya calculado con peso y extras, y devuelve cuánto se regaló.
 * `items` = los mismos que recibió el constructor (él pone primero los de producto y luego los importes libres).
 */
export function ponerCortesias(itemsData: any[], items: CreateOrderItemInput[]): Prisma.Decimal {
  const enOrdenDeCreacion = [...items.filter(i => i.productId), ...items.filter(i => !i.productId)]
  let regalado = new Prisma.Decimal(0)
  itemsData.forEach((item, index) => {
    const pedido = enOrdenDeCreacion[index]
    if (!pedido.isCortesia) return
    if (pedido.externalId) item.externalId = pedido.externalId
    item.isCortesia = true
    item.cortesiaReason = pedido.cortesiaReason!.trim()
    item.discountAmount = item.total
    regalado = regalado.plus(item.total)
  })
  return regalado
}

type RenglonRegalado = {
  id: string
  total: unknown
  productId: string | null
  productName: string | null
  cortesiaReason: string | null
}

/** El rastro de las cortesías de una venta nueva, en su transacción: UNA fila «Cortesía», su `OrderAction` y su bitácora por renglón. */
export async function registrarCortesiasEnTx(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    orderId: string
    actor: string
    /** De la cola sin red: el puesto (`StaffVenue`) de quien cobró, que firma «Lo aplicó» en vez de quien subió la venta. */
    quienCobro?: string | null
    renglones: RenglonRegalado[]
    deValeV7?: boolean
  },
): Promise<void> {
  if (p.renglones.length === 0) return
  const enCortesia = (r: RenglonRegalado) => ({ id: r.id, brutoPesos: Number(r.total), motivo: r.cortesiaReason })
  const actorStaffVenue = await tx.staffVenue.findFirst({
    where: { staffId: p.actor, venueId: p.venueId, active: true },
    select: { id: true },
  })
  await tx.orderDiscount.create({
    data: filaDeCortesias({
      orderId: p.orderId,
      renglones: p.renglones.map(enCortesia),
      appliedById: p.quienCobro ?? actorStaffVenue?.id ?? null,
      deValeV7: p.deValeV7,
    }),
  })
  await sincronizarRepartos(tx, p.orderId)
  for (const r of p.renglones) {
    const metadata = {
      orderItemId: r.id,
      productId: r.productId,
      productName: r.productName,
      lineSubtotalGivenAway: Number(r.total),
      cortesiaReason: r.cortesiaReason,
    }
    await tx.orderAction.create({
      data: accionDeCortesia({
        orderId: p.orderId,
        performedById: p.actor,
        renglon: enCortesia(r),
        productId: r.productId,
        productName: r.productName ?? 'Otro importe',
      }),
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId: p.actor,
      venueId: p.venueId,
      action: 'ITEM_COMPED',
      entity: 'OrderItem',
      entityId: r.id,
      data: { orderId: p.orderId, ...metadata },
    })
  }
}

/** 🔴 Un precio respetado nunca queda sin rastro: la fila va en la transacción de la venta y, si falla, la venta no se guarda. */
export async function anotarPreciosRespetadosEnTx(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    staffId: string | null | undefined
    order: { id: string; orderNumber: string }
    source: string
    enLaCola: boolean
    horaDeLaVenta: Date
    lineas: PrecioRespetado[]
  },
): Promise<void> {
  if (p.lineas.length === 0) return
  await writeLegacyActivityAuditTx(tx, {
    staffId: p.staffId,
    venueId: p.venueId,
    action: 'ORDER_PREVIOUS_PRICE_HONORED',
    entity: 'Order',
    entityId: p.order.id,
    data: {
      orderNumber: p.order.orderNumber,
      source: p.source,
      enLaCola: p.enLaCola,
      horaDeLaVenta: p.horaDeLaVenta.toISOString(),
      lineas: p.lineas,
    },
  })
}

export type RefDePromocion = NonNullable<CreateOrderItemInput['promotionRef']>

/** Dedupe defensivo por instancia: dos líneas con el mismo instanceId son la MISMA promoción (un doble tap del cajero), no dos combos. */
export const promocionesUnicasDe = (items: CreateOrderItemInput[]): RefDePromocion[] => [
  ...new Map(items.flatMap(it => (it.promotionRef ? [[it.promotionRef.promotionInstanceId, it.promotionRef] as const] : []))).values(),
]

/** Los componentes de un combo con tiempos de cocina llevan un id propio por instancia; sin tiempos, nada. */
export const opcionesDePreparacion = (ref: RefDePromocion): [options?: { componentExternalIdPrefix: string }] =>
  ref.selections.some(s => s.serviceCourse?.preparationVersion === 1)
    ? [{ componentExternalIdPrefix: `combo:${ref.promotionInstanceId}` }]
    : []

/**
 * La parte de `createOrderWithItems` de ANTES de su transacción (extraída sin cambiarla, S2b): valida, resuelve el personal, la
 * terminal, el cliente y la reservación, y separa las promociones. `llegada` = la hora en que llegó la petición.
 */
export async function prepararVentaDeMostrador(
  venueId: string,
  input: CreateOrderInput,
  llegada: Date = new Date(),
  /**
   * D7: la venta con premio que se revisa por su total también compara cada renglón con lo que vio el cliente (`revisaPorRenglon`). Un
   * precio que no se reconoce se rechaza aquí como en `develop` (v34, r35 #2): la caja regresa ese 409 al CARRITO con sus precios.
   */
  revisaElTotal = false,
  /** hz:ddfcd1d0:D5 (Codex r6 #1): la venta ya tiene su dinero en la mano (la máquina de efectivo): no la frena la sucursal sin ventas. */
  opciones: { dineroYaRecibido?: boolean; /** Sólo la cotización del combo (hz:ca384958:D3, S2c). */ sinFirma?: boolean } = {},
): Promise<PreparacionDeVenta> {
  // En línea, la hora de la venta es la llegada; de la cola, la captura del aparato (acotada a la llegada), y la llegada
  // también acota la ventana de cada línea (`ventanaDeLaLinea`: el reloj del aparato puede ir atrasado o adelantado).
  const enLaCola = input.isOfflineReplay === true
  const precioMostrado = {
    horaDeLaVenta: horaDeLaVenta(input, llegada),
    llegada: enLaCola ? llegada : undefined,
    rechazarSiNoSeReconoce: !enLaCola,
    // D7 v16 (r17 #2): la venta que se revisa por su total también compara cada renglón con lo que vio el cliente.
    revisaPorRenglon: !enLaCola && revisaElTotal,
  }

  // Una venta tiene que traer ALGO. Lo exigía buildOrderItemsData, que a partir
  // de aquí sólo ve las líneas normales — sin este guard, un body vacío crearía
  // una orden de $0 en vez de rechazarse.
  if (input.items.length === 0) {
    throw new BadRequestError('Se requiere al menos un producto o una promoción')
  }

  validarCortesias(input.items, input)

  if (!opciones.dineroYaRecibido) await assertVenueSalesEnabled(venueId)

  // D13 «C»: la venta de la cola con un vendedor dado de baja queda a nombre de la sesión (nota en `crearVentaDeMostradorEnTx`).
  // Una venta nueva en vivo, como hoy: 400.
  const vendedor = await validarVendedor(input.staffId, venueId, undefined, { sesion: input.sesionStaffId, deLaCola: enLaCola })
  const validatedStaffId = vendedor.staffId
  const terminalId = await terminalDelToken(venueId, input.terminalSerialNumber)
  const fuente = terminalId ? 'TPV' : input.source || 'AVOQADO_IOS'

  // Los items con `promotionRef` NO pasan por el alta normal: su precio lo
  // resuelve el motor de promociones (espejo exacto de applyAddItems en
  // sync.mobile.service.ts). Un item sin promotionRef se comporta igual que hoy.
  const itemsConPromocion = input.items.filter(it => it.promotionRef)
  const itemsNormales = sinLlavesDeLineaRepetidas(input.items.filter(it => !it.promotionRef))
  // ponytail: con combos, la base del descuento de catálogo de la cuenta (y a qué renglones toca) no está definida; ningún
  // cliente lo manda hoy (la terminal no vende promociones). Se define cuando alguien lo necesite.
  if (input.orderDiscountId && itemsConPromocion.length > 0) {
    throw new BadRequestError('El descuento de la cuenta del catálogo todavía no se puede combinar con promociones.')
  }
  // El chequeo de preparación consulta con su propio cliente: va ANTES de la transacción y con TODAS las líneas
  // (`buildOrderItemsData` con `tx` ya no lo hace).
  await assertPreparationAuthoringAccess(venueId, input.items)

  const promocionesUnicas = promocionesUnicasDe(itemsConPromocion)

  // D30: el folio ya no se arma aquí; lo pone la base al insertar la orden (`order_number_next()`).

  // Tip (cents -> decimal). In Mexico, tip is added on top of the tax-inclusive subtotal.
  const tipDecimal = (input.tip || 0) / 100
  const normalizedCustomerId = input.customerId?.trim() || null
  let resolvedCustomerName = input.customerName || null
  let resolvedCustomerPhone = input.customerPhone || null

  if (normalizedCustomerId) {
    const customer = await prisma.customer.findUnique({
      where: { id: normalizedCustomerId },
      select: {
        id: true,
        venueId: true,
        firstName: true,
        lastName: true,
        phone: true,
      },
    })

    if (!customer || customer.venueId !== venueId) {
      throw new NotFoundError('Customer not found')
    }

    if (!resolvedCustomerName) {
      const fullName = `${customer.firstName || ''} ${customer.lastName || ''}`.trim()
      resolvedCustomerName = fullName.length > 0 ? fullName : null
    }
    if (!resolvedCustomerPhone) {
      resolvedCustomerPhone = customer.phone || null
    }
  }

  // Descuento del cliente: se autoriza ANTES de escribir nada (en línea y en la cola, igual). Un 403 aquí no crea la venta.
  if (input.descuentoDelCliente && !normalizedCustomerId) {
    throw new BadRequestError('El descuento del cliente requiere el cliente de la venta')
  }
  const descuentoDelCliente = input.descuentoDelCliente
    ? await autorizarDescuentoDelCliente(venueId, input, normalizedCustomerId!, resolvedCustomerName, opciones.sinFirma === true)
    : null

  // Validate the optional reservation link belongs to this venue. We never
  // fail the sale over a bad link (a bogus id would also break the FK insert),
  // so an unknown/foreign reservationId is simply dropped with a warning.
  let linkedReservationId: string | null = null
  if (input.reservationId) {
    // hz:0e9fdf20:D1: la de HOY, por si la cambiaron de clase con el carrito armado: la liga se fue con ella.
    let reservation = await prisma.reservation.findFirst({
      where: { id: await leerReservaDeHoy(prisma, { reservationId: input.reservationId, venueId }), venueId },
      select: ANTICIPO_DE_LA_CITA,
    })
    // hz:0e9fdf20:D1: la CLIENTA puede tener abierta la liga que le mandó el personal: se vence aquí para que no la pague después de esta venta.
    if (reservation && !enLaCola) reservation = await cerrarLigaViva({ venueId, reservationId: reservation.id }, reservation)
    // hz:fa9494ad:D14: la cuenta de una reserva con anticipo pagado en línea la abre sólo su llegada, que lo aplica. Creada aquí,
    // «Llegó» la devolvería con el total completo. La de la cola se rechaza bajo el candado (`crearVentaDeMostradorEnTx`): ahí, si su
    // dinero ya se recibió, abre su caso (hz:e1c9f36f:D3, Codex r4 #7).
    const porElAnticipo =
      reservation && !enLaCola ? await rechazoPorElAnticipo(prisma, { reservationId: reservation.id, venueId }, reservation) : null
    if (porElAnticipo) throw porElAnticipo
    if (reservation) {
      // hz:0e9fdf20:D1: el folio del CARRITO, no el de hoy: con él se nombra el caso de dinero de esta venta.
      linkedReservationId = input.reservationId
    } else {
      logger.warn(
        `[createOrderWithItems] reservationId ${input.reservationId} not found in venue ${venueId}; order created without reservation link`,
      )
    }
  }

  return {
    precioMostrado,
    enLaCola,
    externalId: normalizeExternalId(input.externalId),
    validatedStaffId,
    vendedorDeBaja: vendedor.deBaja,
    terminalId,
    fuente,
    itemsNormales,
    promocionesUnicas,
    tipDecimal,
    normalizedCustomerId,
    resolvedCustomerName,
    resolvedCustomerPhone,
    linkedReservationId,
    descuentoDelCliente,
  }
}

/**
 * Descuento del cliente (fase 2, spec B6): el permiso propio manda (el token ni se lee); sin él, el PIN del gerente atado a ESTE
 * cliente y descuento, vigente, con tope ≥ el monto (leído sin gastar: sirve a varias ventas, cada una acotada). Si no, 403 con el
 * texto fijo. Una base caída al leer el token LANZA: nunca se toma por «no autorizado» ni por «sin descuento».
 */
async function autorizarDescuentoDelCliente(
  venueId: string,
  input: CreateOrderInput,
  customerId: string,
  nombreDelCliente: string | null,
  /** hz:ca384958:D3 (S2c): la cotización del combo no lee el PIN (la firma la juzga el alta real). */
  sinFirma = false,
): Promise<DescuentoDelClienteAutorizado> {
  const { discountId, montoCents } = input.descuentoDelCliente!
  let authorizedById: string | null = null
  if (input.descuentoConPermisoPropio !== true && !sinFirma) {
    const pin = await leerAutorizacionDelDescuentoConTope(venueId, input.autorizacionDelDescuento ?? undefined, customerId, discountId)
    if (!pin || montoCents > pin.topeCents) {
      throw new ForbiddenError(textoDelDescuentoSinPermiso(nombreDelCliente), DESCUENTO_DEL_CLIENTE_SIN_AUTORIZACION)
    }
    authorizedById = pin.autorizadoPor
  }
  const catalogo = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
    select: { id: true, name: true, type: true, value: true, maxDiscountAmount: true, minPurchaseAmount: true },
  })
  const actorId = input.performedBy ?? input.staffId
  return {
    discountId: catalogo?.id ?? null,
    name: catalogo?.name ?? 'Descuento del cliente',
    catalogo,
    appliedById: (await membresiaDeQuienLlama(venueId, actorId)) ?? null,
    authorizedById,
    actorId,
  }
}

/** Sólo para la bitácora: ¿lo registrado pasa lo que el catálogo daría sobre la base del SERVIDOR? Nunca cambia ni rechaza. */
function fueraDeTarifa(delCliente: DescuentoDelClienteAutorizado, montoPesos: number, basePesos: number): boolean {
  if (!delCliente.catalogo) return false
  let tarifaCents: number
  try {
    tarifaCents = calcularDescuentoExactoCents(delCliente.catalogo, Math.round(basePesos * 100))
  } catch {
    tarifaCents = 0 // por debajo de la compra mínima (o un tipo que no aplica): el catálogo no daría nada
  }
  return Math.round(montoPesos * 100) > tarifaCents
}

/**
 * Las firmas de la fila del descuento libre de la cuenta (`filaDeDescuentoDeCuenta`). Sin el del cliente, las de hoy; con él, su
 * etiqueta, la sesión como `appliedById` y como autorizador el gerente del PIN (o, si no hubo PIN, el del regalo autorizado).
 */
function firmasDelDescuentoLibre(
  appliedById: string | null,
  regalo: AutorizacionDelRegalo | null,
  delCliente: DescuentoDelClienteAutorizado | null,
  /** D6: el gerente cuyo PIN autorizó el descuento de cuenta libre (`juzgarDescuentoDeCuentaEnTx`). El del regalo manda si lo hay. */
  pinDeCuenta?: string,
): Pick<Parameters<typeof filaDeDescuentoDeCuenta>[0], 'appliedById' | 'authorizedById' | 'delCliente'> {
  if (!delCliente) {
    const authorizedById = autorizadorDelRegalo(regalo).authorizedById ?? pinDeCuenta
    return { appliedById, ...(authorizedById ? { authorizedById } : {}) }
  }
  const authorizedById = delCliente.authorizedById ?? autorizadorDelRegalo(regalo).authorizedById
  return {
    appliedById: delCliente.appliedById,
    ...(authorizedById ? { authorizedById } : {}),
    delCliente: { discountId: delCliente.discountId, name: delCliente.name },
  }
}

/** hz:539f3754:D1 · El carrito de la cita se armó para otras personas que las que dice HOY su reserva. */
export const RESERVATION_PARTY_SIZE_CHANGED = 'RESERVATION_PARTY_SIZE_CHANGED'

/**
 * hz:539f3754:D1 · ¿El carrito cobra otras personas que las de la reserva de hoy? Sólo si la reserva CAMBIÓ desde que se armó (si no,
 * la cajera cambió la cantidad a propósito) y el carrito no se ajustó (si no, el aviso se repetiría después de ajustarlo). Null = se
 * puede: sin el dato (app vieja) o sin el producto de la reserva no hay con qué comparar.
 */
function rechazoPorLasPersonas(
  reserva: { partySize: number; guestName: string | null; productId: string | null },
  personasAlArmar: number | null | undefined,
  lugares: number,
): ConflictError | null {
  if (personasAlArmar == null || !reserva.productId) return null
  if (reserva.partySize === personasAlArmar || lugares === reserva.partySize) return null
  const de = reserva.guestName?.trim() ? `La reserva de ${reserva.guestName.trim()}` : 'Esta reserva'
  const personas = `${reserva.partySize} ${reserva.partySize === 1 ? 'persona' : 'personas'}`
  return new ConflictError(
    `${de} ahora es de ${personas} y el carrito trae ${lugares}. Ajusta el carrito y vuelve a cobrar.`,
    RESERVATION_PARTY_SIZE_CHANGED,
  )
}

/**
 * Los lugares del carrito: la suma de las cantidades de sus renglones sueltos con el producto de la reserva. Si la clase va dentro de
 * un combo, ANDROID no manda las personas y aquí no se llega (Codex plan r1 #4); un combo de OTROS productos no cambia la cuenta
 * (Codex código r1 #1).
 */
const lugaresDelCarrito = (items: CreateOrderItemInput[], productId: string | null): number | null =>
  !productId ? null : items.reduce((n, i) => (!i.promotionRef && i.productId === productId ? n + (Number(i.quantity) || 0) : n), 0)

/** hz:e1c9f36f:D3 · Los rechazos por los que la venta ligada a una cita no nace: su servicio se cobra en otra cuenta. */
const RECHAZOS_DE_LA_CITA = [
  RESERVATION_ORDER_MERGED,
  RESERVATION_ORDER_EXISTS,
  RESERVATION_PREPAYMENT_NEEDS_CHECK_IN,
  DEPOSIT_ALREADY_SETTLED,
]
const esRechazoDeLaCita = (error: unknown): error is ConflictError =>
  error instanceof ConflictError && RECHAZOS_DE_LA_CITA.includes(error.code ?? '')

/**
 * El rechazo de una cita con anticipo pagado en línea, o que ya dijeron cobrada en la caja (hz:0e9fdf20:D1). Null = se puede. Si su
 * llegada ya abrió la cuenta, el anticipo está aplicado ahí y `depositStatus` sigue en PAID: se dice cuál es esa cuenta, no «marca su
 * llegada» (hz:62375354:D2, Codex r3 #4).
 */
async function rechazoPorElAnticipo(
  tx: Prisma.TransactionClient,
  cita: { reservationId: string; venueId: string },
  reserva: Parameters<typeof reservaTraeAnticipoPorAplicar>[0],
): Promise<ConflictError | null> {
  if (reserva.depositSettledAt) return new ConflictError(MENSAJE_LA_CITA_YA_SE_COBRO, DEPOSIT_ALREADY_SETTLED)
  if (!reservaTraeAnticipoPorAplicar(reserva)) return null
  // Si releer la cuenta falla, el «no» del anticipo vale igual: un 500 la caja lo toma por falta de red y da por cobrado el efectivo (Codex r4 #4).
  const porSuCuenta = await rechazoPorLaCuentaDeLaCita(tx, cita).catch(error => {
    logger.warn('[citas] no se pudo leer la cuenta de una cita con anticipo; se rechaza por el anticipo', { ...cita, error })
    return null
  })
  return porSuCuenta ?? new ConflictError(MENSAJE_LA_RESERVA_TRAE_ANTICIPO, RESERVATION_PREPAYMENT_NEEDS_CHECK_IN)
}

/**
 * hz:62375354:D2 · ¿La venta de este carrito se rechazaría HOY por su cita? El POS lo pregunta al abrir el cobro, antes de que la cajera
 * reciba el dinero. Contesta con las mismas reglas y textos que `crearVentaDeMostradorEnTx`, que es quien decide: entre esta
 * respuesta y la venta otra caja puede ganarle. Null = se puede (también un folio desconocido: la venta sólo le quita la liga).
 * hz:0e9fdf20:D1: antes vence la liga del anticipo que pidió el personal, para que la CLIENTA no la pague mientras le cobran.
 */
export async function rechazoDeCobrarLaCita(
  venueId: string,
  folioDelCarrito: string,
  /** hz:539f3754:D1: con cuántas personas se armó el carrito y cuántos lugares trae hoy; sin él no se revisan las personas. */
  carrito?: { personas: number; lugares: number },
): Promise<{ code: string; message: string } | null> {
  await cerrarLigaViva({ venueId, reservationId: await leerReservaDeHoy(prisma, { reservationId: folioDelCarrito, venueId }) })
  const rechazo = await prisma.$transaction(
    async tx => {
      const reservationId = await leerReservaDeHoy(tx, { reservationId: folioDelCarrito, venueId })
      const reserva = await tx.reservation.findFirst({
        where: { id: reservationId, venueId },
        select: {
          depositStatus: true,
          depositAmount: true,
          depositSettledAt: true,
          refundStatus: true,
          partySize: true,
          guestName: true,
          productId: true,
        },
      })
      if (!reserva) return null
      const cita = { reservationId, venueId }
      return (
        (await rechazoPorElAnticipo(tx, cita, reserva)) ??
        (await rechazoPorLaCuentaDeLaCita(tx, cita)) ??
        (carrito ? rechazoPorLasPersonas(reserva, carrito.personas, carrito.lugares) : null)
      )
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  return rechazo && { code: rechazo.code!, message: rechazo.message }
}

/**
 * hz:e1c9f36f:D3 · Lo que sale de `createOrderWithItems` cuando su venta ligada a una cita falló:
 * - el choque del índice de «una cuenta por reserva» sale como un 409 que dice cuál es esa cuenta, no como un 500 (ANDROID guarda un
 *   500 como «sin conexión» y le dice a la cajera que sí se cobró): `rechazoPorLaCuentaDeLaCita` (Codex r2 #1 y r4 #1);
 * - si es una venta de la cola sin red y no es «Pagar después», el dinero ya se recibió y la venta no nace: se abre su caso en la
 *   bandeja de casos de dinero (regla «Dinero: siempre hay un control»; Codex r2 #3), una sola vez por venta (llave por su
 *   `externalId`). También si la cita trae un anticipo en línea sin aplicar (Codex r4 #7). El importe no se sabe (el cobro viaja en
 *   otra petición que ya no sale): va «—»;
 * - a la cola le contesta 400 y no 409, con el mismo código: las apps ya instaladas sólo enseñan el motivo del servidor en
 *   «Operaciones por revisar» con un 400; con un 409 dicen «reintenta cuando el servidor esté disponible» (Codex r4 #2).
 * Si el caso no se puede escribir, sale ESE error (500) y no el rechazo: la cola la vuelve a mandar en vez de darla por resuelta sin
 * dejar rastro del dinero (Codex r3 #5).
 */
async function rechazoDeVentaDeCitaUnida(
  venueId: string,
  input: CreateOrderInput,
  folioDelCarrito: string | null,
  externalId: string | null,
  error: unknown,
): Promise<unknown> {
  const choco = esChoqueDelUnico(error, UNICO_CUENTA_DE_LA_RESERVA)
  if (!folioDelCarrito || (!choco && !esRechazoDeLaCita(error))) return error
  // En línea el rechazo ya dice todo: sin otra lectura que, con la base llena, lo cambiaría por un 500 (Codex r2 #2).
  if (!choco && input.isOfflineReplay !== true) return error
  // hz:ca62cbc2:D1: la cuenta y el caso son de la reserva de hoy, no del folio de antes de un cambio de clase. Todo se lee en la misma
  // foto: otro cambio a media lectura se llevaría la cuenta y saldría el 500 (Codex r1 #2).
  const { reservationId, porSuCuenta } = await prisma.$transaction(
    async tx => {
      const reservationId = await leerReservaDeHoy(tx, { reservationId: folioDelCarrito, venueId })
      return { reservationId, porSuCuenta: choco ? await rechazoPorLaCuentaDeLaCita(tx, { reservationId, venueId }) : null }
    },
    // Espera por conexión como una consulta suelta (10 s), no los 2 s de una transacción.
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 10_000 },
  )
  const rechazo = porSuCuenta ?? error
  if (!esRechazoDeLaCita(rechazo)) return rechazo
  if (input.isOfflineReplay !== true) return rechazo
  const paraLaCola = new BadRequestError(rechazo.message, rechazo.code)
  if (input.payLater === true) return paraLaCola
  await abrirCasos(prisma, [
    {
      category: CATEGORIA_DINERO_DE_CITA_CON_CUENTA,
      // Sin llave, el folio del carrito: el de hoy cambia con otro cambio de clase y abriría dos casos (Codex r1 #3).
      key: `cita-con-cuenta:${venueId}:${externalId ?? folioDelCarrito}`,
      venueId,
      amount: null,
      reservationId,
      expectedState: { motivo: rechazo.code === DEPOSIT_ALREADY_SETTLED ? MOTIVO_OTRO_COBRO_DE_LA_CITA : rechazo.message },
      observedState: {
        externalId,
        metodoDePago: input.metodoDePago ?? null,
        origen: input.source ?? null,
        productos: input.items.length,
      },
    },
  ])
  return paraLaCola
}

/**
 * hz:539f3754:D1 · Bajo el candado de la reserva: si el carrito se armó para otras personas que las de hoy, en línea la venta no nace
 * (409, el mismo texto que la revisión). La de la cola ya recibió el dinero: entra, y en la misma transacción abre UN caso de dinero
 * por venta con lo que falta (o sobra) cobrar. «Pagar después» en línea también se rechaza: la cuenta nacería corta.
 */
async function revisarLasPersonasDeLaCita(
  tx: Prisma.TransactionClient,
  venueId: string,
  input: CreateOrderInput,
  reservationId: string,
  externalId: string | null,
): Promise<void> {
  if (input.personasDeLaCita == null) return
  const reserva = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: { partySize: true, guestName: true, productId: true },
  })
  if (!reserva) return
  const lugares = lugaresDelCarrito(input.items, reserva.productId)
  if (lugares == null) return
  const rechazo = rechazoPorLasPersonas(reserva, input.personasDeLaCita, lugares)
  if (!rechazo) return
  // Si la cita ya tiene su cuenta, manda el «cóbrala ahí» de siempre: ajustar el carrito no serviría (Codex código r1 #2). Se lanza
  // aquí y no se deja al índice, que ya no protege si esa cuenta se cancela antes del alta (r2 #1); en la cola lo convierte en 400 y
  // su caso `rechazoDeVentaDeCitaUnida`, como el de la cuenta unida.
  const porSuCuenta = await rechazoPorLaCuentaDeLaCita(tx, { reservationId, venueId })
  if (porSuCuenta) throw porSuCuenta
  if (input.isOfflineReplay !== true) throw rechazo
  // «Pagar después» de la cola: no se recibió dinero, sólo nacería una deuda corta. Va a «Operaciones por revisar» con el motivo (400,
  // como los rechazos de la cita de D2), sin caso de dinero (Codex plan r1 #2).
  if (input.payLater === true) throw new BadRequestError(rechazo.message, rechazo.code)
  await abrirCasos(tx, [
    {
      category: CATEGORIA_DINERO_DE_CITA_CON_OTRAS_PERSONAS,
      key: `cita-personas:${venueId}:${externalId ?? reservationId}`,
      venueId,
      // Lo cobrado de menos no se sabe aquí (precio que vio el cliente, descuentos, cortesías; el cobro viaja aparte): «—», y la
      // evidencia para conciliar (Codex plan r1 #5).
      amount: null,
      reservationId,
      expectedState: { motivo: rechazo.message, personasDeLaReserva: reserva.partySize, lugaresCobrados: lugares },
      observedState: {
        externalId,
        personasAlArmar: input.personasDeLaCita,
        metodoDePago: input.metodoDePago ?? null,
        payLater: input.payLater ?? null,
      },
    },
  ])
}

/**
 * El cuerpo de la transacción de `createOrderWithItems` (extraído sin cambiarlo, S2b): con la transacción de quien llama, nunca
 * abre otra ni usa `prisma`. Lo llaman `createOrderWithItems` y `payGiftCardOnNewOrder` (crear y cobrar con saldo juntos, Q58).
 */
export async function crearVentaDeMostradorEnTx(
  tx: TxConReintento,
  venueId: string,
  input: CreateOrderInput,
  prep: PreparacionDeVenta,
  /** hz:ddfcd1d0:D5: el id que quien llama ya declaró con `declararSinVentaNuevaEnTx` (sin él, el de siempre). */
  idDeLaVenta?: string,
  /**
   * Sólo `cotizarComboEnVentaNueva` (hz:ca384958:D3): el alta «de mentiras» que se deshace. Folio propio (no avanza la secuencia) y el
   * cupón sin su candado. Lo demás (llave, mesa, reserva, cobro) quien la llama ya lo quitó de la venta.
   */
  simulacro?: { folio: string },
): Promise<VentaDeMostradorEnTx> {
  const {
    precioMostrado,
    enLaCola,
    externalId,
    validatedStaffId,
    terminalId,
    fuente,
    itemsNormales,
    promocionesUnicas,
    tipDecimal,
    normalizedCustomerId,
    resolvedCustomerName,
    resolvedCustomerPhone,
  } = prep
  let { linkedReservationId } = prep
  // 🔴 Una venta, una orden. Con llave, PRIMERO su candado (antes que el de la mesa; nadie más toma esta clave) y la
  // re-verificación: un reintento que llega mientras el primer intento sigue en vuelo espera aquí y sale con ESA orden,
  // nunca con un 409 por un precio que ya se aceptó. Así un 409 de abajo queda acreditado: no había venta con esta llave.
  if (externalId) {
    await tx.$queryRaw(candadoDeLaLlave(venueId, externalId))
    const existente = await tx.order.findUnique({
      where: { venueId_externalId: { venueId, externalId } },
      include: createdOrderInclude,
    })
    if (existente) return { existente }
    // D9: si el POS ya devolvió esta venta a «Carritos guardados» (cerró su llave), la cuenta no nace.
    await rechazarSiLaLlaveSeCerroEnTx(tx, venueId, externalId)
  }
  // hz:fa9494ad:D14 (Codex c2 #1): el anticipo se vuelve a leer bajo el MISMO candado de la fila de la reserva que toman su pago
  // (`registrarCobroDelDeposito`), la llegada y «Deshacer llegada», antes que la mesa (como la llegada). La lectura de afuera pudo
  // verlo pendiente y pagarse después: aquí, o se ve pagado (409) o el pago espera a que esta cuenta exista.
  if (linkedReservationId) {
    // hz:ca62cbc2:D1: si la clase se cambió con el carrito abierto, la venta es de la reserva de hoy: su anticipo, su cuenta y su liga.
    linkedReservationId = await tomarReservaDeHoy(tx, { reservationId: linkedReservationId, venueId })
    const reserva = await tx.reservation.findFirst({
      where: { id: linkedReservationId, venueId },
      select: { depositStatus: true, depositAmount: true, depositSettledAt: true, refundStatus: true },
    })
    const porElAnticipo = reserva && (await rechazoPorElAnticipo(tx, { reservationId: linkedReservationId, venueId }, reserva))
    if (porElAnticipo) throw porElAnticipo
    // hz:e1c9f36f:D3: la cuenta de su llegada ya se juntó con otra y su servicio va allá; ligarle otra venta lo cobraría dos veces
    // (el índice de «una cuenta viva por reserva» ya no la ve). Como el anticipo, también desde la cola: queda visible en cuarentena.
    const unida = await cuentaUnidaDeLaLlegada(tx, { reservationId: linkedReservationId, venueId })
    if (unida) throw errorDeCitaUnida(unida.destino)
    await revisarLasPersonasDeLaCita(tx, venueId, input, linkedReservationId, externalId)
  }
  // 🔴 D6 · B v2 (Codex código r1 #1): el gerente del PIN de D4 aprueba sólo si sigue ACTIVO, y queda tomado hasta confirmar (como en
  // Mesas). En línea, 403; de la cola nunca se rechaza: entra como «sin aprobación» (D4 r5), sin su firma.
  const porPinDeD4 = input.aprobacionDelDescuento?.porPin
  if (porPinDeD4 && !(await membresiasVivasEnTx(tx, venueId, [porPinDeD4])).has(porPinDeD4)) {
    if (!enLaCola) throw new GerenteQueAutorizoNoActivoError()
    input = { ...input, aprobacionDelDescuento: undefined }
  }
  // Una ficha de barra sólo se abre abriendo la mesa. Lo que llega por la cola sin red ya se vendió: no se rechaza por esto.
  if (!enLaCola) await rechazarSiEsFicha(tx, venueId, input.tableId, FICHA_SOLO_SE_ABRE)

  // 🔴 buildOrderItemsData lanza 'At least one item is required' con lista
  // vacía. Una venta de PURAS promociones (el combo ES la venta) es legítima,
  // así que se salta cuando no hay líneas normales. Con `tx`, nunca `prisma`: una transacción no puede pedir una
  // segunda conexión (con el pool lleno esperaría hasta P2024). Su 409 revierte sin escribir nada.
  const {
    faltasDeExtras,
    itemsData,
    subtotal,
    itemDiscountTotal: catalogDiscountTotal,
    discounts,
    cambiosDePrecio,
    preciosRespetados,
    ajustesDePrecio,
    motivosPorRenglon,
    borradosPorRenglon,
    yaNoEntrarian,
    renglonesDistintos,
    automaticos: automaticosDecididos,
  } = itemsNormales.length > 0
    ? await buildOrderItemsData(venueId, itemsNormales, undefined, precioMostrado, tx, input, { revisarExtras: true })
    : {
        faltasDeExtras: [] as string[],
        itemsData: [] as any[],
        subtotal: 0,
        itemDiscountTotal: 0,
        discounts: [] as Array<{ id: string; [key: string]: any }>,
        cambiosDePrecio: [] as CambioDePrecio[],
        preciosRespetados: [] as PrecioRespetado[],
        ajustesDePrecio: [] as Array<{ itemId: string; pesos: number }>,
        motivosPorRenglon: new Map<string, MotivoDeDescuento>(),
        borradosPorRenglon: new Map<string, any>(),
        yaNoEntrarian: new Set<string>(),
        renglonesDistintos: [] as RenglonDistinto[],
        automaticos: [] as AutomaticoDelRenglon[],
      }

  // El helper también crea vales: sólo ESTE flujo aplica cortesías, sobre el bruto ya calculado con peso y extras.
  const cortesiaTotal = ponerCortesias(itemsData, itemsNormales)
  const itemDiscountTotal = catalogDiscountTotal + cortesiaTotal.toNumber()

  const remainingAfterItemDiscounts = Math.max(0, subtotal - itemDiscountTotal)
  // Con combos la base todavía no existe (se arman abajo): su mínimo se revisa allá, contra la base con promociones (Codex r1 #6).
  const cupon =
    input.couponCode && !enLaCola
      ? await cuponDeLaVenta(
          tx,
          venueId,
          input.couponCode,
          promocionesUnicas.length > 0 ? undefined : remainingAfterItemDiscounts,
          normalizedCustomerId,
          { yaPuesto: true },
        )
      : null
  if (cupon) await apartarCupon(tx, venueId, cupon, normalizedCustomerId, simulacro ? { conCandado: false } : {})
  // Descuento de catálogo de la CUENTA (como `/tpv/with-items`): del negocio y vigente, o la venta entera se rechaza.
  // hz:2eb4740a:D1: en la cola ya se cobró: uno borrado se lee de la bitácora y nada de su estado de hoy rechaza la venta, tampoco su mínimo.
  let elDeLaCuenta: any = input.orderDiscountId ? await tx.discount.findFirst({ where: { id: input.orderDiscountId, venueId } }) : null
  if (input.orderDiscountId && enLaCola) {
    elDeLaCuenta ??= (await descuentosBorrados(tx, venueId, [input.orderDiscountId]))[0] ?? null
    if (elDeLaCuenta) {
      if (Number(elDeLaCuenta.minPurchaseAmount ?? 0) > remainingAfterItemDiscounts) yaNoEntrarian.add(elDeLaCuenta.id)
      elDeLaCuenta = { ...elDeLaCuenta, minPurchaseAmount: null }
    }
  }
  const orderDiscount = cupon?.discount ?? elDeLaCuenta
  if (input.orderDiscountId && !orderDiscount) {
    throw new BadRequestError(`Descuento no encontrado o no pertenece a esta sucursal: ${input.orderDiscountId}`)
  }
  // El cupón ya se validó con sus fechas, que mandan sobre las del descuento.
  // D19 (encargo 01765a): en la cola tampoco el tope de usos; el uso cuenta.
  if (orderDiscount && !cupon && !enLaCola) validateDiscountActive(orderDiscount)
  if (orderDiscount?.type === 'COMP' && (input.canCompItems !== true || !input.performedBy)) {
    throw new ForbiddenError('No tienes permiso para dar cortesías')
  }
  // D4: el de cuenta que pide aprobación — de catálogo, del cupón o la etiqueta del importe libre (sin catálogo ni cupón; su dinero
  // sigue siendo `discount`) —, con la acreditación de la ruta. Bajo esta transacción: lo que valga es lo de ahora.
  // Encargo 1afe04 (Codex r2 #1): también el descuento del CLIENTE (su `discountId`). Un carrito guardado días antes de que el dueño
  // prendiera «Requiere aprobación» lo traería sin pedir nada; desde ahí el descuento del cliente ya no se ofrece solo.
  const idDeLaEtiqueta = input.descuentoDeCatalogoId ?? input.descuentoDelCliente?.discountId
  const etiquetaDeCuenta =
    !orderDiscount && idDeLaEtiqueta && (input.discount ?? 0) > 0
      ? await tx.discount.findFirst({
          where: { id: idDeLaEtiqueta, venueId },
          select: { requiresApproval: true, type: true, scope: true, name: true },
        })
      : null
  const cuentaPideAprobacion = pideAprobacionDeGerente(orderDiscount) || pideAprobacionDeGerente(etiquetaDeCuenta)
  // 🔴 D6 · B: el descuento de cuenta que ESTA venta escribe de verdad y que juzga `juzgarDescuentoDeCuentaEnTx`: el del catálogo por
  // id (manda sobre el libre), o el libre con su etiqueta. No entran los que ya juzga otro candado aquí mismo: el cupón, la cortesía
  // (COMP: `canCompItems` arriba), el que pide aprobación cuando D4 pasó (`tpv-orders:discount` incluye `discounts:apply`; sólo el que
  // de verdad la pide, Codex r2 #7) y el descuento del cliente (`autorizarDescuentoDelCliente`).
  // Codex B r1 #3: la etiqueta del importe libre sólo la cubre D4 si es de CUENTA (una de renglón no se registra como la de la cuenta).
  // 🔴 B v2 (founder 5-dic «a», Codex B r2 #1 y #2): la llave es lo que se ESCRIBE. Por id: sólo un descuento de CUENTA (uno de renglón
  // aplicado a toda la cuenta no lo cubre ningún PIN de cuenta; D4 tampoco lo exime). El importe libre lleva la llave de su etiqueta
  // sólo si ésta queda registrada en la fila (la regla de `etiquetaQueSuma`: un descuento de CUENTA del negocio; de la cola, cualquiera
  // del negocio); si se borró o es de renglón, lo que se escribe es un importe libre «Descuento de la cuenta» y lo cubre el del manual.
  const cubiertoPorD4 = (d: Parameters<typeof pideAprobacionDeGerente>[0] & { scope?: string | null }) =>
    d?.scope === 'ORDER' && pideAprobacionDeGerente(d) && !!input.aprobacionDelDescuento
  // Codex código r1 #2: la misma regla que `etiquetaPedida` (abajo): si un renglón ya trae ese descuento (a mano o puesto solo), la fila
  // de la cuenta es manual.
  const yaEnUnRenglon = new Set([...discounts.map(d => d.id), ...idsDeAutomaticos(automaticosDecididos)])
  const etiquetaRegistrada =
    etiquetaDeCuenta != null &&
    input.descuentoDeCatalogoId &&
    (enLaCola || etiquetaDeCuenta.scope === 'ORDER') &&
    !yaEnUnRenglon.has(input.descuentoDeCatalogoId)
      ? input.descuentoDeCatalogoId
      : null
  const etiquetaDelJuicio = cupon
    ? null
    : orderDiscount
      ? orderDiscount.type === 'COMP' || cubiertoPorD4(orderDiscount)
        ? null
        : orderDiscount.scope === 'ORDER'
          ? orderDiscount.id
          : `renglon:${orderDiscount.id}` // ningún PIN de cuenta tiene esta llave (`createPermissionOverrideSchema`)
      : (input.discount ?? 0) > 0 && !prep.descuentoDelCliente && !(etiquetaDeCuenta && cubiertoPorD4(etiquetaDeCuenta))
        ? (etiquetaRegistrada ?? 'manual')
        : null
  // D4 r5 (Codex, apps viejas): la venta de la cola ya se cobró; sin la acreditación entra igual (como antes de #423), sin aprobador.
  const sinAprobacionEnLaCola = enLaCola && !input.aprobacionDelDescuento
  if (cuentaPideAprobacion && !input.aprobacionDelDescuento && !sinAprobacionEnLaCola) throw sinAprobacionDelDescuento()
  // D4: quien lo aplicó es la SESIÓN (no el vendedor elegido, Codex r2 #4); quien lo aprobó, el gerente del PIN o la sesión.
  const sesionQueAplica =
    (input.aprobacionDelDescuento || sinAprobacionEnLaCola) &&
    (cuentaPideAprobacion || discounts.some(pideAprobacionDeGerente) || ajustesDePrecio.length > 0)
      ? await membresiaDeLaSesion(tx, venueId, input.performedBy)
      : null
  const aprobador = input.aprobacionDelDescuento ? (input.aprobacionDelDescuento.porPin ?? sesionQueAplica) : null
  // hz:20d9a92c:D1: en la cola, quien cobró según la caja (`operadorId`); si es del negocio firma TODA fila que alguien puso, pida o no
  // aprobación (Codex r1 y r2): la sesión que llega es de quien SUBE la venta, que puede ser otra persona.
  const quienCobro =
    enLaCola && input.operadorId
      ? ((await tx.staffVenue.findFirst({ where: { staffId: input.operadorId, venueId }, select: { id: true } }))?.id ?? null)
      : null
  /**
   * D4: la fila de un descuento que pidió aprobación lleva a la sesión y a su aprobador (si no trae ya otro: el del regalo de D2).
   * D4 r5: de la cola sin acreditación, a la sesión y sin aprobador.
   */
  const conAprobador = <T extends { appliedById?: string | null; authorizedById?: string | null }>(fila: T, pide: boolean): T => ({
    ...fila,
    ...(pide && (aprobador || sinAprobacionEnLaCola)
      ? { appliedById: sesionQueAplica ?? fila.appliedById, authorizedById: fila.authorizedById || aprobador }
      : {}),
    ...(quienCobro ? { appliedById: quienCobro } : {}),
  })
  /** D22: lo que entró sin aprobación, para el aviso al dueño después del commit. */
  const sinAprobacion: NonNullable<VentaDeMostradorCreada['sinAprobacion']> = []
  /** D4 r5: el rastro de un descuento que pedía aprobación y entró de la cola sin ella, en ESTA transacción (como el regalo de D2). */
  const anotarSiEntroSinAprobacion = async (
    fila: Prisma.OrderDiscountUncheckedCreateInput,
    pide: boolean,
    /** Encargo 1afe04: el «Ajuste de precio» no es del catálogo; su rastro no se cuelga de la etiqueta de cuenta. */
    sinCatalogo = false,
  ): Promise<void> => {
    if (!pide || !sinAprobacionEnLaCola) return
    sinAprobacion.push({ nombre: fila.name, importeCents: Math.round(Number(fila.amount) * 100) })
    await writeLegacyActivityAuditTx(tx, {
      staffId: validatedStaffId || null,
      venueId,
      action: 'DESCUENTO_SIN_APROBACION_SIN_RED',
      entity: 'Order',
      entityId: fila.orderId,
      data: {
        orderId: fila.orderId,
        discountId: sinCatalogo ? null : (fila.discountId ?? input.descuentoDeCatalogoId ?? null),
        nombre: fila.name,
        importePesos: Number(fila.amount),
        externalId,
        subidaPor: input.performedBy ?? null,
        source: fuente,
      },
    })
  }

  // Order-level discount composes additively with the per-item reductions above (cortesías
  // included) — same shape as TPV's `discountAmount = itemDiscountPesos + orderDiscountPesos`
  // (order.tpv.service.ts createOrderWithItems), on what's left of the subtotal *after* them, so
  // the order can never go negative. With `orderDiscountId` the catalog discount decides the
  // amount and `discount` is not added (in /tpv it only repeated that same amount); without it,
  // `discount` (cents) is the flat amount, clamped.
  // El de catálogo; también lanza bajo el mínimo de compra, como siempre.
  const delCatalogo = orderDiscount && !cupon ? calculateDiscountPesos(orderDiscount, remainingAfterItemDiscounts) : 0
  // D2 · B: la venta sin red de una TPV ≤ 2.16.1 registra el % como lo cobró esa terminal (truncado, sin tope); lo demás, la regla de hoy.
  const terminal = enLaCola && input.source === 'TPV' && !cupon ? input.ventaDeTerminal : undefined
  const truncado = terminal && orderDiscount ? descuentoComoLoCobroLaTpvVieja(orderDiscount, remainingAfterItemDiscounts) : null
  const totalCon = (descuentoPesos: number) => aCentavos(remainingAfterItemDiscounts) - aCentavos(descuentoPesos)
  const comoLoCobroLaTpv =
    terminal &&
    truncado !== null &&
    (terminal.truncaPorVersion || (terminal.totalCents === totalCon(truncado) && terminal.totalCents !== totalCon(delCatalogo)))
      ? // Codex r3/r4: por construcción nunca más que la regla exacta (también con un tope inválido): fingir una TPV vieja no rinde.
        Math.min(truncado, delCatalogo)
      : null
  const orderLevelDiscountDecimal = cupon
    ? montoDelCupon(cupon.discount, remainingAfterItemDiscounts)
    : orderDiscount
      ? (comoLoCobroLaTpv ?? delCatalogo)
      : Math.min(remainingAfterItemDiscounts, Math.max(0, (input.discount || 0) / 100))
  if (orderDiscount && !cupon && (input.discount ?? 0) > 0) {
    logger.warn('[ORDER.MOBILE] Llegaron orderDiscountId y discount: manda el de catálogo y el libre no se suma', {
      venueId,
      orderDiscountId: orderDiscount.id,
      discountCents: input.discount,
      catalogoPesos: orderLevelDiscountDecimal,
    })
  }
  // hz:e0b12f00:D2: sin promociones la base ya se conoce; se decide ANTES de escribir (después de la búsqueda idempotente de arriba).
  const regaloSinPromociones =
    promocionesUnicas.length === 0 && descuentoDeCuentaRegala(!orderDiscount, orderLevelDiscountDecimal, remainingAfterItemDiscounts)
      ? autorizarRegaloDeCuenta(input)
      : null
  const discountDecimal = itemDiscountTotal + orderLevelDiscountDecimal
  const total = subtotal - discountDecimal + tipDecimal
  const venta = {
    subtotal,
    discountDecimal,
    total,
    // El cupón sube sus contadores al canjearse (`finalizeCouponsForOrder`): aquí contaría dos veces.
    discounts: orderDiscount && !cupon ? [...discounts, orderDiscount] : discounts,
    cambiosDePrecio,
    renglonesDistintos,
    descuentosDeRenglon: discounts,
  }
  // 🔴 D19 (hz:e82938e1:D19, encargos 01765a y 5b78aa; Codex r3 #1): el uso de cada descuento de catálogo de la venta — por renglón, el
  // de la cuenta, el del cliente y la ETIQUETA del importe libre que manda ANDROID (`descuentoDeCatalogoId`), que antes nunca contaba —
  // se devuelve en `usosPorSumar` y se suma DESPUÉS del commit (`terminarVentaDeMostrador`). Decisión «A» del founder: aquí no se
  // rechaza por tope (la validación de arriba sigue como siempre); el choque del mismo segundo queda un uso arriba, con aviso.
  // El del cliente cuenta con la misma condición de siempre; la etiqueta, sólo si su importe libre quedó registrado como descuento de la
  // cuenta (sin catálogo, cupón ni descuento del cliente que manden sobre él: una rebaja = un uso, Codex r4 #2). Un id ajeno al negocio
  // no cuenta nada (la suma filtra por `venueId`).
  // Codex r5 #2: en línea, sólo una etiqueta de CUENTA del negocio (la que se leyó arriba); una de renglón no puede gastar su cupo
  // con una rebaja de cuenta. Codex r6 #1: de la cola, cualquier etiqueta del negocio: la venta ya se cobró con ella y el dueño pudo
  // cambiar el alcance antes de que sincronizara. hz:b0c28cec:D17 v2: la fila del importe libre lleva el NOMBRE de esta etiqueta desde
  // aquí, y su id sólo se escribe después de confirmar su uso (`etiquetarFilaDelImporteLibreEnTx`): fila con id ⇒
  // uso contado, así que «Quitar» en la TPV nunca devuelve un uso que no se sumó (Codex r4 #1), y la venta no toca la fila `Discount`
  // (un borrado del dueño a la vez nunca la frena ni la tumba, Codex r1 #1 y r2 #1). Codex r1 #3: si un renglón ya trae ese mismo
  // descuento, la etiqueta no da otra fila con su id (el uso ya cuenta una vez por el renglón).
  const etiquetaQueSuma =
    !orderDiscount &&
    !cupon &&
    !prep.descuentoDelCliente &&
    input.descuentoDeCatalogoId &&
    etiquetaDeCuenta != null &&
    (enLaCola || etiquetaDeCuenta.scope === 'ORDER')
      ? { discountId: input.descuentoDeCatalogoId, name: etiquetaDeCuenta.name }
      : undefined
  const etiquetaPedida = etiquetaQueSuma && !yaEnUnRenglon.has(etiquetaQueSuma.discountId) ? etiquetaQueSuma : undefined
  const usosDeLaVenta = (
    conDelCliente: boolean,
    importeLibreRegistrado: boolean,
    filaDelImporteLibre?: { id: string; discountId: string | null } | null,
  ): VentaDeMostradorCreada['usosPorSumar'] => ({
    ids: [
      ...venta.discounts.map(d => d.id),
      ...idsDeAutomaticos(automaticos),
      ...(conDelCliente && prep.descuentoDelCliente ? [prep.descuentoDelCliente.discountId] : []),
      ...(importeLibreRegistrado && etiquetaQueSuma ? [etiquetaQueSuma.discountId] : []),
    ],
    quien: input.performedBy ?? validatedStaffId ?? null,
    ...(importeLibreRegistrado && etiquetaPedida && filaDelImporteLibre && filaDelImporteLibre.discountId == null
      ? { etiqueta: { discountId: etiquetaPedida.discountId, orderDiscountId: filaDelImporteLibre.id } }
      : {}),
  })

  if (input.tableId) await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [input.tableId] })
  // 🔴 La venta se toma en el mostrador: la orden nace en el turno de caja abierto AHORA
  // (`../shared/turnoDeCaja.ts`), resuelto con el MISMO cliente de la transacción — pasar
  // `prisma` aquí se saldría de ella. Desde la fase 1, `getActiveShifts` cuenta las órdenes
  // del turno agrupando por `Order.shiftId`. Opcional: sin turno abierto la venta ocurre igual.
  // «Cobrar sin red» (D4): una venta tardía de un turno que ya no es el vivo no entra al nuevo (su pago tampoco: `registrarAbonoEnTx`).
  // Codex servidor r1 #1: sólo si es un turno REAL de este negocio; uno inventado o ajeno se ignora (el vivo, como hoy).
  // S3: también la caja que el POS capturó al vender (su turno ligado, o «caja cerrada sin turno» ⇒ aparte). Una sola regla con el
  // pago y con abrir mesa: `ventaDeLaColaEnTx` + `turnoDeLaOrdenQueNace`.
  const ventaDeLaCola = await ventaDeLaColaEnTx(tx, venueId, {
    shiftIdDeLaVenta: input.shiftIdDeLaVenta,
    cashDrawerSessionId: input.isOfflineReplay === true ? input.cashDrawerSessionId : null,
    porConciliar: input.turnoPorConciliar === true,
    turnoDelServidor: input.turnoDelServidor === true,
  })
  // Varias cajas: el turno vivo es el de la caja en que se VENDIÓ (la caja capturada o su turno; si no, lo que dijo el cobro o el
  // aparato), la misma que el claim le da a su pago: la orden y su cobro quedan en el mismo turno.
  const cajaDeLaVenta = await cajaDelCobroDeLaPeticion(tx, venueId, {
    sesionCapturadaId: ventaDeLaCola.cajaId ?? null,
    turnoCapturadoId: ventaDeLaCola.expectedShiftId,
  })
  const turnoVivo = await turnoAbiertoDeLaCaja(tx, venueId, cajaDeLaVenta)
  const turnoDeLaOrden = await turnoDeLaOrdenQueNace(tx, venueId, ventaDeLaCola, turnoVivo)

  // hz:3d4be3d8:D3: si el dueño borró el descuento después de que se leyó, el renglón entra sin liga. `usosDeLaVenta` (arriba) lee éstos: se
  // llama después de guardar la venta.
  const automaticos = await desligarBorradosEnTx(tx, venueId, automaticosDecididos)
  for (const { itemId, decision } of automaticos) {
    if (decision.entra) itemsData.find(item => item.id === itemId).appliedDiscountId = decision.discountId
  }

  const createdOrder = await tx.order.create({
    data: {
      ...(idDeLaVenta ? { id: idDeLaVenta } : {}),
      venueId,
      shiftId: turnoDeLaOrden?.id ?? null,
      // D30: sin `orderNumber` — el folio lo pone la base (`order_number_next()`); la respuesta lee el insertado. El simulacro trae el
      // suyo: un `nextval` no se deshace con el rollback.
      ...(simulacro ? { orderNumber: simulacro.folio } : {}),
      externalId,
      reservationId: linkedReservationId,
      tableId: input.tableId || null,
      servedById: validatedStaffId || null,
      createdById: validatedStaffId || null,
      status: 'CONFIRMED',
      paymentStatus: 'PENDING',
      kitchenStatus: 'PENDING',
      type: input.orderType || 'DINE_IN',
      source: fuente,
      terminalId,
      customerId: normalizedCustomerId,
      payLater: input.payLater ?? null,
      subtotal: new Prisma.Decimal(subtotal),
      discountAmount: new Prisma.Decimal(discountDecimal),
      taxAmount: new Prisma.Decimal(0),
      contratoDePrecio: 'IVA_INCLUIDO',
      tipAmount: new Prisma.Decimal(tipDecimal),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
      customerName: resolvedCustomerName,
      customerPhone: resolvedCustomerPhone,
      specialRequests: input.note || input.specialRequests || null,
      version: 1,
      // D93 («B», como Square): la hora del aparato de la venta de la cola, SÓLO para reportes; `createdAt` sigue siendo la llegada.
      // En línea (`llegada` sólo viene de la cola) no se escribe: la llamada queda como hoy.
      ...(precioMostrado.llegada ? conHoraRealDelAparato(input, llegadaDeLaPeticion(precioMostrado.llegada)) : {}),
      orderCustomers: normalizedCustomerId
        ? {
            create: [
              {
                customerId: normalizedCustomerId,
                isPrimary: true,
              },
            ],
          }
        : undefined,
      items: {
        create: itemsData,
      },
    },
    include: createdOrderInclude,
  })
  if (prep.vendedorDeBaja) {
    await anotarVendedorDeBajaEnTx(tx, venueId, prep.vendedorDeBaja, { orderId: createdOrder.id, sesion: input.sesionStaffId })
  }
  // hz:5fad4f26:D13: la venta se registra como llegó de la caja (ANDROID ya recibió el efectivo; la cola y la máquina ya cobraron) y,
  // si sus extras no cumplen los límites del grupo, queda marcada en la bitácora en la MISMA transacción: no se puede perder.
  if (faltasDeExtras.length > 0) {
    await marcarExtrasFueraDeReglaEnTx(tx, venueId, createdOrder.id, faltasDeExtras, {
      externalId: externalId ?? null,
      quien: input.sesionStaffId ?? validatedStaffId ?? null,
      // La marca de la cola que mandó el aparato (también la pone la máquina de efectivo, que cobra en línea; Codex r2 #6).
      isOfflineReplay: enLaCola,
    })
  }

  // Write OrderDiscount audit rows for item discounts — mirrors TPV
  // (order.tpv.service.ts) so dashboard discount-breakdown reporting,
  // which reads OrderDiscount, also reflects mobile-applied item
  // discounts. One row per discounted item (same shape as TPV).
  const rebajadosSolos = new Set(automaticos.map(a => a.itemId))
  const discountedItems = createdOrder.items.filter(
    (item: any) => (item.appliedDiscountId || borradosPorRenglon.has(item.id)) && !rebajadosSolos.has(item.id),
  )
  // hz:20d9a92c:D1: «Lo aplicó» es la SESIÓN que cobra, no el vendedor elegido, que sigue siendo el de la venta. Sin membresía aquí
  // (dueño de la organización), sin autor; como en la TPV (D5). De la cola manda `quienCobro`; sin él, el vendedor, como siempre.
  const quienAplica = enLaCola ? validatedStaffId : (input.sesionStaffId ?? input.performedBy ?? validatedStaffId)
  const llevaDescuento = discountedItems.length > 0 || ajustesDePrecio.length > 0 || !!orderDiscount || (input.discount ?? 0) > 0
  const appliedByStaffVenue =
    quienAplica && llevaDescuento ? await tx.staffVenue.findFirst({ where: { staffId: quienAplica, venueId }, select: { id: true } }) : null
  // D6 · B: el juicio del descuento de cuenta, con lo que la venta aplica. Con el PIN de un gerente o de la cola sin permiso, lo puso
  // quien pidió el PIN (o la sesión), no el vendedor elegido (como D4); su autorizador queda en la fila.
  const autoridadDeLaCuenta = await juzgarDescuentoDeCuentaEnTx(
    tx,
    venueId,
    input,
    createdOrder.id,
    enLaCola,
    {
      etiqueta: etiquetaDelJuicio,
      combos: promocionesUnicas.length > 0,
      // 🔴 D21: por id, el importe lo calcula el SERVIDOR con el valor del catálogo de HOY, así que el de la llave debe ser ése; el
      // importe libre es el de la caja y el PIN lo acota (`cubreElImporte`).
      cuadra: orderDiscount ? elValorDe(orderDiscount) : v => cubreElImporte(v, input.discount ?? 0, input.subtotalDeLaCaja),
      etiquetaQueCambioDeAlcance:
        !enLaCola && etiquetaDelJuicio === 'manual' && input.descuentoDeCatalogoId && etiquetaDeCuenta && etiquetaDeCuenta.scope !== 'ORDER'
          ? (etiquetaDeCuenta.name ?? 'del catálogo')
          : null,
    },
    !!simulacro,
  )
  if (quienCobro) autoridadDeLaCuenta.aplico = quienCobro // también en la bitácora
  // D27: los descuentos puestos a mano en un producto. La cotización del combo no comprueba ni gasta códigos (como arriba).
  const juicioDeRenglones: JuicioDeRenglones = simulacro
    ? { firmas: new Map(), sinPermiso: new Set() }
    : await juzgarDescuentosDeRenglonEnTx(tx, venueId, input, createdOrder.id, enLaCola, itemsNormales, discounts)
  const aplicoLaCuenta = autoridadDeLaCuenta.aplico ?? appliedByStaffVenue?.id ?? null
  // D12: el renglón ajustado lleva el ajuste Y, si tiene, su descuento de catálogo; la fila del catálogo sólo explica lo suyo.
  const ajusteDelRenglon = new Map(ajustesDePrecio.map(a => [a.itemId, a.pesos]))
  // Encargo f998c8: el motivo del descuento de la cuenta (el de catálogo, el libre o el del cliente; la app sólo lo manda si lo pidió).
  const motivoDeLaCuenta = motivoDelDescuento(input.orderDiscountReason, input.orderDiscountReasonComment)
  for (const item of discountedItems) {
    const discount = borradosPorRenglon.get(item.id) ?? discounts.find(d => d.id === item.appliedDiscountId)
    if (!discount) continue
    const firma = juicioDeRenglones.firmas.get(discount.id)
    const fila = conAprobador(
      {
        ...buildItemDiscountRow({
          orderId: createdOrder.id,
          itemId: item.id,
          discount,
          discountAmountPesos: Number(item.discountAmount) - (ajusteDelRenglon.get(item.id) ?? 0),
          appliedById: firma?.aplico || appliedByStaffVenue?.id || null,
        }),
        ...(firma ? { authorizedById: firma.autorizadoPor } : {}),
      },
      pideAprobacionDeGerente(discount),
    )
    await tx.orderDiscount.create({ data: { ...fila, ...motivosPorRenglon.get(item.id) } })
    // Con su id: la fila de uno borrado va sin liga, y el rastro tomaba el de la etiqueta de la cuenta (Codex r1 #4).
    await anotarSiEntroSinAprobacion({ ...fila, discountId: discount.id }, pideAprobacionDeGerente(discount))
    if (juicioDeRenglones.sinPermiso.has(discount.id)) {
      await anotarRenglonSinPermisoEnTx(tx, {
        venueId,
        entity: 'Order',
        entityId: createdOrder.id,
        staffId: input.performedBy ?? null,
        aplicadoPor: fila.appliedById ?? null,
        discount,
        pesos: Number(fila.amount),
        enLaCola,
        externalId: input.externalId,
      })
    }
  }
  // hz:2eb4740a:D1: la venta de la cola entró con un descuento que el dueño ya había quitado: que lo pueda ver. A nombre de la SESIÓN,
  // no del vendedor elegido (Codex r1 #4). El de la cuenta no va aquí: lo dice su propio registro (`anotarDescuentoDeCuentaEnTx`).
  const quitado = (d: { id: string; name?: unknown }) => {
    const estado = estadoDelDescuentoQuitado(d, precioMostrado.horaDeLaVenta) ?? (yaNoEntrarian.has(d.id) ? 'ya no aplica' : null)
    return enLaCola && estado ? { discountId: d.id, sinRed: true, estado } : null
  }
  for (const d of discounts) {
    const como = quitado(d)
    if (!como) continue
    await writeLegacyActivityAuditTx(tx, {
      staffId: input.performedBy ?? null,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: createdOrder.id,
      data: { ...como, name: d.name },
    })
  }
  // hz:3d4be3d8:D3: una fila por renglón que la caja rebajó sola, con lo que vio el cliente. No pide aprobación ni dice quién la puso.
  for (const { itemId, decision, pesos } of automaticos) {
    if (decision.entra) await tx.orderDiscount.create({ data: filaDelAutomatico({ orderId: createdOrder.id, itemId, decision, pesos }) })
  }
  await anotarAutomaticosSinComprobarEnTx(tx, {
    venueId,
    orderId: createdOrder.id,
    staffId: validatedStaffId ?? null,
    automaticos,
    data: { orderNumber: createdOrder.orderNumber, source: fuente, enLaCola, subidaPor: input.performedBy ?? null },
  })
  // D12: UNA fila «Ajuste de precio» con todos los renglones ajustados (el descuento ya vive en cada uno ⇒ espejo).
  // Encargo 1afe04: pide aprobación como un descuento con «Requiere aprobación» ⇒ la sesión que lo aplicó y quién lo aprobó; de la
  // cola sin la acreditación, sin aprobador y con el rastro `DESCUENTO_SIN_APROBACION_SIN_RED` (+ aviso al dueño, D22).
  // Encargo f998c8: con motivos distintos, una fila por motivo (mismo nombre) para que el reporte por motivo cuadre al centavo; sin
  // motivos (o todos iguales), UNA fila como siempre.
  for (const grupo of agruparPorMotivo(ajustesDePrecio, motivosPorRenglon)) {
    const fila = conAprobador(
      filaDeAjustesDePrecio({
        orderId: createdOrder.id,
        renglones: grupo.renglones,
        appliedById: appliedByStaffVenue?.id ?? null,
      }),
      true,
    )
    await tx.orderDiscount.create({ data: { ...fila, ...grupo.motivo } })
    await anotarSiEntroSinAprobacion(fila, true, true)
  }

  await registrarCortesiasEnTx(tx, {
    venueId,
    orderId: createdOrder.id,
    actor: input.performedBy!,
    quienCobro,
    renglones: createdOrder.items.filter(item => item.isCortesia),
  })

  await anotarPreciosRespetadosEnTx(tx, {
    venueId,
    staffId: validatedStaffId,
    order: createdOrder,
    source: fuente,
    enLaCola: input.isOfflineReplay === true,
    horaDeLaVenta: precioMostrado.horaDeLaVenta,
    lineas: preciosRespetados,
  })

  if (promocionesUnicas.length === 0) {
    // B2 (founder, 27-sep): el descuento de CUENTA es su propia fila; la cabecera ya lo trae (`discountDecimal`). El de
    // catálogo, sobre los renglones sin cortesía (como `/tpv/with-items`).
    let filaDeCuenta: { id: string; discountId: string | null } | null = null
    let filaDeCuentaAnotada: Prisma.OrderDiscountUncheckedCreateInput | null = null
    if (orderLevelDiscountDecimal > 0) {
      const filaSinAprobador = orderDiscount
        ? filaDeDescuentoDeCatalogoEnCuenta({
            orderId: createdOrder.id,
            discount: orderDiscount,
            montoPesos: orderLevelDiscountDecimal,
            appliedById: aplicoLaCuenta,
            renglonesSinCortesia: createdOrder.items.filter(item => !item.isCortesia).map(item => item.id),
            tope:
              cupon && orderDiscount.type === 'PERCENTAGE' && orderDiscount.maxDiscountAmount != null
                ? Number(orderDiscount.maxDiscountAmount)
                : null,
          })
        : filaDeDescuentoDeCuenta({
            orderId: createdOrder.id,
            montoPesos: orderLevelDiscountDecimal,
            ...firmasDelDescuentoLibre(aplicoLaCuenta, regaloSinPromociones, prep.descuentoDelCliente, autoridadDeLaCuenta.autorizadoPor),
            delCatalogo: etiquetaPedida,
          })
      // D6: el gerente del PIN autoriza el del catálogo igual que el libre (Codex r2 #10). Un descuento que cubrió D4 no trae PIN de D6.
      const conAutorizador = autoridadDeLaCuenta.autorizadoPor
        ? { ...filaSinAprobador, authorizedById: filaSinAprobador.authorizedById ?? autoridadDeLaCuenta.autorizadoPor }
        : filaSinAprobador
      const fila = conAprobador(conAutorizador, cuentaPideAprobacion)
      const conMotivo = { ...fila, ...motivoDeLaCuenta }
      filaDeCuenta = await tx.orderDiscount.create({ data: cupon ? ligarCupon(conMotivo, cupon) : conMotivo })
      await anotarSiEntroSinAprobacion(fila, cuentaPideAprobacion)
      if (!cupon && !prep.descuentoDelCliente) filaDeCuentaAnotada = fila
    }
    await anotarDescuentoDeCuentaEnTx(
      tx,
      venueId,
      input,
      createdOrder.id,
      filaDeCuentaAnotada,
      autoridadDeLaCuenta,
      etiquetaPedida?.discountId,
      orderDiscount && !cupon ? quitado(orderDiscount) : null,
    )
    if (orderLevelDiscountDecimal > 0) await sincronizarRepartos(tx, createdOrder.id)
    const registradoDelCliente =
      prep.descuentoDelCliente && orderLevelDiscountDecimal > 0
        ? {
            descuentoDelCliente: {
              montoPesos: orderLevelDiscountDecimal,
              fueraDeTarifa: fueraDeTarifa(prep.descuentoDelCliente, orderLevelDiscountDecimal, remainingAfterItemDiscounts),
            },
          }
        : {}
    const usosPorSumar = usosDeLaVenta(orderLevelDiscountDecimal > 0, orderLevelDiscountDecimal > 0, filaDeCuenta)
    if (regaloSinPromociones === 'SIN_PERMISO') {
      await anotarRegaloSinPermisoEnTx(tx, venueId, input, createdOrder.id, validatedStaffId || null, orderLevelDiscountDecimal)
      return {
        order: createdOrder,
        promotionTotals: null,
        venta,
        regaloSinPermisoPesos: orderLevelDiscountDecimal,
        ...registradoDelCliente,
        ...(sinAprobacion.length > 0 ? { sinAprobacion } : {}),
        usosPorSumar,
      }
    }
    return {
      order: createdOrder,
      promotionTotals: null,
      venta,
      usosPorSumar,
      ...registradoDelCliente,
      ...(sinAprobacion.length > 0 ? { sinAprobacion } : {}),
    }
  }

  for (const ref of promocionesUnicas) {
    await applyPromotionToOrder(
      {
        venueId,
        orderId: createdOrder.id,
        promotionId: ref.promotionId,
        instanceId: ref.promotionInstanceId,
        selections: ref.selections,
        // 🔴 hz:2790c379:D1: de la cola, la hora en que se cobró. Con la de la subida, un 2×1 que terminó durante la caída entraba a
        // precio de lista y la venta quedaba debiendo lo que nadie debe.
        soldAt: enLaCola ? precioMostrado.horaDeLaVenta : new Date(),
        deLaCola: enLaCola,
        addedAt: ref.addedAt,
      },
      tx,
      ...opcionesDePreparacion(ref),
    )
  }

  // 🔴 DINERO. `applyPromotionToOrder` recalcula los totales con
  // `recalculateOrderTotals`, que es COMPARTIDO y sólo sabe de líneas,
  // OrderDiscount y cargos por servicio. Ignora dos términos que son propios
  // de ESTE endpoint, y al sobrescribir `total`/`remainingBalance` los borra:
  //
  //   a) la PROPINA (`input.tip`): no existe en esa función, así que el total
  //      quedaba corto por la propina — la orden se cerraba PAGADA con una
  //      propina que nadie cobró, y el corte no cuadraba.
  //   b) el descuento de ORDEN (`input.discount`): sólo se respeta cuando NO
  //      hay filas OrderDiscount (su fallback). Con un descuento de artículo
  //      presente hay filas, el fallback no aplica y el descuento de orden se
  //      perdía — cobrándole de MÁS al cliente.
  //
  // Aquí se reafirman los términos que este endpoint sí conoce, releídos en la MISMA transacción. No se toca la
  // función compartida (la usan comp/split/descuentos), y una venta SIN promociones nunca pasa por aquí: sigue
  // comportándose igual que siempre.
  const recalculada = await tx.order.findFirst({
    where: { id: createdOrder.id, venueId },
    select: { subtotal: true, serviceChargeAmount: true, paidAmount: true },
  })
  if (!recalculada) {
    throw new NotFoundError('No encontramos esa cuenta en esta sucursal.')
  }
  // El subtotal SÍ es autoridad del motor (ya trae las líneas del combo).
  const subtotalConPromociones = Number(recalculada.subtotal)
  const serviceChargeAmount = Number(recalculada.serviceChargeAmount ?? 0)

  // 🔴 El tope del descuento de ORDEN se recalcula contra el subtotal CON
  // promociones. Al crear la orden el combo todavía no existía —en una venta
  // de puras promociones el subtotal era 0—, así que el descuento del cajero
  // se capaba al valor de los artículos sueltos, o desaparecía COMPLETO sin
  // error y sin rastro. Nunca cobraba de menos: cobraba de MÁS que lo que el
  // cajero aplicó.
  const topeDescuentoDeOrden = Math.max(0, subtotalConPromociones - itemDiscountTotal)
  if (cupon?.minimo != null && topeDescuentoDeOrden < cupon.minimo) {
    throw new BadRequestError(textoDeRechazoDeCupon({ errorCode: 'MIN_PURCHASE', limite: cupon.minimo }))
  }
  const descuentoDeOrdenFinal = cupon
    ? montoDelCupon(cupon.discount, topeDescuentoDeOrden)
    : Math.min(topeDescuentoDeOrden, Math.max(0, (input.discount || 0) / 100))
  // hz:e0b12f00:D2: con combos la base es la cuenta CON promociones; si regala sin permiso, todo lo de arriba se revierte.
  const regaloConPromociones = descuentoDeCuentaRegala(!orderDiscount, descuentoDeOrdenFinal, topeDescuentoDeOrden)
    ? autorizarRegaloDeCuenta(input)
    : null
  const descuentoFinal = itemDiscountTotal + descuentoDeOrdenFinal

  const totalFinal = Math.round((Math.max(0, subtotalConPromociones - descuentoFinal) + serviceChargeAmount + tipDecimal) * 100) / 100
  const remainingFinal = Math.round(Math.max(0, totalFinal - Number(recalculada.paidAmount ?? 0)) * 100) / 100
  // B2: la fila nace aquí, con el importe reafirmado contra el subtotal CON promociones, y se sincroniza sobre el combo.
  let filaDeCuentaConCombos: { id: string; discountId: string | null } | null = null
  let filaConCombosAnotada: Prisma.OrderDiscountUncheckedCreateInput | null = null
  if (descuentoDeOrdenFinal > 0) {
    const fila = conAprobador(
      filaDeDescuentoDeCuenta({
        orderId: createdOrder.id,
        montoPesos: descuentoDeOrdenFinal,
        ...firmasDelDescuentoLibre(
          aplicoLaCuenta,
          regaloConPromociones,
          cupon ? null : prep.descuentoDelCliente,
          autoridadDeLaCuenta.autorizadoPor,
        ),
        delCatalogo: etiquetaPedida,
      }),
      cuentaPideAprobacion,
    )
    const conMotivo = { ...fila, ...motivoDeLaCuenta }
    filaDeCuentaConCombos = await tx.orderDiscount.create({
      data: cupon ? { ...ligarCupon(conMotivo, cupon), type: fila.type, value: fila.value } : conMotivo,
    })
    await anotarSiEntroSinAprobacion(fila, cuentaPideAprobacion)
    if (!cupon && !prep.descuentoDelCliente) filaConCombosAnotada = fila
    await sincronizarRepartos(tx, createdOrder.id)
  }
  await anotarDescuentoDeCuentaEnTx(
    tx,
    venueId,
    input,
    createdOrder.id,
    filaConCombosAnotada,
    autoridadDeLaCuenta,
    etiquetaPedida?.discountId,
  )
  if (regaloConPromociones === 'SIN_PERMISO') {
    await anotarRegaloSinPermisoEnTx(tx, venueId, input, createdOrder.id, validatedStaffId || null, descuentoDeOrdenFinal)
  }
  const reafirmada = await tx.order.update({
    where: { id: createdOrder.id },
    data: {
      discountAmount: new Prisma.Decimal(descuentoFinal),
      total: new Prisma.Decimal(totalFinal),
      remainingBalance: new Prisma.Decimal(remainingFinal),
      version: { increment: 1 },
    },
    include: createdOrderInclude,
  })
  return {
    order: reafirmada,
    promotionTotals: { subtotal: subtotalConPromociones, discount: descuentoFinal, total: totalFinal },
    venta,
    usosPorSumar: usosDeLaVenta(!cupon && descuentoDeOrdenFinal > 0, descuentoDeOrdenFinal > 0, filaDeCuentaConCombos),
    ...(regaloConPromociones === 'SIN_PERMISO' ? { regaloSinPermisoPesos: descuentoDeOrdenFinal } : {}),
    ...(sinAprobacion.length > 0 ? { sinAprobacion } : {}),
    ...(prep.descuentoDelCliente && !cupon && descuentoDeOrdenFinal > 0
      ? {
          descuentoDelCliente: {
            montoPesos: descuentoDeOrdenFinal,
            fueraDeTarifa: fueraDeTarifa(prep.descuentoDelCliente, descuentoDeOrdenFinal, topeDescuentoDeOrden),
          },
        }
      : {}),
  }
}

/**
 * Lo de DESPUÉS del commit de una venta de mostrador nueva (sin el premio ni el aviso, que van después): la bitácora del alta, el
 * contador de usos de sus descuentos y la bitácora de las promociones.
 */
export async function terminarVentaDeMostrador(venueId: string, creada: VentaDeMostradorCreada, prep: PreparacionDeVenta): Promise<void> {
  const { order, promotionTotals } = creada
  const { subtotal, discountDecimal, total } = creada.venta
  const { tipDecimal, promocionesUnicas } = prep

  logger.info(
    `✅ [ORDER.MOBILE] Order created | id=${order.id} | number=${order.orderNumber} | subtotal=${subtotal} | discount=${discountDecimal} | tip=${tipDecimal} | total=${total}`,
  )

  // Descuento del cliente (fase 2): su renglón en la bitácora, a nombre de la SESIÓN, sin esperar (una auditoría que falla no tumba
  // la venta). `fueraDeTarifa` sólo anota. Una venta repetida (misma llave) no llega aquí.
  const delCliente = prep.descuentoDelCliente
  if (delCliente && creada.descuentoDelCliente) {
    void (await import('../dashboard/activity-log.service')).logAction({
      staffId: delCliente.actorId,
      venueId,
      action: 'DISCOUNT_APPLIED',
      entity: 'Order',
      entityId: order.id,
      data: {
        amount: creada.descuentoDelCliente.montoPesos,
        discountId: delCliente.discountId,
        name: delCliente.name,
        customerId: prep.normalizedCustomerId,
        descuentoDelCliente: true,
        ...(delCliente.authorizedById ? { autorizadoPor: delCliente.authorizedById } : {}),
        ...(creada.descuentoDelCliente.fueraDeTarifa ? { fueraDeTarifa: true } : {}),
      },
    })
  }

  // 🔴 D19 (hz:e82938e1:D19, encargos 01765a y 5b78aa): el uso de cada descuento de catálogo de la venta, en su PROPIA transacción corta
  // después del commit. Decisión «A» del founder: lo ya cobrado nunca se rechaza por el tope, así que aquí no hay nada que decidir antes
  // de guardar la venta; si el contador queda arriba, `DESCUENTO_SOBRE_TOPE` va en la MISMA transacción que la suma. Fuera de la venta a
  // propósito: tomar la fila `Discount` dentro de ella la cruzaba con el turno, el premio de sellos, la tarjeta de regalo y otras filas
  // `Discount` (Codex r3 #3–#5, r4 #4–#6). Residuo aceptado (como antes): si el proceso muere entre el commit y esta suma, ese uso no se
  // cuenta y el reintento con la misma llave tampoco lo suma.
  // Codex r5 #3 y #4: UN descuento por transacción. Nunca tiene dos filas `Discount` a la vez (no se cruza con la TPV, que toma las suyas
  // en otro orden) y, si falla el aviso de uno, los demás conservan su uso.
  let etiquetaContada = false
  for (const discountId of [...new Set(creada.usosPorSumar.ids)].sort()) {
    try {
      const contados = await withDeadlockRetry(
        tx =>
          sumarUsosDeVentaEnTx(tx, {
            venueId,
            orderId: order.id,
            discountIds: [discountId],
            enLaCola: prep.enLaCola,
            quien: creada.usosPorSumar.quien,
          }),
        { etiqueta: 'terminarVentaDeMostrador' },
      )
      if (creada.usosPorSumar.etiqueta?.discountId === discountId && contados.includes(discountId)) etiquetaContada = true
    } catch (error) {
      logger.error('❌ [ORDER.MOBILE] No se pudo sumar el uso de un descuento de la venta', {
        orderId: order.id,
        discountId,
        error: (error as Error).message,
      })
    }
  }

  // hz:b0c28cec:D17: el id de la etiqueta, sólo si su uso ya se confirmó arriba (fila con id ⇒ uso contado), en su propia transacción
  // corta y DESPUÉS de todas las sumas (Codex r6: nunca deshace una suma; r8: no compite con la suma de otro descuento de la venta).
  // Se espera antes de responder (r8 #2: al confirmar la venta, el tope por clienta ya la cuenta); cuesta lo que un descuento más.
  // Si falla, la fila se queda con su nombre y sin id, como en develop.
  const etiqueta = creada.usosPorSumar.etiqueta
  if (etiqueta && etiquetaContada) {
    try {
      await withDeadlockRetry(tx => etiquetarFilaDelImporteLibreEnTx(tx, { orderId: order.id, ...etiqueta }), {
        etiqueta: 'terminarVentaDeMostrador',
      })
    } catch (error) {
      logger.error('❌ [ORDER.MOBILE] No se pudo poner el id del descuento en la fila del importe libre', {
        orderId: order.id,
        discountId: etiqueta.discountId,
        error: (error as Error).message,
      })
    }
  }

  if (promotionTotals) {
    logger.info(
      `🎁 [ORDER.MOBILE] ${promocionesUnicas.length} promoción(es) aplicadas | order=${order.id} | subtotal=${promotionTotals.subtotal} | descuento=${promotionTotals.discount} | propina=${tipDecimal} | total=${promotionTotals.total}`,
    )
  }
}

/**
 * Create a new order with items (for mobile order-based payment flow)
 *
 * This is called by iOS/Android before initiating payment via BLE to TPV.
 * The TPV will then complete the payment using the orderId.
 *
 * Idempotent when the client sends `externalId` (offline-retry safety): a
 * repeated venueId+externalId returns the existing order — same contract as
 * the TPV's createOrder.
 *
 * @param venueId Venue ID (tenant isolation)
 * @param input Order creation parameters including items
 * @returns Created order with calculated totals
 */
export async function createOrderWithItems(venueId: string, input: CreateOrderInput): Promise<CreatedOrderResponse> {
  logger.info(
    `📱 [ORDER.MOBILE] Creating order with ${input.items.length} items | venue=${venueId} | type=${input.orderType || 'DINE_IN'} | source=${input.source || 'AVOQADO_IOS'}`,
  )
  validarOrigenYTipoDeVenta(input)

  // La hora de llegada (la hora de la venta en línea y la que acota la ventana de cada línea; `prepararVentaDeMostrador`).
  const llegada = new Date()

  // Idempotency short-circuit BEFORE any validation/creation work: an offline
  // client retrying after a lost response must get the original order back.
  const externalId = normalizeExternalId(input.externalId)
  rechazarLlaveDeCambio(externalId)
  if (externalId) {
    const existingOrder = await prisma.order.findUnique({
      where: {
        venueId_externalId: {
          venueId,
          externalId,
        },
      },
      include: createdOrderInclude,
    })
    if (existingOrder) return responderConOrdenExistente(venueId, existingOrder, input)
  }

  // D7 B: con premio y el total que vio el cliente, el canje va en la transacción y, si el total no cuadra, se deshace todo (409).
  const revision = revisionDelTotal(input, capturadaAntesDeLlegar(input, llegadaDeLaPeticion()))
  const prep = await prepararVentaDeMostrador(venueId, input, llegada, revision !== null)

  // Create order with items, and any item-discount `OrderDiscount` audit rows,
  // in a single transaction (matches TPV's transactional boundary —
  // order.tpv.service.ts createOrderWithItems writes its OrderDiscount rows
  // inside the same tx as the order/orderItem creation).
  //
  // 🔴 Y las promociones de la venta, con la reafirmación de su dinero, van en ESA MISMA transacción (Plan3b, fallo
  // T4-R1). La orden es privada hasta el commit: nadie —ni la captura fiscal, ni un cobro, ni un reintento con el mismo
  // externalId— puede verla sin su combo, y si una promoción truena se revierte la venta ENTERA: no queda cuenta a
  // medias que anular ni llave de idempotencia envenenada, así que el reintento del POS la crea normal.
  let created: VentaDeMostradorEnTx
  try {
    created = await withDeadlockRetry(
      async tx => {
        let venta = await crearVentaDeMostradorEnTx(tx, venueId, input, prep)
        if ('existente' in venta) return venta
        // D652: sólo la venta NUEVA de la cola de una terminal; la de una llave que ya existía no vuelve a anotar nada.
        if (input.cuponSinIdentificar && input.isOfflineReplay === true && input.terminalSerialNumber) {
          venta = {
            ...venta,
            cuponSinIdentificar: await anotarCuponSinIdentificarEnTx(tx, venueId, input, venta.order.id, prep.validatedStaffId || null),
          }
        }
        if (!input.stampRewardId) return venta
        const premio = await canjearPremioDeLaVentaNuevaEnTx(tx, venueId, venta.order.id, revision, input, venta.venta)
        return premio ? { ...venta, ...premio } : venta
      },
      {
        etiqueta: 'createOrderWithItems',
        ...ORDER_LOCK_WAIT_BUDGET,
      },
    )
  } catch (error) {
    // Red de seguridad del índice único (venueId, externalId): con el candado de la llave, dos reintentos de ESTA ruta ya
    // no chocan, pero otro escritor de la misma llave sí puede (la orden de la terminal comparte el índice). Sólo ESE
    // choque devuelve la ganadora; un P2002 de otro índice (p. ej. el de las líneas) sube tal cual.
    if (externalId && esChoqueDelUnico(error, UNICO_LLAVE_DE_LA_ORDEN)) {
      const winner = await prisma.order.findUnique({
        where: {
          venueId_externalId: {
            venueId,
            externalId,
          },
        },
        include: createdOrderInclude,
      })
      if (winner) return responderConOrdenExistente(venueId, winner, input, true)
    }
    throw await rechazoDeVentaDeCitaUnida(venueId, input, prep.linkedReservationId, externalId ?? null, error)
  }
  // Fuera de la transacción: el canje del premio del reintento usa `prisma`.
  if ('existente' in created) return responderConOrdenExistente(venueId, created.existente, input)
  const { order } = created
  const { cambiosDePrecio } = created.venta

  // D22: un descuento que pedía aprobación entró de la cola sin ella (#428: lo cobrado ya ocurrió). Recién hecho el commit, antes de
  // lo que pueda fallar después (un reintento sale con la venta que ya está y no vuelve a avisar), y sin esperarlo.
  if (created.sinAprobacion) avisarDescuentoSinAprobacion(venueId, input, order.id, created.sinAprobacion, llegada)

  await terminarVentaDeMostrador(venueId, created, prep)

  // 🔴 El premio se aplica AQUÍ, con la orden ya creada y antes de devolverla: el
  // punto de venta cobra el total que sale de esta respuesta.
  // D13: con el vendedor de baja, el canje va a nombre de quien quedó la venta (la sesión).
  const staffDelCanje = prep.vendedorDeBaja ? prep.validatedStaffId : input.staffId
  // D7 B: si ya se canjeó dentro de la transacción (la caja nueva), aquí sólo va lo de después del commit.
  const canjeRevisado = created.revisado ? await terminarCanjeRevisado(venueId, order.id, input, created.revisado, staffDelCanje) : null
  // S5: el combo canjeado en la transacción lo dice, con lo que falta cobrar leído AHÍ (la caja cobra eso, aunque falle la relectura).
  const stampReward = canjeRevisado
    ? created.amountDueCents !== undefined
      ? { ...canjeRevisado, combo: true as const, cobrable: true, amountDueCents: created.amountDueCents }
      : canjeRevisado
    : created.comboRechazado
      ? await terminarComboRechazado(venueId, order.id, input, created.comboRechazado, staffDelCanje)
      : await applyStampRewardToNewOrder(
          venueId,
          order.id,
          input.stampRewardId,
          staffDelCanje,
          input.stampRewardExpectedDiscount,
          // Después del commit nunca se canjea un combo (`cobroDelMomento: false`): sólo un premio de una parte, como hoy.
          origenDeLaCaja(input, false),
          capturadaAntesDeLlegar(input, llegadaDeLaPeticion()),
          generacionDelPremio(input),
        )

  // 🔴 Y si se aplicó, hay que RELEER. `order` es el objeto en memoria de antes del
  // descuento; devolverlo tal cual haría que el aparato cobre el total sin descontar
  // — el premio quemado y el cliente pagando completo, que es la peor combinación.
  let releida: typeof order | null = null
  if (stampReward.applied) {
    try {
      releida = await prisma.order.findUnique({ where: { id: order.id }, include: createdOrderInclude })
    } catch (error) {
      // S5: con el combo, la caja cobra `amountDueCents` (leído en la transacción): una relectura fallida no le quita la respuesta.
      if (created.amountDueCents === undefined) throw error
      logger.warn('S5: no se pudo releer la venta con combo', { venueId, orderId: order.id, error: String(error) })
    }
  }
  const orderFinal = releida ?? order

  // Emit Socket.IO event for real-time order creation
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: order.id,
      orderNumber: order.orderNumber,
      orderType: order.type,
      source: order.source,
      total: Number(orderFinal.total),
    })
  }

  // D652: antes que el de precio no reconocido (misma llave y mismo aviso: el primero es el que llega y explica el cupón).
  if (created.cuponSinIdentificar) avisarSiEsDeLaColaDeTerminal(venueId, input, AVISO_PRECIO_CAMBIADO, created.cuponSinIdentificar)
  avisarPrecioNoReconocido(venueId, input, orderFinal, cambiosDePrecio)
  // hz:e0b12f00:D2: después del commit y sin esperarlo (nunca lanza). Su bitácora ya quedó en la transacción.
  if (created.regaloSinPermisoPesos != null) {
    void avisarVentaSinRed(venueId, AVISO_DESCUENTO_SIN_PERMISO, {
      externalId: normalizeExternalId(input.externalId) ?? order.id,
      orderId: order.id,
      montoCents: Math.round(created.regaloSinPermisoPesos * 100),
      staffId: input.performedBy,
    })
  }

  // Flatten and return response
  return {
    ...toCreatedOrderResponse(orderFinal as typeof order),
    ...(input.stampRewardId ? { stampReward } : {}),
    ...(cambiosDePrecio.length ? { priceChanges: cambiosDePrecio } : {}),
  }
}

/** Lo que costaría la venta de mostrador (pesos, como la cuenta); la máquina de efectivo lo pasa a centavos en su frontera. */
export interface VentaCotizada {
  renglones: Array<{ productId: string | null; name: string; quantity: number; unitPrice: number; total: number; discount: number }>
  subtotal: number
  /** Los de renglón (con las cortesías) más el de la cuenta. */
  descuento: number
  propina: number
  /** `subtotal − descuento + propina`, como el `total` de la cuenta. */
  total: number
  cambiosDePrecio: CambioDePrecio[]
}

/**
 * Máquina de efectivo (R4-2): lo que costaría AHORA la venta de mostrador de `createOrderWithItems` (en línea), sin escribir nada, sin
 * candados y sin cuenta. Las mismas lecturas y validaciones (`prepararVentaDeMostrador`, `buildOrderItemsData`: precios, extras, peso,
 * descuentos de renglón, «Ajuste de precio», precio que vio el cliente y sus 400/403/409) y, encima, la aritmética de la cuenta de
 * `crearVentaDeMostradorEnTx` sin combos ni cupón: cortesías, descuento de catálogo o libre de la cuenta, su aprobación, el regalo y la
 * propina. Los combos y el cupón sólo existen escribiendo (el motor de promociones) o apartando: aquí se rechazan y quien llama los deja
 * fuera. 🔴 ESPEJO: si cambia el descuento de la cuenta en `crearVentaDeMostradorEnTx`, cambia aquí. Desde la fase 1a la máquina no le
 * pasa carritos con descuento (decisión a del founder): `cotizacionDeLaMaquina.test.ts` compara con la creación real sólo totales sin
 * descuento; la aritmética de descuentos de aquí queda sin quien la pruebe hasta que un llamador la vuelva a usar.
 */
export async function cotizarVentaDeMostrador(venueId: string, input: CreateOrderInput): Promise<VentaCotizada> {
  validarOrigenYTipoDeVenta(input)
  if (input.couponCode || input.items.some(item => item.promotionRef)) {
    throw new BadRequestError('Una venta con cupón o combo todavía no se puede cotizar.')
  }
  const prep = await prepararVentaDeMostrador(venueId, input)
  const {
    itemsData,
    subtotal,
    itemDiscountTotal: catalogDiscountTotal,
    cambiosDePrecio,
  } = await buildOrderItemsData(venueId, prep.itemsNormales, undefined, prep.precioMostrado, undefined, input)

  // Las cortesías regalan el bruto de su renglón (mismo orden que el alta: productos y luego «Otro importe»).
  const inputsEnOrdenDeCreacion = [...prep.itemsNormales.filter(i => i.productId), ...prep.itemsNormales.filter(i => !i.productId)]
  const esCortesia = (k: number) => inputsEnOrdenDeCreacion[k].isCortesia === true
  const cortesiaTotal = itemsData.reduce(
    (suma: Prisma.Decimal, item, k) => (esCortesia(k) ? suma.plus(item.total) : suma),
    new Prisma.Decimal(0),
  )
  const itemDiscountTotal = catalogDiscountTotal + cortesiaTotal.toNumber()
  const remainingAfterItemDiscounts = Math.max(0, subtotal - itemDiscountTotal)

  const orderDiscount = input.orderDiscountId ? await prisma.discount.findFirst({ where: { id: input.orderDiscountId, venueId } }) : null
  if (input.orderDiscountId && !orderDiscount) {
    throw new BadRequestError(`Descuento no encontrado o no pertenece a esta sucursal: ${input.orderDiscountId}`)
  }
  if (orderDiscount) validateDiscountActive(orderDiscount, { horaDeLaVenta: undefined, enLaCola: false })
  if (orderDiscount?.type === 'COMP' && (input.canCompItems !== true || !input.performedBy)) {
    throw new ForbiddenError('No tienes permiso para dar cortesías')
  }
  const idDeLaEtiqueta = input.descuentoDeCatalogoId ?? input.descuentoDelCliente?.discountId
  const etiquetaDeCuenta =
    !orderDiscount && idDeLaEtiqueta && (input.discount ?? 0) > 0
      ? await prisma.discount.findFirst({
          where: { id: idDeLaEtiqueta, venueId },
          select: { requiresApproval: true, type: true, scope: true },
        })
      : null
  if ((pideAprobacionDeGerente(orderDiscount) || pideAprobacionDeGerente(etiquetaDeCuenta)) && !input.aprobacionDelDescuento) {
    throw sinAprobacionDelDescuento()
  }
  const orderLevelDiscountDecimal = orderDiscount
    ? calculateDiscountPesos(orderDiscount, remainingAfterItemDiscounts)
    : Math.min(remainingAfterItemDiscounts, Math.max(0, (input.discount || 0) / 100))
  // hz:e0b12f00:D2: el descuento libre que regala la cuenta pide permiso como al crearla (lanza `RegaloSinPermisoError`).
  if (descuentoDeCuentaRegala(!orderDiscount, orderLevelDiscountDecimal, remainingAfterItemDiscounts)) autorizarRegaloDeCuenta(input)

  const descuento = itemDiscountTotal + orderLevelDiscountDecimal
  return {
    renglones: itemsData.map((item, k) => ({
      productId: item.productId ?? null,
      name: item.productName,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      total: Number(item.total),
      discount: esCortesia(k) ? Number(item.total) : Number(item.discountAmount),
    })),
    subtotal,
    descuento,
    propina: prep.tipDecimal,
    total: subtotal - descuento + prep.tipDecimal,
    cambiosDePrecio,
  }
}

// ── S1–S5 del rumbo A (hz:ca384958:D3): la cotización del combo en una venta nueva ────────────────────────────────────────────────

/** El dinero de la cotización, en centavos enteros: lo que la caja pinta y, tal cual, lo que manda al alta. */
export interface DesgloseDelCombo {
  subtotalCents: number
  otrosDescuentosCents: number
  /** El importe de la fila del premio: el `stampRewardExpectedDiscount` del alta. */
  rewardCents: number
  /** Lo que falta cobrar, sin propina ni redondeo: el `stampRewardExpectedTotal` del alta. */
  totalCents: number
}
export interface RegaloDelCombo {
  parte: number
  nombreDeLaParte: string
  producto: string
  cents: number
}
export type FaltanteDelCombo = { parte: number; nombre: string } & ParteSinUsar
export interface CotizacionDelCombo {
  rewardId: string
  /** El `createdAt` del premio (ISO): el `stampRewardVersion` del alta. `null` si el premio no existe en este negocio. */
  version: string | null
  aplica: boolean
  motivo?: string
  desglose: DesgloseDelCombo
  regala: RegaloDelCombo[]
  faltantes: FaltanteDelCombo[]
  usarSin: { partes: ParteSinUsar[]; desglose: DesgloseDelCombo; regala: RegaloDelCombo[] } | null
  /** Codex código r1 #8: los precios que BAJARON desde el catálogo de la caja, como el `priceChanges` del 201 del alta. Sin cambios, no viene. */
  priceChanges?: CambioDePrecio[]
}

/** El resultado viaja como error para que la transacción se deshaga (como `Simulada` de la tienda): sale al primer intento. */
export class SimulacroDelAlta extends Error {
  constructor(readonly resultado: CotizacionDelCombo) {
    super('cotización del combo: se deshace a propósito')
  }
}

/** Una transacción que SIEMPRE se deshace: el `throw` va dentro. Si regresara sin lanzar, algo pudo quedar escrito: 500. */
export async function deshacerSiempre(
  fn: (tx: TxConReintento) => Promise<CotizacionDelCombo>,
  transaccion: { maxWait: number; timeout: number },
): Promise<CotizacionDelCombo> {
  try {
    await withDeadlockRetry(
      async tx => {
        throw new SimulacroDelAlta(await fn(tx))
      },
      { etiqueta: 'cotizarComboEnVentaNueva', ...transaccion },
    )
  } catch (error) {
    if (error instanceof SimulacroDelAlta) return error.resultado
    throw error
  }
  throw new InternalServerError('La cotización del combo no se deshizo')
}

export const COTIZACION_OCUPADA = 'STAMP_QUOTE_BUSY'
const cotizacionOcupada = () => new ServiceUnavailableError('No se pudo calcular el premio ahora. Intenta de nuevo.', COTIZACION_OCUPADA)

/**
 * La venta del simulacro: sin llave, mesa, reserva, cobro, «Usar sin …» (la cotización valora el combo completo) ni marcas de la cola.
 * S2c: se omite SÓLO la firma (comprobar y gastar el PIN o la aprobación del gerente: cortesía, D4, regalo, descuento de cuenta o del
 * cliente), como si se fuera a dar; la juzga y la gasta el alta real. El permiso propio de la sesión (`descuentoConPermisoPropio`) es el
 * real, y toda condición de negocio de esos jueces se conserva (plan, sucursal, vendedor, vigencias, el descuento que cambió).
 */
function ventaDelSimulacro(input: CreateOrderInput): CreateOrderInput {
  return {
    ...input,
    externalId: null,
    tableId: null,
    reservationId: null,
    payLater: null,
    metodoDePago: null,
    stampRewardCash: undefined,
    stampRewardSkipParts: undefined,
    isOfflineReplay: false,
    ventaDeTerminal: undefined,
    cuponSinIdentificar: undefined,
    createdAtLocal: null,
    shiftIdDeLaVenta: null,
    cashDrawerSessionId: null,
    turnoPorConciliar: false,
    turnoDelServidor: false,
    canCompItems: true,
    performedBy: input.sesionStaffId ?? input.performedBy,
    regaloAutorizadoPor: undefined,
    cortesiaDeCuentaConPin: false,
    aprobacionDelDescuento: {},
    descuentoDeCuentaAutorizadoPor: undefined,
    autorizacionDelDescuento: null,
  }
}

const esNoDelCanje = (error: unknown): error is AppError => error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500

/** Lo que cobra la cuenta ahora, del recálculo real (centavos). `rewardCents` = la fila del premio, si ya se canjeó. */
async function desgloseEnTx(tx: TxConReintento, venueId: string, orderId: string, rewardCents: number): Promise<DesgloseDelCombo> {
  const totalCents = aCentavos(await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId))
  const cuenta = await tx.order.findUnique({ where: { id: orderId }, select: { subtotal: true, discountAmount: true } })
  return {
    subtotalCents: aCentavos(cuenta?.subtotal ?? 0),
    otrosDescuentosCents: aCentavos(cuenta?.discountAmount ?? 0) - rewardCents,
    rewardCents,
    totalCents,
  }
}

/**
 * El canje de la cotización (`simularCanjeEnTx`: la fila del premio y el recálculo real, sin quemar el premio), bajo un SAVEPOINT: un «no»
 * (4xx) deja la cuenta como estaba y se cuenta como «no aplica».
 */
async function canjeDeLaCotizacionEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  rewardId: string,
  opciones: OpcionesDelCanje,
  partes: ParteDelPremio[],
): Promise<{ desglose: DesgloseDelCombo; regala: RegaloDelCombo[] } | { no: string }> {
  const { simularCanjeEnTx } = await import('../wallet/redeemStampReward.service')
  await tx.$executeRawUnsafe('SAVEPOINT canje_de_la_cotizacion')
  let canje: Awaited<ReturnType<typeof simularCanjeEnTx>>
  try {
    canje = await simularCanjeEnTx(tx, venueId, orderId, rewardId, opciones)
  } catch (error) {
    if (!esNoDelCanje(error)) throw error
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT canje_de_la_cotizacion')
    return { no: error.message }
  }
  const fila = await tx.orderDiscount.findFirst({ where: { id: canje.filaId, orderId }, select: { amount: true, reparto: true } })
  // Lo que cada renglón recibió de la fila (ya topado) se reparte entre las piezas que cayeron en él, por lo que vale cada una.
  const porRenglon = leerReparto(fila?.reparto)?.renglones ?? {}
  const ids = [...new Set(canje.piezas.map(p => p.renglonId))]
  const nombres = new Map(
    (await tx.orderItem.findMany({ where: { orderId, id: { in: ids } }, select: { id: true, productName: true }, take: ids.length })).map(
      r => [r.id, r.productName] as const,
    ),
  )
  const regala: RegaloDelCombo[] = []
  for (const id of ids) {
    const suyas = canje.piezas.filter(p => p.renglonId === id)
    const cents = repartirConTopes(
      porRenglon[id] ?? 0,
      suyas.map(p => ({ peso: p.centavos, tope: p.centavos })),
    )
    suyas.forEach((p, k) =>
      regala.push({ parte: p.parte, nombreDeLaParte: partes[p.parte]?.nombre ?? '', producto: nombres.get(id) ?? '', cents: cents[k] }),
    )
  }
  regala.sort((a, b) => a.parte - b.parte)
  return { desglose: await desgloseEnTx(tx, venueId, orderId, aCentavos(fila?.amount ?? 0)), regala }
}

/** Dentro del simulacro: crea la venta, valora el combo completo y, según falte o no algo, canjea el combo o «Usar sin …». */
async function cotizarEnTx(
  tx: TxConReintento,
  venueId: string,
  venta: CreateOrderInput,
  prep: PreparacionDeVenta,
  version: string | null,
): Promise<CotizacionDelCombo> {
  const { techosDeLaSimulacionEnTx } = await import('../online-ordering/beneficios.service')
  const { valorarComboEnTx } = await import('../wallet/redeemStampReward.service')
  await techosDeLaSimulacionEnTx(tx)
  const creada = await crearVentaDeMostradorEnTx(tx, venueId, venta, prep, undefined, { folio: `COTIZACION-${cuid()}` })
  if ('existente' in creada) throw new InternalServerError('La cotización del combo encontró una venta con llave')
  const orderId = creada.order.id
  const rewardId = venta.stampRewardId!
  // Canje inmediato (el combo se cobra en el momento), con lo que la caja declara: entiende partes y combos y la versión que escaneó.
  const generacionEsperada = generacionDelPremio(venta)
  const origen = origenDeLaCaja(venta, true)
  const opciones: OpcionesDelCanje = {
    origen,
    ...(generacionEsperada !== undefined ? { generacionEsperada } : {}),
  }
  const sinPremio = await desgloseEnTx(tx, venueId, orderId, 0)
  const { cambiosDePrecio } = creada.venta
  const precios = cambiosDePrecio.length ? { priceChanges: cambiosDePrecio } : {}
  const noAplica = (motivo: string, faltantes: FaltanteDelCombo[] = []): CotizacionDelCombo => ({
    rewardId,
    version,
    aplica: false,
    motivo,
    desglose: sinPremio,
    regala: [],
    faltantes,
    usarSin: null,
    ...precios,
  })
  // Codex código r1 #7: un «no» del canje (ya canjeado, vencido, de otra clienta…) no da una versión con la que la caja pueda canjear.
  const noDelCanje = (motivo: string): CotizacionDelCombo => ({ ...noAplica(motivo), version: null })

  let valor: Awaited<ReturnType<typeof valorarComboEnTx>>
  try {
    valor = await valorarComboEnTx(tx, venueId, orderId, rewardId, opciones)
  } catch (error) {
    if (esNoDelCanje(error)) return noDelCanje(error.message)
    throw error
  }
  const { partes } = valor
  if (valor.faltantes.length === 0) {
    const completo = await canjeDeLaCotizacionEnTx(tx, venueId, orderId, rewardId, opciones, partes)
    if ('no' in completo) return noDelCanje(completo.no)
    return { rewardId, version, aplica: true, ...completo, faltantes: [], usarSin: null, ...precios }
  }

  const faltantes: FaltanteDelCombo[] = valor.faltantes.map(i => {
    const p = partes[i]
    return p.tipo === 'PRODUCTO'
      ? { parte: i, nombre: p.nombre, productId: p.productId }
      : { parte: i, nombre: p.nombre, categoryId: p.categoryId }
  })
  const cotizacion = noAplica(textoDeFaltantes(partes, valor.faltantes), faltantes)
  const sinLas = valor.sinLasFaltantes
  if (!sinLas) return cotizacion
  // «Usar sin …»: el canje real con las partes que faltan y el importe YA topado que dio la valoración (hallazgo 5).
  const usarSin = await canjeDeLaCotizacionEnTx(
    tx,
    venueId,
    orderId,
    rewardId,
    { ...opciones, origen: { ...origen, sinPartes: sinLas.sinPartes }, descuentoEsperado: sinLas.monto },
    partes,
  )
  return 'no' in usarSin ? cotizacion : { ...cotizacion, usarSin: { partes: sinLas.sinPartes, ...usarSin } }
}

/**
 * 🔴 DINERO. S2 del rumbo A (hz:ca384958:D3): qué regala el combo en esta venta nueva, cuánto baja y qué falta, haciendo el alta «de
 * mentiras» (`crearVentaDeMostradorEnTx` + el canje real + el recálculo real) en una transacción que SIEMPRE se deshace. Con el MISMO
 * cupo y techos que las simulaciones de la tienda: cupo lleno, techo vencido o pool sin cupo ⇒ 503 `STAMP_QUOTE_BUSY` (nunca «no
 * aplica»). Un «no» del canje ⇒ `aplica:false` con su motivo; lo demás (precio cambiado, plan, sucursal) sale como del alta.
 */
export async function cotizarComboEnVentaNueva(venueId: string, input: CreateOrderInput): Promise<CotizacionDelCombo> {
  if (!input.stampRewardId) throw new BadRequestError('Falta el premio que se va a cotizar', 'STAMP_REWARD_REQUIRED')
  validarOrigenYTipoDeVenta(input)
  const venta = ventaDelSimulacro(input)
  const { tomarLugar, cedeLaSimulacion, SIMULACION } = await import('../online-ordering/beneficios.service')
  try {
    // Codex código r2 #6: con el MISMO filtro del canje (sucursal y clienta de la venta). El premio de otra clienta no existe aquí: no
    // contesta «no es un combo» ni su versión; sin clienta no se lee y el canje del simulacro contesta lo de siempre.
    const clienta = input.customerId?.trim() || null
    const premio = clienta
      ? await prisma.stampReward.findFirst({
          where: { id: input.stampRewardId, venueId, customerId: clienta },
          select: { parts: true, createdAt: true },
        })
      : null
    if (premio && !tieneVariasPartes(premio.parts)) {
      throw new BadRequestError('Este premio no es un combo: no se cotiza', 'STAMP_REWARD_NOT_COMBO')
    }
    const prep = await prepararVentaDeMostrador(venueId, venta, undefined, false, { sinFirma: true })
    const version = premio ? premio.createdAt.toISOString() : null
    // Codex código r1 #6: el lugar sólo mientras corre la transacción que se deshace; las lecturas de arriba no lo apartan.
    const soltar = await tomarLugar(venueId)
    if (!soltar) throw cotizacionOcupada()
    try {
      return await deshacerSiempre(tx => cotizarEnTx(tx, venueId, venta, prep, version), SIMULACION.transaccion)
    } finally {
      soltar()
    }
  } catch (error) {
    if (cedeLaSimulacion(error)) throw cotizacionOcupada()
    throw error
  }
}

/**
 * La orden con esta llave ya existe (la caja perdió la respuesta, o perdió la carrera del índice único): se responde ESA,
 * nunca se crea otra ni se toca su precio. La comparten el atajo de idempotencia y la rama del índice único.
 */
async function responderConOrdenExistente(
  venueId: string,
  orden: Prisma.OrderGetPayload<{ include: typeof createdOrderInclude }>,
  input: CreateOrderInput,
  carrera = false,
): Promise<CreatedOrderResponse> {
  // La venta de «Cobrar» de la terminal que sube con otro tipo de pedido (hz:0dc01bdd:D3): gana lo último que eligió la cajera.
  if (orden.source === 'TPV' && input.orderType) await corregirElTipoDeCobrar(venueId, orden.id, input.orderType)
  const llave = normalizeExternalId(input.externalId)
  // S5: con la petición guardada de su combo, responde con ella y nunca vuelve a canjear (aunque el cuerpo ya no traiga el premio).
  const guardada = leerPeticionGuardada(orden.stampRewardRequest)
  if (carrera) logger.warn(`🛡️ [ORDER.MOBILE] Concurrent duplicate blocked by unique index (externalId=${llave}) — returning winner`)
  else logger.warn(`🔄 [ORDER.MOBILE] Duplicate createOrderWithItems detected (externalId=${llave}) — returning existing order`)
  // 🔴 La caja que reintenta (perdió la respuesta, o perdió la carrera) tiene que saber qué pasó con el premio en el PRIMER
  // intento: sin esto lo leería como «no aplicado» y cobraría el precio completo con el premio ya quemado.
  let respuesta: CreatedOrderResponse
  if (guardada)
    respuesta = { ...toCreatedOrderResponse(orden), stampReward: await respuestaGuardadaDelCombo(venueId, orden.id, guardada, input) }
  else if (input.stampRewardId) {
    // S4: «cobro del momento» con el método guardado (`stampRewardRequest.metodo`), nunca con el cuerpo de ahora.
    const stampReward = await ensureStampRewardOnExistingOrder(
      venueId,
      orden.id,
      input.stampRewardId,
      input.staffId,
      input.stampRewardExpectedDiscount,
      origenDelReintento(input, orden.stampRewardRequest),
      capturadaAntesDeLlegar(input, llegadaDeLaPeticion()),
      generacionDelPremio(input),
    )
    // Si el reintento lo canjeó AHORA, `orden` se leyó antes del descuento: se relee (la caja cobra esta respuesta).
    const ordenReleida = stampReward.applied
      ? ((await prisma.order.findUnique({ where: { id: orden.id }, include: createdOrderInclude })) ?? orden)
      : orden
    // D7 v30: el reintento de un alta revisada también lo dice (`totalRevisado`), si la venta sigue valiendo lo que vio el cliente.
    const revisada =
      stampReward.applied &&
      revisionDelTotal(input, capturadaAntesDeLlegar(input, llegadaDeLaPeticion())) !== null &&
      Math.round(Number(ordenReleida.total) * 100) === input.stampRewardExpectedTotal
    respuesta = { ...toCreatedOrderResponse(ordenReleida), stampReward: revisada ? { ...stampReward, totalRevisado: true } : stampReward }
  } else respuesta = toCreatedOrderResponse(orden)
  // Y con qué precio quedó cada línea: comparado con lo GUARDADO, por `externalId` de línea (nunca por producto). Las
  // líneas se ven como las vio la creación (llaves repetidas quitadas), para no responder dos veces la misma.
  const cambios = cambiosDeOrdenExistente(
    sinLlavesDeLineaRepetidas(input.items.filter(it => !it.promotionRef)),
    orden.items.map(i => ({
      externalId: i.externalId,
      productId: i.productId,
      productName: i.productName,
      unitPrice: Number(i.unitPrice),
      modifiers: i.modifiers.map(m => ({ modifierId: m.modifierId, price: Number(m.price) })),
    })),
  )
  // El primer intento ya avisó (si llegó a hacerlo): el aviso se deduplica por llave.
  avisarPrecioNoReconocido(venueId, input, orden, cambios)
  const otherCustomer = await deOtroCliente(prisma, orden.id, input.customerId)
  // hz:ec8ddb18:D3: la que vuelve como «Pagar después» queda como fiado y contesta cómo está AHORA; `orden` se leyó antes.
  const fiado = input.payLater === true ? await dejarloComoFiado(prisma, venueId, orden.id) : null
  return { ...respuesta, ...fiado, ...(cambios.length ? { priceChanges: cambios } : {}), ...(otherCustomer ? { otherCustomer } : {}) }
}

/**
 * Get order details by ID
 *
 * @param venueId Venue ID (tenant isolation)
 * @param orderId Order ID
 * @param caja `pagadosAlLlegar`: como en `listOrders`; sin eso, la pagada que nunca llegó no existe para ella (hz:be9ff982:D1)
 * @returns Order with items and payment status
 */
export async function getOrder(
  venueId: string,
  orderId: string,
  caja: Pick<ListOrdersInput, 'pagadosAlLlegar'> = {},
): Promise<OrderDetailResponse> {
  logger.info(`📱 [ORDER.MOBILE] Getting order ${orderId} | venue=${venueId}`)

  const order = await prisma.order.findUnique({
    where: {
      id: orderId,
      venueId,
      ...(caja.pagadosAlLlegar ? {} : NO_RETENIDA_HASTA_LLEGADA),
    },
    include: {
      table: { select: { number: true, isTabSlot: true } },
      servedBy: {
        select: { firstName: true, lastName: true },
      },
      // hz:d8f737a3:D6: el panel «Cliente» enseña a la clienta ligada, no la etiqueta. Sólo su nombre (Codex r1 #1) y,
      // hz:2eb4740a:D14, su grupo si no está eliminado.
      customer: {
        select: { firstName: true, lastName: true, customerGroup: { where: { active: true }, select: { id: true, name: true } } },
      },
      serviceCharges: true,
      items: {
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
              categoryId: true,
            },
          },
          modifiers: {
            include: {
              modifier: true,
            },
          },
        },
        orderBy: {
          createdAt: 'asc',
        },
      },
      payments: {
        select: {
          id: true,
          amount: true,
          tipAmount: true,
          method: true,
          status: true,
          createdAt: true,
          // ADITIVO: sin `type` un reembolso es indistinguible de un cobro
          // negativo. NO se serializa en `payments[]` (contrato viejo intacto);
          // alimenta `refundState`/`refundedAmount` y el saldo aditivo de precuenta.
          type: true,
          // D19: lo que un reembolso de abono volvió a deber (no se serializa en `payments[]`; sólo alimenta el saldo).
          reopenedAmount: true,
          reopenedTipAmount: true,
          // 1b Q27/Q28: qué cobro es saldo de tarjeta.
          tenderType: { select: { systemKind: true } },
          // hz:89bb2e77:D1: el nombre de la forma de pago, para el ticket final.
          tenderLabel: true,
          externalSource: true,
          // Rappi 2b: lo cobrado por cuenta de Rappi (sólo alimenta `deliveryCashBreakdown`; no se serializa en `payments[]`).
          thirdPartyCashAmount: true,
          processedBy: {
            select: { firstName: true, lastName: true },
          },
        },
      },
      // D15: el reparto sólo para decir qué fila quedó fija al cobrar vales (`congeladoPorVales`) y de qué renglón es (`itemId`); no viaja.
      orderDiscounts: {
        select: {
          id: true,
          ...COLUMNAS_DEL_ESPEJO,
          isAutomatic: true,
          taxReduction: true,
          ...NOMBRE_DEL_DESCUENTO_SELECT,
        },
      },
      // Sólo para saber si la cuenta se puede separar (`noSePuedeSeparar`); no viajan.
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      areaTicketCheckoutSession: { select: { id: true } },
      // Promociones vendidas en la cuenta — el POS agrupa sus líneas bajo el
      // nombre del combo tal como se cobró (snapshot), no el nombre vivo.
      promotions: {
        select: {
          id: true,
          instanceId: true,
          snapshotJson: true,
          grossCents: true,
          discountCents: true,
          netCents: true,
          needsReview: true,
          items: { select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }

  // hz:b7db38c8:D2 (aditivo): las cuentas que se juntaron en ésta; el POS frena «Pagar» por lo que le rechazaron de ellas.
  const { cuentasUnidasEn } = await import('./unirCuentas.mobile.service')
  const cuentasUnidas = await cuentasUnidasEn(prisma, venueId, orderId)
  const retenida = await retenidaHastaSuHora(
    prisma,
    { id: orderId, venueId, source: order.source, paymentStatus: order.paymentStatus },
    new Date(),
  )

  // Flatten modifiers for mobile response
  const flattenedOrder = flattenOrderModifiers(order)

  // Sólo dinero ocurrido: COMPLETED, incluido `type` para que REFUND no reabra deuda.
  // El calculador compartido suma la propina al total y al pagado; no se resta de la mercancía.
  // Proyección pura de lo ya leído: sin otra consulta ni cambios a los importes legacy.
  const completados = (flattenedOrder.payments || []).filter((p: any) => p.status === 'COMPLETED')
  const balance = computeOrderBalance(flattenedOrder, completados)
  // Rappi 2b: un pedido con repartidor propio en efectivo debe además propina y tarifa de Rappi (null en todo lo demás). Una venta ya
  // cerrada no vuelve a pedir nada a la caja (Codex código r1 #5): si se saldó con otro medio, la tarifa la concilia el gerente.
  const reparto = esVentaCerrada(flattenedOrder.paymentStatus) ? null : saldoDeCobroDeReparto(flattenedOrder, completados)
  // hz:14c40593:D4: lo que vale cada producto en una cuenta aparte y por qué ésta no se puede separar, con las cuentas y la regla de separar.
  const partes = partesDeLosRenglones(order)
  const [porQueNo, salioDe, quedoEn] = await Promise.all([
    noSePuedeSeparar(prisma, order, order.orderDiscounts ?? [], order.serviceCharges ?? [], () => balance.paidAmount.greaterThan(0)).catch(
      error => {
        // Un dato raro no impide abrir la cuenta ni cobrarla; separar lo vuelve a revisar.
        logger.error(`[ORDER.MOBILE] No se pudo saber si ${orderId} se puede separar; la cuenta abre sin decirlo`, { venueId, error })
        return null
      },
    ),
    // De cuál salió y con cuál se juntó no se callan: sin eso, el aparato no reconoce su propia cuenta y la podría cobrar otra vez.
    separadaDe(prisma, venueId, order),
    juntadaCon(prisma, venueId, order.mergedIntoOrderId),
  ])
  const aceptaProductos =
    esCuentaDeUnaLlegada(flattenedOrder) &&
    !esVentaCerrada(flattenedOrder.paymentStatus) &&
    !ALIVE_ORDER_EXCLUDED_STATUSES.includes(flattenedOrder.status)
  const pagadaConPaquete = (await citasYaPagadas(prisma, venueId, [order])).has(order.id)
  // La marca se lee después que el saldo: si en medio otra caja le agregó algo, «$0.00 sin marca» no fue verdad ni antes ni después (la
  // caja ofrecería cerrarla en cero). Se lee de nuevo.
  if (!pagadaConPaquete && order.reservationId && Number(order.total) === 0) {
    if ((await prisma.order.count({ where: { id: orderId, venueId, total: 0 } })) === 0) return getOrder(venueId, orderId, caja)
  }

  return {
    id: flattenedOrder.id,
    orderNumber: flattenedOrder.orderNumber,
    status: flattenedOrder.status,
    paymentStatus: flattenedOrder.paymentStatus,
    type: flattenedOrder.type,
    source: flattenedOrder.source,
    subtotal: Number(flattenedOrder.subtotal),
    taxAmount: Number(flattenedOrder.taxAmount),
    // Aditivo (IVA por producto, plan 7, r2 R2-13): el IVA que la orden de verdad suma aparte (0 con IVA_INCLUIDO o cancelada).
    addedTaxAmount: impuestoQueSeCobraAparte(flattenedOrder).toNumber(),
    discountAmount: Number(flattenedOrder.discountAmount),
    tipAmount: Number(flattenedOrder.tipAmount),
    total: Number(flattenedOrder.total),
    preBillBalance: {
      orderTotalCents: pesosToCents(balance.total.toNumber()),
      totalPaidCents: pesosToCents(balance.paidAmount.toNumber()),
      remainingBalanceCents: saldoPorCobrarCents(flattenedOrder, completados),
      tipAmountCents: pesosToCents(balance.tipAmount.toNumber()),
      ...(reparto
        ? {
            deliveryCashBreakdown: {
              saleCents: pesosToCents(reparto.ventaPendiente.toNumber()),
              tipCents: pesosToCents(reparto.propinaPendiente.toNumber()),
              thirdPartyCents: pesosToCents(reparto.tercerosPendiente.toNumber()),
              thirdPartyLabel: 'Rappi',
            },
          }
        : {}),
    },
    staffName: flattenedOrder.servedBy ? `${flattenedOrder.servedBy.firstName} ${flattenedOrder.servedBy.lastName}`.trim() : null,
    // Additive: dueño del cheque con id — para la UI read-only de propiedad de mesa.
    waiter: flattenedOrder.servedById
      ? {
          id: flattenedOrder.servedById,
          name: flattenedOrder.servedBy ? `${flattenedOrder.servedBy.firstName} ${flattenedOrder.servedBy.lastName}`.trim() : '',
        }
      : null,
    customerName: flattenedOrder.customerName,
    etiqueta: etiquetaDeFicha(flattenedOrder),
    // The ATTACHED customer (Cliente tab). Additive: the POS needs it to read
    // that customer's loyalty balance for "Recompensas".
    customerId: flattenedOrder.customerId ?? null,
    // hz:d8f737a3:D6 (visto en la SAMSUNG): tras «Cambiar cliente» la etiqueta seguía con la anterior; el panel lee esto.
    customerDisplayName: flattenedOrder.customerId ? nombreDeLaClienta(flattenedOrder.customer) : null,
    customerGroup: flattenedOrder.customer?.customerGroup ?? null,
    specialRequests: flattenedOrder.specialRequests,
    covers: comensalesParaLaApp(flattenedOrder.covers),
    orderType: flattenedOrder.type,
    // Applied ORDER-level discounts, for the check panel's Descuentos list.
    // D15: `congeladoPorVales` = la rebaja quedó fija al cobrar vales (Mesas pinta su «Quitar» en gris). Una app vieja lo ignora.
    discounts: (flattenedOrder.orderDiscounts || []).map((d: any) => ({
      id: d.id,
      discountId: d.discountId ?? null,
      name: d.name,
      // hz:eee2741e:D3 (aditivo): el nombre para el papel del cliente; `name` puede ser la razón interna de una terminal vieja.
      ticketName: nombreParaElCliente(d),
      amount: Number(d.amount),
      congeladoPorVales: esFilaDeValeV7(d.reparto),
      itemId: renglonDelEspejo(d),
      isAutomatic: d.isAutomatic === true,
    })),
    serviceChargeAmount: Number(flattenedOrder.serviceChargeAmount ?? 0),
    deliveryFee: cargosDeAppVigentes(flattenedOrder),
    serviceCharges: (flattenedOrder.serviceCharges || []).map((sc: any) => ({
      id: sc.id,
      serviceChargeId: sc.serviceChargeId ?? null,
      name: sc.name,
      amount: Number(sc.amount),
      isAutomatic: SE_LEE_COMO_AUTOMATICO,
    })),
    // Cada mutación del panel incrementa Order.version: exponerla deja al POS
    // refrescar su sesión y evita el 409 fantasma al Enviar (auditoría).
    version: flattenedOrder.version,
    cuentasUnidas,
    ...(retenida ? { retenidaHastaLlegada: true as const } : {}),
    createdAt: flattenedOrder.createdAt,
    items: flattenedOrder.items.map((item: any) => ({
      id: item.id,
      productId: item.productId,
      productName: item.productName || item.product?.name,
      quantity: item.quantity,
      unitPrice: Number(item.unitPrice),
      total: Number(item.total),
      // Venta por peso: kilos pesados (unitPrice = precio por kg) — the POS
      // check panel / reprint shows "0.435 kg × $420.00/kg". Null on normal lines.
      weightQuantity: item.weightQuantity != null ? Number(item.weightQuantity) : null,
      // hz:a5bfa5e4:D6 (aditivo): la categoría VIGENTE del producto, la misma con que este SERVIDOR rutea la comanda. La caja que arma
      // la comanda de una cuenta guardada la usa en vez de la de su catálogo (puede ir atrasado o vacío). null = importe libre.
      categoryId: item.product?.categoryId ?? null,
      notes: notaMientrasEspera(retenida?.aviso, item.notes),
      modifiers: item.modifiers || [],
      // TABLE_SERVICE check panel (modelo Square): el POS agrupa los enviados
      // por RONDA — (course, sentToKitchenAt) — con encabezado repetible
      // "tiempo · Enviado a la cocina a las HH:MM". sentToKitchenAt lo estampa
      // addItemsToOrder en modo ronda; filas viejas (pre-cambio) lo traen null
      // y el cliente cae a createdAt.
      course: item.course ?? null,
      serviceCourse: item.serviceCourse as { id: string; label: string; kind: 'IMMEDIATE' | 'STANDARD' } | null,
      orderPromotionId: item.orderPromotionId ?? null,
      externalId: item.externalId ?? null,
      seat: item.seat ?? null,
      createdAt: item.createdAt,
      sentToKitchenAt: item.sentToKitchenAt ?? null,
      isCortesia: item.isCortesia ?? false,
      cortesiaReason: item.cortesiaReason ?? null,
      parteCents: partes?.get(item.id) ?? null,
      sePuedeCancelar: aceptaProductos && esLlaveDeRonda(item.externalId) && !item.orderPromotionId,
      ...(item.removedAt ? { retirado: true as const } : {}),
    })),
    noSePuedeSeparar: porQueNo,
    separadaDe: salioDe,
    juntadaCon: quedoEn,
    payments: (
      await conNombreDelCobro<any>(
        prisma,
        venueId,
        (flattenedOrder.payments || []).filter((p: any) => !esAnticipoEnLinea(p)),
      )
    ).map((p: any) => ({
      id: p.id,
      amount: Number(p.amount),
      tipAmount: Number(p.tipAmount),
      method: p.method,
      status: p.status,
      createdAt: p.createdAt,
      processedBy: p.processedBy ? `${p.processedBy.firstName} ${p.processedBy.lastName}`.trim() : null,
      esSaldoDeTarjeta: isGiftCardTenderKind(p.tenderType?.systemKind),
      tenderLabel: nombreDelPago(p),
    })),
    promotions: (flattenedOrder.promotions || []).map((p: any) => {
      const snapshot = (p.snapshotJson ?? {}) as { name?: string; type?: string; pricingMode?: string }
      return {
        id: p.id,
        instanceId: p.instanceId,
        name: snapshot.name ?? 'Promoción',
        type: snapshot.type ?? null,
        pricingMode: snapshot.pricingMode ?? null,
        grossCents: p.grossCents,
        discountCents: p.discountCents,
        netCents: p.netCents,
        needsReview: p.needsReview,
        itemIds: (p.items ?? []).map((i: any) => i.id),
      }
    }),
    refundState: balance.refundState,
    refundedAmount: Number(balance.refundedAmount),
    esCuentaDeTarjetas: tieneRenglonDeTarjeta(flattenedOrder.items),
    cobrosConSaldo: cobrosConSaldoVivos(flattenedOrder, flattenedOrder.payments || []),
    saldoConTarjetasCents: saldoConTarjetasCents(flattenedOrder, flattenedOrder.payments || []),
    // hz:fa9494ad:D14: el anticipo y su reverso (importe negativo) se netean; deshecha la llegada, queda en 0.
    pagadoEnLineaCents: Math.max(
      0,
      completados.filter(esAnticipoEnLinea).reduce((suma: number, p: any) => suma + pesosToCents(Number(p.amount)), 0),
    ),
    pagadoEnLineaEtiqueta: completados.find(esAnticipoEnLinea)?.tenderLabel ?? null,
    esDeMesa: flattenedOrder.tableId != null,
    tableNumber: flattenedOrder.table?.number ?? null,
    esDeVales: traeVales(flattenedOrder),
    // D39 (Codex r1 #1): «Pagar después» elegido a propósito (`Order.payLater`). Sin mesa no basta: una importada o de plataforma tampoco
    // tiene. El POS ofrece «Recompensas» en Pedidos sólo con `true`. Aditivo: una app vieja lo ignora; null = no se sabe.
    payLater: flattenedOrder.payLater ?? null,
    aceptaProductos,
    ...(pagadaConPaquete ? { pagadaConPaquete: true as const } : {}),
    externalId: flattenedOrder.externalId ?? null,
  }
}

// MARK: - Order details (check panel: nombre/notas/comensales/cliente)

export interface OrderDetailsInput {
  /** Check display name (Square "Nombre") → Order.customerName. */
  name?: string | null
  /** Check notes (Square "Notas") → Order.specialRequests. */
  notes?: string | null
  /** Covers/comensales (Square "Conteo de clientes"). */
  covers?: number | null
  /** Attach a venue customer (Square's Cliente tab). Empty string detaches. */
  customerId?: string | null
  /** Cumplimiento (Square): DINE_IN | TAKEOUT | DELIVERY | PICKUP. */
  orderType?: string | null
}

export interface OpcionesDeDetalleDeCuenta {
  customerAttribution?: CustomerAttributionActor
  /**
   * 🔴 R4-2 (ronda 4 post-QA de sellos tardíos): ¿quien edita tiene `payments:create`? Lo resuelven el controller (resolvedor
   * efectivo), el reducer offline (`authorizeIntent`) y el MCP (`guard.tienePermiso`). Sin él, en una venta COBRADA no se cambia
   * el cliente (403). Sin decirlo, falla CERRADO.
   */
  puedeCambiarClienteEnVentaCobrada?: boolean
  /** hz:2eb4740a:D14: lo reproduce la cola sin red. La cuenta pudo cobrarse con lo que veía la caja: lo enviado no se mueve. */
  desdeLaCola?: true
}

/**
 * TABLE_SERVICE — partial update of the check's details. Only provided keys
 * change; covers also synchronizes automatic service charges atomically.
 */
export async function updateOrderDetailsInTransaction(
  // hz:1b1ff063:D1: quitar un descuento ajeno devuelve su uso (escribe `Discount`) ⇒ corre con reintento por traba (S5b).
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  input: OrderDetailsInput,
  opciones: OpcionesDeDetalleDeCuenta = {},
) {
  if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }))) throw new NotFoundError('Order not found')
  // hz:95925cb6:D13 (dirección 1): con llave la petición llega con el id que tenía la caja (su recibo la conserva); la ficha que
  // quedó se resuelve aquí, bajo el candado de la cuenta, antes de comparar la titular y copiar su nombre.
  if (input.customerId) input = { ...input, customerId: (await fichaVigenteEnTx(tx, venueId, input.customerId)).id }
  // Pedidos en línea fase 2: los comensales mueven los cargos automáticos; un pedido de tarjeta sin cobrar tiene un total fijo.
  if (input.covers != null) await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
  const charges: AutomaticServiceChargeCapture = { createdIds: [], deletedIds: [], recalculatedIds: [] }
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { id: true, status: true, customerName: true, customerId: true, workOrderId: true },
  })
  if (!order) throw new NotFoundError('Order not found')
  // El freno de arriba sólo mira los comensales; el nombre, la nota y el tipo tampoco se cambian por fuera.
  exigirQueNoSeaDeEncargo(order.workOrderId)
  if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(order.status)) {
    throw new BadRequestError('La cuenta ya está cerrada')
  }
  // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): una venta YA COBRADA puede no estar COMPLETED (la liquidó el panel
  // antes del 26-dic-2026, cuando no cambiaba el estado, o el PUT del panel se lo cambió). `Order.customerId` es el respaldo
  // heredado de la lealtad: cambiar el cliente de una venta cobrada sin `payments:create` ⇒ 403 y no se guarda nada (la misma
  // regla que el PUT del panel). Decidido bajo el candado de la venta, tomado arriba. `null` = «sin cambio» (ver abajo).
  if (input.customerId !== undefined && input.customerId !== null) {
    await asegurarCambioDeClienteBajoCandado(tx, {
      venueId,
      orderId,
      clienteNuevo: input.customerId || null,
      puedeCobrar: opciones.puedeCambiarClienteEnVentaCobrada === true,
      actor: opciones.customerAttribution,
    })
  }

  // Partial-update semantics tolerant to clients that serialize defaults
  // (Android's kotlinx encodeDefaults=true sends null for untouched fields):
  // null/undefined = no change; EMPTY STRING clears name/notes/customer.
  const data: Record<string, unknown> = {}
  if (input.name !== undefined && input.name !== null) data.customerName = input.name.trim() || null
  if (input.notes !== undefined && input.notes !== null) data.specialRequests = input.notes.trim() || null
  if (input.covers !== undefined && input.covers !== null) {
    if (input.covers < 1 || input.covers > 200) throw new BadRequestError('covers inválido')
    data.covers = input.covers
  }
  if (input.orderType !== undefined && input.orderType !== null && input.orderType !== '') {
    const valid = ['DINE_IN', 'TAKEOUT', 'DELIVERY', 'PICKUP']
    if (!valid.includes(input.orderType)) throw new BadRequestError('orderType inválido')
    data.type = input.orderType
  }
  if (input.customerId !== undefined && input.customerId !== null) {
    if (input.customerId) {
      const customer = await tx.customer.findFirst({
        where: { id: input.customerId, venueId },
        select: { id: true, firstName: true, lastName: true },
      })
      if (!customer) throw new BadRequestError('Cliente no encontrado en esta sucursal')
      data.customerId = customer.id
      // Follow the customer's name on the check label ONLY when the check has
      // no explicit name yet (never clobber a name the waiter typed). Checked
      // against the STORED name because clients that serialize defaults send
      // name:null on every call.
      if (!order.customerName && data.customerName === undefined) {
        data.customerName = `${customer.firstName || ''} ${customer.lastName || ''}`.trim() || null
      }
    } else {
      // Empty string detaches the customer.
      data.customerId = null
    }
  }
  if (Object.keys(data).length === 0) throw new BadRequestError('Nada que actualizar')

  const updated = await tx.order.update({
    where: { id: order.id },
    data,
    select: { customerName: true, specialRequests: true, covers: true, customerId: true, type: true },
  })

  // Cambiar el conteo de comensales puede disparar (o retirar) el cargo
  // automático por grupo — el cargo debe seguir al conteo, no quedarse pegado.
  if (input.covers != null) {
    await decirCuantosSonEnTx(tx, venueId, orderId, input.covers)
    const { syncAutomaticServiceChargesInTransaction } = await import('./service-charge.mobile.service')
    await syncAutomaticServiceChargesInTransaction(tx, venueId, orderId, charges)
  }
  // hz:1b1ff063:D1: la clienta nueva no se queda con lo que sólo era de la anterior.
  const cambioDeCliente = data.customerId !== undefined && data.customerId !== order.customerId
  const descuentosQuitados = cambioDeCliente
    ? await quitarDescuentosDeOtraClientaEnTx(tx, venueId, orderId, order.customerId, updated.customerId)
    : []
  const quien = opciones.customerAttribution?.staffId ?? null
  const movidos =
    cambioDeCliente && !opciones.desdeLaCola
      ? await moverLoEnviadoAlClienteEnTx(tx, { venueId, orderId, cliente: updated.customerId, quien })
      : null

  return {
    descuentosQuitados,
    movidos,
    data: {
      name: updated.customerName,
      notes: updated.specialRequests,
      covers: comensalesParaLaApp(updated.covers),
      customerId: updated.customerId,
      orderType: updated.type,
    },
    affectedServiceChargeIds: [...new Set([...charges.createdIds, ...charges.deletedIds, ...charges.recalculatedIds])],
  }
}

export async function updateOrderDetails(
  venueId: string,
  orderId: string,
  input: OrderDetailsInput,
  opciones: OpcionesDeDetalleDeCuenta = {},
) {
  const result = await withDeadlockRetry(tx => updateOrderDetailsInTransaction(tx, venueId, orderId, input, opciones), {
    etiqueta: 'updateOrderDetails',
    ...ORDER_LOCK_WAIT_BUDGET,
  })
  // D2: los comensales pueden poner o quitar el cargo automático por personas (cambia el total). Sólo si cambió un cargo: el
  // mismo cambio reenviado por la cola no avisa otra vez (Codex r4 #1). hz:1b1ff063:D1: o si se fue un descuento de la anterior.
  // hz:2eb4740a:D14: o si lo ya enviado cambió de descuento.
  const { descuentosQuitados, movidos } = result
  if (result.affectedServiceChargeIds.length > 0 || descuentosQuitados.length > 0 || movidos?.puestos.length || movidos?.quitados.length)
    avisarQueCambioLaCuenta(venueId, orderId)
  registrarDescuentosQuitadosPorCambioDeClienta(venueId, orderId, descuentosQuitados, opciones.customerAttribution?.staffId ?? undefined)
  // hz:d8f737a3:D3: qué se quitó por ser sólo de la anterior, para que la caja se lo diga al mesero. Campo nuevo y opcional, sólo cuando
  // se quitó algo, y sólo en la ruta sin llave y el MCP: el recibo de la ruta con llave no cambia (un SERVIDOR anterior lo sigue leyendo
  // si se regresa la versión, Codex r8 #3) y la cola sin red no lo lleva (aviso sólo en línea).
  const removedDiscounts = [...new Set([...descuentosQuitados.map(d => d.name), ...losQueSeFueron(movidos)])].map(name => ({ name }))
  return {
    ...result.data,
    ...(removedDiscounts.length > 0 ? { removedDiscounts } : {}),
    // hz:2eb4740a:D14: había algo que mover y se quedó como estaba, para que la caja lo diga.
    ...(movidos?.seQuedoIgual ? { sentItemsKept: POR_QUE_SE_QUEDO[movidos.seQuedoIgual] } : {}),
  }
}

const POR_QUE_SE_QUEDO = { CON_PAGO: 'PAYMENT', COBRO_EN_LA_TERMINAL: 'TERMINAL_CHARGE' } as const

/** Los que se fueron de un producto sin que otro tomara su lugar. */
const losQueSeFueron = (m: Movidos | null) => m?.quitados.filter(q => !m.puestos.some(p => p.itemId === q.itemId)).map(q => q.name) ?? []

// MARK: - Table order discounts (check panel "Descuentos")

const SOLO_DESCUENTOS_DE_ORDEN = 'Solo descuentos de orden aplican a la cuenta completa'

export type OpcionesDelDescuentoDeMesa = {
  enLaCola?: boolean
  autorizadoPor?: string
  horaDelToque?: Date
  sinAplicarDescuentos?: 'aprobacion' | 'cortesia'
  baseDeLaCola?: string[]
}

/**
 * hz:6d7988af:D3 y D5: ese descuento del catálogo ya REBAJA la cuenta: una fila con importe que no es sólo la marca de reporte de un
 * cobro de vales V7. UNA sola lectura, una sola foto (Codex r8 #2, r9 #1 y #2): con dos conteos seguidos quedaba un hueco entre ellos,
 * y una fila puede ganar o perder su `discountId` sin el candado de la cuenta. Sin tope de filas a propósito (Codex r6 #1). Se llama
 * bajo el candado de la cuenta, dentro de la transacción del descuento.
 */
async function descuentoYaRebaja(tx: Prisma.TransactionClient, orderId: string, discountId: string): Promise<boolean> {
  const [fila] = await tx.$queryRaw<{ rebaja: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "OrderDiscount"
      WHERE "orderId" = ${orderId} AND "discountId" = ${discountId} AND amount > 0
        AND (reparto IS NULL OR NOT (reparto @> '{"deValeV7": true}'::jsonb))
    ) AS rebaja`
  return fila?.rebaja === true
}

/**
 * hz:6d7988af:D5 (Codex r8 #3, r9 #3): en una cuenta con abono, `develop` rechazaba sin leer los descuentos; esta lectura no puede
 * detener la cola. Tope de 200 ms (la tabla ocupada, p. ej. por una migración): si vence, contesta «no» y sale el rechazo de siempre.
 * Sólo se usa donde lo que sigue es un rechazo, así que el tope y la transacción ya abortada no tocan nada más. Un vencimiento de la
 * TRANSACCIÓN (P2028) no se atrapa: sigue siendo «reintentar».
 */
async function yaRebajaSinDetenerLaCola(tx: Prisma.TransactionClient, orderId: string, discountId: string): Promise<boolean> {
  try {
    await tx.$executeRaw`SET LOCAL statement_timeout = '200ms'`
    return await descuentoYaRebaja(tx, orderId, discountId)
  } catch (error) {
    if (esSentenciaVencida(error)) return false
    throw error
  }
}

/**
 * TABLE_SERVICE — applies a catalog ORDER-scope discount to the open check
 * and recomputes totals (same recalc the comp path uses, so % discounts
 * re-derive consistently).
 */
export async function applyOrderDiscountInTransaction(
  // D19: escribe el contador de `Discount` ⇒ corre con reintento por traba (S5b): `withDeadlockRetry` o `executeHttpOperation`.
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  /**
   * El id de un descuento del catálogo, o (encargo 7133e3, hz:0555ee15:D2) un descuento MANUAL de la caja: % o fijo, con su llave
   * de envío. El manual pasa por el MISMO candado, las mismas guardas y el mismo tope contra lo que queda que el del catálogo.
   */
  discountId: string | DescuentoManualDeMesa,
  /** La sesión que lo aplica (su membresía queda en `appliedById`). */
  staffId?: string,
  /** Quien aplica tiene `orders:comp` (D1). Falla cerrado: sin él, un descuento COMP es 403. */
  puedeRegalar = false,
  /** D4: la acreditación de la ruta o de la cola (PIN o `tpv-orders:discount`). Falla cerrado: sin ella, un % o fijo que pide aprobación es 403. */
  aprobacion?: { porPin?: string },
  /** Encargo f998c8: el motivo y comentario que eligió la caja (ya recortados con `motivoDelDescuento`). Sin él, «Sin motivo». */
  motivo: MotivoDeDescuento = {},
  /**
   * D19 (encargo 01765a): `enLaCola` = lo reproduce la cola sin red (APPLY_DISCOUNT): la mesa ya lo dio, el tope no lo rechaza.
   * D6 (hz:1d10e3f9:D6): `autorizadoPor` = el gerente cuyo PIN dio `discounts:apply` a quien no lo tiene (queda como autorizador).
   * D17 (hz:a3cf9914:D17): `horaDelToque` = cuándo lo dio la mesa sin red (sólo con `enLaCola`): el vencimiento se mide ahí, como Mostrador.
   * D21 (Codex r3 #3): `sinAplicarDescuentos` = la guardia de la ruta no pidió `discounts:apply` porque ESE descuento pedía aprobación o
   * regalaba (`mesaSinAplicarDescuentos`); aquí se vuelve a juzgar con lo leído bajo el candado.
   * D15 (hz:a3cf9914:D15): `baseDeLaCola` = los renglones que la caja veía al darla sin red; una cortesía cubre sólo esos. D23: con ella
   * el reenvío del MISMO toque ya lo contestó su recibo (`aplicarDescuentoConRecibo`): si llega aquí es OTRO toque, y «ya está» lo decide
   * sólo `exigirAlgoPendienteEnTx`, una vez.
   */
  opciones: OpcionesDelDescuentoDeMesa = {},
) {
  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  // 🔴 hz:a3cf9914:D23: con la lista de lo que veía la caja, una cuenta cancelada, pagada o con abono no contesta aquí: se guarda el motivo
  // (`noSePuede`) y decide `exigirAlgoPendienteEnTx`, abajo, con el descuento ya leído. Sin la lista, lo de siempre.
  const vistosEnLaCola = typeof discountId === 'string' ? opciones.baseDeLaCola : undefined
  let noSePuede: Error | undefined

  // D13-B (Codex de publicación r8 #1, r10 #1, r11 #2): en la COLA, si la cuenta ya está cancelada, la constancia de la cortesía sin
  // tope que ya regaló esta cuenta contesta «ya está» (el POST entró y se perdió la respuesta), no un rechazo. Se pregunta DESPUÉS de
  // esperar el candado: lo que el POST en línea confirmó mientras tanto ya se ve.
  const yaDadaEnLaCola = async () =>
    opciones.enLaCola && typeof discountId === 'string' && (await cortesiaYaDadaEnTx(tx, venueId, orderId, discountId))
  // 🔴 Candado de la orden (Plan3b) ANTES de leer: estado, subtotal, descuentos ya aplicados y la regla del catálogo
  // se leen bajo él, y la fila del descuento y los totales se escriben en la MISMA transacción.
  let existe: boolean
  try {
    existe = await bloquearCuentaParaEditar(tx, { venueId, orderId })
  } catch (error) {
    if ((error as { code?: string })?.code !== 'ORDER_CANCELLED_NO_EDIT') throw error
    if (!vistosEnLaCola && (await yaDadaEnLaCola()))
      throw new BadRequestError('Ese descuento ya está aplicado a la cuenta', DESCUENTO_YA_APLICADO)
    if (!vistosEnLaCola) throw error
    existe = true // la cuenta existe y ya está apartada
    noSePuede = error as Error
  }
  if (!existe) throw new NotFoundError('Order not found')
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  const enLinea = await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      paymentStatus: true,
      discountAmount: true,
      paidAmount: true,
      subtotal: true,
      originSystem: true,
      customerId: true,
      // hz:433063d4:D18: ¿trae un renglón de paquete? En esta misma consulta; sin él, ninguna lectura más.
      _count: CON_PAQUETE,
    },
  })
  if (!order) throw new NotFoundError('Order not found')
  // hz:433063d4:D18: lo que no es paquete, en centavos, leído bajo el candado cuando se pide; `null` = la cuenta no trae paquete.
  const sinPaqueteEnTx = async () => (order._count?.items ? baseSinPaqueteDeLaCuentaEnTx(tx, orderId) : null)
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'descuentos')
  // D1 (Codex r3 #6): el reenvío de un manual que YA quedó (la misma llave: respuesta perdida, reintento, cola) se contesta hecho ANTES
  // del candado del abono, como la primera respuesta: un abono que entró entre los dos envíos no lo vuelve «rechazado».
  let manualPreparado: { manual: DescuentoManualDeMesa; value: number; name: string; firma: string } | undefined
  if (typeof discountId !== 'string') {
    const manual = discountId
    if (manual.type !== 'PERCENTAGE' && manual.type !== 'FIXED_AMOUNT') throw new BadRequestError('Tipo de descuento manual inválido')
    // Codex r2 #1: el valor se normaliza a 2 decimales ANTES de calcular y de decidir si regala; es el mismo que se guarda y el que
    // re-deriva el recálculo (sin eso, $1.005 o 99.99996 % se comparaban de un modo y se guardaban de otro).
    const value = new Prisma.Decimal(manual.value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()
    if (!Number.isFinite(value) || value <= 0) throw new BadRequestError('El descuento debe ser mayor a cero')
    if (manual.type === 'PERCENTAGE' && value > 100) throw new BadRequestError('El porcentaje no puede ser mayor a 100')
    const name = manual.name.trim() || 'Descuento manual'
    const firma = firmaDelManual({ ...manual, value, name }, motivo)

    // La llave del envío contesta la fila ya hecha (respuesta perdida, reintento, cola): nunca dos filas por un toque.
    const yaHecho = await envioYaHechoEnTx(tx, venueId, orderId, manual.llave, firma)
    if (yaHecho) {
      const actual = await tx.order.findFirst({
        where: { id: orderId, venueId },
        select: { subtotal: true, discountAmount: true, serviceChargeAmount: true, total: true, version: true },
      })
      return {
        row: {
          id: yaHecho.orderDiscountId,
          name: yaHecho.name,
          amount: new Prisma.Decimal(yaHecho.amount),
          authorizedById: null,
          reason: null,
        },
        // Números, como la primera respuesta (`res.json` mandaría un Decimal como texto).
        totals: {
          subtotal: Number(actual!.subtotal),
          discountAmount: Number(actual!.discountAmount),
          serviceChargeAmount: Number(actual!.serviceChargeAmount),
          total: Number(actual!.total),
          version: actual!.version,
        },
        repetida: true as const,
      }
    }
    manualPreparado = { manual, value, name, firma }
  }

  // D1 (Codex r3 #1, r4 #1): el abono se mide por los cobros registrados (`tieneAbonoEnTx`); con todo el abono devuelto vuelve a aceptar.
  const conAbono = await abonoDeLaCuentaEnTx(tx, venueId, order)
  if (order.paymentStatus === 'PAID' || conAbono) {
    // hz:6d7988af:D5 (founder, 7-dic, «B»): en la COLA, el reenvío de un descuento del catálogo que ya rebaja esta cuenta (la TPV lo
    // aplicó en línea, se perdió la respuesta y luego entró un abono) es «ya está», no «ya pagada»: la cola lo contesta hecho (D3). Se
    // decide aquí, bajo el mismo candado y en esta transacción, sin consulta aparte. En línea y para lo que no está, como siempre.
    // D13-B (Codex de publicación r8 #1): también la cortesía sin tope que ya regaló esta cuenta (su constancia), ANTES de la lectura
    // con tope de 200 ms (que deja ese tope en el resto de la transacción).
    if (
      opciones.enLaCola &&
      !vistosEnLaCola &&
      typeof discountId === 'string' &&
      ((await cortesiaYaDadaEnTx(tx, venueId, orderId, discountId)) || (await yaRebajaSinDetenerLaCola(tx, orderId, discountId)))
    )
      throw new BadRequestError('Ese descuento ya está aplicado a la cuenta', DESCUENTO_YA_APLICADO)
    // D1 «como Square»: con un abono el texto dice qué hacer (antes de cobrar, o devolver el pago); pagada completa, como siempre.
    noSePuede ??=
      order.paymentStatus === 'PAID' || !conAbono
        ? new BadRequestError('No se puede descontar una orden ya pagada')
        : new BadRequestError(textoDeCuentaConAbono(conAbono, CUENTA_CON_ABONO_SIN_DESCUENTOS), CUENTA_CON_ABONO)
    if (!vistosEnLaCola) throw noSePuede
  }

  // Encargo 7133e3 (hz:0555ee15:D2): el descuento MANUAL de la caja, % o fijo, como el de MOSTRADOR. Va AQUÍ, con el candado y las
  // guardas de arriba (importada, de tarjetas, pagada o con abono), y escribe su fila igual que el del catálogo (histórico, reparto,
  // recálculo). No es una cortesía (`COMP` no entra: tiene su botón y su permiso) ni suma usos del catálogo (no tiene `discountId`).
  // `manualPreparado` existe justo cuando `discountId` es el manual (si no, regresó arriba); la condición por tipo deja a TypeScript saber
  // que, después de este bloque, sólo queda el descuento del catálogo.
  if (typeof discountId !== 'string') {
    const { manual, value, name, firma } = manualPreparado!
    // D1 (Codex r3 #3, r4 #3): con un cobro de tarjeta en curso en la terminal, ningún descuento nuevo (como el canje de puntos, D39).
    // Va DESPUÉS de reconocer el envío ya hecho (su llave, arriba): un reenvío de lo que ya quedó sale hecho aunque la terminal cobre.
    await rechazarSiHayCobroEnLaTerminal(tx, { venueId, orderId })

    // 🔴 MONEY: en centavos enteros y sólo lo que TODAVÍA no está descontado (el mismo recorte que el del catálogo).
    // hz:433063d4:D18: con un paquete en la cuenta, la base es lo que no es paquete (`null` sin paquete).
    const sinPaquete = await sinPaqueteEnTx()
    const subtotalCents = sinPaquete ?? aCentavos(order.subtotal)
    const hoyCents = Math.max(0, aCentavos(order.subtotal) - aCentavos(order.discountAmount))
    const quedaCents = sinPaquete === null ? hoyCents : Math.min(hoyCents, sinPaquete)
    if (quedaCents <= 0) throw new BadRequestError('La cuenta ya no tiene nada por descontar')
    const brutoCents = manual.type === 'PERCENTAGE' ? porcentajeEnCentavos(subtotalCents, value) : Math.min(aCentavos(value), subtotalCents)
    const amountCents = Math.min(brutoCents, quedaCents)
    const aplicoManual = staffId
      ? ((await tx.staffVenue.findFirst({ where: { venueId, staffId, active: true }, select: { id: true } }))?.id ?? null)
      : null

    await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
    const fila = await tx.orderDiscount.create({
      data: {
        orderId,
        type: manual.type,
        name,
        value,
        amount: amountCents / 100,
        isManual: true,
        reparto: comoJson(nuevoRepartoDeCuenta({ conPromociones: true, tope: null })),
        appliedById: aplicoManual,
        ...motivo,
      },
      select: { id: true, name: true, amount: true, authorizedById: true, reason: true },
    })
    const totalesManual = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx)
    // hz:e0b12f00:D1 (founder, 6-nov), igual que el manual de la TPV: un % o fijo que deja en $0 lo que queda de los productos es una
    // cortesía (la propina y el cargo por servicio no cuentan). Sin el permiso de cortesía, 403: la ruta pide el PIN y repite; la cola lo
    // deja en cuarentena (sin red no hay PIN). `aprobacion.porPin` = el gerente de ESE regalo.
    // 🔴 D1 (hz:6d7988af, dirección A, Codex r2 #4): se decide con el recálculo REAL, aquí dentro: ¿quedó en $0 la mercancía? Un % se
    // re-deriva sin la pieza que regaló un premio y otro % (el cupón de la TPV) puede subir: cuenta el resultado, no una predicción. Si
    // regala sin el permiso, el 403 deshace la transacción entera (la fila y el recálculo).
    // hz:433063d4:D18: con paquete, regala si deja en $0 lo que no es paquete (el paquete se sigue cobrando a su precio).
    const regala =
      (sinPaquete === null ? aCentavos(totalesManual.subtotal) - aCentavos(totalesManual.discountAmount) : (await sinPaqueteEnTx())!) <= 0
    // hz:a5bfc2b4:D1: y una cortesía se frena si el pedido trae algo del paquete.
    if (regala && enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
    if (regala && !puedeRegalar) throw new RegaloSinPermisoError()
    const autorizo = regala ? (aprobacion?.porPin ?? aplicoManual) : null
    if (autorizo) await tx.orderDiscount.update({ where: { id: fila.id }, data: { authorizedById: autorizo } })
    // El importe que quedó tras el recálculo (un % se re-deriva): es el que contesta la misma llave después.
    const final = await tx.orderDiscount.findFirst({ where: { id: fila.id, orderId }, select: { amount: true } })
    const amountFinal = final?.amount ?? fila.amount
    await anotarEnvioEnTx(tx, venueId, orderId, manual.llave, firma, {
      orderDiscountId: fila.id,
      name: fila.name,
      amount: Number(amountFinal),
    })
    return { row: { ...fila, amount: amountFinal, authorizedById: autorizo }, totals: totalesManual, repetida: false as const }
  }

  // 🔴 D6 · B v2 (Codex D13 r5 #2): los gerentes que pueden firmar (el PIN de D4 y el de #847) se toman ACTIVOS antes que la fila del
  // descuento: el mismo orden que D6 y que la baja definitiva del gerente (membresía y luego el descuento que creó), sin cruce de candados.
  const firmantesVivos = await membresiasVivasEnTx(
    tx,
    venueId,
    [aprobacion?.porPin, opciones.autorizadoPor].filter((id): id is string => !!id),
  )

  // D13 (Codex código-b r3 #1): la fila del catálogo se toma ANTES de leerla: tipo, valor y tope (que eligen entre regalar la cuenta o
  // descontar hasta un monto) salen de la misma versión aunque el DUEÑO la guarde en ese instante.
  await tomarDescuentoEnTx(tx, venueId, discountId)
  const discount = await tx.discount.findFirst({
    where: { id: discountId, venueId },
    include: { _count: { select: { couponCodes: { where: { active: true } } } } },
  })
  if (!discount) throw new NotFoundError('Descuento no encontrado')
  // D16 (hz:a3cf9914:D16): la «Compra mínima» del catálogo vale en Mesas para todo tipo (cortesía incluida). Parada de Codex r4, rumbo A:
  // se compara con la cuenta que el SERVIDOR acaba de guardar, no con una calculada aparte. La base es lo que queda de los productos
  // sin ESTE descuento (su importe ya re-derivado): el combo a su precio, menos los descuentos ya puestos (de cuenta, dirigidos, el
  // premio, el vale V7 y el resto histórico de la cabecera), nunca abajo de $0. Si no llega, la excepción deshace en esta misma
  // transacción la fila, el uso y el recálculo. Así no la mueve una cabecera vieja (r3 #1), una cortesía que sólo está en la cabecera
  // junto a un % viejo (r4 #1) ni un producto que cambia de categoría entre dos lecturas (r4 #2). Va después de «ya está aplicado» y
  // del tope; los candados de la ruta piden el PIN antes. Lo que reproduce la cola sin red (o una respuesta perdida) ya lo dio la mesa:
  // no se rechaza, como el tope de usos. El aviso dice en cuánto va la cuenta (QA en la D3: con otro descuento puesto, el «Subtotal» de
  // la pantalla ya llega al mínimo y el mesero no sabría por qué).
  // `yaPuestos` (centavos) = los descuentos guardados sin ESTE. hz:433063d4:D18: `sinPaquete` (centavos) = lo que no es paquete sin
  // ESTE descuento: con un paquete en la cuenta, el mínimo no lo cuenta (`null` sin paquete).
  const rechazarSiNoLlegaAlMinimo = (subtotal: unknown, yaPuestos: number, sinPaquete: number | null = null) => {
    if (discount.minPurchaseAmount == null) return
    const yaDescontado = Math.max(0, yaPuestos)
    const baseDelMinimo = Math.min(Math.max(0, aCentavos(subtotal) - yaDescontado), sinPaquete ?? Infinity)
    if (baseDelMinimo >= aCentavos(discount.minPurchaseAmount)) return
    const vaEn = `${yaDescontado > 0 ? 'con los descuentos ya puestos, ' : ''}la cuenta va en $${(baseDelMinimo / 100).toFixed(2)}`
    throw new BadRequestError(
      `El descuento "${discount.name}" requiere una compra mínima de $${Number(discount.minPurchaseAmount).toFixed(2)}; ${vaEn}`,
      'DESCUENTO_COMPRA_MINIMA',
    )
  }
  // «Ya está»: lo que ya rebaja esta cuenta no se vuelve a escribir (D3). Sin límite de tiempo (corre en el camino que sí escribe).
  const rechazarSiYaAplicado = async (id: string) => {
    // D13-B (Codex de publicación r8 #1): la cortesía sin tope no deja fila; en la COLA su constancia es el «ya está» (el POST entró y se
    // perdió la respuesta): ACKED, sin regalar la ronda que llegó después ni gastar otro uso. En línea, aplicarla otra vez regala lo
    // nuevo (#857). Límite aceptado (extremadamente raro): ver `cortesiaYaDadaEnTx`.
    if (opciones.enLaCola && (await cortesiaYaDadaEnTx(tx, venueId, orderId, id)))
      throw new BadRequestError('Ese descuento ya está aplicado a la cuenta', DESCUENTO_YA_APLICADO)
    const dup = await tx.orderDiscount.findFirst({ where: { orderId, discountId: id } })
    // Tarjeta na24531d (Codex r6 #1, r7 #2): la fila marcada de un cobro de vales V7 es sólo reporte y no cuenta como «ya aplicado» (p. ej.
    // el dueño cambió el alcance del descuento después de cobrar el vale). Si la primera que aparece es marcada, se cuenta exacto, bajo el
    // candado de la cuenta: hay otra que sí cuenta si las del descuento son más que las marcadas.
    const yaAplicado =
      dup != null &&
      (!esFilaDeValeV7(dup.reparto) ||
        (await tx.orderDiscount.count({ where: { orderId, discountId: id } })) >
          (await tx.orderDiscount.count({ where: { orderId, discountId: id, reparto: { path: ['deValeV7'], equals: true } } })))
    if (yaAplicado) {
      // hz:6d7988af:D3: con su código, la cola contesta ACKED el reenvío de lo que ya entró (en línea sigue el 400). Codex r1 #2: sólo si la
      // fila de verdad rebaja; una de $0 (el recálculo la dejó sin nada que descontar) no cumple lo que pedía el toque: sigue el rechazo de
      // siempre, sin código. Contado igual que arriba (la fila marcada de vales V7 no cuenta).
      const rebaja = await descuentoYaRebaja(tx, orderId, id)
      // D13-B (Codex r8 #1, deshace r7 #1): una fila positiva del mismo descuento basta, también con la cuenta debiendo. La TPV guarda
      // una cortesía por producto (o sin un combo) como fila parcial y su reenvío es «ya está». Límite aceptado: una fila de OTRO toque
      // (servidor anterior a D13-B, otra caja) también lo da por hecho; extremadamente raro (estimado). Se cierra con un recibo por toque.
      throw new BadRequestError('Ese descuento ya está aplicado a la cuenta', rebaja ? DESCUENTO_YA_APLICADO : undefined)
    }
  }
  // D1 (Codex r5 #3, r6 #5): en la COLA, «ya está» se pregunta ANTES de validar el catálogo: un descuento que el dueño desactivó después
  // sigue rebajando la cuenta y su reenvío sale hecho, no «inactivo». En línea, el orden de siempre (más abajo).
  // D16 (Codex r2 #3): en línea, un descuento DE CUENTA ya puesto dice «ya está aplicado» antes que la vigencia y el tope: si esta mesa
  // gastó el último uso, tocarlo otra vez decía «agotado». Uno de producto o categoría sigue con el alcance primero (D3, abajo).
  // 🔴 hz:a3cf9914:D23: con la lista de lo que veía la caja, decide UNA sola pieza y aquí: ni la constancia ni «ya está aplicado». Quién puede
  // regalar se dice siempre, se deba algo o no.
  if (vistosEnLaCola) {
    if (discount.type === 'COMP' && !puedeRegalar) throw new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
    await exigirAlgoPendienteEnTx(tx, { venueId, orderId, discount, vistos: vistosEnLaCola, noSePuede })
  } else if (opciones.enLaCola || discount.scope === 'ORDER') await rechazarSiYaAplicado(discountId)
  // hz:3f9045b4:D2: el que tiene cupón activo sólo se da con su código (la regla de la TPV, D4: `conCuponActivo`), salvo el asignado que
  // la clienta de la cuenta puede usar hoy. hz:9520ac8a:D4: el premio de referidos (el permanente no tiene cupón) es de UNA clienta, con
  // la misma excepción (la lista del POS ya no lo trae). La cola sin red lo aplica igual: la mesa ya lo dio y un rechazo la mandaría a
  // cuarentena. Va después de «ya está aplicado» (Codex D4 r1 #3): el reenvío de uno ya puesto en una cuenta que luego cambió de
  // clienta dice eso, no que elija a otra.
  const premioDeReferidos = discount.source === 'REFERRAL_TIER'
  if (!opciones.enLaCola && (premioDeReferidos || (discount._count?.couponCodes ?? 0) > 0)) {
    const suyos = order.customerId ? await getCustomerDiscounts(venueId, order.customerId, Number(order.subtotal), tx) : []
    if (!suyos.some(d => d.id === discountId)) {
      throw premioDeReferidos
        ? new BadRequestError(PREMIO_DE_OTRO_CLIENTE, 'PREMIO_DE_OTRO_CLIENTE')
        : new BadRequestError(DESCUENTO_SOLO_CON_CODIGO, 'DESCUENTO_SOLO_CON_CODIGO')
    }
  }
  // D17 (hz:a3cf9914:D17): lo que la mesa dio sin red se mide a la hora del toque; vencer mientras subía ya no lo rechaza.
  // D17 + Codex r2 #2: de la cola entra si estaba vigente al TOCARLO o si lo está ahora (lo que hoy entra sigue entrando). Si no estaba
  // vigente al tocarlo (empezó después o ya había vencido), se mide todo a la hora de proceso, como siempre.
  const toque = opciones.enLaCola ? opciones.horaDelToque : undefined
  const vigenteAlTocar =
    !!toque && (!discount.validFrom || discount.validFrom <= toque) && (!discount.validUntil || discount.validUntil >= toque)
  validateDiscountActive(discount, { horaDeLaVenta: vigenteAlTocar ? toque : undefined, enLaCola: opciones.enLaCola })
  // hz:a5bfc2b4:D1: la del catálogo que regala es una cortesía: la guarda de arriba, ahora sin `soloRebaja`.
  if (discount.type === 'COMP' && enLinea) await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  // D1 (hz:f34960c5:D1): el tipo se lee bajo el candado; regalar la cuenta pide el permiso de cortesía, como `/comp` y D14.
  if (discount.type === 'COMP' && !puedeRegalar) throw new ForbiddenError('No tienes permiso para dar cortesías', 'PERMISSION_DENIED')
  // D4 (hz:f34960c5:D4): también bajo el candado; el de la ruta ya pidió el PIN si hacía falta.
  const pideAprobacion = pideAprobacionDeGerente(discount)
  if (pideAprobacion && !aprobacion) throw sinAprobacionDelDescuento()
  // 🔴 D21 (Codex r3 #3): si el DUEÑO le quitó «Requiere aprobación» (o dejó de ser cortesía) después de que la ruta se saltó
  // `discounts:apply` por eso, la fila no entra sin ese permiso ni su firma. Codex r4 #1: si lo que dejó pasar a la guardia fue el PIN de
  // un GERENTE (D4 o la cortesía), ese gerente ya autorizó ESE descuento en ESTA cuenta: entra con su firma, como si el DUEÑO
  // hubiera cambiado el descuento con la aprobación puesta. La caja no puede abrir el teclado dos veces en la misma petición. Con el permiso PROPIO de la sesión, 403 canónico
  // (el controlador abre el teclado del gerente, el primero de esa petición).
  const yaNoLoSalta =
    (opciones.sinAplicarDescuentos === 'aprobacion' && !pideAprobacion) ||
    (opciones.sinAplicarDescuentos === 'cortesia' && discount.type !== 'COMP')
  const pinDelSalto = !yaNoLoSalta
    ? undefined
    : opciones.sinAplicarDescuentos === 'aprobacion'
      ? aprobacion?.porPin
      : opciones.autorizadoPor
  if (yaNoLoSalta && !pinDelSalto) throw new DescuentoDeCuentaSinPermisoError()
  // hz:6d7988af:D3 (Codex r1 #1, r2 #1): en la COLA, «ya está» se pregunta ANTES del alcance: la TPV aplica en línea descuentos por
  // producto o categoría y, si se pierde la respuesta, su reenvío llega aquí; lo que ya entró se contesta como hecho. En línea, el orden
  // de siempre: primero el alcance.
  const fueraDeAlcance = discount.scope !== 'ORDER'
  if (fueraDeAlcance && !opciones.enLaCola) throw new BadRequestError(SOLO_DESCUENTOS_DE_ORDEN)
  if (fueraDeAlcance) throw new BadRequestError(SOLO_DESCUENTOS_DE_ORDEN)
  // D1 (Codex r3 #3, r4 #3): el cerco de la terminal, DESPUÉS de reconocer lo que ya está (el «ya aplicado» de arriba sale hecho en la
  // cola aunque la terminal cobre esa cuenta).
  await rechazarSiHayCobroEnLaTerminal(tx, { venueId, orderId })

  // D4: quién lo aplicó (la membresía de la sesión) y, si pedía aprobación, quién la dio (el gerente del PIN o la propia sesión).
  const aplico = staffId
    ? ((await tx.staffVenue.findFirst({ where: { venueId, staffId, active: true }, select: { id: true } }))?.id ?? null)
    : null
  // El PIN del gerente (D4) firma si el descuento pide aprobación bajo el candado (founder, 6-dic, D13-B: se deshace el «el PIN siempre
  // firma» de Codex r5 #1, que abría r6 #1). D21 (Codex r4 #1 y r5 #1): también el PIN que dejó pasar ESE descuento (`pinDelSalto`,
  // atado a su id) si el DUEÑO le quitó la aprobación en medio, antes que `autorizadoPor` (la cortesía de la misma petición no firma lo
  // que dejó pasar D4).
  let aprobo = (pideAprobacion && aprobacion ? (aprobacion.porPin ?? aplico) : null) ?? pinDelSalto ?? opciones.autorizadoPor ?? null
  // 🔴 D6 · B v2 (Codex B r2 #3, plan r1 #4): un gerente quitado ya no autoriza. Quien firma la fila (el del PIN por encabezado, el de
  // #847, el de la cortesía o el de D4) se leyó ACTIVO arriba y queda tomado hasta confirmar; la sesión ya se leyó activa. De la cola
  // nunca se rechaza: entra sin esa firma.
  if (aprobo && aprobo !== aplico && !firmantesVivos.has(aprobo)) {
    if (!opciones.enLaCola) {
      throw new GerenteQueAutorizoNoActivoError()
    }
    aprobo = null
  }

  // D13 (hz:a3cf9914:D13, founder 5-dic «b», como Square): una cortesía del catálogo SIN tope es «Cortesía en la cuenta»: regala los
  // platillos que hay ahora con el nombre del descuento como motivo (el mismo camino que el botón, `COMP_ORDER` y el MCP); lo que llegue
  // después se cobra. No deja fila de descuento. El uso del catálogo se gasta ANTES de regalar (el catálogo antes que la cuenta) y la
  // misma transacción lo revierte si la cortesía se rechaza (cuenta sin platillos por regalar); si el dueño borró el descuento en ese
  // instante, 404 y nada cambia. No regresa si después anulan los platillos (decisión del founder).
  if (discount.type === 'COMP' && discount.maxDiscountAmount == null) {
    if (!(await apartarUsoDeMesaEnTx(tx, { venueId, orderId, discountId, enLaCola: opciones.enLaCola, quien: staffId ?? null })))
      throw new NotFoundError('Descuento no encontrado')
    // D16: la compra mínima también vale aquí. Se mide antes de regalar, con la regla del recálculo (lo que queda de los productos
    // menos los descuentos ya puestos) pero SIN recalcular (Codex r6 #1: sincronizar los repartos aquí desligaba un % por categoría
    // que la cortesía tenía que retirar, y la ronda siguiente salía rebajada). Conservar el resto de la cabecera es lo primero que
    // hace la cortesía de todos modos (idempotente). Sin platillos por regalar no se mide: sigue el aviso de la cortesía (r6 #3).
    if (!opciones.enLaCola && discount.minPurchaseAmount != null) {
      await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
      const { medirCuentaSinEscribir } = await import('../shared/repartoDescuentoTx')
      const cuenta = await medirCuentaSinEscribir(tx, orderId)
      // hz:433063d4:D18: el renglón del paquete no es un platillo por regalar (la cortesía lo salta) ni cuenta para el mínimo.
      if (cuenta.renglones.some(r => !r.isCortesia && !esRenglonDePaquete(r)))
        rechazarSiNoLlegaAlMinimo(cuenta.subtotal, aCentavos(cuenta.descuento), await sinPaqueteEnTx())
    }
    const { compWholeOrderInTransaction } = await import('./comp-item.mobile.service')
    const reason = discount.name.trim() || 'Cortesía'
    // D15: la que llega por la cola con los renglones que la caja veía regala sólo esos (lo que otra caja agregó se cobra).
    const r = await compWholeOrderInTransaction(tx, {
      venueId,
      orderId,
      reason,
      staffId,
      captureBenefits: true,
      ...(vistosEnLaCola ? { soloRenglones: vistosEnLaCola } : {}),
    })
    // La constancia de que esta cortesía ya regaló esta cuenta, en la misma transacción (Codex de publicación r8 #1).
    await anotarCortesiaEnTx(tx, venueId, orderId, discountId)
    return {
      row: {
        id: null,
        name: discount.name,
        amount: new Prisma.Decimal(r.compedAmount),
        authorizedById: aprobo,
        reason: motivo.reason ?? null,
      },
      totals: r.totals,
      cortesia: {
        itemsComped: r.items.length,
        itemIds: r.items.map(i => i.id),
        compedAmount: r.compedAmount,
        reason,
        orderNumber: r.order.orderNumber,
        recorte: r.recorte,
      },
    }
  }

  const subtotal = Number(order.subtotal)
  const value = Number(discount.value)

  // 🔴 MONEY: sólo se puede descontar lo que TODAVÍA no está descontado.
  //
  // Topar contra el subtotal COMPLETO no basta cuando la cuenta ya trae
  // descuentos: DOS descuentos fijos de $200 sobre una cuenta de $253 dejaban
  // `discountAmount` en $425.30 — casi el doble de la mercancía. El total no
  // sale negativo porque `recalculateOrderTotals` lo clampa, pero el número
  // GUARDADO miente, y es el que alimenta reportes, comisiones y la factura
  // (CFDI40111 exige que el descuento del comprobante sea la suma de los
  // descuentos de los conceptos: $425.30 sobre conceptos que suman $253 es
  // imposible de timbrar). Reproducido en vivo el 2026-08-09.
  //
  // Espejo de `applyDiscount` en order.tpv.service.ts y del
  // `remainingDiscountable` que ya usan discount.tpv.service.ts y
  // discountEngine.service.ts.
  // hz:433063d4:D18: con un paquete en la cuenta, a lo más lo que no es paquete (el paquete se cobra a su precio).
  const remainingDiscountable = libreSinPaquete(Math.max(0, subtotal - Number(order.discountAmount || 0)), await sinPaqueteEnTx())
  // D2 (12-nov): el % en centavos enteros, mitad hacia arriba (en pesos flotantes 10 % de $21.35 daba $2.13).
  // D13: una cortesía CON tope descuenta lo que queda (hasta el tope, abajo), nunca su `value` guardado (100, o 0 si el panel lo esconde).
  const rawAmount =
    discount.type === 'PERCENTAGE'
      ? porcentajeEnCentavos(aCentavos(subtotal), discount.value) / 100
      : discount.type === 'COMP'
        ? remainingDiscountable
        : Math.min(value, subtotal)
  // R6 (founder, 2-oct): el tope del catálogo vale al aplicar y, viajando en el reparto, al recalcular. Hoy el móvil lo
  // ignoraba. Un tope que no es nulo cuenta, incluido 0 (Codex r1), igual que el cupón y el motor.
  // Deuda 30-oct: el tope topa el importe de CUALQUIER tipo, como `calculateDiscountPesos` y el motor (un fijo de $30 con tope
  // de $10 descontaba $30). En el reparto sólo viaja el de un %: el recálculo re-deriva los % y conserva el importe de un fijo.
  const topeDelCatalogo = discount.maxDiscountAmount != null ? Number(discount.maxDiscountAmount) : null
  const tope = discount.type === 'PERCENTAGE' ? topeDelCatalogo : null
  // D15 (Codex r1 #4 y r2 #1): la cortesía CON tope que llega de la cola con lo que veía la caja se queda en esos platillos: no descuenta
  // más que ellos y se reparte SÓLO sobre ellos (la base del reparto), así que lo que otra caja agregó —aunque luego anulen lo visto— se
  // cobra. En el reparto viaja lo que dio la mesa (`tope`, el importe con que nació): cada recálculo parte de ahí y nunca lo pasa (Codex r2 #1, r3 #1). Sin la lista, como D13-B. La lista trae ≤ 500 (`TOPE_BASE_DE_LA_COLA`); el `take` sólo acota.
  const vistos =
    discount.type === 'COMP' && vistosEnLaCola
      ? await tx.orderItem.findMany({
          where: {
            orderId,
            isCortesia: false,
            creditPackId: null, // hz:433063d4:D18: el paquete se cobra a su precio
            OR: [{ id: { in: vistosEnLaCola } }, { externalId: { in: vistosEnLaCola } }],
          },
          select: { id: true, total: true },
          take: 500,
        })
      : null
  const loQueVeiaLaCaja = vistos ? vistos.reduce((s, v) => s + Number(v.total), 0) : Infinity
  const amount = Math.min(rawAmount, topeDelCatalogo ?? Infinity, remainingDiscountable, loQueVeiaLaCaja)
  // D13 (Codex plan-b r1 #7): una cortesía sobre una cuenta que ya no tiene nada por descontar no gasta un uso por $0.
  // D23: de la cola con lo que veía la caja, eso es «nada pendiente»: la cuenta no debe nada de productos.
  if (discount.type === 'COMP' && amount <= 0)
    throw vistosEnLaCola ? nadaPendiente() : new BadRequestError('La cuenta ya no tiene nada por descontar')

  // 🔴 D19 (hz:e82938e1:D19, encargos 01765a y 5b78aa): el uso se GASTA aquí, en la misma transacción y antes de crear la fila. Antes el
  // POS revisaba el tope y nunca sumaba: un «primeros 100» aplicado en Mesas no se acababa. La cuenta ya está tomada; la fila `Discount`
  // es lo último (sin el candado consultivo del cupón, Codex r3 #4). En línea sin usos se rechaza (todavía no se cobra); de la cola no.
  await apartarUsoDeMesaEnTx(tx, { venueId, orderId, discountId, enLaCola: opciones.enLaCola, quien: staffId ?? null })

  // Codex r1 P1: lo que la cabecera trae fuera de toda fila (orden anterior a B2…) queda en su fila antes de crear ésta.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)
  const row = await tx.orderDiscount.create({
    data: {
      orderId,
      discountId,
      // D19: esta fila sumó un uso; quitarla lo devuelve (`removeOrderDiscountInTransaction`). Las viejas no lo sumaron.
      usoContado: true,
      type: discount.type,
      name: discount.name,
      value: discount.value,
      amount,
      // Su recálculo, en esta misma tx, la sincroniza (y la vuelve regla de recálculo) respetando el tope.
      reparto: comoJson(
        nuevoRepartoDeCuenta({
          conPromociones: true,
          tope,
          ...(vistos ? { base: vistos.map(v => v.id), guardaLoQueCabe: true, tope: amount } : {}),
        }),
      ),
      appliedById: aplico,
      ...(aprobo ? { authorizedById: aprobo } : {}),
      ...motivo,
    },
    select: { id: true, name: true, amount: true, authorizedById: true, reason: true },
  })

  const totals = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx)
  // Codex D17/D18 r1 #3: la respuesta dice lo que la fila quedó valiendo tras el recálculo, como el manual (el recálculo ordena por
  // `createdAt`, la hora del ALTA de cada fila —medido: no la del inicio de su transacción—, y recorta primero la más nueva).
  const quedo = await tx.orderDiscount.findFirst({ where: { id: row.id, orderId }, select: { amount: true, reparto: true } })
  const final = quedo?.amount ?? row.amount
  // Codex r4 #2 (D15): lo que dio la mesa es lo que quedó tras ese recálculo (un % ya puesto ocupaba parte de lo que la caja veía): si
  // después lo quitan, la cortesía no crece.
  if (vistos && quedo && aCentavos(final) < aCentavos(amount)) {
    await tx.orderDiscount.update({ where: { id: row.id }, data: { reparto: { ...(quedo.reparto as object), tope: Number(final) } } })
  }
  // 🔴 D18 (hz:a3cf9914:D18): un descuento que no rebaja nada no gasta el uso. Lo decide el recálculo REAL, en esta misma tx (un % de
  // cuenta deja fuera los combos, las promociones y lo ya regalado): si la fila quedó en $0 se deshace TODO, también el uso, y la caja
  // recibe el motivo. Antes la caja decía «Descuento aplicado», la cuenta seguía igual y un «primeros N» perdía un uso. Codex r3 #1:
  // sin cálculo previo (una fila «virtual» no siempre cae en el lugar de la real y rechazaba descuentos que sí rebajaban).
  // Codex r4 #2: el motivo también sale del recálculo real, no de lo leído antes (si el dueño movió un platillo a la mitad, otro
  // descuento pudo cubrir lo que quedaba). Codex r4-r7: el aviso NO adivina la causa (cuatro rondas la adivinaron mal en algún caso:
  // un % de 0.004, un tope de $0, un fijo que nace en $0). Dice sólo lo que siempre es cierto; las causas posibles
  // (combos o promociones con un %, valor o tope en 0, otro descuento que ya cubre) las explica la guía del soporte.
  if (aCentavos(final) <= 0) {
    // D23: lo mismo para la cola con la lista (Codex r6 #3): lo dice este recálculo, no un cálculo aparte que no conoce valor ni tope.
    if (vistosEnLaCola) throw nadaPendiente()
    throw new BadRequestError(
      aCentavos(totals.discountAmount) >= aCentavos(totals.subtotal)
        ? 'La cuenta ya no tiene nada por descontar'
        : `El descuento "${discount.name}" no rebaja nada en esta cuenta, así que no se aplicó`,
      'DESCUENTO_SIN_IMPORTE',
    )
  }
  // Va después de «ya está aplicado» y del tope; los candados de la ruta piden el PIN antes. El importe de esta fila ya re-derivado se
  // descuenta de los descuentos guardados: lo que queda es la base sin ESTE descuento.
  if (!opciones.enLaCola) {
    // hz:433063d4:D18: con paquete, lo que no es paquete tras el recálculo, más lo que guardó ESTE (la base sin él).
    const sinPaquete = await sinPaqueteEnTx()
    rechazarSiNoLlegaAlMinimo(
      totals.subtotal,
      aCentavos(totals.discountAmount) - aCentavos(final),
      sinPaquete === null ? null : sinPaquete + aCentavos(final),
    )
  }
  return { row: { ...row, amount: final }, totals }
}

/** D13: lo que la bitácora (ORDER_COMPED) guarda de una cortesía del catálogo, igual en la ruta, la cola y el recibo HTTP. */
export function datosDeCortesiaDelCatalogo(
  r: {
    row: { authorizedById: string | null; reason: string | null }
    cortesia: {
      itemsComped: number
      compedAmount: number
      reason: string
      orderNumber: string
      recorte: Pick<ResultadoDeRecorte, 'retiradas'>
    }
  },
  discountId: string,
) {
  return {
    reason: r.cortesia.reason,
    items: r.cortesia.itemsComped,
    amount: r.cortesia.compedAmount,
    orderNumber: r.cortesia.orderNumber,
    ...(r.cortesia.recorte.retiradas.length ? { descuentosRetirados: r.cortesia.recorte.retiradas } : {}),
    discountId,
    ...(r.row.authorizedById ? { aprobadoPor: r.row.authorizedById } : {}),
    ...(r.row.reason ? { motivo: r.row.reason } : {}),
  }
}

export async function applyOrderDiscount(
  venueId: string,
  orderId: string,
  discountId: string | DescuentoManualDeMesa,
  staffId?: string,
  puedeRegalar = false,
  aprobacion?: { porPin?: string },
  motivo: MotivoDeDescuento = {},
  opciones: OpcionesDelDescuentoDeMesa = {},
) {
  const resultado = await withDeadlockRetry(
    tx => applyOrderDiscountInTransaction(tx, venueId, orderId, discountId, staffId, puedeRegalar, aprobacion, motivo, opciones),
    { etiqueta: 'applyOrderDiscount', ...ORDER_LOCK_WAIT_BUDGET },
  )
  const { row, totals } = resultado
  const manual = typeof discountId === 'string' ? null : discountId
  // 7133e3: la misma llave contestó la fila que ya existía; no se aplicó nada nuevo (su bitácora ya se escribió la primera vez).
  if ('repetida' in resultado && resultado.repetida) {
    return { orderDiscountId: row.id, name: row.name, amount: Number(row.amount), ...totals }
  }
  avisarQueCambioLaCuenta(venueId, orderId)
  // D13: la cortesía del catálogo sin tope queda en la bitácora como la del botón (ORDER_COMPED), con su descuento y quién autorizó.
  if (resultado.cortesia) {
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'ORDER_COMPED',
      entity: 'Order',
      entityId: orderId,
      staffId,
      venueId,
      data: datosDeCortesiaDelCatalogo({ row, cortesia: resultado.cortesia }, discountId as string),
    })
    return { orderDiscountId: null, name: row.name, amount: Number(row.amount), ...totals }
  }

  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'ORDER_DISCOUNT_APPLIED',
    entity: 'Order',
    entityId: orderId,
    staffId,
    venueId,
    data: {
      discountId: typeof discountId === 'string' ? discountId : null,
      ...(manual ? { manual: true, tipo: manual.type, valor: manual.value } : {}),
      name: row.name,
      amount: Number(row.amount),
      ...(row.authorizedById ? { aprobadoPor: row.authorizedById } : {}),
      ...(row.reason ? { motivo: row.reason } : {}),
    },
  })

  return { orderDiscountId: row.id, name: row.name, amount: Number(row.amount), ...totals }
}

/** Removes one applied order discount and recomputes totals. */
export async function removeOrderDiscountInTransaction(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  orderDiscountId: string,
  staffId?: string,
  /**
   * `porAnulacion` (S9): lo pide quien anula (`devolverCanjesDeVentaAnuladaEnTx`); bloquea sin el rechazo de cuenta cancelada de
   * `bloquearCuentaParaEditar`.
   * `abonosDeSaldoSeRegresanEnEstaTx`: sólo «Regresar saldo y cancelar» (deuda P1, 31-oct): sus abonos de saldo se regresan en ESTA
   * transacción, así que su anulación sí quita un canje de una cuenta `PARTIAL`. `PAID` sigue rechazada siempre.
   */
  opciones: { porAnulacion?: true; abonosDeSaldoSeRegresanEnEstaTx?: boolean } = {},
) {
  // 🔴 MONEY: a discount that came from redeeming loyalty points must give the
  // points BACK when it is removed — otherwise the customer paid with points
  // for a discount that no longer exists. Both moves share one transaction.
  const { refundLoyaltyForOrderDiscount } = await import('./loyalty.mobile.service')
  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  // 🔴 MISMA regla para el premio de una cartilla de sellos: si se quita su descuento,
  // el premio vuelve a estar disponible. Sin esto el cliente pagó siete visitas por un
  // descuento que ya no existe y el premio queda marcado como canjeado para siempre.
  // Va en la MISMA transacción por la misma razón que los puntos.
  const { refundStampRewardForOrderDiscount } = await import('../wallet/redeemStampReward.service')
  // 🔴 Candado de la orden (Plan3b) antes que el cliente y el premio (Order → Customer/StampReward): se releen la orden
  // y la fila del descuento bajo él, y devoluciones + borrado + totales van en la misma transacción.
  if (
    !(await (opciones?.porAnulacion
      ? lockExistingOrderForPayment(tx, { venueId, orderId })
      : bloquearCuentaParaEditar(tx, { venueId, orderId })))
  )
    throw new NotFoundError('Order not found')
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId }, { soloRebaja: true })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      paymentStatus: true,
      paidAmount: true,
      tipAmount: true,
      discountAmount: true,
      originSystem: true,
      subtotal: true,
      serviceChargeAmount: true,
      contratoDePrecio: true,
      taxAmount: true,
      status: true,
    },
  })
  if (!order) throw new NotFoundError('Order not found')
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(order)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'cambios de descuento')
  if (order.paymentStatus === 'PAID') throw new BadRequestError('No se puede modificar una orden ya pagada')
  if (order.paymentStatus === 'PARTIAL' && !opciones.abonosDeSaldoSeRegresanEnEstaTx) {
    // hz:26a49023:D1: sólo el aviso depende de los cobros. La cuenta vieja con el pago sólo en el resumen sigue con «ya pagada»: sus
    // cobros no lo respaldan y el saldo que lee el POS no lo vería (Codex D6 r1 #1). Sin abono y en $0, el pago se devolvió y la cuenta
    // volvió a deber (D19).
    const abono = await abonoDeLaCuentaEnTx(tx, venueId, order)
    if (!abono && cabeceraConPago(order)) throw new BadRequestError('No se puede modificar una orden ya pagada')
    // hz:26a49023:D6 (founder, 10-dic, «B»): con un abono, «Quitar» del POS sí se deja, como en la TPV: lo pagado se conserva y, si
    // re-derivar los demás baja la cuenta, decide la puerta común de abajo (D3 «D»). El rechazo se queda para una ANULACIÓN y para la
    // cuenta de un pedido en línea: su precio lo pactó la clienta, y un folio vencido con el abono devuelto sigue abierto (R44; Codex D6
    // r1 #2 y r2 #2). Así quedan como antes de D6.
    const esDePedidoEnLinea =
      !opciones.porAnulacion && (await tx.onlineOrder.findFirst({ where: { orderId, venueId }, select: { id: true } })) !== null
    if (opciones.porAnulacion || esDePedidoEnLinea) {
      const texto = abono === 'ABONO' ? CUENTA_CON_ABONO_SIN_QUITAR_DESCUENTO : CUENTA_DEVUELTA_SIN_QUITAR_DESCUENTO
      throw new BadRequestError(texto, CUENTA_CON_ABONO)
    }
  }

  const row = await tx.orderDiscount.findFirst({ where: { id: orderDiscountId, orderId } })
  if (!row) throw new NotFoundError('Descuento no aplicado a esta orden')
  // Tarjeta na24531d: la fila que nació al cobrar vales V7 (marcada) no se quita desde la caja (la anulación sólo regresa canjes).
  if (!opciones.porAnulacion) rechazarSiQuitaUnDescuentoDeVale(row)
  // hz:2eb4740a:D16: el descuento que una cortesía tapó vuelve con «Quitar»; todas sus promociones se toman aquí, en orden
  // y de una vez, también la de esta fila (dos cuentas con las mismas no se cruzan).
  const deLaMesa = await tomarLaMesaEnTx(tx, venueId, orderId)
  // D19 (encargo 01765a): devuelve el uso SÓLO si esta fila lo sumó (`usoContado`); una fila vieja o de otro camino no resta lo que no
  // sumó aquí. Va ANTES de escribir cualquier fila de la cuenta (Codex r1 #6): con el gerente borrando ese descuento del catálogo
  // (Discount → poner en NULL las filas que lo usan), tomar Discount primero evita el ciclo con la fila que esta caja borra después.
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una parte de una aplicación separada con una hermana que todavía descuenta en otra cuenta le pasa su marca y no devuelve nada.
  await devolverUsoDeLaFilaQueSeQuitaEnTx(tx, venueId, row, 'marca')
  // R7-1 (ruling de B2 «al retirar un descuento, antes de borrarlo»): el recálculo de abajo es Σ filas, así que un resto de
  // cabecera sin fila se perdería con ésta; se congela antes de devolver, revertir y borrar.
  await conservarDescuentoHistorico(tx, orderId, order.discountAmount)

  const refunded = await refundLoyaltyForOrderDiscount(tx, venueId, row, staffId)
  const stamp = await refundStampRewardForOrderDiscount(tx, venueId, row)
  // R3-2: si la fila era espejo, su renglón deja de traer el descuento; el recálculo de abajo sincroniza los repartos.
  await revertirDescuentoDelRenglon(tx, orderId, row)
  await recordarQueSeQuitoEnTx(tx, row)
  // D16 (Codex r1 #3): quitar una fila devuelve el impuesto que restó, igual que el motor. Una fila vieja del 16 % deja así
  // de dejar la orden en impuesto negativo; una nueva IVA_APARTE recupera su impuesto. El recálculo de abajo no toca
  // `taxAmount`; su sincronización mueve lo que cambie al re-repartir otras filas.
  const impuestoDevuelto = new Prisma.Decimal(row.taxReduction ?? 0)
  if (impuestoDevuelto.gt(0)) await tx.order.update({ where: { id: orderId }, data: { taxAmount: { increment: impuestoDevuelto } } })
  await tx.orderDiscount.delete({ where: { id: row.id } })
  const { regresaron } = await reponerLoTapadoEnTx(tx, { venueId, orderId, quitada: row, ...deLaMesa, quien: staffId })
  // D6: la propina que ya trajeron los cobros se queda en el total, con la lectura del saldo (Codex r1 #3: no la de la cabecera, que el
  // alta puede anotar antes de cobrar). Se lee siempre: un cobro ya guardado puede tener la cabecera todavía en PENDING (vales, Codex
  // r3 #1); sin cobros es 0. «Regresar saldo» sigue con la cabecera: sus abonos se regresan aquí mismo.
  const propinaYaCobrada = opciones.abonosDeSaldoSeRegresanEnEstaTx
    ? Number(order.tipAmount || 0)
    : (await propinaCobradaEnTx(tx, venueId, order)).toNumber()
  // D3 «D»: si re-derivar los demás BAJA la cuenta, la puerta común decide (lo cobrado, la terminal). «Antes» es la cabecera leída arriba,
  // antes de devolver el impuesto de la fila. Una anulación no pasa por ella: la cuenta se cancela y su total ya no se cobra.
  const puerta = opciones.porAnulacion ? undefined : { venueId, antesSinPropina: totalSinPropinaDeLaCabecera(order) }
  const t = await recalculateOrderTotals(orderId, 0, Number(order.paidAmount || 0), tx, propinaYaCobrada, puerta)
  return { row, refund: refunded, stampRefund: stamp, totals: t, regresaron }
}

/**
 * hz:1b1ff063:D1: al cambiar (o quitar) la titular de una cuenta abierta, se va lo que sólo era de la que SALE (`clienteAnterior`): su
 * premio de referidos y su cupón dado sin código (`descuentoDeOtraClientaWhere`, leído con el catálogo de hoy, como decidiría la caja
 * ahora) y sus canjes de puntos y de sellos (vuelven a ella). Lo de una acompañante se queda: sigue en la cuenta (Codex D1 r3 #2 y #3).
 * Cada fila sale por `removeOrderDiscountInTransaction` (devuelve su uso marcado, sus puntos o su premio y su impuesto, y recalcula). Lo
 * demás se queda, también lo que entró con su código, salvo el de un grupo que no es el de quien llega (hz:2d85d6fc:D22). Con un pago
 * recibido la cuenta ya no cambia sus descuentos (D1 «como Square»): si lleva algo de la que sale, el cambio se rechaza. Una venta cerrada
 * o cobrada es historia: no se toca (su cambio de dueña ya lo decide `asegurarCambioDeClienteBajoCandado`). Se llama bajo el candado de la
 * cuenta; un rechazo deshace también el cambio de titular.
 * Devuelve lo quitado para el aviso y la bitácora, después del commit.
 */
export async function quitarDescuentosDeOtraClientaEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  clienteAnterior: string | null,
  clienteNuevo: string | null,
): Promise<Array<{ orderDiscountId: string; discountId: string | null; name: string }>> {
  const ajenas = await descuentosDeOtraClientaPorQuitar(tx, venueId, orderId, clienteAnterior, clienteNuevo)
  for (const fila of ajenas) await removeOrderDiscountInTransaction(tx, venueId, orderId, fila.id)
  // hz:2eb4740a:D16: lo que era sólo de ella y una cortesía tenía escondido tampoco vuelve después.
  // hz:2eb4740a:D14: ni el que la caja puso solo por un grupo que no es el de quien llega, aunque no hubiera nadie antes.
  const mesa =
    clienteAnterior !== clienteNuevo ? await laMesaSinLoDeOtraClientaEnTx(tx, venueId, orderId, clienteAnterior, clienteNuevo) : null
  if (mesa) await guardarLaMesaEnTx(tx, orderId, mesa)
  return ajenas.map(f => ({ orderDiscountId: f.id, discountId: f.discountId, name: f.name }))
}

// ponytail: una cuenta no llega a mil filas de descuento de otra clienta (el motor pone una por renglón); si llegara, sale el resto en
// otro cambio de clienta. Subirlo si una cuenta real lo alcanza.
const TOPE_DE_FILAS_DE_OTRA_CLIENTA = 1000

/**
 * Las filas de la cuenta que sólo eran de la titular que sale, ordenadas por descuento (dos retiros a la vez toman los contadores de
 * `Discount` en el mismo orden, Codex D1 r1 #8). Se buscan por la cuenta, no entre sus primeras filas (Codex D1 r2 #3). Con un pago
 * recibido (también uno ya devuelto: la cuenta sigue `PARTIAL`, Codex D1 r3 #1), el 400 `CAMBIO_DE_CLIENTA_CON_ABONO`; cerrada o
 * cobrada, nada. El estado va primero (Codex D1 r3 #6). No escribe.
 */
async function descuentosDeOtraClientaPorQuitar(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  clienteAnterior: string | null,
  clienteNuevo: string | null,
): Promise<Array<{ id: string; discountId: string | null; name: string }>> {
  if (clienteAnterior === clienteNuevo) return []
  const order = await tx.order.findFirst({ where: { id: orderId, venueId }, select: { status: true, paymentStatus: true } })
  if (!order || ['COMPLETED', 'CANCELLED', 'DELETED'].includes(order.status) || ['PAID', 'REFUNDED'].includes(order.paymentStatus))
    return []
  // Lo exclusivo que se va es lo ASIGNADO a la que sale y no a la titular nueva: la misma regla con que la caja lo PONE (sólo mira a la
  // titular de la cuenta, `applyOrderDiscountInTransaction`), así que las acompañantes no cuentan (Codex r5 #2 y r6 #1). Una promoción con
  // código que no está asignada a nadie (la de grupo de la tienda) no es de la clienta y se queda (Codex r5 #1). Lo que queda fuera
  // (asignación borrada con la cuenta abierta, promoción de grupo también asignada a la que sale) está en huecos extremadamente raros.
  const grupoNuevo = await grupoDelCliente(tx, venueId, clienteNuevo)
  const deLaQueSale = (customerId: string): Prisma.OrderDiscountWhereInput[] => [
    {
      couponCodeId: null,
      loyaltyTransactionId: null,
      isManual: false,
      discount: { AND: [descuentoDeOtraClientaWhere(venueId, clienteNuevo), { customerDiscounts: { some: { customerId } } }] },
    },
    { loyaltyTransaction: { is: { customerId } } },
  ]
  const [directas, sellos] = await Promise.all([
    tx.orderDiscount.findMany({
      where: {
        orderId,
        OR: [
          ...(clienteAnterior === null ? [] : deLaQueSale(clienteAnterior)),
          // hz:2d85d6fc:D22: y el código de un grupo que no es el de quien llega (con `null`, el de cualquiera). También si no había cliente:
          // una cuenta separada nace sin él y con su parte del cupón.
          { couponCodeId: { not: null }, discount: { scope: 'CUSTOMER_GROUP', customerGroupId: { not: grupoNuevo } } },
        ],
      },
      select: { id: true },
      take: TOPE_DE_FILAS_DE_OTRA_CLIENTA,
    }),
    // `StampReward` apunta a su fila sin relación de vuelta: se une por SQL, acotado a esta cuenta.
    tx.$queryRaw<Array<{ id: string }>>`
      SELECT od.id FROM "OrderDiscount" od JOIN "StampReward" sr ON sr."orderDiscountId" = od.id
      WHERE od."orderId" = ${orderId} AND sr."venueId" = ${venueId} AND sr."customerId" = ${clienteAnterior}
      LIMIT ${TOPE_DE_FILAS_DE_OTRA_CLIENTA}`,
  ])
  const ids = [...new Set([...directas, ...sellos].map(f => f.id))]
  if (ids.length === 0) return []
  const filas = await tx.orderDiscount.findMany({
    where: { id: { in: ids }, orderId },
    select: { id: true, discountId: true, name: true, isAutomatic: true, ...COLUMNAS_DEL_ESPEJO },
    take: TOPE_DE_FILAS_DE_OTRA_CLIENTA * 2,
  })
  const ajenas = filas
    // hz:3d4be3d8:D3: el que la caja puso sola en un producto no era de la clienta, aunque su descuento hoy tenga cupón y sea de ella.
    .filter(f => !esFilaDeValeV7(f.reparto) && !(f.isAutomatic && renglonDelEspejo(f) !== null))
    .sort((a, b) => (a.discountId ?? '').localeCompare(b.discountId ?? '') || a.id.localeCompare(b.id))
  if (ajenas.length === 0) return []
  if (order.paymentStatus === 'PARTIAL' || (await abonoDeLaCuentaEnTx(tx, venueId, { id: orderId })))
    throw new BadRequestError(TEXTO_CAMBIO_DE_CLIENTA_CON_ABONO, CAMBIO_DE_CLIENTA_CON_ABONO)
  return ajenas.map(({ id, discountId, name }) => ({ id, discountId, name }))
}

/** La bitácora de lo que quitó el cambio de clienta: un `ORDER_DISCOUNT_REMOVED` por fila, con el motivo. Después del commit. */
export function registrarDescuentosQuitadosPorCambioDeClienta(
  venueId: string,
  orderId: string,
  quitados: Array<{ orderDiscountId: string; discountId: string | null; name: string }>,
  staffId?: string,
): void {
  // Va después del commit y nadie lo espera: nunca debe tronar (un rechazo sin atrapar tumba el proceso).
  if (!Array.isArray(quitados) || quitados.length === 0) return
  void import('../dashboard/activity-log.service')
    .then(({ logAction }) => {
      for (const q of quitados)
        void logAction({
          action: 'ORDER_DISCOUNT_REMOVED',
          entity: 'Order',
          entityId: orderId,
          staffId,
          venueId,
          data: { orderDiscountId: q.orderDiscountId, discountId: q.discountId, name: q.name, motivo: 'CAMBIO_DE_CLIENTA' },
        })
    })
    .catch(error => logger.warn(`⚠️ [ORDER.MOBILE] No se pudo anotar lo que quitó el cambio de clienta de ${orderId}`, { error }))
}

export async function removeOrderDiscount(venueId: string, orderId: string, orderDiscountId: string, staffId?: string) {
  const { row, refund, stampRefund, totals, regresaron } = await withDeadlockRetry(
    tx => removeOrderDiscountInTransaction(tx, venueId, orderId, orderDiscountId, staffId),
    { etiqueta: 'removeOrderDiscount', ...ORDER_LOCK_WAIT_BUDGET },
  )
  avisarQueCambioLaCuenta(venueId, orderId)

  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'ORDER_DISCOUNT_REMOVED',
    entity: 'Order',
    entityId: orderId,
    staffId,
    venueId,
    data: {
      orderDiscountId,
      name: row.name,
      pointsRefunded: refund?.pointsRefunded ?? 0,
      stampRewardReturned: stampRefund?.rewardId ?? null,
      taxReturned: Number(row.taxReduction ?? 0),
      ...(regresaron.length ? { descuentosQueRegresan: regresaron } : {}),
    },
  })

  return totals
}

// MARK: - Separate checks (Square: dividir en cuentas separadas)

/**
 * La parte separada de un fiado sigue a nombre de su cliente (hz:01185fe7:D2): sin su `OrderCustomer` se borraba de su
 * saldo y de «Cuentas por cobrar». Una cuenta que no es fiado se separa como antes, sin copiar al cliente.
 */
function clienteDeLaParteSeparada(source: {
  payLater: boolean | null
  customerId: string | null
  orderCustomers: { customerId: string; isPrimary: boolean }[]
}): Pick<Prisma.OrderUncheckedCreateInput, 'customerId' | 'orderCustomers'> {
  const cliente = source.payLater === true ? clienteDelFiado(source) : null
  if (!cliente) return {}
  return {
    customerId: cliente.dueno,
    orderCustomers: {
      create: [{ customerId: cliente.dueno, isPrimary: true }, ...cliente.otros.map(customerId => ({ customerId, isPrimary: false }))],
    },
  }
}

/**
 * El fiado que se queda también debe salir como deuda: si su cliente estaba sólo en «Detalles» (sin `OrderCustomer`), se le
 * pone su vínculo al dividirlo (Codex r2 de D2). Su cliente ya está apartado (`apartarClientesDelFiado`).
 */
async function vincularAlDuenoDelFiado(
  tx: Prisma.TransactionClient,
  source: { id: string; payLater: boolean | null; customerId: string | null; orderCustomers: { customerId: string; isPrimary: boolean }[] },
) {
  const cliente = source.payLater === true ? clienteDelFiado(source) : null
  if (!cliente || source.orderCustomers.some(c => c.customerId === cliente.dueno)) return
  await tx.orderCustomer.create({
    data: { orderId: source.id, customerId: cliente.dueno, isPrimary: !source.orderCustomers.some(c => c.isPrimary) },
  })
}

/**
 * TABLE_SERVICE — splits the selected SENT items of an open check into a NEW
 * check on the SAME table (Square's separate checks). The source keeps the
 * rest; both orders' money is recomputed from their items. The table stays
 * OCCUPIED; currentOrderId keeps pointing at the source.
 */
/**
 * D93 («B», como Square): la cuenta hija de separar o dividir por asiento es la MISMA comida que su origen, como el turno: si el
 * origen nació sin red con la hora del aparato, la hija la hereda (sólo para reportes; Codex r1 #2). Con la misma ventana de 24 h
 * contada desde ahora: la hija nace hoy y los lectores la buscan por su `createdAt` ensanchado, así que una hora más vieja se pierde.
 */
function horaRealHeredada(horaDelOrigen: Date | null | undefined): { clientCreatedAt?: Date } {
  return horaDelOrigen ? conHoraRealDelAparato({ isOfflineReplay: true, createdAtLocal: horaDelOrigen }, llegadaDeLaPeticion()) : {}
}

/** Lo que se le pasa a separar desde cada entrada (Task 3, R6-6). */
export type OpcionesDeSeparar = {
  /** La llave del aparato: el id local de la cuenta nueva. Con ella hay UN desenlace por llave (`desenlaceDeLaLlave`). */
  newLocalOrderId?: string
  /** La cola sin red deja su huella en la misma transacción. */
  dejarHuella?: DejarHuella
  /**
   * La cola sin red, con llave: su propia reserva no cuenta como «en curso» y un rechazo del negocio la cierra en la misma transacción
   * (`conRechazoEnSuReserva`).
   */
  cola?: { reserva: string; cerrarRechazo: CerrarRechazo }
}

/** La respuesta original de una separación; se guarda en `SeparacionDeCuenta.respuesta` y se repite tal cual. */
export type RespuestaDeSeparar = {
  source: { id: string; orderNumber: string }
  newOrder: { id: string; orderNumber: string; version: number }
  movedCount: number
  sourceTotals: { total: number; version: number }
  newTotals: { total: number; version: number }
  movedItemIds: string[]
  movedPromotionIds: string[]
}

export async function splitOrderItemsInTransaction(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  itemIds: string[],
  staffId?: string,
  opciones: OpcionesDeSeparar = {},
): Promise<RespuestaDeSeparar & { repetida: boolean }> {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new BadRequestError('itemIds es requerido')
  }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // (1) La llave primero: con su candado, lo que ya pasó con ella decide antes de tocar la mesa. Así la repetición no choca con una mesa
  // que cambió después, y dos envíos de la misma llave nunca separan dos veces.
  const llave = opciones.newLocalOrderId
  if (llave) {
    await tomarLlaveDeSeparar(tx, venueId, llave)
    const desenlace = await desenlaceDeLaLlave(tx, venueId, llave, opciones.cola?.reserva)
    if (desenlace && 'aplicada' in desenlace) {
      const hecha = desenlace.aplicada
      const pedidos = [...new Set(itemIds)].sort()
      if (hecha.sourceOrderId !== orderId || pedidos.join('\u0000') !== hecha.movidos.join('\u0000')) {
        throw llaveConOtrosProductos(hecha.newOrderId)
      }
      return { ...respuestaGuardada(hecha), repetida: true }
    }
    if (desenlace && 'cerrada' in desenlace) {
      const { message, errorCode, origenOrderId } = desenlace.cerrada
      throw new ConflictError(message, errorCode, { origenOrderId })
    }
    if (desenlace && 'enCurso' in desenlace) {
      throw new ConflictError('Esta separación todavía se está procesando. Espera unos segundos y vuelve a intentarlo.', 'SEPARAR_EN_CURSO')
    }
  }
  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  // Negocio → Cliente → mesa (`apartarClientesDelFiado`).
  const clientesApartados = await apartarClientesDelFiado(tx, venueId, [orderId])
  try {
    // D25 (Codex r4 #1): el candado de comandas de la cuenta va primero (el orden del armado). Sin él, borrar la cuenta desde el panel
    // podía leer sus comandas, esperar a que esta división terminara y borrar la pieza que ya vivía en la hija.
    await lockTableOrderScope(tx, { venueId, orderIds: [orderId], kdsOrderIds: [orderId] })
  } catch (error) {
    if (error instanceof NotFoundError && error.message === 'Venue not found') throw new NotFoundError('Order not found')
    throw error
  }
  // Con la mesa tomada: ¿la llamada directa sin llave (las apps de hoy) ya separó esto y se perdió su respuesta?
  const yaSeparada = llave && opciones.cola ? await adoptarSeparacionSinLlave(tx, { venueId, orderId, itemIds, llave }) : null
  if (yaSeparada) {
    await opciones.dejarHuella?.(tx, { orderId, separacionId: yaSeparada.id })
    return { ...respuestaGuardada(yaSeparada), repetida: true }
  }
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  await assertNotFolioInTx(tx, { venueId, orderIds: [orderId] })
  const source = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      createdAt: true,
      clientCreatedAt: true,
      cobrosPorServicioQuitados: true,
      status: true,
      paymentStatus: true,
      tableId: true,
      covers: true,
      servedById: true,
      type: true,
      paidAmount: true,
      shiftId: true,
      contratoDePrecio: true,
      payLater: true,
      kitchenPendingAt: true,
      customerId: true,
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      originSystem: true,
      mergedIntoOrderId: true,
      // Ficha de barra: el nombre de la cuenta viaja a la parte separada.
      customerName: true,
      table: { select: { isTabSlot: true } },
      areaTicketCheckoutSession: { select: { id: true } },
      // Cabecera de dinero de antes: la invariante y `SeparacionDeCuenta.antes`.
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      taxAmount: true,
      total: true,
      remainingBalance: true,
      tipAmount: true,
      // En el orden de la original (`createdAt`, `id`): el centavo que sobra al partir va al primero.
      items: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          orderPromotionId: true,
          areaTicketLineId: true,
          releasedAreaTicketLineId: true,
          giftCardId: true,
          total: true,
          discountAmount: true,
          creditPackId: true,
          isCortesia: true,
          taxAmount: true,
          ivaTratamiento: true,
          product: { select: { taxRate: true, ivaTratamiento: true, categoryId: true } },
        },
      },
    },
  })
  if (!source) throw new NotFoundError('Order not found')
  // (3) Los descuentos del catálogo de la cuenta, en el orden de los candados (llave → mesa → Discount) y ANTES de leer sus filas
  // completas: otra mesa con una parte de la misma aplicación mueve la marca `usoContado` bajo ese candado.
  const referencias = await tx.orderDiscount.findMany({
    where: { orderId: source.id },
    select: { discountId: true },
    orderBy: { id: 'asc' },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })
  const descuentosDelCatalogo = [...new Set(referencias.map(f => f.discountId).filter((id): id is string => id != null))]
  if (descuentosDelCatalogo.length > 0) await tomarFilas(tx, venueId, descuentosDelCatalogo)
  // Filas completas: cada parte es una copia ENTERA de su fila (`partirDescuento`, `partirCargo`).
  const filas = await tx.orderDiscount.findMany({ where: { orderId: source.id }, orderBy: { id: 'asc' }, take: TOPE_DE_FILAS_AL_SEPARAR })
  const cargos = await tx.orderServiceCharge.findMany({
    where: { orderId: source.id },
    orderBy: { id: 'asc' },
    take: TOPE_DE_FILAS_AL_SEPARAR,
  })

  if (source.payLater === true) exigirClientesApartados(clientesApartados, source, 'dividía')
  // (4) Lo que la cuenta trae y no deja separarla: la misma regla que `getOrder` dice antes de cobrar.
  const base = await exigirQueSePuedaSeparar(tx, source, filas, cargos, () => abonoDeLaCuentaEnTx(tx, venueId, source))

  // Todo o nada, venga por donde venga: si otro aparato ya se llevó uno de los elegidos, no se separa ninguno.
  const sourceItemIds = new Set(source.items.map(i => i.id))
  const movingSet = new Set(itemIds)
  if (movingSet.size !== itemIds.length) throw new BadRequestError('No repitas productos al separar la cuenta', 'SPLIT_DUPLICATE_ITEM_IDS')
  if (itemIds.some(id => !sourceItemIds.has(id)))
    throw new BadRequestError(
      'Uno de los productos ya no está en esta cuenta. Ábrela otra vez y elige de nuevo.',
      'SPLIT_ITEM_NOT_IN_SOURCE',
    )
  if (movingSet.size >= sourceItemIds.size) {
    throw new BadRequestError('Debe quedar al menos un producto en la cuenta original')
  }

  // 🔴 Una promoción se mueve COMPLETA o no se mueve (audit 2026-08-13): mover
  // sólo el refresco de un combo dejaría la instancia (OrderPromotion) en el
  // origen mientras sus líneas viven en dos cheques — cada uno vería un
  // subconjunto "completo" y el guard de reembolso dejaría de proteger.
  const promoLineCount = new Map<string, { total: number; moving: number }>()
  for (const item of source.items) {
    if (!item.orderPromotionId) continue
    const entry = promoLineCount.get(item.orderPromotionId) ?? { total: 0, moving: 0 }
    entry.total += 1
    if (movingSet.has(item.id)) entry.moving += 1
    promoLineCount.set(item.orderPromotionId, entry)
  }
  const movedPromotionIds: string[] = []
  for (const [orderPromotionId, count] of promoLineCount) {
    if (count.moving > 0 && count.moving < count.total) {
      throw new BadRequestError('Una promoción se mueve completa a la otra cuenta: selecciona todos sus productos o ninguno.')
    }
    if (count.moving === count.total && count.moving > 0) movedPromotionIds.push(orderPromotionId)
  }

  // Lo que cobraba cada renglón antes de separar: después debe ser lo mismo, esté donde esté (invariante 2).
  const cobradoAntes = await leerCobradoDeLaOrden(tx, source.id)

  const nombreDeLaCuenta = nombreDeFicha(source)
  const cobrosPorServicioQuitados = await cobrosQueNoVuelvenEnTx(tx, venueId, source)
  const created = await tx.order.create({
    data: {
      venueId,
      ...horaRealHeredada(source.clientCreatedAt),
      // 🔴 El cheque separado HEREDA el turno de su origen, no «el turno abierto ahora»:
      // es la MISMA comida, y separar la cuenta a caballo de un cambio de turno la partiría
      // entre dos cortes. Heredar es un hecho copiado; resolver sería una suposición.
      // Si el origen no tiene turno, el hijo tampoco — no se inventa uno.
      shiftId: source.shiftId,
      tableId: source.tableId,
      covers: source.covers,
      cobrosPorServicioQuitados,
      ...(nombreDeLaCuenta ? { customerName: nombreDeLaCuenta } : {}),
      // D30: el folio lo pone la base (`order_number_next()`); el `ORD-<ms>-<4 al azar>` de antes podía repetirse.
      servedById: source.servedById,
      type: source.type,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      kitchenStatus: 'PENDING',
      subtotal: 0,
      discountAmount: 0,
      taxAmount: 0,
      total: 0,
      version: 1,
      // Separar cuenta no cambia el precio que el cliente ya vio: la cuenta nueva
      // hereda el mismo contrato del origen, nunca se resuelve de nuevo.
      contratoDePrecio: source.contratoDePrecio,
      // La marca «Pagar después» se hereda: separar no decide si es fiado (`shared/porCobrar.ts`).
      payLater: source.payLater,
      // D25: lo que estaba por llegar a la pantalla de cocina sigue a sus renglones; el barrido la arma en la cuenta nueva. Con la
      // hora de ahora: heredar la vieja podía hacer que el barrido se rindiera sin armarla (GIVE_UP a los 15 min, Codex r1 #6).
      kitchenPendingAt: source.kitchenPendingAt ? new Date() : null,
      ...clienteDeLaParteSeparada(source),
    },
    select: { id: true, orderNumber: true, version: true },
  })

  await tx.orderItem.updateMany({
    where: { id: { in: itemIds }, orderId: source.id },
    data: { orderId: created.id },
  })
  await vincularAlDuenoDelFiado(tx, source)

  // La INSTANCIA de cada promoción movida completa sigue a sus líneas: si se
  // quedara en el origen, el histórico y el guard de reembolso apuntarían a
  // un cheque que ya no tiene esas líneas.
  if (movedPromotionIds.length > 0) {
    await tx.orderPromotion.updateMany({
      where: { id: { in: movedPromotionIds }, orderId: source.id },
      data: { orderId: created.id },
    })
  }

  // (5) Cada descuento y cada cargo se parte con los centavos que CADA PRODUCTO ya tenía (T-S): la parte de la original se queda en su
  // fila y la de la nueva nace como copia de la fila, con la misma aplicación. Nada se recalcula.
  const tasaPb = Object.fromEntries(source.items.map(it => [it.id, Math.round(tasaDelRenglon(it) * 10000)] as const))
  // Lo que le quedaba a cada renglón en el turno de cada %, ANTES de mover: dice hasta cuándo valen los centavos que se le guardan.
  const bases = basesDeLosPorcentajes(source.items, filas)
  const vale = baseDelCargo(source.items, []) // sin descuentos: el total de cada renglón que cobra
  let reduccionQueSale = 0
  // El descuento de UN producto no se parte: su fila, la misma, se va con él o se queda con él (hz:3d4be3d8:D3).
  const conSuProducto = filas.filter(f => movingSet.has(renglonDelEspejo(f) ?? ''))
  await mudarDeCuentaEnTx(tx, conSuProducto, source.id, created.id)
  for (const f of filas) {
    if (renglonDelEspejo(f) !== null) continue
    // La primera vez la fila ES la aplicación: su id, la cuenta donde nació y su cliente (también null) viajan a las dos partes.
    const fila = f.aplicacionId
      ? f
      : { ...f, aplicacionId: f.id, nacioEnOrderId: f.nacioEnOrderId ?? source.id, beneficiarioCustomerId: source.customerId }
    // Un % de toda la cuenta lo sigue llevando lo que se agregue después, en cualquiera de las dos (`esParteDePorcentaje`).
    const crece = seRecalculaComoPorcentajeDeCuenta({ ...f, reparto: null })
    const { queda, sale } = partirDescuento(fila, movingSet, tasaPb, crece ? (bases.get(f.id) ?? null) : null, vale)
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
    // El canje que la original ya tenía de este cupón (registrado antes de separar) pasa a ser el de la aplicación: cobrar la nueva no
    // canjea otra vez. Si la aplicación ya tiene su canje, no se toca.
    const aplicacion = fila.aplicacionId ?? f.id
    if (fila.couponCodeId && !(await tx.couponRedemption.findFirst({ where: { aplicacionId: aplicacion }, select: { id: true } }))) {
      await tx.couponRedemption.updateMany({
        where: { orderId: source.id, couponCodeId: fila.couponCodeId, aplicacionId: null },
        data: { aplicacionId: aplicacion },
      })
    }
    await tx.orderDiscount.update({
      where: { id: f.id },
      data: {
        amount: queda.amount,
        taxReduction: queda.taxReduction,
        // Una lista vacía quiere decir «toda la cuenta»: el % aplicado a ciertos productos que se van todos conserva la suya y no crece.
        appliedToItemIds: queda.appliedToItemIds.length > 0 ? queda.appliedToItemIds : f.appliedToItemIds,
        usoContado: queda.usoContado,
        reparto: comoJson(queda.reparto),
        aplicacionId: queda.aplicacionId,
        nacioEnOrderId: queda.nacioEnOrderId,
        beneficiarioCustomerId: queda.beneficiarioCustomerId,
      },
    })
    // Sin productos de esta fila en lo que se va, no hay parte que crear; la de un % sí, en $0 (sólo se va un combo): lo que llegue después
    // la lleva.
    if (!crece && Object.keys(sale.reparto.renglones).length === 0) continue
    reduccionQueSale += aCentavos(sale.taxReduction)
    // La copia conserva `createdAt`: es el orden en que se aplicaron, y la cascada de dos % va por él.
    const { id: _id, orderId: _orderId, ...copia } = sale
    await tx.orderDiscount.create({
      data: { ...copia, orderId: created.id, reparto: comoJson(sale.reparto) } as Prisma.OrderDiscountUncheckedCreateInput,
    })
  }
  // Un % ya partido cobra lo guardado de los renglones vivos y lo suyo de lo agregado y de lo que cambió de precio; uno fijo, todo lo
  // guardado (`centavosDelCargoPartido`). Los centavos de un renglón en cortesía se parten con él (en un %, si se la quitan, vuelven).
  const vivosDelCargo = new Set(Object.keys(base))
  for (const sc of cargos) {
    const { queda, sale } = partirCargo({ ...sc, aplicacionId: sc.aplicacionId ?? sc.id }, base, movingSet, vivosDelCargo)
    await tx.orderServiceCharge.update({
      where: { id: sc.id },
      data: { amount: queda.amount, renglones: queda.renglones, aplicacionId: queda.aplicacionId },
    })
    const { id: _id, createdAt: _createdAt, orderId: _orderId, ...copia } = sale
    await tx.orderServiceCharge.create({
      data: { ...copia, orderId: created.id } as Prisma.OrderServiceChargeUncheckedCreateInput,
    })
  }
  // IVA aparte: el IVA de lo que se va (menos lo que su parte de descuento le restó) viaja con sus renglones.
  const antesSinPropina = totalSinPropinaDeLaCabecera(source)
  if (source.contratoDePrecio === 'IVA_APARTE') {
    const ivaQueSale = source.items.filter(it => movingSet.has(it.id)).reduce((s, it) => s + aCentavos(it.taxAmount), 0) - reduccionQueSale
    await tx.order.update({
      where: { id: source.id },
      data: { taxAmount: new Prisma.Decimal(aCentavos(source.taxAmount) - ivaQueSale).div(100) },
    })
    await tx.order.update({ where: { id: created.id }, data: { taxAmount: new Prisma.Decimal(ivaQueSale).div(100) } })
  }

  // D3 «D» (Codex r5 #1, r6 #5): con la terminal cobrando, separar dejaría el origen debajo de lo que va a cobrar; lo decide la puerta
  // común, DESPUÉS de los rechazos definitivos de arriba (si fuera antes, la cola esperaría por algo que ya no va a pasar).
  const src = await recalculateOrderTotals(source.id, 0, Number(source.paidAmount || 0), tx, 0, { venueId, antesSinPropina })
  const dst = await recalculateOrderTotals(created.id, 0, 0, tx)

  // (6) La invariante: si algo no cuadra al centavo, no se separa nada.
  await exigirQueLaSeparacionCuadre(tx, source, created.id, cobradoAntes)

  const respuesta: RespuestaDeSeparar = {
    source: { id: source.id, orderNumber: source.orderNumber },
    newOrder: created,
    movedCount: itemIds.length,
    sourceTotals: { total: src.total, version: src.version },
    newTotals: { total: dst.total, version: dst.version },
    movedItemIds: itemIds,
    movedPromotionIds,
  }
  // (7) Un desenlace por llave, con lo de antes (para «Deshacer») y la huella de cada cuenta justo después. Un servicio que ya le habían
  // quitado tampoco vuelve solo en la que sale.
  const retirados = [...(await reglasDeSusSeparacionesEnTx(tx, venueId, source.id))].filter(id =>
    cargos.every(c => c.serviceChargeId !== id),
  )
  const separacion = await tx.separacionDeCuenta.create({
    data: {
      venueId,
      sourceOrderId: source.id,
      newOrderId: created.id,
      newLocalOrderId: llave ?? null,
      movidos: [...movingSet].sort(),
      respuesta: respuesta as unknown as Prisma.InputJsonValue,
      huellaOrigen: await huellaDeLaCuentaEnTx(tx, source.id),
      huellaNueva: await huellaDeLaCuentaEnTx(tx, created.id),
      antes: JSON.parse(
        JSON.stringify({
          cuenta: {
            subtotal: source.subtotal,
            discountAmount: source.discountAmount,
            serviceChargeAmount: source.serviceChargeAmount,
            taxAmount: source.taxAmount,
            total: source.total,
            remainingBalance: source.remainingBalance,
          },
          descuentos: filas,
          cargos,
          retirados,
        }),
      ) as Prisma.InputJsonValue,
    },
    select: { id: true },
  })
  // (8)
  await opciones.dejarHuella?.(tx, { orderId: source.id, separacionId: separacion.id })
  return { ...respuesta, repetida: false }
}

export async function splitOrderItems(
  venueId: string,
  orderId: string,
  itemIds: string[],
  staffId?: string,
  opciones: OpcionesDeSeparar = {},
) {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new BadRequestError('itemIds es requerido')
  }

  const { cola, newLocalOrderId: llave } = opciones
  const fin = await withDeadlockRetry(
    async tx => {
      const separar = () => splitOrderItemsInTransaction(tx, venueId, orderId, itemIds, staffId, opciones)
      return cola && llave
        ? conRechazoEnSuReserva(tx, { venueId, llave, cerrarRechazo: cola.cerrarRechazo }, separar)
        : { hecha: await separar() }
    },
    { etiqueta: 'splitOrderItems', ...ORDER_LOCK_WAIT_BUDGET },
  )
  if ('rechazo' in fin) throw fin.rechazo // ya quedó guardado en su reserva
  const { source, newOrder, movedCount, repetida } = fin.hecha

  // Una repetición devuelve lo que ya pasó: no se audita ni se avisa otra vez.
  if (!repetida) {
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'ORDER_SPLIT',
      entity: 'Order',
      entityId: source.id,
      staffId,
      venueId,
      data: { newOrderId: newOrder.id, newOrderNumber: newOrder.orderNumber, items: movedCount },
    })
    avisarQueCambioLaCuenta(venueId, source.id) // hz:d9cc7052:D2: la mesa pasó a tener otra cuenta y ésta debe menos
  }

  return resultadoDeSeparar(fin.hecha)
}

/**
 * "Dividir por puesto" (Square): arma un cheque por ASIENTO en UNA transacción.
 *
 * 🔴 Por qué una sola transacción y no N llamadas al split normal: si la mesa
 * tiene 8 asientos y la llamada 5 falla, la cuenta queda partida a medias y el
 * mesero no sabe qué cobró. O se parte completa, o no se parte.
 *
 * Reglas:
 * - Las líneas SIN asiento se quedan en la cuenta original (no se inventa dueño).
 * - El asiento más bajo también se queda en la original, para que nunca quede
 *   vacía y para conservar su historial (es "la cuenta de la mesa").
 * - Requiere al menos 2 asientos distintos; si no, no hay nada que dividir.
 */
export async function splitOrderBySeatInTransaction(tx: TxConReintento, venueId: string, orderId: string, staffId?: string) {
  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  // Negocio → Cliente → mesa (`apartarClientesDelFiado`).
  const clientesApartados = await apartarClientesDelFiado(tx, venueId, [orderId])
  try {
    // D25 (Codex r4 #1): el candado de comandas de la cuenta va primero (el orden del armado). Sin él, borrar la cuenta desde el panel
    // podía leer sus comandas, esperar a que esta división terminara y borrar la pieza que ya vivía en la hija.
    await lockTableOrderScope(tx, { venueId, orderIds: [orderId], kdsOrderIds: [orderId] })
  } catch (error) {
    if (error instanceof NotFoundError && error.message === 'Venue not found') throw new NotFoundError('Order not found')
    throw error
  }
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  // Pedidos en línea fase 2: un pedido de tarjeta sin cobrar tiene un total fijo (el de la tarjeta apartada).
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId })
  await assertNotFolioInTx(tx, { venueId, orderIds: [orderId] })
  const source = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      createdAt: true,
      clientCreatedAt: true,
      cobrosPorServicioQuitados: true,
      status: true,
      paymentStatus: true,
      tableId: true,
      covers: true,
      servedById: true,
      type: true,
      paidAmount: true,
      shiftId: true,
      contratoDePrecio: true,
      payLater: true,
      kitchenPendingAt: true,
      customerId: true,
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      originSystem: true,
      // Ficha de barra: el nombre de la cuenta viaja a cada cuenta por asiento («Juan · Asiento 2»).
      customerName: true,
      table: { select: { isTabSlot: true } },
      areaTicketCheckoutSession: { select: { id: true } },
      items: { select: { id: true, seat: true, areaTicketLineId: true, releasedAreaTicketLineId: true } },
      total: true,
      discountAmount: true,
      orderDiscounts: { select: { id: true, ...COLUMNAS_DEL_ESPEJO } },
      serviceCharges: { select: { id: true, isAutomatic: true, aplicacionId: true } },
    },
  })
  if (!source) throw new NotFoundError('Order not found')
  if (source.payLater === true) {
    exigirClientesApartados(clientesApartados, source, 'dividía')
    clienteDelFiado(source) // una cuenta con dos clientes no se divide (FIADO_CON_DOS_CLIENTES)
  }
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; rearmarla aquí cobraría
  // el IVA dos veces (P12). Esos cambios se hacen en el POS externo.
  rechazarSiEsImportada(source)
  await rechazarSiEsCuentaDeTarjetas(tx, orderId, 'divisiones de cuenta')
  if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(source.status)) {
    throw new BadRequestError('La cuenta ya está cerrada')
  }
  // D3 (Codex r4 #1): también con un cobro registrado que la cabecera aún no refleja.
  if (source.paymentStatus === 'PAID' || source.paymentStatus === 'PARTIAL' || (await abonoDeLaCuentaEnTx(tx, venueId, source))) {
    // hz:26a49023:D7: con un abono la cuenta todavía debe; sólo PAID dice «ya pagada». Lo que se rechaza no cambia.
    throw new BadRequestError(source.paymentStatus === 'PAID' ? 'No se puede dividir una cuenta ya pagada' : CUENTA_CON_COBRO_SIN_DIVIDIR)
  }
  // 🔴 R14-1: una cuenta con vales de mostrador no se divide por puesto (mismo guarda que separar).
  rechazarSiLaCuentaTieneVales(source)
  // 🔴 MONEY (auditoría): mismos guards que fusionar — descuentos/canjes/cargos
  // se calcularon sobre la cuenta completa; dividirla cambiaría la base. El de un solo producto, no: se va con él (hz:3d4be3d8:D3).
  if (!sinDescuentosDeCuenta(source)) {
    throw new BadRequestError('Quita los descuentos (o la recompensa) antes de dividir por puesto.')
  }
  if (source.serviceCharges.some(sc => !sc.isAutomatic)) {
    throw new BadRequestError('Quita los cobros por servicio antes de dividir por puesto.')
  }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Un cargo que ya se partió guarda sus centavos por producto: dividir por puesto lo volvería a calcular sobre cada cuenta. Y si lo quitaron,
  // la cuenta del asiento no lo sabría (no trae separación) y se lo pondría otra vez en su primera ronda.
  if (source.serviceCharges.some(sc => sc.aplicacionId != null) || (await reglasDeSusSeparacionesEnTx(tx, venueId, source.id)).size > 0) {
    throw new BadRequestError(
      'Esta cuenta ya se separó con su cobro por servicio: no se puede dividir por puesto. Separa los productos en otra cuenta.',
    )
  }
  // El automático tampoco (hz:bbceb700:D9): cada asiento es de una persona, así que la parte del servicio de los demás no la pagaría nadie.
  if (source.serviceCharges.length > 0) {
    throw new BadRequestError('Esta cuenta trae un cobro por servicio: para dividirla, separa los productos en otra cuenta.')
  }

  // Agrupar por asiento; las líneas sin asiento no se mueven.
  const bySeat = new Map<number, string[]>()
  for (const item of source.items) {
    if (item.seat == null) continue
    const list = bySeat.get(item.seat) ?? []
    list.push(item.id)
    bySeat.set(item.seat, list)
  }

  const seats = [...bySeat.keys()].sort((a, b) => a - b)
  if (seats.length < 2) {
    // Con uno solo no queda nada que dividir: casi siempre, la cola repite una división que ya entró (hz:dcc82294:D6).
    throw new BadRequestError(
      'Se necesitan al menos dos asientos con productos para dividir por puesto',
      seats.length === 1 ? CUENTA_YA_POR_PUESTO : undefined,
    )
  }

  // El asiento más bajo se queda en la cuenta original.
  const seatsToMove = seats.slice(1)

  const movedItemIds: string[] = []
  const results: Array<{ id: string; orderNumber: string; seat: number }> = []
  // D30: cada cuenta por asiento toma SU PROPIO folio de la base (no se manda `orderNumber`); el asiento va en `customerName`.
  // Antes era `<tronco>-S<asiento>`, y la TPV (desde 2.9.1) nombra la foto de verificación con las últimas 8 cifras del folio SIN
  // letras: `ORD-0000000000001-S2` daba `00000012`, las mismas que la orden 12 (auditoría de apps viejas, 18-nov).
  const nombreDeLaCuenta = nombreDeFicha(source)
  const cobrosPorServicioQuitados = await cobrosQueNoVuelvenEnTx(tx, venueId, source)
  for (const seat of seatsToMove) {
    const itemIds = bySeat.get(seat) as string[]
    const newOrder = await tx.order.create({
      data: {
        venueId,
        ...horaRealHeredada(source.clientCreatedAt),
        // 🔴 Mismo criterio que separar cheque: el turno se HEREDA del origen (es la misma
        // comida), nunca se resuelve «el turno abierto ahora» — dividir por puesto a caballo
        // de un cambio de turno partiría una sola mesa entre dos cortes.
        shiftId: source.shiftId,
        tableId: source.tableId,
        // Un cheque POR ASIENTO es de UNA persona: heredar los covers de la
        // mesa inflaría el conteo y dispararía cargos automáticos por grupo.
        covers: 1,
        divididaDeId: source.id,
        cobrosPorServicioQuitados,
        customerName: nombreDeLaCuenta ? `${nombreDeLaCuenta} · Asiento ${seat}` : `Asiento ${seat}`,
        servedById: source.servedById,
        type: source.type,
        status: 'PENDING',
        paymentStatus: 'PENDING',
        kitchenStatus: 'PENDING',
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        total: 0,
        version: 1,
        // Dividir por puesto no cambia el precio que el cliente ya vio: cada
        // cheque por asiento hereda el mismo contrato del origen.
        contratoDePrecio: source.contratoDePrecio,
        // La marca «Pagar después» se hereda (`shared/porCobrar.ts`).
        payLater: source.payLater,
        // D25: la marca de cocina sigue a los renglones (mismo criterio que separar cheque).
        kitchenPendingAt: source.kitchenPendingAt ? new Date() : null,
        ...clienteDeLaParteSeparada(source),
      },
      select: { id: true, orderNumber: true },
    })
    await tx.orderItem.updateMany({
      where: { id: { in: itemIds }, orderId: source.id },
      data: { orderId: newOrder.id },
    })
    const conSuProducto = source.orderDiscounts.filter(f => itemIds.includes(renglonDelEspejo(f) ?? ''))
    await mudarDeCuentaEnTx(tx, conSuProducto, source.id, newOrder.id)
    movedItemIds.push(...itemIds)
    results.push({ id: newOrder.id, orderNumber: newOrder.orderNumber, seat })
  }

  await vincularAlDuenoDelFiado(tx, source)

  // 🔴 Recalcular DENTRO de la tx (auditoría): un crash después del commit y
  // antes del recálculo dejaría el origen sobre-cobrando los asientos movidos.
  // D3 «D»: igual que separar, la puerta común en el origen y después de los rechazos definitivos.
  const src = await recalculateOrderTotals(source.id, 0, Number(source.paidAmount || 0), tx, 0, { venueId })
  const totalsPerSeat = []
  for (const r of results) {
    const t = await recalculateOrderTotals(r.id, 0, 0, tx)
    totalsPerSeat.push({ id: r.id, orderNumber: r.orderNumber, seat: r.seat, total: t.total })
  }
  // 🔴 DINERO (hz:3d4be3d8:D3): si un descuento ya vale más que su producto (le bajaron las piezas), su cuenta se queda en $0 y lo que sobra,
  // que antes absorbían los demás puestos, se les cobraría. Sin filas de descuento no se mira, como siempre.
  const suma = [src, ...totalsPerSeat].reduce((s, c) => s + aCentavos(c.total), 0)
  if (source.orderDiscounts.length > 0 && suma !== aCentavos(source.total)) {
    throw new BadRequestError(
      'Esta cuenta no se puede dividir por puesto: sus importes no cuadran al centavo y no se movió nada. Pide a un gerente que revise la cuenta.',
      'SEPARAR_NO_CUADRA',
    )
  }
  return { source, seats, seatsToMove, results: totalsPerSeat, sourceTotals: src, movedItemIds }
}

export async function splitOrderBySeat(venueId: string, orderId: string, staffId?: string) {
  const created = await withDeadlockRetry(tx => splitOrderBySeatInTransaction(tx, venueId, orderId, staffId), {
    etiqueta: 'splitOrderBySeat',
    ...ORDER_LOCK_WAIT_BUDGET,
  })

  const createdTotals = created.results
  const sourceTotals = created.sourceTotals

  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'ORDER_SPLIT_BY_SEAT',
    entity: 'Order',
    entityId: created.source.id,
    staffId,
    venueId,
    data: { seats: created.seatsToMove, created: created.results.length },
  })
  avisarQueCambioLaCuenta(venueId, created.source.id) // hz:d9cc7052:D2, igual que separar

  return {
    source: { id: created.source.id, orderNumber: created.source.orderNumber, total: sourceTotals.total, seat: created.seats[0] },
    created: createdTotals,
  }
}

/**
 * "Fusionar cuentas" (Square's merge): vuelca TODOS los artículos de una cuenta
 * en otra y cierra la de origen. Es lo que se necesita cuando dos mesas se
 * juntan, y es el INVERSO de dividir — sin esto, una división por error solo se
 * deshace anulando cheques y recapturando todo.
 *
 * 🔴 MONEY — por qué se RECHAZA en vez de "resolver" solo:
 * Si el origen trae descuentos de orden, cobros por servicio manuales o un canje
 * de puntos, esos montos se calcularon sobre SU base. Al fusionar, la base cambia:
 * un 10% sobre $200 no es el mismo dinero que un 10% sobre $500. Arrastrarlos
 * cambiaría el cobro en silencio, y descartarlos regalaría (o cobraría de más).
 * Se pide quitarlos primero, con el motivo explícito. Los cobros AUTOMÁTICOS por
 * comensales se re-aplican solos en el destino, así que esos no estorban.
 *
 * La excepción son las partes de una cuenta separada (T-S): ya son centavos de cada producto, así que se juntan con ellos
 * (`fundirPartesEnTx`) y, con `deshacerSeparacion`, vuelve la cuenta de antes (`reponerLoDeAntesEnTx`). Y el descuento de un solo producto,
 * que no depende de la cuenta: su fila pasa entera con él (hz:3d4be3d8:D3).
 */
export async function mergeOrdersInTransaction(
  tx: TxConReintento,
  venueId: string,
  targetOrderId: string,
  sourceOrderId: string,
  staffId?: string,
  /**
   * Rutas de unir del POS (y su cola) y de la TPV: `porCuenta` = el cliente une cuenta por cuenta (`rechazarUnionDePosViejo`);
   * `esperado` (Ola 4) = dónde vio el destino y el origen (`exigirLugarEsperado`); `deshacerSeparacion` = la pareja exacta que se separó.
   */
  unir?: PedidoDeUnir,
) {
  if (targetOrderId === sourceOrderId) {
    throw new BadRequestError('No se puede fusionar una cuenta consigo misma')
  }

  // Ola 4: dónde vio el POS el destino y el origen (`exigirLugarEsperado`).
  const esperados = unir?.esperado
    ? [{ orderId: targetOrderId, tableId: unir.esperado.destino.tableId }, ...unir.esperado.origenes]
    : undefined
  // Negocio → Cliente → mesa (`apartarClientesDelFiado`): la cuenta que queda recibe el vínculo del fiado.
  const clientesApartados = await apartarClientesDelFiado(tx, venueId, [targetOrderId, sourceOrderId])
  let scope: Awaited<ReturnType<typeof lockTableOrderScope>>
  try {
    // D25: los candados de comandas van antes que los de las cuentas (el orden del armado): las comandas del origen pasan al destino.
    // D3 (hz:381780f0): TODOS los que pedirá `ponerComandasConSuCuenta` (el destino y las cuentas ligadas al origen), de entrada y en
    // orden; pedir el del destino a media transacción se interbloqueaba con anular el destino a la vez.
    const kdsOrderIds = [targetOrderId, ...(await cuentasDeSusComandas(tx, venueId, sourceOrderId))]
    scope = await lockTableOrderScope(tx, { venueId, orderIds: [targetOrderId, sourceOrderId], kdsOrderIds })
  } catch (error) {
    // «Deshacer» que esperó mientras la cobraban: igual que abajo, la pareja se contesta antes que el lugar.
    if (unir?.deshacerSeparacion && error instanceof OrderTableTopologyChanged) {
      await laParejaSeparadaEnTx(tx, venueId, targetOrderId, sourceOrderId)
    }
    // Ola 5: con `esperado`, la cuenta que desapareció o cambió de mesa mientras se tomaban los candados ⇒ ORDER_MOVED definitivo.
    if (esperados) await juzgarFalloDelCandado(tx, venueId, esperados, error)
    // Failed topology discovery performs no mutation; identify the original missing-side DTO.
    if (error instanceof NotFoundError) {
      const existingTarget = await tx.order.findFirst({ where: { id: targetOrderId, venueId }, select: { id: true } })
      if (!existingTarget) throw new NotFoundError('Cuenta destino no encontrada')
      const existingSource = await tx.order.findFirst({ where: { id: sourceOrderId, venueId }, select: { id: true } })
      if (!existingSource) throw new NotFoundError('Cuenta origen no encontrada')
    }
    throw error
  }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // «Deshacer»: la pareja se contesta antes que el lugar o una cuenta ya cancelada (ya se deshizo, o una de las dos ya se cobró o se cerró).
  const separacion = unir?.deshacerSeparacion ? await laParejaSeparadaEnTx(tx, venueId, targetOrderId, sourceOrderId) : null
  // Ola 4: bajo ese mismo candado y antes de escribir, el destino y el origen siguen vivos donde el POS los vio (409 ORDER_MOVED).
  if (esperados) await exigirLugarEsperado(tx, venueId, esperados)
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId: targetOrderId, additionalOrderIds: [sourceOrderId] })
  // Pedidos en línea fase 2: juntar cambia el dinero de las dos cuentas; ninguna puede ser un pedido de tarjeta sin cobrar.
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId: targetOrderId })
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId: sourceOrderId })
  await assertNotFolioInTx(tx, { venueId, orderIds: [targetOrderId, sourceOrderId] })
  // D662 parte 2 (v3): juntar cancela la cuenta origen; si era un pedido de «Mi equipo» por aceptar, una persona lo contestó (no pasa
  // por `devolverCanjesDeVentaAnuladaEnTx`). Si la fusión falla, la transacción revierte también esto.
  await sellarToqueDePersonaAlAnularEnTx(tx, { venueId, orderId: sourceOrderId })
  // R14-1: lo que dice si un lado es cuenta con vales (su sesión, o un renglón de vale de una cuenta ya dividida antes).
  const valesDeLaCuenta = {
    areaTicketCheckoutSession: { select: { id: true } },
    items: {
      // D1: el renglón de un vale revendido (procedencia) también hace a la cuenta «con vales».
      where: { OR: [{ areaTicketLineId: { not: null } }, { releasedAreaTicketLineId: { not: null } }] as Prisma.OrderItemWhereInput[] },
      select: { areaTicketLineId: true, releasedAreaTicketLineId: true },
      take: 1,
    },
  } as const
  const [target, source] = await Promise.all([
    tx.order.findFirst({
      where: { id: targetOrderId, venueId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentStatus: true,
        paidAmount: true,
        tipAmount: true,
        tableId: true,
        total: true,
        // D3 (Codex r7 #1): el total del destino ANTES de juntar, para la puerta.
        subtotal: true,
        discountAmount: true,
        serviceChargeAmount: true,
        contratoDePrecio: true,
        taxAmount: true,
        covers: true,
        cobrosPorServicioQuitados: true,
        orderDiscounts: { select: COLUMNAS_DEL_ESPEJO, take: TOPE_DE_FILAS_AL_SEPARAR },
        serviceCharges: { select: { serviceChargeId: true }, take: TOPE_DE_FILAS_AL_SEPARAR },
        ...valesDeLaCuenta,
      },
    }),
    tx.order.findFirst({
      where: { id: sourceOrderId, venueId },
      select: {
        id: true,
        orderNumber: true,
        total: true,
        status: true,
        paymentStatus: true,
        tableId: true,
        customerName: true,
        table: { select: { isTabSlot: true } },
        _count: { select: { items: true } },
        subtotal: true,
        discountAmount: true,
        orderDiscounts: { select: { id: true, discountId: true, name: true, ...COLUMNAS_DEL_ESPEJO }, take: TOPE_DE_FILAS_AL_SEPARAR },
        serviceCharges: {
          select: { id: true, serviceChargeId: true, isAutomatic: true, aplicacionId: true },
          take: TOPE_DE_FILAS_AL_SEPARAR,
        },
        covers: true,
        cobrosPorServicioQuitados: true,
        ...valesDeLaCuenta,
      },
    }),
  ])
  if (!target) throw new NotFoundError('Cuenta destino no encontrada')
  const validatedTargetId = target.id
  if (!source) throw new NotFoundError('Cuenta origen no encontrada')
  if (unir) await rechazarUnionDePosViejo(tx, source, unir.porCuenta)

  for (const [order, label] of [
    [target, 'destino'],
    [source, 'origen'],
  ] as const) {
    if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(order.status)) {
      throw new BadRequestError(`La cuenta ${label} ya está cerrada`)
    }
    // D3 (Codex r4 #1): también con un cobro registrado que la cabecera aún no refleja (las dos, bajo el candado de arriba).
    if (order.paymentStatus === 'PAID' || order.paymentStatus === 'PARTIAL' || (await abonoDeLaCuentaEnTx(tx, venueId, order))) {
      if (separacion) throw new ConflictError(SEPARACION_CON_ABONO, 'SEPARACION_COBRADA')
      throw new BadRequestError(`La cuenta ${label} ya tiene pagos; no se puede fusionar. Cobra lo que falte de cada una por separado.`)
    }
  }
  // 🔴 R14-1 (founder, 17-oct): ni la venta de vales se junta en otra (su sesión quedaba huérfana y sus renglones fuera de su vale) ni
  // otra cuenta se junta en ella (decisión de esta ronda: la sesión y su saldo lo soportarían, pero la cuenta con vales no se junta).
  rechazarSiLaCuentaTieneVales(target, source)

  if (separacion) await exigirQueNadaCambioEnTx(tx, venueId, separacion)
  if (source._count.items === 0) {
    throw new BadRequestError('La cuenta origen no tiene productos')
  }
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una sola vez: con la cuenta tomada (`FOR UPDATE`) nadie le inserta un descuento ni un cargo a media unión (su llave foránea espera).
  const conPartes = [...source.orderDiscounts, ...source.serviceCharges].some(f => f.aplicacionId)
  if (!separacion && !conPartes) {
    if (!sinDescuentosDeCuenta(source)) {
      throw new BadRequestError(
        'Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.',
      )
    }
    if (source.serviceCharges.some(sc => !sc.isAutomatic)) {
      throw new BadRequestError('Quita los cobros por servicio de la cuenta origen antes de fusionarla.')
    }
  }
  // 🔴 DINERO (hz:3d4be3d8:D3): la cuenta que rebaja más de lo que vale está en $0; junta, lo que le sobra se lo quitaría a la otra. Sólo con
  // descuentos de producto en alguna de las dos; el % y los cargos del destino sí se recalculan sobre lo que llega, como siempre.
  if (!separacion && [...target.orderDiscounts, ...source.orderDiscounts].some(f => renglonDelEspejo(f) !== null)) {
    for (const [order, label] of [
      [target, 'destino'],
      [source, 'origen'],
    ] as const) {
      if (order.discountAmount.gt(order.subtotal)) {
        throw new BadRequestError(
          `Quita los descuentos de la cuenta ${label} antes de fusionarla: rebajan más de lo que valen sus productos.`,
        )
      }
    }
  }
  const partes = !separacion && conPartes ? await partesQueSeJuntanEnTx(tx, venueId, target.id, source.id) : null

  const { recalculateOrderTotals } = await import('./comp-item.mobile.service')
  const freshSource = await tx.order.findFirst({
    where: {
      id: source.id,
      venueId,
      status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
      paymentStatus: { notIn: ['PAID', 'PARTIAL'] },
    },
    select: {
      id: true,
      specialRequests: true,
      contratoDePrecio: true,
      payLater: true,
      customerId: true,
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      originSystem: true,
      source: true,
      posRawData: true,
      taxAmount: true,
      kitchenPendingAt: true,
      rondaTardiaDeId: true,
      rondaTardiaAparato: true,
      _count: { select: { items: true } },
    },
  })
  const freshTarget = await tx.order.findFirst({
    where: {
      id: target.id,
      venueId,
      status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
      paymentStatus: { notIn: ['PAID', 'PARTIAL'] },
    },
    select: {
      id: true,
      specialRequests: true,
      contratoDePrecio: true,
      payLater: true,
      paidAmount: true,
      customerId: true,
      orderCustomers: { select: { customerId: true, isPrimary: true } },
      originSystem: true,
      source: true,
      posRawData: true,
      rondaTardiaDeId: true,
    },
  })
  if (!freshSource || !freshTarget) {
    throw new BadRequestError('La cuenta cambió mientras se fusionaba — vuelve a intentar')
  }
  // R11 (Codex r5): la cabecera de una importada manda y sus renglones traen el IVA dentro y por pieza; fusionarla (en
  // cualquiera de los dos lados) rearmaría su dinero aquí y cobraría el IVA dos veces (P12). Se junta en el POS externo.
  // Rappi primero: su mensaje dice qué hacer («cancélalo en la app de Rappi»); el candado general de plataforma va después.
  rechazarCancelacionLocalDeRappi(freshSource)
  rechazarCancelacionLocalDeRappi(freshTarget)
  rechazarSiEsImportada(freshSource)
  rechazarSiEsImportada(freshTarget)
  await rechazarSiEsCuentaDeTarjetas(tx, sourceOrderId, 'uniones con otra cuenta')
  await rechazarSiEsCuentaDeTarjetas(tx, targetOrderId, 'uniones con otra cuenta')
  if (freshSource._count.items === 0) {
    throw new BadRequestError('La cuenta origen no tiene productos')
  }
  // 🔴 Un fiado no se pierde al juntar (hz:01185fe7:D2): la cuenta que queda, si es fiado, queda a nombre de su cliente y con
  // su vínculo. Si una de las dos es fiado y son de clientes DISTINTOS no se juntan, en cualquier sentido (founder 27-oct,
  // «a»): la deuda de Ana no se vuelve de Bruno, ni la cuenta de Bruno se suma a la deuda de Ana.
  const hayFiado = freshSource.payLater === true || freshTarget.payLater === true
  let duenoQueQueda: string | null = null
  if (hayFiado) {
    exigirUnSoloCliente(freshSource)
    exigirUnSoloCliente(freshTarget)
    for (const lado of [freshSource, freshTarget]) if (lado.payLater === true) exigirClientesApartados(clientesApartados, lado, 'juntaba')
    const duenoDelOrigen = duenoDeLaCuenta(freshSource)
    const duenoDelDestino = duenoDeLaCuenta(freshTarget)
    if (duenoDelOrigen && duenoDelDestino && duenoDelOrigen !== duenoDelDestino) {
      throw new BadRequestError(
        'Una de estas cuentas es un «Pagar después» y son de clientes distintos: no se pueden juntar. Cóbralas por separado.',
        'MERGE_FIADO_DE_OTRO_CLIENTE',
      )
    }
    duenoQueQueda = duenoDelDestino ?? duenoDelOrigen
    // El vínculo se escribe con el cliente apartado; si no lo está (cambió en medio), se reintenta.
    if (duenoQueQueda && !clientesApartados.has(duenoQueQueda)) {
      throw new ConflictError('La cuenta cambió de cliente mientras se juntaba — vuelve a intentar', 'VERSION_CONFLICT')
    }
  }
  // Fusionar CANCELA el origen: un cobro de terminal sin desenlace acreditado sobre él aterrizaría en una orden
  // cancelada. Mismo 409 que `cancelOrder`, con `orderId` aditivo para decir cuál cuenta lo tiene. El DESTINO no se
  // bloquea (decisión G3): sumarle renglones no crea sobrepago.
  await assertNoLiveTerminalCharge(
    tx,
    { venueId, orderId: source.id },
    {
      mensaje: 'La cuenta origen tiene un cobro en curso en la terminal. Cancela o espera el resultado del cobro antes de fusionarla.',
      detallesExtra: { orderId: source.id },
    },
  )

  const movedItemIds: string[] = [],
    promotionIds = new Set<string>(),
    deletedChargeIds: string[] = []
  let cursor: string | undefined
  for (;;) {
    const page = await tx.orderItem.findMany({
      where: { orderId: source.id },
      select: { id: true, orderPromotionId: true },
      orderBy: { id: 'asc' },
      take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    for (const item of page) {
      movedItemIds.push(item.id)
      if (item.orderPromotionId) promotionIds.add(item.orderPromotionId)
    }
    if (page.length < 100) break
    cursor = page[page.length - 1].id
  }
  cursor = undefined
  for (;;) {
    const page: { id: string }[] = await tx.orderServiceCharge.findMany({
      where: { orderId: source.id },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    deletedChargeIds.push(...page.map(charge => charge.id))
    if (page.length < 100) break
    cursor = page[page.length - 1].id
  }
  async function targetChargeAmounts() {
    const amounts = new Map<string, Prisma.Decimal>()
    let chargeCursor: string | undefined
    for (;;) {
      const page = await tx.orderServiceCharge.findMany({
        where: { orderId: validatedTargetId },
        select: { id: true, amount: true },
        orderBy: { id: 'asc' },
        take: 100,
        ...(chargeCursor ? { cursor: { id: chargeCursor }, skip: 1 } : {}),
      })
      for (const charge of page) amounts.set(charge.id, charge.amount)
      if (page.length < 100) return amounts
      chargeCursor = page[page.length - 1].id
    }
  }
  const priorTargetCharges = await targetChargeAmounts()
  if (partes) await fundirPartesEnTx(tx, target.id, partes)
  // D25: primero lo del origen que está en comandas ajenas vuelve a las suyas (una cuenta ya dividida antes, Codex r1 #5); después de
  // mover los renglones, sus comandas pendientes pasan al destino, que es donde viven ahora (el origen se cancela abajo).
  await ponerComandasConSuCuenta(tx, venueId, source.id)
  await tx.orderItem.updateMany({
    where: { orderId: source.id },
    data: { orderId: target.id },
  })
  await ponerComandasConSuCuenta(tx, venueId, source.id)
  // Y el descuento de cada producto se va con él; al deshacer lo regresa `reponerLoDeAntesEnTx`.
  const conSuProducto = separacion ? [] : source.orderDiscounts.filter(f => renglonDelEspejo(f) !== null)
  await noRebajarDosVecesEnTx(tx, target.id, conSuProducto)
  await mudarDeCuentaEnTx(tx, conSuProducto, source.id, target.id)
  // La INSTANCIA de cada combo sigue a sus productos, como al separar: si se quedaba en el origen cancelado, «Quitar combo» no la
  // encontraba en la cuenta que queda. La que el destino ya tiene (una ronda repetida) se queda: es única por cuenta.
  if (promotionIds.size > 0) {
    const yaEsta = await tx.orderPromotion.findMany({ where: { orderId: target.id }, select: { instanceId: true }, take: 2000 })
    await tx.orderPromotion.updateMany({
      where: { id: { in: [...promotionIds] }, orderId: source.id, instanceId: { notIn: yaEsta.map(p => p.instanceId) } },
      data: { orderId: target.id },
    })
  }
  // El automático del origen pasa al destino con su valor (hz:bbceb700:D9: juntar una mesa de 8 con una de 2 lo perdía), salvo que el destino
  // ya lo traiga o ahí se lo hayan quitado. Las partes de un cargo separado ya pasaron (`fundirPartesEnTx`); lo demás se va con el origen.
  const cargosQuePasan = separacion
    ? []
    : source.serviceCharges.filter(
        c =>
          seRetiraSolo(c) &&
          c.serviceChargeId != null &&
          !target.cobrosPorServicioQuitados.includes(c.serviceChargeId) &&
          target.serviceCharges.every(t => t.serviceChargeId !== c.serviceChargeId),
      )
  if (cargosQuePasan.length > 0) {
    await tx.orderServiceCharge.updateMany({ where: { id: { in: cargosQuePasan.map(c => c.id) } }, data: { orderId: target.id } })
  }
  await tx.orderServiceCharge.deleteMany({ where: { orderId: source.id } })
  // hz:dfe25992:D22: cuántos hay en la mesa. «Deshacer» no junta a nadie: es la misma cuenta.
  if (!separacion) await juntarCuantosSonEnTx(tx, venueId, target.id, source.id)

  // Codex r5 #3: el IVA aparte del origen viaja con sus renglones; el origen cancelado queda fiscalmente no cobrable. Sólo el
  // positivo: un negativo viejo (el motor de antes de D16) no le baja la deuda al destino.
  const impuestoDelOrigen = Prisma.Decimal.max(0, new Prisma.Decimal(freshSource.taxAmount))

  // El destino se queda con el contrato COMBINADO (spec v5, `combinarContratos`): si origen y
  // destino coinciden, se conserva; si difieren, pasa a DESCONOCIDO — la fusión NUNCA se
  // bloquea por esto. Las notas de cocina del origen, de paso, NO se pierden: se anexan.
  await tx.order.update({
    where: { id: target.id },
    data: {
      contratoDePrecio: combinarContratos(freshTarget.contratoDePrecio, freshSource.contratoDePrecio),
      cobrosPorServicioQuitados: [...new Set([...target.cobrosPorServicioQuitados, ...source.cobrosPorServicioQuitados])],
      // Con el cargo del grupo grande va su número de personas: con el del destino, la siguiente ronda se lo quitaría.
      ...(cargosQuePasan.length > 0
        ? { covers: (target.covers ?? source.covers) === null ? null : Math.max(target.covers ?? 0, source.covers ?? 0) }
        : {}),
      // Si una de las dos era fiado, lo que queda es fiado: la deuda no se esconde al juntar (`shared/porCobrar.ts`).
      payLater: combinarPayLater(freshTarget.payLater, freshSource.payLater),
      ...(duenoQueQueda && !freshTarget.customerId ? { customerId: duenoQueQueda } : {}),
      ...(impuestoDelOrigen.gt(0) ? { taxAmount: { increment: impuestoDelOrigen } } : {}),
      // D25: lo del origen que estaba por llegar a la pantalla de cocina lo arma ahora el barrido del destino (hora de ahora: ver separar).
      ...(freshSource.kitchenPendingAt ? { kitchenPendingAt: new Date() } : {}),
      ...(freshSource.specialRequests?.trim()
        ? { specialRequests: [freshTarget.specialRequests, freshSource.specialRequests].filter(Boolean).join(' · ') }
        : {}),
    },
  })

  if (duenoQueQueda) {
    const destinoTienePrimario = freshTarget.orderCustomers.some(c => c.isPrimary)
    const otrosDelOrigen = freshSource.payLater === true ? freshSource.orderCustomers.map(c => c.customerId) : []
    await tx.orderCustomer.createMany({
      data: [
        { orderId: target.id, customerId: duenoQueQueda, isPrimary: !destinoTienePrimario },
        ...[...new Set(otrosDelOrigen)]
          .filter(id => id !== duenoQueQueda)
          .map(customerId => ({ orderId: target.id, customerId, isPrimary: false })),
      ],
      skipDuplicates: true,
    })
  }

  // D7 (hz:033d44ca:D7, Codex r2 #1): el origen es la cuenta aparte de una ronda tardía. Lo que su aparato todavía mande para la
  // cuenta cobrada (su cobro sin red, otra ronda) debe seguir a sus productos: el vínculo pasa al destino, si éste no trae uno propio.
  // Primero se suelta del origen (la pareja es única). El origen todavía debe, así que nada cuelga de él en la cadena.
  if (freshSource.rondaTardiaDeId && !freshTarget.rondaTardiaDeId) {
    await tx.order.update({ where: { id: source.id }, data: { rondaTardiaDeId: null, rondaTardiaAparato: null } })
    await tx.order.update({
      where: { id: target.id },
      data: { rondaTardiaDeId: freshSource.rondaTardiaDeId, rondaTardiaAparato: freshSource.rondaTardiaAparato },
    })
  }

  const removedSource = await tx.order.update({
    where: { id: source.id },
    data: {
      status: 'CANCELLED',
      // hz:e9a77248:D5: la marca de que es una cuenta UNIDA, no una cancelación (el panel y el MCP la dejan fuera de «Cancelados»).
      // El texto se queda: las apps lo enseñan.
      mergedIntoOrderId: target.id,
      specialRequests: `Fusionada en ${target.orderNumber}`,
      subtotal: 0,
      discountAmount: 0,
      serviceChargeAmount: 0,
      taxAmount: 0,
      total: 0,
      // Los escritores con CAS de versión (anular, descontar, rondas) se enteran de que el origen cambió.
      version: { increment: 1 },
    },
    select: { tableId: true },
  })

  const chargeCapture: AutomaticServiceChargeCapture = { createdIds: [], deletedIds: [], recalculatedIds: [] }
  let finalTotals: { total: number; version: number }
  if (separacion) {
    finalTotals = await reponerLoDeAntesEnTx(tx, separacion)
  } else {
    const totals = await recalculateOrderTotals(target.id, 0, Number(freshTarget.paidAmount || 0), tx)
    const { syncAutomaticServiceChargesInTransaction } = await import('./service-charge.mobile.service')
    finalTotals = (await syncAutomaticServiceChargesInTransaction(tx, venueId, target.id, chargeCapture, false)) ?? totals
  }
  // D3 «D» (Codex r7 #1): UNA comparación del total FINAL del destino contra el de antes de juntar (sin propina), no contra el
  // intermedio: si baja con la terminal cobrándolo, espera; si sube (un cargo automático viejo que se va), entra.
  await alBajarElTotalEnTx(tx, {
    venueId,
    orderId: target.id,
    cabecera: target,
    antesSinPropina: totalSinPropinaDeLaCabecera(target),
    nuevoSinPropina: finalTotals.total,
  })
  const currentTargetCharges = await targetChargeAmounts()
  for (const [id, amount] of currentTargetCharges) {
    const prior = priorTargetCharges.get(id)
    if (prior && !prior.equals(amount)) chargeCapture.recalculatedIds.push(id)
  }
  const { reconcileTableAfterOrderRemovedInTransaction } = await import('../tpv/table.tpv.service')
  const boundTable = scope.tables.find(table => table.currentOrderId === source.id)
  const reconciled = await reconcileTableAfterOrderRemovedInTransaction(tx, scope, source.id)
  // Shared legacy treats a found pointer as true even if its sibling remains occupied.
  const tableFreed = boundTable ? true : reconciled.tableFreed
  const ownTable = reconciled.tables.find(table => table.id === removedSource.tableId)
  const tpvTableFreed = Boolean(ownTable?.status === 'AVAILABLE' && ownTable.currentOrderId === null)
  const itemsCount = freshSource._count.items
  const affectedRefs: HttpEnvelope['affectedRefs'] = [
    { kind: 'Order', id: source.id },
    { kind: 'Order', id: target.id },
    ...movedItemIds.map(id => ({ kind: 'OrderItem' as const, id })),
    ...[...promotionIds].map(id => ({ kind: 'OrderPromotion' as const, id })),
    ...[...new Set([...deletedChargeIds, ...chargeCapture.createdIds, ...chargeCapture.deletedIds, ...chargeCapture.recalculatedIds])].map(
      id => ({ kind: 'OrderServiceCharge' as const, id }),
    ),
    ...reconciled.tables.map(table => ({ kind: 'Table' as const, id: table.id })),
  ]
  return {
    data: {
      target: { id: target.id, orderNumber: target.orderNumber, total: finalTotals.total, version: finalTotals.version },
      merged: { id: source.id, orderNumber: source.orderNumber, items: itemsCount },
      tableFreed,
    },
    source,
    target,
    itemsCount,
    tables: reconciled.tables,
    hadBoundTable: Boolean(boundTable),
    tpvTableFreed,
    affectedRefs,
    separacionId: separacion?.id,
  }
}

export async function publishMergedOrders(
  venueId: string,
  result: Awaited<ReturnType<typeof mergeOrdersInTransaction>>,
  staffId?: string,
  motivo?: string,
): Promise<void> {
  const { source, target, itemsCount } = result
  // D2 (Codex r4 #3): la cuenta destino cambió de total (productos y quizá el cargo por comensales); la de origen avisa abajo.
  avisarQueCambioLaCuenta(venueId, target.id)
  const { onOrderCancelled } = await import('@/services/referrals/referralRefund.service')
  await onOrderCancelled({ orderId: source.id, venueId })
  await avisarOrdenCancelada(venueId, source.id, 'CANCELLED')
  // The old fallback reconciliation also published its captured final table status.
  if (!result.hadBoundTable) {
    const broadcastingService = socketManager.getBroadcastingService()
    for (const table of result.tables) {
      logger.info(`✅ [TABLE SERVICE] Table ${table.number} reconciled after order removal`)
      if (broadcastingService)
        broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
          tableId: table.id,
          tableNumber: table.number,
          status: table.status,
          orderId: table.currentOrderId,
          orderNumber: null,
          covers: null,
          waiter: null,
        })
    }
  }
  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'ORDERS_MERGED',
    entity: 'Order',
    entityId: target.id,
    staffId,
    venueId,
    data: {
      sourceOrderId: source.id,
      sourceOrderNumber: source.orderNumber,
      items: itemsCount,
      ...(result.separacionId ? { deshacerSeparacion: true, separacionId: result.separacionId } : {}),
      ...(motivo ? { motivo } : {}),
    },
  })
}

/**
 * `motivo`: por qué se juntaron sin que nadie lo pidiera (`juntarLoQueNoVioElCobro`), para la bitácora. `dentroDeLaTx`: lo que tiene que
 * quedar escrito junto con la unión (recibe cómo estaban las dos cuentas bajo su candado); si falla, no se juntan.
 */
export async function mergeOrders(
  venueId: string,
  targetOrderId: string,
  sourceOrderId: string,
  staffId?: string,
  unir?: PedidoDeUnir,
  motivo?: string,
  dentroDeLaTx?: (tx: TxConReintento, union: Awaited<ReturnType<typeof mergeOrdersInTransaction>>) => Promise<unknown>,
) {
  const result = await withDeadlockRetry(
    tx =>
      mergeOrdersInTransaction(tx, venueId, targetOrderId, sourceOrderId, staffId, unir).then(async union => {
        await dentroDeLaTx?.(tx, union)
        return union
      }),
    { etiqueta: 'mergeOrders', ...ORDER_LOCK_WAIT_BUDGET },
  )
  await publishMergedOrders(venueId, result, staffId, motivo)
  return result.data
}

// MARK: - Cash Payment Types

export interface CashPaymentInput {
  /**
   * Huella del reducer offline: corre DENTRO de la transacción que crea el `Payment` (plan
   * 2026-10-13-sync-retoma-por-llave). Si lanza, el cobro entero se revierte.
   */
  dentroDeLaTx?: (tx: TxConReintento, cobro: { orderId: string; paymentId: string }) => Promise<void>
  amount: number // cents
  tip?: number // cents
  staffId?: string
  /**
   * D13 (server-owned): la sesión del token. Con un vendedor dado de baja, el cobro de una cuenta suya queda a su nombre y el de
   * la cola a nombre de esta sesión. Sin ella (reducer, D20), como hoy.
   */
  sesionStaffId?: string
  // 🛡️ Idempotencia (patrón Stripe/Square/Toast): UUID generado UNA vez por
  // intento de cobro en el cliente y reenviado en CADA reintento. Sin esto, un
  // pago PARCIAL/dividido re-encolado offline crea un SEGUNDO Payment (doble
  // ingreso). El fast path (payment.tpv.service.ts) ya usa este patrón.
  idempotencyKey?: string
  /**
   * Cómo pagó realmente el cliente. Default CASH — los clientes viejos no lo
   * mandan y su comportamiento no cambia (ADITIVO).
   *
   * Existe porque el mesero a veces cobra por fuera de Avoqado: con una
   * terminal que no es nuestra, o con la nuestra cuando su SIM 4G aún no
   * reporta. Antes su única opción era marcarlo como efectivo, y eso rompía
   * el arqueo: el corte pedía dinero que no estaba en el cajón
   * (cashCloseout filtra por method=CASH).
   */
  method?: 'CASH' | 'CREDIT_CARD' | 'DEBIT_CARD' | 'BANK_TRANSFER' | 'OTHER'
  /**
   * Tipo de pago del catálogo del venue (VenueTenderType) — "Terminal BBVA",
   * "Vale de despensa", "Uber Eats". EXCLUYENTE con `method`: o el cliente manda
   * uno de los métodos fijos de siempre, o referencia un tender del catálogo.
   *
   * 🔴 Sólo viaja la REFERENCIA `{id, revision}`. La comisión, el "¿entra al
   * cajón?" y la forma SAT los resuelve el SERVER desde `VenueTenderTypeRevision`
   * (hallazgo P0 del audit v4): un POS con bug no puede inventarse una comisión.
   * La revisión se honra POR NÚMERO, así que un cobro encolado sin red conserva
   * la semántica que regía cuando se cobró, no la de hoy.
   */
  tenderTypeId?: string
  tenderRevision?: number
  /**
   * `true` cuando la venta viene de la cola offline: ya ocurrió. La ponen el reducer
   * (`sync.mobile.service.ts`, intent `PAY_CASH`) y la cola HTTP de Android e iOS
   * (`order.mobile.controller.ts`). Honra la revisión del tipo de pago que el cajero vio al
   * cobrar en vez de exigir la vigente, y dice que el dinero ya se capturó: sobre una cuenta
   * CANCELADA de Avoqado la reabre en vez de rechazarse (Tarea 6a). Es una declaración del
   * cliente (R14 f): uno que mienta sólo consigue que su efectivo se registre y la cuenta se
   * reabra, con rastro en `ORDER_REOPENED_BY_CAPTURED_PAYMENT`.
   */
  isOfflineReplay?: boolean
  /**
   * La cola HTTP de Android/Windows ≤ 2.23 (defecto H1): reenvía el TOTAL de la cuenta en vez de la parte del split. Con esta marca
   * (y `isOfflineReplay`) el cobro se porta como antes de S1/S2: recorta al saldo y una venta cerrada responde como antes. La pone
   * el controller (`esColaConDefectoH1`, `order.mobile.controller.ts`), único lugar donde se decide.
   */
  colaConDefectoH1?: boolean
  /**
   * R2-6: dinero ya capturado (la cola sin red) sobre una mesa que reasignaron a otro mesero. La propiedad de mesa no lo rechazó
   * (decide quién INICIA un cobro, no quién registra dinero capturado); aquí sólo deja rastro en `ActivityLog`.
   */
  mesaAjena?: { ownerId: string; ownerName: string }
  /**
   * S7: la cuenta que cobró el aparato, si se juntó con ésta mientras el dinero viajaba. Con ella ya se sabe que es dinero ya cobrado.
   * Marca INTERNA, nunca del body.
   */
  cuentaPedida?: string
  /**
   * 🔴 R5-1 (Codex r4): la propiedad de mesa dejó pasar esta petición SÓLO para recuperar el pago que ya tiene su llave (el reintento
   * de un cobro confirmado sobre una mesa que ahora es de otro). Marca INTERNA: la pone `checkTableOwnership` en `res.locals` o el
   * reducer, nunca el body. Si ese pago ya no es un cobro completado de esta orden (lo borraron entre la consulta del middleware y
   * la de aquí), se responde el 403 de mesa ajena y no se crea ningún pago.
   */
  soloRecuperarPago?: { ownerId: string | null; ownerName: string }
  /**
   * D20 (hz:72be07e6:D20): el reductor de la cola sólo quiere la RESPUESTA del cobro que ya tiene esta llave (su reserva quedó abierta
   * tras una caída y la reenvía otra sesión del mismo aparato, o la misma sin el permiso de hoy). Nunca el camino del pago nuevo: sin
   * un cobro completado de esta orden con esa llave ⇒ 409 `COBRO_DE_LA_LLAVE_NO_ENCONTRADO` y nada se escribe. Marca INTERNA del
   * reductor, nunca el body.
   */
  soloDevolverElCobroDeLaLlave?: true
  /**
   * 🔴 R6-3 (Codex r5 #3): la propiedad de mesa estaba encendida cuando se autorizó la petición. El middleware (o el reducer) la revisó
   * ANTES del candado; si la cuenta cambia de dueño en esa ventana (una reasignación usa el mismo candado de la orden), el cobro la
   * vuelve a revisar bajo el candado con la MISMA regla: `puedeCobrarAjena` = `staffCanManageAllTables` con los overrides de cobro
   * (`tables:pay-any`/`tables:manage-all`) o el PIN del gerente para esa cuenta. Marca INTERNA (res.locals o el reducer), nunca el body.
   */
  propiedadDeMesa?: { userId: string; puedeCobrarAjena: () => Promise<boolean> }
  /**
   * Quién procesó el cobro cuando NO fue Avoqado ("Clip", "terminal del
   * negocio", "transferencia BBVA"). Se guarda en Payment.externalSource, que
   * ya existía para anotaciones manuales. Es lo que permite responder cuánto
   * ingreso se está yendo por terminales ajenas.
   */
  externalSource?: string
  /** «Cobrar sin red» (D4): el turno en que se vendió (cola de la terminal). Si ya no es el vivo, el pago queda sin turno. */
  shiftIdDeLaVenta?: string
  /** S3: la caja que el POS tenía abierta al cobrar (sólo en un replay de la cola). */
  cashDrawerSessionId?: string
  /** Epoch ms del aparato al COBRAR (número o texto de dígitos); sólo cuenta con `isOfflineReplay` (`horaDeLaVenta`). */
  createdAtLocal?: number | string | null
  /**
   * D93: la hora del aparato TAL COMO LLEGÓ, para `Payment.clientCreatedAt` (sólo reportes). El intent `PAY_CASH` la pasa sin recortar
   * (su `createdAtLocal` ya viene con el piso de `clampSoldAt`, que fabricaría una hora; Codex D93 r2 #1). Sin ella, `createdAtLocal`.
   */
  horaDelAparato?: number | string | null
  /** D93: cuándo ENTRÓ la petición (la cota de las 24 h de `clientCreatedAt`, Codex D93 r2 #2). Sin ella, la hora de escribir. */
  llegada?: Date
  /**
   * S6: ms entre la venta y este envío, medidos por el aparato con su reloj MONÓTONO (inmune a un reloj de pared atrasado). Sólo con
   * `isOfflineReplay`; si es válido (finito, ≥ 0, ≤ 30 días) es la ÚNICA edad de la regla de la comanda tardía (sin él, la comanda
   * sale como hoy: Codex servidor r1 #8; `createdAtLocal` ya no cuenta para la comanda).
   */
  edadDeLaVentaMs?: number
  /** S6: el serial de la terminal del TOKEN, nunca del body (`CreateOrderInput.terminalSerialNumber`). */
  terminalSerialNumber?: string | null
  /** D1: la copia de los renglones que imprimió el cobro (sin validar; ver `copiaQueCuadra`). */
  lineasDelTicket?: unknown
  /** hz:15ec4b14:D11: la tarjeta de esta misma venta que la caja no supo si pasó (sin validar; `tarjetaPorConfirmarParaGuardar`). */
  tarjetaPorConfirmar?: unknown
  /**
   * D5 · bloque P: lo que la tablet creía que debía la cuenta ANTES de este cobro sin red (`expectedBalanceBeforeCents` del
   * `PAY_CASH`, ya validado por el reducer) y el aparato del lote. Sólo deja rastro (`COBRO_SIN_RED_CON_DIFERENCIA`) si el saldo
   * del servidor al aplicarlo difiere en más de 1 centavo; nunca cambia el cobro.
   */
  saldoEsperadoSinRed?: { antesCents: number; deviceId: string | null }
  /**
   * S11: el saldo y la versión de la cuenta que tenía en pantalla quien cobró, y su aparato. Sólo dicen si conocía una separación que hizo
   * otro (`juntarLoQueNoVioElCobro`); nunca rechazan el cobro ni cambian su importe.
   */
  loQueVio?: { saldoCents?: number; version?: number; aparato: string | null }
  /** S11: cuántas separaciones de esta cuenta ya se revisaron para este cobro. Marca INTERNA, nunca del body. */
  separacionesRevisadas?: number
  /**
   * 🔴 hz:52819893:D3 · lo que faltaba de la cuenta (centavos, sin propina) según la caja que armó ESTE cobro: el
   * `preBillBalance.remainingBalanceCents` que leyó justo antes (ANDROID, pago mixto de Mesas; el mismo dato que su tarjeta manda a
   * `terminal-payment`). Sólo pesa en el efectivo de cajón EN VIVO: si desde esa lectura lo que falta BAJÓ (otra caja abonó) y este
   * importe ya no cabe, recortarlo cambiaría el cambio que la caja ya calculó ⇒ 409 `ORDER_BALANCE_CHANGED` y nada se escribe. Lo ya
   * capturado (la cola, una tarjeta ajena) nunca se rechaza por esto (S1/S2, D5·B2b). Opcional: sin él, como hoy.
   */
  expectedRemainingCents?: number
  /**
   * Redondeo de efectivo: el ajuste que el POS calculó (centavos con signo, |r| ≤ 49) y el modo con que lo calculó. El POS es el único
   * que decide `r`: aquí sólo se valida su forma (`esRedondeoValido` sobre `amount + tip`, efectivo de siempre, sin reparto de plataforma)
   * y se guarda en `Payment.cashRoundingAmount`. `amount`/`tip` siguen siendo la venta exacta. Sin ellos (app vieja), 0.
   */
  cashRoundingCents?: number
  cashRoundingMode?: CashRoundingModeTS
  /** Las estrellas del cliente (1 a 5, ya leídas con `calificacionDelCobro`). Dejan la reseña del pago, como con tarjeta. */
  reviewRating?: number
}

export interface CashPaymentResponse {
  paymentId: string
  orderId: string
  orderNumber: string
  /** S7: dónde quedó el dinero, si la cuenta pedida (`orderId`) se juntó con otra. El folio y el saldo son de ésta. */
  cuentaAparte?: { orderId: string; orderNumber: string }
  /** Lo REGISTRADO como pago, en centavos. Efectivo de cajón se limita al saldo; capturas externas conservan el importe real. */
  amount: number
  tipAmount: number
  method: PaymentMethod
  status: 'COMPLETED'
  /** Efectivo retenido por este cobro, en centavos enteros (incluye el redondeo); Rappi2b sumará aquí su PAY_IN. Aditivo. */
  cashRetainedCents?: number
  /** Redondeo de efectivo que quedó registrado con este cobro, en centavos con signo (0 sin ajuste). Aditivo. */
  cashRoundingCents?: number
  /**
   * Rappi 2b (aditivo, sólo pedidos de plataforma en efectivo): lo que ESTE pago cubrió de cada parte, en centavos. El servidor reparte
   * lo recibido (terceros → propina → venta), así que la app concilia contra esto y no contra el `amount`/`tip` que mandó.
   */
  deliveryCashAllocation?: { saleCents: number; tipCents: number; thirdPartyCents: number }
  /** Lo que sobró de `amount` solicitado sobre el saldo, en centavos: el cambio que debe dar el cajero. 0 si no sobró nada. */
  changeCents: number
  changeAmount?: number // Alias legacy opcional; `changeCents` es el campo autoritativo.
  // Digital receipt for the mobile client's receipt QR (customer display +
  // printed receipt). Same shape the TPV order/fast endpoints return. Null only
  // if receipt generation failed (never blocks the payment). ADDITIVE — old app
  // versions ignore it; card payments already get their key from the terminal.
  digitalReceipt?: { accessKey: string; receiptUrl: string; autofacturaAvailable: boolean } | null
  // Aviso de inventario post-cobro (Square-parity): el cobro SIEMPRE quedó
  // registrado; esto dice si el stock quedó en negativo o no se pudo descontar.
  // ADITIVO — las versiones viejas de la app lo ignoran.
  inventoryWarning?: OrderInventoryWarning

  // ── Saldo autoritativo de la orden (ADITIVO, opcional) ─────────────────────
  //
  // El server ya sabía todo esto dentro de la transacción del cobro y no lo
  // devolvía: el POS tenía que adivinar el restante con aritmética local del
  // carrito, que se desvía hasta centavos con promociones y cargos por
  // servicio, y no tenía forma de saber que la orden quedó PARTIAL.
  //
  // 🔴🔴 UNIDADES DE ESTA RESPUESTA: **TODO EN CENTAVOS, ENTEROS.**
  //
  //   Esta respuesta ES una frontera externa, y esta frontera habla centavos en
  //   las DOS direcciones: el cliente manda `amount`/`tip` en centavos (ver
  //   `order.mobile.controller.ts`: "amount es requerido ... (en centavos)") y
  //   el servicio los convierte con `amount / 100`. Internamente el cálculo
  //   sigue siendo pesos/`Decimal` como manda `.claude/rules/critical-warnings.md`;
  //   la conversión a centavos ocurre SÓLO al serializar, aquí.
  //
  //   ⚠️ `amount` y `tipAmount`, arriba, TAMBIÉN son centavos aunque su nombre no
  //   lo diga — son legado y no se pueden renombrar (hay APKs viejos en la calle).
  //   Los campos nuevos sí llevan el sufijo `Cents` para que nadie tenga que
  //   deducirlo. No "uniformes" ninguno de los dos grupos a pesos: romperías el
  //   contrato viejo o el nuevo.
  //
  //   Enteros SIEMPRE: se redondean con `pesosToCents`. Un `* 100` pelón sobre un
  //   importe de 2 decimales deja basura de float en ~13% de los casos
  //   (`0.55 * 100 === 55.00000000000001`), y el cliente no debe recibir eso en
  //   un campo de dinero.
  //
  // Opcionales porque son ADITIVOS: los clientes viejos los ignoran. El server
  // los llena SIEMPRE, en los cuatro caminos de retorno (cobro nuevo, reintento
  // idempotente, ganador de la carrera P2002, CAS perdida con llave propia).
  /** Lo que falta por cobrar de ESTA orden, en CENTAVOS enteros, clampeado a 0. */
  remainingBalanceCents?: number
  /** El estado en que quedó la orden tras este cobro. Sin unidad — no lo toques. */
  orderPaymentStatus?: 'PAID' | 'PARTIAL'
  /** Total recalculado (mercancía − descuento + cargo + propina), en CENTAVOS enteros. */
  orderTotalCents?: number
  /** Pagado acumulado de la orden, propinas incluidas, en CENTAVOS enteros. */
  totalPaidCents?: number
}

/** El pago de una llave, con su recibo canónico: lo que devuelve un reintento (`responderConElCobroDeLaLlave`). */
type CobroDeLaLlave = Prisma.PaymentGetPayload<{ include: { receipts: typeof RECIBO_CANONICO } }>

/**
 * Pesos (unidad interna) → centavos ENTEROS (unidad de esta frontera).
 *
 * El redondeo NO es opcional ni cosmético: `Number(decimal) * 100` sobre un
 * importe limpio de 2 decimales devuelve un no-entero en ~13% de los valores
 * (`0.55 * 100 === 55.00000000000001`, `0.29 * 100 === 28.999999999999996`), y
 * peor aún sobre el resultado de una RESTA (`133.45 - 50 → 83.44999999999999`).
 * Mismo criterio que ya usan los otros serializadores a centavos del namespace
 * `/mobile` (p. ej. `purchase-order.mobile.service.ts`) y equivalente al
 * `ROUND_HALF_UP` de `toStripeAmount` en la frontera de Stripe.
 */
function pesosToCents(pesos: number): number {
  return Math.round(pesos * 100)
}

/**
 * El cambio que le toca a un REINTENTO idempotente: lo que pidió el cliente (la
 * misma llave trae el mismo `amount`) menos lo que quedó registrado la primera
 * vez. Así el cajero ve el mismo cambio aunque la respuesta original se perdiera.
 */
function cambioDeReintento(pedidoCents: number, registrado: Prisma.Decimal | number | null | undefined): number {
  return Math.max(0, pedidoCents - pesosToCents(Number(registrado ?? 0)))
}

/**
 * Lo que se quedó en la caja por ESE cobro: venta + propina + lo cobrado por cuenta de terceros (Rappi 2b) + el redondeo de efectivo,
 * en centavos. La ÚNICA cuenta de lo retenido: la usan el cobro nuevo, la consulta por llave y los reintentos.
 */
function retenidoDelCobro(pago: {
  amount: unknown
  tipAmount: unknown
  thirdPartyCashAmount?: unknown
  cashRoundingAmount?: unknown
}): number {
  return (
    pesosToCents(Number(pago.amount)) +
    pesosToCents(Number(pago.tipAmount)) +
    pesosToCents(Number(pago.thirdPartyCashAmount ?? 0)) +
    redondeoDelCobro(pago)
  )
}

/** El redondeo de efectivo de ese cobro, en centavos con signo (0 en pagos de antes de la columna o sin ajuste). */
function redondeoDelCobro(pago: { cashRoundingAmount?: unknown }): number {
  return pesosToCents(Number(pago.cashRoundingAmount ?? 0))
}

/** Evidence only: retrying a read must never run a payment responder's receipt/table/customer effects. */
export async function getCashPaymentByKey(venueId: string, idempotencyKey: string) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 64) {
    throw new BadRequestError('El folio del cobro debe tener entre 1 y 64 caracteres')
  }
  const payment = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: {
      ...TENDER_SEMANTICS_SELECT,
      id: true,
      venueId: true,
      idempotencyKey: true,
      orderId: true,
      type: true,
      status: true,
      tenderRevision: true,
      amount: true,
      tipAmount: true,
      thirdPartyCashAmount: true,
      cashRoundingAmount: true,
      splitType: true,
      order: { select: { id: true, venueId: true, externalId: true } },
    },
  })
  if (
    !payment ||
    payment.venueId !== venueId ||
    payment.idempotencyKey !== idempotencyKey ||
    payment.status !== 'COMPLETED' ||
    (payment.type !== 'REGULAR' && payment.type !== 'FAST') ||
    payment.method !== 'CASH' ||
    !paymentCountsAsDrawerCash(payment) ||
    payment.order?.venueId !== venueId ||
    payment.order.id !== payment.orderId
  ) {
    return null
  }
  // Rappi freezes its channel tender on a pure-cash payment; its persisted allocation is the proof, not today's catalog.
  if (payment.tenderTypeId != null) {
    if (
      payment.type !== 'REGULAR' ||
      payment.fundsFlow !== PaymentFundsFlow.CASH_DRAWER ||
      payment.thirdPartyCashAmount == null ||
      !payment.tenderTypeId.trim() ||
      typeof payment.tenderRevision !== 'number' ||
      !Number.isInteger(payment.tenderRevision) ||
      payment.tenderRevision < 1
    )
      return null
  } else if (payment.tenderRevision != null) return null
  const snapshot = await readOrderBalanceSnapshot(venueId, payment.orderId)
  if (snapshot.remainingBalanceCents == null || snapshot.orderPaymentStatus == null) return null
  return {
    idempotencyKey: payment.idempotencyKey,
    venueId: payment.venueId,
    paymentId: payment.id,
    orderId: payment.orderId,
    orderExternalId: payment.order.externalId,
    type: payment.type,
    status: payment.status,
    method: payment.method,
    fundsFlow: payment.fundsFlow,
    tenderTypeId: payment.tenderTypeId,
    tenderRevision: payment.tenderRevision,
    amountCents: pesosToCents(Number(payment.amount)),
    tipCents: pesosToCents(Number(payment.tipAmount)),
    cashRetainedCents: retenidoDelCobro(payment),
    cashRoundingCents: redondeoDelCobro(payment),
    splitType: payment.splitType,
    ...(payment.thirdPartyCashAmount != null
      ? {
          deliveryCashAllocation: {
            saleCents: pesosToCents(Number(payment.amount)),
            tipCents: pesosToCents(Number(payment.tipAmount)),
            thirdPartyCents: pesosToCents(Number(payment.thirdPartyCashAmount)),
          },
        }
      : {}),
    remainingBalanceCents: snapshot.remainingBalanceCents,
    orderPaymentStatus: snapshot.orderPaymentStatus,
  }
}

/**
 * Los cuatro campos de saldo, ya resueltos. Se arma una sola vez y se esparce
 * (`...snapshot`) en cada retorno para que ningún camino pueda olvidar uno.
 *
 * 🔴 CENTAVOS ENTEROS — ya convertidos, listos para serializar.
 */
interface OrderBalanceSnapshot {
  remainingBalanceCents: number
  orderPaymentStatus: 'PAID' | 'PARTIAL'
  orderTotalCents: number
  totalPaidCents: number
}

/**
 * Saldo REAL de la orden para los caminos que devuelven un pago que YA existía:
 * reintento con la misma `idempotencyKey`, ganador de la carrera P2002, y CAS
 * perdida cuando nuestro propio reintento anterior sí había commiteado.
 *
 * Se RELEE de la base a propósito, en vez de reusar la lectura de arriba: esos
 * dos últimos caminos corren DESPUÉS de la transacción, así que la lectura
 * inicial ya está vieja y el ganador movió el saldo. Un cliente reintentando
 * tiene que ver el MISMO saldo que vio el que sí entró — devolver 0 le diría
 * que la cuenta quedó saldada cuando todavía debe.
 */
async function readOrderBalanceSnapshot(venueId: string, orderId: string): Promise<Partial<OrderBalanceSnapshot>> {
  // 🔴 El `venueId` NO es decorativo: aislamiento de tenant es regla dura
  // (`.claude/rules/critical-warnings.md`). Hay un test que recorre TODAS las
  // lecturas de orden de este flujo y falla si a alguna le falta.
  const fresh = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: { paymentStatus: true, total: true, paidAmount: true, remainingBalance: true },
  })

  // 🔴 AUSENTE ES HONESTO; CERO ES MENTIRA.
  //
  // Si la orden no se puede leer (se borró, no es de este venue, la lectura
  // falló) NO se inventa un snapshot: un `{remaining 0, status 'PARTIAL'}` le
  // pinta al cajero "falta por cobrar $0.00" sobre una cuenta que no existe —
  // y cero-con-PARTIAL es justo la combinación que rompe a un cliente que
  // ramifica por estado. Omitir los campos es exactamente lo que responde un
  // server viejo, así que el cliente cae solo a su fallback.
  if (!fresh) {
    logger.warn(`⚠️ [ORDER.MOBILE] No se pudo leer la orden ${orderId} para el saldo — se omiten los campos de saldo en la respuesta`)
    return {}
  }

  // Pesos mientras se calcula; a centavos sólo al construir la respuesta.
  const orderTotal = Number(fresh.total ?? 0)
  const totalPaid = Number(fresh.paidAmount ?? 0)
  // `remainingBalance` es la columna autoritativa; el resto sólo cubre filas
  // viejas que la tengan en null.
  const remaining = fresh.remainingBalance != null ? Number(fresh.remainingBalance) : orderTotal - totalPaid
  return {
    remainingBalanceCents: pesosToCents(Math.max(0, remaining)),
    // Una venta CERRADA (PAID o REFUNDED: `esVentaCerrada`) es PAID, como responde el primer envío de un reenvío sobre ella
    // (S1). PENDING no debería existir aquí (hay un pago), pero si apareciera, "falta dinero" es la lectura honesta y segura.
    orderPaymentStatus: esVentaCerrada(fresh.paymentStatus) ? 'PAID' : 'PARTIAL',
    orderTotalCents: pesosToCents(orderTotal),
    totalPaidCents: pesosToCents(totalPaid),
  }
}

/**
 * Record a cash payment for an order (mobile-initiated)
 *
 * This is called directly from iOS when the user selects "Efectivo" payment.
 * No TPV terminal involved - payment goes directly to backend.
 *
 * @param venueId Venue ID (tenant isolation)
 * @param orderId Order ID
 * @param input Cash payment parameters
 * @returns Payment confirmation with receipt info
 */
/**
 * Una salida idempotente devuelve un cobro que YA existía. Si una caída se llevó el paso posterior de liberar la mesa,
 * se completa aquí (idempotente: sólo libera si ya no queda cuenta abierta). Nunca desmiente el pago.
 */
async function liberarMesaSiQuedoSaldada(venueId: string, tableId: string | null | undefined, orderId: string): Promise<void> {
  if (!tableId) return
  try {
    const { releaseTableIfSettled } = await import('../tpv/table.tpv.service')
    await releaseTableIfSettled(venueId, tableId)
  } catch (error) {
    logger.error('[ORDER.MOBILE] No se pudo completar la liberación de la mesa en un reintento (pago intacto)', {
      orderId,
      tableId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * La cuenta como la ve el núcleo justo después de tomar su candado (relectura + pagos previos, paso 3 del cobro).
 * De SÓLO LECTURA (A8, ruling 4): el gancho recibe los objetos vivos que el núcleo usa después —`fresh.version` en la
 * CAS, `previousPayments` en la aritmética—; un gancho que los mutara cambiaría el cobro sin que nadie lo viera.
 */
export interface CuentaBajoCandado {
  readonly fresh: Readonly<{
    id: string
    orderNumber: string
    paymentStatus: PaymentStatus
    subtotal: Prisma.Decimal
    discountAmount: Prisma.Decimal
    serviceChargeAmount: Prisma.Decimal
    status: OrderStatus
    mergedIntoOrderId: string | null
    remainingBalance: Prisma.Decimal | null
    contratoDePrecio: ContratoDePrecio
    taxAmount: Prisma.Decimal
    originSystem: OriginSystem
    version: number
    areaTicketCode: string | null
    tableId: string | null
    /** Rappi 2b: el carril de efectivo con dinero de terceros (lo lee el cobro con saldo para rechazarlo). */
    thirdPartyCashDue: Prisma.Decimal | null
  }>
  /** `esCobroNuevo`, ya con el medio resuelto: false = dinero ya cobrado. */
  readonly cobroNuevo: boolean
  readonly previousPayments: ReadonlyArray<
    Readonly<{
      amount: Prisma.Decimal
      tipAmount: Prisma.Decimal
      type: PaymentType | null
      /** D19: lo que un reembolso de abono volvió a deber (sólo en REFUND). */
      reopenedAmount: Prisma.Decimal | null
      reopenedTipAmount: Prisma.Decimal | null
    }>
  >
}

/** Lo que el núcleo recibe ya resuelto FUERA de la transacción (una caída de settings jamás revierte un cobro). */
export interface AbonoEnTxContexto {
  venueId: string
  orderId: string
  effectiveStaffId: string | undefined
  marcarCocina: boolean
  /** La orden tiene sesión de vales v7: el punto de la llave (R8) toma antes su jerarquía sesión → vales → Order. */
  conSesionDeVales: boolean
  /**
   * 🔴 R8: el rechazo del personal (`validateStaffVenue`) que espera a la llave bajo el candado: un reintento simultáneo recibe su
   * cobro, no un 400 porque desactivaron al cajero entre los dos. `null` si el personal es válido (o el llamador ya rechazó fuera).
   */
  rechazoDelPersonal: BadRequestError | null
  /**
   * hz:ddfcd1d0:D5 (Codex r7 #5): este cobro no se admite en una sucursal con las ventas apagadas (efectivo de una cuenta propia, saldo).
   * Se vuelve a revisar bajo el candado de las ventas: la revisión de afuera puede ser de antes del apagado. Sin él (dinero que ya
   * recibió la máquina, el pedido de otro sistema), pasa como siempre.
   */
  exigeSucursalQueVende?: boolean
}

export interface AbonoEnTxEntrada {
  /** Fecha contable de una operación compuesta; sólo interna, nunca tomada del cuerpo del cobro. */
  createdAt?: Date
  /** D1: la copia de los renglones que imprimió el cobro, sin validar. Se guarda en `processorData` sólo si cuadra con lo aplicado. */
  lineasDelTicket?: unknown
  /** hz:15ec4b14:D11: ver `CashPaymentInput.tarjetaPorConfirmar`. */
  tarjetaPorConfirmar?: unknown
  /** El cambio espera al último abono: la tolerancia de un centavo no puede cerrar antes. */
  cierreDiferido?: boolean
  /** Lo SOLICITADO, en centavos enteros (la frontera de `payCashOrder`). */
  amountCents: number
  tipCents: number
  /** Redondeo de efectivo ya validado en su forma por `payCashOrder` (centavos con signo); sin él, 0. */
  cashRoundingCents?: number
  method: NonNullable<CashPaymentInput['method']>
  idempotencyKey?: string
  isOfflineReplay?: boolean
  createdAtLocal?: CashPaymentInput['createdAtLocal']
  /** D93: ver `CashPaymentInput.horaDelAparato` y `.llegada`. */
  horaDelAparato?: CashPaymentInput['horaDelAparato']
  llegada?: Date
  externalSource?: string
  /** `ref`: lo resuelve `resolveTenderForCharge` (que rechaza los tenders de sistema). `resuelto`: ya lo resolvió el llamador. */
  tender: { ref: { id: string; revision: number } } | { resuelto: ResolvedTenderCharge } | null
  /** Corre bajo el candado de la Order, con la cuenta releída y sus pagos previos, ANTES de cualquier escritura. */
  trasCandadoDeOrden?: (tx: TxConReintento, cuenta: CuentaBajoCandado) => Promise<void>
  dentroDeLaTx?: CashPaymentInput['dentroDeLaTx']
  /**
   * A quién atribuye la auditoría este abono (A8, ruling 3): `turno` va a `PAYMENT_WITHOUT_SHIFT.data.channel` y al aviso
   * de cobro sobre una cuenta con reembolsos; `reapertura`, a `ORDER_REOPENED_BY_CAPTURED_PAYMENT.data.canal`. Sin él,
   * los de `payCashOrder` de siempre, byte por byte (`'payCashOrder'` y `'payCashOrder:cola'` / `'payCashOrder:registro'`).
   */
  canal?: { turno: CapturedPaymentChannel; reapertura: string }
  /** R2-1 (S1/S2): la cola de Android/Windows ≤ 2.23 (`CashPaymentInput.colaConDefectoH1`). */
  colaConDefectoH1?: boolean
  /** R6-3: la propiedad de mesa, que el núcleo vuelve a revisar bajo el candado (`CashPaymentInput.propiedadDeMesa`). */
  propiedadDeMesa?: CashPaymentInput['propiedadDeMesa']
  /** «Cobrar sin red» (D4): `CashPaymentInput.shiftIdDeLaVenta`. */
  shiftIdDeLaVenta?: string
  /** S3: `CashPaymentInput.cashDrawerSessionId`. */
  cashDrawerSessionId?: string
  /**
   * hz:de3ca3e4:D1 (v12.3 B1): el abono `COLLECT` de un «Cambio»: la gaveta que eligió el aparato (`settlement.cashDrawerSessionId`). Va
   * a ESA gaveta (normal si sigue abierta; «llegó después» si ya la firmaron), nunca a otra abierta después. No toca el turno de la venta.
   */
  cajaDelCambio?: string | null
  /** S3: el serial de la terminal del TOKEN (para el texto del aviso de venta apartada); el POS no lo tiene. */
  terminalSerial?: string | null
  /** S6: la terminal del token, ya resuelta en este negocio. Con ella el pago lleva su `terminalId` y la fuente `TPV`. */
  terminalId?: string | null
  /** Máquina de efectivo (R4-1): el folio de la QuickPay. El pago nace con `snapshotDeLaMaquina` (efectivo que NO está en el cajón). */
  cashMachineRef?: string
  /** Máquina de efectivo (R4-7 #8): sin turno conocido; el cobro queda por conciliar, nunca en el vivo. */
  turnoPorConciliar?: boolean
  /** Máquina de efectivo (Codex r1 #11): `shiftIdDeLaVenta` lo validó el servidor; se respeta aunque desaparezca. */
  turnoDelServidor?: boolean
  /** hz:52819893:D3: `CashPaymentInput.expectedRemainingCents`. */
  expectedRemainingCents?: number
  /** `CashPaymentInput.reviewRating`. */
  reviewRating?: number
}

export interface AbonoEnTx {
  /** Caja OPEN al cobrar (leída en la misma transacción); el movimiento de efectivo va a ésa o a ninguna. */
  cajaAlCobrarId: string | null
  /** S3 (Codex r6 código #1): es la caja que el POS capturó al cobrar sin red; vale también si la cerró el sistema sin conteo. */
  cajaAlCobrarEsDeLaVenta: boolean
  /** Task 7: la apertura de esa caja. Un cobro de la cola hecho ANTES de ella se decide con `cajonQueAdoptaElCobro`. */
  cajaAlCobrarAbrio?: Date | null
  newPayment: any
  /** El `paymentStatus` que se GUARDÓ (una venta cerrada conserva el suyo: REFUNDED sigue REFUNDED). */
  paymentStatus: 'PAID' | 'PARTIAL' | 'REFUNDED'
  /** Este cobro corre los efectos de saldar (inventario, lealtad, comanda, referido, mesa): la saldó, o recupera el saldado de un vale. */
  isFullyPaid: boolean
  /** S1: la venta ya estaba cerrada (PAID/REFUNDED) y recibió dinero ya capturado; se conservó cerrada (`estadoDeCobroAlRecibirDinero`). */
  ventaCerrada: boolean
  /** Pedidos en línea 1c (S1): la cuenta estaba CANCELADA y este dinero capturado la reabrió ⇒ quien llama no arma la comanda. */
  reabiertaDeCancelada: boolean
  /** hz:fb02e3e1:D7: la app mandó la comanda con este pago aunque no salde ⇒ quien llama la arma tras el commit. */
  comandaConElAbono: boolean
  /** hz:433063d4:D18: lo que la reapertura de un folio dejó cambiado (un folio sólo de paquetes, «Entregado»): se publica tras el commit. */
  folioCambiado?: FolioCambiado
  /**
   * hz:bdd815fd:D2: al leerla bajo el candado de este cobro, la cuenta estaba VIVA (ni anulada ni borrada) y era una cuenta propia de
   * Avoqado (no de SoftRestaurant, de una plataforma de reparto ni de Rappi): la única que puede callar el aviso de abono esperado.
   */
  cuentaPropiaVivaAlCobrar: boolean
  areaTicketOrder: boolean
  areaTicketSessionId?: string
  tableId?: string | null
  postingId?: string | null
  /** Lo que de verdad se registró como pago (≤ saldo) y lo que sobró, en centavos. */
  aplicadoCents: number
  cambioCents: number
  /** Redondeo de efectivo que se GUARDÓ (el efectivo: topado si el recorte dejaría el cajón bajo cero), en centavos. */
  redondeoCents: number
  /** D5 · bloque P: lo que la cuenta debía al recibir este dinero (bajo el candado de la orden), en centavos. */
  saldoAntesCents: number
  /** Rappi 2b (T5b): la propina y lo de terceros que se REGISTRARON (el reparto del servidor), en centavos. */
  propinaCents: number
  tercerosCents: number
  /** Base de puntos en pesos, sin propinas. */
  loyaltyBase: number
  balance: OrderBalanceSnapshot
  /** El tender que usó el cobro: lo leen cajón, socket y respuesta FUERA de la transacción. */
  tenderResuelto: ResolvedTenderCharge | null
  /** R6-3: la mesa resultó ajena hasta la relectura bajo el candado y el dinero ya capturado se registró (rastro de R2-6). */
  mesaAjena: { ownerId: string; ownerName: string } | null
  /** Rappi 2b: aviso que la persona tiene que conciliar con Rappi (post-commit), o null. */
  avisoRappi: AvisoDeRappiEfectivo | null
}

/**
 * Máquina de efectivo (R4-1): la semántica con la que nace el pago de la QuickPay. Es efectivo para ventas y para la factura (01),
 * pero la máquina lo guarda: `paymentCountsAsDrawerCash` dice que no está en el cajón (A5 lo separa en el corte).
 */
export function snapshotDeLaMaquina(cashMachineRef: string) {
  return {
    method: PaymentMethod.CASH,
    fundsFlow: PaymentFundsFlow.EXTERNAL_RECORDED,
    tenderLabel: 'Efectivo · máquina',
    tenderSatFormaPago: '01',
    tenderCountsAsCash: false,
    cashMachineRef,
  } as const
}

/**
 * El núcleo del abono (pasos 1–21 de hechos A § 1.3), extraído de `payCashOrder` SIN cambiar una regla (Tarea A7).
 * Recibe la transacción del llamador y no abre otra. Lo usan `payCashOrder` (efectivo, registro manual y la cola sin red
 * `PAY_CASH`) y `payGiftCardBalanceOnOrder` (cobro con saldo). Jerarquía de candados: vales v7 → Order → (gancho) → Shift.
 *
 * `reconciliationEnabled` va como parámetro SUELTO, no dentro de `ctx`: la guardia AST de turnos
 * (`paymentShiftClaim.callers.guard.test.ts`) sólo acepta el gate de la auditoría si lo puede seguir, de llamada en
 * llamada, hasta un `await resolvePaymentShiftReconciliationEnabled(…)`, y sigue parámetros posicionales, no propiedades
 * de un objeto. Cada llamador lo resuelve FUERA de la transacción, como siempre.
 */
export async function registrarAbonoEnTx(
  tx: TxConReintento,
  ctx: AbonoEnTxContexto,
  entrada: AbonoEnTxEntrada,
  reconciliationEnabled: boolean,
): Promise<AbonoEnTx> {
  // Los mismos nombres que tenía el cuerpo dentro de `payCashOrder`: lo de abajo se movió tal cual.
  const { venueId, orderId, effectiveStaffId, marcarCocina } = ctx
  const amount = entrada.amountCents
  const tip = entrada.tipCents
  // Redondeo de efectivo: el ajuste que pidió el POS (ya validado en su forma). El que se guarda puede toparse abajo (recorte).
  const redondeoPedido = entrada.cashRoundingCents ?? 0
  const paymentMethod = entrada.method
  const amountSolicitadoDecimal = amount / 100
  // Rappi 2b: el reparto del servidor puede cambiarla (terceros → propina → venta); todo lo de abajo usa la repartida.
  let tipDecimal = tip / 100
  const input = {
    idempotencyKey: entrada.idempotencyKey,
    isOfflineReplay: entrada.isOfflineReplay,
    externalSource: entrada.externalSource,
    dentroDeLaTx: entrada.dentroDeLaTx,
    tenderTypeId: entrada.tender && 'ref' in entrada.tender ? entrada.tender.ref.id : undefined,
    tenderRevision: entrada.tender && 'ref' in entrada.tender ? entrada.tender.ref.revision : undefined,
    colaConDefectoH1: entrada.colaConDefectoH1,
    propiedadDeMesa: entrada.propiedadDeMesa,
  }
  // Tarea A8 (ruling 3): quién registra el abono en la auditoría. Sin `canal`, `payCashOrder` como siempre.
  const canalDeTurno: CapturedPaymentChannel = entrada.canal?.turno ?? 'payCashOrder'
  const canalDeReapertura = entrada.canal?.reapertura ?? (input.isOfflineReplay ? 'payCashOrder:cola' : 'payCashOrder:registro')
  // Cierre de tarjetas: el cobro con saldo es el único que llega con el tender ya resuelto (`resuelto`).
  const cobroConSaldo = entrada.tender != null && 'resuelto' in entrada.tender
  // 🔴 R2-1: la cola de Android/Windows ≤ 2.23 (H1) manda el TOTAL de la cuenta; para ella, el cobro de antes de S1/S2.
  const conH1 = input.isOfflineReplay === true && input.colaConDefectoH1 === true

  // R6-3: la mesa resultó ajena BAJO el candado y entró dinero ya capturado ⇒ se registra con el mismo rastro de R2-6 (post-commit,
  // `mesaAjena` del resultado).
  let mesaAjenaBajoCandado: { ownerId: string; ownerName: string } | null = null
  // 🔴 R8 — EL PUNTO ÚNICO DE LA LLAVE. Primero los candados (vales: sesión → vales → Order, la jerarquía de siempre; sin vales,
  // Order) y, ya con ellos, la llave decide ANTES que cualquier regla de estado que pueda cambiar entre un intento y su
  // reintento: catálogo de tipos de pago, venta cerrada o cancelada, saldo, sesión de vales, propiedad de mesa, personal.
  //   · un cobro COMPLETADO de esta orden ⇒ sale por la red de la carrera (`CobroYaRegistrado`) y responde como la primera vez;
  //   · un intento FAILED, una devolución o una llave de otra orden ⇒ 409 `IDEMPOTENCY_KEY_REUSED` (R5-2);
  //   · sin pago con la llave ⇒ cobro nuevo: siguen TODAS las reglas de abajo, en su orden.
  // Bajo estos candados nadie más registra esta llave en esta orden, así que las relecturas que iban junto a cada rechazo
  // (R6-2 ×2, R6-3, Codex r13 #2 y R7-2 en la sesión de vales) quedaron subsumidas aquí.
  const areaTicketPayment = await import('./areaTicketV7.mobile.service')
  // La sesión de vales nace con la orden (se materializan juntas): la lectura de arriba basta para saber si hay jerarquía.
  if (ctx.conSesionDeVales) await areaTicketPayment.lockAreaTicketCheckoutHierarchy(tx, { venueId, orderId })
  await lockExistingOrderForPayment(tx, { venueId, orderId })
  // Cierre de tarjetas (merge con R8): el cobro con saldo resuelve su llave él mismo —consulta rápida con `mismoCobro` y, ante
  // CUALQUIER error, la ganadora por la llave (r1 A-2)—; aquí no se le aplica R5-2, como antes del núcleo compartido.
  if (!cobroConSaldo) {
    await salirSiLaLlaveYaTienePago(tx, { venueId, orderId, idempotencyKey: input.idempotencyKey, soloCobroCompletado: true })
    // 🔴 Founder 1-dic «Sí, como Toast» (hz:52819893:D10): lo que llega como YA capturado (la cola, «Sí, se cobró») NO se compara con
    // un rechazo anterior de esa llave: se registra por S1/S2 con su aviso de sobrepago, como siempre. El servidor llegó a recordar el
    // rechazo en vivo y a repetírselo a la cola (hz:52819893:D6, nunca publicado): con la respuesta perdida, la cajera ya tenía el
    // efectivo y quedaba en el cajón fuera de Avoqado, con la mesa trabada en esa caja. Ni Toast ni Square rechazan dinero ya cobrado.
  }
  // hz:e313e873:D1: ya resuelta la llave y antes de reabrir, que ya escribe la cuenta: este abono compara la versión y la sube él mismo.
  await declararVersionPropia(tx, orderId)
  if (ctx.rechazoDelPersonal) throw ctx.rechazoDelPersonal
  // Pedidos en línea fase 2: un pedido pagado con tarjeta en línea no se cobra en caja (efectivo, registro manual, saldo, ni la cola
  // sin red: su 409 la deja REJECTED). Bajo el candado de la Order, antes de escribir nada. Pagar al recoger no cambia.
  await assertNotCardOnlineOrderInTx(tx, { venueId, orderId })
  if (ctx.exigeSucursalQueVende) await assertVenueSalesEnabledInTx(tx, venueId)

  // 🔴 R13-1 (Codex r17 #1): el medio se resuelve ANTES de la sesión de vales (sólo lee; ningún candado), para que ella sepa si
  // el dinero ya se capturó. También va antes del saldo: decide si un exceso es cambio (una tarjeta o transferencia externa ya
  // capturada no produjo efectivo para devolver: recortarla escondería dinero real y rompería la conciliación) y si se admite
  // sobre una cuenta cancelada (Tarea 6a: depende de si es efectivo de cajón).
  const resolvedTender =
    entrada.tender && 'resuelto' in entrada.tender
      ? entrada.tender.resuelto
      : input.tenderTypeId != null && input.tenderRevision != null
        ? await resolveTenderForCharge(venueId, input.tenderTypeId, input.tenderRevision, tx, input.isOfflineReplay ? 'replay' : 'online')
        : null
  // Máquina de efectivo (R4-1): efectivo para ventas y factura (01) que la máquina guarda; nunca del cajón. Lo fija el servidor.
  const maquina = entrada.cashMachineRef ? snapshotDeLaMaquina(entrada.cashMachineRef) : null
  const effectiveMethod = resolvedTender?.method ?? paymentMethod
  const fundsFlow =
    resolvedTender?.fundsFlow ??
    maquina?.fundsFlow ??
    (effectiveMethod === 'CASH' ? PaymentFundsFlow.CASH_DRAWER : PaymentFundsFlow.EXTERNAL_RECORDED)
  const countsAsDrawerCash = paymentCountsAsDrawerCash({
    method: effectiveMethod,
    fundsFlow,
    tenderTypeId: resolvedTender?.tenderTypeId ?? null,
    tenderCountsAsCash: resolvedTender?.tenderCountsAsCash ?? maquina?.tenderCountsAsCash ?? null,
  })

  // 🔴 Founder 3-oct (núcleo del servidor; Codex r10 #2): el efectivo de cajón EN VIVO es un cobro NUEVO —la persona todavía
  // puede no cobrar—: sobre una cancelada ⇒ 400 con el texto del founder. Lo ya capturado (la cola; en vivo, una tarjeta ajena
  // o una transferencia ya hechas) nunca se rechaza por la cancelación: reabre una cuenta de Avoqado (una externa, sólo cuando
  // hoy salía de CANCELADA; Codex r13 #1). Lo ya capturado tampoco se recorta al saldo de hoy (S2) ni se rechaza sobre una venta
  // ya cerrada (S1). Vales: su sesión decide.
  const cobroNuevo = esCobroNuevo({ enVivo: !input.isOfflineReplay, efectivoDeCajon: countsAsDrawerCash })

  // Vales v7: las guardas de la sesión y su intento (los candados ya los tiene esta transacción: son reentrantes).
  // Para una orden normal devuelve null y el comportamiento queda idéntico.
  const lockedAreaCheckout = await areaTicketPayment.lockAreaTicketCheckoutForPayment(tx, {
    venueId,
    orderId,
    idempotencyKey: input.idempotencyKey,
    amount: new Prisma.Decimal(amountSolicitadoDecimal),
    method: paymentMethod,
    // 🔴 R12-1 / R13-1: lo ya capturado —la cola sin red, o en vivo una terminal ajena o una transferencia— no recibe 409 de la
    // sesión por su estado (cerrada, en conciliación o cancelada), como en la TPV (`cobroNuevo !== true`). El efectivo de cajón
    // en vivo sigue siendo cobro NUEVO. Cierre de tarjetas (punto 17): el cobro con saldo también (su gancho lo dice: «un cobro con
    // saldo es un cobro NUEVO»); hoy es el único que llega con el tender ya resuelto (`resuelto`). Inalcanzable hoy —el cobro con
    // saldo rechaza las ventas con vales—, pero falla CERRADO como antes del núcleo compartido.
    dineroCapturado: !cobroNuevo && !cobroConSaldo,
    paraElCaso: {
      cobrado: new Prisma.Decimal(efectivoFisicoCents(amount, tip, redondeoPedido)).dividedBy(100),
      metodoDePago: effectiveMethod,
    },
  })
  // Order ya está bloqueada (arriba, antes del punto de la llave): lo siguiente conserva Order → Payment (si aplica) → Shift.
  // 🔴 Founder 1-dic «Sí, como Toast» (hz:52819893:D10; antes «B», hz:3642d917:D6): NINGÚN rechazo en vivo se recuerda por llave, ni
  // el del efectivo ni el de lo que la caja registra (vale, transferencia, tarjeta ajena). Si esa llave llega después como dinero ya
  // capturado (la cola tras una respuesta perdida, el barrido, «Sí, se cobró»), entra por S1/S2 con su aviso de sobrepago.

  // 1️⃣ RELECTURA DENTRO DE LA TRANSACCIÓN. Esta es la lectura que manda: la de
  //    arriba pudo quedar vieja mientras validábamos staff y turno.
  const fresh = await tx.order.findUnique({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      paymentStatus: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      // P12 (Codex r2, r5): el saldo suma el IVA que va aparte y una cancelada no lo debe; sin estas tres el cobro
      // móvil daba por saldada con $100 una cuenta de $100 + $16.
      status: true,
      mergedIntoOrderId: true,
      remainingBalance: true,
      contratoDePrecio: true,
      taxAmount: true,
      // Tarea 6a: una cancelada de Avoqado se reabre con cualquier dinero ya capturado; una externa, sólo cuando hoy salía
      // de CANCELADA (Codex r12 #5, r13 #1).
      originSystem: true,
      // Rappi 2b: el carril de efectivo con dinero de terceros y su propina contractual (sólo los escribe la ingesta).
      source: true,
      thirdPartyCashDue: true,
      cashTipDue: true,
      version: true,
      areaTicketCode: true,
      workOrderId: true,
      tableId: true,
      // hz:fb02e3e1:D7: con `source`, si la cocina la recibe con su primer pago.
      payLater: true,
      externalId: true,
      // R6-3: la propiedad de mesa, releída bajo el candado.
      servedById: true,
      servedBy: { select: { firstName: true, lastName: true } },
    },
  })
  if (!fresh) {
    throw new NotFoundError('Order not found')
  }
  // Redondeo de efectivo: sólo el efectivo de siempre (no un tipo de pago propio ni la máquina) y nunca en una cuenta con reparto de
  // plataforma por cobrar (el mismo predicado de `saldoDeCobroDeReparto`: `thirdPartyCashDue != null`, también en $0.00).
  if (
    redondeoPedido !== 0 &&
    (fresh.thirdPartyCashDue != null || resolvedTender != null || maquina != null || effectiveMethod !== 'CASH' || !countsAsDrawerCash)
  ) {
    throw new BadRequestError('El redondeo de efectivo no aplica a este cobro.')
  }

  // 🔴 R6-3 (Codex r5 #3): la propiedad de mesa otra vez, bajo el candado (la de antes pudo quedar vieja: una reasignación usa
  // este mismo candado). Misma regla que el middleware: mostrador, sin dueño o propia ⇒ sigue; ajena sin override ⇒ el cobro
  // NUEVO recibe el mismo 403 sin crear nada; el dinero ya capturado (> $0) se registra con el rastro de R2-6.
  // 🔴 R7-1 (Codex r6 #1): «ya capturado» es la MISMA clasificación de arriba (`cobroNuevo`), no la marca de replay: una transferencia,
  // una tarjeta externa, OTHER o un tipo con fondos externos registrados en vivo ya son dinero recibido.
  const propiedad = input.propiedadDeMesa
  if (propiedad && fresh.tableId && fresh.servedById && fresh.servedById !== propiedad.userId && !(await propiedad.puedeCobrarAjena())) {
    const dueno = {
      ownerId: fresh.servedById,
      ownerName: fresh.servedBy ? `${fresh.servedBy.firstName} ${fresh.servedBy.lastName}`.trim() : 'otro mesero',
    }
    // Redondeo de efectivo: «ya entró dinero» es el efectivo físico (venta + propina + ajuste).
    if (!cobroNuevo && hayDineroQueSeGuarda(efectivoFisicoCents(amount, tip, redondeoPedido), 0)) {
      mesaAjenaBajoCandado = dueno
    } else {
      throw new MesaAjenaSoloRecuperacion(dueno)
    }
  }

  // 2️⃣ VALIDACIÓN DENTRO DE LA TRANSACCIÓN (era el bug: estaba fuera). Sobre una venta CERRADA (PAID o REFUNDED) sólo se
  // rechaza el cobro NUEVO —la persona todavía tiene el dinero en la mano— o un $0. 🔴 S1: lo ya capturado (la cola sin red, una
  // tarjeta ajena ya aprobada) se registra: rechazarlo dejaba $200 en el cajón y $100 en la base. La venta se queda cerrada.
  // R2-1: la cola con H1 conserva el guard de antes (sólo PAID; REFUNDED pierde la CAS de abajo ⇒ 409, como antes).
  // (Un reintento con la llave ya cobrada no llega aquí: lo devolvió el punto de la llave, R8.)
  // Cierre de tarjetas (merge con S1): el cobro con saldo es un cobro NUEVO (su gancho y el punto 17): sobre una venta cerrada
  // se rechaza, como antes del núcleo compartido; nunca se descuenta saldo para una venta que ya no debe.
  // 🔴 hz:3642d917:D6 (founder, 30-nov «A, rechazarlo»): lo que la caja REGISTRA EN VIVO —un vale, una transferencia, una
  // tarjeta cobrada en otra terminal— tampoco entra a una venta cerrada. Es una declaración de la caja, no dinero que un aparato
  // de Avoqado capturó, y en dos cajas sobre la misma mesa lo común es registrar DOS veces la misma transferencia: con S1 la
  // cuenta quedaba en $200 por $100 y la cajera veía «éxito». Recibe el mismo 400 que el efectivo y la caja lo retiene en
  // «Cobros por revisar». Lo ya capturado sigue entrando (S1): todo llega con `isOfflineReplay` (la cola sin red, «Sí se cobró»,
  // la máquina, Rappi 2b), y la máquina además trae su referencia. Como el pago manual del panel (R7-1: «para todos»).
  // ESTE rechazo no se recuerda por llave (founder 1-dic): si el gerente comprueba el dinero y toca «Sí, se cobró», la misma llave
  // llega como ya capturada y entra por S1 con su aviso de sobrepago.
  const registroEnVivo = !input.isOfflineReplay && maquina == null
  if (
    conH1
      ? fresh.paymentStatus === 'PAID'
      : esVentaCerrada(fresh.paymentStatus) && (cobroNuevo || registroEnVivo || cobroConSaldo || amount + tip === 0)
  ) {
    throw new BadRequestError('Order is already paid')
  }

  // 3️⃣ Suma acumulada de pagos previos — split-the-bill. Leída aquí dentro
  //    para que refleje al ganador de una carrera anterior.
  //
  // 🔴 `type` NO es decorativo: un reembolso vive como un `Payment` NEGATIVO
  // `type: REFUND` colgado de la MISMA orden, y sin ese campo la aritmética
  // no lo puede distinguir de un cobro. Se leen TODOS los COMPLETED (sin
  // filtrar por `type` en la consulta) porque la función pura necesita los
  // REFUND para reportar `refundState` — filtrarlos aquí los escondería.
  const previousPayments = await tx.payment.findMany({
    where: { orderId, status: 'COMPLETED' },
    select: { amount: true, tipAmount: true, type: true, reopenedAmount: true, reopenedTipAmount: true, thirdPartyCashAmount: true },
  })

  // Tarea A7: el cobro con saldo bloquea aquí sus sobres (Order → sobres → turno) y valida el monto contra el saldo.
  // `payCashOrder` consulta aquí la terminal antes del primer cierre en $0.
  await entrada.trasCandadoDeOrden?.(tx, { fresh, previousPayments, cobroNuevo })

  // 🔴 La aritmética canónica, ya no una copia local en FLOAT.
  //
  // Esta función se extrajo justo de aquí y este camino se había quedado
  // con su copia. Volver a llamarla cierra dos cosas de golpe: la deriva
  // entre canales, y el defecto que este trabajo ataca — un reembolso NO
  // reabre saldo, porque `computeOrderBalance` excluye los `type: REFUND`
  // de lo pagado y los lleva en su propio carril (`refundState`).
  //
  // Las reglas que ya aplicaba y siguen intactas (hay tests que las fijan):
  // mercancía clampada a 0 ANTES de sumar cargos y propina —un
  // `discountAmount` mayor que el subtotal existe de verdad en la base y
  // sin el clamp la venta escribía un `Order.total` NEGATIVO que RESTA del
  // corte del día (ORD-1779465117373, 2026-08-09)—, el cargo por servicio
  // dentro del total, y la tolerancia de un centavo para darla por saldada.
  // Lo único que cambia es que la suma va en `Decimal` y no en float.
  // 🔴 Un cobro MAYOR al saldo no es una venta mayor: es CAMBIO. Medido el
  // 2026-09-01: `amount: 3000` sobre una cuenta de $25 registraba un Payment de
  // $30.00 (y `999999999999`, uno de $9,999,999,999.99) e inflaba ventas y
  // VenueTransaction. La app manda siempre el total exacto y calcula el cambio
  // en el aparato, así que esto sólo lo abre un cliente raro por API — por eso
  // el aviso de abajo. Se registra como máximo lo que la cuenta DEBE (sin
  // propina: la propina va aparte y no se toca) y el resto regresa en la
  // respuesta como `changeCents`. El pago manual del dashboard rechaza el
  // exceso con 400; aquí no se bloquea porque el dinero sí entró al cajón.
  // (El medio y `cobroNuevo` se resuelven arriba, antes de la sesión de vales: R13-1.)
  // hz:52819893:D6 (Codex r2 #1): este rechazo NO se recuerda: una cancelada se reabre con dinero ya capturado y ANDROID conserva la
  // llave en «Reintentar»; su reenvío de la cola con dinero real recibiría el 400 viejo.
  if (cobroNuevo && claseDeEstado(fresh.status) === 'CANCELADA') {
    rechazarCobroNuevoSobreCancelada(fresh.status, fresh.mergedIntoOrderId)
  }
  // Codex r13 #1: ¿lo cobrado cubre lo que la cuenta debe TAL COMO ESTÁ? Es lo que hoy decide el cierre. Con el importe bruto:
  // el recorte al saldo (abajo) da el mismo `isFullyPaid`.
  const cubreComoCancelada = computeOrderBalance(fresh, [
    ...previousPayments,
    { amount: amount / 100, tipAmount: tipDecimal, type: 'REGULAR' },
  ]).isFullyPaid
  // El `staffId` ya está validado contra el negocio (`validateStaffVenue`): la bitácora lo amarra por FK y un id inválido
  // revertiría el cobro. Vales: lo que los excluye es la SESIÓN v7 (`lockedAreaCheckout`): su finalización decide y
  // rechaza una orden cancelada (409 `CHECKOUT_ORDER_NOT_PAYABLE`, todo se revierte). NO `areaTicketCode`: ése sólo lo
  // escriben los vales v6, que no tienen sesión y se cobran como cualquier cuenta (revisión de 6a-2, I-1).
  // 🔴 R2-2 (R8-1): recibir dinero nunca reabre una venta CERRADA (PAID/REFUNDED leída bajo el candado), aunque esté cancelada:
  // se registra el dinero y queda cancelada con su estado de cobro. La cancelada que DEBE se reabre como siempre.
  // 🔴 Rappi 2b (T8): el estado de un pedido de Rappi lo dicta Rappi. Si lo canceló y después llega efectivo ya capturado, el dinero
  // se registra, el pedido SIGUE cancelado y se avisa (post-commit). Antes salía de CANCELADA y quedaba COMPLETED si cubría.
  const rappiCanceladaConDinero = fresh.source === 'RAPPI' && claseDeEstado(fresh.status) === 'CANCELADA' && !cobroNuevo
  const folioCambiado: FolioCambiado = {}
  const estado =
    !cobroNuevo && !lockedAreaCheckout && !esVentaCerrada(fresh.paymentStatus) && fresh.source !== 'RAPPI'
      ? await reabrirSiRecibeDinero(tx, {
          venueId,
          orderId,
          status: fresh.status,
          originSystem: fresh.originSystem,
          // Redondeo de efectivo: lo que entró es el efectivo físico (venta + propina + ajuste).
          cobrado: new Prisma.Decimal(efectivoFisicoCents(amount, tip, redondeoPedido)).dividedBy(100),
          cubreComoCancelada,
          canal: canalDeReapertura,
          idempotencyKey: input.idempotencyKey ?? null,
          staffId: effectiveStaffId ?? null,
          folioCambiado,
        })
      : fresh.status
  // 🔴 Pedidos en línea 1c, S1 (Codex plan r1 #7): una cuenta CANCELADA que se reabre por dinero ya capturado no vuelve a la
  // cocina: ni la marca durable (`kitchenPendingAt`, que el barrido arma después) ni el armado de después del commit. Su cancelación
  // ya retiró las comandas; cobrarla no es pedirla otra vez. Vale para toda cuenta cancelada, no sólo la web.
  const reabiertaDeCancelada = estado !== fresh.status
  const marcarCocinaAqui = marcarCocina && !reabiertaDeCancelada
  // hz:fb02e3e1:D7: la app ya mandó la comanda con este abono.
  const comandaConElAbono = marcarCocinaAqui && !esVentaCerrada(fresh.paymentStatus) && seCocinaConElPrimerPago(fresh)
  // La cuenta con el estado con el que RECIBE este dinero: los dos saldos se calculan con él (el cierre, con `estado`). La reapertura
  // no toca `version`, así que la CAS de abajo sigue amarrada a la versión leída.
  // 🔴 R4-2 (Codex r3; la misma raíz que la terminal): la cancelada CERRADA sigue cancelada (R2-2) pero se calcula como cuando se
  // cobró —base + IVA aparte—: con la aritmética de cancelada guardaba $150 contra $166 cobrados y gritaba un sobrepago falso.
  const cuenta = { ...fresh, status: estadoParaCalcular(estado, fresh.paymentStatus, amount + tip > 0) }

  // Con devoluciones previas el saldo NO revive (`orderBalance.ts`), pero un
  // cobro nuevo sobre esa cuenta sí se registra (`payCashOrder.refund.test.ts`):
  // lo devuelto se puede volver a cobrar. Por eso el tope es saldo + devuelto;
  // sin devoluciones, es exactamente el saldo.
  // 🔴 D19 (Codex plan r2 #1): lo devuelto que REABRIÓ ya está dentro del saldo; sumarlo otra vez se comía el cambio ($100 de
  // cuenta, abono $50 devuelto, entregan $150: registraba $150 y cambio $0). Se suma sólo lo devuelto que no reabrió.
  const saldoAntes = computeOrderBalance(cuenta, previousPayments)
  // Recheck after the Order lock: the zero-payment preflight balance can be stale.
  if (amount === 0 && tip === 0 && saldoAntes.remainingBalance.greaterThan(0.005)) {
    throw new BadRequestError(
      `Esta cuenta debe ${saldoAntes.remainingBalance.toFixed(2)}. Un cobro en $0 sólo cierra cuentas cortesiadas al 100%.`,
    )
  }
  const devueltoQueNoReabrio = saldoAntes.refundedAmount.minus(saldoAntes.reopenedAmount)
  const saldoCents = Math.max(
    0,
    pesosToCents(saldoAntes.remainingBalance.plus(devueltoQueNoReabrio.isNegative() ? 0 : devueltoQueNoReabrio).toNumber()),
  )
  // 🔴 S2: sólo el cobro NUEVO (efectivo de cajón en vivo) se recorta al saldo de HOY. Lo ya capturado —la cola sin red manda lo
  // que el aparato APLICÓ, sin el cambio (que se quedó en el aparato)— se registra tal cual: recortarlo contra un saldo que otra
  // caja movió después registraba $50 de $100 recibidos y le inventaba $50 de «cambio» que nadie entregó.
  // R2-1: la cola con H1 manda el TOTAL, no lo aplicado: se recorta como antes (efectivo de cajón).
  let cambioCents = (conH1 ? countsAsDrawerCash : cobroNuevo) ? Math.max(0, amount - saldoCents) : 0
  const saldoAntesCents = pesosToCents(saldoAntes.remainingBalance.toNumber())
  // 🔴 hz:52819893:D3 (Mesas → Pagar): la caja armó este efectivo cuando faltaban `expectedRemainingCents` y ya calculó el cambio con
  // eso. Si desde entonces lo que falta BAJÓ (otra caja abonó en ese segundo) y el importe ya no cabe, el recorte de arriba cambiaría el
  // cambio a espaldas del cajero: si la respuesta se pierde, entrega el que calculó y al cliente le falta. No se recorta: se rechaza
  // sin escribir nada (409, como la tarjeta del mismo pago mixto) y la caja relee. Un abono que todavía cabe, o un saldo que subió, no
  // se recorta y pasa como hoy. Sólo el efectivo de cajón EN VIVO (`cobroNuevo`): lo ya capturado nunca se rechaza (S1/S2, D5·B2b).
  const faltabaEnLaCaja = entrada.expectedRemainingCents
  if (cobroNuevo && faltabaEnLaCaja !== undefined && cambioCents > 0 && saldoAntesCents < faltabaEnLaCaja) {
    throw new ConflictError(
      `La cuenta ${fresh.orderNumber ?? orderId} cambió mientras se cobraba: otra caja abonó y ahora falta ` +
        `$${(saldoAntesCents / 100).toFixed(2)}. No se registró este efectivo. Vuelve a revisar la cuenta.`,
      'ORDER_BALANCE_CHANGED',
      { remainingCents: saldoAntesCents, expectedRemainingCents: faltabaEnLaCaja },
    )
  }
  let aplicadoCents = amount - cambioCents
  let amountDecimal = aplicadoCents / 100

  // 🔴 Rappi 2b (T5): pedido con repartidor propio en efectivo. El reparto lo pone el SERVIDOR con lo recibido (`amount + tip`):
  // primero lo de Rappi, luego la propina contractual, luego la venta (lo que exceda la venta es sobrepago y lo avisa S1). Así
  // «el saldo común dice saldada» implica que Rappi y la propina ya se cubrieron. Cobro nuevo o cola H1 (que manda el TOTAL): se
  // recorta a lo que falta y el resto es cambio. Dinero ya capturado: se registra completo. Otro medio (T5c): sin terceros (ese
  // dinero no está en el cajón) y se avisa. `null` fuera de este carril: nada cambia.
  const repartoAntes = saldoDeCobroDeReparto(cuenta, previousPayments)
  let tercerosCents = 0
  if (repartoAntes) {
    const aCentavos = (d: Prisma.Decimal) => pesosToCents(d.toNumber())
    const recibido = amount + tip
    // H1 recorta sólo efectivo de cajón (como su regla de siempre): una tarjeta o transferencia ya cobrada se registra completa.
    const aplicado = (conH1 && countsAsDrawerCash) || cobroNuevo ? Math.min(recibido, aCentavos(repartoAntes.totalACobrar)) : recibido
    cambioCents = recibido - aplicado
    let resto = aplicado
    tercerosCents = countsAsDrawerCash ? Math.min(resto, aCentavos(repartoAntes.tercerosPendiente)) : 0
    resto -= tercerosCents
    // Un tipo de pago que no captura propina la deja en la venta (si no, el guard de abajo rechazaría dinero ya recibido).
    const propinaCents = resolvedTender && !resolvedTender.tenderCaptureTip ? 0 : Math.min(resto, aCentavos(repartoAntes.propinaPendiente))
    resto -= propinaCents
    aplicadoCents = resto
    amountDecimal = resto / 100
    tipDecimal = propinaCents / 100
  }

  if (resolvedTender && !resolvedTender.tenderCaptureTip && tipDecimal > 0) {
    throw new BadRequestError(`La forma de pago "${resolvedTender.tenderLabel}" no acepta propina.`)
  }
  // Redondeo de efectivo: si el servidor recortó el cobro (otro aparato abonó en el mismo instante), el cajón recibe lo retenido + r,
  // nunca menos de 0; el `r` que se guarda es ése (asiento, cortes y conciliación leen la misma cifra).
  const redondeoCents = ajusteEfectivoCents(aplicadoCents + pesosToCents(tipDecimal), redondeoPedido)

  const balance = computeOrderBalance(cuenta, [...previousPayments, { amount: amountDecimal, tipAmount: tipDecimal, type: 'REGULAR' }])

  // No se BLOQUEA nada: el dinero es real y registrarlo siempre gana. Pero un
  // cobro que aterriza sobre una cuenta con devoluciones merece una mirada
  // humana, así que queda un rastro greppable — MISMO token en los cuatro
  // canales de cobro.
  if (balance.refundState !== 'NONE') {
    logger.warn('⚠️ [Reembolso] cobro sobre una cuenta con reembolsos — el saldo NO los cuenta, revisar', {
      orderId,
      venueId,
      channel: canalDeTurno,
      refundState: balance.refundState,
      refundedAmount: balance.refundedAmount.toFixed(2),
    })
  }

  const totalTip = balance.tipAmount.toNumber()
  const newTotal = balance.total.toNumber()
  const totalPaidIncludingTip = balance.paidAmount.toNumber()
  // Rappi 2b: lo que falta DESPUÉS de este cobro, por partes (null fuera del carril).
  const repartoDespues = repartoAntes
    ? saldoDeCobroDeReparto(cuenta, [
        ...previousPayments,
        { amount: amountDecimal, tipAmount: tipDecimal, thirdPartyCashAmount: tercerosCents / 100, type: 'REGULAR' },
      ])
    : null
  // En el carril de Rappi sólo queda saldada si además la propina y lo de Rappi quedaron cubiertos (una venta neta en $0 con tarifa
  // y propina no se cierra con $5); otro medio (T5c) puede saldar con la tarifa por conciliar, y se avisa.
  const cubreLoDeTerceros =
    !repartoDespues || (repartoDespues.propinaPendiente.isZero() && (repartoDespues.tercerosPendiente.isZero() || !countsAsDrawerCash))
  // Founder 3-oct: una cancelada nunca queda saldada. Con lo que debía ya salió de CANCELADA arriba; aquí sólo llega cancelada
  // la orden de una sesión de vales v7 (su finalización la rechaza y revierte todo) o una externa que no cubre (como hoy, no se
  // cierra).
  const isFullyPaid = !entrada.cierreDiferido && balance.isFullyPaid && cierreAutomaticoPermitido(estado) && cubreLoDeTerceros
  // La columna `remainingBalance` del carril es lo que falta de las tres partes: la lee el reintento (`readOrderBalanceSnapshot`).
  const remainingAfterPayment = repartoDespues
    ? isFullyPaid
      ? 0
      : repartoDespues.totalACobrar.toNumber()
    : balance.remainingBalance.toNumber()
  // 🔴 S1 (R8-1, como la terminal): dinero ya capturado sobre una venta CERRADA (leída bajo el candado) ⇒ conserva su estado, saldo
  // 0 y `cerrada`: no la vuelve a cerrar ni repite lo de saldar (inventario, lealtad, comanda, referido). El dinero se registra
  // completo y sale el aviso de sobrepago después del commit. R2-1: la cola con H1 no pasa por aquí (sin estado previo cerrado:
  // la CAS exige PENDING/PARTIAL, como antes).
  const cobro = estadoDeCobroAlRecibirDinero(conH1 ? null : fresh.paymentStatus, amount + tip > 0, {
    paymentStatus: isFullyPaid ? ('PAID' as const) : ('PARTIAL' as const),
    remainingBalance: Math.max(0, remainingAfterPayment),
  })
  const saldaAqui = isFullyPaid && !cobro.cerrada

  // 4️⃣ TRANSICIÓN CONDICIONAL (CAS). `updateMany` con la versión leída: si otro
  //    dispositivo cobró entre la relectura y este write, PostgreSQL reevalúa el
  //    WHERE contra la fila nueva, no coincide, y count = 0. Nada se escribió.
  //    Una venta cerrada se escribe sólo si SIGUE en el estado leído.
  const transition = await tx.order.updateMany({
    where: {
      id: orderId,
      venueId,
      version: fresh.version,
      paymentStatus: cobro.cerrada ? fresh.paymentStatus : { in: ['PENDING', 'PARTIAL'] },
    },
    data: {
      paymentStatus: cobro.paymentStatus,
      // 🔴 Un abono PARCIAL no toca `Order.status`. Antes escribía
      // `PENDING`, o sea que una comanda ya `CONFIRMED`/`PREPARING`
      // RETROCEDÍA de etapa porque el cliente pagó la mitad — cobrar no es
      // un evento de cocina. `status` es el interruptor "¿la cuenta sigue
      // abierta?" (las listas de cuentas abiertas y el plano de mesas
      // filtran por él); el dinero se lee de `paymentStatus`. Un cobro sólo
      // puede AVANZARLO a COMPLETED cuando la cuenta queda saldada.
      // (`payment.tpv.service`, `manualPayment.service` y el webhook de
      // cripto ya se comportaban así.)
      ...(saldaAqui ? { status: 'COMPLETED' as const } : {}),
      ...(saldaAqui ? { loyaltyEligibleAt: new Date(), loyaltyStaffId: effectiveStaffId } : {}),
      ...(saldaAqui && entrada.isOfflineReplay ? { loyaltySaleAt: horaDeLaVenta(entrada, new Date()) } : {}),
      ...((saldaAqui && marcarCocinaAqui) || comandaConElAbono ? { kitchenPendingAt: new Date() } : {}),
      paidAmount: new Prisma.Decimal(totalPaidIncludingTip),
      remainingBalance: cobro.remainingBalance,
      tipAmount: totalTip,
      total: new Prisma.Decimal(newTotal),
      splitType: 'FULLPAYMENT',
      version: { increment: 1 },
      // Vales por área: al quedar pagada, la cuenta deja de estar reclamada por
      // la caja. El claim ya no significa nada y arrastrarlo confundiría la
      // pantalla de "vales pendientes".
      ...(saldaAqui && fresh.areaTicketCode ? { claimedByTerminalId: null, claimedAt: null } : {}),
    },
  })
  if (transition.count === 0) {
    const conflict: any = new Error('PAY_CASH_CAS_LOST')
    conflict.code = 'PAY_CASH_CAS_LOST'
    throw conflict
  }

  // La orden ya ganó su CAS; ahora el cobro reclama el turno dentro de
  // esta misma tx y antes de crear el Payment. Si el cierre ganó, el
  // Payment queda sin turno y se audita abajo, sin tocar el corte firmado.
  const shiftAmount = new Prisma.Decimal(amountDecimal)
  const shiftTip = new Prisma.Decimal(tipDecimal)
  const ventaDeLaCola = await ventaDeLaColaEnTx(tx, venueId, {
    shiftIdDeLaVenta: entrada.shiftIdDeLaVenta,
    // vc-r7 #2: también en línea. El cobro hecho con la caja A abierta va a A (o aparte con aviso si ya la firmaron), nunca a la que se
    // abrió después de su toque. Sólo `/pay` la pasa (y la cola); sin ella, como siempre.
    cashDrawerSessionId: entrada.cashDrawerSessionId,
    porConciliar: entrada.turnoPorConciliar === true,
    turnoDelServidor: entrada.turnoDelServidor === true,
  })
  const shiftClaim = await claimShiftForCapturedPayment(tx, {
    venueId,
    amountPesos: shiftAmount,
    tipPesos: shiftTip,
    // La Order cuenta al primer cobro canónico; dos abonos del mismo
    // ticket nunca cuentan dos órdenes.
    incrementTotalOrders: !previousPayments.some(payment => payment.type !== 'REFUND'),
    orderId,
    // S3: el turno de la venta de la cola (TPV: `shiftIdDeLaVenta`; POS: el ligado a la caja capturada), si su caja cerró, y la caja
    // sin turno que se relee tras el claim. Todo por `entradaDelClaim` (Codex r5 código #1).
    ...entradaDelClaim(ventaDeLaCola),
  })
  if (saldaAqui && fresh.workOrderId) await ventaDeEncargoEnSuTurnoTx(tx, { orderId, shiftId: shiftClaim.shiftId })

  // Rappi 2b: el tipo de pago del canal (lo creó la ingesta) para congelar su comisión en el cobro en efectivo.
  // Codex código r1 #4: también cuando el cobro llega con el «Efectivo» del catálogo (método CASH); un vale que cuenta como efectivo
  // (método OTHER) conserva el suyo.
  const tenderDelCanal =
    repartoAntes && countsAsDrawerCash && (!resolvedTender || resolvedTender.method === 'CASH')
      ? await tx.venueTenderType.findFirst({
          where: { venueId, normalizedName: normalizeTenderName(deliveryTenderLabel('RAPPI')) },
          select: { id: true, revision: true, name: true, commissionPercent: true },
        })
      : null

  // 5️⃣ El Payment se crea DESPUÉS de ganar la transición. Si la CAS falla, este
  //    insert nunca ocurre — que es exactamente lo que evita el segundo cobro.
  // S6: el efectivo de la terminal es `TPV`, como en `/tpv`. Lo que sólo se REGISTRA (tarjeta de otra terminal, transferencia) sigue
  // `OTHER` aunque venga de la terminal: tarjeta + `TPV` es «se devuelve en el lector» (`seDevuelveEnTerminal`) y nunca pasó por él.
  const paymentSource = countsAsDrawerCash ? (entrada.terminalId ? 'TPV' : 'APP') : 'OTHER'
  const externalSource = countsAsDrawerCash ? null : input.externalSource?.trim()?.slice(0, 50) || null

  // D1 «fotocopia del ticket»: sólo si cuadra EXACTO con lo que quedó en este pago (sin propina). Si el servidor recortó el efectivo,
  // ya no es el papel de este cobro: la parte sale como hoy. Nunca frena el cobro.
  const copiaDelTicket = copiaQueCuadra(entrada.lineasDelTicket, Math.round(amountDecimal * 100))
  if (entrada.lineasDelTicket != null && !copiaDelTicket) {
    logger.warn(`payCash: la copia del ticket no cuadra con lo cobrado o no cabe; no se guarda (orden ${orderId})`)
  }
  // hz:a029cb6b:D28: el único cobro de la venta y al centavo: el comprobante enseña sus productos y descuentos, no «Pago parcial».
  const cobraLaCuentaCompleta = saldaAqui && previousPayments.length === 0 && balance.total.eq(balance.paidAmount)
  const guardarCopia = copiaDelTicket && !(cobraLaCuentaCompleta && copiaSinProductos(copiaDelTicket))
  const datosDelCobro = {
    ...(guardarCopia ? { lineasDelTicket: copiaDelTicket } : {}),
    ...tarjetaPorConfirmarParaGuardar(entrada.tarjetaPorConfirmar),
  }

  const horaDelAparatoDelCobro = entrada.createdAt
    ? null
    : horaRealDelAparato(
        {
          isOfflineReplay: entrada.isOfflineReplay,
          createdAtLocal: entrada.horaDelAparato !== undefined ? entrada.horaDelAparato : entrada.createdAtLocal,
        },
        llegadaDeLaPeticion(entrada.llegada),
      )
  // Varias cajas (D-M4): la caja en que se hizo el cobro (la sesión o el turno que capturó la venta de la cola, si no lo que dijo el
  // cobro o el aparato); la extensión la pone en este create.
  const cajaDelCobroPreparada = await prepararCajaDelCobro(tx, venueId, {
    sesionCapturadaId: ventaDeLaCola.cajaId ?? null,
    turnoCapturadoId: entrada.turnoDelServidor === true ? null : (entrada.shiftIdDeLaVenta ?? null),
    clientCreatedAt: horaDelAparatoDelCobro,
    deTerminal: !!entrada.terminalSerial,
  })

  const newPayment = await tx.payment.create({
    data: {
      venueId,
      orderId,
      createdAt: entrada.createdAt,
      // D93 («B», como Square): la hora del aparato del cobro de la cola, SÓLO para reportes; `createdAt` sigue siendo la llegada.
      // Con una fecha contable explícita (operación compuesta, nunca de la cola) no se escribe: su `createdAt` ya es la que vale.
      // La cota de 24 h se mide contra la LLEGADA de la petición (Codex D93 r2 #2), no contra el momento de escribir.
      // (propiedad escrita, no `...`: la gramática cerrada del cobro, paymentShiftClaim.callers.guard)
      clientCreatedAt: horaDelAparatoDelCobro,
      processorData: Object.keys(datosDelCobro).length > 0 ? (datosDelCobro as unknown as Prisma.InputJsonValue) : undefined,
      amount: amountDecimal,
      tipAmount: tipDecimal,
      // Redondeo de efectivo: el ajuste del cajón, aparte de la venta (que queda exacta).
      cashRoundingAmount: redondeoCents / 100,
      method: resolvedTender?.method ?? paymentMethod,
      status: 'COMPLETED',
      type: 'REGULAR',
      splitType: 'FULLPAYMENT',
      source: paymentSource,
      terminalId: entrada.terminalId ?? null,
      externalSource,
      fundsFlow: resolvedTender ? resolvedTender.fundsFlow : fundsFlow,
      processedById: effectiveStaffId,
      shiftId: shiftClaim.shiftId,
      // D4: su efectivo ya lo contó el cajón de SU turno (cerrado); la marca le dice al barrido del cajón que no lo adopte.
      // S3: la venta apartada por su caja cerrada sin turno lleva su propia marca (mismo trato: ni cajón de hoy ni corte por su orden).
      // Codex r6 código #1: lleva su caja capturada, para que el barrido la reponga ahí y no por la hora del cobro. hz:de3ca3e4:D1 (#3):
      // también la apartada, para que el barrido la reponga en ESA caja si la cerró el sistema sin conteo.
      posRawData: marcasDeLaVenta(
        marcasDeVentaApartada({ saleShiftId: shiftClaim.saleShiftId, saleDrawerId: shiftClaim.saleDrawerId }),
        marcaDeCajaDeLaVenta(ventaDeLaCola.cajaId),
      ),
      // 🛡️ Llave de idempotencia: el índice único [venueId, idempotencyKey]
      // hace que un reintento del cliente choque (P2002) o se atrape arriba,
      // nunca cree un segundo pago.
      idempotencyKey: input.idempotencyKey ?? null,
      // Cash payments have no card data or merchant account
      merchantAccountId: null,
      feePercentage: 0,
      feeAmount: 0,
      netAmount: amountDecimal + tipDecimal,
      // Snapshots inmutables del tender (todos resueltos por el server). Editar
      // el catálogo mañana NO reinterpreta este cobro.
      // Rappi 2b (comisión del canal, Codex r3 #2): sin tender propio, el cobro en efectivo de un pedido de Rappi congela el tipo de
      // pago «Rappi» y su comisión sobre la venta (sin propina ni terceros), como la ingesta de un pedido pagado en línea. Sigue
      // siendo efectivo de cajón (`fundsFlow` CASH_DRAWER manda) y la forma SAT sale del método (01), no la del canal.
      tenderTypeId: tenderDelCanal?.id ?? resolvedTender?.tenderTypeId,
      tenderRevision: tenderDelCanal?.revision ?? resolvedTender?.tenderRevision,
      tenderLabel: tenderDelCanal?.name ?? resolvedTender?.tenderLabel ?? maquina?.tenderLabel,
      tenderCountsAsCash: tenderDelCanal ? true : (resolvedTender?.tenderCountsAsCash ?? maquina?.tenderCountsAsCash),
      tenderCaptureTip: tenderDelCanal ? true : resolvedTender?.tenderCaptureTip,
      // La forma SAT sale del «Efectivo» elegido (01) o, sin tender, del método: nunca la del tipo de pago del canal.
      tenderSatFormaPago: resolvedTender?.tenderSatFormaPago ?? maquina?.tenderSatFormaPago,
      cashMachineRef: maquina?.cashMachineRef ?? null,
      tenderCommissionPercent: tenderDelCanal ? tenderDelCanal.commissionPercent : resolvedTender?.tenderCommissionPercent,
      tenderCommissionAmount: tenderDelCanal
        ? computeTenderCommission(tenderDelCanal.commissionPercent, new Prisma.Decimal(amountDecimal))
        : resolvedTender
          ? computeTenderCommission(resolvedTender.tenderCommissionPercent, new Prisma.Decimal(amountDecimal))
          : undefined,
      // Rappi 2b (T3): lo cobrado por cuenta de Rappi, en la MISMA transacción que el cobro. Fuera de `amount`/`tipAmount`.
      thirdPartyCashAmount: repartoAntes && countsAsDrawerCash ? new Prisma.Decimal(tercerosCents / 100) : undefined,
    },
  })

  await recordPendingPaymentShiftReconciliation(tx, {
    reconciliationEnabled,
    claim: shiftClaim,
    venueId,
    paymentId: newPayment.id,
    orderId,
    staffId: effectiveStaffId ?? null,
    channel: canalDeTurno,
    amountPesos: shiftAmount,
    tipPesos: shiftTip,
  })

  // 🔴 S9 v5 (B3): la nota del dinero que ENTRA, con lo mismo que se escribió en la fila, en PESOS (`amountDecimal` y `tipDecimal`,
  // ya recortados y repartidos; `entrada.amountCents` son centavos). Un folio «Nadie» anulado avisa una vez y renueva su recuperación;
  // fuera de `WEB` no consulta nada.
  await notarDineroEnFolioCerradoEnTx(tx, {
    venueId,
    orderId,
    entra: new Prisma.Decimal(amountDecimal).plus(tipDecimal),
    source: fresh.source,
    reabierta: reabiertaDeCancelada,
    canal: canalDeReapertura,
    paymentId: newPayment.id,
    idempotencyKey: input.idempotencyKey ?? null,
    staffId: effectiveStaffId ?? null,
  })

  // Create VenueTransaction for financial tracking
  await tx.venueTransaction.create({
    data: {
      venueId,
      paymentId: newPayment.id,
      type: 'PAYMENT',
      grossAmount: amountDecimal + tipDecimal,
      feeAmount: 0,
      netAmount: amountDecimal + tipDecimal,
      status: 'SETTLED', // Cash is immediately settled
    },
  })

  // Create payment allocation
  await tx.paymentAllocation.create({
    data: {
      paymentId: newPayment.id,
      orderId,
      amount: amountDecimal,
    },
  })

  const areaFinalization = await areaTicketPayment.finalizeAreaTicketPaymentInTransaction(tx, {
    venueId,
    orderId,
    paymentId: newPayment.id,
    fullyPaid: isFullyPaid,
    staffId: effectiveStaffId,
    // S1 (R9-1, como la terminal): sobre una venta ya cerrada, la finalización concilia el cobro capturado —sin volver a consumir
    // lo que ya tomó su vale de inventario— y decide bajo sus candados si es el primer saldado (`primerSaldado`).
    reconcileCapturedPayment: cobro.cerrada,
    marcarCocina: marcarCocinaAqui,
    locked: lockedAreaCheckout,
  })
  // Quién corre los efectos de saldar: el cobro que la saldó, o el que recupera el saldado de un vale (venta cerrada por el barrido).
  const efectosDeSaldar = saldaAqui || areaFinalization.primerSaldado === true

  // 🔴 Posting durable (fase 2, auditoría 2026-08-12): el "vale de
  // deducción" nace EN ESTA transacción — si el proceso muere después del
  // commit y antes de deducir, queda un posting PENDING visible que el
  // job de respaldo reaplica, en vez de una deducción perdida invisible.
  // Área-tickets: su propia finalización ya dedujo y dejó su vale SKIPPED
  // (`AREA_TICKET_TRANSACTIONAL`, R10-1) en esta misma transacción — aquí no se crea otro.
  let postingId: string | null = null
  if (saldaAqui && !areaFinalization.areaTicketOrder) {
    const { createSalePostingInTx } = await import('@/services/inventory/inventoryPosting.service')
    const txItems = await tx.orderItem.findMany({
      where: { orderId },
      include: { modifiers: { include: { modifier: true } } },
    })
    const posting = await createSalePostingInTx(tx, {
      venueId,
      orderId,
      items: txItems as any,
      staffId: effectiveStaffId,
    })
    postingId = posting?.id ?? null
    // R8 (tarjetas de regalo): la cuenta de tarjetas que queda pagada activa sus sobres en ESTA transacción.
    await alQuedarPagadaEnTx(tx, { venueId, orderId, staffId: effectiveStaffId ?? null, items: txItems })
  } else if (cobro.cerrada && !areaFinalization.areaTicketOrder) {
    // S0.3: dinero ya capturado sobre una venta CERRADA (S1): sin efectos de saldar, pero una cuenta de tarjetas devuelta deja su
    // anomalía en ESTA transacción (no reactiva sobres: la función es idempotente). Sin renglón de tarjeta, sale sin consultar sobres.
    // `findFirst` y no un `findMany` con tope de 1: la ventana de `findManySinTopeGuard` vería ese tope y daría por acotado el
    // `txItems` de arriba, que no lo está.
    const renglonDeTarjeta = await tx.orderItem.findFirst({ where: { orderId, ...WHERE_RENGLON_DE_TARJETA }, select: { giftCardId: true } })
    await alQuedarPagadaEnTx(tx, {
      venueId,
      orderId,
      staffId: effectiveStaffId ?? null,
      items: renglonDeTarjeta ? [renglonDeTarjeta] : [],
    })
  }

  // FT-GRAVES S-EF (medido el 8-oct): el MISMO gancho de comisión que la terminal, con el dinero, en esta transacción. Sin
  // él, este cobro y la cola sin red `PAY_CASH` (que lo reutiliza) no comisionaban. Un efecto por cobro: no se duplica.
  await enqueuePaymentCommissionInTx(tx, newPayment.id)
  // S3 (Codex plan r3 #6): la venta apartada —su turno o su caja ya cerrados— deja en ESTA transacción la obligación durable de avisar
  // al gerente; el trabajador de efectos es el único emisor (sin carrera con un aviso directo) y reintenta hasta que conste.
  if (shiftClaim.saleShiftId || shiftClaim.saleDrawerId) {
    await enqueuePaymentEffect(tx, {
      venueId,
      paymentId: newPayment.id,
      orderId,
      kind: 'AVISO_TURNO_CERRADO',
      dedupeKey: 'aviso-turno-cerrado:' + newPayment.id,
      payload: {
        externalId: input.idempotencyKey ?? orderId,
        montoCents: amount,
        orderId,
        terminalSerial: entrada.terminalSerial ?? null,
        // Redondeo de efectivo: el aviso dice el efectivo retenido con su ajuste (de lo GUARDADO, no de lo pedido).
        ...(countsAsDrawerCash
          ? {
              cashRoundingCents: redondeoCents,
              cashRetainedCents: aplicadoCents + pesosToCents(tipDecimal) + tercerosCents + redondeoCents,
            }
          : {}),
      },
    })
  }
  // hz:e37ffebf:D4: la calificación del cliente, con el mismo efecto durable y la misma llave que la terminal: una reseña por pago.
  if (entrada.reviewRating !== undefined) {
    await enqueuePaymentEffect(tx, {
      venueId,
      paymentId: newPayment.id,
      orderId,
      kind: 'REVIEW',
      dedupeKey: 'review:' + newPayment.id + ':v1',
      payload: { rating: entrada.reviewRating, servedById: effectiveStaffId ?? null },
    })
  }
  // Referido: obligación durable con el dinero, como la terminal (`payment.tpv.service.ts`). Si el proceso muere antes
  // de la llamada directa de abajo, el worker de efectos la completa; el consumidor deduplica.
  if (efectosDeSaldar) {
    await enqueuePaymentEffect(tx, {
      venueId,
      paymentId: newPayment.id,
      orderId,
      kind: 'REFERRAL',
      dedupeKey: 'referral:' + orderId + ':v1',
      payload: { expectsSettlement: true },
    })
  }
  // hz:de3ca3e4:D1 (plan v12 §3): la caja ABIERTA al cobrar se lee aquí y es la captura del cobro en línea (va a ESA gaveta: normal, o
  // «llegó después» si la firman antes de anotarlo). Una gaveta abierta DESPUÉS del cobro no se lo queda. La venta de un turno o caja ya
  // cerrados (D4/S3) y la de la cola con su caja ya traen su captura en las marcas del pago.
  // Varias cajas (Task 5): la abierta de la caja DEL COBRO (la que `prepararCajaDelCobro` le puso al pago); «Ninguna», ninguna.
  const cajaAlCobrar =
    shiftClaim.saleShiftId || shiftClaim.saleDrawerId
      ? null
      : ventaDeLaCola.cajaId
        ? await tx.cashDrawerSession.findFirst({
            where: {
              id: ventaDeLaCola.cajaId,
              venueId,
              OR: [{ status: 'OPEN' }, { status: 'CLOSED', actualAmount: null, closedByStaffId: null }],
            },
            select: { id: true, openedAt: true },
          })
        : // Codex v12 r1 #1 / v12.3 B1: esa caja se GUARDA en el pago (la marca `cajaDeLaVenta`), en esta misma transacción, por el ayudante
          // común de todos los escritores de efectivo. Así, si alguien firma antes de que se anote el movimiento, el barrido de la firma lo
          // encuentra y entra NORMAL a ese corte. Lo cobrado, según el aparato, antes de que abriera no se guarda (lo decide la regla de hoy).
          await guardarLaCajaDelCobroEnTx(tx, {
            venueId,
            paymentId: newPayment.id,
            caja: cajaDelCobroPreparada,
            llegada: newPayment.createdAt,
            horaDelCobro: newPayment.horaDelCobro ?? null,
            efectivo: countsAsDrawerCash,
            pedida: entrada.cajaDelCambio ?? null,
          })
  await input.dentroDeLaTx?.(tx, { orderId, paymentId: newPayment.id })

  return {
    cajaAlCobrarId: cajaAlCobrar?.id ?? null,
    cajaAlCobrarEsDeLaVenta: Boolean(ventaDeLaCola.cajaId),
    cajaAlCobrarAbrio: cajaAlCobrar?.openedAt ?? null,
    newPayment,
    paymentStatus: cobro.paymentStatus,
    isFullyPaid: efectosDeSaldar,
    ventaCerrada: cobro.cerrada,
    reabiertaDeCancelada,
    comandaConElAbono,
    ...(folioCambiado.estado ? { folioCambiado } : {}),
    cuentaPropiaVivaAlCobrar: claseDeEstado(fresh.status) === 'VIVA' && fresh.originSystem === 'AVOQADO' && fresh.source !== 'RAPPI',
    aplicadoCents,
    cambioCents,
    redondeoCents,
    saldoAntesCents,
    propinaCents: pesosToCents(tipDecimal),
    tercerosCents: repartoAntes && countsAsDrawerCash ? tercerosCents : 0,
    areaTicketOrder: areaFinalization.areaTicketOrder,
    areaTicketSessionId: areaFinalization.sessionId,
    tableId: fresh.tableId,
    postingId,
    // 🔴 Los MISMOS valores que se acaban de persistir arriba (que van en
    // pesos), no un recálculo: la respuesta no puede contradecir a la
    // base. `pesosToCents` es la única conversión, ya en la frontera.
    // Una venta cerrada responde PAID con saldo 0 aunque siga REFUNDED: no debe nada.
    balance: {
      remainingBalanceCents: pesosToCents(cobro.remainingBalance),
      orderPaymentStatus: isFullyPaid || cobro.cerrada ? 'PAID' : 'PARTIAL',
      orderTotalCents: pesosToCents(newTotal),
      totalPaidCents: pesosToCents(totalPaidIncludingTip),
    },
    loyaltyBase: Math.max(0, newTotal - totalTip),
    tenderResuelto: resolvedTender,
    mesaAjena: mesaAjenaBajoCandado,
    avisoRappi: rappiCanceladaConDinero
      ? 'RAPPI_CASH_ON_CANCELLED_ORDER'
      : repartoAntes && !countsAsDrawerCash
        ? 'RAPPI_CASH_ORDER_OTHER_MEDIUM'
        : null,
  }
}

export async function payCashOrder(venueId: string, orderId: string, input: CashPaymentInput): Promise<CashPaymentResponse> {
  const amount = input.amount
  const tip = input.tip || 0

  logger.info(`💵 [ORDER.MOBILE] Recording cash payment | venue=${venueId} | order=${orderId} | amount=${amount} cents | tip=${tip} cents`)
  // D5 (mesas40): sólo se GRITA. Ni recorte ni 400: recortar el cambio altera lo registrado (aplicado = recibido −
  // cambio) y un rechazo perdería cobros que YA ocurrieron fuera (tarjeta de una terminal ajena, transferencia). El
  // tope de verdad va en el teclado del aparato, antes de confirmar; pasar de él aquí es un cliente raro o la API cruda.
  if (amount > MAX_TERMINAL_PAYMENT_CENTS) {
    logger.error('🚨 [Sobrepago] payCash recibió más que el tope del teclado; se registra exacto como siempre', {
      venueId,
      orderId,
      amountCents: amount,
      topeCents: MAX_TERMINAL_PAYMENT_CENTS,
      method: input.method ?? 'CASH',
      idempotencyKey: input.idempotencyKey ?? null,
    })
  }

  // Find and validate order
  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      paymentStatus: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      total: true,
      remainingBalance: true,
      // Rappi 2b: ¿es del carril de efectivo con dinero de terceros? (el cambio de un reintento se calcula distinto)
      thirdPartyCashDue: true,
      venueId: true,
      tableId: true,
      areaTicketCheckoutSession: { select: { id: true } },
      // Lealtad: el cliente heredado es el respaldo cuando no hay OrderCustomer.
      customerId: true,
      customer: { select: { id: true, firstName: true, lastName: true } },
      // D13: la cuenta ya está guardada a nombre del vendedor que manda el aparato.
      servedById: true,
      createdById: true,
      venue: { select: { salesEnabled: true } },
      originSystem: true,
      mergedIntoOrderId: true,
    },
  })

  if (!order) {
    throw new NotFoundError('Order not found')
  }
  // S7 (hz:14c40593:D4): se juntó mientras el dinero viajaba ⇒ se cobra donde quedaron sus productos. Un $0 no es dinero: como hoy.
  // En vivo, si es un cobro nuevo o dinero ya cobrado (una transferencia) se sabe bajo el candado: ahí se lanza `SeJuntoLaCuenta`.
  const cuentaPedida = input.cuentaPedida ?? orderId
  const sigueASusProductos = cuentaPedida !== orderId
  const yaCobrado = input.isOfflineReplay === true || input.cuentaPedida !== undefined
  const quedoEn = hayDineroQueSeGuarda(amount, tip)
    ? await cuentaDeLoQueYaPaso(prisma, venueId, order, input.idempotencyKey, !yaCobrado)
    : null
  if (quedoEn) {
    const cobro = await payCashOrder(venueId, quedoEn.id, {
      ...input,
      mesaAjena: undefined,
      separacionesRevisadas: undefined,
      // La versión que leyó es de la cuenta que pidió: con la de otra no se compara.
      loQueVio: input.loQueVio && { ...input.loQueVio, version: undefined },
      cuentaPedida,
    })
    return { ...cobro, orderId, cuentaAparte: cobro.cuentaAparte ?? { orderId: quedoEn.id, orderNumber: quedoEn.orderNumber } }
  }
  if (order.areaTicketCheckoutSession && !input.idempotencyKey) {
    throw new BadRequestError('Las ventas con vales requieren idempotencyKey. Reintenta el mismo pago con una llave estable.')
  }

  /**
   * 🔴 R8 (rediseño de la familia «el reintento con la misma llave responde distinto a la primera vez»: Codex r5 #2, r6 #2, r7 #1).
   * La ÚNICA respuesta de una llave ya usada, igual venga de la consulta rápida (abajo), del punto bajo el candado
   * (`CobroYaRegistrado`), de la carrera P2002 o de la CAS perdida. R5-2: sólo un cobro COMPLETADO de esta orden es «la misma
   * operación» y se devuelve; un intento FAILED, una devolución o una llave de otra orden ⇒ 409 sin escribir nada.
   */
  /**
   * S7: la venta de la cola de una terminal que llegó con problema avisa al gerente: el total ya no es lo cobrado (saldo o sobrepago de
   * la orden). S3: la venta APARTADA (turno o caja ya cerrados) ya no avisa desde aquí: su aviso es el efecto durable `AVISO_TURNO_CERRADO`,
   * nacido en la transacción del cobro (`registrarAbonoEnTx`).
   * 🔴 Codex servidor r1 #6: sale de datos DURABLES (la marca del pago y el saldo guardado de la orden) para que el reintento idempotente
   * lo repita: si el servidor murió entre el commit y el aviso, el siguiente intento lo manda; si no, lo absorbe el dedupe del aviso.
   */
  const avisarSiLlegoConProblema = (
    _posRawData: Prisma.JsonValue | undefined,
    saldo: Partial<OrderBalanceSnapshot>,
    abonoQueLaTerminalEsperaba: boolean,
  ): void => {
    const delAviso = { externalId: input.idempotencyKey ?? orderId, orderId, montoCents: amount }
    // S3: el aviso de venta apartada (`TURNO_CERRADO`) ya no sale de aquí: lo manda el efecto durable `AVISO_TURNO_CERRADO`.
    const saldoCents = saldo.remainingBalanceCents ?? 0
    const sobrepagoCents =
      saldo.totalPaidCents !== undefined && saldo.orderTotalCents !== undefined ? saldo.totalPaidCents - saldo.orderTotalCents : 0
    // hz:bdd815fd:D2 (encargo 8cfa9e): un saldo que la terminal ya sabía que iba a quedar (abono parcial de Mesas, que la TPV manda
    // por la cola también con red) no es «una venta sin conexión que no cuadra». Lo decide `abonoEsperadoAlCobrar`, sólo en el cobro
    // nuevo; el reintento avisa como antes. El sobrepago avisa siempre, como antes.
    // S7: lo que falta en la cuenta a la que siguió a sus productos tampoco es un saldo que no cuadre.
    if ((saldoCents > 1 && !abonoQueLaTerminalEsperaba && !sigueASusProductos) || sobrepagoCents > 1) {
      avisarSiEsDeLaColaDeTerminal(venueId, input, 'PRECIO_CAMBIADO', {
        ...delAviso,
        motivo:
          saldoCents > 1
            ? `quedó un saldo pendiente de $${(saldoCents / 100).toFixed(2)}`
            : `se registraron $${(sobrepagoCents / 100).toFixed(2)} de más`,
      })
    }
  }

  /**
   * hz:bdd815fd:D2 (encargo 8cfa9e): en Mesas la TPV manda TODO el efectivo por la cola, también con red, así que un abono parcial a
   * propósito ($20 de una cuenta de $50) avisaba «una venta sin conexión no cuadra». Sólo el cobro NUEVO puede callar ese aviso, y
   * sólo si se cumple TODO (si falta algo, avisa como antes):
   *  - la terminal dijo cuánto creía que debía la cuenta ANTES de cobrar (`saldoEsperadoSinRed`) y el servidor, bajo el candado,
   *    debía eso mismo (±1 centavo): el saldo que queda es el que la terminal sabía;
   *  - el cobro llegó EN VIVO (`llegoEnVivo`): con la red caída, otra caja pudo separar productos y agregar una ronda que deje el
   *    mismo saldo por casualidad (Codex r5 #1); el cobro que de verdad viajó sin red avisa como antes;
   *  - la cuenta era propia de Avoqado y estaba viva (`cuentaPropiaVivaAlCobrar`): anulada, borrada (r3, r4), de SoftRestaurant, de
   *    una plataforma o de Rappi (r1 #3, r5 #2) avisa como antes; y no se reabrió ni trae aviso de Rappi.
   * El reintento no conoce el saldo de antes y el de ahora pudo moverlo otro abono, un cupón o un pago confirmado tarde (r1 #1, r2):
   * avisa como antes, aunque sea de más en ese caso raro. El sobrepago avisa siempre.
   */
  const abonoEsperadoAlCobrar = (cobro: {
    saldoAntesCents: number
    cuentaPropiaVivaAlCobrar: boolean
    reabiertaDeCancelada: boolean
    avisoRappi: string | null
  }): boolean =>
    order.thirdPartyCashDue == null &&
    cobro.cuentaPropiaVivaAlCobrar &&
    !cobro.reabiertaDeCancelada &&
    cobro.avisoRappi == null &&
    llegoEnVivo(input) &&
    input.saldoEsperadoSinRed !== undefined &&
    Math.abs(input.saldoEsperadoSinRed.antesCents - cobro.saldoAntesCents) <= 1

  const responderConElCobroDeLaLlave = async (pago: CobroDeLaLlave, via: string): Promise<CashPaymentResponse> => {
    assertLlaveEsEsteCobro(pago, orderId)
    logger.info(`🔄 [ORDER.MOBILE] Reintento idempotente (${via}, key=${input.idempotencyKey}) — devuelvo el pago existente ${pago.id}`)
    await liberarMesaSiQuedoSaldada(venueId, order.tableId, orderId)
    // El saldo REAL de la orden ahora (relectura): quien reintenta la parte 1 de un cobro dividido sigue viendo lo que falta.
    const saldo = await readOrderBalanceSnapshot(venueId, orderId)
    avisarSiLlegoConProblema(pago.posRawData, saldo, false)
    // S3 (Codex r1 código #5): el pago apartado de antes del efecto durable recibe aquí su aviso faltante (idempotente).
    await asegurarAvisoDeVentaApartada({
      venueId,
      paymentId: pago.id,
      orderId,
      status: pago.status,
      posRawData: pago.posRawData,
      externalId: input.idempotencyKey ?? orderId,
      montoPesos: pago.amount,
      terminalSerial: input.terminalSerialNumber ?? null,
    })
    return {
      paymentId: pago.id,
      orderId,
      orderNumber: order.orderNumber,
      // 🔴 `pesosToCents`, no un `* 100` pelón: reconstruir desde el Decimal guardado dejaba ruido de float (`19.99 → 1998.99…`).
      amount: pesosToCents(Number(pago.amount)),
      tipAmount: pesosToCents(Number(pago.tipAmount)),
      cashRetainedCents: retenidoDelCobro(pago),
      cashRoundingCents: redondeoDelCobro(pago),
      ...(order.thirdPartyCashDue != null
        ? {
            deliveryCashAllocation: {
              saleCents: pesosToCents(Number(pago.amount)),
              tipCents: pesosToCents(Number(pago.tipAmount)),
              thirdPartyCents: pesosToCents(Number(pago.thirdPartyCashAmount ?? 0)),
            },
          }
        : {}),
      // Rappi 2b: en el carril el servidor repartió lo recibido (`amount + tip`), así que el cambio es lo recibido menos lo retenido.
      changeCents:
        order.thirdPartyCashDue != null ? Math.max(0, amount + tip - retenidoDelCobro(pago)) : cambioDeReintento(amount, pago.amount),
      // El método REAL del pago que ya existe: devolver 'CASH' fijo reportaría como efectivo el reintento de un cobro con tarjeta.
      method: pago.method as CashPaymentResponse['method'],
      status: 'COMPLETED',
      digitalReceipt: pago.receipts?.[0] ? mapDigitalReceiptResponse(pago.receipts[0], await resolveAutofacturaAvailable(orderId)) : null,
      ...saldo,
    }
  }

  // 🛡️ El pago que YA tiene esta llave (si lo hay): la consulta rápida, antes de cualquier regla. Decide lo mismo que el punto bajo el
  // candado (R8, dentro de la transacción) y con `soloRecuperarPago` decide si esta petición puede seguir siquiera.
  const existingByKey = input.idempotencyKey
    ? await prisma.payment.findUnique({
        where: { venueId_idempotencyKey: { venueId, idempotencyKey: input.idempotencyKey } },
        include: { receipts: RECIBO_CANONICO },
      })
    : null
  // 🔴 R5-1: autorizada SÓLO a recuperar. Sin un cobro completado de esta orden con esa llave, el mismo 403 de mesa ajena — nunca el
  // camino del pago nuevo.
  if (input.soloRecuperarPago && !(existingByKey && esCobroCompletadoDeLaOrden(existingByKey, orderId))) {
    throw new MesaAjenaSoloRecuperacion(input.soloRecuperarPago)
  }
  // D20: sólo devolver. Va antes de cualquier regla y de cualquier escritura: sin el cobro de la llave, un 409 y nada más.
  if (input.soloDevolverElCobroDeLaLlave && !(existingByKey && esCobroCompletadoDeLaOrden(existingByKey, orderId))) {
    throw new ConflictError('No hay un cobro registrado con esta llave en esta cuenta.', 'COBRO_DE_LA_LLAVE_NO_ENCONTRADO')
  }
  // 🛡️ IDEMPOTENCIA — defensa PRINCIPAL contra doble-cobro en reintentos del outbox/cola offline (el guard de venta cerrada sólo
  // protege pagos COMPLETOS; un abono re-encolado crearía un segundo Payment). Mismo patrón que recordFastPayment. R8: va ANTES de
  // la guarda de $0 (un reintento no se juzga contra el saldo de hoy).
  if (existingByKey) return responderConElCobroDeLaLlave(existingByKey, 'consulta rápida')
  // hz:ddfcd1d0:D5 (Codex r3 #1): un almacén o una sucursal con las ventas apagadas no cobra una cuenta, ni en vivo ni desde la cola.
  // Después de la llave: el reintento de un cobro ya registrado responde como la primera vez.
  // Codex r5 #5: el pedido que vendió OTRO sistema (Rappi con repartidor propio, POS externo) ya se vendió; su efectivo ya está en
  // la mano y se registra (dinero ya recibido, igual que el aprobado del banco), con aviso tras el commit.
  const efectivoDeUnPedidoExterno = order.originSystem !== 'AVOQADO'
  if (order.venue?.salesEnabled === false && !efectivoDeUnPedidoExterno) await assertVenueSalesEnabled(venueId)

  // Redondeo de efectivo: el POS es el único que decide `r` (ya tomó ese efectivo, como `cashTendered`). Aquí sólo su forma: el redondeo
  // real del modo con que lo calculó el aparato sobre venta + propina (nunca el modo vigente ni el saldo), y sólo con efectivo de siempre.
  // Lo demás (reparto de plataforma, tipo de pago resuelto) se revisa bajo el candado (`registrarAbonoEnTx`). Va DESPUÉS de la llave:
  // un reintento se juzga por su cobro, no por las reglas de hoy (R8).
  const redondeoCents = input.cashRoundingCents ?? 0
  if (
    redondeoCents !== 0 &&
    ((input.method ?? 'CASH') !== 'CASH' ||
      input.tenderTypeId != null ||
      !esRedondeoValido(amount + tip, redondeoCents, input.cashRoundingMode))
  ) {
    throw new BadRequestError('El redondeo de efectivo no corresponde a este cobro. Vuelve a cobrar con la versión más reciente de la app.')
  }

  // 🔴 Cobro en $0 — cerrar una cuenta cortesiada al 100%.
  //
  // Una cuenta con artículos cuyo total quedó en 0 (cortesía completa, o un
  // descuento que se come el total) NO tenía forma de cerrarse: `compWholeOrder`
  // pone los artículos en 0 pero no toca `paymentStatus`, y este endpoint
  // rechazaba `amount = 0`. Resultado: la mesa se quedaba ocupada para siempre.
  //
  // Anular la cuenta NO es equivalente y por eso no sirve como salida: el
  // producto SÍ salió del almacén y la cortesía tiene que quedar registrada
  // como venta en $0, no desaparecer del reporte.
  //
  // El 0 sólo se acepta si el saldo REALMENTE es 0. Si no, es un intento de
  // cerrar gratis una cuenta que sí debe dinero.
  if (amount === 0 && tip === 0) {
    const balancePendiente = Number(order.remainingBalance ?? order.total ?? 0)
    if (balancePendiente > 0.005) {
      throw new BadRequestError(`Esta cuenta debe ${balancePendiente.toFixed(2)}. Un cobro en $0 sólo cierra cuentas cortesiadas al 100%.`)
    }
  }

  // NOTA: el guard "ya está pagada" NO se evalúa aquí sobre esta lectura. Se evalúa
  // DENTRO de la transacción, contra una relectura fresca (ver abajo). Esta lectura
  // sólo sirve para el 404 y para el `orderNumber` de la respuesta idempotente.

  // Cómo pagó el cliente. Sin `method` (clientes viejos) sigue siendo efectivo.
  const paymentMethod = input.method ?? 'CASH'
  // 🔴 El tender se resuelve DENTRO de la transacción, pero el cajón, el socket y la
  // respuesta corren FUERA. Sin sacarlo por un holder, todos ellos veían el fallback
  // 'CASH' y un cobro de Uber Eats creaba un CASH_SALE falso: el corte acusaba un
  // faltante del tamaño de la venta. Mismo patrón de holder que `postingState`.
  const tenderState: { resolved: import('../dashboard/tenderType.dashboard.service').ResolvedTenderCharge | null } = {
    resolved: null,
  }
  // 🔴 R8: el personal se valida aquí (fuera de la transacción: no pide otra conexión con los candados tomados), pero su RECHAZO
  // espera a la llave bajo el candado. Un reintento simultáneo que no vio el cobro de su llave en la consulta rápida no recibe 400
  // porque desactivaron al cajero entre los dos: el punto de la llave lo devuelve. Sin llave, se rechaza aquí como siempre.
  // D13 «C»: un vendedor dado de baja ya no rechaza si la cuenta está guardada a su nombre (queda suyo) o si el cobro viene de la cola
  // (queda de la sesión); la nota va en la transacción del cobro. Lo demás, como hoy.
  let rechazoDelPersonal: BadRequestError | null = null
  const vendedor = await validarVendedor(input.staffId, venueId, undefined, {
    sesion: input.sesionStaffId,
    deLaCola: input.isOfflineReplay === true,
    laCuentaEsSuya: !!input.staffId && (order.servedById === input.staffId || order.createdById === input.staffId),
  }).catch(error => {
    if (!(input.idempotencyKey && error instanceof BadRequestError)) throw error
    rechazoDelPersonal = error
    return { staffId: undefined, deBaja: null }
  })
  const effectiveStaffId = vendedor.staffId
  const vendedorDeBaja = vendedor.deBaja
  const dentroDeLaTx: CashPaymentInput['dentroDeLaTx'] =
    vendedorDeBaja || sigueASusProductos
      ? async (tx, cobro) => {
          await input.dentroDeLaTx?.(tx, cobro)
          if (vendedorDeBaja) await anotarVendedorDeBajaEnTx(tx, venueId, vendedorDeBaja, { ...cobro, sesion: input.sesionStaffId })
          if (sigueASusProductos) {
            await anotarCobroEnCuentaJuntada(tx, { venueId, staffId: effectiveStaffId, cuentaPedida, ...cobro, importe: amount / 100 })
          }
        }
      : input.dentroDeLaTx
  // El gate se resuelve una sola vez y FUERA de la transacción monetaria: una
  // caída de settings jamás revierte un Payment real.
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  const terminalId = await terminalDelToken(venueId, input.terminalSerialNumber)
  // S6: una venta de la cola de la terminal que sube más de MINUTOS_PARA_COMANDA_DE_LA_COLA tarde ya la entregó el mostrador: sin
  // comanda. Se decide AQUÍ (no sólo al armar): el barrido de comandas arma con `kitchenPendingAt`. Sólo en un replay; Android (sin
  // serial), como hoy.
  const edadMs = input.isOfflineReplay === true ? edadConfiableDeLaVenta(input.edadDeLaVentaMs) : null
  const comandaTardia = terminalId !== null && edadMs !== null && edadMs > MINUTOS_PARA_COMANDA_DE_LA_COLA * 60_000
  // Etapa 3 del KDS: ¿esta venta necesita comanda de pantalla? FUERA de la transacción (nunca tumba un cobro);
  // la marca viaja en la MISMA escritura que salda la orden.
  const cocinaDelNegocio = await debeMarcarCocina(venueId, { orderId })
  const marcarCocina = cocinaDelNegocio && !comandaTardia

  // Centavos → pesos para el post-commit. Lo SOLICITADO contra lo registrado se decide en el núcleo (`aplicadoCents`). Rappi 2b (T5b):
  // tras el commit se reemplaza por la propina DEL PAGO, que el reparto del servidor puede haber cambiado.
  let tipDecimal = tip / 100

  // ══════════════════════════════════════════════════════════════════════════════
  // 🔴 COBRO ATÓMICO — arregla un doble-cobro que YA estaba desplegado.
  // ══════════════════════════════════════════════════════════════════════════════
  //
  // Antes: `paymentStatus` se leía FUERA de la transacción y el `Payment` se creaba
  // DENTRO. El único guard real era el índice `[venueId, idempotencyKey]`, que sólo
  // atrapa dos requests con la MISMA llave. Dos dispositivos generan llaves
  // DISTINTAS, ambos leen PENDING, ambos crean un pago, y `paidAmount > total` sin
  // que nadie se entere hasta el corte.
  //
  // Era estrecho mientras la orden nacía al pagar en UN dispositivo. Con la cuenta
  // compartida entre áreas deja de serlo: 4 dispositivos conocen el mismo `orderId`
  // POR DISEÑO, y las órdenes sin mesa no tienen guard de propiedad.
  //
  // Ahora: lectura + validación + transición van DENTRO de la transacción, y la
  // transición es una CAS sobre `version` (`updateMany` que devuelve count 0 si
  // alguien más ganó). Mismo patrón que `addItemsToOrder` en order.tpv.service.ts.
  //
  // ── Por qué un REINTENTO acotado y no un 409 seco ────────────────────────────
  // Un 409 al perdedor rompería el split legítimo: dos meseros cobrando mitad y
  // mitad a la vez. Al reintentar, el perdedor RELEE el estado ya commiteado por el
  // ganador y recalcula sobre él:
  //   · si la orden quedó PAID  → "Order is already paid" (UN solo Payment) ✅ — al efectivo NUEVO; lo ya
  //     capturado (la cola sin red) se registra sobre la venta cerrada y la deja cerrada (S1)
  //   · si quedó PARTIAL        → cobra el restante real, no el que leyó primero ✅
  // Tres intentos: la contención real es de 2-4 dispositivos, no de cientos.
  const MAX_PAYMENT_CAS_ATTEMPTS = 3
  // 🔴 R2-1: la cola de Android/Windows ≤ 2.23 (H1) manda el TOTAL de la cuenta; para ella, el cobro de antes de S1/S2 (el núcleo lo
  // decide con `colaConDefectoH1`; aquí, el aviso de sobrepago de después del commit).
  const conH1 = input.isOfflineReplay === true && input.colaConDefectoH1 === true
  // S11: sólo dinero ya cobrado, y no el de esa cola vieja, que siempre manda el total.
  const vio =
    input.isOfflineReplay === true && !conH1 ? { ...input.loQueVio, cents: Math.max(amount, input.loQueVio?.saldoCents ?? 0) } : null
  const tenderRef =
    input.tenderTypeId != null && input.tenderRevision != null ? { ref: { id: input.tenderTypeId, revision: input.tenderRevision } } : null
  let paymentResult: AbonoEnTx | undefined

  for (let attempt = 1; attempt <= MAX_PAYMENT_CAS_ATTEMPTS; attempt++) {
    try {
      paymentResult = await withDeadlockRetry(
        async tx => {
          return await registrarAbonoEnTx(
            tx,
            {
              venueId,
              orderId,
              effectiveStaffId,
              marcarCocina,
              conSesionDeVales: !!order.areaTicketCheckoutSession,
              rechazoDelPersonal,
              exigeSucursalQueVende: !efectivoDeUnPedidoExterno,
            },
            {
              amountCents: amount,
              tipCents: tip,
              cashRoundingCents: redondeoCents,
              method: paymentMethod,
              idempotencyKey: input.idempotencyKey,
              isOfflineReplay: input.isOfflineReplay,
              createdAtLocal: input.createdAtLocal,
              ...(input.horaDelAparato !== undefined ? { horaDelAparato: input.horaDelAparato } : {}),
              ...(input.llegada ? { llegada: input.llegada } : {}),
              externalSource: input.externalSource,
              tender: tenderRef,
              dentroDeLaTx,
              colaConDefectoH1: input.colaConDefectoH1,
              propiedadDeMesa: input.propiedadDeMesa,
              shiftIdDeLaVenta: input.shiftIdDeLaVenta,
              cashDrawerSessionId: input.cashDrawerSessionId,
              terminalSerial: input.terminalSerialNumber ?? null,
              terminalId,
              lineasDelTicket: input.lineasDelTicket,
              tarjetaPorConfirmar: input.tarjetaPorConfirmar,
              expectedRemainingCents: input.expectedRemainingCents,
              reviewRating: input.reviewRating,
              trasCandadoDeOrden:
                amount === 0 && tip === 0
                  ? txCandado =>
                      assertNoLiveTerminalCharge(
                        txCandado,
                        { venueId, orderId },
                        {
                          mensaje: 'Hay un cobro en curso en la terminal. Espera su resultado antes de cerrar esta cuenta en $0.',
                        },
                      )
                  : async (txCandado, { fresh, cobroNuevo }) => {
                      const yaSeBusco = yaCobrado && order.mergedIntoOrderId
                      if (fresh.mergedIntoOrderId && !cobroNuevo && !yaSeBusco) throw new SeJuntoLaCuenta()
                      if (vio) await exigirSeparacionesRevisadasEnTx(txCandado, venueId, fresh, vio, input.separacionesRevisadas)
                    },
            },
            reconciliationEnabled,
          )
        },
        { etiqueta: 'payCashOrder', ...ORDER_LOCK_WAIT_BUDGET },
      )
      break // ganamos la transición
    } catch (err: any) {
      if (err instanceof SeJuntoLaCuenta) return payCashOrder(venueId, orderId, { ...input, cuentaPedida })
      if (err instanceof SeSeparoLaCuenta && vio) {
        const separacionesRevisadas = await juntarLoQueNoVioElCobro(venueId, orderId, effectiveStaffId, vio)
        return payCashOrder(venueId, orderId, { ...input, separacionesRevisadas })
      }
      // 🛡️ Carrera IDEMPOTENTE: si dos requests con la MISMA idempotencyKey pasan
      // el findUnique de arriba (ninguna había commiteado aún), la segunda choca
      // en el índice único (P2002); la atrapamos y devolvemos el pago ganador —
      // nunca creamos un segundo Payment. ESTE CAMINO SE CONSERVA TAL CUAL.
      // `CobroYaRegistrado` es el mismo caso visto ANTES de intentar crear: lo lanza el punto de la llave bajo el candado (R8), y sale
      // por aquí con la MISMA respuesta que la consulta rápida.
      if ((err?.code === 'P2002' || err instanceof CobroYaRegistrado) && input.idempotencyKey) {
        const winner = await prisma.payment.findUnique({
          where: { venueId_idempotencyKey: { venueId, idempotencyKey: input.idempotencyKey } },
          include: { receipts: RECIBO_CANONICO },
        })
        if (winner) return responderConElCobroDeLaLlave(winner, 'carrera bajo el candado')
        // `CobroYaRegistrado` no es un AppError: sin esto saldría como 500. Bajo el candado el pago existía y ahora no se
        // puede releer; el cliente reintenta con la MISMA llave y cae en el camino idempotente o en la regla de la cuenta.
        if (err instanceof CobroYaRegistrado) {
          logger.error('🚨 [ORDER.MOBILE] La llave tenía un pago bajo el candado y ya no se puede releer', {
            venueId,
            orderId,
            paymentId: err.paymentId,
            idempotencyKey: input.idempotencyKey,
          })
          throw new ConflictError('No se pudo confirmar el cobro con esta llave. Vuelve a intentar.', 'ORDER_PAYMENT_CONFLICT')
        }
      }

      // Perdimos la CAS: otro dispositivo cobró esta orden mientras calculábamos.
      // Reintentamos releyendo — el propio guard "ya está pagada" de la relectura
      // resuelve el caso del doble cobro completo.
      if (err?.code === 'PAY_CASH_CAS_LOST') {
        // 🛡️ Antes de reintentar, ¿existe ya un pago con NUESTRA llave? Puede pasar
        // si nuestro propio reintento anterior sí commiteó y la respuesta se perdió.
        if (input.idempotencyKey) {
          const mine = await prisma.payment.findUnique({
            where: { venueId_idempotencyKey: { venueId, idempotencyKey: input.idempotencyKey } },
            include: { receipts: RECIBO_CANONICO },
          })
          if (mine) return responderConElCobroDeLaLlave(mine, 'CAS perdida')
        }
        if (attempt < MAX_PAYMENT_CAS_ATTEMPTS) {
          logger.warn(
            `⚠️ [ORDER.MOBILE] Carrera de cobro en la orden ${orderId} (intento ${attempt}/${MAX_PAYMENT_CAS_ATTEMPTS}) — releo y recalculo`,
          )
          continue
        }
        // Agotados los intentos: 409 explícito. El cliente reintenta con la MISMA
        // llave y cae en el camino idempotente, o descubre que ya está pagada.
        throw new ConflictError(
          'La cuenta cambió mientras se cobraba (otro dispositivo la está cobrando). Vuelve a intentar.',
          'ORDER_PAYMENT_CONFLICT',
        )
      }
      throw err
    }
  }

  if (!paymentResult) {
    // Inalcanzable: el bucle o devuelve, o asigna, o lanza. Guard para el tipo.
    throw new ConflictError('No se pudo registrar el cobro. Vuelve a intentar.', 'ORDER_PAYMENT_CONFLICT')
  }
  // El tender lo resolvió el núcleo; el cajón, los sockets y la respuesta lo leen de este holder, como antes.
  tenderState.resolved = paymentResult.tenderResuelto
  const { newPayment: payment, isFullyPaid: orderFullyPaid, postingId, balance, aplicadoCents, cambioCents, loyaltyBase } = paymentResult
  if (efectivoDeUnPedidoExterno) {
    void avisarDineroEnSucursalSinVentas(
      venueId,
      { via: 'cobro-de-pedido-externo', paymentId: payment.id, orderId, amount: String(payment.amount) },
      order.venue?.salesEnabled === false,
    )
  }
  // Los payloads de abajo (cajón, sockets, respuesta) llevan lo REGISTRADO, no lo solicitado: lo que el núcleo guardó en el pago (Rappi 2b, T5b: el
  // servidor reparte venta, propina y terceros; para cualquier otra orden son los mismos valores que antes).
  const amountDecimal = aplicadoCents / 100
  tipDecimal = paymentResult.propinaCents / 100
  const tercerosDecimal = paymentResult.tercerosCents / 100
  if (paymentResult.avisoRappi) {
    avisarDineroDeRappi({
      action: paymentResult.avisoRappi,
      orderId,
      venueId,
      paymentId: payment.id,
      staffId: effectiveStaffId ?? null,
      data: { amount: amountDecimal, tip: tipDecimal, terceros: tercerosDecimal },
    })
  }
  if (cambioCents > 0) {
    logger.warn('[ORDER.MOBILE] payCash: el monto excede el saldo; se registra el saldo y el resto es cambio', {
      venueId,
      orderId,
      amountCents: amount,
      aplicadoCents,
      cambioCents,
    })
  }

  logger.info(`✅ [ORDER.MOBILE] Cash payment recorded | paymentId=${payment.id} | order=${order.orderNumber}`)

  // 🚨 S1/S2, como la terminal: el dinero ya capturado que cae sobre una venta cerrada, o que la deja con más de lo que vale, se
  // registró completo; aquí se grita y queda la bitácora. Sólo lo ya capturado: el efectivo nuevo en vivo se recortó al saldo (cambio),
  // y la captura externa en vivo sobre una venta abierta conserva el comportamiento de hoy. Después del commit: nunca toca el cobro.
  // R2-4: sólo si de verdad sobra dinero, como la TPV (> $0.01): una propina sola o una venta cobrada bajo su total no es sobrepago.
  // R2-1: la cola con H1 se porta como antes (sin este aviso).
  const sobrepagoCents = balance.totalPaidCents - balance.orderTotalCents
  if (!conH1 && (paymentResult.ventaCerrada || input.isOfflineReplay) && sobrepagoCents > 1) {
    avisarSobrepago({
      orderId,
      venueId,
      totalPaid: balance.totalPaidCents / 100,
      orderTotal: balance.orderTotalCents / 100,
      overpaidBy: sobrepagoCents / 100,
      wasAlreadyPaid: paymentResult.ventaCerrada,
      paymentId: payment.id,
      staffId: effectiveStaffId ?? null,
    })
  }

  // D10-B: efectivo nuevo (en vivo o de la cola) sobre una venta con la tarjeta en duda. Después del commit y sin esperarlo.
  void avisarEfectivoConTarjetaEnDuda(payment)

  // 🔴 D5 · bloque P: la tablet cobró la mesa sin red creyendo otro saldo (otra tablet le agregó o le cobró algo, o una escritura
  // propia de desenlace incierto). Sólo rastro para el gerente, después del commit: el cobro ya quedó como siempre. No reemplaza al
  // aviso de sobrepago. Sólo aquí: los retornos idempotentes de arriba no crearon un cobro nuevo. Montos en pesos, como la bitácora.
  // S7: si siguió a sus productos a otra cuenta, el saldo de ésta no es el que esperaba el aparato: no se comparan.
  const esperado = sigueASusProductos ? undefined : input.saldoEsperadoSinRed
  if (esperado && Math.abs(esperado.antesCents - paymentResult.saldoAntesCents) > 1) {
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'COBRO_SIN_RED_CON_DIFERENCIA',
      entity: 'Order',
      entityId: orderId,
      venueId,
      staffId: effectiveStaffId ?? null,
      data: {
        paymentId: payment.id,
        saldoEsperado: esperado.antesCents / 100,
        saldoDelServidor: paymentResult.saldoAntesCents / 100,
        diferencia: (esperado.antesCents - paymentResult.saldoAntesCents) / 100,
        aparato: esperado.deviceId,
      },
    })
  }

  // S7: la venta de la cola de una terminal que llegó con problema avisa al gerente (el reintento idempotente lo repite).
  avisarSiLlegoConProblema(payment.posRawData, balance, abonoEsperadoAlCobrar(paymentResult))

  // 🔴 R2-6: el dinero ya capturado se registró sobre una mesa que reasignaron (la propiedad de mesa no lo rechazó). Rastro para el
  // dueño, con el autor real. Sólo aquí: los retornos idempotentes de arriba no crearon un cobro nuevo. R6-3: también si la mesa
  // resultó ajena hasta la relectura bajo el candado.
  const mesaAjena = input.mesaAjena ?? paymentResult.mesaAjena
  if (mesaAjena) {
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'CAPTURED_PAYMENT_ON_FOREIGN_TABLE',
      entity: 'Order',
      entityId: orderId,
      venueId,
      staffId: effectiveStaffId ?? null,
      data: {
        paymentId: payment.id,
        tableOwnerId: mesaAjena.ownerId,
        tableOwnerName: mesaAjena.ownerName,
        amount: amountDecimal,
        tip: tipDecimal,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    })
  }

  // Como la terminal: el plano se libera después del commit y nunca desmiente un pago aprobado.
  if (orderFullyPaid && !paymentResult.areaTicketOrder && paymentResult.tableId) {
    try {
      const { releaseTableIfSettled } = await import('../tpv/table.tpv.service')
      await releaseTableIfSettled(venueId, paymentResult.tableId)
    } catch (error) {
      logger.error('[ORDER.MOBILE] Post-payment table release failed (payment unaffected)', {
        orderId,
        tableId: paymentResult.tableId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // 🔴 EL CAJÓN SUMA LA VENTA (simétrico con el PAY_OUT del reembolso).
  //
  // Este servicio es el punto por el que pasa TODO cobro manual del POS móvil: la
  // ruta en línea y la reproducción del outbox offline (intent `PAY_CASH` →
  // `applyPayCash` → aquí). Un solo enganche cubre los dos.
  //
  // Va DESPUÉS del commit y no dentro de la transacción a propósito: una falla del
  // cajón jamás puede revertir un cobro. `postCashSaleToDrawer` no lanza —devuelve
  // el resultado— y es idempotente por `localId` derivado del paymentId, así que un
  // replay del outbox no duplica el movimiento. El `catch` es cinturón sobre tirantes.
  //
  // Los retornos idempotentes de arriba (llave repetida, ganador de la carrera P2002)
  // NO llaman aquí a propósito: el movimiento lo creó la llamada que sí cobró.
  // hz:de3ca3e4:D1 (plan v12 §3): la caja la decide `destinoDelEfectivo` dentro de `postCashSaleToDrawer`, igual que en el conciliador:
  // con captura → esa, normal o «llegó después» (nunca otra). Captura: las marcas del pago (la caja que traía la cola, `cajaDeLaVenta`;
  // la de un turno o caja ya cerrados) o la gaveta ABIERTA leída dentro de la transacción del cobro. Si el aparato dice que cobró antes
  // de que esa gaveta abriera, no es captura: la hora del aparato sólo aparta y decide la regla de hoy. Sin destino → «sin corte».
  {
    const horaDelAparato: Date | null = paymentResult.newPayment?.horaDelCobro ?? null
    const capturaDeLaTx =
      paymentResult.cajaAlCobrarId &&
      !paymentResult.cajaAlCobrarEsDeLaVenta &&
      !(horaDelAparato && paymentResult.cajaAlCobrarAbrio && horaDelAparato < paymentResult.cajaAlCobrarAbrio)
        ? paymentResult.cajaAlCobrarId
        : null
    try {
      const { postCashSaleToDrawer } = await import('@/services/shared/cashDrawerPosting')
      await postCashSaleToDrawer({
        venueId,
        paymentId: payment.id,
        caja: cajaDelPago(paymentResult.newPayment),
        ...(capturaDeLaTx ? { targetSessionId: capturaDeLaTx } : {}),
        posRawData: paymentResult.newPayment.posRawData ?? null,
        shiftId: paymentResult.newPayment.shiftId ?? null,
        llegada: paymentResult.newPayment.createdAt,
        horaDelCobro: paymentResult.newPayment.horaDelCobro ?? null,
        // El método REAL: un cobro declarado a mano (terminal ajena, transferencia)
        // o con un tender del catálogo viaja por este mismo servicio y NUNCA entró al
        // cajón — salvo que el tender diga explícitamente que sí (vale de despensa).
        method: tenderState.resolved?.method ?? paymentMethod,
        tenderCountsAsCash: tenderState.resolved?.tenderCountsAsCash ?? null,
        fundsFlow: tenderState.resolved?.fundsFlow ?? null,
        tenderTypeId: tenderState.resolved?.tenderTypeId ?? null,
        status: 'COMPLETED',
        type: 'REGULAR',
        amount: amountDecimal,
        tipAmount: tipDecimal,
        // Redondeo de efectivo: el ajuste GUARDADO en el pago (ya topado); el cajón lo suma y lo anota aparte.
        cashRoundingAmount: paymentResult.redondeoCents / 100,
        // Rappi 2b (T4): la entrada «cobrado por cuenta de Rappi», en la misma caja que la venta.
        thirdPartyCashAmount: tercerosDecimal,
        orderNumber: order.orderNumber,
        staffId: effectiveStaffId || input.staffId || null,
        orderId,
      })
    } catch (err) {
      logger.error('[ORDER.MOBILE] Cash drawer posting failed (payment unaffected)', {
        paymentId: payment.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // Inventory deduction on full payment (platform rule: stock deducts ONLY when
  // fully paid). This path historically skipped deduction entirely — cash sales
  // from desktop/tablets never lowered stock. Reuses the never-throws helper
  // from the TPV free-cart path: payment success is NEVER at risk (errors are
  // logged, not thrown), and it only fires on the PENDING/PARTIAL → PAID
  // transition (`saldaAqui`: a closed sale that receives captured money keeps its state and does not deduct again).
  // Weighted lines (weightQuantity) deduct kilos; see spec venta-por-peso.
  // La deducción se ESPERA (antes era fire-and-forget) para que la respuesta
  // pueda traer `inventoryWarning` y el POS pinte el toast ámbar post-cobro
  // (Square-parity, mismo contrato que el TPV). El cobro ya quedó commiteado
  // arriba: un fallo aquí se loguea y la respuesta sale igual, sin aviso.
  let inventoryWarning: OrderInventoryWarning | undefined
  if (orderFullyPaid && postingId) {
    try {
      // Fase 2 (posting durable): la deducción corre APLICANDO el posting que
      // nació en la transacción del cobro. Un posting SKIPPED (área-tickets:
      // ya dedujeron en su finalización transaccional) no pasa el claim y no
      // deduce. Reintentable por línea; el job de respaldo recoge lo que un
      // crash deje a medias.
      const { applySalePosting } = await import('@/services/inventory/inventoryPosting.service')
      const applied = await applySalePosting(postingId, effectiveStaffId || input.staffId || null)
      if (applied && applied.issues.length > 0) {
        const { buildInventoryWarning } = await import('@/services/tpv/payment.tpv.service')
        inventoryWarning = buildInventoryWarning(applied.issues, applied.applied)
      }
    } catch (err) {
      logger.error('[ORDER.MOBILE] Post-payment inventory posting failed (payment unaffected)', {
        orderId,
        postingId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  if (orderFullyPaid) {
    // Real-time auto-reorder, mirroring recordOrderPayment: if this sale
    // left an ingredient at/below its reorder point, create the PO now.
    // Self-gated (feature + PREMIUM tier + config.enabled) and non-blocking.
    // Corre con la venta pagada aunque el posting sea SKIPPED (área-tickets).
    void (async () => {
      try {
        const { runAutoReorderForVenue } = await import('@/services/dashboard/autoReorder.service')
        await runAutoReorderForVenue(venueId)
      } catch (err) {
        logger.error('[ORDER.MOBILE] Post-payment auto-reorder failed (payment unaffected)', {
          orderId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    })()
  }

  // Auto-generate the digital receipt so the dashboard drawer, "Enviar recibo",
  // AND the mobile client's receipt QR (customer display + printed receipt) all
  // have an accessKey. AWAITED (was fire-and-forget) so the accessKey rides back
  // in THIS response — the mobile cash path had no other way to learn it, so
  // efectivo showed no QR while tarjeta (terminal) did. Mirrors the TPV order/
  // fast endpoints, which return `digitalReceipt` synchronously. Wrapped so a
  // receipt failure NEVER breaks the payment (degrades to digitalReceipt: null).
  let digitalReceipt: { accessKey: string; receiptUrl: string; autofacturaAvailable: boolean } | null = null
  try {
    const receipt = await generateAndStoreReceipt(venueId, payment.id)
    const autofacturaAvailable = await resolveAutofacturaAvailable(orderId)
    digitalReceipt = mapDigitalReceiptResponse(receipt, autofacturaAvailable)
  } catch (err) {
    logger.error('[ORDER.MOBILE] Failed to auto-generate digital receipt', {
      paymentId: payment.id,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // REFERRAL HOOK: trigger referral qualification if this order has a pending referral
  // (idempotent: no-ops if no PENDING Referral matches this orderId)
  //
  // 🔴 SÓLO cuando la orden quedó realmente PAGADA. Antes corría tras CUALQUIER
  // abono en efectivo, y `onOrderPaid` reclama el referido (PENDING → QUALIFIED)
  // mirando sólo `qualifyingOrderId`, sin revalidar el estado de la orden: un
  // abono de $1 sobre una cuenta de $500 calificaba el referido y emitía sus
  // recompensas. El nombre del hook lo dice — "onOrderPaid", no "onPayment".
  // El try/catch se conserva: un fallo del hook jamás puede tumbar un cobro.
  if (orderFullyPaid) {
    try {
      const { onOrderPaid } = await import('@/services/referrals/referralQualification.service')
      await onOrderPaid({ orderId, venueId })
    } catch (err) {
      console.error('[referral hook] onOrderPaid failed for order', orderId, err)
    }
  }

  // 🎁 LEALTAD (puntos y SELLOS): la misma regla que la PAX, por el mismo helper.
  //
  // 🔴 Este camino NUNCA la llamó. El café pagado en efectivo desde el Sunmi no
  // daba sello ni puntos, y el MISMO café cobrado con tarjeta en la PAX sí
  // (Testarudo, 2026-09-01). Al cliente que pagó su séptimo café en efectivo se le
  // quedaba a deber su café gratis — y nada fallaba, así que nadie se enteraba.
  //
  // Base: venta/cargos menos propinas, igual en todos los canales. La propina
  // pertenece al personal y nunca compra puntos. SÓLO con la
  // cuenta SALDADA: un abono de $1 no puede acercar a nadie al café gratis.
  // `awardLoyaltyForPaidOrder` no lanza, pero el try/catch se queda: el cobro ya
  // está commiteado y nada de aquí abajo puede desmentirlo.
  if (orderFullyPaid) {
    try {
      const lealtad = {
        venueId,
        orderId,
        orderTotal: loyaltyBase,
        staffId: effectiveStaffId,
        legacyCustomer: order.customer
          ? { id: order.customer.id, firstName: order.customer.firstName, lastName: order.customer.lastName }
          : null,
      }
      if (paymentResult.ventaCerrada) {
        // Recupera el saldado de un vale sobre una venta ya cerrada (que pudo devolverse): como la terminal (R11-1), sin sello vivo
        // sobre una venta con reembolso.
        const { otorgarLealtadRespetandoReembolsos } = await import('@/services/shared/loyaltyOnLateCustomer')
        await otorgarLealtadRespetandoReembolsos(lealtad)
      } else {
        const { awardLoyaltyForPaidOrder } = await import('@/services/shared/loyaltyOnPaidOrder')
        await awardLoyaltyForPaidOrder(lealtad)
      }
    } catch (err) {
      logger.error('[ORDER.MOBILE] Post-payment loyalty failed (payment unaffected)', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // 🍳 Etapa 3 del KDS: la comanda de pantalla nace al quedar la venta PAGADA, o con el primer pago si es de «Cobrar» de la app
  // (`comandaConElAbono`). Después del commit; si falla, la marca `kitchenPendingAt` queda y el barrido la arma. Nunca lanza.
  // S1: una cancelada reabierta por dinero capturado no vuelve a la cocina (`reabiertaDeCancelada`).
  if (paymentResult.comandaConElAbono || (orderFullyPaid && marcarCocina && !paymentResult.reabiertaDeCancelada)) {
    await armarComandasTrasCommit(venueId, orderId, 'PAID')
  }
  publicarFolioCambiado(venueId, orderId, paymentResult.folioCambiado)
  // S6 (ronda 1): «¿por qué no salió la comanda?» queda en ActivityLog, sólo cuando de verdad se omitió una (había cocina y se saldó).
  // hz:ce654971:D5 (Codex r1 #2): `debeMarcarCocina` contesta `true` en duda; aquí se AFIRMA que había cocina, así que se pregunta con
  // certeza (sólo en este caso raro: venta tardía de la terminal ya saldada).
  if (orderFullyPaid && cocinaDelNegocio && comandaTardia && edadMs !== null && (await consultarCocina(venueId, { orderId })) === true) {
    logger.info('[ORDER.MOBILE] Venta de la cola de la terminal que sube tarde: sin comanda de cocina', {
      venueId,
      orderId,
      terminalId,
      edadMs,
    })
    void (await import('../dashboard/activity-log.service')).logAction({
      action: 'COMANDA_OMITIDA_VENTA_TARDIA',
      entity: 'Order',
      entityId: orderId,
      venueId,
      staffId: effectiveStaffId ?? null,
      data: {
        orderId,
        paymentId: payment.id,
        terminalId,
        edadMs,
        // Siempre el reloj monótono de la terminal (Codex servidor r1 #8): se conserva el campo para quien ya lo lee.
        fuenteDeLaEdad: 'edadDeLaVentaMs',
        umbralMinutos: MINUTOS_PARA_COMANDA_DE_LA_COLA,
      },
    })
  }

  // Emit Socket.IO events for real-time updates
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.PAYMENT_COMPLETED, {
      paymentId: payment.id,
      orderId,
      orderNumber: order.orderNumber,
      amount: amountDecimal,
      tipAmount: tipDecimal,
      method: tenderState.resolved?.method ?? paymentMethod,
      status: 'completed',
    })

    // 🔴 El estado REAL, no un literal. Emitir 'PAID' fijo hacía que el
    // dashboard —y cualquier otro cliente escuchando— pintara como pagada una
    // cuenta que apenas recibió un abono. R2-5: el GUARDADO (una venta REFUNDED sigue REFUNDED).
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId,
      orderNumber: order.orderNumber,
      paymentStatus: paymentResult.paymentStatus,
    })
  }

  return {
    paymentId: payment.id,
    orderId,
    orderNumber: order.orderNumber,
    amount: pesosToCents(amountDecimal),
    tipAmount: pesosToCents(tipDecimal),
    // Redondeo de efectivo: lo retenido incluye el ajuste guardado; el ajuste va aparte para que el POS compare cada cifra.
    cashRetainedCents: pesosToCents(amountDecimal) + pesosToCents(tipDecimal) + pesosToCents(tercerosDecimal) + paymentResult.redondeoCents,
    cashRoundingCents: paymentResult.redondeoCents,
    ...(order.thirdPartyCashDue != null
      ? {
          deliveryCashAllocation: {
            saleCents: pesosToCents(amountDecimal),
            tipCents: pesosToCents(tipDecimal),
            thirdPartyCents: pesosToCents(tercerosDecimal),
          },
        }
      : {}),
    changeCents: cambioCents,
    method: tenderState.resolved?.method ?? paymentMethod,
    status: 'COMPLETED',
    digitalReceipt,
    ...(inventoryWarning ? { inventoryWarning } : {}),
    // Saldo autoritativo, en centavos enteros como el resto de esta respuesta.
    // El POS ya no tiene que deducirlo del carrito.
    ...balance,
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// TARJETAS DE REGALO — cobrar con saldo (spec 2026-10-14 § 5.4, R5)
// ══════════════════════════════════════════════════════════════════════════════

const LLAVE_DE_COBRO_CON_SALDO = /^[A-Za-z0-9_-]{8,64}$/
const LLAVE_DE_OPERACION_DE_SALDO = /^[A-Za-z0-9_:-]{8,128}$/
/**
 * A8, ruling 3: el cobro con saldo comparte el núcleo con `payCashOrder`, pero la auditoría del turno
 * (`PAYMENT_WITHOUT_SHIFT`) y la de una reapertura lo nombran a él, nunca al efectivo.
 */
const CANAL_DEL_COBRO_CON_SALDO = { turno: 'payGiftCardBalanceOnOrder', reapertura: 'payGiftCardBalanceOnOrder' } as const

/** Formas del índice («Adiciones al contrato» § 2, enmienda E7). C3 convierte los montos a Decimal desde su texto. */
export interface PayGiftCardBalanceInput {
  /** 8–64 [A-Za-z0-9_-]; la MISMA en cada reintento (Payment [venueId, idempotencyKey], R12). */
  idempotencyKey: string
  /** Prueba de posesión: el código o la liga de la tarjeta (1b S2); S5 agrega PHONE_OTP y la 1c `WALLET_PASS`. */
  proof: PruebaDePosesion
  /** Pesos, venta SIN propina, > 0, centavos exactos. Nunca más de lo que debe la cuenta (R5). */
  amount: Prisma.Decimal
  /** Pesos, ≥ 0 (el tender de regalo captura propina, D8). */
  tip: Prisma.Decimal
  /** `Staff.id`. */
  staffId: string
  /** `X-Device-Id`. */
  deviceId: string | null
  /** Estrellas del cliente (1 a 5); no entra a la huella: un reenvío sin ellas es el mismo cobro. */
  reviewRating?: number
}

export interface PayGiftCardBalanceResult {
  paymentId: string
  orderId: string
  orderNumber: string
  /** Pesos. */
  amount: number
  tipAmount: number
  /** Un renglón por sobre descontado (venta + propina), con el saldo que le quedó. */
  redeemed: Array<{ giftCardId: string; last4: string; amount: number; balanceAfter: number }>
  /** Pesos que todavía debe la cuenta. */
  orderRemaining: number
  orderPaymentStatus: 'PARTIAL' | 'PAID'
  /**
   * Decisión del coordinador (conciliación 14-oct): el recibo digital con la MISMA forma y el MISMO armado que la respuesta
   * de `payCashOrder` (`generateAndStoreReceipt` + `mapDigitalReceiptResponse`, después del commit). Un recibo que falla
   * nunca tumba el cobro: llega `null`. En un reintento por llave, el recibo que ya se guardó.
   */
  digitalReceipt?: { accessKey: string; receiptUrl: string; autofacturaAvailable: boolean } | null
  /**
   * r1 (F9): `true` = la llave ya tenía su cobro —reintento o carrera perdida—; es la respuesta del primer cobro y no se
   * movió saldo. `payGiftCardBalanceOnOrder` siempre lo manda (`false` sólo si ESTA llamada creó el Payment); C3 escribe
   * `GIFT_CARD_REDEEMED` sólo con `false`. `getGiftCardPaymentByKey` no lo pone (es una consulta).
   */
  replay?: boolean
}

function pesosExactos(valor: unknown, campo: string): Prisma.Decimal {
  if (!Prisma.Decimal.isDecimal(valor) || !valor.isFinite() || valor.isNegative()) {
    throw new BadRequestError(`${campo} debe ser un monto en pesos (no negativo).`)
  }
  if (valor.decimalPlaces() > 2) throw new BadRequestError(`${campo} debe llevar centavos exactos.`)
  return valor
}

/** Centavos enteros → pesos, exacto (no hay `centsToPesos` en el repo). */
function centavosAPesos(centavos: number | undefined): number {
  return new Prisma.Decimal(centavos ?? 0).dividedBy(100).toNumber()
}

function tarjetaNoEncontrada(): GiftCardError {
  return new GiftCardError('GIFT_CARD_NOT_FOUND', 'No encontramos esa tarjeta de regalo en este negocio. Revisa el código.', 404)
}

/** El cobro con saldo de una llave, tal como lo devolvería el primer intento. `null` si no existe o no es de saldo. */
export async function getGiftCardPaymentByKey(venueId: string, idempotencyKey: string): Promise<PayGiftCardBalanceResult | null> {
  const payment = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey } },
    select: {
      id: true,
      orderId: true,
      amount: true,
      tipAmount: true,
      tenderType: { select: { systemKind: true } },
      order: { select: { orderNumber: true } },
      receipts: RECIBO_CANONICO,
    },
  })
  if (!payment?.orderId || !isGiftCardTenderKind(payment.tenderType?.systemKind)) return null
  // Un cobro con saldo descuenta UN sobre en la 1a (una prueba de posesión), y nunca más de MAX_SOBRES_POR_CUENTA: este
  // `take` lee todos (ruling 6).
  const canjes = await prisma.giftCardActivity.findMany({
    where: { venueId, paymentId: payment.id, type: 'REDEEM' },
    select: { giftCardId: true, amount: true, balanceAfter: true, giftCard: { select: { codeLast4: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_SOBRES_POR_CUENTA,
  })
  const saldo = await readOrderBalanceSnapshot(venueId, payment.orderId)
  return {
    paymentId: payment.id,
    orderId: payment.orderId,
    orderNumber: payment.order?.orderNumber ?? '',
    amount: Number(payment.amount),
    tipAmount: Number(payment.tipAmount),
    redeemed: canjes.map(c => ({
      giftCardId: c.giftCardId,
      last4: c.giftCard.codeLast4,
      amount: Number(c.amount),
      balanceAfter: Number(c.balanceAfter),
    })),
    orderRemaining: centavosAPesos(saldo.remainingBalanceCents),
    orderPaymentStatus: saldo.orderPaymentStatus ?? 'PARTIAL',
    // Como el reintento de `payCashOrder`: el recibo que ya se guardó para este cobro.
    digitalReceipt: payment.receipts?.[0]
      ? mapDigitalReceiptResponse(payment.receipts[0], await resolveAutofacturaAvailable(payment.orderId))
      : null,
  }
}

/**
 * 🔴 DINERO. hz:a029cb6b:D26: la caja no sabe cómo terminó un cobro con saldo que NO va a reenviar (una venta con premio combo). `null` =
 * quedó CERRADO: no se cobró ni se cobrará aunque el primer envío llegue tarde, y la venta puede volver al carrito. Si ya se cobró,
 * contesta ese cobro, igual que la consulta por llave.
 */
export async function cerrarCobroConSaldo(
  venueId: string,
  idempotencyKey: string,
  staffId: string | null,
): Promise<PayGiftCardBalanceResult | null> {
  const cerrada = await prisma.$transaction(tx => cerrarLlaveDeCobro(tx, venueId, idempotencyKey, staffId), ORDER_LOCK_WAIT_BUDGET)
  if (cerrada) return null
  const cobro = await getGiftCardPaymentByKey(venueId, idempotencyKey)
  if (!cobro) throw new GiftCardError('IDEMPOTENCY_KEY_REUSED', 'Esta llave ya registró otro cobro.', 409)
  return cobro
}

/**
 * Cobrar con saldo de tarjeta de regalo en UNA transacción (R5): llave (Q91) → Order → sobre → turno; descuento condicionado; un REDEEM
 * por sobre y UN Payment del tender de sistema. Online-only. Nunca efectivo ni cambio: el monto no pasa de lo que debe la
 * cuenta y nunca hay vuelto. Cobrar no se gatea por plan (§ 6): una tarjeta vendida se honra aunque la función se apague.
 */
export async function payGiftCardBalanceOnOrder(
  venueId: string,
  orderId: string,
  input: PayGiftCardBalanceInput,
): Promise<PayGiftCardBalanceResult> {
  if (!LLAVE_DE_COBRO_CON_SALDO.test(input?.idempotencyKey ?? '')) {
    throw new BadRequestError('idempotencyKey debe tener de 8 a 64 caracteres (letras, números, guion o guion bajo).')
  }
  // A19b: sin lista fija de kinds; uno desconocido lo rechaza la prueba (`giftCardProof`) con el mismo 400.
  if (typeof input?.proof?.kind !== 'string') {
    throw new BadRequestError('Falta cómo se identificó la tarjeta: código, liga o teléfono.')
  }
  const monto = pesosExactos(input.amount, 'amount')
  const propina = pesosExactos(input.tip ?? new Prisma.Decimal(0), 'tip')
  if (!monto.greaterThan(0))
    throw new GiftCardError('GIFT_CARD_AMOUNT_OUT_OF_RANGE', 'El monto a pagar con saldo debe ser mayor a cero.', 422)

  // Q91 (0): una llave con un rechazo definitivo sellado responde ESE rechazo, sin leer la base.
  const sellado = rechazoSellado(venueId, input.idempotencyKey)
  if (sellado) throw sellado
  // Rappi 2b (T7): un cobro NUEVO con saldo no cobra un pedido de Rappi en efectivo, ANTES de buscar o tocar ninguna tarjeta
  // (unión con develop: la 1b buscaba el sobre primero y un código inexistente salía 404 en vez del 409 de Rappi).
  const deRappi = await prisma.order.findFirst({ where: { id: orderId, venueId }, select: { thirdPartyCashDue: true } })
  if (deRappi) rechazarAccionDeCobroSobreRappiEnEfectivo(deRappi)
  // (1) El sobre que la prueba nombra, SIN validarla: la salida por llave compara contra él. Un kind desconocido es 400 aquí.
  const sobreId = await sobreDeLaPrueba(venueId, input.proof)
  if (!sobreId) throw tarjetaNoEncontrada()

  const order = await prisma.order.findUnique({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      // Ronda 1 (fix 2): las salidas de repetición completan la liberación de la mesa, como `payCashOrder`.
      tableId: true,
      areaTicketCheckoutSession: { select: { id: true } },
      customer: { select: { id: true, firstName: true, lastName: true } },
    },
  })
  if (!order) throw new NotFoundError('Order not found')
  if (order.areaTicketCheckoutSession) {
    throw new GiftCardError(
      'GIFT_CARD_TENDER_NOT_ALLOWED',
      'Las ventas con vales por área no se pagan con saldo de tarjeta de regalo.',
      409,
    )
  }

  const conflicto = () =>
    new GiftCardError('IDEMPOTENCY_KEY_REUSED', 'Esta llave ya registró otro cobro. Genera una llave nueva para este cobro.', 409)
  const mismoCobro = (previo: PayGiftCardBalanceResult) =>
    previo.orderId === orderId &&
    new Prisma.Decimal(previo.amount).equals(monto) &&
    new Prisma.Decimal(previo.tipAmount).equals(propina) &&
    previo.redeemed.every(s => s.giftCardId === sobreId)

  // (2) La salida por llave: un ATAJO (no decide nada que el candado de la llave no vuelva a decidir).
  const yaExiste = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: input.idempotencyKey } },
    select: { id: true },
  })
  if (yaExiste) {
    const previo = await getGiftCardPaymentByKey(venueId, input.idempotencyKey)
    if (!previo || !mismoCobro(previo)) throw conflicto()
    // Si una caída se llevó la liberación de la mesa del primer cobro (que saldó la cuenta), el reintento la completa.
    await liberarMesaSiQuedoSaldada(venueId, order.tableId, orderId)
    return { ...previo, replay: true }
  }
  // hz:ddfcd1d0:D5 (Codex r6 #2): el saldo de una tarjeta de regalo no es dinero que ya cobró un procesador: una sucursal que no
  // vende no lo cobra (el mismo 403 que el efectivo de una cuenta). Después de la salida por llave: un cobro ya guardado se devuelve.
  await assertVenueSalesEnabled(venueId)

  // (3) La prueba se valida en lo que no cambia entre un envío y su reintento; lo que sí cambia se juzga bajo los candados.
  const prueba = await resolverPrueba(venueId, input.proof, { deviceId: input.deviceId ?? null })

  await ensureGiftCardTender(prisma, venueId)
  const effectiveStaffId = await validateStaffVenue(input.staffId, venueId)
  // El gate se resuelve FUERA de la transacción, como en `payCashOrder`, y viaja como 4º argumento del núcleo: la
  // guardia AST de turnos lo sigue de llamada en llamada hasta esta lectura canónica (ruling 1 de A8).
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  const marcarCocina = await debeMarcarCocina(venueId, { orderId })
  const ctx: ContextoDeCobroConSaldo = {
    venueId,
    orderId,
    orderNumber: order.orderNumber,
    tableId: order.tableId,
    prueba,
    monto,
    propina,
    idempotencyKey: input.idempotencyKey,
    effectiveStaffId,
    deviceId: input.deviceId ?? null,
    marcarCocina,
    cliente: order.customer ? { id: order.customer.id, firstName: order.customer.firstName, lastName: order.customer.lastName } : null,
    reviewRating: input.reviewRating,
  }

  let hecho: AbonoConSaldoEnTx
  try {
    hecho = await withDeadlockRetry(
      async tx => {
        // Q91: LO PRIMERO, el candado de la llave. Un reintento espera aquí al primer envío; si ése ya cobró, sale por su
        // respuesta (el catch de abajo: `mismoCobro` ⇒ replay; si no, IDEMPOTENCY_KEY_REUSED).
        const llave = await tomarLlaveDeCobro(tx, venueId, input.idempotencyKey)
        if (llave.cobroPrevioId) throw new CobroYaRegistrado(llave.cobroPrevioId)
        try {
          const cobro = await prepararAbonoConSaldoEnTx(tx, ctx, llave.ahora)
          const abono = await registrarAbonoEnTx(tx, cobro.contexto, cobro.entrada, reconciliationEnabled)
          return { abono, canje: cobro.canje }
        } catch (e) {
          // Q91/Q94: se sella con el candado de la llave puesto (el siguiente envío no entra antes del sello); sólo lo definitivo.
          sellarSiEsDefinitivo(venueId, input.idempotencyKey, e)
          throw e
        }
      },
      { etiqueta: 'payGiftCardBalanceOnOrder', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (err: any) {
    // r1 (A-2): carrera idempotente. Dos peticiones con la MISMA llave pasan la consulta de arriba; la segunda espera la
    // Order y, cuando entra, la cuenta ya está pagada o el saldo ya se consumió: falla ANTES del índice único de Payment
    // (cuenta PAGADA, GIFT_CARD_INSUFFICIENT_BALANCE, GIFT_CARD_AMOUNT_OUT_OF_RANGE por pendiente, CAS perdido). Antes
    // de mostrar CUALQUIER error se busca el cobro de la ganadora por la llave: mismo contenido ⇒ su respuesta, como
    // repetición; otro contenido ⇒ IDEMPOTENCY_KEY_REUSED. Sin ganadora, el error es real y sigue su camino.
    // Ronda 1 (fix 3): si la búsqueda de la ganadora falla (la base no contesta), sale el error ORIGINAL del cobro.
    let ganador: PayGiftCardBalanceResult | null
    try {
      ganador = await getGiftCardPaymentByKey(venueId, input.idempotencyKey)
    } catch (busqueda) {
      logger.warn('[ORDER.MOBILE] No se pudo buscar el cobro con saldo de esta llave tras un error; sale el error original', {
        venueId,
        orderId,
        error: busqueda instanceof Error ? busqueda.message : String(busqueda),
      })
      throw err
    }
    if (ganador) {
      if (mismoCobro(ganador)) {
        await liberarMesaSiQuedoSaldada(venueId, order.tableId, orderId)
        return { ...ganador, replay: true }
      }
      throw conflicto()
    }
    if (err?.code === 'P2002' || err instanceof CobroYaRegistrado) throw conflicto()
    if (err?.code === 'PAY_CASH_CAS_LOST') {
      throw new ConflictError(
        // r1 (M3): lo ve la cajera, sin jerga; la app reintenta con la misma idempotencyKey (contrato § 4).
        'Otro cobro cambió esta cuenta al mismo tiempo. Intenta otra vez.',
        'ORDER_PAYMENT_CONFLICT',
      )
    }
    throw err
  }

  return terminarCobroConSaldo(ctx, hecho)
}

/** El cobro con saldo de una cuenta, resuelto FUERA de la transacción (A17): lo que el núcleo y el después del commit necesitan. */
export interface ContextoDeCobroConSaldo {
  venueId: string
  orderId: string
  orderNumber: string
  tableId: string | null
  /** Su `vigente(card, ahora)` corre BAJO el candado del sobre (`prepararAbonoConSaldoEnTx`). */
  prueba: PruebaResuelta
  /** Pesos, venta SIN propina. */
  monto: Prisma.Decimal
  /** Pesos. */
  propina: Prisma.Decimal
  idempotencyKey: string
  /** Quien PROCESA el cobro (la sesión, Q110): `Payment.processedById` y el `staffId` del REDEEM. */
  effectiveStaffId: string | undefined
  deviceId: string | null
  marcarCocina: boolean
  /** El cliente de la cuenta para la lealtad (`legacyCustomer`), leído antes de la transacción. */
  cliente: { id: string; firstName: string | null; lastName: string | null } | null
  /** Sólo `pay-new-order` (S2b): la huella del cuerpo, que se guarda en el REDEEM. */
  operationHash?: string
  reviewRating?: number
}

type CanjeConSaldo = Array<{ giftCardId: string; amount: Prisma.Decimal; balanceAfter: Prisma.Decimal }>

/** Lo que `registrarAbonoEnTx` recibe para un cobro con saldo. `canje` lo llena el gancho que descuenta el sobre. */
export interface CobroConSaldoEnTx {
  contexto: AbonoEnTxContexto
  entrada: AbonoEnTxEntrada
  canje: CanjeConSaldo
}

/** Lo que salió de la transacción de un cobro con saldo. */
export interface AbonoConSaldoEnTx {
  abono: AbonoEnTx
  canje: CanjeConSaldo
}

/**
 * El cobro con saldo para el núcleo `registrarAbonoEnTx` (extraído de `payGiftCardBalanceOnOrder` SIN cambiarlo, S2b): resuelve
 * el tender con la transacción y arma los ganchos: bajo el candado de la Order rechazan lo que no puede pagar, bloquean el sobre y
 * juzgan la prueba con `ahora` (la hora que leyó el candado de la llave en ESTA transacción, Q91); dentro del cobro, descuentan.
 *
 * NO llama al núcleo, y NO toma el candado de la llave ni sella: eso es de quien abre la transacción (la llave va antes que todo).
 * El núcleo lo llama quien abre la `prisma.$transaction`, con su `tx` y su `reconciliationEnabled`: la guardia AST de turnos
 * (`paymentShiftClaim.callers.guard.test.ts`) exige que todos los llamadores de `registrarAbonoEnTx` lleguen por el MISMO camino a
 * su transacción, y `payCashOrder` lo llama directo desde la suya.
 */
export async function prepararAbonoConSaldoEnTx(
  tx: Prisma.TransactionClient,
  ctx: ContextoDeCobroConSaldo,
  ahora: Date,
): Promise<CobroConSaldoEnTx> {
  const { venueId, orderId, prueba, monto, propina } = ctx
  const tenderResuelto = await resolveGiftCardTenderForChargeInTx(tx, venueId)
  let bloqueados: LockedGiftCard[] = []
  const cobro: CobroConSaldoEnTx = {
    contexto: {
      venueId,
      orderId,
      effectiveStaffId: ctx.effectiveStaffId,
      marcarCocina: ctx.marcarCocina,
      // Siempre `false`: `payGiftCardBalanceOnOrder` rechaza antes las ventas con vales (GIFT_CARD_TENDER_NOT_ALLOWED) y la
      // venta nueva de `pay-new-order` no tiene sesión de vales.
      conSesionDeVales: false,
      // El personal ya se validó arriba y su rechazo salió como siempre (el cobro con saldo no difiere ese 400).
      rechazoDelPersonal: null,
      exigeSucursalQueVende: true,
    },
    entrada: {
      amountCents: pesosToCents(monto.toNumber()),
      tipCents: pesosToCents(propina.toNumber()),
      method: 'OTHER',
      idempotencyKey: ctx.idempotencyKey,
      isOfflineReplay: false,
      reviewRating: ctx.reviewRating,
      tender: { resuelto: tenderResuelto },
      canal: CANAL_DEL_COBRO_CON_SALDO,
      // Bajo el candado de la Order y ANTES de que el núcleo reclame el turno: aquí se rechaza todo lo que no puede
      // pagar y se bloquea el sobre (E4: Order → sobre → turno; ruling 5). Después del turno no se toma ningún sobre.
      trasCandadoDeOrden: async (txCandado, cuenta) => {
        // Un cobro con saldo es un cobro NUEVO: sobre una cancelada no se registra (el núcleo la reabriría).
        rechazarCobroNuevoSobreCancelada(cuenta.fresh.status, cuenta.fresh.mergedIntoOrderId)
        // Rappi 2b (T7): releído bajo el candado (la lectura de arriba fue sin él).
        rechazarAccionDeCobroSobreRappiEnEfectivo(cuenta.fresh)
        // Codex #1 (cierre): el candado de la Order serializa escrituras, no el desenlace del banco. Con un cobro de terminal
        // cuyo resultado no está acreditado, el banco todavía puede aprobar ese dinero: descontar el saldo cobraría la venta
        // dos veces. Las salidas de repetición (la llave que ya cobró, la ganadora de una carrera) siguen antes y en el catch.
        await assertNoLiveTerminalCharge(
          txCandado,
          { venueId, orderId },
          {
            mensaje: 'Hay un cobro en curso en la terminal para esta cuenta. Espera su resultado (o cancélalo) antes de cobrar con saldo.',
          },
        )
        // D8 / ruling 8: una tarjeta no se paga con saldo de otra (spec: no se compran tarjetas con saldo).
        if (await esCuentaDeTarjetasEnTx(txCandado, orderId)) {
          throw new GiftCardError(
            'GIFT_CARD_TENDER_NOT_ALLOWED',
            'Una tarjeta de regalo no se paga con saldo de otra tarjeta de regalo.',
            409,
          )
        }
        const pendiente = computeOrderBalance(cuenta.fresh, cuenta.previousPayments).remainingBalance
        if (monto.greaterThan(pendiente)) {
          throw new GiftCardError(
            'GIFT_CARD_AMOUNT_OUT_OF_RANGE',
            `Esta cuenta debe ${formatoPesos(pendiente)}: el saldo de la tarjeta no paga de más.`,
            422,
            { pendiente: pendiente.toNumber() },
          )
        }
        // Una prueba de posesión = un sobre (ruling 6: un cobro nunca descuenta más de MAX_SOBRES_POR_CUENTA, así
        // que las lecturas acotadas de la libreta —`sobresDelCanje`, `revertirCanjeEnTx`— lo ven completo).
        bloqueados = await lockGiftCardsForUpdate(txCandado, [prueba.giftCardId])
        const [card] = bloqueados
        if (!card || card.venueId !== venueId || card.status === 'PENDING' || card.status === 'DEACTIVATED') throw tarjetaNoEncontrada()
        // r1 (A-1) y Q91: la prueba se resolvió a un sobre ANTES de la transacción; si el gerente repuso el código (y la
        // liga) mientras esperábamos el candado, la prueba presentada ya no sirve. Se juzga con la hora leída bajo la llave.
        if (!prueba.vigente(card, ahora)) throw prueba.rechazo()
        if (card.status === 'BLOCKED') {
          throw new GiftCardError('GIFT_CARD_BLOCKED', 'Esta tarjeta de regalo está bloqueada. Pide al gerente que la revise.', 409)
        }
        if (card.status !== 'ACTIVE') throw tarjetaNoEncontrada()
        if (card.expiresAt && card.expiresAt.getTime() <= Date.now()) {
          throw new GiftCardError('GIFT_CARD_EXPIRED', 'Esta tarjeta de regalo ya venció.', 409)
        }
        const disponible = saldoUsable(bloqueados, new Date())
        if (disponible.lessThan(monto.plus(propina))) {
          throw new GiftCardError('GIFT_CARD_INSUFFICIENT_BALANCE', `Quedan ${formatoPesos(disponible)} en la tarjeta de regalo.`, 409, {
            saldoDisponible: disponible.toNumber(),
          })
        }
      },
      // El descuento escribe en el sobre que el gancho YA bloqueó: no toma candado nuevo después del turno.
      dentroDeLaTx: async (txCobro, abono) => {
        cobro.canje = await canjearSobresEnTx(txCobro, {
          venueId,
          orderId,
          paymentId: abono.paymentId,
          amount: monto.plus(propina),
          cards: bloqueados,
          staffId: ctx.effectiveStaffId ?? null,
          deviceId: ctx.deviceId,
          ...(ctx.operationHash ? { operationHash: ctx.operationHash } : {}),
        })
      },
    },
    canje: [],
  }
  return cobro
}

/**
 * Lo de DESPUÉS del commit de un cobro con saldo (extraído de `payGiftCardBalanceOnOrder` SIN cambiarlo, S2b): mesa, inventario,
 * recibo, referidos, lealtad, comandas y avisos en tiempo real; y la respuesta. Nada de aquí tumba el cobro.
 */
export async function terminarCobroConSaldo(ctx: ContextoDeCobroConSaldo, hecho: AbonoConSaldoEnTx): Promise<PayGiftCardBalanceResult> {
  const { venueId, orderId, effectiveStaffId, marcarCocina, monto, propina, prueba } = ctx
  const order = { orderNumber: ctx.orderNumber, customer: ctx.cliente }
  const { abono, canje } = hecho
  const { newPayment: payment, isFullyPaid, postingId, balance, loyaltyBase } = abono
  logger.info(`🎁 [ORDER.MOBILE] Cobro con saldo de tarjeta de regalo | paymentId=${payment.id} | order=${order.orderNumber}`)

  if (isFullyPaid && !abono.areaTicketOrder && abono.tableId) {
    try {
      const { releaseTableIfSettled } = await import('../tpv/table.tpv.service')
      await releaseTableIfSettled(venueId, abono.tableId)
    } catch (error) {
      logger.error('[ORDER.MOBILE] Liberar la mesa tras el cobro con saldo falló (el cobro quedó)', {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (isFullyPaid && postingId) {
    try {
      const { applySalePosting } = await import('@/services/inventory/inventoryPosting.service')
      // `validateStaffVenue` sólo devuelve `undefined` cuando no hubo personal: el viejo `|| input.staffId` era nulo también.
      await applySalePosting(postingId, effectiveStaffId || null)
    } catch (error) {
      logger.error('[ORDER.MOBILE] El inventario tras el cobro con saldo falló (el cobro quedó)', {
        orderId,
        postingId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (isFullyPaid) {
    void (async () => {
      try {
        const { runAutoReorderForVenue } = await import('@/services/dashboard/autoReorder.service')
        await runAutoReorderForVenue(venueId)
      } catch (error) {
        logger.error('[ORDER.MOBILE] Auto-reorden tras el cobro con saldo falló', {
          orderId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
  }
  // El recibo digital, armado IGUAL que en `payCashOrder` (después del commit, esperado para que el accessKey viaje en ESTA
  // respuesta); si falla, el cobro no se cae y llega `null` (decisión del coordinador, conciliación 14-oct).
  let digitalReceipt: PayGiftCardBalanceResult['digitalReceipt'] = null
  try {
    const receipt = await generateAndStoreReceipt(venueId, payment.id)
    digitalReceipt = mapDigitalReceiptResponse(receipt, await resolveAutofacturaAvailable(orderId))
  } catch (error) {
    logger.error('[ORDER.MOBILE] Recibo del cobro con saldo falló', {
      paymentId: payment.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  if (isFullyPaid) {
    try {
      const { onOrderPaid } = await import('@/services/referrals/referralQualification.service')
      await onOrderPaid({ orderId, venueId })
    } catch (error) {
      logger.error('[ORDER.MOBILE] Referidos tras el cobro con saldo fallaron', {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    // R1: USAR la tarjeta sí da sellos y puntos, como cualquier compra (spec § 5.4.5).
    try {
      const { awardLoyaltyForPaidOrder } = await import('@/services/shared/loyaltyOnPaidOrder')
      await awardLoyaltyForPaidOrder({
        venueId,
        orderId,
        orderTotal: loyaltyBase,
        staffId: effectiveStaffId,
        legacyCustomer: order.customer
          ? { id: order.customer.id, firstName: order.customer.firstName, lastName: order.customer.lastName }
          : null,
      })
    } catch (error) {
      logger.error('[ORDER.MOBILE] Lealtad tras el cobro con saldo falló', {
        orderId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (abono.comandaConElAbono || (isFullyPaid && marcarCocina && !abono.reabiertaDeCancelada)) {
    await armarComandasTrasCommit(venueId, orderId, 'PAID')
  }
  publicarFolioCambiado(venueId, orderId, abono.folioCambiado)

  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.PAYMENT_COMPLETED, {
      paymentId: payment.id,
      orderId,
      orderNumber: order.orderNumber,
      amount: monto.toNumber(),
      tipAmount: propina.toNumber(),
      method: 'OTHER',
      status: 'completed',
    })
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId,
      orderNumber: order.orderNumber,
      paymentStatus: balance.orderPaymentStatus,
    })
  }

  return {
    paymentId: payment.id,
    orderId,
    orderNumber: order.orderNumber,
    amount: monto.toNumber(),
    tipAmount: propina.toNumber(),
    redeemed: canje.map(c => ({
      giftCardId: c.giftCardId,
      last4: prueba.last4,
      amount: c.amount.toNumber(),
      balanceAfter: c.balanceAfter.toNumber(),
    })),
    orderRemaining: centavosAPesos(balance.remainingBalanceCents),
    orderPaymentStatus: balance.orderPaymentStatus,
    digitalReceipt,
    replay: false,
  }
}

/** S2b (Q58): `POST …/gift-cards/pay-new-order` — la venta de mostrador (como `createOrderWithItems`) y su cobro con saldo. */
export interface PayGiftCardOnNewOrderInput
  extends Omit<CreateOrderInput, 'externalId' | 'isOfflineReplay' | 'tableId' | 'tip' | 'splitType'> {
  /** 8–64 [A-Za-z0-9_-]: la del `Payment` y, con `giftpay:`, la de la cuenta. */
  idempotencyKey: string
  proof: PruebaDePosesion
  /** Pesos, venta SIN propina, > 0. Si un precio BAJÓ y pasa de lo que debe la venta, se cobra lo que debe (arreglo tras S8). */
  amount: Prisma.Decimal
  /** Pesos: la propina DEL COBRO (la de la orden en centavos no existe en esta ruta). */
  tip: Prisma.Decimal
  deviceId: string | null
  /** Q110: el usuario de la sesión, quien PROCESA el cobro. `staffId` sigue siendo el vendedor de la cuenta (Q76). */
  procesadoPor: string
  /** Como en `PayGiftCardBalanceInput`: es del cobro y no entra a la huella. */
  reviewRating?: number
}

/**
 * La huella del cuerpo de `pay-new-order` (Q58): lo que hace que dos envíos con la misma llave sean LA MISMA venta. Ni quién vende,
 * ni quién lo procesa, ni `iniciadoPor` (Q110): un reenvío de otra sesión es el mismo cuerpo.
 */
function huellaDeVentaConSaldo(venta: CreateOrderInput, giftCardId: string, monto: Prisma.Decimal, propina: Prisma.Decimal): string {
  return operationHash({
    // D27: el código del gerente no es parte de la venta (el de la cuenta tampoco entra): con otro código sigue siendo la misma.
    items: venta.items.map(i => ({ ...i, autorizacionDelDescuento: undefined })),
    orderType: venta.orderType ?? null,
    customerId: venta.customerId ?? null,
    customerName: venta.customerName ?? null,
    customerPhone: venta.customerPhone ?? null,
    stampRewardId: venta.stampRewardId ?? null,
    discount: venta.discount ?? 0,
    // Unión con develop: el descuento de catálogo de la cuenta cambia lo que la venta debe (otro cuerpo, otra huella).
    orderDiscountId: venta.orderDiscountId ?? null,
    // D5: otro cupón es otra venta (otro cuerpo, otra huella). Sin cupón, la huella de siempre: `undefined` no entra al hash.
    ...(venta.couponCode ? { couponCode: venta.couponCode } : {}),
    // Codex unión r1 #2: «Pagar después» decide si lo que falta es deuda del cliente.
    payLater: venta.payLater ?? null,
    // Codex código r1 · H2: con la marca, el cálculo del premio y lo que la caja cobró por él deciden lo que se debita: otro esperado es
    // otro cuerpo. Sin la marca no entran, así la huella de una caja vieja es la de siempre y sus reintentos siguen empatando.
    ...(venta.stampRewardPartsAware === true
      ? { stampRewardCalculo: 'PARTES', stampRewardExpectedDiscount: venta.stampRewardExpectedDiscount ?? null }
      : {}),
    // S4: sólo cuando vienen, así la huella de un cuerpo viejo es la de siempre.
    ...(venta.stampRewardComboAware === true ? { stampRewardComboAware: true } : {}),
    ...(venta.stampRewardVersion ? { stampRewardVersion: venta.stampRewardVersion } : {}),
    // S5: la elección («Usar sin …») sólo cuando viene: otra elección con la misma llave es otro cuerpo.
    ...(venta.stampRewardSkipParts !== undefined ? { stampRewardSkipParts: venta.stampRewardSkipParts } : {}),
    giftCardId,
    amount: monto.toFixed(2),
    tip: propina.toFixed(2),
  })
}

/** ¿El cobro de la llave es de ESTA venta? Su cuenta nació en esta ruta (`giftpay:`) y su REDEEM trae la MISMA huella. */
async function esLaMismaVentaConSaldo(venueId: string, paymentId: string, idempotencyKey: string, huella: string): Promise<boolean> {
  const pago = await prisma.payment.findFirst({
    where: { id: paymentId, venueId },
    select: { order: { select: { externalId: true } } },
  })
  if (pago?.order?.externalId !== llaveDeLaCuentaConSaldo(idempotencyKey)) return false
  const canje = await prisma.giftCardActivity.findFirst({
    where: { venueId, paymentId, type: 'REDEEM' },
    select: { operationHash: true },
  })
  return canje?.operationHash === huella
}

const PREMIO_DICE_SU_TEXTO = new Set([
  'STAMP_REWARD_MISSING_PARTS',
  'STAMP_REWARD_PARTS_UNREADABLE',
  'STAMP_REWARD_UPDATE_APP',
  'STAMP_REWARD_CHANGED',
  'STAMP_REWARD_SKIP_INVALID',
  'STAMP_REWARD_ONLY_AT_CHECKOUT',
  'STAMP_REWARD_NEEDS_NETWORK',
])

/**
 * Q60: en la venta que se cobra con saldo, un premio que ya no aplica NO deja pasar la venta sin premio (como la creación de
 * hoy): cobrar el saldo sobre un total sin el premio que la caja descontó dejaría una deuda escondida. Rechaza TODO (409); la
 * transacción se deshace y el premio sigue intacto. Un error que no es del premio (la base) sube tal cual.
 */
async function canjearPremioDeLaVentaEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  rewardId: string,
  origen: OrigenDelCanje,
  descuentoEsperado: number | undefined,
  generacionEsperada: Date | undefined,
) {
  const { canjearPremioEnTx } = await import('../wallet/redeemStampReward.service')
  try {
    return await canjearPremioEnTx(tx, venueId, orderId, rewardId, {
      origen,
      ...(descuentoEsperado !== undefined ? { descuentoEsperado } : {}),
      ...(generacionEsperada !== undefined ? { generacionEsperada } : {}),
    })
  } catch (error) {
    // Codex código r1 · H2: el premio ahora descuenta otro monto que el que la caja cobró. Sale tal cual (409 con `discount`): la caja
    // nueva relee el monto y vuelve a pedir el cobro. Nunca el genérico: «Quítalo y vuelve a cobrar» no es lo que pasó.
    if (error instanceof AppError && error.code === 'STAMP_REWARD_AMOUNT_CHANGED') throw error
    if (error instanceof AppError && error.statusCode >= 400 && error.statusCode < 500) {
      // Tarjeta de sellos fase 1: si el premio no aplica porque falta su pieza («Agrega … para usar el premio») o está dañado, la caja
      // lee ESE texto en vez del genérico (mismo código y mismo 409).
      // S4: los rechazos del combo también (actualizar la app, el premio cambió, sólo al cobrar).
      const dice = error.code !== undefined && PREMIO_DICE_SU_TEXTO.has(error.code)
      throw new GiftCardError(
        'GIFT_CARD_STAMP_REWARD_NOT_APPLIED',
        dice ? error.message : 'Ese premio ya no aplica a esta venta. Quítalo y vuelve a cobrar.',
        409,
      )
    }
    throw error
  }
}

/**
 * Arreglo tras S8 (ruling del coordinador sobre la regla del founder del 17-oct, «se cobra el precio que vio el cliente: siempre el
 * más bajo»). La app manda `amount` con lo que ELLA sumó (Q39); si su lista era vieja y un precio BAJÓ, la venta nace al precio
 * nuevo y ese `amount` pasa de lo que debe. Sólo entonces se cobra lo que la venta debe: el cliente nunca paga de más, la venta
 * queda pagada completa y la respuesta trae `priceChanges` y lo cobrado (`amount`). Sin una bajada, un `amount` de más sigue siendo
 * el 422 `GIFT_CARD_AMOUNT_OUT_OF_RANGE` del gancho (un error de la app que no se tapa). Sólo `pay-new-order`: `pay-gift-card` no
 * pasa por aquí. Un `amount` menor que lo que debe no se toca (pago parcial, como hoy).
 *
 * Lo que debe se calcula en la MISMA transacción, bajo el candado de la Order (el núcleo lo vuelve a tomar; es reentrante) y con la
 * MISMA aritmética que el tope del gancho (`computeOrderBalance`). Sin pagos: la cuenta nació unas líneas antes en esta misma
 * transacción y nada en medio registra un cobro. Si no debe nada (un premio la cubre), no hay nada que cobrar con saldo: se deja el
 * `amount` y el gancho responde el 422 de siempre.
 */
async function montoDeLaVentaNuevaEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  monto: Prisma.Decimal,
  cambiosDePrecio: CambioDePrecio[],
): Promise<Prisma.Decimal> {
  if (!cambiosDePrecio.some(c => c.unitPriceCents < c.displayedUnitPriceCents)) return monto
  const pendiente = await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)
  return monto.greaterThan(pendiente) && pendiente.greaterThan(0) ? pendiente : monto
}

/**
 * 🔴 DINERO. S5 (r6 #10, r7 #8; hz:ca384958:D3): lo que `pay-new-order` debita. Sin combo, el ajuste de precio de siempre
 * (`montoDeLaVentaNuevaEnTx`). Con un combo, UN solo pago: lo que mandó la caja tiene que ser lo que la venta debe tras el premio (sin
 * propina); otro monto (abono a mano, tarjeta que no alcanza, precio que subió o BAJÓ, hz:a029cb6b:D26) o «Se calcula al cobrar»
 * ⇒ 409 `STAMP_COMBO_ONE_PAYMENT` y la transacción se deshace: ni débito ni canje. La venta guarda su petición (`PAY_NEW_ORDER`). Un
 * premio de una parte y una venta sin premio siguen con el abono de hoy.
 * 🔴 La caja manda el MISMO cuerpo que cotizó, con los precios vistos de los extras (`displayedModifierPrices`, hz:a029cb6b:D26): sin
 * ellos, un extra que subió hace menos de 72 h haría deber aquí más que lo cotizado y cada intento acabaría en el 409.
 */
export async function montoDelCobroConSaldoEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  monto: Prisma.Decimal,
  cambiosDePrecio: CambioDePrecio[],
  venta: CreateOrderInput,
  premio: { reward: { parts: unknown } } | null,
): Promise<Prisma.Decimal> {
  if (!premio || !tieneVariasPartes(premio.reward.parts)) return montoDeLaVentaNuevaEnTx(tx, venueId, orderId, monto, cambiosDePrecio)
  const debe = await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)
  if (typeof venta.stampRewardExpectedDiscount !== 'number' || !monto.equals(debe)) {
    throw new ConflictError(STAMP_COMBO_ONE_PAYMENT.message, STAMP_COMBO_ONE_PAYMENT.code)
  }
  await guardarPeticionDelComboEnTx(tx, venueId, orderId, venta, 'PAY_NEW_ORDER')
  return monto
}

/**
 * Lo que debe una cuenta que nació en ESTA transacción (todavía sin pagos), bajo su candado (el núcleo lo vuelve a tomar; es
 * reentrante) y con la MISMA aritmética que el cobro (`computeOrderBalance`).
 */
async function saldoDeLaCuentaNuevaEnTx(tx: Prisma.TransactionClient, venueId: string, orderId: string): Promise<Prisma.Decimal> {
  if (!(await lockExistingOrderForPayment(tx, { venueId, orderId }))) throw new NotFoundError('Order not found')
  const cuenta = await tx.order.findUnique({
    where: { id: orderId, venueId },
    select: { subtotal: true, discountAmount: true, serviceChargeAmount: true, contratoDePrecio: true, taxAmount: true, status: true },
  })
  if (!cuenta) throw new NotFoundError('Order not found')
  return computeOrderBalance(cuenta, []).remainingBalance
}

/** D7 B: qué revisar al crear una venta con premio. `null` = como hoy (sin premio, sin el campo, o réplica de la cola sin red). */
export function revisionDelTotal(
  input: Pick<CreateOrderInput, 'stampRewardId' | 'stampRewardExpectedTotal'>,
  esReplaySinRed: boolean,
): { rewardId: string; esperadoCents: number } | null {
  if (!input.stampRewardId || typeof input.stampRewardExpectedTotal !== 'number' || esReplaySinRed) return null
  return { rewardId: input.stampRewardId, esperadoCents: input.stampRewardExpectedTotal }
}

/** D7 B: lo que queda del canje revisado para después del commit y la respuesta. */
export interface TotalRevisado {
  reward: Pick<StampRewardCanjeado, 'customerId' | 'rewardType' | 'rewardLabel'>
  discountAmount: number
}

export const CODIGO_TOTAL_CAMBIADO = 'ORDER_TOTAL_CHANGED'

/**
 * D7 v16-v18 (r17 #4, r19 #1): de los descuentos con que se valoró la venta, los de sus renglones (sin el de la cuenta), en pesos, para los
 * 409 de total y de precio: la MISMA lectura que calculó, nunca otra (el dueño pudo cambiarlos entre una y otra). PURA.
 */
export function descuentosDeLosRenglones(
  leidos: Array<{ id: string; [key: string]: any }>,
  items: Array<Pick<CreateOrderItemInput, 'discountId'>>,
): Array<{ id: string; name: string | null; type: string; value: number; maxDiscountAmount: number | null }> {
  const ids = new Set(items.map(i => i.discountId).filter((id): id is string => !!id))
  const vistos = new Set<string>()
  return leidos
    .filter(d => ids.has(d.id) && !vistos.has(d.id) && vistos.add(d.id))
    .map(d => ({
      id: d.id,
      name: d.name ?? null,
      type: d.type,
      value: Number(d.value),
      maxDiscountAmount: d.maxDiscountAmount == null ? null : Number(d.maxDiscountAmount),
    }))
}

/** D7 B: los `details` del 409 `ORDER_TOTAL_CHANGED`, en pesos como todo el dinero de esta API. PURA. */
export function detallesDelTotalCambiado(d: {
  falta: Prisma.Decimal
  esperadoCents: number
  stampReward: { applied: true; discount: number } | { applied: false; reason: string; code?: string }
  descuentos: Array<{
    id: string
    name: string | null
    type: string
    value: Prisma.Decimal | number
    maxDiscountAmount: Prisma.Decimal | number | null
  }>
  cambiosDePrecio: CambioDePrecio[]
}) {
  return {
    amountDue: Math.round(Number(d.falta) * 100) / 100,
    expectedTotal: d.esperadoCents / 100,
    stampReward: d.stampReward,
    discounts: d.descuentos.map(x => ({
      id: x.id,
      name: x.name,
      type: x.type,
      value: Number(x.value),
      maxDiscountAmount: x.maxDiscountAmount === null ? null : Number(x.maxDiscountAmount),
    })),
    ...(d.cambiosDePrecio.length ? { priceChanges: d.cambiosDePrecio } : {}),
  }
}

/**
 * 🔴 DINERO. D7 B (hz:ca384958:D7, decisión del founder del 5-dic, «revisar antes de crear»): con la transacción que CREA la venta,
 * canjea el premio (él decide su monto: sin `descuentoEsperado`) y compara lo que falta cobrar (sin propina) con lo que vio el cliente.
 * Si el premio no aplica (un «no» 4xx) o el total no es igual al centavo, lanza 409 `ORDER_TOTAL_CHANGED` con los números nuevos: la
 * transacción se deshace entera (venta, renglones, premio) y la caja enseña el total nuevo ANTES de cobrar. El reintento con la misma
 * llave vuelve a calcular y da lo mismo, sin nada creado. Un error que no es del premio (la base) sube tal cual.
 */
async function canjearYRevisarTotalEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  revision: { rewardId: string; esperadoCents: number },
  input: Pick<CreateOrderInput, 'items'>,
  venta: Pick<VentaCalculada, 'cambiosDePrecio' | 'renglonesDistintos' | 'descuentosDeRenglon'>,
  /** S4: quién canjea, la generación que escaneó la caja y, para un combo, el descuento que confirmó (otro ⇒ no gasta aunque el total empate). */
  canjeDe: { origen: OrigenDelCanje; generacionEsperada?: Date; descuentoEsperado?: number },
): Promise<TotalRevisado> {
  const { cambiosDePrecio, renglonesDistintos } = venta
  const { canjearPremioEnTx } = await import('../wallet/redeemStampReward.service')
  // ANTES del canje: si dice que no, este número no depende de nada que haya alcanzado a escribir.
  const sinPremio = await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)
  // D7 v16 (r17 #4): las definiciones con que se valoró la venta, sin otra lectura (el dueño pudo cambiarlas entre una y otra).
  const descuentos = descuentosDeLosRenglones(venta.descuentosDeRenglon, input.items)
  const totalCambiado = (falta: Prisma.Decimal, stampReward: Parameters<typeof detallesDelTotalCambiado>[0]['stampReward']) => {
    logger.warn('D7: total de la venta con premio distinto al que vio el cliente (409, no se crea)', {
      venueId,
      esperadoCents: revision.esperadoCents,
      faltaCents: Math.round(Number(falta) * 100),
      renglonesDistintos,
      premioAplicado: stampReward.applied,
    })
    return new ConflictError(
      'El total de la venta cambió. Revisa el total antes de cobrar.',
      CODIGO_TOTAL_CAMBIADO,
      detallesDelTotalCambiado({ falta, esperadoCents: revision.esperadoCents, stampReward, descuentos, cambiosDePrecio }),
    )
  }
  let canje: Awaited<ReturnType<typeof canjearPremioEnTx>>
  try {
    canje = await canjearPremioEnTx(tx, venueId, orderId, revision.rewardId, {
      origen: canjeDe.origen,
      ...(canjeDe.generacionEsperada !== undefined ? { generacionEsperada: canjeDe.generacionEsperada } : {}),
      ...(canjeDe.descuentoEsperado !== undefined ? { descuentoEsperado: canjeDe.descuentoEsperado } : {}),
    })
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error
    throw totalCambiado(sinPremio, { applied: false, reason: error.message, ...(error.code ? { code: error.code } : {}) })
  }
  const falta = await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)
  // D7 v16 (r17 #2): también si la suma cuadra pero un renglón no (dos cambios que se compensan reparten distinto en «Por producto»).
  if (Math.round(Number(falta) * 100) !== revision.esperadoCents || renglonesDistintos.length > 0) {
    throw totalCambiado(falta, { applied: true, discount: canje.discountAmount })
  }
  return { reward: canje.reward, discountAmount: canje.discountAmount }
}

export const MENSAJE_FALTO_EFECTIVO = 'Faltó efectivo. No se cobró y el premio sigue en el carrito: cobra otra vez.'

/**
 * S4 (hz:ca384958:D3): ¿falta efectivo para cobrar la venta con su combo? `T` = lo que se debe + la propina (una sola vez) y `r` el
 * AJUSTE del redondeo del modo de la caja: falta si lo recibido no llega ni a `T` ni a `T + r`. Es la frontera de la regla 4 de la caja
 * (`decidirTrasCorreccion`, RedondeoDeEfectivo.kt): con «hacia arriba», $100.20 exactos alcanzan aunque redondeado sean $100.50. PURA.
 */
export function faltaEfectivoDelCombo(
  amountDueCents: number,
  cash: { receivedCents: number; tipCents: number; roundingMode?: CashRoundingModeTS | null },
): boolean {
  const total = amountDueCents + cash.tipCents
  const r = redondearEfectivo(total, cash.roundingMode ?? 'OFF')
  return cash.receivedCents < Math.min(total, total + r)
}

/** S4: con un combo canjeado y efectivo, que lo recibido alcance; si no, 409 y la transacción de la venta se deshace entera. */
async function revisarEfectivoDelComboEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  cash: NonNullable<CreateOrderInput['stampRewardCash']>,
): Promise<void> {
  const amountDueCents = Math.round(Number(await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)) * 100)
  if (faltaEfectivoDelCombo(amountDueCents, cash)) {
    throw new ConflictError(MENSAJE_FALTO_EFECTIVO, 'STAMP_COMBO_CASH_SHORT', { amountDueCents })
  }
}

/**
 * 🔴 DINERO. S4 (r6 #5): el premio de una venta NUEVA, dentro de la transacción que la crea. Un combo se canjea aquí siempre (nunca
 * después del commit: no existe una venta con combo sin canjear que otra caja pueda cobrar):
 * - con el total de D7, por `canjearYRevisarTotalEnTx` (un «no» deshace la venta entera con 409 `ORDER_TOTAL_CHANGED`);
 * - sin él, una caja que sabe de combos no crea nada (Codex rumbo A r5 #6): nadie habría comparado lo cobrado con la venta;
 * - la réplica de la cola y la caja que no sabe de combos, bajo un SAVEPOINT: la venta nace sin el combo, con el porqué.
 * Con efectivo, después del canje, lo recibido tiene que alcanzar (`STAMP_COMBO_CASH_SHORT`, que deshace todo). «Ya pagó de otra forma»
 * sigue la misma regla (dirección B, 15-dic): la caja manda el total de D7 y, si cambió, no nace nada; la cajera lo arregla ahí mismo.
 * Un premio de una parte sin el total de D7 ni versión sigue su canje de hoy, después del commit (`null`).
 */
export async function canjearPremioDeLaVentaNuevaEnTx(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  revision: ReturnType<typeof revisionDelTotal>,
  input: CreateOrderInput,
  venta: VentaCalculada,
): Promise<{ revisado: TotalRevisado; amountDueCents?: number } | { comboRechazado: StampRewardOnOrderResult } | null> {
  const rewardId = input.stampRewardId!
  const leido = await tx.stampReward.findFirst({ where: { id: rewardId, venueId }, select: { parts: true } })
  const combo = tieneVariasPartes(leido?.parts)
  const origen = origenDeLaCaja(input, input.metodoDePago === 'CASH' || input.metodoDePago === 'CARD')
  const generacionEsperada = generacionDelPremio(input)
  // La réplica de la cola nunca recibe el 409 de D7: su combo va por el savepoint y se rechaza ahí (`STAMP_REWARD_NEEDS_NETWORK`).
  if (revision && !(combo && origen.replica)) {
    const descuentoEsperado = combo ? descuentoEsperadoDelPremio(input.stampRewardExpectedDiscount, 'PARTES', false) : undefined
    const revisado = await canjearYRevisarTotalEnTx(tx, venueId, orderId, revision, input, venta, {
      origen,
      ...(generacionEsperada !== undefined ? { generacionEsperada } : {}),
      ...(descuentoEsperado !== undefined ? { descuentoEsperado } : {}),
    })
    if (!combo) return { revisado }
    if (input.metodoDePago === 'CASH' && input.stampRewardCash) {
      await revisarEfectivoDelComboEnTx(tx, venueId, orderId, input.stampRewardCash)
    }
    return { revisado, amountDueCents: await guardarPeticionDelComboEnTx(tx, venueId, orderId, input, input.metodoDePago ?? null) }
  }
  if (!combo && generacionEsperada === undefined) return null
  if (combo && !origen.replica && origen.comboAware) {
    throw new BadRequestError('Actualiza la app para canjear este premio', 'STAMP_REWARD_UPDATE_APP')
  }

  const { canjearPremioEnTx, MENSAJE_PREMIO_CAMBIO } = await import('../wallet/redeemStampReward.service')
  await tx.$executeRawUnsafe('SAVEPOINT canje_del_combo')
  try {
    await canjearPremioEnTx(tx, venueId, orderId, rewardId, {
      origen,
      ...(generacionEsperada !== undefined ? { generacionEsperada } : {}),
    })
    // `revisarOrigenDelCanje` rechaza todo combo antes de quemarlo. Sólo pasa si entre las dos lecturas el combo se volvió otro premio
    // (reactivado con una parte, Codex rumbo A r7 #1): se deshace el canje y la venta nace sin él, como con cualquier premio que cambió.
    throw new ConflictError(MENSAJE_PREMIO_CAMBIO, 'STAMP_REWARD_CHANGED')
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT canje_del_combo')
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT canje_del_combo')
    logger.warn('No se pudo aplicar el premio combo a una venta nueva', { venueId, orderId, stampRewardId: rewardId, code: error.code })
    const rechazo = resultadoDelRechazo(error)
    // S5: la venta nace SIN el combo y lo guarda así; la caja cobra el saldo definitivo sin el premio (también en el reintento).
    // Codex r1 #1: aquí sólo se llega con un combo o con `stampRewardVersion`, que la caja manda sólo al escanear un combo: decide lo que
    // PIDIÓ la caja, no el premio de hoy (una devolución y otra cartilla pudieron dejarlo de una parte).
    const amountDueCents = await guardarPeticionDelComboEnTx(tx, venueId, orderId, input, input.metodoDePago ?? null, {
      codigo: error.code ?? null,
      motivo: error.message,
      ...(rechazo.discount !== undefined ? { descuento: rechazo.discount } : {}),
    })
    return { comboRechazado: { ...rechazo, amountDueCents } }
  }
}

/**
 * S5 (hz:ca384958:D3): la petición del combo que guarda la venta (`Order.stampRewardRequest`): lo que pidió la caja y cómo terminó. Va en
 * la MISMA transacción que el canje (o su rechazo) y decide todo reintento con la misma llave (`respuestaGuardadaDelCombo`).
 */
export interface PeticionDelCombo {
  rewardId: string
  version: string | null
  sinPartes: ParteSinUsar[] | 'INVALIDA'
  /** Lo que la cajera vio y confirmó (centavos); `null`: «Se calcula al cobrar» (sólo el combo completo). */
  montoCents: number | null
  metodo: 'CASH' | 'CARD' | 'PAY_NEW_ORDER' | null
  resultado: 'CANJEADO' | 'RECHAZADO'
  codigo?: string | null
  motivo?: string
  /** Codex r3 #3: el descuento recalculado del «El premio ahora descuenta $X» (pesos), para que el reintento lo devuelva igual. */
  descuento?: number
}

/** S5: la petición de la caja tal como se guarda y se compara (PURA). */
function peticionDeLaCaja(input: CreateOrderInput): Pick<PeticionDelCombo, 'rewardId' | 'version' | 'sinPartes' | 'montoCents'> {
  return {
    rewardId: input.stampRewardId ?? '',
    version: typeof input.stampRewardVersion === 'string' && input.stampRewardVersion !== '' ? input.stampRewardVersion : null,
    sinPartes: input.stampRewardSkipParts ?? [],
    montoCents: typeof input.stampRewardExpectedDiscount === 'number' ? input.stampRewardExpectedDiscount : null,
  }
}

/** S5: escribe la petición del combo y devuelve lo que la venta debe ahora (centavos enteros, sin propina), en la misma transacción. */
async function guardarPeticionDelComboEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  orderId: string,
  input: CreateOrderInput,
  metodo: PeticionDelCombo['metodo'],
  rechazo?: { codigo: string | null; motivo: string; descuento?: number },
): Promise<number> {
  const peticion: PeticionDelCombo = {
    ...peticionDeLaCaja(input),
    metodo,
    ...(rechazo ? { resultado: 'RECHAZADO' as const, ...rechazo } : { resultado: 'CANJEADO' as const }),
  }
  await tx.order.updateMany({ where: { id: orderId, venueId }, data: { stampRewardRequest: peticion as unknown as Prisma.InputJsonValue } })
  return Math.round(Number(await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)) * 100)
}

/** S5: la petición guardada por una venta con combo, o `null` (una venta sin ella, o con la forma vieja de S3: sólo `metodo`). */
/** S5: las partes que la caja dejó, como argumento extra de la bitácora del canje (sin ellas, la llamada de siempre). */
function partesSinUsarDeLaVenta(venta: Pick<CreateOrderInput, 'stampRewardSkipParts'>): [ParteSinUsar[]] | [] {
  return Array.isArray(venta.stampRewardSkipParts) && venta.stampRewardSkipParts.length ? [venta.stampRewardSkipParts] : []
}

export function leerPeticionGuardada(valor: Prisma.JsonValue | null | undefined): PeticionDelCombo | null {
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return null
  const p = valor as Record<string, unknown>
  if (typeof p.rewardId !== 'string' || (p.resultado !== 'CANJEADO' && p.resultado !== 'RECHAZADO')) return null
  return p as unknown as PeticionDelCombo
}

/** S5: ¿el reintento pide lo mismo que se guardó? Premio, versión, elección y el MISMO importe (`null` sólo empata con `null`). */
function esLaMismaPeticion(guardada: PeticionDelCombo, input: CreateOrderInput): boolean {
  const ahora = peticionDeLaCaja(input)
  return (
    ahora.rewardId === guardada.rewardId &&
    ahora.version === (guardada.version ?? null) &&
    JSON.stringify(ahora.sinPartes) === JSON.stringify(guardada.sinPartes ?? []) &&
    ahora.montoCents === (guardada.montoCents ?? null)
  )
}

/**
 * 🔴 DINERO. S5 (r8 #11, r9 #7, r10 #6, r11 #2, r12 #2): el reintento con la misma llave de una venta que guardó la petición de su combo.
 * NUNCA canjea: el canje ya pasó (o ya se rechazó) en la transacción que creó la venta. Bajo el candado de la venta (Venue → Order):
 * 1. el cuerpo ya no trae el premio ⇒ el resultado guardado;
 * 2. trae lo mismo ⇒ el resultado guardado, leído por ESE premio;
 * 3. trae otra cosa ⇒ lo que la venta tiene, con `cobrable: false` (nunca «no aplicado» sobre una venta con el combo).
 * Con la venta cancelada o la fila del combo borrada: `cobrable: false` y `amountDueCents: null`.
 */
export async function respuestaGuardadaDelCombo(
  venueId: string,
  orderId: string,
  guardada: PeticionDelCombo,
  input: CreateOrderInput,
): Promise<StampRewardOnOrderResult> {
  const otraPeticion = !!input.stampRewardId && !esLaMismaPeticion(guardada, input)
  const leido = await withDeadlockRetry(
    async tx => {
      if (!(await lockExistingOrderForPayment(tx, { venueId, orderId }))) return null
      const orden = await tx.order.findUnique({
        where: { id: orderId, venueId },
        select: {
          status: true,
          paymentStatus: true,
          subtotal: true,
          discountAmount: true,
          serviceChargeAmount: true,
          contratoDePrecio: true,
          taxAmount: true,
        },
      })
      if (!orden) return null
      const pagos = await tx.payment.findMany({
        where: { orderId, venueId, status: 'COMPLETED' },
        select: PAGO_PARA_SALDO_SELECT,
        // ponytail: una venta de mostrador con combo se cobra en un solo pago; 500 es holgura, no un límite real.
        take: 500,
      })
      const premio =
        guardada.resultado === 'CANJEADO' ? await stampRewardOutcomeForExistingOrder(venueId, orderId, guardada.rewardId, tx) : null
      return { orden, pagos, premio }
    },
    { etiqueta: 'respuestaGuardadaDelCombo', ...ORDER_LOCK_WAIT_BUDGET },
  )
  const viva = !!leido && claseDeEstado(leido.orden.status) === 'VIVA'
  const debe = viva ? Math.round(Number(computeOrderBalance(leido!.orden, leido!.pagos).remainingBalance) * 100) : null
  if (guardada.resultado === 'RECHAZADO') {
    const code =
      guardada.codigo && CODIGOS_DEL_PREMIO_NO_APLICADO.has(guardada.codigo) ? (guardada.codigo as CodigoDelPremioNoAplicado) : undefined
    return {
      applied: false,
      reason: guardada.motivo ?? 'El premio no quedó aplicado a esta venta.',
      ...(code ? { code } : {}),
      ...(typeof guardada.descuento === 'number' ? { discount: guardada.descuento } : {}),
      amountDueCents: debe,
    }
  }
  const premio = leido?.premio
  const conCombo = viva && !!premio?.applied
  const sinPagar = !!leido && leido.orden.paymentStatus !== 'PAID' && !leido.pagos.some(p => p.type !== 'REFUND')
  return {
    ...(conCombo ? premio! : { applied: false, reason: 'El premio ya no está en esta venta.' }),
    combo: true,
    cobrable: conCombo && sinPagar && !otraPeticion,
    amountDueCents: conCombo ? debe : null,
  }
}

/** S4: lo de después del commit de un combo que la transacción rechazó: la traza de lo que la caja cobró y el porqué. */
async function terminarComboRechazado(
  venueId: string,
  orderId: string,
  input: Pick<CreateOrderInput, 'stampRewardId' | 'stampRewardExpectedDiscount'>,
  rechazo: StampRewardOnOrderResult,
  staffId: string | undefined,
): Promise<StampRewardOnOrderResult> {
  await traceStampRewardMismatch(venueId, orderId, input.stampRewardId!, staffId, input.stampRewardExpectedDiscount, rechazo)
  return rechazo
}

/** D7 B: lo de después del commit de un canje que ya se hizo en la transacción de crear: bitácora, tarjeta del cliente y la traza. */
async function terminarCanjeRevisado(
  venueId: string,
  orderId: string,
  input: Pick<CreateOrderInput, 'stampRewardId' | 'stampRewardExpectedDiscount' | 'stampRewardSkipParts'>,
  revisado: TotalRevisado,
  staffId: string | undefined,
): Promise<StampRewardOnOrderResult> {
  const { avisarPremioCanjeado } = await import('../wallet/redeemStampReward.service')
  avisarPremioCanjeado(
    venueId,
    orderId,
    input.stampRewardId!,
    revisado.reward,
    revisado.discountAmount,
    staffId,
    ...partesSinUsarDeLaVenta(input),
  )
  // La misma forma que el canje de hoy (`canjearEnVentaNueva`).
  const result: StampRewardOnOrderResult = {
    applied: true,
    discountAmount: revisado.discountAmount,
    rewardLabel: revisado.reward.rewardLabel,
    totalRevisado: true,
  }
  await traceStampRewardMismatch(venueId, orderId, input.stampRewardId!, staffId, input.stampRewardExpectedDiscount, result)
  return result
}

/**
 * S2b (Q58): crear la cuenta de mostrador y cobrar con saldo en UNA transacción: pasan las dos o ninguna. El premio y los
 * descuentos se consumen sólo si el cobro pasa; otra caja nunca ve la cuenta sin su cobro (nace dentro de la transacción).
 *
 * Orden (A22a, como S2): (0) el rechazo sellado de la llave; (1) el sobre de la prueba SIN validarla; (2) la salida por llave
 * (atajo); (3) fuera de la transacción, todo lo que sólo lee; y dentro, LO PRIMERO el candado de la llave (Q91), después la
 * cuenta, el premio, la bandera de cocina y el cobro (si un precio BAJÓ, por lo que la venta debe: `montoDeLaVentaNuevaEnTx`). Un
 * rechazo de dentro se sella (Q94).
 */
export async function payGiftCardOnNewOrder(
  venueId: string,
  input: PayGiftCardOnNewOrderInput,
): Promise<PayGiftCardBalanceResult & { priceChanges?: CambioDePrecio[] }> {
  if (!LLAVE_DE_COBRO_CON_SALDO.test(input?.idempotencyKey ?? '')) {
    throw new BadRequestError('idempotencyKey debe tener de 8 a 64 caracteres (letras, números, guion o guion bajo).')
  }
  // A19b: sin lista fija de kinds; uno desconocido lo rechaza la prueba (`giftCardProof`) con el mismo 400.
  if (typeof input?.proof?.kind !== 'string') {
    throw new BadRequestError('Falta cómo se identificó la tarjeta: código, liga o teléfono.')
  }
  const monto = pesosExactos(input.amount, 'amount')
  const propina = pesosExactos(input.tip ?? new Prisma.Decimal(0), 'tip')
  if (!monto.greaterThan(0))
    throw new GiftCardError('GIFT_CARD_AMOUNT_OUT_OF_RANGE', 'El monto a pagar con saldo debe ser mayor a cero.', 422)
  const llave = input.idempotencyKey

  // (0) Q91: una llave con un rechazo definitivo sellado responde ESE rechazo, sin leer la base.
  const sellado = rechazoSellado(venueId, llave)
  if (sellado) throw sellado
  // (1) El sobre que la prueba nombra, SIN validarla: la huella lo lleva. Un kind desconocido es 400 aquí.
  const sobreId = await sobreDeLaPrueba(venueId, input.proof)
  if (!sobreId) throw tarjetaNoEncontrada()

  // La venta como la crearía `POST /orders`, con lo que esta ruta NO acepta puesto por el server: la cuenta nace con la llave
  // del cobro, en línea, sin mesa (las mesas usan `pay-gift-card`) y sin propina de orden (`tip` es la propina DEL COBRO). Mesa,
  // `externalId` e `isOfflineReplay` ya los rechaza el esquema con 400 (`payNewOrderSchema`); pisarlos aquí es la segunda red.
  const { idempotencyKey: _llave, proof, amount: _monto, tip: _propina, deviceId, procesadoPor, reviewRating, ...datosDeLaVenta } = input
  const venta: CreateOrderInput = {
    ...datosDeLaVenta,
    externalId: llaveDeLaCuentaConSaldo(llave),
    isOfflineReplay: false,
    tableId: null,
    splitType: null,
    tip: 0,
  }
  const huella = huellaDeVentaConSaldo(venta, sobreId, monto, propina)
  const conflicto = () =>
    new GiftCardError('IDEMPOTENCY_KEY_REUSED', 'Esta llave ya registró otro cobro. Genera una llave nueva para este cobro.', 409)

  // (2) La salida por llave: un ATAJO (no decide nada que el candado de la llave no vuelva a decidir).
  const yaExiste = await prisma.payment.findUnique({
    where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } },
    select: { id: true },
  })
  if (yaExiste) {
    const previo = await getGiftCardPaymentByKey(venueId, llave)
    if (!previo || !(await esLaMismaVentaConSaldo(venueId, previo.paymentId, llave, huella))) throw conflicto()
    return { ...previo, replay: true }
  }

  // (3) Fuera de la transacción, lo que sólo lee.
  logger.info(`🎁 [ORDER.MOBILE] Venta nueva cobrada con saldo de tarjeta de regalo | venue=${venueId} | ${venta.items.length} artículos`)
  validarOrigenYTipoDeVenta(venta)
  const prep = await prepararVentaDeMostrador(venueId, venta)
  const prueba = await resolverPrueba(venueId, proof, { deviceId: deviceId ?? null })
  await ensureGiftCardTender(prisma, venueId)
  // Q110: quien PROCESA el cobro es la sesión (el vendedor de la cuenta, Q76, ya lo validó `prepararVentaDeMostrador`).
  const effectiveStaffId = await validateStaffVenue(procesadoPor, venueId)
  // El gate se resuelve FUERA de la transacción y viaja como 4º argumento del núcleo (la guardia AST de turnos lo sigue).
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  // La cocina se decide como `debeMarcarCocina(venueId, { orderId })`, pero la cuenta todavía no existe: las dos respuestas
  // posibles se leen aquí (nunca dentro: piden su propia conexión) y dentro se elige por los renglones recién creados.
  const cocinaConPreparacion = await debeMarcarCocina(venueId, { hasPreparation: true })
  const cocinaSinPreparacion = await debeMarcarCocina(venueId, {})

  let hecho: {
    creada: VentaDeMostradorCreada
    premio: Awaited<ReturnType<typeof canjearPremioDeLaVentaEnTx>> | null
    ctx: ContextoDeCobroConSaldo
    cobrado: AbonoConSaldoEnTx
  }
  try {
    hecho = await withDeadlockRetry(
      async tx => {
        // Q91: LO PRIMERO, el candado de la llave (antes que el de `externalId` de la cuenta). Un reintento espera aquí al primer
        // envío; si ése ya cobró, sale por su respuesta (el catch de abajo compara la huella).
        const tomada = await tomarLlaveDeCobro(tx, venueId, llave)
        if (tomada.cobroPrevioId) throw new CobroYaRegistrado(tomada.cobroPrevioId)
        try {
          const creada = await crearVentaDeMostradorEnTx(tx, venueId, venta, prep)
          // Segunda red: la cuenta de esta llave ya existía sin su cobro (otro escritor del índice). Sale como la ganadora: con
          // cobro y la misma huella ⇒ su respuesta; si no, IDEMPOTENCY_KEY_REUSED (la orden va en el lugar del cobro: no se lee).
          if ('existente' in creada) throw new CobroYaRegistrado(creada.existente.id)
          const orderId = creada.order.id
          const premio = venta.stampRewardId
            ? await canjearPremioDeLaVentaEnTx(
                tx,
                venueId,
                orderId,
                venta.stampRewardId,
                // S4: canjea y debita en una sola transacción: es un cobro del momento (con saldo, no en efectivo).
                origenDeLaCaja({ ...venta, metodoDePago: null }, true),
                descuentoEsperadoDelPremio(
                  venta.stampRewardExpectedDiscount,
                  calculoDelPremio(venta),
                  capturadaAntesDeLlegar(venta, llegadaDeLaPeticion()),
                ),
                generacionDelPremio(venta),
              )
            : null
          const conPreparacion = await tx.orderItem.findFirst({
            where: { orderId, order: { venueId }, serviceCourse: { path: ['preparationVersion'], equals: 1 } },
            select: { id: true },
          })
          // Arreglo tras S8: si un precio BAJÓ, la app sumó `amount` con la lista vieja; se cobra lo que la venta debe. La huella
          // sigue siendo la del cuerpo enviado (con su `amount`), así el reintento con la misma llave reconoce este cobro.
          const montoACobrar = await montoDelCobroConSaldoEnTx(tx, venueId, orderId, monto, creada.venta.cambiosDePrecio, venta, premio)
          const ctx: ContextoDeCobroConSaldo = {
            venueId,
            orderId,
            orderNumber: creada.order.orderNumber,
            tableId: null,
            prueba,
            monto: montoACobrar,
            propina,
            idempotencyKey: llave,
            effectiveStaffId,
            deviceId: deviceId ?? null,
            marcarCocina: conPreparacion ? cocinaConPreparacion : cocinaSinPreparacion,
            // La cuenta nace con su cliente primario (`orderCustomers`): la lealtad lo lee de ahí; esto es sólo el respaldo.
            cliente: prep.normalizedCustomerId ? { id: prep.normalizedCustomerId, firstName: null, lastName: null } : null,
            operationHash: huella,
            reviewRating,
          }
          const cobro = await prepararAbonoConSaldoEnTx(tx, ctx, tomada.ahora)
          const abono = await registrarAbonoEnTx(tx, cobro.contexto, cobro.entrada, reconciliationEnabled)
          return { creada, premio, ctx, cobrado: { abono, canje: cobro.canje } }
        } catch (e) {
          // Q91/Q94: se sella con el candado de la llave puesto; sólo lo definitivo.
          sellarSiEsDefinitivo(venueId, llave, e)
          throw e
        }
      },
      { etiqueta: 'payGiftCardOnNewOrder', ...ORDER_LOCK_WAIT_BUDGET },
    )
  } catch (err: any) {
    // Después del rollback: si la llave ya tiene su cobro (un envío ganó la carrera), se responde ESE cobro sólo si es la misma
    // venta (la huella); un cuerpo distinto con la misma llave nunca recibe la venta ganadora como `replay`. Si la búsqueda de la
    // ganadora falla (la base no contesta), sale el error ORIGINAL.
    let ganador: PayGiftCardBalanceResult | null
    try {
      ganador = await getGiftCardPaymentByKey(venueId, llave)
    } catch (busqueda) {
      logger.warn('[ORDER.MOBILE] No se pudo buscar el cobro con saldo de esta llave tras un error; sale el error original', {
        venueId,
        error: busqueda instanceof Error ? busqueda.message : String(busqueda),
      })
      throw err
    }
    if (ganador) {
      if (await esLaMismaVentaConSaldo(venueId, ganador.paymentId, llave, huella)) return { ...ganador, replay: true }
      throw conflicto()
    }
    // hz:e1c9f36f:D3: la cita se juntó con otra cuenta en ese mismo segundo; su aviso claro, no el de la llave repetida.
    const deLaCita = await rechazoDeVentaDeCitaUnida(venueId, venta, prep.linkedReservationId, null, err)
    if (deLaCita !== err) throw deLaCita
    if (err?.code === 'P2002' || err instanceof CobroYaRegistrado) throw conflicto()
    if (err?.code === 'PAY_CASH_CAS_LOST') {
      throw new ConflictError('Otro cobro cambió esta cuenta al mismo tiempo. Intenta otra vez.', 'ORDER_PAYMENT_CONFLICT')
    }
    throw err
  }

  // Después del commit, en el orden de la creación de hoy: lo de la venta, el premio, el aviso de la cuenta nueva y lo del cobro.
  const { creada, premio, ctx, cobrado } = hecho
  await terminarVentaDeMostrador(venueId, creada, prep)
  if (premio && venta.stampRewardId) {
    const { avisarPremioCanjeado } = await import('../wallet/redeemStampReward.service')
    avisarPremioCanjeado(
      venueId,
      ctx.orderId,
      venta.stampRewardId,
      premio.reward,
      premio.discountAmount,
      venta.staffId,
      ...partesSinUsarDeLaVenta(venta),
    )
    await traceStampRewardMismatch(venueId, ctx.orderId, venta.stampRewardId, venta.staffId, venta.stampRewardExpectedDiscount, {
      applied: true,
      discountAmount: premio.discountAmount,
      rewardLabel: premio.reward.rewardLabel,
    })
  }
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId: ctx.orderId,
      orderNumber: ctx.orderNumber,
      orderType: creada.order.type,
      source: creada.order.source,
      // El total con el premio ya descontado, leído bajo el candado de la cuenta en la transacción del cobro.
      total: centavosAPesos(cobrado.abono.balance.orderTotalCents),
    })
  }
  const resultado = await terminarCobroConSaldo(ctx, cobrado)
  const { cambiosDePrecio } = creada.venta
  return cambiosDePrecio.length ? { ...resultado, priceChanges: cambiosDePrecio } : resultado
}

/** Máquina de efectivo: la cuenta con la llave del folio ya existía sin su cierre (otro escritor tomó `maquina-<folio>`). */
export class CuentaDeLaMaquinaYaExiste extends Error {
  constructor() {
    super('CUENTA_DE_LA_MAQUINA_YA_EXISTE')
  }
}

/** Lo que la máquina ya cobró, para registrarlo como una venta nueva pagada (R4-1). */
export interface VentaQueCobroLaMaquina<T> {
  /** El pedido como lo lee `POST /orders` (sin mesa, propina de orden ni llave: aquí se pisan). */
  venta: CreateOrderInput
  referenceCC: string
  /** Centavos: la mercancía que cobró la máquina y la propina, aparte (R3#6). */
  saleCents: number
  tipCents: number
  /** La sesión que sube el cierre: quien PROCESA el cobro (el vendedor de la cuenta sigue siendo `venta.staffId`). */
  procesadoPor: string
  /** Hora física del cierre (para reportes, D93); `null` = desconocida. */
  horaDelCierre: Date | null
  /** Estrellas del cliente (1 a 5), del carrito congelado. */
  reviewRating?: number
  /** El turno de la venta (A, ya validado por el servidor con inicio y fin) o, sin turno conocido, `porConciliar` (nunca el vivo). */
  turno: { shiftIdDeLaVenta: string | null; porConciliar: boolean }
  /** Dentro de la MISMA transacción, con el pago ya escrito: el cierre de la máquina. */
  cerrarEnTx: (
    tx: TxConReintento,
    cobro: { orderId: string; paymentId: string; appliedCents: number; shiftId: string | null },
  ) => Promise<T>
}

/**
 * Máquina de efectivo (R4-1, R3#1, R3#6): la cuenta nace, se paga y se cierra en UNA transacción, así que ninguna otra caja la ve
 * abierta. Se paga lo que la cuenta debe, a lo más `saleCents` (si el precio bajó, el resto es el excedente de quien llama); la
 * propina va completa y aparte. Es dinero YA capturado (`isOfflineReplay`): el precio que vio el cliente se respeta como en la cola.
 */
export async function venderLoQueCobroLaMaquina<T>(venueId: string, v: VentaQueCobroLaMaquina<T>): Promise<T> {
  const llave = `maquina-${v.referenceCC}`
  const venta: CreateOrderInput = {
    ...v.venta,
    externalId: llave,
    isOfflineReplay: true,
    tableId: null,
    splitType: null,
    tip: 0,
    payLater: null,
    cashDrawerSessionId: null,
    shiftIdDeLaVenta: v.turno.shiftIdDeLaVenta,
    turnoPorConciliar: v.turno.porConciliar,
    turnoDelServidor: Boolean(v.turno.shiftIdDeLaVenta),
  }
  validarOrigenYTipoDeVenta(venta)
  const llegada = new Date()
  // Fuera de la transacción, lo que sólo lee (como `payGiftCardOnNewOrder`).
  // hz:ddfcd1d0:D5 (Codex r6 #1): los billetes ya están en la máquina. Con las ventas apagadas se registran igual (nunca se rechaza
  // dinero ya recibido) y el dueño lo ve en su bitácora; la caja ya no deja empezar un cobro así (`MaquinaDeEfectivo`).
  const prep = await prepararVentaDeMostrador(venueId, venta, llegada, false, { dineroYaRecibido: true })
  const effectiveStaffId = await validateStaffVenue(v.procesadoPor, venueId)
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)

  const hecho = await withDeadlockRetry(
    async tx => {
      const idDeLaVenta = cuid()
      const sinVentas = await declararSinVentaNuevaEnTx(tx, venueId, idDeLaVenta, 'dinero-capturado')
      const creada = await crearVentaDeMostradorEnTx(tx, venueId, venta, prep, idDeLaVenta)
      if ('existente' in creada) throw new CuentaDeLaMaquinaYaExiste()
      // 🔴 Fase 1a (decisión a del founder, Codex r1 #1 #9 #10): la máquina no cobra NINGÚN descuento. Si la cuenta nace con uno (de
      // renglón, de cuenta, cortesía, cupón, promoción o premio), no se aplica: se revierte y quien llama guarda el dinero como incidencia.
      if (new Prisma.Decimal(creada.order.discountAmount ?? 0).gt(0)) {
        throw new AppError('La máquina no cobra ventas con descuento.', 422, true, 'CASH_MACHINE_SALE_WITH_DISCOUNT')
      }
      const orderId = creada.order.id
      // Recorte de la 1a (founder «a», 21-nov, R3): las ventas de la máquina no mandan comanda a cocina.
      const marcarCocina = false
      const saldoCents = pesosToCents((await saldoDeLaCuentaNuevaEnTx(tx, venueId, orderId)).toNumber())
      // 🔴 Codex r2 #7: en CENTAVOS y antes de escribir el abono. La tolerancia del saldo (`orderBalance`) daba por pagada una cuenta de
      // $100.01 con $100.00: si a la mercancía le falta aunque sea un centavo, se revierte y quien llama guarda el 202 SIN_SALDAR.
      if (saldoCents > v.saleCents) {
        throw new AppError('La cuenta no quedó pagada con lo que cobró la máquina.', 422, true, 'CASH_MACHINE_SALE_NOT_SETTLED')
      }
      const abono = await registrarAbonoEnTx(
        tx,
        { venueId, orderId, effectiveStaffId, marcarCocina, conSesionDeVales: false, rechazoDelPersonal: null },
        {
          amountCents: Math.max(0, Math.min(v.saleCents, saldoCents)),
          tipCents: v.tipCents,
          method: 'CASH',
          idempotencyKey: llave,
          isOfflineReplay: true,
          ...(v.horaDelCierre ? { horaDelAparato: v.horaDelCierre.getTime() } : {}),
          llegada,
          reviewRating: v.reviewRating,
          tender: null,
          cashMachineRef: v.referenceCC,
          shiftIdDeLaVenta: v.turno.shiftIdDeLaVenta ?? undefined,
          turnoPorConciliar: v.turno.porConciliar,
          turnoDelServidor: Boolean(v.turno.shiftIdDeLaVenta),
        },
        reconciliationEnabled,
      )
      // 🔴 Codex r1 #1: un folio PAGADO nunca deja la cuenta debiendo (otra caja cobraría el resto). Si el servidor la armó por más de lo
      // que entró en la máquina, se revierte entera y quien llama conserva el cierre físico como incidencia.
      if (!abono.isFullyPaid) {
        throw new AppError('La cuenta no quedó pagada con lo que cobró la máquina.', 422, true, 'CASH_MACHINE_SALE_NOT_SETTLED')
      }
      const cierre = await v.cerrarEnTx(tx, {
        orderId,
        paymentId: abono.newPayment.id,
        appliedCents: abono.aplicadoCents,
        shiftId: abono.newPayment.shiftId ?? null,
      })
      return { creada, abono, cierre, marcarCocina, sinVentas }
    },
    { etiqueta: 'venderLoQueCobroLaMaquina', ...ORDER_LOCK_WAIT_BUDGET },
  )

  // Después del commit, como la venta y el cobro de hoy. Nada de aquí puede desmentir lo cobrado.
  const { creada, abono, marcarCocina } = hecho
  const orderId = creada.order.id
  void avisarDineroEnSucursalSinVentas(
    venueId,
    { via: 'maquina-de-efectivo', paymentId: abono.newPayment.id, orderId, amount: String(abono.newPayment.amount) },
    hecho.sinVentas,
  )
  // Sin «descuento sin aprobación» (D22): la venta de la máquina nunca nace con descuento (se revierte arriba).
  await terminarVentaDeMostrador(venueId, creada, prep)
  if (abono.isFullyPaid && abono.postingId) {
    try {
      const { applySalePosting } = await import('@/services/inventory/inventoryPosting.service')
      await applySalePosting(abono.postingId, effectiveStaffId ?? null)
    } catch (err) {
      logger.error('[MAQUINA] El inventario de la venta falló (el cobro quedó; lo repone el respaldo)', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  if (abono.isFullyPaid) {
    try {
      const { awardLoyaltyForPaidOrder } = await import('@/services/shared/loyaltyOnPaidOrder')
      await awardLoyaltyForPaidOrder({
        venueId,
        orderId,
        orderTotal: abono.loyaltyBase,
        staffId: effectiveStaffId,
        legacyCustomer: prep.normalizedCustomerId ? { id: prep.normalizedCustomerId, firstName: null, lastName: null } : null,
      })
    } catch (err) {
      logger.error('[MAQUINA] La lealtad de la venta falló (el cobro quedó)', {
        orderId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
    if (marcarCocina) await armarComandasTrasCommit(venueId, orderId, 'PAID')
  }
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_CREATED, {
      orderId,
      orderNumber: creada.order.orderNumber,
      orderType: creada.order.type,
      source: creada.order.source,
      total: centavosAPesos(abono.balance.orderTotalCents),
    })
    broadcastingService.broadcastToVenue(venueId, SocketEventType.PAYMENT_COMPLETED, {
      paymentId: abono.newPayment.id,
      orderId,
      orderNumber: creada.order.orderNumber,
      amount: abono.aplicadoCents / 100,
      tipAmount: abono.propinaCents / 100,
      method: 'CASH',
      status: 'completed',
    })
  }
  return hecho.cierre
}

/**
 * «Regresar el saldo y cancelar la cuenta» (spec § 5.4.4): el cliente se fue después de pagar una parte con saldo. Sólo
 * para cuentas NO pagadas cuyos únicos pagos vivos son del tender de regalo. Un camino propio bajo el mismo candado que
 * `cancelOrderInTransaction`; el guardia general de cancelación no se relaja. Devuelve `replay: true` si la cuenta ya la
 * había cancelado esta misma `operationKey` (r1, F9: la bitácora la escribe C3 sólo con `replay: false`; aquí no).
 *
 * Ruling 7 (A8): un sobre DEACTIVATED (la terminal ya devolvió el dinero de su compra, E1) nunca recibe saldo de vuelta en
 * silencio: la operación se rechaza entera ANTES de escribir nada. El cobro con saldo sigue vivo y a la vista en la cuenta
 * abierta, y ese sobre lleva su anomalía `REFUND_WITHOUT_CANCEL` (E1: la escribe el gancho de reembolsos de B1); el
 * gerente decide.
 *
 * Permisos 4e-2 (hz:1c2e2347:D7): con `autorizacion.requerido` (la sesión no tiene `giftCards:redeem`), el PIN del gerente vale hasta
 * `hastaCentavos`. Lo que de verdad se regresa (venta + propina de cada cobro, ya sin lo devuelto antes) se compara ANTES de la primera
 * devolución: si pasa del tope, 403 y nada se escribe. Si no, el PIN se gasta y la bitácora con `autorizadoPor` se escribe en la MISMA
 * transacción (`bitacoraEnLaTx: true`). Las dos salidas de repetición (`replay`) no gastan nada.
 */
export async function returnGiftBalanceAndCancelOrder(
  venueId: string,
  orderId: string,
  input: {
    staffId: string
    operationKey: string
    autorizacion?: AutorizacionAtada
    hastaCentavos?: number
    origen?: { ipAddress?: string; userAgent?: string }
  },
): Promise<{ replay: boolean; bitacoraEnLaTx?: true }> {
  if (!LLAVE_DE_OPERACION_DE_SALDO.test(input?.operationKey ?? '')) {
    throw new BadRequestError(
      'La llave de la operación debe tener de 8 a 128 caracteres (letras, números, guion, guion bajo o dos puntos).',
    )
  }
  const conPin = input.autorizacion?.requerido ? input.autorizacion : undefined
  const tope = input.hastaCentavos
  if (conPin && (tope === undefined || !Number.isSafeInteger(tope) || tope <= 0)) throw new BadRequestError('Falta el tope autorizado')
  const staffId = await validateStaffVenue(input.staffId, venueId)
  const raiz = 'gr' + createHash('sha256').update(input.operationKey).digest('hex').slice(0, 48)
  const llaveDeReverso = (i: number) => `${raiz}:${i}`
  const { bloquearCobroParaReembolso, writeRefundInTx } = await import('../shared/writeRefundInTx')
  /** Lo que falta devolver de un cobro ya bloqueado (venta y propina por separado), en centavos. */
  const pendienteDeDevolver = (b: Awaited<ReturnType<typeof bloquearCobroParaReembolso>>) => ({
    ventaCents: Math.max(0, pesosToCents(Number(b.original.amount)) - b.refundedSalesCents),
    propinaCents: Math.max(0, pesosToCents(Number(b.original.tipAmount)) - b.refundedTipsCents),
  })

  const resultado = await withDeadlockRetry(
    async tx => {
      let scope: Awaited<ReturnType<typeof lockTableOrderScope>>
      try {
        // D3 (hz:381780f0): los candados de comandas que pedirá el retiro, de entrada (como `cancelOrderInTransaction`).
        const kdsOrderIds = await cuentasDeSusComandas(tx, venueId, orderId)
        scope = await lockTableOrderScope(tx, { venueId, orderIds: [orderId], kdsOrderIds })
      } catch (error) {
        if (error instanceof NotFoundError && error.message === 'Venue not found') throw new NotFoundError('Order not found')
        throw error
      }
      const cuenta = await tx.order.findUnique({
        where: { id: orderId, venueId },
        select: { id: true, status: true, paymentStatus: true, source: true, posRawData: true, workOrderId: true },
      })
      if (!cuenta) throw new NotFoundError('Order not found')
      // Este camino cancela con abonos y no pasa por el guardia de cancelar.
      exigirQueNoSeaDeEncargo(cuenta.workOrderId)
      /** El tender de regalo y los pagos vivos de la cuenta (uno de más para saber si pasan del tope). */
      const leerCobros = async () => ({
        tender: await tx.venueTenderType.findFirst({ where: { venueId, systemKind: 'GIFT_CARD' }, select: { id: true } }),
        cobros: await tx.payment.findMany({
          where: { venueId, orderId, status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
          select: { id: true, tenderTypeId: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: MAX_SOBRES_POR_CUENTA + 1,
        }),
      })

      // La primera devolución ESCRITA lleva siempre la llave `:0` (abajo): si existe, esta operación ya corrió.
      const previo = await tx.payment.findUnique({
        where: { venueId_idempotencyKey: { venueId, idempotencyKey: llaveDeReverso(0) } },
        select: { orderId: true },
      })
      if (previo && previo.orderId !== orderId) {
        throw new GiftCardError(
          'IDEMPOTENCY_KEY_REUSED',
          'Esta llave ya se usó para regresar el saldo de otra cuenta. Vuelve a intentarlo desde la cuenta.',
          409,
        )
      }
      if (claseDeEstado(cuenta.status) === 'CANCELADA') {
        if (previo) return null // reintento de una operación que ya terminó
        // Ronda 1 (fix 1): si ya no quedaba nada que regresar, la primera llamada canceló SIN escribir ninguna devolución y
        // no existe `:0`. Su reintento (la respuesta se perdió y la cola lo reenvía) se reconoce porque TODOS los pagos vivos
        // de la cuenta son del tender de regalo y ya están devueltos completos: es una repetición y nada se escribe. Este
        // camino es el único que cancela esa cuenta (el guardia general rechaza una PARTIAL), así que no se rechaza antes.
        const { tender, cobros } = await leerCobros()
        const soloSaldo = Boolean(tender) && cobros.length > 0 && cobros.length <= MAX_SOBRES_POR_CUENTA
        if (soloSaldo && cobros.every(c => c.tenderTypeId === tender?.id)) {
          let todoDevuelto = true
          for (const cobro of [...cobros].sort((a, b) => a.id.localeCompare(b.id))) {
            const pendiente = pendienteDeDevolver(
              await bloquearCobroParaReembolso(tx, { venueId, paymentId: cobro.id, expectedOrderId: orderId }),
            )
            if (pendiente.ventaCents + pendiente.propinaCents > 0) {
              todoDevuelto = false
              break
            }
          }
          if (todoDevuelto) return null
        }
        throw new BadRequestError('Esta cuenta ya está cancelada.', 'ORDER_ALREADY_CANCELLED')
      }
      rechazarCancelacionLocalDeRappi(cuenta)
      if (cuenta.paymentStatus === 'PAID') {
        throw new GiftCardError('GIFT_CARD_TENDER_NOT_ALLOWED', 'Esta cuenta ya está pagada: para devolver dinero usa un reembolso.', 409)
      }

      const kds = await retirarComandasDeVentaAnulada(tx, venueId, orderId, { staffId, reason: 'Saldo de tarjeta de regalo regresado' })
      await assertNoLiveTerminalCharge(tx, { venueId, orderId })
      const { tender, cobros } = await leerCobros()
      if (!tender || cobros.length === 0 || cobros.some(c => c.tenderTypeId !== tender.id)) {
        throw new GiftCardError(
          'GIFT_CARD_TENDER_NOT_ALLOWED',
          'Sólo se regresa el saldo y se cancela una cuenta cuyos únicos pagos son con tarjeta de regalo.',
          409,
        )
      }
      // Ronda 1 (fix 5): pasar del tope tiene su propio mensaje (antes decía que había pagos que no eran de saldo).
      if (cobros.length > MAX_SOBRES_POR_CUENTA) {
        throw new GiftCardError(
          'GIFT_CARD_TENDER_NOT_ALLOWED',
          `Esta cuenta tiene más de ${MAX_SOBRES_POR_CUENTA} cobros con saldo de tarjeta de regalo: no se pueden regresar todos de una vez. Pide al gerente que la revise.`,
          409,
          { motivo: 'DEMASIADOS_COBROS', maximo: MAX_SOBRES_POR_CUENTA },
        )
      }

      // 🔴 LEALTAD (deuda P1, 31-oct): el premio de sellos y los puntos vuelven al cliente, igual que al anular. Antes de los abonos: el
      // reembolso reclama el turno y Customer/StampReward van antes que él (Order → Customer/StampReward; premio → cobro → turno al
      // crear la venta). Si algo falla después, la transacción revierte también esto.
      // S9 (P2-5, R55 b): en una cuenta de FOLIO no se borran: sus beneficios regresan a la clienta y su fila se queda como cortesía
      // (beneficios → sobres, como las demás cancelaciones).
      const canjes = await devolverCanjesDeVentaAnuladaEnTx(tx, {
        venueId,
        orderId,
        staffId,
        camino: 'returnGiftBalance',
        abonosDeSaldoSeRegresanEnEstaTx: true,
      })

      // r1 (A-3) y ruling 5: Order → cobros originales → sobres → turno, TODO antes del primer `writeRefundInTx` (que reclama
      // el turno, `claimShiftForRefund`). Con dos o más cobros, bloquear los sobres del segundo teniendo ya el turno abriría
      // un ciclo de espera con otra caja que tenga ese sobre y espere el mismo turno (E4). Se bloquean los cobros en el orden
      // de id y la UNIÓN de sus sobres en UNA llamada (el ORDER BY de `lockGiftCardsForUpdate` es el orden canónico).
      // El bucle de abajo reusa esos candados: el que vuelve a pedir `revertirCanjeEnTx` es sobre filas ya tomadas (cada
      // cobro descuenta un solo sobre, ruling 6, así que `sobresDelCanje` y la libreta leen el mismo conjunto).
      const bloqueos = new Map<string, Awaited<ReturnType<typeof bloquearCobroParaReembolso>>>()
      for (const cobro of [...cobros].sort((a, b) => a.id.localeCompare(b.id))) {
        bloqueos.set(cobro.id, await bloquearCobroParaReembolso(tx, { venueId, paymentId: cobro.id, expectedOrderId: orderId }))
      }
      // Lo que falta devolver de cada cobro. Uno ya devuelto completo no se toca (ni su sobre se bloquea).
      const porDevolver = cobros
        .map(cobro => ({ cobro, bloqueado: bloqueos.get(cobro.id)!, ...pendienteDeDevolver(bloqueos.get(cobro.id)!) }))
        .filter(p => p.ventaCents + p.propinaCents > 0)
      const sobresDeLosCobros: string[] = []
      for (const p of porDevolver) sobresDeLosCobros.push(...(await sobresDelCanje(tx, { venueId, paymentId: p.cobro.id })))
      const sobres = await lockGiftCardsForUpdate(tx, sobresDeLosCobros)

      // Ruling 7: un sobre DEACTIVATED no recibe saldo de vuelta (`revertirCanjeEnTx` le sumaría saldo a una tarjeta muerta,
      // fuera de la vista de todos). Se rechaza todo antes de escribir: el cobro con saldo sigue en la cuenta abierta. La regla es la
      // de la libreta (B1 r1, fix 5); aquí sólo cambia el texto.
      await rechazarSiRegresaASobreDesactivado(tx, venueId, sobres, (cuales, cuantos) =>
        cuantos === 1
          ? `La tarjeta de regalo terminación ${cuales} ya fue cancelada: su saldo no se puede regresar. Cobra lo que falta con otro medio o pide al gerente que la revise.`
          : `Las tarjetas de regalo terminación ${cuales} ya fueron canceladas: su saldo no se puede regresar. Cobra lo que falta con otro medio o pide al gerente que las revise.`,
      )

      // Permisos 4e-2 (hz:1c2e2347:D7): el tope del PIN contra lo que de verdad se regresa, antes de escribir la primera devolución.
      let bitacoraEnLaTx = false
      if (conPin) {
        const aRegresarCents = porDevolver.reduce((suma, p) => suma + p.ventaCents + p.propinaCents, 0)
        if (aRegresarCents > tope!) throw new AutorizacionNoSirveError('NO_SIRVE', conPin.llave)
        const autorizadoPor = await exigirPinDeOperacionEnTx(tx, venueId, conPin)
        await tx.activityLog.create({
          data: {
            action: 'GIFT_CARD_BALANCE_RETURNED_ORDER_CANCELLED',
            entity: 'Order',
            entityId: orderId,
            staffId: staffId ?? null,
            venueId,
            data: { operationKey: input.operationKey, autorizadoPor },
            ipAddress: input.origen?.ipAddress ?? null,
            userAgent: input.origen?.userAgent ?? null,
          },
        })
        bitacoraEnLaTx = true
      }

      // Llaves `:0`, `:1`… en el orden en que se ESCRIBEN: la primera devolución siempre es `:0` (la que reconoce el reintento).
      let escritas = 0
      for (const p of porDevolver) {
        const { refundPaymentId } = await writeRefundInTx(tx, {
          // D19 (Codex plan r2 #3): SÍ se fija lo reabierto aunque la cuenta se cancele aquí mismo: si después la revive dinero ya
          // capturado (efectivo de la cola sin red de otra caja), el saldo devuelto no puede volver a contar como cobrado.
          originalPaymentId: p.cobro.id,
          venueId,
          salesRefundCents: p.ventaCents,
          tipRefundCents: p.propinaCents,
          refundedItems: [],
          reason: 'CANCELLED_ORDER',
          note: 'Saldo de tarjeta de regalo regresado al cancelar la cuenta',
          staffId: staffId ?? null,
          idempotencyKey: llaveDeReverso(escritas),
          tenderCommission: 'NONE',
          shift: 'CLAIM_LIVE',
          provenance: 'MANUAL',
          bloqueado: p.bloqueado,
        })
        escritas += 1
        await enqueueRefundPaymentEffectsInTx(tx, refundPaymentId, p.cobro.id)
        await revertirCanjeEnTx(tx, {
          venueId,
          originalPaymentId: p.cobro.id,
          refundPaymentId,
          amount: new Prisma.Decimal(p.ventaCents + p.propinaCents).dividedBy(100),
          staffId: staffId ?? null,
        })
      }

      const cancelada = await tx.order.update({
        where: { id: orderId, venueId },
        // hz:e82938e1:D39 (como D38 en `cancelOrderInTransaction`): las comandas ya se retiraron (arriba); la marca de «por mandar a
        // cocina» se va con la anulación. Si se quedaba y el dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el
        // barrido armaba la comanda de una cancelada reabierta, y la regla S1 dice que no vuelve a la cocina.
        data: { status: 'CANCELLED', kitchenPendingAt: null, version: { increment: 1 } },
        select: { tableId: true },
      })
      const boundTable = scope.tables.find(table => table.currentOrderId === orderId)
      const { reconcileTableAfterOrderRemovedInTransaction } = await import('../tpv/table.tpv.service')
      const reconciled = await reconcileTableAfterOrderRemovedInTransaction(tx, scope, orderId)
      const ownTable = reconciled.tables.find(table => table.id === cancelada.tableId)
      const table = reconciled.tables.find(row => row.id === boundTable?.id) ?? ownTable ?? null
      const tpvTableFreed = Boolean(ownTable?.status === 'AVAILABLE' && ownTable.currentOrderId === null)
      const affectedRefs: HttpEnvelope['affectedRefs'] = [
        { kind: 'Order', id: orderId },
        ...reconciled.tables.map(row => ({ kind: 'Table' as const, id: row.id })),
        ...kds.kdsOrderIds.map(id => ({ kind: 'KdsOrder' as const, id })),
        ...kds.kdsOrderItemIds.map(id => ({ kind: 'KdsOrderItem' as const, id })),
      ]
      return {
        orderId,
        table,
        tables: reconciled.tables,
        hadBoundTable: Boolean(boundTable),
        tpvTableFreed,
        affectedRefs,
        clientasConPremio: canjes?.clientasConPremio,
        bitacoraEnLaTx,
      }
    },
    { etiqueta: 'returnGiftBalanceAndCancelOrder', ...ORDER_LOCK_WAIT_BUDGET },
  )

  if (!resultado) return { replay: true }
  await publishCancelledOrder(venueId, resultado, staffId, 'Saldo de tarjeta de regalo regresado')
  // r1 (F9): sin `logAction` aquí. `GIFT_CARD_BALANCE_RETURNED_ORDER_CANCELLED` tiene un solo dueño: el controller de C3,
  // fuera de la transacción y sólo con `replay: false`; con el PIN del gerente, la transacción (Permisos 4e-2).
  return resultado.bitacoraEnLaTx ? { replay: false, bitacoraEnLaTx: true } : { replay: false }
}

/**
 * «Agregar cliente» en «Cobro exitoso» (POST /mobile/venues/:venueId/payments/:paymentId/customer).
 * `staffId` = quien LIGA (authContext.userId del controller): es el actor del sello tardío y de la bitácora.
 */
export async function attachCustomerToPayment(
  venueId: string,
  paymentId: string,
  customerId: string,
  staffId?: string | null,
  opciones: { actor?: CustomerAttributionActor; historicalOnly?: boolean } = {},
) {
  const normalizedPaymentId = paymentId?.trim()
  const normalizedCustomerId = customerId?.trim()

  if (!normalizedPaymentId) {
    throw new BadRequestError('paymentId es requerido')
  }
  if (!normalizedCustomerId) {
    throw new BadRequestError('customerId es requerido')
  }

  const payment = await prisma.payment.findFirst({
    where: {
      id: normalizedPaymentId,
      venueId,
    },
    select: {
      id: true,
      orderId: true,
    },
  })

  if (!payment) {
    throw new NotFoundError('Payment not found')
  }

  return attachCustomerToOrder(venueId, payment.orderId, normalizedCustomerId, staffId, {
    ...opciones,
    paymentId: normalizedPaymentId,
    actor: opciones.actor ?? { staffId, canAttachAtReceipt: true },
  })
}

export async function attachCustomerToLatestPayment(
  venueId: string,
  input: {
    customerId: string
    amountCents: number
    tipCents?: number
    staffId?: string | null
    /** Quien LIGA (authContext.userId). `staffId` sigue siendo quien COBRÓ: filtra processedById. */
    actorStaffId?: string | null
    actor?: CustomerAttributionActor
  },
) {
  const normalizedCustomerId = input.customerId?.trim()
  if (!normalizedCustomerId) {
    throw new BadRequestError('customerId es requerido')
  }
  if (!Number.isFinite(input.amountCents) || input.amountCents <= 0) {
    throw new BadRequestError('amountCents es requerido')
  }

  const since = new Date(Date.now() - 15 * 60 * 1000)
  const amount = new Prisma.Decimal(input.amountCents / 100)
  const tipAmount = new Prisma.Decimal((input.tipCents || 0) / 100)
  const processedById = input.staffId?.trim() || undefined

  const payment = await prisma.payment.findFirst({
    where: {
      venueId,
      status: 'COMPLETED',
      amount,
      tipAmount,
      ...(processedById ? { processedById } : {}),
      createdAt: { gte: since },
    },
    orderBy: {
      createdAt: 'desc',
    },
    select: {
      id: true,
      orderId: true,
    },
  })

  if (!payment) {
    throw new NotFoundError('Payment not found')
  }

  return attachCustomerToOrder(venueId, payment.orderId, normalizedCustomerId, input.actorStaffId, {
    paymentId: payment.id,
    actor: input.actor ?? { staffId: input.actorStaffId, canAttachAtReceipt: true },
  })
}

/**
 * 🔴 BAJO-3 (full-testing, 15-oct-2026) + M1 (ronda 1): dos «Agregar cliente» del MISMO cliente a la vez leían «sin liga» y los
 * dos creaban: el segundo chocaba con un único (P2002) y respondía 500. Ante CUALQUIER choque se relee la liga (no se decide
 * por el índice que reportó Postgres: ver `ligaDeClienteEnVenta.ts`): si este cliente ya quedó ligado, se reintenta (la
 * relectura ve la liga de la otra llamada) y sigue como éxito; si no (el primario de OTRO cliente a la vez), sube como antes.
 * El tope sólo evita un ciclo si la liga aparece y desaparece.
 */
const INTENTOS_DE_LIGA = 3

/**
 * Liga un cliente a una venta (la del «Agregar cliente» después de cobrar) y, si la venta ya se cobró, le da su sello
 * tardío (spec 2026-10-14 §3.1). Devuelve los campos de orden de siempre más `loyalty` (`SaleStampOutcome | null`, campo
 * nuevo y opcional para las apps: `null` = no pintar nada).
 *
 * Idempotente ante el mismo cliente agregado varias veces (BAJO-3): una sola liga, ningún 500, y la fila de auditoría sólo
 * desde la llamada que CREÓ (o promovió a primario) la liga (`ligaNueva`).
 */
export async function attachCustomerToOrder(
  venueId: string,
  orderId: string,
  customerId: string,
  staffId?: string | null,
  opciones: { actor?: CustomerAttributionActor; historicalOnly?: boolean; paymentId?: string; sinReemplazar?: boolean } = {},
) {
  const pedido = customerId?.trim()

  if (!pedido) {
    throw new BadRequestError('customerId es requerido')
  }
  // hz:95925cb6:D13: el nombre y el teléfono que se copian a la venta son los de la ficha que quedó (dentro se vuelve a resolver).
  const normalizedCustomerId = await idVigente(venueId, pedido)

  const [order, customer] = await Promise.all([
    prisma.order.findFirst({
      where: {
        id: orderId,
        venueId,
      },
      select: {
        id: true,
        orderNumber: true,
      },
    }),
    prisma.customer.findUnique({
      where: { id: normalizedCustomerId },
      select: {
        id: true,
        venueId: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
      },
    }),
  ])

  if (!order) {
    throw new NotFoundError('Order not found')
  }
  if (!customer || customer.venueId !== venueId) {
    throw new NotFoundError('Customer not found')
  }

  const displayName = customerDisplayName(customer)

  // Import dinámico, como `loyaltyOnPaidOrder` en `payCashOrder`; ANTES de abrir la transacción, para no cargar módulos con el
  // candado de la fila de la orden tomado.
  const { reabrirLealtadSiAplica, awardLoyaltyForLateCustomer } = await import('@/services/shared/loyaltyOnLateCustomer')

  // hz:1b1ff063:D1: por `withDeadlockRetry` porque la liga puede quitar un canje de la titular que sale (escribe `Customer`,
  // `LoyaltyTransaction`, `StampReward`): un interbloqueo se repite entero, como en «Cambiar cliente».
  const ligarEnTransaccion = () =>
    withDeadlockRetry(
      async tx => {
        // 🔴 Ronda 1 (F1/F3): PRIMERA sentencia, el candado de la venta — el MISMO que toman la liga de la TPV, quitar cliente,
        // editar invitado y `/fast` (el cobro toma el `FOR UPDATE` canónico, que choca con éste). Sin él, una liga del POS (inserta
        // la liga y luego escribe la venta) y una de la TPV (candado de la venta y luego la liga) se tomaban los candados en orden
        // inverso y Postgres mataba a una por bloqueo mutuo (40P01), medido con 3 POS + 3 TPV.
        // R3-2 (ronda 3): `FOR NO KEY UPDATE` (`bloquearVentaParaLiga`): serializa contra el cobro y las demás ligas sin
        // interbloquearse con el `FOR KEY SHARE` de las llaves foráneas (las métricas del cobro).
        if (!(await bloquearCuentaParaEditar(tx, { venueId, orderId }, 'ATRIBUCION'))) throw new NotFoundError('Order not found')
        // hz:95925cb6:D13 (dirección 1): la ficha que quedó, resuelta bajo el candado de la venta, antes de comparar la titular, ligar y
        // reabrir la lealtad (el MCP y una petición que esperó a la junta llegan con el id de la que se fue).
        const clienteId = (await fichaVigenteEnTx(tx, venueId, normalizedCustomerId)).id
        await assertCustomerAttributionUnderLock(tx, { venueId, orderId, customerId: clienteId, ...opciones })
        // hz:1b1ff063:D1 (Codex r2 #2, r3 #2 y #3): mientras la venta no está cobrada, la guarda de arriba deja reemplazar a la titular
        // (recibo de un abono, sello tardío del MCP por folio). Aquí pasa lo mismo que en «Cambiar cliente»: se va lo que sólo era de
        // la que sale, o con un pago recibido se rechaza. La misma titular no cambia nada.
        const titularAnterior = (await tx.order.findFirst({ where: { id: orderId, venueId }, select: { customerId: true } }))?.customerId
        const descuentosQuitados = await quitarDescuentosDeOtraClientaEnTx(tx, venueId, orderId, titularAnterior ?? null, clienteId)
        const existingAssociation = await tx.orderCustomer.findUnique({
          where: {
            orderId_customerId: {
              orderId,
              customerId: clienteId,
            },
          },
        })

        const hasPrimaryCustomer = await tx.orderCustomer.findFirst({
          where: {
            orderId,
            isPrimary: true,
          },
          select: { id: true },
        })

        // BAJO-3: ¿ESTA llamada creó la liga (o la promovió a primario)? Sólo ésa audita.
        let ligaNueva = false
        if (!existingAssociation) {
          await tx.orderCustomer.create({
            data: {
              orderId,
              customerId: clienteId,
              isPrimary: !hasPrimaryCustomer,
            },
          })
          ligaNueva = true
        } else if (!hasPrimaryCustomer && !existingAssociation.isPrimary) {
          // Condicional (`isPrimary: false`): si otra llamada simultánea ya la promovió, ésta espera su candado de fila, relee y
          // no toca nada (count 0) — así sólo UNA cuenta como la que promovió.
          const promovida = await tx.orderCustomer.updateMany({
            where: { id: existingAssociation.id, isPrimary: false },
            data: { isPrimary: true },
          })
          ligaNueva = promovida.count === 1
        }

        const ligada = await tx.order.update({
          where: { id: orderId },
          data: {
            customerId: clienteId,
            customerName: displayName,
            customerPhone: customer.phone || null,
            customerEmail: customer.email || null,
          },
          select: {
            id: true,
            orderNumber: true,
            customerId: true,
            customerName: true,
            customerPhone: true,
            customerEmail: true,
            // R3-1: el hecho «venta cobrada», leído bajo el candado, para la auditoría del sello tardío. No va en la respuesta.
            paymentStatus: true,
          },
        })
        if ((titularAnterior ?? null) !== clienteId)
          await moverLoEnviadoAlClienteEnTx(tx, { venueId, orderId, cliente: clienteId, quien: staffId ?? null })

        // 🔴 Auditoría A #1: en la MISMA transacción que la liga se reabre el trabajo durable de lealtad de la venta
        // (`loyaltyProcessedAt = null`, …) si es elegible y ESTE cliente quedó como primario. Si el intento inmediato de abajo
        // falla, el reconciliador de siempre la termina. Sin esto, la venta —cobrada sin cliente y ya «procesada»— no volvía a la
        // cola nunca y el sello se perdía otra vez, en silencio. Si falla, la liga falla entera y el cajero reintenta: nunca queda
        // una liga sin su trabajo de lealtad reabierto.
        // 🔴 Y es la ÚLTIMA escritura antes del commit (ruling tras la medición de S3b): la reapertura deja una MARCA en la fila
        // (`loyaltyLastError`). La lealtad del cobro que leyó la venta «sin cliente» puede estar esperando el candado de esta fila
        // para cerrarla; al soltarse, Postgres sólo relee las columnas de la fila, y la marca es lo que la detiene.
        // H5: con el actor de la liga, para que el reconciliador selle a nombre de quien agregó al cliente.
        await reabrirLealtadSiAplica(tx, { venueId, orderId, customerId: clienteId, staffId: staffId ?? null })

        const { paymentStatus, ...respuesta } = ligada
        // «Cobrada» por la regla compartida, con el estado leído bajo este candado.
        return { ligada: respuesta, ligaNueva, ventaCobrada: esVentaYaCobrada({ paymentStatus }), descuentosQuitados }
      },
      { etiqueta: 'attachCustomerToOrder', ...ORDER_LOCK_WAIT_BUDGET },
    )

  let liga: Awaited<ReturnType<typeof ligarEnTransaccion>> | undefined
  for (let intento = 1; !liga; intento++) {
    try {
      liga = await ligarEnTransaccion()
    } catch (error) {
      // 🔴 BAJO-3 + M1: otra llamada ligó a ESTE cliente mientras ésta lo intentaba: ya está ligado. Se reintenta (la
      // transacción entera se revirtió) y la relectura ve la liga de la otra; nunca un 500 por un doble toque.
      // R3-2 (ronda 3): un interbloqueo (40P01) se reintenta acotado; desde D1 lo hace `withDeadlockRetry` (no se reintenta dos
      // veces aquí: el tope sería el producto). Lo demás sube como antes.
      const motivo = motivoDeReintentoDeLiga(error)
      const reintenta =
        intento < INTENTOS_DE_LIGA &&
        motivo === 'UNICO' &&
        esChoqueDeUnico(error) &&
        (await clienteYaLigadoALaVenta(orderId, normalizedCustomerId))
      if (reintenta) {
        logger.warn(
          `⚠️ [ORDER.MOBILE] ${etiquetaDeReintento(motivo!)} linking customer ${normalizedCustomerId} to order ${orderId}; retrying`,
        )
        continue
      }
      throw error
    }
  }
  const { ligada: result, ligaNueva, ventaCobrada, descuentosQuitados } = liga
  // hz:95925cb6:D13: la que quedó ligada (si la ficha se juntó, la que quedó), para el aviso y el sello tardío.
  const clienteLigado = result.customerId ?? normalizedCustomerId
  registrarDescuentosQuitadosPorCambioDeClienta(venueId, orderId, descuentosQuitados, staffId ?? undefined)

  logger.info(`✅ [ORDER.MOBILE] Customer attached to payment order | order=${order.orderNumber} | customer=${clienteLigado}`)

  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, {
      orderId,
      orderNumber: order.orderNumber,
      customerId: clienteLigado,
      customerName: displayName,
    })
  }

  // 🎁 Sello TARDÍO (spec 2026-10-14 §3.1): este es el «Agregar cliente» de «Cobro exitoso». La lealtad de la venta ya corrió
  // al cobrar —sin cliente— y nunca volvía. Después del commit de la liga: si algo de aquí falla, la liga ya quedó (y la
  // venta quedó reabierta para el reconciliador) y la respuesta sale igual con `loyalty: null`. El helper nunca lanza; el
  // try/catch es la última red.
  let loyalty: SaleStampOutcome | null = null
  try {
    loyalty = await awardLoyaltyForLateCustomer({
      venueId,
      orderId,
      customerId: clienteLigado,
      staffId: staffId ?? null,
      ligaNueva,
      ventaCobrada,
    })
  } catch (error) {
    logger.error('[ORDER.MOBILE] Sello tardío falló (la liga del cliente ya quedó)', {
      orderId,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  return { ...result, loyalty }
}

/**
 * Cancel an unpaid order
 *
 * @param venueId Venue ID
 * @param orderId Order ID
 * @param reason Cancellation reason
 */
export async function cancelOrderInTransaction(
  tx: TxConReintento,
  venueId: string,
  orderId: string,
  reason?: string,
  performedBy?: string,
  /**
   * Huella del reducer offline: corre DENTRO de la transacción de la cancelación (plan 2026-10-13-sync-retoma-por-llave).
   * Permisos 4e-2 (hz:1c2e2347:D7): `yaEstabaCancelada` = la misma anulación repetida (ahí no se gasta un PIN).
   */
  dentroDeLaTx?: (tx: TxConReintento, cancelada: { orderId: string; yaEstabaCancelada: boolean }) => Promise<void>,
  /** Lo que el panel exige además (`cancelarCuentaSinCobrar`): pagos registrados y «ya cancelada». El POS no lo pasa. */
  opcionesDeGuardia?: OrderCancelGuardOptions & {
    /**
     * hz:e82938e1:D36 (Codex r3 #3): corre con la venta YA tomada y ANTES de cualquier escritura de la anulación (comandas, canjes,
     * estado). Quien anula por una regla (la limpieza de ventas abandonadas) la relee aquí tal como está; si lanza, no se escribe nada.
     */
    comprobarBajoElCandado?: (tx: TxConReintento) => Promise<void>
    /** Ola 4: dónde vio la cuenta quien anula (el POS); ver `exigirLugarEsperado`. */
    esperado?: EsperadoDeAnular
    /** «Cancelar cuenta» de una PERSONA: la que se juntó se rechaza. Lo que cancela el sistema (una cita, la limpieza) no lo pasa. */
    rechazarJuntada?: boolean
  },
) {
  logger.info(`📱 [ORDER.MOBILE] Cancelling order ${orderId} | venue=${venueId} | reason=${reason || 'none'}`)
  let scope: Awaited<ReturnType<typeof lockTableOrderScope>>
  try {
    // Existing kitchen advisory precedes all shared Order locks, including captured siblings. D3 (hz:381780f0): también los de las
    // cuentas ligadas por comandas, que el retiro de comandas pedía a media transacción (ciclo con unir esa cuenta a la vez).
    scope = await lockTableOrderScope(tx, { venueId, orderIds: [orderId], kdsOrderIds: await cuentasDeSusComandas(tx, venueId, orderId) })
  } catch (error) {
    // Ola 5: con `esperado`, la cuenta que desapareció o cambió de mesa mientras se tomaban los candados ⇒ ORDER_MOVED definitivo.
    if (opcionesDeGuardia?.esperado)
      await juzgarFalloDelCandado(tx, venueId, [{ orderId, tableId: opcionesDeGuardia.esperado.tableId }], error)
    if (error instanceof NotFoundError && error.message === 'Venue not found') throw new NotFoundError('Order not found')
    throw error
  }
  await opcionesDeGuardia?.comprobarBajoElCandado?.(tx)
  // hz:95925cb6:D1: la misma anulación otra vez (respuesta perdida; la app, la TPV o la cola la repiten). Corre todo lo que REPARA y es
  // idempotente (comandas que volvieron a cocina, la mesa que aún la señala, vales, canjes, sobres, Rappi y el cobro vivo siguen con
  // su guarda), pero no reescribe la cuenta (ni pisa su motivo) y `publishCancelledOrder` no repite su bitácora, sus referidos ni su
  // ORDER_UPDATED. Quien quiere el 409 lo pide con `rechazarYaCancelada` (el panel, la limpieza).
  const anterior = scope.orders.find(o => o.id === orderId)
  const yaEstabaCancelada = anterior?.status === 'CANCELLED' || anterior?.status === 'DELETED'
  // Ola 4: bajo el candado de la anulación y antes de escribir, la cuenta sigue viva donde el POS la vio (409 ORDER_MOVED).
  // hz:95925cb6:D16: la que ya está anulada no «cambió de lugar»: es la misma anulación repetida (D1), no una franja por revisar.
  // La que se UNIÓ a otra también queda CANCELLED, pero nadie anuló sus productos: sigue siendo ORDER_MOVED (Codex r1 #2).
  const seJunto =
    yaEstabaCancelada &&
    (opcionesDeGuardia?.esperado || opcionesDeGuardia?.rechazarJuntada) &&
    (await tx.order.count({ where: { id: orderId, venueId, mergedIntoOrderId: { not: null } } })) > 0
  if (opcionesDeGuardia?.esperado && (!yaEstabaCancelada || seJunto))
    await exigirLugarEsperado(tx, venueId, [{ orderId, tableId: opcionesDeGuardia.esperado.tableId }])
  // hz:14c40593:D4: contestar «cancelada» era falso: sus productos se siguen cobrando en la otra.
  if (seJunto) throw new BadRequestError(MENSAJE_CUENTA_JUNTADA, 'ORDER_CANCELLED_NO_EDIT')
  const kds = await retirarComandasDeVentaAnulada(tx, venueId, orderId, { staffId: performedBy, reason })
  await assertOrderCancellableUnderLock(tx, { venueId, orderId }, opcionesDeGuardia)
  // 🔴 D2: una venta de vales queda como por la ruta de vales: sus vales vuelven a poder cobrarse (sin esperar por ellos).
  const { soltarValesAlCancelarLaVenta } = await import('./areaTicketV7.mobile.service')
  const valesSoltados = await soltarValesAlCancelarLaVenta(tx, { venueId, orderId })
  // 🔴 LEALTAD (hz:a8104ac8:D1): el premio de sellos y los puntos canjeados vuelven al cliente, como al quitar el descuento.
  // S9: en una cuenta de folio, sus beneficios regresan y su fila queda como cortesía (`publishCancelledOrder` despierta el pase).
  const canjes = await devolverCanjesDeVentaAnuladaEnTx(tx, { venueId, orderId, staffId: performedBy, camino: 'cancelOrder' })
  // La marca de «por mandar a cocina» sí se limpia si quedó puesta (p. ej. una cuenta unida a otra con su ronda pendiente, D38).
  if (yaEstabaCancelada)
    await tx.order.updateMany({ where: { id: orderId, venueId, kitchenPendingAt: { not: null } }, data: { kitchenPendingAt: null } })
  const removed = yaEstabaCancelada
    ? { tableId: anterior?.tableId ?? null }
    : await tx.order.update({
        where: { id: orderId },
        // hz:e82938e1:D38: la anulación ya retiró las comandas (arriba); la marca de «por mandar a cocina» se va con ella. Si se quedaba y el
        // dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el barrido armaba la comanda de una cancelada reabierta, y
        // la regla S1 dice que no vuelve a la cocina. Un folio de la tienda que revive la vuelve a poner él (`revivirFolioSaldadoEnTx`).
        data: { status: 'CANCELLED', kitchenPendingAt: null, ...(reason ? { specialRequests: `Cancelada: ${reason}` } : {}) },
        select: { tableId: true },
      })
  // Spec § 5.1.8: una cuenta de tarjetas cancelada ANTES de cobrarse deja sus sobres DEACTIVATED sin activarse.
  // Para cualquier otra cuenta es una consulta que no encuentra sobres.
  await desactivarSobresPendientesDeCuentaEnTx(tx, { venueId, orderId, staffId: performedBy ?? null })
  // 🔴 D6 · B v2 (Codex B r2 #4, founder 5-dic «a»): anular NUNCA devuelve el PIN del descuento de cuenta. Si la anulada revive al
  // sincronizar, ya trae su PIN; la venta que se rehace lo pide otra vez (como Square).
  await dentroDeLaTx?.(tx, { orderId, yaEstabaCancelada })
  const boundTable = scope.tables.find(table => table.currentOrderId === orderId)
  const { reconcileTableAfterOrderRemovedInTransaction } = await import('../tpv/table.tpv.service')
  const reconciled = await reconcileTableAfterOrderRemovedInTransaction(tx, scope, orderId)
  const ownTable = reconciled.tables.find(table => table.id === removed.tableId)
  const table = reconciled.tables.find(row => row.id === boundTable?.id) ?? ownTable ?? null
  const tpvTableFreed = Boolean(ownTable?.status === 'AVAILABLE' && ownTable.currentOrderId === null)
  const affectedRefs: HttpEnvelope['affectedRefs'] = [
    { kind: 'Order', id: orderId },
    ...reconciled.tables.map(row => ({ kind: 'Table' as const, id: row.id })),
    ...kds.kdsOrderIds.map(id => ({ kind: 'KdsOrder' as const, id })),
    ...kds.kdsOrderItemIds.map(id => ({ kind: 'KdsOrderItem' as const, id })),
  ]
  return {
    orderId,
    table,
    tables: reconciled.tables,
    hadBoundTable: Boolean(boundTable),
    tpvTableFreed,
    affectedRefs,
    valesSoltados,
    clientasConPremio: canjes?.clientasConPremio,
    yaEstabaCancelada,
  }
}

export async function publishCancelledOrder(
  venueId: string,
  // `valesSoltados` es opcional: «Regresar saldo y cancelar» publica una cuenta de tarjetas, que nunca trae vales (Codex r4 #1).
  // `clientasConPremio` (S9) también: quien no anula un folio no lo trae.
  result: Omit<Awaited<ReturnType<typeof cancelOrderInTransaction>>, 'valesSoltados' | 'clientasConPremio' | 'yaEstabaCancelada'> & {
    valesSoltados?: ValesSoltados | null
    clientasConPremio?: string[]
    /** hz:95925cb6:D1: opcional, como los dos de arriba («Regresar saldo y cancelar» publica su propia anulación). */
    yaEstabaCancelada?: boolean
  },
  staffId?: string,
  reason?: string,
  /** Datos extra de la entrada de bitácora (la procedencia MCP de «Cancelar orden»); nunca pisan el motivo. */
  datosDeBitacora?: Record<string, unknown>,
  /**
   * hz:e82938e1:D36: quien ya escribió su `ORDER_CANCELLED` DENTRO de la transacción de la anulación (para que una caída entre el
   * commit y esta publicación no deje una anulación sin bitácora) lo dice aquí y no se escribe otra entrada.
   */
  opciones: {
    bitacoraEnLaTx?: boolean
    /**
     * hz:e82938e1:D36 (Codex r2 #2): la limpieza de ventas de Cobrar ya comprobó BAJO EL CANDADO que la venta no tenía referidos ni
     * cobros. Un referido capturado en el instante después de anularla (la captura no se frena con una venta anulada) se queda PENDING,
     * para que un cobro tardío lo califique; mandarlo a VOID aquí lo perdía.
     */
    sinReferidos?: boolean
  } = {},
): Promise<void> {
  const { orderId, table } = result
  const broadcastingService = socketManager.getBroadcastingService()
  const avisarMesasReconciliadas = () => {
    for (const row of result.tables) {
      logger.info(`✅ [TABLE SERVICE] Table ${row.number} reconciled after order removal`)
      if (broadcastingService)
        broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
          tableId: row.id,
          tableNumber: row.number,
          status: row.status,
          orderId: row.currentOrderId,
          orderNumber: null,
          covers: null,
          waiter: null,
        })
    }
  }
  // hz:95925cb6:D1: ya estaba anulada; su bitácora, sus referidos y su ORDER_UPDATED salieron con la primera anulación. Sólo se avisa
  // el estado de la mesa que la transacción acaba de reconciliar (la que todavía la señalaba, p. ej. tras «Cancelada» en el panel).
  // Lo que la repetición sí hizo de nuevo (vales que seguían retenidos, premios que regresaron) deja su constancia, como la primera.
  if (result.yaEstabaCancelada) {
    avisarMesasReconciliadas()
    const { auditarValesSoltados } = await import('./areaTicketV7.mobile.service')
    auditarValesSoltados({ venueId, orderId, staffId, soltados: result.valesSoltados })
    despertarPasesTrasCommit(venueId, result.clientasConPremio)
    return
  }
  logger.info(`✅ [ORDER.MOBILE] Order ${orderId} cancelled`)
  if (!opciones.sinReferidos) {
    const { onOrderCancelled } = await import('@/services/referrals/referralRefund.service')
    await onOrderCancelled({ orderId, venueId })
  }
  if (result.hadBoundTable && table) {
    logger.info(
      table.currentOrderId
        ? `✅ [ORDER.MOBILE] Table ${table.number} repointed to sibling check after cancellation`
        : `✅ [ORDER.MOBILE] Table ${table.number} released after order cancellation`,
    )
  } else {
    avisarMesasReconciliadas()
  }
  if (!opciones.bitacoraEnLaTx) {
    const { logAction } = await import('../dashboard/activity-log.service')
    void logAction({
      action: 'ORDER_CANCELLED',
      entity: 'Order',
      entityId: orderId,
      staffId,
      venueId,
      data: { ...datosDeBitacora, reason: reason ?? null },
    })
  }
  // D2: los vales que la cancelación dejó libres, con su autor (después del commit, Codex r3 #1).
  const { auditarValesSoltados } = await import('./areaTicketV7.mobile.service')
  auditarValesSoltados({ venueId, orderId, staffId, soltados: result.valesSoltados })
  // S9: el pase de Wallet de cada clienta con premio regresado (si no, lo manda el barrido con la fila de la bandeja).
  despertarPasesTrasCommit(venueId, result.clientasConPremio)
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, { orderId, status: 'CANCELLED' })
    // Preserve the original bound-pointer notification DTO; no fresh DB reconstruction.
    if (result.hadBoundTable && table)
      broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
        tableId: table.id,
        tableNumber: table.number,
        status: 'AVAILABLE',
        orderId: null,
        orderNumber: null,
      })
  }
}

export async function cancelOrder(
  venueId: string,
  orderId: string,
  reason?: string,
  performedBy?: string,
  dentroDeLaTx?: (tx: TxConReintento, cancelada: { orderId: string; yaEstabaCancelada: boolean }) => Promise<void>,
  /** Ola 4: dónde vio la cuenta el POS. Sin él, la llamada de hoy. */
  esperado?: EsperadoDeAnular,
  /**
   * Permisos 4e-2 (hz:1c2e2347:D7): el PIN del gerente atado a ESTA cuenta (`requerido`). Se gasta en la MISMA transacción que la
   * cancela, después de la cuenta y la mesa (como en 4e-1), y ahí mismo se escribe `ORDER_CANCELLED` con quién autorizó. Una cuenta
   * que ya estaba cancelada no lo gasta (la respuesta perdida o la otra caja).
   */
  autorizacion?: AutorizacionAtada,
): Promise<void> {
  const conPin = autorizacion?.requerido ? autorizacion : undefined
  const hook: typeof dentroDeLaTx = conPin
    ? async (tx, cancelada) => {
        await dentroDeLaTx?.(tx, cancelada)
        if (cancelada.yaEstabaCancelada) return
        const autorizadoPor = await exigirPinDeOperacionEnTx(tx, venueId, conPin)
        await tx.activityLog.create({
          data: {
            action: 'ORDER_CANCELLED',
            entity: 'Order',
            entityId: orderId,
            staffId: performedBy ?? null,
            venueId,
            data: { reason: reason ?? null, autorizadoPor },
          },
        })
      }
    : dentroDeLaTx
  const result = await withDeadlockRetry(
    // «Pedidos en línea» también entra por aquí, y un folio nunca se junta (`assertNotFolioInTx`).
    tx => cancelOrderInTransaction(tx, venueId, orderId, reason, performedBy, hook, { esperado, rechazarJuntada: true }),
    { etiqueta: 'cancelOrder', ...ORDER_LOCK_WAIT_BUDGET },
  )
  await publishCancelledOrder(venueId, result, performedBy, reason, undefined, {
    bitacoraEnLaTx: Boolean(conPin && !result.yaEstabaCancelada),
  })
}

export interface StampRewardOnOrderResult {
  applied: boolean
  discountAmount?: number
  rewardLabel?: string
  /** Por qué no se aplicó. El cajero tiene que poder verlo. */
  reason?: string
  /**
   * Codex código r1 · H2 (aditivo; sólo con la marca `stampRewardPartsAware`): el canje dio otro monto que el que la caja cobró
   * (`discount`, pesos). El premio NO se aplicó; la caja vuelve a pedir el cobro con el monto nuevo.
   */
  code?: CodigoDelPremioNoAplicado
  discount?: number
  /**
   * D7 (aditivo; hz:ca384958:D7): sólo en el 201 de un alta cuyo total que vio el cliente (`stampRewardExpectedTotal`) se revisó y se
   * registró tal cual, y en su reintento con la misma llave si la venta sigue valiendo eso (v30). La caja de D7 cobra ese total sólo con
   * esta marca; un SERVIDOR anterior no la manda y la caja sale como hoy.
   */
  totalRevisado?: true
  /**
   * S5 (aditivos; sólo de una venta que guardó la petición de su combo, `Order.stampRewardRequest`). `combo`: la venta tiene el combo
   * canjeado (la caja prende «venta con combo» sólo con esto). `cobrable`: sin pagar, no cancelada y el reintento pidió lo mismo.
   * `amountDueCents`: lo que falta cobrar (centavos enteros, sin propina), leído en la transacción o bajo el candado; `null` con la venta
   * cancelada o el combo ya fuera. Con el combo rechazado: el saldo definitivo SIN el premio, sin `combo` ni `cobrable`.
   */
  combo?: true
  cobrable?: boolean
  amountDueCents?: number | null
}

/** Los rechazos del premio que la caja recibe con su código (aditivo; los demás, sólo con `reason`). */
export type CodigoDelPremioNoAplicado =
  | 'STAMP_REWARD_AMOUNT_CHANGED'
  | 'STAMP_REWARD_UPDATE_APP'
  | 'STAMP_REWARD_CHANGED'
  | 'STAMP_REWARD_SKIP_INVALID'
  | 'STAMP_REWARD_ONLY_AT_CHECKOUT'
  | 'STAMP_REWARD_NEEDS_NETWORK'

const CODIGOS_DEL_PREMIO_NO_APLICADO = new Set<string>([
  'STAMP_REWARD_AMOUNT_CHANGED',
  'STAMP_REWARD_UPDATE_APP',
  'STAMP_REWARD_CHANGED',
  'STAMP_REWARD_SKIP_INVALID',
  'STAMP_REWARD_ONLY_AT_CHECKOUT',
  'STAMP_REWARD_NEEDS_NETWORK',
])

/** Un «no» del canje como lo recibe la caja: el texto, y el código si es uno de los suyos (con el monto nuevo si cambió). */
function resultadoDelRechazo(error: unknown): StampRewardOnOrderResult {
  const reason = error instanceof Error ? error.message : String(error)
  if (!(error instanceof AppError) || !error.code || !CODIGOS_DEL_PREMIO_NO_APLICADO.has(error.code)) return { applied: false, reason }
  const discount = error.code === 'STAMP_REWARD_AMOUNT_CHANGED' ? (error.details as { discount?: number } | undefined)?.discount : undefined
  return { applied: false, reason, code: error.code as CodigoDelPremioNoAplicado, ...(discount !== undefined ? { discount } : {}) }
}

/**
 * S4 (hz:ca384958:D3): la caja como origen del canje. `cobroDelMomento`: se crea la venta con CASH/CARD o por `pay-new-order`; después
 * del commit y en el reintento, `false` (un combo nunca se canjea ahí). Con efectivo y sin `stampRewardCash`, la caja no sabe cobrar el
 * combo en efectivo: cuenta como una caja que no lo declara (`STAMP_REWARD_UPDATE_APP`).
 */
export function origenDeLaCaja(
  venta: Pick<
    CreateOrderInput,
    'stampRewardPartsAware' | 'stampRewardComboAware' | 'isOfflineReplay' | 'metodoDePago' | 'stampRewardCash' | 'stampRewardSkipParts'
  >,
  cobroDelMomento: boolean,
): Extract<OrigenDelCanje, { tipo: 'CAJA' }> {
  const efectivoSinDeclarar = cobroDelMomento && venta.metodoDePago === 'CASH' && !venta.stampRewardCash
  return {
    tipo: 'CAJA',
    partesAware: venta.stampRewardPartsAware === true,
    comboAware: venta.stampRewardComboAware === true && !efectivoSinDeclarar,
    replica: venta.isOfflineReplay === true,
    cobroDelMomento,
    // S5: «Usar sin …»; el canje decide si vale (sólo combo, caja que lo entiende e importe confirmado).
    ...(venta.stampRewardSkipParts !== undefined ? { sinPartes: venta.stampRewardSkipParts } : {}),
  }
}

/**
 * S4: la caja del reintento, con el método de cobro que guardó la venta en su primer intento (no el del cuerpo de ahora). S5: nunca es
 * cobro del momento: el combo de una venta ya creada sólo lo contesta su petición guardada (`respuestaGuardadaDelCombo`), así que ninguna
 * forma de petición (p. ej. `metodo` sin `resultado`) puede canjear un combo después del commit. Un premio de una parte, como hoy.
 */
export function origenDelReintento(
  venta: Parameters<typeof origenDeLaCaja>[0],
  peticionGuardada: Prisma.JsonValue | null | undefined,
): Extract<OrigenDelCanje, { tipo: 'CAJA' }> {
  const guardado =
    peticionGuardada && typeof peticionGuardada === 'object' && !Array.isArray(peticionGuardada)
      ? metodoNormalizado((peticionGuardada as Record<string, unknown>).metodo)
      : null
  return origenDeLaCaja({ ...venta, metodoDePago: guardado }, false)
}

/** S4: la generación que escaneó la caja (`stampRewardVersion`); una ilegible da una fecha inválida, que nunca coincide. */
export function generacionDelPremio(venta: Pick<CreateOrderInput, 'stampRewardVersion'>): Date | undefined {
  return typeof venta.stampRewardVersion === 'string' && venta.stampRewardVersion !== '' ? new Date(venta.stampRewardVersion) : undefined
}

/** Tarjeta de sellos fase 1: la caja que declara `stampRewardPartsAware` estima con la parte; la vieja, «lo más caro» (spec §5.4). */
export function calculoDelPremio(venta: Pick<CreateOrderInput, 'stampRewardPartsAware'>): CalculoDelPremio {
  return venta.stampRewardPartsAware === true ? 'PARTES' : 'COMO_HOY'
}

/**
 * Codex código r1 · H2: lo que la caja NUEVA (`PARTES` = mandó `stampRewardPartsAware: true`) cobró por el premio, en pesos, para que el
 * canje lo exija. `stampRewardExpectedDiscount` viaja en CENTAVOS desde siempre (la caja de hoy ya lo manda): su unidad no cambia, se
 * convierte aquí. Sin la marca, o sin número (`null`/omitido), `undefined`: el canje calcula como hoy. Un `0` explícito es un valor (la caja
 * no descontó nada por el premio) y se exige como cualquier otro (Codex código r2 · R3).
 */
function descuentoEsperadoDelPremio(
  expectedDiscountCents: number | null | undefined,
  calculo: CalculoDelPremio,
  /** `capturadaAntesDeLlegar(...)`: la marca de la cola Y su hora de captura legible anterior a la llegada. */
  esReplaySinRed: boolean,
): number | undefined {
  // Ronda 2 de Codex r1: una venta sin red que se reproduce YA OCURRIÓ (la cajera cobró con el premio descontado): como el 409 de precio
  // cambiado, nunca recibe este rechazo. Se canjea por el monto del SERVIDOR y la diferencia queda en `STAMP_REWARD_NOT_AS_CHARGED`.
  // ponytail: «réplica» = `isOfflineReplay` + `createdAtLocal` anterior a la llegada, con 5 min de tolerancia para un reloj adelantado
  // (Codex r2 · R3 y r3 · R3b), lo que mandan todas las colas que crean venta (ANDROID desde la reserva del efectivo, TPV
  // `PedidoParaMobile`, iOS «Pagar después»). No prueba la procedencia: no hay firma del aparato. Una caja AUTENTICADA del mismo negocio
  // que finge la cola con una hora pasada sigue saltándose esta guarda (el servidor canjea SU monto y deja el rastro). Un reloj adelantado
  // más de 5 min respecto a su demora la pierde (el premio no se aplica si su esperado difiere). Cerrarlo pide que la cola firme lo capturado.
  if (esReplaySinRed) return undefined
  return calculo === 'PARTES' && typeof expectedDiscountCents === 'number' && expectedDiscountCents >= 0
    ? expectedDiscountCents / 100
    : undefined
}

/** El canje de la venta nueva: aplicado, o por qué no (sin tumbar la venta). Sin bitácora: la deja quien llama, con el resultado final. */
async function canjearEnVentaNueva(
  venueId: string,
  orderId: string,
  stampRewardId: string,
  staffId: string | undefined,
  origen: OrigenDelCanje,
  descuentoEsperado: number | undefined,
  /** S4: la generación que escaneó la caja (`stampRewardVersion`); también en el reintento, así un premio que cambió nunca se canjea. */
  generacionEsperada: Date | undefined,
): Promise<StampRewardOnOrderResult> {
  try {
    const { redeemStampReward } = await import('../wallet/redeemStampReward.service')
    const opciones = {
      staffId,
      origen,
      ...(descuentoEsperado !== undefined ? { descuentoEsperado } : {}),
      ...(generacionEsperada !== undefined ? { generacionEsperada } : {}),
    }
    const r = await redeemStampReward(venueId, orderId, stampRewardId, opciones)
    return { applied: true, discountAmount: r.discountAmount, rewardLabel: r.rewardLabel }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger.warn('No se pudo aplicar el premio a una venta nueva', { venueId, orderId, stampRewardId, reason })
    return resultadoDelRechazo(error)
  }
}

/** El cálculo que estimó la caja (`PARTES` si declara partes), para lo que exige su descuento esperado. */
function calculoDelOrigen(origen: OrigenDelCanje): CalculoDelPremio {
  return origen.tipo === 'CAJA' && !origen.partesAware ? 'COMO_HOY' : 'PARTES'
}

/**
 * Aplica el premio de una cartilla a una orden RECIÉN creada.
 *
 * 🔴 DINERO, y el MOMENTO es lo que importa. El punto de venta cobra el total que le
 * devuelve el servidor, no el que calculó el carrito (`adoptarTotalDelServer`), así que
 * el descuento tiene que existir antes de que ese total viaje al aparato. Con dos
 * llamadas separadas —crear la orden y luego canjear— queda una ventana en la que la
 * cuenta existe con el total completo, y si el cobro entra ahí el cliente paga de más.
 *
 * 🔴 Un premio que no se puede aplicar NO tumba la venta, pero TAMPOCO se ignora en
 * silencio. Tumbarla dejaría al cajero sin poder cobrar por culpa de un premio;
 * ignorarla dejaría al cliente pagando completo sin que nadie se entere. La única
 * salida honesta es cobrar el total real y decir por qué no se aplicó.
 */
export async function applyStampRewardToNewOrder(
  venueId: string,
  orderId: string,
  stampRewardId: string | null | undefined,
  staffId: string | undefined,
  expectedDiscountCents: number | null | undefined,
  /** S4: la caja que vende (`origenDeLaCaja`). Después del commit, `cobroDelMomento: false`: un combo no se canjea aquí. */
  origen: OrigenDelCanje,
  /** Réplica de la cola sin red (`capturadaAntesDeLlegar`): ya ocurrió, no se le exige lo que cobró la caja. */
  esReplaySinRed = false,
  /** S4: `generacionDelPremio(input)`. */
  generacionEsperada?: Date,
): Promise<StampRewardOnOrderResult> {
  // El caso normal: la inmensa mayoría de las ventas no trae premio, y no puede costar
  // ni una consulta de más.
  if (!stampRewardId) return { applied: false }

  const esperado = descuentoEsperadoDelPremio(expectedDiscountCents, calculoDelOrigen(origen), esReplaySinRed)
  const result = await canjearEnVentaNueva(venueId, orderId, stampRewardId, staffId, origen, esperado, generacionEsperada)

  await traceStampRewardMismatch(venueId, orderId, stampRewardId, staffId, expectedDiscountCents, result)
  return result
}

/**
 * 🔴 La caja descontó el premio al calcular lo que cobra y el servidor no lo confirmó igual: la
 * cuenta queda con una diferencia. Nada se descarta en silencio: queda en la bitácora.
 */
async function traceStampRewardMismatch(
  venueId: string,
  orderId: string,
  stampRewardId: string,
  staffId: string | undefined,
  expectedDiscountCents: number | null | undefined,
  result: StampRewardOnOrderResult,
): Promise<void> {
  const confirmedCents = result.applied ? Math.round((result.discountAmount ?? 0) * 100) : 0
  // Codex r2 · R3: un `0` explícito también es lo que la caja cobró; sólo `null`/omitido (o un negativo) no dice nada.
  if (typeof expectedDiscountCents !== 'number' || expectedDiscountCents < 0 || confirmedCents === expectedDiscountCents) return
  void (await import('../dashboard/activity-log.service')).logAction({
    action: 'STAMP_REWARD_NOT_AS_CHARGED',
    entity: 'Order',
    entityId: orderId,
    staffId,
    venueId,
    data: { stampRewardId, expectedCents: expectedDiscountCents, confirmedCents, reason: result.reason ?? null },
  })
}

/**
 * La caja reintentó la creación (perdió la respuesta, o dos intentos se cruzaron) y la orden ya
 * existe. Si el premio todavía no quedó en ella —el primer intento se cayó antes de canjearlo— se
 * canjea AHORA; el canje es condicional, así que sólo un intento lo quema. Se responde lo que de
 * verdad quedó en la orden, nunca un «no aplicado» por haber llegado segundo.
 */
export async function ensureStampRewardOnExistingOrder(
  venueId: string,
  orderId: string,
  stampRewardId: string,
  staffId: string | undefined,
  expectedDiscountCents: number | null | undefined,
  /** S4: la caja que vende, con `cobroDelMomento: false`: el reintento nunca canjea un combo. */
  origen: OrigenDelCanje,
  /** El reintento de una réplica de la cola sin red (`capturadaAntesDeLlegar`): no se le exige lo que cobró la caja. */
  esReplaySinRed = false,
  /** S4: `generacionDelPremio(input)`: el primer intento la exigió; el reintento también (si no, un premio que cambió se canjearía aquí). */
  generacionEsperada?: Date,
): Promise<StampRewardOnOrderResult> {
  const yaAplicado = await stampRewardOutcomeForExistingOrder(venueId, orderId)
  let result = yaAplicado
  if (!yaAplicado.applied) {
    // Sin rastro aquí: se decide con el resultado FINAL, abajo.
    const esperado = descuentoEsperadoDelPremio(expectedDiscountCents, calculoDelOrigen(origen), esReplaySinRed)
    const intento = await canjearEnVentaNueva(venueId, orderId, stampRewardId, staffId, origen, esperado, generacionEsperada)
    if (intento.applied) {
      result = intento
    } else {
      // Perdió la carrera: el otro intento lo canjeó en ESTA orden mientras tanto.
      const despues = await stampRewardOutcomeForExistingOrder(venueId, orderId)
      result = despues.applied ? despues : intento
    }
  }
  await traceStampRewardMismatch(venueId, orderId, stampRewardId, staffId, expectedDiscountCents, result)
  return result
}

/**
 * Qué pasó con el premio de una orden que YA existía (la caja reintentó la creación con la
 * misma `externalId`). Se lee de la base, no se vuelve a canjear.
 */
export async function stampRewardOutcomeForExistingOrder(
  venueId: string,
  orderId: string,
  /** S5: el premio de la petición guardada; sin él, el primero de la orden (como hoy). */
  rewardId?: string,
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<StampRewardOnOrderResult> {
  // JOIN directo por la orden: listar sus descuentos con tope podía dejar el premio fuera.
  const filas = await db.$queryRaw<{ rewardLabel: string; amount: Prisma.Decimal | number }[]>`
    SELECT sr."rewardLabel", od."amount"
    FROM "StampReward" sr
    JOIN "OrderDiscount" od ON od."id" = sr."orderDiscountId"
    WHERE od."orderId" = ${orderId} AND sr."venueId" = ${venueId} ${rewardId ? Prisma.sql`AND sr."id" = ${rewardId}` : Prisma.empty}
    LIMIT 1`
  const premio = filas[0]
  if (!premio) {
    return { applied: false, reason: 'El premio no quedó aplicado a esta venta.' }
  }
  return { applied: true, discountAmount: Number(premio.amount), rewardLabel: premio.rewardLabel }
}

/** Único abridor de la transacción del cambio; conserva el núcleo de cobro en su carril certificado. */
export async function executeExchangeInTransaction(
  input: ExchangeTxInput | ExchangeSettleTxInput,
): Promise<ExchangeTxOutcome | ExchangeTxEarly> {
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, input.venueId)
  for (let attempt = 0; ; attempt++) {
    try {
      return await withDeadlockRetry(
        async tx => {
          const prepared = await prepareExchangeInTx(tx, input)
          if (!('newSalePayments' in prepared)) return prepared
          const settled: AbonoEnTx[] = []
          for (const p of prepared.newSalePayments) settled.push(await registrarAbonoEnTx(tx, p.ctx, p.entrada, reconciliationEnabled))
          return finishExchangeInTx(tx, prepared, settled)
        },
        { etiqueta: 'executeExchangeInTransaction', ...ORDER_LOCK_WAIT_BUDGET },
      )
    } catch (error) {
      if (!(error instanceof ExchangeGenerationChanged || (error as { code?: string }).code === 'ORDER_LOCK_SCOPE_CHANGED')) throw error
      if (attempt >= 2)
        throw new ExchangeError('EXCHANGE_RETRY_CONFLICT', 'El cambio se movió mientras lo cerrábamos. Intenta de nuevo.', 409)
    }
  }
}
