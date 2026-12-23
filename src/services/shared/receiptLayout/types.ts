export type PaperWidth = 48 | 32
export const PAPER_WIDTHS: readonly PaperWidth[] = [48, 32]
export type Align = 'left' | 'center' | 'right'
export type Emphasis = 'normal' | 'bold' | 'double'

/** Lo que el intérprete produce. El backend de cada app lo convierte a bytes o llamadas del SDK. */
export type LogicalLine =
  | { kind: 'text'; text: string; align: Align; bold: boolean; double: boolean }
  | { kind: 'image'; ref: 'logo' | 'avoqadoMark'; widthPct: number; align: Align }
  | { kind: 'qr'; data: string }
  | { kind: 'barcode'; data: string }
  | { kind: 'feed'; lines: number }
  | { kind: 'cut' }

export interface ReceiptSaleItem {
  name: string
  quantity: number
  unitPriceCents: number
  totalPriceCents: number
  modifiers?: string[]
  note?: string | null
  isCortesia?: boolean
  weightSummary?: string | null
  areaSourceLabel?: string | null
  isComboHeader?: boolean
  isComboComponent?: boolean
  exchangeSide?: 'RETURN' | 'TAKE' | null
  reason?: string | null
}

export interface ReceiptTender {
  kind: 'CASH' | 'CARD' | 'OTHER'
  /** Etiqueta que se imprime tras "Pago:" — "Efectivo", "Tarjeta", "Transferencia"… */
  label: string
  cardBrand?: string | null
  cardLastFour?: string | null
  authCode?: string | null
  referenceNumber?: string | null
  tenderedCents?: number | null
  changeCents?: number | null
  /** Redondeo de efectivo (centavos con signo): lo que se cobró de más o de menos para no dar centavos. 0/null ⇒ no se imprime. */
  roundingCents?: number | null
  merchantAccountId?: string | null
}

/** Snapshot de la venta al momento de imprimir. Centavos enteros; instante ISO; zona IANA. */
export interface ReceiptSale {
  kind: 'SALE' | 'REFUND' | 'EXCHANGE'
  orderNumber: string
  exchangeOfOrderNumber?: string | null
  pendingUpload?: boolean | null
  orderType: string
  occurredAt: string
  timezone: string
  items: ReceiptSaleItem[]
  subtotalCents: number
  /**
   * 🔴 SÓLO el IVA que se cobró APARTE, encima del precio (D3, plan 7 de IVA). Con IVA incluido —la norma— va en 0 y el
   * ticket imprime «IVA incluido cuando aplica». Nunca un IVA extraído del precio.
   */
  taxCents: number
  discountCents: number | null
  /** Aditivo (hz:a029cb6b:D28): el nombre de cada descuento o premio. Sólo se pinta si suma EXACTO `discountCents` (`renderTotals`). */
  discounts?: { name: string; cents: number }[] | null
  tipCents: number | null
  /** Cargo por servicio de la venta. Se imprime cuando existe: es parte de la suma del ticket (regla de cuadre). */
  serviceChargeCents?: number | null
  totalCents: number
  /** null = pre-cuenta: todavía no hay pago, así que el bloque `payment` no imprime nada. */
  tender: ReceiptTender | null
  staffName?: string | null
  transactionId?: string | null
  receiptUrl?: string | null
  areaDeliveryCode?: string | null
  reprint?: { printedAt: string } | null
  appVersion?: string | null
  /** false = el negocio no tiene autofactura: la leyenda por defecto del QR no promete factura. */
  autofacturaAvailable?: boolean | null
}

export interface ReceiptFiscalEmisor {
  id: string
  legalName: string
  rfc: string
  lugarExpedicion: string | null
  merchantAccountIds: string[]
  /** D3: «<clave> <nombre>» del c_RegimenFiscal, listo para imprimir. Opcional: un servidor viejo no lo manda. */
  regimenFiscal?: string | null
}

/** Lo que del venue necesita el ticket: viaja en receiptInfo (spec § 5.6 y 7.3). */
export interface ReceiptVenueInfo {
  name: string
  address?: string | null
  city?: string | null
  state?: string | null
  zipCode?: string | null
  phone?: string | null
  hasLogo: boolean
  fiscalEmisors: ReceiptFiscalEmisor[]
  principalEmisorId: string | null
  legacy: { legalName: string | null; rfc: string | null }
}

export interface ReceiptInput {
  sale: ReceiptSale
  venue: ReceiptVenueInfo
}
