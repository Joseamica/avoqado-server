import { permissionListGrants } from './permissions'

/**
 * «Ver costos y márgenes» (hz:e255fb63:D1, punto 2; founder, 30-dic: ocultarlo en todos lados). Diseño: `docs/audit/2026-12-30-ver-costos/` del
 * workspace.
 */
export const PERMISO_VER_COSTOS = 'inventory:view-costs'

/**
 * Etapa A: apagado. Todos siguen viendo todo hasta que el panel y la caja sepan qué hacer con un costo oculto (etapa C).
 * Fuera de producción se prende con `COSTOS_SE_PUEDEN_OCULTAR=1`, para probar esas apps.
 */
export const costosSePuedenOcultar = (): boolean => process.env.NODE_ENV !== 'production' && process.env.COSTOS_SE_PUEDEN_OCULTAR === '1'

/**
 * Lo que la app necesita para no pintar columnas vacías, junto a los permisos de la sesión. Mientras nada se oculta no viaja, y sin el campo la
 * pantalla sigue como siempre: nunca lo deduce de la lista de permisos, donde la casilla todavía no existe.
 */
export const marcaDeCostos = (permisos: readonly string[]): { costosOcultos?: boolean } =>
  costosSePuedenOcultar() ? { costosOcultos: !permissionListGrants([...permisos], PERMISO_VER_COSTOS) } : {}

/**
 * Lo que cuesta algo o lo que se le gana, se llame como se llame la pantalla. Lista escrita y no un patrón: `costoPendiente` cuenta productos y
 * `serviceCosts` es de otra cosa. `tests/unit/architecture/costosClasificados.test.ts` falla si nace un nombre parecido sin clasificar.
 */
export const LLAVES_DE_COSTO: ReadonlySet<string> = new Set([
  // Producto, extra, insumo, receta y lote
  ...[
    'cost',
    'costo',
    'unitCost',
    'totalCost',
    'costPerUnit',
    'avgCostPerUnit',
    'baseUnitCost',
    'latestCostPerUnit',
    'rawMaterialCostPerUnit',
  ],
  ...[
    'recipeCost',
    'costPerServing',
    'costPerPortion',
    'storedCostPerPortion',
    'recipeCostPerPortion',
    'totalRecipeCost',
    'currentRecipeCost',
  ],
  ...['currentCost', 'calculatedCost', 'manualCost', 'purchaseCost', 'batchCost', 'costoUnitario', 'costoPorUnidad', 'costoPorPorcion'],
  ...['averageFoodCostPercentage', 'avgFoodCostPercentage', 'foodCostPercentage', 'targetFoodCostPercentage', 'targetMarkupPercentage'],
  ...['costPercentage', 'costPct', 'markup', 'markupPercentage'],
  // Entradas, salidas, merma y cambios de costo
  ...[
    'costImpact',
    'unitCostSnapshot',
    'totalCostImpact',
    'totalCostImpactPeriod',
    'valuedWasteCost',
    'costAmount',
    'costPesos',
    'unitCostPesos',
  ],
  ...[
    'oldCost',
    'newCost',
    'proposedNewCost',
    'costChange',
    'costDifference',
    'marginChange',
    'oldMargin',
    'newMargin',
    'costoAntes',
    'costoNuevo',
  ],
  ...['oldRecipeCost', 'newRecipeCost', 'estimatedNewRecipeCost', 'oldCostPerServing', 'newCostPerServing', 'costPerServingRemoved'],
  ...['oldCostPerUnit', 'newCostPerUnit', 'oldFoodCostPercentage', 'newFoodCostPercentage'],
  // Precio de compra y valor de lo que hay
  ...[
    'pricePerUnit',
    'estimatedCost',
    'costoSugeridoDeCompra',
    'remainingValue',
    'valeHoy',
    'stockValue',
    'totalCostValue',
    'potentialMargin',
  ],
  ...['cogsCredit', 'costCleared', 'stockCostCorrection', 'costs', 'foodCostPercentages', 'expectedCost', 'actualCost'],
  // Ganancia
  ...['margin', 'marginAmount', 'marginPercent', 'marginPercentage', 'marginPct', 'averageMargin', 'overallMargin', 'totalMargin'],
  ...['profit', 'profitMargin', 'grossProfit', 'totalProfit', 'averageProfitMargin', 'grossMarginPercent', 'totalGrossProfit'],
  ...['cogs', 'costoDeVentas', 'costoReal', 'costoEstimado', 'netSalesWithCost', 'ventasConCosto'],
])

/** Aquí un importe sin apellido (`total`, `unitPrice`) es de COMPRA. En las demás rutas es de venta o el precio de surtido de un traslado. */
const RUTAS_DE_COMPRA =
  /\/(purchase-orders|purchase-invoices|supplier-invoices|suppliers|supplier-pricing|supplier-recommendations|auto-reorder|batches|pricing-policy)(\/|$)/
export const IMPORTES_DE_COMPRA: ReadonlySet<string> = new Set([
  ...['total', 'subtotal', 'taxAmount', 'commission', 'unitPrice', 'amount', 'value', 'totalValue', 'totalAmount', 'currentValue'],
  ...['totalSpent', 'averageOrderValue', 'suggestedPrice', 'minimumPrice', 'orderTotal', 'effectivePrice', 'lastPrice'],
  ...['base', 'importe'], // `ivaPorTasa` de la orden: su base es lo que costó
  // «Cerrar lo que falta» y el cambio de IVA de la orden, en su vista previa y en la bitácora (Codex panel r2 #2)
  ...['totalAntes', 'totalDespues', 'subtotalDespues', 'impuestoDespues', 'importeAntes', 'importeDespues', 'totalAnterior', 'totalNuevo'],
])
/** Un renglón de la bitácora dice de qué es: el `total` de una orden de compra es lo que costó, en la ruta que sea. */
const ES_DE_COMPRA = /^(PurchaseOrder|Supplier)/
/** La factura del proveedor guarda los suyos en centavos, con cinco nombres (`invoiceMatchVerdict.ts`; Codex código r6 #2). */
const EN_CENTAVOS = /Cents$/
/** Ahí `total` es cuántos hay. */
const NO_ES_DINERO = new Set(['pagination', 'meta'])
/** Más hondo que cualquier respuesta nuestra; corta un objeto que se apunte a sí mismo. */
const HONDO = 40

const conMayusculas = (k: string): string => (k.includes('_') ? k.replace(/_([a-z])/g, (_, l: string) => l.toUpperCase()) : k)
const esObjeto = (v: object): v is Record<string, unknown> => {
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}
/** Un importe: número, Decimal o su texto. Una fecha, una bandera o un nombre no lo son. */
const esImporte = (v: unknown): boolean =>
  typeof v === 'number' ||
  (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) ||
  (typeof v === 'object' && v !== null && 'toFixed' in v)

/**
 * Las tres frases que el sistema anota solo al corregir un costo (`fifoBatch.service.ts`, `deudaConValor.ts`), palabra por palabra. Una nota que
 * escribió una persona se queda completa aunque empiece igual (Codex r4 #1). Si allá cambia una frase, truena `costosClasificados.test.ts`.
 */
const M = String.raw`-?\$-?[\d,]+(?:\.\d+)?`
export const MOTIVO_DEL_SISTEMA = new RegExp(
  `Corrección de costo: (?:lo que había valía ${M} y ahora vale ${M}` +
    `|al deshacer una producción se tomó de otro lote lo que valía ${M} y se había anotado en ${M}` +
    `|lo que salió sin existencia costó ${M}, no ${M})`,
  'g',
)
/** Lo que el asistente del panel dice antes de tocar un insumo (`action-preview.service.ts`). */
const VALOR_DEL_INSUMO = /^(\d+ receta\(s\) afectada\(s\)\.) Valor en inventario: \$-?[\d.]+$/
/** Un texto entero que armó el sistema con un costo adentro, sin él. Cualquier otro texto, tal cual. */
const sinSuCosto = (texto: string): string =>
  texto.startsWith('Corrección') && texto.replace(MOTIVO_DEL_SISTEMA, '') === ''
    ? 'Corrección de costo'
    : texto.replace(VALOR_DEL_INSUMO, '$1')

function recorrer(v: unknown, deCompra: boolean, bajoCosto: boolean, hondo: number): unknown {
  if (bajoCosto && esImporte(v)) return null
  if (typeof v === 'string') return sinSuCosto(v)
  if (typeof v !== 'object' || v === null || hondo > HONDO) return v
  const lista = Array.isArray(v)
  if (!lista && !esObjeto(v)) return v // Decimal y Date se quedan como están
  const compra = deCompra || (!lista && typeof v.entity === 'string' && ES_DE_COMPRA.test(v.entity))
  let copia: Record<string, unknown> | undefined
  for (const [k, x] of Object.entries(v)) {
    if (x === null || x === undefined) continue
    const llave = lista ? '' : conMayusculas(k)
    const tapado = NO_ES_DINERO.has(llave)
      ? x
      : recorrer(
          x,
          compra,
          bajoCosto || LLAVES_DE_COSTO.has(llave) || (compra && (IMPORTES_DE_COMPRA.has(llave) || EN_CENTAVOS.test(llave))),
          hondo + 1,
        )
    if (tapado !== x) (copia ??= (lista ? [...v] : { ...v }) as Record<string, unknown>)[k] = tapado
  }
  return copia ?? v
}

/**
 * La respuesta sin costos ni márgenes: el dato viaja como `null`, nunca como 0 (la pantalla lo pintaría como «no cuesta nada»). Si no había
 * nada que tapar devuelve el MISMO cuerpo: quien llama no pregunta por el permiso.
 */
export const taparCostos = <T>(cuerpo: T, ruta: string): T => recorrer(cuerpo, RUTAS_DE_COMPRA.test(ruta), false, 0) as T
