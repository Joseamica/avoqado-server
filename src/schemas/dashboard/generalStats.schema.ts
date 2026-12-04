import { z } from 'zod'

// Query parameters schema for general stats endpoint
export const GeneralStatsQuerySchema = z.object({
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
  // Marca de versión del día de negocio (hz:117e7d39:D6): sin declararla, `z.object()` la quitaría y el Inicio nuevo agruparía a medianoche.
  diaDeNegocio: z.string().max(10, 'La marca de día de negocio no es válida').optional(),
})

export const BasicMetricsQuerySchema = GeneralStatsQuerySchema.extend({
  // Opt-in keeps deployed/older clients on the legacy row contract while the
  // current dashboard consumes bounded server-side aggregates.
  responseMode: z.enum(['aggregated-v1']).optional(),
})

// «Ventas por hora laboral» (hz:117e7d39:D5): fechas de negocio del periodo (el día va de 4:00 a. m. a 4:00 a. m.).
const fechaDeNegocio = (campo: string) =>
  z.string({ required_error: `Falta la fecha «${campo}»` }).regex(/^\d{4}-\d{2}-\d{2}$/, `La fecha «${campo}» debe ser AAAA-MM-DD`)
export const VentasPorHoraLaboralQuerySchema = z
  .object({
    desde: fechaDeNegocio('desde'),
    hasta: fechaDeNegocio('hasta'),
    // El periodo con el que se compara (el que eligió el dueño en el Inicio); sin él, los mismos días justo antes.
    anteriorDesde: fechaDeNegocio('anteriorDesde').optional(),
    anteriorHasta: fechaDeNegocio('anteriorHasta').optional(),
    // Cuánto se movió el periodo de comparación (ISO 8601: P1D, P1M…), para cortarla a la misma hora si el periodo va a la mitad.
    mover: z.string().max(40, 'El desplazamiento es demasiado largo').optional(),
  })
  .refine(q => !q.anteriorDesde === !q.anteriorHasta, {
    message: 'El periodo de comparación necesita sus dos fechas («anteriorDesde» y «anteriorHasta»)',
  })
  .refine(q => !q.mover || !!q.anteriorDesde, { message: 'El desplazamiento necesita el periodo de comparación' })

export const BasicMetricsDetailsQuerySchema = GeneralStatsQuerySchema.pick({ fromDate: true, toDate: true }).extend({
  kind: z.enum(['payments', 'reviews']),
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(500),
})

// Type definitions for general stats response
export const TablePerformanceSchema = z.object({
  tableId: z.string(),
  tableNumber: z.number(),
  totalSales: z.number(),
  avgTicket: z.number(),
  turnoverRate: z.number(),
  occupancyRate: z.number(),
})

export const StaffPerformanceSchema = z.object({
  staffId: z.string(),
  name: z.string(),
  role: z.string(),
  totalSales: z.number(),
  totalTips: z.number(),
  orderCount: z.number(),
  avgPrepTime: z.number(),
})

export const ProductProfitabilitySchema = z.object({
  name: z.string(),
  type: z.string(),
  price: z.number(),
  cost: z.number(),
  margin: z.number(),
  marginPercentage: z.number(),
  quantity: z.number(),
  totalRevenue: z.number(),
})

export const PeakHoursDataSchema = z.object({
  hour: z.number(),
  sales: z.number(),
  transactions: z.number(),
})

export const WeeklyTrendsDataSchema = z.object({
  day: z.string(),
  currentWeek: z.number(),
  previousWeek: z.number(),
  changePercentage: z.number(),
})

export const PrepTimesByCategorySchema = z.object({
  entradas: z.object({
    avg: z.number(),
    target: z.number(),
  }),
  principales: z.object({
    avg: z.number(),
    target: z.number(),
  }),
  postres: z.object({
    avg: z.number(),
    target: z.number(),
  }),
  bebidas: z.object({
    avg: z.number(),
    target: z.number(),
  }),
  overall: z.object({
    avg: z.number(),
    target: z.null(),
    medicion: z.number(),
  }),
})

export const ExtraMetricsSchema = z.object({
  tablePerformance: z.array(TablePerformanceSchema),
  staffPerformanceMetrics: z.array(StaffPerformanceSchema),
  productProfitability: z.array(ProductProfitabilitySchema),
  peakHoursData: z.array(PeakHoursDataSchema),
  weeklyTrendsData: z.array(WeeklyTrendsDataSchema),
  prepTimesByCategory: PrepTimesByCategorySchema,
})

// Payment schema adapted from legacy structure
export const PaymentSchema = z.object({
  id: z.string(),
  amount: z.number(),
  method: z.string(),
  createdAt: z.string(),
  tips: z.array(
    z.object({
      amount: z.number(),
    }),
  ),
})

// Review schema adapted from legacy structure
export const ReviewSchema = z.object({
  id: z.string(),
  stars: z.number(),
  createdAt: z.string(),
})

// Product schema adapted from legacy structure
export const ProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  quantity: z.number(),
  price: z.number(),
})

// Main response schema
export const GeneralStatsResponseSchema = z.object({
  payments: z.array(PaymentSchema),
  reviews: z.array(ReviewSchema),
  products: z.array(ProductSchema),
  extraMetrics: ExtraMetricsSchema,
})

// Export types
export type GeneralStatsQuery = z.infer<typeof GeneralStatsQuerySchema>
export type BasicMetricsQuery = z.infer<typeof BasicMetricsQuerySchema>
export type BasicMetricsDetailsQuery = z.infer<typeof BasicMetricsDetailsQuerySchema>
export type GeneralStatsResponse = z.infer<typeof GeneralStatsResponseSchema>
export type TablePerformance = z.infer<typeof TablePerformanceSchema>
export type StaffPerformance = z.infer<typeof StaffPerformanceSchema>
export type ProductProfitability = z.infer<typeof ProductProfitabilitySchema>
export type PeakHoursData = z.infer<typeof PeakHoursDataSchema>
export type WeeklyTrendsData = z.infer<typeof WeeklyTrendsDataSchema>
export type PrepTimesByCategory = z.infer<typeof PrepTimesByCategorySchema>
export type ExtraMetrics = z.infer<typeof ExtraMetricsSchema>
