import { z } from 'zod'

/**
 * Parámetros que el catálogo de directorio (`/mcp/directory`) no ofrece. La herramienta es la misma del MCP manual;
 * aquí sólo se le retira la opción que las reglas del directorio no aceptan. El MCP manual nunca pasa por aquí.
 */
const OMITTED: Record<string, readonly string[]> = {
  // Un descuento automático lo aplica la caja a cuentas que ya estaban abiertas: cambia el total de una cuenta abierta.
  create_discount: ['automatic'],
  // D13.2 (22-nov): `reportType` es nuevo en el MCP manual; el certificado conserva lo que se revisó (su «byPeriod» va por día).
  export_sales_summary: ['reportType'],
  // hz:5fad4f26:D1 (1-dic): el área de reportes es nueva en el MCP manual; el certificado conserva la entrada que se revisó.
  create_category: ['reportArea'],
  // hz:5fad4f26:D18 (6-dic): la marca del producto es nueva en el MCP manual; el certificado conserva la entrada que se revisó.
  create_product: ['brand'],
  // Tarjeta de sellos fase 1: qué da sello y la categoría del premio nacen sólo en el MCP manual (una tool ya certificada no cambia lo que revisaron).
  configure_loyalty: ['stampEarnProductIds', 'stampEarnCategoryIds', 'stampRewardCategoryId'],
  // hz:ddfcd1d0:D4: el filtro «Lo hacemos aquí» nace en el MCP manual, con register_production (Codex código r1, ajeno 3).
  list_raw_materials: ['producedInHouse'],
  // hz:5e629f81:D4: la ubicación en almacén nace en el MCP manual; el certificado conserva la entrada que se revisó.
  update_raw_material: ['storageLocation'],
  // hz:5e629f81:D4 (Codex r2 #11): confirmar la recepción sobre la versión que se vio nace en el MCP manual.
  receive_inter_venue_transfer: ['expectedVersion', 'confirmarRepetida'],
  // hz:de3ca3e4:D1 (Codex v12 r1 #7): la página siguiente de «Llegó después» de una sesión nace en el MCP manual.
  list_cash_drawer_sessions: ['sessionId', 'llegoDespuesCursor'],
}

/**
 * Parámetros que el MCP manual amplió después de la revisión: en el directorio conservan el esquema REVISADO, tal cual.
 */
const renglonDelTraslado = z.object({ itemId: z.string(), quantity: z.number().positive() })
const REVISED: Record<string, Record<string, z.ZodTypeAny>> = {
  // hz:5e629f81:D4 (CEDIS fase 2): surtir en presentación, con área y precio de surtido, nace en el MCP manual.
  create_inter_venue_transfer: {
    items: z
      .array(
        z.object({
          sourceRawMaterialId: z.string(),
          destinationRawMaterialId: z.string(),
          quantity: z.number().positive(),
          notes: z.string().optional(),
        }),
      )
      .min(1),
  },
  dispatch_inter_venue_transfer: {
    items: z.array(
      renglonDelTraslado.extend({
        shortfallReason: z.string().min(3).optional().describe('Obligatorio cuando quantity es menor que la cantidad solicitada'),
      }),
    ),
  },
  receive_inter_venue_transfer: { items: z.array(renglonDelTraslado) },
  set_raw_material_presentations: {
    presentations: z
      .array(
        z.object({
          name: z.string().min(1).describe('Nombre de la presentación, ej. "caja"'),
          factorToBase: z.number().positive().describe('Cuántas unidades BASE hay en 1 de esta presentación'),
          tareWeight: z
            .number()
            .min(0)
            .nullable()
            .optional()
            .describe(
              'Empaque vacío: cuánto pesa el empaque solo (el cartón de la caja), en la unidad base. Sólo insumos por peso. Si no lo mandas se conserva el que ya tenía; null lo quita',
            ),
          isPurchase: z.boolean().optional().describe('Es la unidad en que se compra'),
          isDefaultOut: z.boolean().optional().describe('Es la unidad de salida por defecto'),
        }),
      )
      .describe('Conjunto COMPLETO de presentaciones (una lista vacía las elimina todas)'),
  },
  // hz:99e19f75:D2: el manual acepta 0 (una clase o una cita gratis); el certificado revisó un precio mayor a cero.
  set_menu_item_price: { price: z.number().positive().describe('New price in major units (e.g. 120 for $120.00)') },
  // Codex código r1 · H9 (tarjeta de sellos fase 1): el manual acepta 0 = sin tope (como el panel); el certificado revisó «al menos 1».
  configure_loyalty: {
    maxStampsPerDay: z.number().int().min(1).optional().describe('Max stamps one customer earns per day'),
  },
}

export function directoryInputSchema<T extends Record<string, unknown> | undefined>(name: string, inputSchema: T): T {
  const omit = OMITTED[name] ?? []
  const revisado = REVISED[name] ?? {}
  if (!inputSchema || (omit.length === 0 && Object.keys(revisado).length === 0)) return inputSchema
  return Object.fromEntries(
    Object.entries(inputSchema)
      .filter(([key]) => !omit.includes(key))
      .map(([key, schema]) => [key, revisado[key] ?? schema]),
  ) as T
}
