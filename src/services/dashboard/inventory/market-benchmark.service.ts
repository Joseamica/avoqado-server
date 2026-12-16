/**
 * Market Benchmark — AI-assisted price exploration.
 *
 * Flow:
 *  1. Resolve the venue's coordinates (Venue.latitude/longitude or geocoded address)
 *  2. Decide what kind of place sells this product (food businesses: always restaurants)
 *  3. Google Places Nearby Search → places of that kind in a 1km radius
 *  4. OpenAI: given product name + competitor names (never our price or cost), estimate market median + confidence
 *  5. In-memory cache (24h TTL) keyed by (venueId, productId) — keeps API costs honest
 *
 * IMPORTANT: This is advisory ONLY. We never auto-apply a benchmark to a real
 * product price; the dashboard surfaces the estimate with a "verify before
 * applying" disclaimer.
 */

import OpenAI from 'openai'
import { TokenQueryType, VenueType } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import AppError, { NotFoundError } from '../../../errors/AppError'
import logger from '../../../config/logger'
import { categoryOfVenueType } from '../../../utils/venueTypeCategory'
import tokenBudgetService from '../token-budget.service'

/** Conservative pre-flight estimate so we don't run the API when the budget
 * can't cover it. Actual usage is reported back via `recordTokenUsage`. */
const ESTIMATED_TOKENS_PER_BENCHMARK = 1500

// ---- Types ---------------------------------------------------------------

export interface MarketBenchmarkResult {
  productId: string
  productName: string
  currency: string | null
  /** Number of nearby venues considered */
  comparablesFound: number
  /** Subset of nearby venue names that informed the estimate */
  comparableVenues: string[]
  /** Best-guess median in the venue's currency, or null if no usable signal */
  medianEstimate: number | null
  /** Conservative low/high range */
  rangeLow: number | null
  rangeHigh: number | null
  /** How confident the model is in the estimate */
  confidence: 'low' | 'medium' | 'high'
  /** One short sentence the dashboard can show to the user */
  reasoning: string
  /** Wall-clock when this was generated (for staleness display) */
  generatedAt: string
  /** True if served from cache, false if freshly computed */
  cached: boolean
}

// ---- In-memory cache (no Redis available) -------------------------------

interface CacheEntry {
  value: MarketBenchmarkResult
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
const CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24h

function cacheKey(venueId: string, productId: string) {
  return `${venueId}:${productId}`
}

function readCache(venueId: string, productId: string): MarketBenchmarkResult | null {
  const entry = cache.get(cacheKey(venueId, productId))
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    cache.delete(cacheKey(venueId, productId))
    return null
  }
  return { ...entry.value, cached: true }
}

function writeCache(venueId: string, productId: string, value: MarketBenchmarkResult) {
  cache.set(cacheKey(venueId, productId), { value, expiresAt: Date.now() + CACHE_TTL_MS })
}

// ---- Contra quién se compara ----------------------------------------------

/**
 * Tipos de lugar de Google (Nearby Search legacy, tabla 1) contra los que se compara un producto, y cómo se
 * nombran en el encargo. Se elige por PRODUCTO y no sólo por giro: un gimnasio vende cappuccinos y un salón,
 * shampoo. `Product.type` no sirve para decidirlo: la tablet da de alta todo como comida.
 */
const TIPOS_DE_LUGAR = {
  restaurant: 'restaurantes/cafés',
  bar: 'bares',
  night_club: 'antros',
  clothing_store: 'tiendas de ropa',
  shoe_store: 'zapaterías',
  jewelry_store: 'joyerías',
  electronics_store: 'tiendas de electrónica y celulares',
  furniture_store: 'mueblerías',
  home_goods_store: 'tiendas para el hogar',
  hardware_store: 'ferreterías',
  book_store: 'librerías y papelerías',
  pet_store: 'tiendas de mascotas',
  bicycle_store: 'tiendas de bicicletas',
  florist: 'florerías',
  liquor_store: 'vinaterías',
  convenience_store: 'tiendas de conveniencia',
  supermarket: 'supermercados',
  department_store: 'tiendas departamentales',
  pharmacy: 'farmacias',
  hair_care: 'salones de belleza y barberías',
  beauty_salon: 'estéticas y tiendas de belleza',
  spa: 'spas',
  gym: 'gimnasios y estudios de ejercicio',
  doctor: 'consultorios médicos',
  dentist: 'dentistas',
  physiotherapist: 'fisioterapeutas',
  veterinary_care: 'veterinarias',
  car_repair: 'talleres mecánicos',
  car_wash: 'autolavados',
  laundry: 'lavanderías y tintorerías',
  lodging: 'hoteles',
  movie_theater: 'cines',
  bowling_alley: 'boliches',
  amusement_park: 'centros de entretenimiento',
} as const

type TipoDeLugar = keyof typeof TIPOS_DE_LUGAR

/** Con menos no se propone precio. El propio negocio también sale en el mapa, así que 3 son al menos otros dos. */
const MIN_COMPARABLES = 3

function buildPlaceTypePrompt(opts: { venueType: VenueType; productName: string; category: string | null }): string {
  return `Un negocio quiere comparar el precio de un producto o servicio con el de otros lugares que venden lo mismo.

NEGOCIO (giro): ${opts.venueType}
PRODUCTO: "${opts.productName}"
CATEGORÍA: ${opts.category ?? 'Sin categoría'}

TIPOS DE LUGAR:
${Object.entries(TIPOS_DE_LUGAR)
  .map(([tipo, nombre]) => `- ${tipo}: ${nombre}`)
  .join('\n')}

¿En qué tipo de lugar compraría un cliente normalmente este producto?
- Lo que se hace o se consume ahí mismo (una clase, un corte, una botella en un antro, palomitas en un cine) se
  compara con lugares del mismo giro del negocio.
- Lo que el cliente se lleva a su casa (ropa, cosméticos, accesorios, abarrotes) se compara con la tienda donde
  normalmente se compra, que puede ser de otro giro.
- La comida y las bebidas preparadas (café, licuados, shakes, jugos) que vende un gimnasio, un estudio, un salón
  o un spa se comparan con "restaurant".
- Si ningún tipo de la lista lo vende, o el nombre no dice qué es y el giro tampoco ayuda, responde null.

Responde SOLO con JSON válido: { "tipo": "<un tipo de la lista>" | null }`
}

// ---- Google Places --------------------------------------------------------

interface NearbyVenue {
  name: string
  rating: number | null
  userRatingsTotal: number | null
  types: string[]
}

async function fetchNearbyVenues(lat: number, lng: number, tipo: TipoDeLugar, radiusMeters = 1000): Promise<NearbyVenue[]> {
  const apiKey = process.env.GOOGLE_GEOLOCATION_API_KEY
  if (!apiKey) {
    throw new AppError('GOOGLE_GEOLOCATION_API_KEY is not configured', 500)
  }

  const url = new URL('https://maps.googleapis.com/maps/api/place/nearbysearch/json')
  url.searchParams.set('location', `${lat},${lng}`)
  url.searchParams.set('radius', String(radiusMeters))
  url.searchParams.set('type', tipo)
  url.searchParams.set('key', apiKey)

  const res = await fetch(url.toString())
  if (!res.ok) {
    throw new AppError(`Google Places error: ${res.status}`, 502)
  }
  const data = (await res.json()) as { status?: string; results?: any[]; error_message?: string }
  if (data.status && !['OK', 'ZERO_RESULTS'].includes(data.status)) {
    throw new AppError(`Google Places returned ${data.status}: ${data.error_message ?? ''}`, 502)
  }

  const results = data.results ?? []
  return results
    .filter(r => r.business_status === 'OPERATIONAL')
    .slice(0, 15) // OpenAI doesn't need 60 names; 15 is enough signal
    .map(r => ({
      name: String(r.name ?? ''),
      rating: typeof r.rating === 'number' ? r.rating : null,
      userRatingsTotal: typeof r.user_ratings_total === 'number' ? r.user_ratings_total : null,
      types: Array.isArray(r.types) ? r.types : [],
    }))
}

// ---- Geocoding (fallback when lat/lng are missing) -----------------------

async function geocode(address: string): Promise<{ lat: number; lng: number } | null> {
  const apiKey = process.env.GOOGLE_GEOLOCATION_API_KEY
  if (!apiKey) return null

  const url = new URL('https://maps.googleapis.com/maps/api/geocode/json')
  url.searchParams.set('address', address)
  url.searchParams.set('key', apiKey)

  const res = await fetch(url.toString())
  if (!res.ok) return null
  const data = (await res.json()) as { results?: Array<{ geometry?: { location?: { lat: number; lng: number } } }> }
  const loc = data.results?.[0]?.geometry?.location
  return loc ? { lat: loc.lat, lng: loc.lng } : null
}

// ---- OpenAI estimate ------------------------------------------------------

interface OpenAIEstimate {
  medianEstimate: number | null
  rangeLow: number | null
  rangeHigh: number | null
  confidence: 'low' | 'medium' | 'high'
  reasoning: string
}

/** 🔴 Sin el precio ni el costo del negocio: con ellos a la vista, la IA los repite como si fueran el mercado. */
function buildPrompt(opts: {
  tipo: TipoDeLugar
  productName: string
  category: string | null
  currency: string
  city: string | null
  nearby: NearbyVenue[]
}): string {
  const compList = opts.nearby
    .map((v, i) => `${i + 1}. ${v.name}${v.rating ? ` (${v.rating}★ · ${v.userRatingsTotal ?? 0} reseñas)` : ''}`)
    .join('\n')

  return `Eres un analista de precios para ${opts.tipo === 'restaurant' ? 'restaurantes' : TIPOS_DE_LUGAR[opts.tipo]} en ${opts.city ?? 'México'}.

PRODUCTO A EVALUAR:
- Nombre: "${opts.productName}"
- Categoría: ${opts.category ?? 'Sin categoría'}
- Moneda: ${opts.currency}

LUGARES CERCANOS (a 1km, ${TIPOS_DE_LUGAR[opts.tipo]}):
${compList}

TAREA:
Estima la mediana de lo que paga HOY el cliente final por este producto en ${TIPOS_DE_LUGAR[opts.tipo]} como los de la
lista, impuestos incluidos. Es lo que cobra ese tipo de lugar por servirlo o venderlo ahí, no el de una tienda, ni el
de mayoreo, ni el de hace años: por ejemplo, una botella en un antro cuesta varias veces más que en
una vinatería. Si el producto es muy específico ("Doradita Keto Cacao") y no hay equivalente claro, indica confianza baja.

Reglas:
- NUNCA inventes precios específicos de lugares específicos. Solo estima una mediana de mercado.
- Si la zona es premium (Polanco, Lomas, Roma, Condesa), considera precios más altos.
- "rangeLow" y "rangeHigh" deben representar el percentil 25 y 75 estimados.
- "confidence" = "medium" solo si el producto es estándar ("Cappuccino", "Corte de dama"); si no, "low".

Responde SOLO con JSON válido en este formato exacto:
{
  "medianEstimate": <number o null si no es estimable>,
  "rangeLow": <number o null>,
  "rangeHigh": <number o null>,
  "confidence": "low" | "medium",
  "reasoning": "<una sola oración explicando la base del estimado, en español>"
}`
}

/**
 * El tipo de lugar lo elige el modelo barato. El precio no: medido el 16-dic, gpt-4o-mini daba la botella de un antro a
 * precio de vinatería (1,200 contra unos 3,500) y gpt-4.1 acertó las tres veces.
 */
type Modelo = 'gpt-4o-mini' | 'gpt-4.1'

async function askOpenAI(
  prompt: string,
  model: Modelo,
): Promise<{
  parsed: any
  promptTokens: number
  completionTokens: number
}> {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) throw new AppError('OPENAI_API_KEY is not configured', 500)

  const openai = new OpenAI({ apiKey })

  const completion = await openai.chat.completions.create({
    model,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'Devuelves SOLO JSON válido en el esquema solicitado.' },
      { role: 'user', content: prompt },
    ],
  })

  const raw = completion.choices[0]?.message?.content ?? '{}'
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new AppError('OpenAI returned non-JSON response', 502)
  }

  return {
    parsed,
    promptTokens: completion.usage?.prompt_tokens ?? 0,
    completionTokens: completion.usage?.completion_tokens ?? 0,
  }
}

function toEstimate(parsed: any): OpenAIEstimate {
  return {
    medianEstimate: typeof parsed.medianEstimate === 'number' ? parsed.medianEstimate : null,
    rangeLow: typeof parsed.rangeLow === 'number' ? parsed.rangeLow : null,
    rangeHigh: typeof parsed.rangeHigh === 'number' ? parsed.rangeHigh : null,
    // Nunca «high»: la IA ve los nombres de los lugares, no sus precios.
    confidence: ['medium', 'high'].includes(parsed.confidence) ? 'medium' : 'low',
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : 'Sin contexto disponible.',
  }
}

// ---- Public entry point --------------------------------------------------

export async function getMarketBenchmark(
  venueId: string,
  productId: string,
  options: { userId?: string; skipBudget?: boolean } = {},
): Promise<MarketBenchmarkResult> {
  // 1. Cache check — cached results don't consume tokens (already paid for)
  const cached = readCache(venueId, productId)
  if (cached) return cached

  // 2. Token budget pre-flight: soft-limit (matches chatbot behavior).
  // We don't block but we do surface the overage warning back to the caller
  // through the recorded usage so the UI can warn the user.
  if (!options.skipBudget) {
    await tokenBudgetService.checkTokensAvailable(venueId, ESTIMATED_TOKENS_PER_BENCHMARK)
  }

  // 3. Load product + venue context
  const product = await prisma.product.findFirst({
    where: { id: productId, venueId },
    select: {
      id: true,
      name: true,
      category: { select: { name: true } },
      venue: {
        select: {
          type: true,
          currency: true,
          city: true,
          address: true,
          latitude: true,
          longitude: true,
        },
      },
    },
  })

  if (!product) throw new NotFoundError('Producto no encontrado en esta sucursal')

  // 3. Resolve coordinates
  let lat = product.venue.latitude?.toNumber() ?? null
  let lng = product.venue.longitude?.toNumber() ?? null

  if (lat === null || lng === null) {
    if (!product.venue.address) {
      throw new AppError('No se puede analizar el mercado: la sucursal no tiene coordenadas ni dirección configurada.', 422)
    }
    const geocoded = await geocode(product.venue.address)
    if (!geocoded) {
      throw new AppError('No se pudo geocodificar la dirección de la sucursal', 422)
    }
    lat = geocoded.lat
    lng = geocoded.lng
  }

  // 4. ¿Qué tipo de lugar vende esto? Los giros de comida van directo a restaurantes.
  let promptTokens = 0
  let completionTokens = 0
  const ask = async (prompt: string, model: Modelo) => {
    const answer = await askOpenAI(prompt, model)
    promptTokens += answer.promptTokens
    completionTokens += answer.completionTokens
    return answer.parsed
  }

  const category = product.category?.name ?? null
  let tipo: TipoDeLugar | null = 'restaurant'
  let nearby: NearbyVenue[] = []
  let estimate: OpenAIEstimate = {
    medianEstimate: null,
    rangeLow: null,
    rangeHigh: null,
    confidence: 'low',
    reasoning: 'No hay suficientes negocios cercanos que vendan algo parecido para comparar.',
  }
  try {
    const vendeComida = categoryOfVenueType(product.venue.type) === 'FOOD_SERVICE' || product.venue.type === 'HOTEL_RESTAURANT'
    if (!vendeComida) {
      const answer = await ask(buildPlaceTypePrompt({ venueType: product.venue.type, productName: product.name, category }), 'gpt-4o-mini')
      tipo =
        typeof answer?.tipo === 'string' && Object.prototype.hasOwnProperty.call(TIPOS_DE_LUGAR, answer.tipo)
          ? (answer.tipo as TipoDeLugar)
          : null
    }

    // 5. Find competitors and ask for the estimate. Con muy pocos parecidos cerca no se inventa un precio.
    if (tipo) nearby = await fetchNearbyVenues(lat, lng, tipo)
    logger.info('[MARKET_BENCHMARK] competitors found', {
      venueId,
      productId,
      placeType: tipo,
      count: nearby.length,
    })

    if (tipo && nearby.length >= MIN_COMPARABLES) {
      estimate = toEstimate(
        await ask(
          buildPrompt({
            tipo,
            productName: product.name,
            category,
            currency: product.venue.currency,
            city: product.venue.city,
            nearby,
          }),
          'gpt-4.1',
        ),
      )
    }
  } finally {
    // 6. Record actual token usage, también si algo falló a la mitad: ya se gastaron. 🔴 UNA sola vez por análisis:
    // cada registro puede disparar una recarga automática con cargo. Best-effort: si falla, no bloquea el resultado.
    if (!options.skipBudget && (promptTokens > 0 || completionTokens > 0)) {
      try {
        await tokenBudgetService.recordTokenUsage({
          venueId,
          userId: options.userId ?? 'system',
          promptTokens,
          completionTokens,
          queryType: TokenQueryType.COMPLEX_SINGLE,
        })
      } catch (err) {
        logger.warn('[MARKET_BENCHMARK] failed to record token usage', { venueId, productId, error: err })
      }
    }
  }

  // 7. Build result + cache
  const result: MarketBenchmarkResult = {
    productId: product.id,
    productName: product.name,
    currency: product.venue.currency,
    comparablesFound: nearby.length,
    comparableVenues: nearby.slice(0, 8).map(n => n.name),
    medianEstimate: estimate.medianEstimate,
    rangeLow: estimate.rangeLow,
    rangeHigh: estimate.rangeHigh,
    confidence: estimate.confidence,
    reasoning: estimate.reasoning,
    generatedAt: new Date().toISOString(),
    cached: false,
  }
  writeCache(venueId, productId, result)
  return result
}

// ---- Bulk benchmark ------------------------------------------------------

export interface BulkBenchmarkResult {
  results: Array<MarketBenchmarkResult | { productId: string; error: string }>
  tokensAvailableBefore: number
  tokensAvailableAfter: number
  productsProcessed: number
  productsFailed: number
  warning?: string
}

const BULK_MAX_PRODUCTS = 50

/**
 * Run benchmarks for multiple products serially. Soft-limit token usage —
 * matches the chatbot pattern: continues even when in overage, but reports
 * remaining tokens so the UI can warn the user.
 */
export async function getBulkMarketBenchmark(
  venueId: string,
  productIds: string[],
  options: { userId?: string } = {},
): Promise<BulkBenchmarkResult> {
  if (productIds.length === 0) {
    throw new AppError('Lista de productos vacía', 400)
  }
  if (productIds.length > BULK_MAX_PRODUCTS) {
    throw new AppError(`Máximo ${BULK_MAX_PRODUCTS} productos por análisis bulk`, 400)
  }

  const budgetBefore = await tokenBudgetService.getBudgetStatus(venueId)
  const results: BulkBenchmarkResult['results'] = []
  let processed = 0
  let failed = 0

  for (const productId of productIds) {
    try {
      const result = await getMarketBenchmark(venueId, productId, options)
      results.push(result)
      processed += 1
    } catch (err: any) {
      logger.warn('[BULK_MARKET_BENCHMARK] product failed', { productId, error: err?.message })
      results.push({ productId, error: err?.message ?? 'Error desconocido' })
      failed += 1
    }
  }

  const budgetAfter = await tokenBudgetService.getBudgetStatus(venueId)
  return {
    results,
    tokensAvailableBefore: budgetBefore.totalAvailable,
    tokensAvailableAfter: budgetAfter.totalAvailable,
    productsProcessed: processed,
    productsFailed: failed,
    warning: budgetAfter.warning,
  }
}

// ---- Test helpers --------------------------------------------------------

/** Test-only: reset the in-memory cache between unit tests. */
export function __resetBenchmarkCacheForTests() {
  cache.clear()
}
