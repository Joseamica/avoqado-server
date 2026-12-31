/**
 * Filtro de las respuestas del catálogo de directorio (`/mcp/directory`). Las herramientas son las mismas del MCP
 * manual; aquí sólo se retira lo que las políticas de los directorios no aceptan: identificadores fiscales
 * (RFC, folio del CFDI), identificadores de integraciones de terceros y la invitación a comprar un plan.
 * El MCP manual nunca pasa por aquí.
 */
const REDACTED_KEYS = new Set([
  'rfc',
  'curp',
  'nss',
  'clabe',
  'fiscalUuid',
  'fiscalReference',
  'ownerAuthorizedClientId',
  'ownerAuthorizedStoreId',
  'ownerAuthorizedByIntentId',
  'ownerAuthorizedEnvironment',
  'activatingIntentId',
  'activationOwner',
  'revocationVersion',
  'externalAccountId',
  'externalLocationId',
  'externalMerchantId',
  'issuerCountryCode',
  'internationalityShadow',
  'providerReference',
  'webhookSecret',
  // hz:5fad4f26:D1 (1-dic): el área de reportes es nueva en el MCP manual. No es un dato sensible: se retira para que las
  // herramientas certificadas (category_mix, menu_categories, create_category) respondan EXACTAMENTE lo que se revisó. Entra
  // al certificado cuando pase su revisión; ese día se quitan estas dos llaves.
  'reportArea',
  'reportAreas',
])

/**
 * Llaves de PRIMER nivel que una herramienta del directorio no publica aunque el MCP manual sí las devuelva: lo que nace después de la
 * revisión del certificado vive sólo en el MCP libre (una tool ya revisada no cambia lo que revisaron). Por herramienta, nunca en
 * `REDACTED_KEYS`: esa lista es global y se llevaría la misma llave de otras herramientas.
 */
const OMITTED_OUTPUT: Record<string, readonly string[]> = {
  // Tarjeta de sellos fase 1: la tarjeta completa nace sólo en el MCP libre.
  loyalty_status: ['stamps'],
  // Varias cajas (Task 11): el corte por caja de hoy nace sólo en el MCP libre.
  cash_closeout: ['porCaja', 'sinCaja'],
  // hz:8095744c:D16: lo que falta descontar de los depósitos nace sólo en el MCP libre.
  available_balance: ['pendingDeduction'],
}

/**
 * hz:de3ca3e4:D1 (v12.3 B11): lo que «Caja que no falla» agregó a cada sesión (lo que llegó después de firmar, sus totales y su cursor, la
 * foto de «Métodos de pago» al firmar y el id de cada movimiento) nace sólo en el MCP libre.
 */
const LLAVES_DE_D1 = [
  'llegoDespues',
  'llegoDespuesSiguiente',
  'totalLlegoDespues',
  'diferenciaConLoQueLlego',
  'desgloseAlFirmar',
  'eventoId',
] as const

/**
 * hz:5e629f81:D4 (CEDIS fase 2, Codex r3): surtir en presentación, con área, precio de surtido y ubicación, nace sólo en el MCP libre. El
 * nombre del insumo sí dice su presentación y su área («Huevo · caja · Cocina»): sin eso dos renglones del mismo insumo se ven iguales.
 */
const LLAVES_DEL_SURTIDO = new Set([
  'presentationName',
  'presentationFactor',
  'presentationQuantityRequested',
  'presentationQuantityDispatched',
  'presentationQuantityReceived',
  'presentationQuantityPending',
  'quantityPending',
  'unitPrice',
  'amount',
  'totalAmount',
  'destinationArea',
  'rawMaterialName',
  'storageLocation',
  // La vista previa de la recepción.
  'expectedVersion',
  'insumo',
  'faltaPorRecibir',
  'equivale',
])
const HERRAMIENTAS_DE_TRASLADOS = [
  'list_inter_venue_transfers',
  'inter_venue_transfer_detail',
  'create_inter_venue_transfer',
  'approve_inter_venue_transfer',
  'reject_inter_venue_transfer',
  'cancel_inter_venue_transfer',
  'dispatch_inter_venue_transfer',
  'receive_inter_venue_transfer',
  'resolve_inter_venue_transfer_variance',
]

/**
 * Igual que `OMITTED_OUTPUT`, pero a CUALQUIER profundidad (la llave nueva vive dentro de cada sesión, no en el primer nivel). Sólo para
 * llaves que nacieron después de la revisión de ESA herramienta.
 */
const OMITTED_OUTPUT_DEEP: Record<string, ReadonlySet<string>> = {
  // Varias cajas (Task 11): la caja de cada gaveta nace sólo en el MCP libre.
  get_cash_drawer_status: new Set(['cajaId', 'cajaNombre', ...LLAVES_DE_D1]),
  list_cash_drawer_sessions: new Set(['cajaId', 'cajaNombre', ...LLAVES_DE_D1]),
  ...Object.fromEntries(HERRAMIENTAS_DE_TRASLADOS.map(tool => [tool, LLAVES_DEL_SURTIDO])),
  raw_material_presentations: new Set(['precioDeSurtido']),
  set_raw_material_presentations: new Set(['precioDeSurtido']),
  // hz:bda06625:D1: lo que cambió de valor lo que hay, y lo que vale hoy cada lote, nacen sólo en el MCP libre.
  update_raw_material: new Set(['storageLocation', 'stockCostCorrection']),
  stock_batches: new Set(['valeHoy']),
  // hz:cf6cbc51:D5: la lista de clases de un paquete con un solo total; su nombre junto ya sale en `product`.
  list_credit_packs: new Set(['goodFor']),
  customer_credit_balance: new Set(['goodFor']),
  // hz:4583764e:D3: a cuántos meses fue un cobro nace sólo en el MCP libre.
  list_payments: new Set(['installments']),
  // hz:3d4be3d8:D3: si un descuento se aplica solo, en la tienda en línea o en la caja, nace sólo en el MCP libre.
  list_discounts: new Set(['automatic', 'autoApplyInPos']),
  // Cada cuándo empiezan de cero los niveles (hz:114143ab:D1) y si la regla está vigente (hz:523de63d:D2) nacen sólo en el MCP libre.
  list_commission_schemes: new Set(['tierPeriod', 'status', 'effectiveFrom', 'effectiveTo']),
}

const UPSELL = / ?El dueño puede subir de plan en el dashboard \(Configuración → Plan\)\./g

function scrub(value: unknown, fuera?: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map(v => scrub(v, fuera))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (!REDACTED_KEYS.has(k) && !fuera?.has(k)) out[k] = scrub(v, fuera)
    }
    return out
  }
  if (typeof value === 'string') return value.replace(UPSELL, '')
  return value
}

type ToolResult = { content?: Array<{ type?: string; text?: string }>; [k: string]: unknown }

/** `tool` = el nombre de la herramienta que contestó (para quitar sus llaves de `OMITTED_OUTPUT`). */
export function redactDirectoryResult<T extends ToolResult>(result: T, tool?: string): T {
  if (!result?.content) return result
  const omitidas = (tool && OMITTED_OUTPUT[tool]) || []
  const content = result.content.map(item => {
    if (item.type !== 'text' || typeof item.text !== 'string') return item
    try {
      const limpio = scrub(JSON.parse(item.text), tool ? OMITTED_OUTPUT_DEEP[tool] : undefined) as unknown
      if (omitidas.length && limpio && typeof limpio === 'object' && !Array.isArray(limpio)) {
        for (const llave of omitidas) delete (limpio as Record<string, unknown>)[llave]
      }
      return { ...item, text: JSON.stringify(limpio, null, 2) }
    } catch {
      return { ...item, text: item.text.replace(UPSELL, '') }
    }
  })
  return { ...result, content }
}
