/**
 * La oferta de los planes (Pro y Premium) desde el MCP: leerla, publicar una versión nueva y resolver una pendiente
 * (planes editables B1, Task 10), cuántos se registraron con cada versión y dónde están hoy (B3, `plan_offer_versions`), y quiénes
 * se registraron un día y no terminaron el alta (B3, `signups_left_unfinished`, la misma lista del aviso de cada mañana), y quiénes
 * ya pagan aparte lo que una versión metió a su plan (F2 Task 13, `plan_offer_paid_apart`).
 *
 * 🔴 SOLO SUPERADMIN, con defensa doble: `registerLaunchCampaignTools` sólo se registra para superadmin y cada manejador lo vuelve a
 * comprobar. Es la oferta de PLATAFORMA (lo que se le cobra a todos los negocios), no datos de un local.
 * 🔴 Las escrituras van por `requireWriteScopeAlways` y por la confirmación de dos pasos del catálogo, que ata el token a la
 * `entrada` y a `expectedRevision`: confirmar con otras es pedir una vista previa nueva.
 * 🔴 Dinero: lo que se LEE va en PESOS, 1:1. La `entrada` que se publica es la del editor y de la ruta HTTP: centavos SIN IVA.
 * Los servicios escriben su propia bitácora; `auditMcpWrite` agrega la del MCP (sin negocio: `venueId: null`).
 * El interruptor y los destinatarios de los avisos NO son herramientas: sólo se tocan desde la pantalla.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from '../scope'
import { noSePuede, text } from '../respond'
import { auditMcpWrite } from '../audit'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import {
  descartarPublicacion,
  estadoDeLaOferta,
  publicarVersion,
  reintentarPublicacion,
  vistaPreviaDeLaOferta,
  type EstadoDeLaOferta,
  exigirPendiente,
  numeroSiEsLaVigente,
} from '@/services/billing/planOfferPublisher'
import { brutoDeNeto, precioDeLaOferta, repartoDeDefinicion, type PlanOfferInput, type PlanPagado } from '@/services/billing/planOffer'
import { aV2, type CualquierDefinicion } from '@/services/billing/planOfferV2'
import type { PlanOfferInputV2 } from '@/services/billing/problemasDeLaOfertaV2'
import { versionesConResultados, type PlanVisto, type VersionConResultados } from '@/services/billing/planOfferVersionsReport'
import { pagadasAparteDeLaVersion, pagadasAparteTrasPublicar } from '@/services/billing/planOfferImpacto'
import { conNombre } from '../funcionesDelPlan'
import { altasAMediasDelDia } from '@/services/superadmin/altasAMedias.service'
import { addDays, todayInMexico } from '@/services/superadmin/platform-charges/schedule'
import prisma from '@/utils/prismaClient'
import { segunLaEntrada } from '@/utils/segunLaEntrada'

const SOLO_AVOQADO = 'Solo Avoqado puede ver o cambiar la oferta de los planes.'
const confirm = z.boolean().optional().describe('true sólo después de revisar y aceptar la vista previa')

const CENTAVOS = 'en centavos SIN IVA (p. ej. 79900 = $799.00)'
const FUNCIONES =
  'Códigos de las funciones que trae el plan (get_plan_offer dice cuáles se pueden mover). Si falta, el plan conserva las de la vigente.'
const entradaDelPlan = z
  .object({
    displayName: z.string().describe('Nombre del plan que verá el cliente'),
    onSale: z.boolean().describe('Si el plan se vende'),
    requiresCard: z.boolean().describe('Si la prueba pide tarjeta'),
    trialDays: z.number().int().describe('Días de prueba'),
    monthlyNetCents: z.number().int().describe(`Precio mensual ${CENTAVOS}`),
    annualNetCents: z.number().int().describe(`Precio anual ${CENTAVOS}`),
    features: z.array(z.string()).optional().describe(FUNCIONES),
  })
  .strict()
const entrada = z
  .object({
    FREE: z
      .object({ displayName: z.string().describe('Nombre del plan gratis'), features: z.array(z.string()).optional().describe(FUNCIONES) })
      .strict(),
    PRO: entradaDelPlan,
    PREMIUM: entradaDelPlan,
  })
  .strict()
  .describe(`La oferta completa que se quiere publicar. Todo precio va ${CENTAVOS}: no pesos, no con IVA.`)

// Compile-time: la forma local no se puede separar de `planOfferInput` (ni sobra ni falta un campo).
const _formaIgual: z.ZodType<PlanOfferInput> = entrada
void _formaIgual

/** A7: la entrada de planes libres (la `entradaV2` de get_plan_offer). Las reglas las revisa el servidor, igual que en la pantalla. */
const entradaDelPlanV2 = z
  .object({
    id: z.string().describe('Id del plan: FREE, PRO y PREMIUM, o uno nuevo en MAYÚSCULAS (un id nunca se reusa)'),
    displayName: z.string().describe('Nombre del plan que verá el cliente'),
    rango: z.number().int().describe('Orden del plan: 0 es Gratis; más alto, más arriba'),
    estado: z
      .enum(['EN_VENTA', 'OCULTO', 'RETIRADO'])
      .describe('EN_VENTA se vende; OCULTO sólo con su liga (la genera el servidor); RETIRADO ya no se vende y quien lo tiene lo conserva'),
    features: z.array(z.string()).describe('Códigos de las funciones que trae el plan'),
    usuarios: z.number().int().nullable().describe('Tope de usuarios del plan; null = sin tope'),
    monthlyNetCents: z.number().int().optional().describe(`Precio mensual ${CENTAVOS}; Gratis no lleva`),
    annualNetCents: z.number().int().optional().describe(`Precio anual ${CENTAVOS}; Gratis no lleva`),
    requiresCard: z.boolean().optional().describe('Si la prueba pide tarjeta; Gratis no lleva'),
    trialDays: z.number().int().optional().describe('Días de prueba; Gratis no lleva'),
  })
  .strict()
const entradaV2 = z
  .object({ schemaVersion: z.literal(2), planes: z.array(entradaDelPlanV2).describe('Todos los planes, también los retirados') })
  .strict()
  .describe(`La oferta de planes libres completa (la entradaV2 de get_plan_offer). Todo precio va ${CENTAVOS}.`)
const _formaIgualV2: z.ZodType<PlanOfferInputV2> = entradaV2
void _formaIgualV2
/** La regla de la ruta REST (`entradaDe` en planOffer.controller.ts): `schemaVersion: 2` es planes libres; todo lo demás, la clásica. */
const esV2 = (o: unknown): o is PlanOfferInputV2 => (o as { schemaVersion?: unknown } | null)?.schemaVersion === 2

const pesos = (cents: number) => cents / 100
const dinero = (netCents: number, grossCents: number) => ({ sinIva: pesos(netCents), conIva: pesos(grossCents) })
const texto = (value: { sinIva: number; conIva: number } | null) =>
  value ? `$${value.sinIva.toFixed(2)} sin IVA ($${value.conIva.toFixed(2)} con IVA)` : 'nuevo'
const NOMBRE_DEL_PLAN: Record<PlanPagado, string> = { PRO: 'Pro', PREMIUM: 'Premium' }
const CAMPOS_EN_CENTAVOS: Record<string, string> = { monthlyNetCents: 'mensual sin IVA', annualNetCents: 'anual sin IVA' }

/** Nada que salga del MCP lleva centavos: un valor bajo una llave `...Cents` se convierte a pesos y la llave pasa a `...Pesos`. */
function enPesos(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(enPesos)
  if (value instanceof Date || value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) =>
      /cents$/i.test(key) && typeof v === 'number' ? [key.replace(/cents$/i, 'Pesos'), v / 100] : [key, enPesos(v)],
    ),
  )
}

const mxn = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** Los cambios de la vista previa en los términos de quien lee: dinero en pesos y el campo con nombre de persona. */
function cambiosEnPesos(cambios: Array<{ plan: string; campo: string; antes: unknown; despues: unknown }>) {
  return cambios.map(c => {
    const periodo = CAMPOS_EN_CENTAVOS[c.campo]
    if (!periodo) return { plan: c.plan, campo: c.campo, antes: c.antes, despues: c.despues }
    const nombre = NOMBRE_DEL_PLAN[c.plan as PlanPagado] ?? c.plan
    const [antes, despues] = [Number(c.antes) / 100, Number(c.despues) / 100]
    const [antesIva, despuesIva] = [brutoDeNeto(Number(c.antes)) / 100, brutoDeNeto(Number(c.despues)) / 100]
    return {
      plan: c.plan,
      campo: `${nombre} ${periodo}`,
      antes,
      despues,
      resumen: `${nombre} ${periodo.split(' ')[0]}: ${mxn(antes)} → ${mxn(despues)} sin IVA (${mxn(antesIva)} → ${mxn(despuesIva)} con IVA)`,
    }
  })
}

const PLANES: readonly PlanPagado[] = ['PRO', 'PREMIUM']

const PDF_DE_LA_PRESENTACION = 'Falta regenerar el PDF de la presentación de ventas: las funciones de algún plan cambiaron.'

const listasDistintas = (nueva: readonly string[], actual: ReadonlySet<string>) =>
  nueva.length !== actual.size || new Set(nueva).size !== actual.size || nueva.some(c => !actual.has(c))

/**
 * ¿La entrada trae, en algún plan, otras funciones que la vigente? Sin lista en la entrada clásica, el plan conserva la suya. Con una
 * v2 (A7) se compara plan por plan por su id; un plan nuevo con funciones también cuenta.
 */
async function funcionesCambian(oferta: PlanOfferInput | PlanOfferInputV2): Promise<boolean> {
  try {
    const vigente = (await estadoDeLaOferta()).vigente.definition
    if (esV2(oferta)) {
      const actuales = aV2(vigente).planes
      return oferta.planes.some(p => listasDistintas(p.features, new Set(actuales.find(a => a.id === p.id)?.features ?? [])))
    }
    const reparto = repartoDeDefinicion(vigente)
    return (['FREE', 'PRO', 'PREMIUM'] as const).some(tier => {
      const nueva = oferta[tier].features
      return nueva ? listasDistintas(nueva, new Set(reparto[tier])) : false
    })
  } catch {
    return true
  }
}

/** El precio actual → nuevo de cada ranura a la que la entrada pone precio (pesos, sin y con IVA). Un plan nuevo no tiene actual. */
function preciosDeLaVistaPrevia(definicion: CualquierDefinicion, oferta: PlanOfferInput | PlanOfferInputV2) {
  const fila = (plan: string, periodo: 'monthly' | 'annual', actual: { netCents: number; grossCents: number } | null, neto: number) => ({
    plan,
    periodo: periodo === 'monthly' ? 'mensual' : 'anual',
    actual: actual ? dinero(actual.netCents, actual.grossCents) : null,
    nuevo: dinero(neto, brutoDeNeto(neto)),
  })
  if (esV2(oferta)) {
    const actuales = aV2(definicion).planes
    return oferta.planes.flatMap(p =>
      (['monthly', 'annual'] as const).flatMap(periodo => {
        const neto = p[periodo === 'monthly' ? 'monthlyNetCents' : 'annualNetCents']
        return neto === undefined ? [] : [fila(p.id, periodo, actuales.find(a => a.id === p.id)?.[periodo] ?? null, neto)]
      }),
    )
  }
  return PLANES.flatMap(tier =>
    (['monthly', 'annual'] as const).map(periodo =>
      fila(
        tier,
        periodo,
        precioDeLaOferta(definicion, tier, periodo),
        oferta[tier][periodo === 'monthly' ? 'monthlyNetCents' : 'annualNetCents'],
      ),
    ),
  )
}

/**
 * Cada plan en pesos. La v1, como siempre (Gratis, Pro y Premium). Una v2 (Planes libres, A6) trae todos sus planes, cada uno con su
 * estado y su tope de usuarios; desde A7 este MCP también la publica (con la `entradaV2`).
 */
function planesEnPesos(definition: CualquierDefinicion) {
  const planes: Record<string, unknown> = {}
  for (const p of aV2(definition).planes) {
    const extra = definition.schemaVersion === 2 ? { estado: p.estado, usuarios: p.usuarios } : {}
    planes[p.id] =
      p.id === 'FREE' || !p.monthly || !p.annual
        ? { nombre: p.displayName, funciones: conNombre(p.features), ...extra }
        : {
            nombre: p.displayName,
            enVenta: p.estado === 'EN_VENTA',
            pideTarjeta: p.requiresCard,
            diasDePrueba: p.trialDays,
            mensual: dinero(p.monthly.netCents, p.monthly.grossCents),
            anual: dinero(p.annual.netCents, p.annual.grossCents),
            funciones: conNombre(p.features),
            ...extra,
          }
  }
  return planes
}

const COMO_SE_CUENTA =
  'Cuenta a quienes se registraron mientras regía cada versión y dónde están HOY, con las reglas del CRM. Pagan = cobra mensualidad de un plan hoy en alguna sucursal (pagan.porPlan dice cuántos por plan, también los planes nuevos; un prepago por transferencia cuenta, una cortesía no; con varios planes pagados en sus sucursales cuenta el de rango más alto); una pausa de retención o un cobro fallido que no se ha pagado van aparte. No dice por qué se fue quien ya no tiene plan. Una versión pasada que no se pudo leer sale con su oferta vacía (null) y sus conteos.'

const planVistoEnPesos = (p: PlanVisto) => ({
  nombre: p.displayName,
  enVenta: p.onSale,
  pideTarjeta: p.requiresCard,
  diasDePrueba: p.trialDays,
  mensual: dinero(p.monthlyNetCents, brutoDeNeto(p.monthlyNetCents)),
})

/** Una versión de la tabla con su oferta en pesos (sin y con IVA; `null` si no se pudo leer); los conteos van tal cual. */
function versionEnPesos({ oferta, ...resto }: VersionConResultados) {
  return {
    ...resto,
    oferta: oferta && {
      FREE: { nombre: oferta.FREE.displayName },
      PRO: planVistoEnPesos(oferta.PRO),
      PREMIUM: planVistoEnPesos(oferta.PREMIUM),
      // P4 (planes libres): todos los planes de la versión, en su orden (Gratis sin precio).
      planes: oferta.planes.map(p => ({
        id: p.id,
        nombre: p.displayName,
        estado: p.estado,
        usuarios: p.usuarios,
        pideTarjeta: p.requiresCard,
        diasDePrueba: p.trialDays,
        mensual: p.monthlyNetCents === null ? null : dinero(p.monthlyNetCents, brutoDeNeto(p.monthlyNetCents)),
      })),
    },
  }
}

const RECHAZOS = new Set([
  'PLAN_EDIT_DISABLED',
  'PLAN_OFFER_STALE',
  'PLAN_OFFER_PENDING',
  'PLAN_OFFER_PREPARING',
  'PLAN_PRICE_BLOCKED_BY_CAMPAIGNS',
  'HYBRID_LIST_BREAKS_PROMOTIONS',
  'PLAN_OFFER_INVALID',
  'PLAN_OFFER_UNCHANGED',
  // A7: un cuerpo clásico con una v2 vigente (hay que mandar la entradaV2).
  'EDITOR_DESACTUALIZADO',
  // A6: el interruptor de planes libres apagado con un cuerpo v2 (la descripción de la tool promete el motivo como dato).
  'PLANES_LIBRES_APAGADO',
])

/** Los rechazos con motivos (campañas que lo bloquean, promociones que rompe, problemas de la entrada) regresan como datos. */
function refusal(error: unknown) {
  const e = error as { isOperational?: boolean; message?: string; code?: string; details?: unknown }
  if (e?.isOperational !== true || !e.code || !RECHAZOS.has(e.code)) throw error
  return text({ ok: false, error: e.message, codigo: e.code, detalles: enPesos(e.details ?? null) })
}

/**
 * El estado de la oferta como lo lee quien usa el MCP: precios en pesos, sin y con IVA, y sin los destinatarios de los avisos. Lo
 * usan `get_plan_offer` y el descarte (Codex B1 #5: el descarte devolvía el estado de la API tal cual, en centavos). La `entrada` va
 * en centavos SIN IVA a propósito: es la forma exacta que acepta `publish_plan_offer`.
 */
function estadoEnPesos(estado: EstadoDeLaOferta) {
  return {
    revision: estado.revision,
    vigente: {
      numero: estado.vigente.number,
      versionId: estado.vigente.versionId,
      publicadaEn: estado.vigente.publishedAt,
      planes: planesEnPesos(estado.vigente.definition),
    },
    entrada: estado.vigente.entrada,
    // A7: lo que acepta publish_plan_offer para planes libres (centavos sin IVA) y la liga de cada plan oculto, por su id.
    ...(estado.vigente.entradaV2 ? { entradaV2: estado.vigente.entradaV2 } : {}),
    ...(estado.vigente.ligasDeOcultos ? { ligasDeOcultos: estado.vigente.ligasDeOcultos } : {}),
    ...(estado.vigente.ligasDelAlta ? { ligasDelAlta: estado.vigente.ligasDelAlta } : {}),
    reparto: estado.vigente.reparto,
    funcionesEditables: estado.funcionesEditables,
    funcionesEditablesListas: estado.funcionesEditablesListas,
    pendiente: estado.pendiente
      ? {
          versionId: estado.pendiente.versionId,
          creadaEn: estado.pendiente.creadaAt,
          planes: planesEnPesos(estado.pendiente.definition),
          reparto: estado.pendiente.reparto,
          preparacion: enPesos(estado.pendiente.preparacion),
        }
      : null,
    interruptor: { prendido: estado.interruptor.prendido, desde: estado.interruptor.desde, faltan: estado.interruptor.faltan },
    renombrePendiente: enPesos(estado.nombresEnStripe),
  }
}

export function registerPlanOfferTools(server: McpServer, scope: McpScope): void {
  const forbidden = () => text({ ok: false, error: SOLO_AVOQADO })
  const write = () =>
    requireWriteScopeAlways(scope, 'plan-offer:write', 'cambia la oferta de los planes que se le cobra a todos los negocios')

  server.tool(
    'get_plan_offer',
    'Lee la oferta de los planes: por plan, nombre, si está en venta, si la prueba pide tarjeta, días de prueba y precio mensual y anual sin y con IVA, en pesos MXN, y las funciones que trae (código y nombre). Trae la revisión vigente (hay que pasarla al publicar), la entrada con la forma que acepta publish_plan_offer (esa sí en centavos sin IVA), la versión pendiente con su motivo si una publicación quedó a medias, el estado del interruptor con lo que le falta para prenderse y el renombre pendiente en Stripe y las funciones que el editor puede mover (funcionesEditables). Con planes libres trae también entradaV2 (todos los planes, la forma que acepta publish_plan_offer, en centavos sin IVA) y la liga de cada plan oculto (ligasDeOcultos; ligasDelAlta es la dirección completa para compartir). Sólo lectura. Sólo para Avoqado.',
    {},
    async () => {
      if (!scope.isSuperAdmin) return forbidden()
      return text({ ok: true, ...estadoEnPesos(await estadoDeLaOferta()) })
    },
  )

  server.tool(
    'plan_offer_versions',
    'Las versiones publicadas de la oferta de los planes, 10 por página (la 1 trae las más nuevas): cuándo rigió cada una, quién la publicó, lo que ofrecía (por plan: nombre, si estaba en venta, si la prueba pedía tarjeta, días de prueba y mensual sin y con IVA, en pesos MXN) y, de quienes se registraron mientras regía, cuántos están hoy en prueba, pagan Pro o Premium, en pausa, con un cobro fallido, se quedaron en el alta, y cuántos pagan de cada 100. La primera versión cuenta sólo sus últimos 30 días. Sólo lectura. Sólo para Avoqado.',
    { page: z.number().int().min(1).max(100_000).optional().describe('Página de 10 versiones; la 1 (default) trae las más nuevas') },
    async ({ page }) => {
      if (!scope.isSuperAdmin) return forbidden()
      const r = await versionesConResultados({ page: page ?? 1 })
      return text({ ok: true, comoSeCuenta: COMO_SE_CUENTA, ...r, versiones: r.versiones.map(versionEnPesos) })
    },
  )

  server.tool(
    'plan_offer_paid_apart',
    'Los negocios que ya pagan APARTE (una suscripción suelta en Stripe, aunque esté suspendida o vencida, o un contrato híbrido sin plan que la trae en su lista; si es de varias funciones, paquete fijo o «elige N», sale marcado enPaquete) una función que una versión publicada de la oferta metió a su plan actual (Gratis incluido). Cada cobro se confirma en Stripe al momento: una suscripción cancelada o vencida sin pagar no cuenta; una con el pago atrasado sí; si Stripe no contesta, sale con sinConfirmar. Por default la versión vigente, comparada con la publicada antes de ella; con version, esa. Trae, por función y plan, cuántos son, y la lista de negocios, 50 por página. Nada se cancela ni se devuelve solo: soporte quita ese cobro a mano. Quien tiene un plan de planes libres por contrato (p. ej. Básico) conserva la lista de su contrato: lo que entró a otro plan no lo recibe y no sale aquí; lo que entró a Gratis sí lo recibe, como todos, y sale en Gratis si lo paga aparte. Sólo lectura. Sólo para Avoqado.',
    {
      version: z.number().int().min(1).max(100_000).optional().describe('Número de la versión publicada; por default la vigente'),
      page: z.number().int().min(1).max(100_000).optional().describe('Página de 50 negocios; la 1 por default'),
    },
    async ({ version, page }) => {
      if (!scope.isSuperAdmin) return forbidden()
      try {
        return text({ ok: true, ...(await pagadasAparteDeLaVersion({ version, page: page ?? 1 })) })
      } catch (error) {
        const e = error as { isOperational?: boolean; code?: string; message?: string }
        if (e?.isOperational === true && e.code === 'PLAN_OFFER_VERSION_NOT_FOUND')
          return text({ ok: false, error: e.message, codigo: e.code })
        throw error
      }
    },
  )

  server.tool(
    'signups_left_unfinished',
    'Quienes se registraron solos en Avoqado un día (de la Ciudad de México; por default ayer) y no terminaron el alta, la misma lista del aviso de cada mañana: negocio, dueño, correo, teléfono con su liga de WhatsApp, giro, hasta dónde llegaron, la versión de la oferta con que se registraron, de dónde llegaron y su ficha del CRM si la tiene. Hasta 50, en orden de registro, con el total del día. Sólo lectura. Sólo para Avoqado.',
    {
      day: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'El día va como AAAA-MM-DD')
        .optional()
        .describe('El día (AAAA-MM-DD); por default ayer'),
    },
    async ({ day }) => {
      if (!scope.isSuperAdmin) return forbidden()
      const dia = day ?? addDays(todayInMexico(new Date()), -1)
      try {
        addDays(dia, 0) // lanza si el día no existe (un 30 de febrero)
      } catch {
        return text({ ok: false, error: 'Ese día no existe; va como AAAA-MM-DD.' })
      }
      return text({ ok: true, dia, ...(await altasAMediasDelDia(dia)) })
    },
  )

  server.tool(
    'publish_plan_offer',
    'Publica una versión nueva de la oferta de los planes (nombres, en venta, tarjeta, prueba y precios de Pro y Premium; o, con planes libres, la lista completa de planes con su estado, rango y tope de usuarios, tal como la entradaV2 de get_plan_offer). Quien ya paga conserva su precio; el nuevo se crea en Stripe y sólo se vende cuando está listo. Sin confirm devuelve, por plan, el precio actual y el nuevo en pesos (sin y con IVA) y lo que se bloquea, sin escribir; con confirm:true publica exactamente esa entrada sobre la revisión que dio get_plan_offer. Si la oferta cambió, hay otra versión pendiente, el interruptor está apagado o una campaña o promoción lo impide, regresa el motivo como dato. En la entrada todo precio va en centavos SIN IVA (79900 = $799.00); cada plan puede traer features (códigos de funciones; si falta, conserva las de la vigente). La vista previa dice qué negocios conservan y cuáles pierden cada función; con planes libres, por cada plan cuyas funciones cambian (por su id, sin Gratis), qué gana y cuántos negocios ya lo tienen por contrato (planesConTitulares): ésos conservan la lista de su contrato y lo nuevo de ese plan es para quien contrate después (lo que entra a Gratis sí les llega, como a todos). Al publicar, trae quiénes ya pagan aparte lo que entró a su plan. Sólo para Avoqado.',
    {
      // Anuncia las dos formas (R2 #6) y valida sólo con la que toca: una clásica se rechaza como antes de planes libres (Codex r5).
      entrada: segunLaEntrada(z.union([entrada, entradaV2]), oferta => (esV2(oferta) ? entradaV2 : entrada)).describe(
        `La oferta completa que se quiere publicar: la clásica (FREE, PRO y PREMIUM, la «entrada» de get_plan_offer) o la de planes libres (schemaVersion 2, la «entradaV2»). Todo precio va ${CENTAVOS}.`,
      ),
      expectedRevision: z.number().int().min(0).describe('La revisión vigente según get_plan_offer'),
      confirm,
    },
    async ({ entrada: oferta, expectedRevision, confirm: approved }) => {
      if (!scope.isSuperAdmin) return forbidden()
      write()
      try {
        if (!approved) {
          const [vista, estado] = await Promise.all([vistaPreviaDeLaOferta(oferta), estadoDeLaOferta()])
          const precios = preciosDeLaVistaPrevia(estado.vigente.definition, oferta)
          const avisoDeRevision =
            estado.revision !== expectedRevision ? 'La oferta cambió desde que la leíste; vuelve a leerla antes de confirmar.' : null
          const lineas = precios
            .filter(p => p.actual?.sinIva !== p.nuevo.sinIva)
            .map(p => `${p.plan} ${p.periodo}: ${texto(p.actual)} → ${texto(p.nuevo)}`)
          return text({
            ok: false,
            requiresConfirmation: true,
            preview: {
              precios,
              cambios: cambiosEnPesos(vista.cambios),
              preciosNuevosEnStripe: vista.preciosNuevos,
              bloqueos: enPesos(vista.bloqueos),
              negociosQueConservanSuPrecio: vista.conservanSuPrecio,
              // B4: con contratos nuevos cuyo plan no se pudo confirmar; pueden faltar en la cuenta de arriba.
              ...(vista.negociosPorConfirmar ? { negociosPorConfirmar: vista.negociosPorConfirmar } : {}),
              ...(vista.funciones ? { funciones: vista.funciones } : {}),
              ...(vista.listasQueSeRecompilan ? { listasQueSeRecompilan: vista.listasQueSeRecompilan } : {}),
              ...(avisoDeRevision ? { aviso: avisoDeRevision, revisionVigente: estado.revision } : {}),
            },
            mensaje: `Precio actual → nuevo (pesos MXN): ${lineas.length ? lineas.join('; ') : 'sin cambios de precio'}. Quien ya paga conserva el suyo.${avisoDeRevision ? ` ${avisoDeRevision}` : ''} Vuelve a llamar con confirm: true.`,
          })
        }
        // Antes de publicar: ¿las funciones de alguna lista cambian frente a la vigente? Si no se puede leer, se avisa por si acaso.
        const cambianFunciones = await funcionesCambian(oferta)
        const publicada = await publicarVersion(oferta, expectedRevision, scope.staffId)
        await auditMcpWrite(scope, {
          venueId: null,
          action: 'MCP_PLAN_OFFER_PUBLISHED',
          entity: 'PlanOfferVersion',
          entityId: publicada.versionId,
          data: { number: publicada.number, expectedRevision },
        })
        // Ya se publicó: contar lo que ya pagan aparte (el mismo dato que la respuesta del SUPERADMIN) nunca la tumba.
        const pagadasAparte = await pagadasAparteTrasPublicar(publicada.number).catch(() => undefined)
        return text({
          ok: true,
          publicada,
          ...(pagadasAparte ? { pagadasAparte } : {}),
          ...(cambianFunciones ? { avisos: [PDF_DE_LA_PRESENTACION] } : {}),
        })
      } catch (error) {
        return refusal(error)
      }
    },
  )

  server.tool(
    'resolve_pending_plan_offer',
    'Resuelve una publicación de la oferta de planes que quedó pendiente (get_plan_offer dice cuál y por qué): reintentar la retoma donde se quedó, descartar la deja sin efecto (no toca la oferta vigente ni Stripe). Sin confirm sólo describe lo que haría; con confirm:true lo hace. Reintentar pide el interruptor prendido; descartar siempre se puede. Si la respuesta trae parcial: true, el descarte SÍ se hizo (nunca significa «medio descartado»); sólo no se pudo leer el estado después: llama a get_plan_offer para verlo. Sólo para Avoqado.',
    {
      versionId: z.string().min(1).describe('La versión pendiente, como la dice get_plan_offer'),
      accion: z.enum(['reintentar', 'descartar']),
      confirm,
    },
    async ({ versionId, accion, confirm: approved }) => {
      if (!scope.isSuperAdmin) return forbidden()
      write()
      if (!approved) {
        const no = await noSePuede(() => exigirPendiente(prisma, versionId))
        // En el orden del servicio: si se publicó mientras se leía, ya es la vigente y reintentarla es un éxito.
        if (no && !(accion === 'reintentar' && (await numeroSiEsLaVigente(versionId)) !== null)) return no
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { versionId, accion },
          mensaje:
            accion === 'reintentar'
              ? 'Se retomará la publicación pendiente donde se quedó. Vuelve a llamar con confirm: true.'
              : 'Se descartará la publicación pendiente: la oferta vigente y Stripe no se tocan. Vuelve a llamar con confirm: true.',
        })
      }
      try {
        if (accion === 'reintentar') {
          const publicada = await reintentarPublicacion(versionId, scope.staffId)
          await auditMcpWrite(scope, {
            venueId: null,
            action: 'MCP_PLAN_OFFER_RETRIED',
            entity: 'PlanOfferVersion',
            entityId: versionId,
            data: { number: publicada.number },
          })
          return text({ ok: true, publicada })
        }
        // El estado completo sale con el mismo formato en pesos que get_plan_offer. El parcial `{ revision, pendiente: null, parcial: true }`
        // (`revision: -1` = no se pudo leer) no trae dinero: se pasa tal cual.
        const estado = await descartarPublicacion(versionId, scope.staffId)
        await auditMcpWrite(scope, { venueId: null, action: 'MCP_PLAN_OFFER_DISCARDED', entity: 'PlanOfferVersion', entityId: versionId })
        if ('parcial' in estado)
          return text({
            ok: true,
            estado,
            aviso: 'El descarte SÍ se hizo; sólo no se pudo leer el estado después. Llama a get_plan_offer para verlo.',
          })
        return text({ ok: true, estado: estadoEnPesos(estado) })
      } catch (error) {
        return refusal(error)
      }
    },
  )
}
