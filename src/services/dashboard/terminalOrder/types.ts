import type { TerminalOrderPaymentMethod } from '@prisma/client'

export interface CreateOrderItemInput {
  catalogKey: string // e.g. "PAX_A910S"
  quantity: number
  namePrefix?: string // default = productName
}

export interface CreateOrderInput {
  venueId: string
  createdById: string
  items: CreateOrderItemInput[]
  contactName: string
  contactEmail: string
  contactPhone: string
  shippingAddress: string
  shippingAddress2?: string
  shippingCity: string
  shippingState: string
  shippingZip: string
  shippingCountry?: string
  paymentMethod: TerminalOrderPaymentMethod
}

export interface OrderTotals {
  subtotalCents: number
  taxCents: number
  totalCents: number
  currency: 'MXN'
}

export interface AssignSerialsItemInput {
  orderItemId: string
  units: Array<{ name: string; serial: string }>
}

export interface AssignSerialsInput {
  orderId: string
  assignedBy: string
  items: AssignSerialsItemInput[]
}

export interface UploadSpeiProofInput {
  orderId: string
  /** Venue of the route: an order of another venue is "not found" (D1). */
  venueId: string
  /** Codex C r5 #5: quién sube (`authContext.userId`); sólo lo usa la bitácora de un pedido CON_DEPOSITO. */
  staffId?: string
  file: {
    buffer: Buffer
    mimetype: string
    originalname: string
    size: number
  }
}

/**
 * Qué comprobante revisó quien decide (hz:7ec64f51:D13): la llave de la liga del correo, que tiene que ser la VIGENTE del pedido (D1,
 * 1-nov), o, con sesión en el SUPERADMIN, la hora en que se subió el que tenía en pantalla.
 */
export type ComprobanteRevisado = { token: string } | { comprobanteSubidoEn: Date; staffId: string }

export type ApproveSpeiInput = ComprobanteRevisado & {
  orderId: string
  approvedBy: string // email or "system" or "magic-link"
}

export type RejectSpeiInput = ComprobanteRevisado & {
  orderId: string
  reason: string
  rejectedBy: string
}
