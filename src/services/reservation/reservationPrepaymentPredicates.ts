// src/services/reservation/reservationPrepaymentPredicates.ts
/**
 * Predicados PUROS del medio de sistema «Pagado en línea» (hz:fa9494ad:D14), sin un solo import: los usan módulos que no pueden
 * cargar Prisma al cargarse (misma razón que `giftCardPredicados`).
 */

/** ¿El medio es el de sistema «Pagado en línea» (`systemKind = RESERVATION_PREPAYMENT`)? */
export function isReservationPrepaymentTenderKind(systemKind: string | null | undefined): boolean {
  return systemKind === 'RESERVATION_PREPAYMENT'
}

/**
 * Los pagos sin el reverso de «Deshacer llegada» (un REFUND con el medio «Pagado en línea»): no le regresó dinero a nadie (el anticipo
 * vuelve a la reserva), así que no cuenta como devolución en `refundState`/`refundedAmount`. Una devolución real sigue. Una sola regla
 * para el MCP (`find_order`, órdenes recientes) y el panel (detalle y lista de cuentas); quien la use debe leer `tenderType.systemKind`.
 */
export const sinReversoDelAnticipo = <P extends { type: string | null; tenderType?: { systemKind: string | null } | null }>(
  pagos: readonly P[],
): P[] => pagos.filter(p => !(p.type === 'REFUND' && isReservationPrepaymentTenderKind(p.tenderType?.systemKind)))

/** Lo que ve quien intenta devolver, mover o cobrar con ese pago desde la caja, la terminal, el panel o el MCP. */
export const MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA =
  'Este depósito se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver depósito». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.'

/** Con qué dejó el CLIENTE su anticipo en la caja (hz:0e9fdf20:D24), como lo dice cada pantalla, el ticket y los avisos. */
export const COMO_LO_DEJO = { CASH: 'en efectivo', TRANSFER: 'por transferencia' } as const
export type DejadoEnLaCaja = keyof typeof COMO_LO_DEJO

/** El nombre de ese pago en la cuenta, el ticket y el historial. */
export const rotuloDelAnticipo = (con: DejadoEnLaCaja) => `Anticipo ${COMO_LO_DEJO[con]}`

/** El mensaje de ESE cobro, con la palabra de quien lo pidió: si fue el personal, su pago lo dice en `processorData` (hz:0e9fdf20:D1 y D4). */
export const mensajeDelPagoEnLinea = (processorData: unknown): string => {
  // `depositPaidWith`: se dejó en la caja (hz:0e9fdf20:D24).
  const { depositRequestedAt, depositPaidWith: con } = (processorData ?? {}) as { depositRequestedAt?: unknown; depositPaidWith?: unknown }
  if (con === 'CASH' || con === 'TRANSFER')
    return `Este anticipo se dejó ${COMO_LO_DEJO[con]}. Devuélvelo en el punto de venta, desde su cita, con «Devolver». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.`
  return depositRequestedAt
    ? 'Este anticipo se pagó en línea. Devuélvelo en el panel, desde su cita, con «Devolver anticipo». Si su cuenta ya tiene otro cobro, primero reembolsa ese cobro.'
    : MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA
}

/**
 * ¿La reserva trae un anticipo en línea que su cuenta debe traer aplicado? PAGADO, con importe, sin devolución pedida, hecha o
 * fallida, y nadie contestó que en la caja ya se lo descontaron (hz:0e9fdf20:D1). Una sola regla para quien abre la cuenta (la llegada)
 * y para quien no debe abrirla por otro lado (la venta del POS).
 */
export function reservaTraeAnticipoPorAplicar(reserva: {
  depositStatus: string | null
  depositAmount: { toString(): string } | number | null
  refundStatus: string | null
  depositSettledAt: Date | null
}): boolean {
  return (
    reserva.depositStatus === 'PAID' && reserva.refundStatus === null && !reserva.depositSettledAt && Number(reserva.depositAmount ?? 0) > 0
  )
}

/** Prefijo de la llave del reverso que «Deshacer llegada» escribe sobre el anticipo de la cuenta (+ id de la cuenta). La lee el
 *  detector de anticipos sin aplicar de la bandeja de casos: si cambia aquí, cambia en los dos. */
export const PREFIJO_DEL_DESHACER_DEL_ANTICIPO = 'resdep-undo:'

/** hz:nube0000:na59c6c6: la que «Deshacer llegada» le pone (en `Order.tags`) a las cuentas de esa llegada: la que cancela o suelta y las ya canceladas. */
export const ETIQUETA_LLEGADA_DESHECHA = 'llegada-deshecha'
/** La que además dice de quién: a una cuenta juntada con lo de otra reserva la deshace una, y a la otra le sigue contando (Codex código r8 #2). */
export const etiquetaDeSuLlegadaDeshecha = (reservationId: string) => `${ETIQUETA_LLEGADA_DESHECHA}:${reservationId}`

/**
 * hz:fa9494ad:D14 (Codex c4 #2): filtro de `Order` para «¿ya hubo cuenta en ESTA llegada?». La cuenta que «Deshacer llegada» canceló
 * es de una llegada anterior: no cuenta, y el reintento de la llegada vigente sí abre la suya. Una cuenta que el negocio canceló
 * después sigue contando (no se reabre).
 */
export const whereCuentaNoAnuladaPorElDeshacer = { NOT: { tags: { has: ETIQUETA_LLEGADA_DESHECHA } } }

/** Con lo que empieza la marca de todo renglón que nació con una llegada. */
export const MARCA_DE_RESERVA = 'reserva:'

/**
 * hz:nube0000:na59c6c6 · Cada renglón con que nace esa cuenta lleva escrito (en `externalId`) de qué reserva es: la suya. Se va con él al
 * separar, juntar o cambiar de clase, y no se edita. Lo agregado después no la trae.
 */
export const marcaDeLoReservado = (reservationId: string, renglon: number) => `${MARCA_DE_RESERVA}${reservationId}:${renglon}`
/** De qué reserva nació un renglón (`null` = no nació con una llegada). */
export const reservaDeSuMarca = (externalId: string | null) => /^reserva:([^:]+):\d+$/.exec(externalId ?? '')?.[1] ?? null

/** Hasta 20 servicios por reserva (`resolveAppointmentWindow`) y dos renglones por servicio: lo pagado con paquete y lo demás. */
const RENGLONES_DE_UNA_LLEGADA = 40
/** Las que puede traer lo que nació con la llegada de esa reserva, esté en la cuenta que esté. */
export const marcasDeLaLlegada = (reservationId: string) =>
  Array.from({ length: RENGLONES_DE_UNA_LLEGADA }, (_, i) => marcaDeLoReservado(reservationId, i))
/**
 * Filtro de `Order`: la cuenta que abrió la llegada de esa reserva. La reconoce su origen, que nadie edita (el folio y la fecha sí, en el
 * panel): la llegada la abre con `TPV`, y la venta de la caja ligada a la cita («Inscribir y cobrar») trae el de su app. La terminal no
 * manda la reserva al vender; el día que lo haga, esta cuenta necesita su propia marca (Codex código r6 #2).
 */
export const whereCuentaDeLaLlegada = (reservationId: string) => ({ reservationId, source: 'TPV' as const })
/** Lo mismo con la cuenta ya leída, sea de la reserva que sea. Con mesa no: ésa la lleva Mesas. */
export const esCuentaDeUnaLlegada = (o: { reservationId: string | null; source: string | null; tableId: string | null }) =>
  !!o.reservationId && o.source === 'TPV' && !o.tableId

export const MENSAJE_LA_RESERVA_TRAE_ANTICIPO =
  'Esta reservación ya trae un pago en línea. Marca su llegada («Llegó») y cobra su cuenta: ahí ya viene descontado.'
export const RESERVATION_PREPAYMENT_NEEDS_CHECK_IN = 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN'

/** hz:0e9fdf20:D1 · Contestaron «¿Qué pasó en la caja?» con que ya se cobró: otra venta ligada a la cita se lo cobraría otra vez. */
export const MENSAJE_LA_CITA_YA_SE_COBRO =
  'Ya dijeron que esta cita se cobró en la caja. Si falta cobrar algo más, hazlo en una venta aparte, sin ligarla a la cita'
export const DEPOSIT_ALREADY_SETTLED = 'DEPOSIT_ALREADY_SETTLED'
/** Lo que revisa quien atiende su caso de dinero: la venta venía de la cola sin red y ese dinero ya se recibió. */
export const MOTIVO_OTRO_COBRO_DE_LA_CITA =
  'Esta cita ya se había marcado como cobrada en la caja y llegó otro cobro hecho sin internet: si se le cobró dos veces, devuélvele'

export const RESERVATION_PREPAYMENT_REFUND_VIA_RESERVATION = 'RESERVATION_PREPAYMENT_REFUND_VIA_RESERVATION'
export const RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED = 'RESERVATION_PREPAYMENT_TENDER_NOT_ALLOWED'
