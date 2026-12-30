/**
 * «Ver costos y márgenes» (hz:e255fb63:D1): todo nombre de campo que suene a costo o ganancia está tapado o dicho aquí por qué no. Si truena:
 * ¿sale en una respuesta y dice lo que cuesta algo o lo que se le gana? A `LLAVES_DE_COSTO` (`src/lib/costosOcultos.ts`). ¿No? Aquí, con su razón.
 */
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { IMPORTES_DE_COMPRA, LLAVES_DE_COSTO, taparCostos } from '@/lib/costosOcultos'

const AJENAS: Record<string, string[]> = {
  'lo que Avoqado le paga al procesador, no lo que cuesta un producto (hz:20bf198f:D10)': [
    ...[
      'transactionCost',
      'TransactionCost',
      'transactionCostId',
      'refundTransactionCostId',
      'refundCostRequests',
      'costPending',
      'costPendingCount',
    ],
    ...['fixedCostPerTransaction', 'providerCostAmount', 'totalProviderCosts', 'providerCostRate', 'providerCostIncludesTax'],
    ...['providerCostStructureId', 'providerCostStructureSet', 'costStructure', 'costStructureId', 'costStructures', 'costStructureResult'],
    ...['costStructureCreated', 'skipCostStructure', 'missingCostMode', 'costCreatedCount', 'beforeCostJson', 'additionalFeaturesCost'],
    ...['avoqadoShareOfProviderMargin', 'avoqadoShareOfAggregatorMargin', 'avoqadoFromProviderMargin', 'avoqadoFromAggregatorMargin'],
    ...['pendientesDeCosto', 'costoSinCalcular', 'costoPendiente', 'skipNegativeCostObligation'],
  ],
  'cuenta, bandera, fecha o modo: no dice cuánto': [
    ...[
      'costingMethod',
      'fabricaConCostos',
      'cogsCreditQuantity',
      'includeCost',
      'incluirCosto',
      'costIncluded',
      'itemsWithoutCost',
      'costState',
    ],
    ...[
      'costSource',
      'uncostedCount',
      'costDrift',
      'costLastUpdatedAt',
      'costChanged',
      'profitabilityStatus',
      'sin_costo',
      'sinCosto',
      'conCosto',
      'costosOcultos',
      'costosSinUsar',
      'sinCostos',
    ],
  ],
  'venta, con su propio permiso': ['netProfit', 'uncostedAmount', 'serviceCosts', 'service_costs', 'profitCoefficient'],
  'precio de venta: el aumento de los productos en Rappi o Uber': ['markupPercent'],
  'otra cosa que se llama parecido': [
    'creditCost',
    'leftMarginChars',
    'marginX',
    'marginY',
    'shippingCost',
    'costaba',
    'Cost',
    'Costo',
    'Costos',
    'Coste',
  ],
  'lista u objeto: se tapa lo que trae dentro': ['profitAnalysis', 'productProfitability', 'topProfitableProducts', 'topCostModifiers'],
  'variable interna, no sale en una respuesta': [
    ...[
      'previewCostChange',
      'costoDeLoQueLlega',
      'costoDelLote',
      'costoDeCompra',
      'costoPorUnidadDelInsumo',
      'costoExacto',
      'costoVigente',
    ],
    ...[
      'sinCostoQueQueda',
      'rawMaterialForCost',
      'costDecimal',
      'costoVaciadoDe',
      'costos',
      'insumosConCostoNuevo',
      'costoDelInsumo',
      'traeCosto',
    ],
    ...['unroundedLineCosts', 'costSaving', 'costoBajo', 'salCosto', 'antesSinCosto', 'cogsCreditAfterReversal', 'salioConCosto'],
    ...['cantidadSinCosto', 'cantidadConCosto', 'veCostos'],
  ],
}
const ajenas = new Set(Object.values(AJENAS).flat())
/** Con su propio permiso, de Avoqado, o código que no contesta al personal. */
const FUERA =
  /^src\/services\/(superadmin|crm|billing|fiscal|master-catalog|onboarding|demo|support|launchCampaigns|pricing)\/|cost-management|accounting|token-budget/
const SUENA = /[Cc]ost(?!umer)|[Cc]osto|[Mm]argin|[Pp]rofit|[Mm]arkup|[Cc]ogs|COGS/
const conMayusculas = (k: string) => k.replace(/_([a-z])/g, (_, l: string) => l.toUpperCase())

function nombres(): Map<string, string> {
  const vistos = new Map<string, string>()
  const anotar = (k: string, donde: string) => {
    if (SUENA.test(k) && !LLAVES_DE_COSTO.has(conMayusculas(k)) && !ajenas.has(k) && !vistos.has(k)) vistos.set(k, donde)
  }
  for (const linea of readFileSync('prisma/schema.prisma', 'utf8').split('\n')) {
    const campo = /^ {2}(\w+)\s+(Decimal|Int|Float|Json)\b/.exec(linea)
    if (campo) anotar(campo[1], 'prisma/schema.prisma')
  }
  const archivos = execFileSync('git', ['ls-files', 'src/services', 'src/controllers', 'src/mcp/tools'], { encoding: 'utf8' })
  for (const f of archivos.split('\n').filter(x => x.endsWith('.ts') && !FUERA.test(x)))
    for (const m of readFileSync(f, 'utf8').matchAll(/\b([a-zA-Z_]\w*)\??:/g)) anotar(m[1], f)
  return vistos
}

it('ningún campo que suene a costo o ganancia queda sin clasificar', () => {
  expect([...nombres()].map(([k, f]) => `${k} (${f})`)).toEqual([])
})

/** Las frases con un costo que arma el sistema se limpian palabra por palabra: si alguien cambia una, aquí truena. */
it('🔴 cada frase del sistema que dice un costo sale sin él', () => {
  const frases = (archivo: string, patron: RegExp) =>
    [...readFileSync(archivo, 'utf8').matchAll(patron)].map(([, f]) => f.replace(/\$?\$\{[^}]*\}/g, '$1,016.00'))
  const motivos = [
    ...frases('src/services/dashboard/fifoBatch.service.ts', /`(Corrección de costo:[^`]*)`/g),
    ...frases('src/services/inventory/deudaConValor.ts', /`(Corrección de costo:[^`]*)`/g),
  ]
  expect(motivos).toHaveLength(4)
  for (const reason of motivos) expect(taparCostos({ reason }, '')).toEqual({ reason: 'Corrección de costo' })
  const enOtroLado = execFileSync('git', ['grep', '-lF', '`Corrección de costo:', '--', 'src'], { encoding: 'utf8' }).trim().split('\n')
  expect(enOtroLado.filter(f => f !== 'src/lib/costosOcultos.ts').sort()).toEqual([
    'src/services/dashboard/fifoBatch.service.ts',
    'src/services/inventory/deudaConValor.ts',
  ])

  const [details] = [
    ...readFileSync('src/services/dashboard/chatbot-actions/action-preview.service.ts', 'utf8').matchAll(/details: `([^`]*)`/g),
  ].map(([, f]) => f.replace('${recipeCount}', '3').replace('${stockValue.toFixed(2)}', '1016.00'))
  expect(taparCostos({ impact: { details, stockValue: 1016 } }, '')).toEqual({
    impact: { details: '3 receta(s) afectada(s).', stockValue: null },
  })
})

/** En las rutas de compra que no piden la casilla, un importe con otro apellido (`totalAntes`) no «suena» a costo y se escaparía. */
it('🔴 todo importe que contestan las compras está tapado, o se dice aquí qué es', () => {
  const NO_ES_DINERO = [
    ...[
      'taxId',
      'taxRate',
      'taxRateAnterior',
      'taxRateNuevo',
      'totalDeOrdenes',
      'totalLabels',
      'totalReceived',
      'priceMissing',
      'valuedAtLineRate',
    ],
    ...['liveRemainingTotal', 'receivedTotal', 'retainedRemainingTotal', 'priceScore', 'priceWeight', 'totalScore'],
    'valorPagado', // interno: corrige la deuda
    ...['pricing', 'pricingId', 'replacesPricingId', 'price', 'precio'], // `price`: de venta en la etiqueta (D11 aparte), o una huella interna; `precio`: `set_supplier_price` la pide
  ]
  const archivos = ['purchaseOrder', 'purchaseOrderOnOrder', 'purchaseOrderWorkflow', 'supplier']
  const sueltos = archivos.flatMap(f =>
    [...readFileSync(`src/services/dashboard/${f}.service.ts`, 'utf8').matchAll(/\b(\w+)\??:\s/g)]
      .map(m => m[1])
      .filter(k => /^[a-z]/.test(k) && /total|importe|amount|pric|preci|impuesto|tax|monto|gasto|valor|value|subtotal/i.test(k))
      .filter(k => !IMPORTES_DE_COMPRA.has(k) && !LLAVES_DE_COSTO.has(k) && !NO_ES_DINERO.includes(k)),
  )
  expect([...new Set(sueltos)]).toEqual([])
})
