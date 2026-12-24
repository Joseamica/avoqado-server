import { z } from 'zod'
import type { LineasDelTicket } from '../../services/shared/lineasDelTicket'

// Standardized Receipt Data Snapshot Schema
export const ReceiptDataSnapshotSchema = z.object({
  payment: z.object({
    id: z.string(),
    amount: z.number(),
    tipAmount: z.number(),
    totalAmount: z.number(), // amount + tipAmount for consistency
    method: z.string(),
    /** Nombre de la forma de pago cuando `method` es `OTHER` («Tarjeta de regalo»); ausente en los demás y en recibos viejos. */
    tenderLabel: z.string().optional(),
    /** A cuántos meses sin intereses se cobró la tarjeta; ausente de contado y en recibos viejos. */
    installments: z.number().optional(),
    status: z.string(),
    createdAt: z.string(),
    cardBrand: z.string().optional(),
    maskedPan: z.string().optional(),
    entryMode: z.string().optional(),
    authorizationNumber: z.string().optional(),
    referenceNumber: z.string().optional(),
    splitType: z.string().optional(),
    /** Redondeo de efectivo (pesos con signo; ausente si es 0): el renglón «Redondeo» del recibo. La venta (`amount`) sigue exacta. */
    cashRoundingAmount: z.number().optional(),
  }),
  venue: z.object({
    id: z.string(),
    name: z.string(),
    address: z.string(),
    city: z.string(),
    state: z.string(),
    zipCode: z.string().optional(),
    phone: z.string(),
    email: z.string().optional(),
    logo: z.string().optional(),
    primaryColor: z.string().optional(),
    currency: z.string().default('MXN'),
  }),
  order: z.object({
    id: z.string(),
    number: z.union([z.string(), z.number()]), // Handle both string and number
    items: z.array(
      z.object({
        name: z.string(),
        quantity: z.number(),
        price: z.number(),
        totalPrice: z.number(),
        weightKg: z.number().nullable().optional(),
        // hz:eee2741e:D2: pieza de un combo, en $0; el renglón de arriba es el combo con su precio.
        pieza: z.boolean().optional(),
        modifiers: z
          .array(
            z.object({
              name: z.string(),
              price: z.number(),
            }),
          )
          .default([]),
      }),
    ),
    subtotal: z.number(),
    taxAmount: z.number(), // Standardized to taxAmount (not tax)
    total: z.number(),
    createdAt: z.string(),
    type: z.string().optional(),
    source: z.string().optional(),
    table: z
      .object({
        number: z.string(),
        area: z.string().optional(),
      })
      .optional(),
  }),
  processedBy: z
    .object({
      name: z.string(),
    })
    .optional(),
  customer: z
    .object({
      name: z.string(),
      email: z.string().optional(),
    })
    .optional(),
  // IVA por producto, plan 7 (D3): totales del comprobante congelados al crear el recibo (`ticketTotals`). Opcional: los viejos no lo traen.
  ticketTotals: z
    .object({
      kind: z.enum(['COBRO', 'DEVOLUCION']),
      desglosado: z.boolean(),
      subtotal: z.number(),
      // Ronda 1 (A7-R6): descuento en pesos, sólo con desglose y > 0.
      discount: z.number().optional(),
      // hz:a029cb6b:D28: el nombre de cada descuento; sólo si suman exacto `discount` (sin esta línea zod los quitaría).
      discounts: z.array(z.object({ name: z.string(), amount: z.number() })).optional(),
      // hz:fe3173c2:D2: los cargos de un pedido de app; sólo desglosado y > 0 (sin esta línea zod los quitaría).
      deliveryFee: z.number().optional(),
      serviceCharge: z.number(),
      addedTax: z.number(),
      tip: z.number(),
      total: z.number(),
      // D15: sólo existe en el comprobante de UNA parte de una venta dividida (sin esta línea zod la quitaría).
      parcial: z.literal(true).optional(),
    })
    .nullable()
    .optional(),
  // D1 «fotocopia del ticket»: los renglones que imprimió el cobro de esta parte (ya cuadraron al guardarse en el pago).
  lineasDelTicket: z.custom<LineasDelTicket>().optional(),
})

export type ReceiptDataSnapshot = z.infer<typeof ReceiptDataSnapshotSchema>

// Email receipt request schema
export const SendReceiptEmailSchema = z.object({
  recipientEmail: z.string().email(),
})

export type SendReceiptEmailRequest = z.infer<typeof SendReceiptEmailSchema>

// Receipt query schemas
export const ReceiptParamsSchema = z.object({
  receiptId: z.string().cuid(),
})

export const AccessKeyParamsSchema = z.object({
  accessKey: z.string(),
})

export type ReceiptParams = z.infer<typeof ReceiptParamsSchema>
export type AccessKeyParams = z.infer<typeof AccessKeyParamsSchema>
