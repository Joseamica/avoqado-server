/**
 * Zod schemas de PRINT_STATIONS para el namespace /mobile (POS iOS/Android).
 * Mensajes en español; shape/formato aquí, reglas de negocio en el service.
 */
import { z } from 'zod'

const JOB_REASON = ['ORIGINAL', 'ADDITION', 'CANCEL', 'REPRINT'] as const
const JOB_TYPE = ['KITCHEN_TICKET', 'RECEIPT', 'EXPO', 'TEST', 'CASH_CLOSE'] as const
const JOB_STATUS = ['QUEUED', 'SENT', 'DONE', 'UNCERTAIN', 'OPERATOR_CONFIRMED', 'FAILED'] as const
const PRINTER_STATUS = ['ONLINE', 'OFFLINE', 'PAPER_LOW', 'PAPER_OUT', 'ERROR'] as const

export const printConfigParamSchema = z.object({
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
})

/** POST /mobile/venues/:venueId/print-jobs/sync — el gateway replica su outbox durable. */
export const syncPrintJobsSchema = z.object({
  body: z
    .object({
      // Identidad del gateway que replica: el server solo acepta el escritor DESIGNADO del venue
      // (simetría con el heartbeat) — un token con orders:update NO basta.
      terminalId: z.string().min(1, 'El dispositivo (gateway) es requerido').max(120, 'Máximo 120 caracteres'),
      jobs: z
        .array(
          z
            .object({
              id: z.string().min(1, 'El id del job es requerido').max(64, 'Máximo 64 caracteres'),
              eventId: z.string().min(1, 'El eventId es requerido').max(120, 'Máximo 120 caracteres'),
              reason: z.enum(JOB_REASON, { message: 'Motivo inválido' }),
              seq: z.number({ message: 'Secuencia inválida' }).int('La secuencia debe ser un entero').min(1, 'Mínimo 1'),
              type: z.enum(JOB_TYPE, { message: 'Tipo de job inválido' }),
              status: z.enum(JOB_STATUS, { message: 'Estado inválido' }),
              stationId: z.string().min(1).nullable().optional(),
              printerId: z.string().min(1).nullable().optional(),
              gatewayTerminalId: z.string().min(1).max(120).nullable().optional(),
              originTerminalId: z.string().min(1).max(120).nullable().optional(),
              orderId: z.string().min(1).nullable().optional(),
              orderItemIds: z.array(z.string().min(1)).max(200, 'Máximo 200 líneas por job').optional(),
              attempts: z.number().int().min(0).optional(),
              error: z.string().max(500, 'Máximo 500 caracteres').nullable().optional(),
              payload: z.any().optional(),
            })
            .strict(),
        )
        .min(1, 'Envía al menos un job')
        .max(200, 'Máximo 200 jobs por lote'),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

/** POST /mobile/venues/:venueId/print-gateway/heartbeat — latido del gateway + estado de impresoras. */
export const gatewayHeartbeatSchema = z.object({
  body: z
    .object({
      terminalId: z.string().min(1, 'El dispositivo (gateway) es requerido').max(120, 'Máximo 120 caracteres'),
      address: z.string().max(120, 'Máximo 120 caracteres').nullable().optional(),
      printers: z
        .array(
          z
            .object({
              printerId: z.string().min(1, 'La impresora es requerida'),
              status: z.enum(PRINTER_STATUS, { message: 'Estado de impresora inválido' }),
            })
            .strict(),
        )
        .max(50, 'Máximo 50 impresoras')
        .optional(),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

/**
 * POST /mobile/venues/:venueId/printers/:printerId/observed — la tablet encontró la impresora en otra dirección (o
 * aprendió su identidad). Forma aquí; la regla (red local, CAS, identidad) en el service.
 */
export const impresoraObservadaSchema = z.object({
  body: z
    .object({
      previousAddress: z.string().min(1, 'La dirección anterior es requerida').max(120, 'Máximo 120 caracteres'),
      address: z.string().min(1, 'La dirección nueva es requerida').max(120, 'Máximo 120 caracteres'),
      stableKey: z
        .string()
        .regex(/^(mac:[0-9A-F]{12}|mdns:.{1,100})$/, 'Identidad inválida (mac:XXXXXXXXXXXX o mdns:<nombre>)')
        .optional(),
    })
    .strict(),
  params: z
    .object({
      venueId: z.string().min(1, 'La sucursal es requerida'),
      printerId: z.string().min(1, 'La impresora es requerida'),
    })
    .passthrough(),
  query: z.object({}).passthrough().optional(),
})

/**
 * PUT /mobile/venues/:venueId/kitchen-pending — la lista COMPLETA de comandas que este aparato todavía debe (hz:ffa5d034:D3).
 * `ageSeconds` = hace cuánto falló: la hora la calcula el SERVIDOR, así un aparato con el reloj mal puesto no miente.
 */
export const kitchenPendingSchema = z.object({
  body: z
    .object({
      deviceId: z.string().min(1, 'El dispositivo es requerido').max(128, 'Máximo 128 caracteres'),
      rev: z.number({ message: 'Revisión inválida' }).int('La revisión debe ser un entero').positive('La revisión debe ser mayor a 0'),
      stations: z
        .array(
          z
            .object({
              station: z.string().min(1, 'La estación es requerida').max(120, 'Máximo 120 caracteres'),
              total: z.number().int().min(1, 'Mínimo 1').max(100_000, 'Demasiadas comandas'),
              cause: z.string().max(500, 'Máximo 500 caracteres').nullable().optional(),
              tickets: z
                .array(
                  z
                    .object({
                      orderNumber: z.string().max(120, 'Máximo 120 caracteres'),
                      place: z.string().max(120, 'Máximo 120 caracteres').nullable().optional(),
                      ageSeconds: z.number().int('La edad debe ser un entero'),
                      items: z
                        .array(z.object({ name: z.string().max(200, 'Máximo 200 caracteres'), quantity: z.number() }).strict())
                        .max(30, 'Máximo 30 productos por comanda'),
                    })
                    .strict(),
                )
                .min(1, 'Envía al menos una comanda')
                .max(20, 'Máximo 20 comandas por estación'),
            })
            .strict(),
        )
        .max(20, 'Máximo 20 estaciones'),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

export type KitchenPendingInput = z.infer<typeof kitchenPendingSchema>['body']
export type ImpresoraObservadaInput = z.infer<typeof impresoraObservadaSchema>['body']
export type SyncPrintJobsInput = z.infer<typeof syncPrintJobsSchema>['body']
export type GatewayHeartbeatInput = z.infer<typeof gatewayHeartbeatSchema>['body']
