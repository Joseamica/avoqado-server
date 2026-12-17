/**
 * Planes libres C6b (Astra 3, opción D; Parada 6): el dinero que Stripe ya cobró, contra los días que pagaron los PREPAGO.
 *
 * Stripe renueva, reintenta y cobra cambios hechos en su panel sin pasar por Avoqado, y cancelar una suscripción no devuelve lo
 * cobrado. Esta revisión, repetible, compara las facturas PAGADAS de todos los perfiles de Stripe del negocio con la UNIÓN de los días
 * pagados por sus PREPAGO (r24 #1) y, donde las dos cobran lo mismo, abre un caso de dinero `PREPAGO_Y_STRIPE_COBRAN_LO_MISMO`: una
 * persona coteja en Stripe cuánto se cobró de cada renglón antes de devolver. Línea 2 de la regla de dinero: no cambia `finPagado`,
 * ni Confirmar, ni el procesamiento de avisos de Stripe (queda como en B), y nunca escribe en Stripe.
 *
 * Un caso por factura y tramo nuevo (r21 #2): llave `prepago-encime:<factura>:<k>`, `k` = los casos que ya tiene la factura + 1, y
 * cada caso guarda, renglón por renglón, los tramos que cubre (instantes exactos). Lo ya cubierto no vuelve a contar; sólo lo nuevo
 * abre otro. Nada lo cierra solo. Sin evidencia, la misma bandeja: un renglón «Falta evidencia», `sin-revisar` o `sin-perfil`.
 *
 * El turno (Codex C r1 #4, r3 #5): un PREPAGO sigue en turno, sin tope de días, hasta que una vuelta que empezó después de su corte
 * (120 días tras su fin) termina completa. Si las lecturas siguen fallando, sigue en turno: su caso «sin revisar» nace a los 3 días de
 * falla y el listado sigue acotado por `LOTE_DE_CONCILIACION`. Una revisión de más de `PAGINAS_POR_CORRIDA` páginas se reparte en
 * varias corridas y se sella con la hora en que EMPEZÓ (Codex C r2 #3): la que empezó antes del corte no cuenta como después de él,
 * aunque termine después, porque sus primeras páginas se leyeron antes.
 *
 * Límite (extremadamente raro, estimado): una factura vieja pagada a mano más de 120 días después de que terminó el prepago no se revisa.
 */
import { Prisma } from '@prisma/client'
import type Stripe from 'stripe'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { getCustomerInvoices, stripe } from '@/services/stripe.service'
import { catalogoDeCobro, inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { clasificarSuscripcion, type CatalogoDeCobro } from '@/services/access/obligacionesDeCobro'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { isBasicPlanDefinition } from '@/services/launchCampaigns/basicPlanAccess'
import { finDelSegundoDeLaFrontera } from '@/services/launchCampaigns/hybridPlanCatchUp'
import { fromStripeAmount } from '@/services/payments/providers/money'

export const CATEGORIA_PREPAGO_ENCIME = 'PREPAGO_Y_STRIPE_COBRAN_LO_MISMO'
/** Contratos por corrida del trabajo. */
export const LOTE_DE_CONCILIACION = 20
/** El corte: lo pagado hasta 120 días después del fin del prepago se revisa (el «Límite» de arriba). */
export const CORTE_DIAS = 120
/** Sin revisar completo más de esto: `prepago-encime:sin-revisar:<contrato>:r<revisión>:<desde>`. */
export const DIAS_SIN_REVISAR = 3
/**
 * Páginas de facturas por corrida y por contrato (r19 #3): el resto sigue en la corrida siguiente, desde su cursor
 * `<inicio ISO>|<cliente>/<factura>` (el inicio es el de la vuelta, Codex C r2 #3).
 */
export const PAGINAS_POR_CORRIDA = 10
/** `getCustomerInvoices` pide una de más: 99 + 1 = las 100 que da Stripe. */
const POR_PAGINA = 99
/** Las facturas desde un ciclo anual antes de que empiece el prepago. */
const DIAS_DE_FACTURAS_ANTES = 400
const PAGINAS_DE_RENGLONES = 10
const TOPE_PREPAGOS = 500
const TOPE_CASOS_POR_FACTURA = 100
const DIA = 86_400_000

/** `[inicio, fin)` en milisegundos: semiabierto, como el `period` de Stripe. */
type Tramo = [number, number]

export function unirTramos(tramos: Tramo[]): Tramo[] {
  const salida: Tramo[] = []
  for (const [a, b] of tramos.filter(([x, y]) => y > x).sort((x, y) => x[0] - y[0])) {
    const ultimo = salida[salida.length - 1]
    if (ultimo && a <= ultimo[1]) ultimo[1] = Math.max(ultimo[1], b)
    else salida.push([a, b])
  }
  return salida
}

const cruzar = (t: Tramo, union: Tramo[]): Tramo[] =>
  union.map(([a, b]): Tramo => [Math.max(a, t[0]), Math.min(b, t[1])]).filter(([a, b]) => b > a)

export function restarTramos(tramos: Tramo[], quitar: Tramo[]): Tramo[] {
  let quedan = tramos
  for (const [qa, qb] of quitar)
    quedan = quedan.flatMap(([a, b]): Tramo[] => [[a, Math.min(b, qa)] as Tramo, [Math.max(a, qb), b] as Tramo].filter(([x, y]) => y > x))
  return quedan
}

const iso = (ms: number) => new Date(ms).toISOString()
const aIso = (t: Tramo) => [iso(t[0]), iso(t[1])]
const idDe = (x: string | { id: string } | null | undefined): string | null => (typeof x === 'string' ? x : (x?.id ?? null))

// ─── 1. Los días que pagaron los prepagos del negocio, juntos ───────────────────────────────────────────────────────────────

interface ContratoPagado {
  id: string
  planId: string
  featureCodes: string[]
  tramo: Tramo
}

interface DiasPagados {
  /** La unión de los tramos pagados de todos los PREPAGO (r22 #1: con o sin concesiones). */
  plan: Tramo[]
  /** Por función, la unión de sus concesiones no revocadas, sin los días de gracia. */
  porFuncion: Map<string, Tramo[]>
  contratos: ContratoPagado[]
}

/**
 * Sólo PREPAGO. Su fin efectivo es el menor entre `endsAt` y `endedAt` (r23 #1). Un contrato cuyo depósito `PLAN` quedó en 0 de
 * `aplicadoCents` no aporta días (r25 #2); uno sin depósito sí.
 */
async function diasPagados(venueId: string): Promise<DiasPagados> {
  const filas = await prisma.contratoLocal.findMany({
    where: { venueId, tipo: 'PREPAGO' },
    select: {
      id: true,
      planId: true,
      featureCodes: true,
      startsAt: true,
      endsAt: true,
      endedAt: true,
      grants: { where: { revokedAt: null }, select: { featureCode: true, startsAt: true, endsAt: true }, take: 200 },
    },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: TOPE_PREPAGOS + 1,
  })
  if (filas.length > TOPE_PREPAGOS) throw new Error('conciliar-prepagos: el negocio tiene más prepagos de los que se leen')
  const avisos = filas.length
    ? await prisma.intentoDePago.findMany({
        where: { venueId, contratoId: { in: filas.map(f => f.id) } },
        select: { contratoId: true, deposito: { select: { destino: true, aplicadoCents: true } } },
        take: filas.length,
      })
    : []
  const devueltos = new Set(
    avisos.filter(a => a.deposito?.destino === 'PLAN' && a.deposito.aplicadoCents === 0).map(a => a.contratoId as string),
  )

  const contratos: ContratoPagado[] = []
  const concesiones = new Map<string, Tramo[]>()
  for (const f of filas) {
    if (devueltos.has(f.id)) continue
    const fin = Math.min(f.endsAt.getTime(), f.endedAt?.getTime() ?? Infinity)
    if (fin <= f.startsAt.getTime()) continue
    contratos.push({ id: f.id, planId: f.planId, featureCodes: f.featureCodes, tramo: [f.startsAt.getTime(), fin] })
    for (const g of f.grants) {
      const t: Tramo = [g.startsAt.getTime(), Math.min(g.endsAt.getTime(), fin)]
      if (t[1] > t[0]) concesiones.set(g.featureCode, [...(concesiones.get(g.featureCode) ?? []), t])
    }
  }
  return {
    plan: unirTramos(contratos.map(c => [...c.tramo] as Tramo)),
    porFuncion: new Map([...concesiones].map(([codigo, tramos]) => [codigo, unirTramos(tramos)])),
    contratos,
  }
}

// ─── 3. Lo que cobró cada renglón en SU periodo ──────────────────────────────────────────────────────────────────────────

type Clase = { tipo: 'PLAN' } | { tipo: 'FUNCION'; funciones: string[] } | { tipo: 'SIN_EVIDENCIA'; falta: string } | { tipo: 'AJENO' }

const sinEvidencia = (falta: string): Clase => ({ tipo: 'SIN_EVIDENCIA', falta })

interface ContratoHibrido {
  id: string
  stripeItemId: string
  publicationId: string
  planTier: string | null
  planId: string | null
  pendingFeatureCodes: unknown
  pendingEffectiveAt: Date | null
  publication: { definition: unknown }
}
interface CompraHibrida {
  initialInvoiceId: string | null
  quote: unknown
  contracts: ContratoHibrido[]
}

/** Lo que se lee una vez por pasada: el catálogo y las compras híbridas por suscripción. */
interface Lecturas {
  venueId: string
  catalogo: CatalogoDeCobro | null
  compras: Map<string, CompraHibrida | null>
}

async function compraDe(l: Lecturas, subscriptionId: string): Promise<CompraHibrida | null> {
  if (!l.compras.has(subscriptionId))
    l.compras.set(
      subscriptionId,
      await prisma.hybridPurchase.findFirst({
        where: { venueId: l.venueId, stripeSubscriptionId: subscriptionId },
        select: {
          initialInvoiceId: true,
          quote: true,
          contracts: {
            take: 9,
            orderBy: { id: 'asc' },
            select: {
              id: true,
              stripeItemId: true,
              publicationId: true,
              planTier: true,
              planId: true,
              pendingFeatureCodes: true,
              pendingEffectiveAt: true,
              // r24 #2: el Básico anterior con la marca con que B lo reconoce, sin `endedAt: null` (aquí ya puede estar cancelado).
              publication: { select: { definition: true } },
            },
          },
        },
      }),
    )
  return l.compras.get(subscriptionId) ?? null
}

/** El renglón de una compra híbrida: la composición del periodo; si falta, la selección de ese periodo (lecturas de la entrega). */
async function claseHibrida(compra: CompraHibrida, factura: Stripe.Invoice, renglon: Stripe.InvoiceLineItem): Promise<Clase> {
  const itemId = renglon.parent?.subscription_item_details?.subscription_item
  if (!itemId) return sinEvidencia('el renglón no es de un contrato de la compra')
  const periodo = await prisma.hybridPaymentPeriod.findUnique({
    where: { stripeInvoiceId: factura.id as string },
    select: { composition: true },
  })
  const entrada = ((periodo?.composition ?? []) as Array<{ contractId: string; itemId: string; featureCodes: string[] }>).find(
    c => c.itemId === itemId,
  )
  const contrato = compra.contracts.find(c => (entrada ? c.id === entrada.contractId : c.stripeItemId === itemId))
  if (!contrato) return sinEvidencia('el renglón no es de un contrato de la compra')
  if (contrato.planTier || contrato.planId || isBasicPlanDefinition(contrato.publication.definition)) return { tipo: 'PLAN' }
  if (entrada) return { tipo: 'FUNCION', funciones: entrada.featureCodes }

  const inicio = new Date(renglon.period.start * 1000)
  if (contrato.pendingEffectiveAt && contrato.pendingEffectiveAt <= inicio && Array.isArray(contrato.pendingFeatureCodes))
    return { tipo: 'FUNCION', funciones: contrato.pendingFeatureCodes as string[] }
  const historial = await prisma.hybridContractSelection.findFirst({
    where: { contractId: contrato.id, effectiveAt: { lt: finDelSegundoDeLaFrontera(inicio) } },
    orderBy: { effectiveAt: 'desc' },
    select: { featureCodes: true },
  })
  if (historial) return { tipo: 'FUNCION', funciones: historial.featureCodes }
  if (factura.id === compra.initialInvoiceId) {
    const linea = (compra.quote as { lines?: Array<{ publicationId: string; featureCodes: string[] }> } | null)?.lines?.find(
      x => x.publicationId === contrato.publicationId,
    )
    if (linea) return { tipo: 'FUNCION', funciones: linea.featureCodes }
  }
  return sinEvidencia('sin composición ni selección del periodo')
}

/** El renglón de una suscripción clásica: `clasificarSuscripcion` de B con el catálogo de cobro. */
async function claseClasica(l: Lecturas, renglon: Stripe.InvoiceLineItem): Promise<Clase> {
  const precio = renglon.pricing?.price_details
  if (!precio) return sinEvidencia('el renglón no trae su precio')
  l.catalogo ??= await catalogoDeCobro()
  const [p] = clasificarSuscripcion(
    [{ priceId: idDe(precio.price) as string, productId: idDe(precio.product) as string, lookupKey: null }],
    l.catalogo,
  ).proyecciones
  if (p.tipo === 'PLAN') return { tipo: 'PLAN' }
  if (p.tipo === 'FUNCION') return { tipo: 'FUNCION', funciones: [p.featureCode] }
  if (p.tipo === 'AJENO') return { tipo: 'AJENO' }
  return sinEvidencia(`un producto fuera del catálogo (${idDe(precio.product)})`)
}

async function renglonesDe(factura: Stripe.Invoice): Promise<Stripe.InvoiceLineItem[]> {
  const renglones = [...factura.lines.data]
  let hayMas = factura.lines.has_more
  for (let pagina = 0; hayMas; pagina++) {
    if (pagina === PAGINAS_DE_RENGLONES)
      throw new Error(`conciliar-prepagos: la factura ${factura.id} trae más renglones de los que se leen`)
    const r = await stripe.invoices.listLineItems(factura.id as string, { limit: 100, starting_after: renglones[renglones.length - 1]?.id })
    renglones.push(...r.data)
    hayMas = r.has_more
  }
  return renglones
}

const ACCION_FUNCION = 'Quita este cobro en Stripe'
const ACCION_PLAN = 'Devuelve los días pagados con tarjeta que se enciman con el prepago'
const ACCION_SIN_EVIDENCIA = 'Revisa en Stripe qué cobró este renglón'

// ─── 4. El caso: uno por factura y tramo nuevo ───────────────────────────────────────────────────────────────────────────

/** Revisa una factura pagada y abre su caso si trae algo nuevo encimado. Devuelve la llave del caso que nació, si nació. */
async function revisarFactura(l: Lecturas, dias: DiasPagados, cliente: string, factura: Stripe.Invoice): Promise<string | null> {
  const facturaId = factura.id as string
  const suscripcion = idDe(factura.parent?.subscription_details?.subscription)
  const encimados: Array<{ renglon: Stripe.InvoiceLineItem; clase: Clase; tramos: Tramo[] }> = []
  for (const renglon of await renglonesDe(factura)) {
    const periodo: Tramo = [renglon.period.start * 1000, renglon.period.end * 1000]
    // Un periodo que no toca ningún día pagado no cuesta lecturas (las concesiones caben en los tramos de sus contratos).
    if (!(renglon.amount > 0) || !cruzar(periodo, dias.plan).length) continue
    const compra = suscripcion && renglon.parent?.subscription_item_details ? await compraDe(l, suscripcion) : null
    const clase = compra ? await claseHibrida(compra, factura, renglon) : await claseClasica(l, renglon)
    if (clase.tipo === 'AJENO') continue
    const tramos =
      clase.tipo === 'FUNCION'
        ? unirTramos(clase.funciones.flatMap(f => cruzar(periodo, dias.porFuncion.get(f) ?? [])))
        : cruzar(periodo, dias.plan)
    if (tramos.length) encimados.push({ renglon, clase, tramos })
  }
  if (!encimados.length) return null

  const base = `prepago-encime:${facturaId}:`
  const previos = await prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_PREPAGO_ENCIME, stripeEventId: { startsWith: base } },
    select: { observedState: true },
    orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
    take: TOPE_CASOS_POR_FACTURA + 1,
  })
  if (previos.length > TOPE_CASOS_POR_FACTURA)
    throw new Error(`conciliar-prepagos: la factura ${facturaId} tiene más casos de los que se leen`)
  const cubierto = (renglonId: string): Tramo[] =>
    previos.flatMap(p => {
      const porRenglon = (p.observedState as { tramosPorRenglon?: Record<string, [string, string][]> } | null)?.tramosPorRenglon
      return (porRenglon?.[renglonId] ?? []).map(([a, b]): Tramo => [Date.parse(a), Date.parse(b)])
    })
  const nuevos = encimados.map(e => ({ ...e, tramos: restarTramos(e.tramos, cubierto(e.renglon.id)) })).filter(e => e.tramos.length)
  if (!nuevos.length) return null

  const k = previos.length + 1
  const llave = `${base}${k}`
  const tocan = dias.contratos.filter(c => nuevos.some(e => e.tramos.some(([a, b]) => a < c.tramo[1] && b > c.tramo[0])))
  const n = nuevos.length
  const nacio = await abrirCasos(prisma, [
    {
      category: CATEGORIA_PREPAGO_ENCIME,
      key: llave,
      venueId: l.venueId,
      // r22 #2: Stripe puede no haber cobrado el importe del renglón; la persona lo coteja.
      amount: null,
      expectedState: {
        contratos: tocan.map(c => ({ id: c.id, tipo: 'PREPAGO', planId: c.planId, featureCodes: c.featureCodes, tramo: aIso(c.tramo) })),
      },
      observedState: {
        texto:
          `${n} ${n === 1 ? 'renglón encimado' : 'renglones encimados'}. Revisa en Stripe cuánto se cobró de cada renglón antes de devolver` +
          (k > 1 ? `. Tramo nuevo; lo anterior está en el caso ${k - 1}` : ''),
        factura: facturaId,
        suscripcion,
        cliente,
        renglones: nuevos.map(({ renglon, clase, tramos }) => ({
          renglon: renglon.id,
          tipo: clase.tipo,
          ...(clase.tipo === 'FUNCION' ? { funciones: clase.funciones } : {}),
          ...(clase.tipo === 'SIN_EVIDENCIA' ? { falta: `Falta evidencia: ${clase.falta}` } : {}),
          periodo: aIso([renglon.period.start * 1000, renglon.period.end * 1000]),
          encimado: tramos.map(aIso),
          importeDelRenglonAntesDeDescuentos: fromStripeAmount(renglon.amount).toFixed(2),
          accion: clase.tipo === 'PLAN' ? ACCION_PLAN : clase.tipo === 'FUNCION' ? ACCION_FUNCION : ACCION_SIN_EVIDENCIA,
        })),
        tramosPorRenglon: Object.fromEntries(nuevos.map(e => [e.renglon.id, e.tramos.map(aIso)])),
      },
    },
  ])
  if (!nacio) return null
  logger.warn('🚨 Prepago y Stripe cobran lo mismo: caso abierto', { venueId: l.venueId, factura: facturaId, llave, renglones: n })
  return llave
}

// ─── 2 y 5. Los perfiles del negocio, página por página, y la revisión sin evidencia ─────────────────────────────────────

/** `<inicio ISO>|<cliente>/<factura>`; un cursor viejo sin «|» (o con un inicio que no se lee) cuenta como una vuelta que empieza `ahora`. */
const leerCursor = (cursor: string | null, ahora: Date): { inicio: Date; cliente: string; factura: string | undefined } | null => {
  if (!cursor) return null
  const barra = cursor.indexOf('|')
  const leido = barra < 0 ? NaN : Date.parse(cursor.slice(0, barra))
  const resto = cursor.slice(barra + 1)
  const corte = resto.indexOf('/')
  if (corte < 0) return null
  return {
    inicio: Number.isNaN(leido) ? ahora : new Date(leido),
    cliente: resto.slice(0, corte),
    factura: resto.slice(corte + 1) || undefined,
  }
}

/**
 * Las facturas pagadas del negocio de UN contrato PREPAGO, cada una contra la unión de los PREPAGO del negocio (r24 #1); repetible.
 * `completo = false` si no pudo leer todo (tope de páginas: su cursor queda guardado; o un negocio sin perfil con rastro de Stripe):
 * quien llama no avanza su `conciliadoEn`. `inicio` es cuándo empezó la vuelta (la del cursor, o `ahora` si empezó en esta corrida):
 * con él se sella al completarla (Codex C r2 #3). Lo que no pudo leer (Stripe, inventario incompleto) LANZA.
 *
 * Codex C r6: el cursor se guarda sólo si la `revision` del contrato sigue siendo la que leyó (un «Corregir fin» a media vuelta lo deja
 * en blanco y esta vuelta no lo pisa).
 */
export async function conciliarPrepago(contratoId: string, ahora: Date): Promise<{ casos: string[]; completo: boolean; inicio: Date }> {
  const contrato = await prisma.contratoLocal.findUnique({
    where: { id: contratoId },
    select: { id: true, venueId: true, tipo: true, startsAt: true, conciliacionCursor: true, revision: true },
  })
  if (!contrato || contrato.tipo !== 'PREPAGO') return { casos: [], completo: true, inicio: ahora }
  const { venueId, revision } = contrato

  const negocio = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { stripeCustomerId: true, stripeCustomerIdsAnteriores: true },
  })
  const ligados = (await inventarioDeObligaciones(venueId)).clientes
  const perfiles = [
    ...new Set([negocio?.stripeCustomerId, ...(negocio?.stripeCustomerIdsAnteriores ?? []), ...ligados].filter((c): c is string => !!c)),
  ].sort()

  if (!perfiles.length) {
    // r19 #4: sin perfil que leer, pero con rastro de Stripe, no se sella: queda la revisión pendiente en la bandeja.
    const [compra, fila] = await Promise.all([
      prisma.hybridPurchase.findFirst({ where: { venueId, stripeSubscriptionId: { not: null } }, select: { id: true } }),
      prisma.venueFeature.findFirst({ where: { venueId, stripeSubscriptionId: { not: null } }, select: { id: true } }),
    ])
    if (!compra && !fila) return { casos: [], completo: true, inicio: ahora }
    // Codex C r7 #1: con la revisión, como «sin revisar»: una corrección que regresa el contrato al turno abre otro caso aunque el
    // anterior ya se haya cerrado.
    const llave = `prepago-encime:sin-perfil:${contratoId}:r${revision}`
    const nacio = await abrirCasos(prisma, [
      {
        category: CATEGORIA_PREPAGO_ENCIME,
        key: llave,
        venueId,
        amount: null,
        expectedState: { contrato: contratoId },
        observedState: {
          texto: 'Falta evidencia: el negocio tuvo cobros en Stripe y no tiene ningún perfil de Stripe que revisar',
          rastro: compra ? 'compra híbrida' : 'función con suscripción',
          revisadoEn: ahora.toISOString(),
        },
      },
    ])
    return { casos: nacio ? [llave] : [], completo: false, inicio: ahora }
  }

  const dias = await diasPagados(venueId)
  const lecturas: Lecturas = { venueId, catalogo: null, compras: new Map() }
  const createdGte = Math.floor((contrato.startsAt.getTime() - DIAS_DE_FACTURAS_ANTES * DIA) / 1000)
  const cursor = leerCursor(contrato.conciliacionCursor, ahora)
  const inicio = cursor?.inicio ?? ahora
  const casos: string[] = []
  let paginas = 0
  for (const cliente of perfiles) {
    if (cursor && cliente < cursor.cliente) continue
    let despuesDe = cursor && cliente === cursor.cliente ? cursor.factura : undefined
    for (;;) {
      if (paginas === PAGINAS_POR_CORRIDA) {
        const conciliacionCursor = `${inicio.toISOString()}|${cliente}/${despuesDe ?? ''}`
        await prisma.contratoLocal.updateMany({ where: { id: contratoId, revision }, data: { conciliacionCursor } })
        return { casos, completo: false, inicio }
      }
      const pagina = await getCustomerInvoices(cliente, { limit: POR_PAGINA, status: 'paid', createdGte, starting_after: despuesDe })
      paginas++
      for (const factura of pagina.invoices) {
        const llave = await revisarFactura(lecturas, dias, cliente, factura)
        if (llave) casos.push(llave)
      }
      if (!pagina.hasMore || !pagina.lastInvoiceId) break
      despuesDe = pagina.lastInvoiceId
    }
  }
  return { casos, completo: true, inicio }
}

// ─── Quién lo corre: el turno de cada contrato ───────────────────────────────────────────────────────────────────────────

export interface ContratoPorConciliar {
  id: string
  venueId: string
  createdAt: Date
  conciliadoEn: Date | null
  /** La de cuando el turno lo leyó: la vuelta sólo sella si sigue igual (Codex C r6). */
  revision: number
}

/**
 * Hasta 20 PREPAGO (vivos, futuros y terminados) que todavía no tienen una revisión completa después de su corte (`conciliadoEn`
 * nulo o antes de fin + 120 días; Codex C r1 #4), sin tope de días (Codex C r3 #5: el que no logra revisarse sigue en turno hasta
 * que una vuelta que empezó después de su corte termina completa), los que llevan más sin intentarse primero (nulos primero, luego
 * `id`): el turno es justo y los que fallan pasan al final (r19 #3). Lectura pura, con el reintento de conexión de los trabajos. En
 * SQL porque compara dos columnas.
 */
export async function contratosPorConciliar(): Promise<ContratoPorConciliar[]> {
  const corte = Prisma.raw(`'${CORTE_DIAS} days'::interval`)
  return retry(
    () =>
      prisma.$queryRaw<ContratoPorConciliar[]>`
        SELECT "id", "venueId", "createdAt", "conciliadoEn", "revision"
        FROM "ContratoLocal"
        WHERE "tipo" = 'PREPAGO'
          AND ("conciliadoEn" IS NULL OR "conciliadoEn" < "endsAt" + ${corte})
        ORDER BY "conciliacionIntentadaEn" ASC NULLS FIRST, "id" ASC
        LIMIT ${LOTE_DE_CONCILIACION}`,
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'conciliar-prepagos.contratosPorConciliar' },
  )
}

/**
 * Cada intento, salga bien o mal, guarda `conciliacionIntentadaEn`. Completo: `conciliadoEn = inicio` de la vuelta (nunca después de
 * `ahora`; Codex C r2 #3) y el cursor en blanco (la vuelta siguiente empieza de cero, por las pagadas tarde). Un sello más temprano es
 * lo prudente: deja el PREPAGO en turno si la vuelta empezó antes del corte, y «sin revisar» cuenta sus 3 días desde ahí.
 *
 * Codex C r6: el sello exige la `revision` que el turno leyó (`c.revision`). La revisión sólo sube, así que si «Corregir fin» cambió el
 * contrato en cualquier momento después de esa lectura (antes de que la vuelta lo leyera o mientras leía Stripe), el sello no casa y la
 * vuelta no cuenta: el contrato sigue en turno con su `conciliadoEn` en blanco. La hora del intento se escribe siempre (sólo ordena el
 * turno). Los casos que esa vuelta ya abrió se quedan: los cierra una persona («Explicado» si eran de días ya quitados).
 *
 * Fallido con su última revisión completa (o su alta) de hace más de 3 días: `prepago-encime:sin-revisar:<contrato>:r<revisión>:<desde>`,
 * con el motivo; `<desde>` (ISO) es el inicio de esta racha de fallas y `r<revisión>` la del contrato, así que una racha nueva, tras una
 * revisión completa o tras una corrección (que deja `conciliadoEn` en blanco y vuelve a contar desde el alta), abre otro caso aunque el
 * anterior ya se haya cerrado. Devuelve la llave si nació.
 */
export async function anotarIntento(
  c: ContratoPorConciliar,
  ahora: Date,
  resultado: { completo: boolean; inicio: Date } | { error: unknown },
): Promise<string | null> {
  const sello = 'completo' in resultado && resultado.completo ? new Date(Math.min(resultado.inicio.getTime(), ahora.getTime())) : null
  const sellado = sello
    ? await prisma.contratoLocal.updateMany({
        where: { id: c.id, revision: c.revision },
        data: { conciliacionIntentadaEn: ahora, conciliadoEn: sello, conciliacionCursor: null },
      })
    : null
  if (!sellado?.count) await prisma.contratoLocal.updateMany({ where: { id: c.id }, data: { conciliacionIntentadaEn: ahora } })
  if (!('error' in resultado)) return null
  const desde = c.conciliadoEn ?? c.createdAt
  if (ahora.getTime() - desde.getTime() <= DIAS_SIN_REVISAR * DIA) return null
  const motivo = resultado.error instanceof Error ? resultado.error.message : String(resultado.error)
  const llave = `prepago-encime:sin-revisar:${c.id}:r${c.revision}:${desde.toISOString()}`
  const nacio = await abrirCasos(prisma, [
    {
      category: CATEGORIA_PREPAGO_ENCIME,
      key: llave,
      venueId: c.venueId,
      amount: null,
      expectedState: { contrato: c.id, revisadoCompletoEn: c.conciliadoEn?.toISOString() ?? null },
      observedState: {
        texto: `Falta evidencia: no se pudo revisar completo lo que Stripe cobró desde ${desde.toISOString()}`,
        motivo: motivo.slice(0, 500),
        intentadoEn: ahora.toISOString(),
      },
    },
  ])
  return nacio ? llave : null
}
