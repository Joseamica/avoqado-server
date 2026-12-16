/**
 * Zod schemas del feature PRINT_STATIONS (impresoras, estaciones y ruteo de comandas).
 *
 * Reglas del repo: mensajes SIEMPRE en español; shape/formato aquí, reglas de
 * negocio en el service. Feature GRATIS/core — sin gating de tier.
 */
import { z } from 'zod'

// v1.2: el service acepta NETWORK, BLUETOOTH y POS_INTERNAL. Las dos primeras las
// rutea el gateway de impresión del POS Android (transporte BT/SPP incluido);
// POS_INTERNAL es la impresora integrada del propio POS (Sunmi): cada aparato la
// resuelve a SU cabezal local, así que la comanda sale donde se cobró — sin IP.
// USB_SPOOLER (exclusivo del POS de escritorio/Windows) y TERMINAL_INTERNAL (impresora
// interna del PAX) siguen rechazadas: el gateway Android no puede servir esas rutas
// ("rechazar rutas no servibles", spec v3).
const CONNECTION_TYPES = ['NETWORK', 'BLUETOOTH', 'USB_SPOOLER', 'TERMINAL_INTERNAL', 'POS_INTERNAL'] as const

// 72 = rollo de 80 mm cuyo cabezal imprime 42 columnas (512 puntos), no 48: muchas de 180 dpi (Bixolon, La Galeterie
// 5-oct). Con «80» la comanda sale encimada. El POS lo entiende desde 2.22.2; las versiones viejas e iOS lo tratan como 80.
const paperWidth = z.union([z.literal(58), z.literal(72), z.literal(80)], { message: 'Ancho de papel inválido (58, 72 u 80 mm)' })

// Corrimiento a la derecha, en columnas de fuente A (`GS L`). El tope son 16
// porque ése es el desperdicio máximo posible: un cabezal de 80 mm imprime 48
// columnas y un rollo de 58 mm ocupa 32. Pedir más recorrería el ticket fuera
// del papel por el OTRO lado, que es el mismo bug al revés.
const leftMarginChars = z
  .number()
  .int('El margen debe ser un número entero de columnas')
  .min(0, 'El margen no puede ser negativo')
  .max(16, 'El margen máximo es 16 columnas')

// Host o host:puerto (IPv4/hostname; puerto opcional, 1-5 dígitos).
const NETWORK_ADDRESS_REGEX =
  /^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*(:[0-9]{1,5})?$/
// MAC address: 6 octetos hex, separador ':' o '-', case-insensitive.
const MAC_ADDRESS_REGEX = /^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/

export function isValidNetworkAddress(address: string): boolean {
  if (MAC_ADDRESS_REGEX.test(address)) return false // una MAC nunca es una dirección de red válida
  return NETWORK_ADDRESS_REGEX.test(address)
}

export function isValidBluetoothAddress(address: string): boolean {
  return MAC_ADDRESS_REGEX.test(address)
}

export const NETWORK_ADDRESS_MESSAGE = 'La dirección de red debe ser un host o host:puerto válido (ej. 192.168.1.50 o impresora.local:9100)'
export const BLUETOOTH_ADDRESS_MESSAGE = 'La dirección Bluetooth debe ser una MAC válida (ej. AA:BB:CC:DD:EE:FF)'
// El caso real que motiva el rechazo (Testarudo, 2026-08-31): al no existir este tipo,
// alguien registró la "impresora de barra" como NETWORK con la IP del propio Sunmi y
// las comandas morían en silencio contra un puerto donde nadie escucha.
export const POS_INTERNAL_ADDRESS_MESSAGE =
  'La impresora integrada del POS no lleva dirección: la comanda sale en el propio aparato que cobró'

// ── Printers ────────────────────────────────────────────────────────
export const createPrinterSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre de la impresora es requerido').max(80, 'Máximo 80 caracteres'),
      connectionType: z.enum(CONNECTION_TYPES, { message: 'Tipo de conexión inválido' }).optional(),
      address: z.string().min(1, 'La dirección es requerida').max(120, 'Máximo 120 caracteres').optional(),
      stableKey: z.string().max(120, 'Máximo 120 caracteres').optional(),
      paperWidthMm: paperWidth.optional(),
      leftMarginChars: leftMarginChars.optional(),
      charset: z.string().min(1).max(20, 'Máximo 20 caracteres').optional(),
    })
    .strict()
    // connectionType y address llegan juntos en el mismo body → Zod puede validar la
    // forma de la dirección según el tipo de conexión aquí mismo (default NETWORK).
    .superRefine((data, ctx) => {
      if (!data.address) return
      const connectionType = data.connectionType ?? 'NETWORK'
      if (connectionType === 'POS_INTERNAL') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: POS_INTERNAL_ADDRESS_MESSAGE })
      }
      if (connectionType === 'NETWORK' && !isValidNetworkAddress(data.address)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: NETWORK_ADDRESS_MESSAGE })
      }
      if (connectionType === 'BLUETOOTH' && !isValidBluetoothAddress(data.address)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['address'], message: BLUETOOTH_ADDRESS_MESSAGE })
      }
    }),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

export const updatePrinterSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre no puede estar vacío').max(80, 'Máximo 80 caracteres').optional(),
      connectionType: z.enum(CONNECTION_TYPES, { message: 'Tipo de conexión inválido' }).optional(),
      address: z.string().max(120, 'Máximo 120 caracteres').nullable().optional(),
      stableKey: z.string().max(120, 'Máximo 120 caracteres').nullable().optional(),
      paperWidthMm: paperWidth.optional(),
      leftMarginChars: leftMarginChars.optional(),
      charset: z.string().min(1).max(20, 'Máximo 20 caracteres').optional(),
      active: z.boolean().optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, { message: 'Envía al menos un campo a actualizar' }),
  params: z
    .object({ venueId: z.string().min(1, 'La sucursal es requerida'), printerId: z.string().min(1, 'La impresora es requerida') })
    .passthrough(),
  query: z.object({}).passthrough().optional(),
})

// ── Print stations ──────────────────────────────────────────────────
export const createStationSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre de la estación es requerido').max(60, 'Máximo 60 caracteres'),
      printerId: z.string().min(1).nullable().optional(),
      copies: z
        .number({ message: 'Copias inválidas' })
        .int('Las copias deben ser un entero')
        .min(1, 'Mínimo 1 copia')
        .max(5, 'Máximo 5 copias')
        .optional(),
      isDefault: z.boolean().optional(),
      /** ¿Aquí se empaca? Recibe el ticket consolidado del pedido de reparto. UNA por venue. */
      isPacking: z.boolean().optional(),
      displayOrder: z.number().int().min(0).optional(),
      /** `false` = «No lleva comanda». Sólo al crear: al editar no se acepta (una estación nunca cambia de tipo). */
      sendsComanda: z.boolean({ invalid_type_error: 'sendsComanda debe ser verdadero o falso' }).optional(),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

export const updateStationSchema = z.object({
  body: z
    .object({
      name: z.string().min(1, 'El nombre no puede estar vacío').max(60, 'Máximo 60 caracteres').optional(),
      printerId: z.string().min(1).nullable().optional(),
      copies: z
        .number({ message: 'Copias inválidas' })
        .int('Las copias deben ser un entero')
        .min(1, 'Mínimo 1 copia')
        .max(5, 'Máximo 5 copias')
        .optional(),
      isDefault: z.boolean().optional(),
      /** ¿Aquí se empaca? Recibe el ticket consolidado del pedido de reparto. UNA por venue. */
      isPacking: z.boolean().optional(),
      displayOrder: z.number().int().min(0).optional(),
      active: z.boolean().optional(),
    })
    .strict()
    .refine(b => Object.keys(b).length > 0, { message: 'Envía al menos un campo a actualizar' }),
  params: z
    .object({ venueId: z.string().min(1, 'La sucursal es requerida'), stationId: z.string().min(1, 'La estación es requerida') })
    .passthrough(),
  query: z.object({}).passthrough().optional(),
})

// ── Gateway (the LAN print broker device) ───────────────────────────
export const upsertGatewaySchema = z.object({
  body: z
    .object({
      terminalId: z.string().min(1, 'El dispositivo (gateway) es requerido').max(120, 'Máximo 120 caracteres'),
      address: z.string().max(120, 'Máximo 120 caracteres').nullable().optional(),
      active: z.boolean().optional(),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

// ── Routing lists (opt-in pages; released clients may omit section) ──
export const getRoutingSchema = z.object({
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({
    section: z.enum(['categories', 'products', 'summary'], { message: 'Sección de ruteo inválida' }).optional(),
    page: z.coerce
      .number({ invalid_type_error: 'La página debe ser un número' })
      .int('La página debe ser un entero')
      .min(1, 'La página mínima es 1')
      .max(Number.MAX_SAFE_INTEGER, 'Página fuera de rango')
      .default(1),
    pageSize: z.coerce
      .number({ invalid_type_error: 'El tamaño debe ser un número' })
      .int('El tamaño debe ser un entero')
      .min(1, 'El tamaño mínimo es 1')
      .max(100, 'Máximo 100 registros por página')
      .default(50),
    search: z.string({ invalid_type_error: 'La búsqueda debe ser texto' }).max(100, 'Máximo 100 caracteres en la búsqueda').optional(),
    categoryId: z.string({ invalid_type_error: 'La categoría debe ser texto' }).min(1, 'La categoría es requerida').optional(),
  }),
})
export type RoutingQuery = Partial<z.infer<typeof getRoutingSchema>['query']>

// ── Routing assignment (bulk category/product → station) ────────────
const assignmentEntry = z
  .object({
    id: z.string().min(1, 'Identificador requerido'),
    // null = quitar la ruta explícita (cae a la cascada / default del venue)
    printStationId: z.string().min(1).nullable(),
  })
  .strict()

export const assignRoutingSchema = z.object({
  body: z
    .object({
      categories: z.array(assignmentEntry).max(500, 'Máximo 500 categorías por lote').optional(),
      products: z.array(assignmentEntry).max(2000, 'Máximo 2000 productos por lote').optional(),
    })
    .strict()
    .refine(b => (b.categories?.length ?? 0) > 0 || (b.products?.length ?? 0) > 0, {
      message: 'Envía al menos una asignación (categorías o productos)',
    }),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

// ── Routing simulator (preview) ─────────────────────────────────────
export const previewRoutingSchema = z.object({
  body: z
    .object({
      items: z
        .array(
          z
            .object({
              productId: z.string().min(1, 'Producto requerido'),
              quantity: z
                .number({ message: 'Cantidad inválida' })
                .int('La cantidad debe ser un entero')
                .min(1, 'Mínimo 1')
                .max(999, 'Máximo 999'),
            })
            .strict(),
        )
        .min(1, 'Agrega al menos un producto')
        .max(100, 'Máximo 100 productos en la simulación'),
    })
    .strict(),
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
  query: z.object({}).passthrough().optional(),
})

// ── Param-only schemas ──────────────────────────────────────────────
export const venueParamSchema = z.object({
  params: z.object({ venueId: z.string().min(1, 'La sucursal es requerida') }).passthrough(),
})
export const printerParamSchema = z.object({
  params: z
    .object({ venueId: z.string().min(1, 'La sucursal es requerida'), printerId: z.string().min(1, 'La impresora es requerida') })
    .passthrough(),
})
export const stationParamSchema = z.object({
  params: z
    .object({ venueId: z.string().min(1, 'La sucursal es requerida'), stationId: z.string().min(1, 'La estación es requerida') })
    .passthrough(),
})

/** Casilla «Se atiende con pantalla de cocina». Estricto: sólo `enabled`. */
export const setKitchenDisplaySchema = z.object({
  body: z
    .object({
      enabled: z.boolean({
        required_error: 'Indica si la pantalla va prendida (enabled)',
        invalid_type_error: 'enabled debe ser verdadero o falso',
      }),
    })
    .strict('Sólo se acepta el campo enabled'),
  params: z
    .object({ venueId: z.string().min(1, 'La sucursal es requerida'), stationId: z.string().min(1, 'La estación es requerida') })
    .passthrough(),
})

export type CreatePrinterInput = z.infer<typeof createPrinterSchema>['body']
export type UpdatePrinterInput = z.infer<typeof updatePrinterSchema>['body']
export type CreateStationInput = z.infer<typeof createStationSchema>['body']
export type UpdateStationInput = z.infer<typeof updateStationSchema>['body']
export type UpsertGatewayInput = z.infer<typeof upsertGatewaySchema>['body']
export type AssignRoutingInput = z.infer<typeof assignRoutingSchema>['body']
export type PreviewRoutingInput = z.infer<typeof previewRoutingSchema>['body']
