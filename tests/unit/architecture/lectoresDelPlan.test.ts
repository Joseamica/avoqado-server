/**
 * Planes libres, ola E r6 (parada tras la r4 de coherencia): todo lo que le dice a un negocio o a un prospecto algo de su plan (cuál
 * tiene, cuánto cuesta, cuándo se cobra, a cuál subir, qué botones tiene) lee el ESTADO COMÚN (`estadoDelPlan`, o `getPlanState`, que
 * lo incluye) y la regla única de «a qué plan subir» (`primerPlanQueLeSirve`). Codex encontraba en cada ronda una entrada nueva que lo
 * calculaba por su lado; esta guardia congela el inventario (`.superpowers/sdd/2026-12-05-planes-libres-b1/inventario-lectores-del-plan.md`).
 *
 * Tres listas fijas, cada entrada con su razón. Fallan si aparece un archivo nuevo o crece una cuenta; sólo pueden encoger:
 * 1. quién lee el plan por una primitiva VIEJA (por debajo del estado común): dinero que relee bajo candados, acceso, escritores;
 * 2. quién pide «el plan que trae esta función» SIN el negocio (no es el plan que la compra le vendería a ella);
 * 3. quién escribe a mano el nombre de un plan en un texto.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.resolve(__dirname, '../../../src')

/** Leen el plan por debajo del estado común. Usarlas en un archivo nuevo es saltárselo. */
const VIEJAS = [
  'planQueManda',
  'loQueVence',
  'finDeCobertura',
  'contratosNuevosQueMandan',
  'resolverLoteCompleto',
  'sigueEnSuPlan',
  'bestOffersByProduct',
  'planesPublicos',
] as const

const DINERO = 'dinero: relee bajo tomarCandadosDelPlan, no muestra el plan'
const ACCESO = 'acceso (la puerta, el tope de usuarios): decide, no muestra el plan'
const ESCRITOR = 'escritor de contratos o del tier'

const LECTORES_VIEJOS: Record<string, { usa: string[]; porque: string }> = {
  'jobs/plan-renewal-reminder.job.ts': { usa: ['planQueManda'], porque: 'correos del plan clásico: sólo pregunta si manda otro plan' },
  'mcp/tools/planPrices.ts': { usa: ['planesPublicos'], porque: 'lo que se vende, sin negocio' },
  'controllers/hybridBilling.controller.ts': { usa: ['planesPublicos'], porque: 'lo que se vende, sin negocio' },
  'services/access/basePlan.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/access/seatCap.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/dashboard/planState.service.ts': {
    usa: ['contratosNuevosQueMandan'],
    porque: '«Tu plan»: el ganador de hoy; la obligación sale de tuPlan (estado común)',
  },
  'services/dashboard/seatReconciliation.service.ts': { usa: ['contratosNuevosQueMandan'], porque: ACCESO },
  'services/launchCampaigns/hybridFeatureGrid.service.ts': {
    usa: ['bestOffersByProduct'],
    porque: 'la oferta más barata de una función (lo que se vende); el plan del negocio, del estado común',
  },
  // Ola r10 (A2): restaurar el periodo revertido de un contrato v2 sólo si ningún otro plan pagado manda (no da doble cobertura).
  'services/launchCampaigns/hybridDelivery.service.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/launchCampaigns/hybridProvision.service.ts': { usa: ['loQueVence'], porque: DINERO },
  'services/planesLibres/avisosDelPlan.service.ts': {
    usa: ['planQueManda', 'loQueVence'],
    porque: '¿el aviso del corte aún aplica?: la misma lectura estricta que el barrido',
  },
  'services/planesLibres/barrido.service.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/planesLibres/cobroAlVencer/cobrar.service.ts': { usa: ['loQueVence', 'sigueEnSuPlan'], porque: DINERO },
  'services/planesLibres/cobroAlVencer/tarjeta.service.ts': { usa: ['loQueVence', 'finDeCobertura'], porque: DINERO },
  'services/planesLibres/conciliadorDelTier.service.ts': { usa: ['resolverLoteCompleto'], porque: ESCRITOR },
  'services/planesLibres/contratoLocal.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/cortesia.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/pagoManual/confirmar.service.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/planesLibres/pagoManual/cotizacion.ts': { usa: ['planQueManda'], porque: DINERO },
  'services/planesLibres/pruebaLocal.service.ts': { usa: ['planQueManda'], porque: ESCRITOR },
  'services/planesLibres/toques.service.ts': {
    usa: ['planQueManda'],
    porque: 'rango del plan de hoy para no sugerir bajar; la sugerencia sale de primerPlanQueLeSirve',
  },
}

/** Piden el plan que trae una función sin el negocio: no es el que la compra le vendería a ELLA. */
const RECOMENDACION = ['textoDePlanRequerido', 'nombreDelPlanParaTexto', 'planQueLaTrae', 'fraseDelCandado'] as const

const SIN_NEGOCIO: Record<string, { veces: number; porque: string }> = {
  'routes/delivery-channels.routes.ts': { veces: 1, porque: 'la ruta no trae el negocio: el texto público de la vigente' },
}

/** Un nombre de plan escrito a mano en un texto (`plan Pro`, `plan PREMIUM`, `'Gratis'`…). */
const NOMBRE_A_MANO = /\bplan (Gratis|Pro|PRO|Premium|PREMIUM|Básico)\b|['"`](Gratis|Básico)['"`]/g
const aMano = (src: string) => (src.match(NOMBRE_A_MANO) ?? []).length

const NOMBRES_A_MANO: Record<string, { veces: number; porque: string }> = {
  'mcp/instructions.ts': { veces: 1, porque: 'guía general para el modelo' },
  'mcp/planGate.ts': { veces: 1, porque: 'A8: con la v1, los nombres de siempre' },
  'mcp/tools/crm.ts': { veces: 1, porque: 'CRM interno' },
  'mcp/tools/deliveryChannels.ts': { veces: 2, porque: 'descripción de la herramienta' },
  'mcp/tools/help.ts': { veces: 1, porque: 'guía general para el modelo' },
  'mcp/tools/hybridBilling.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'mcp/tools/promotions.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'mcp/tools/seats.ts': { veces: 2, porque: 'la baja del plan clásico (PRO → FREE): los planes nuevos toman otro camino' },
  'mcp/tools/upsell.ts': { veces: 1, porque: 'descripción de la herramienta' },
  'services/billing/cotizacionDeLaOferta.ts': { veces: 1, porque: 'Plan Básico clásico (v1)' },
  'services/billing/nombresDeLosPlanes.ts': { veces: 1, porque: 'la fuente de los nombres' },
  'services/billing/planOffer.ts': { veces: 1, porque: 'la definición de la v1' },
  'services/email.service.ts': { veces: 2, porque: 'respaldo sin nombre del editor' },
  'services/onboarding/planActivation.service.ts': { veces: 1, porque: 'Plan Básico clásico (v1)' },
  'services/planesLibres/compraDePlan.service.ts': { veces: 1, porque: 'rechazo de una petición mal formada (planId FREE)' },
  'services/planesLibres/pagoManual/cotizacion.ts': { veces: 1, porque: 'rechazo de una petición mal formada (planId FREE)' },
  'services/support/data/planText.ts': { veces: 1, porque: 'respaldo del bot sin versión del editor' },
  'services/support/data/texts.ts': { veces: 3, porque: 'respaldo del bot si la vigente no se lee' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const fuentes = () =>
  archivos(RAIZ).map(p => ({ rel: path.relative(RAIZ, p).split(path.sep).join('/'), src: sinComentarios(fs.readFileSync(p, 'utf8')) }))

/** Las primitivas `nombres` que `src` LLAMA (también con un alias de importación), sin contar las que define. */
function llamadas(src: string, nombres: readonly string[]): string[] {
  return nombres.filter(nombre => {
    if (new RegExp(`export\\s+(async\\s+)?function\\s+${nombre}\\b`).test(src)) return false
    const alias = [...src.matchAll(new RegExp(`\\b${nombre}\\s+as\\s+(\\w+)`, 'g'))].map(m => m[1])
    return [nombre, ...alias].some(n => new RegExp(`(?<![\\w/$])${n}\\s*\\(`).test(src.replace(new RegExp(`function\\s+${n}\\b`, 'g'), '')))
  })
}

/** Cuántas llamadas a la recomendación no llevan el negocio (ningún argumento menciona `venueId`). */
function sinNegocio(src: string): number {
  let veces = 0
  for (const m of src.matchAll(new RegExp(`(?<![\\w.])(${RECOMENDACION.join('|')})\\s*\\(`, 'g'))) {
    let i = (m.index ?? 0) + m[0].length
    const inicio = i
    for (let abiertos = 1; abiertos && i < src.length; i++) abiertos += src[i] === '(' ? 1 : src[i] === ')' ? -1 : 0
    if (!/venueId/.test(src.slice(inicio, i - 1))) veces++
  }
  return veces
}

const conRazon = (lista: Record<string, { porque: string }>) => Object.values(lista).every(r => r.porque.trim().length > 10)

describe('🔴 todo lo que dice el plan lee el estado común (inventario fijo)', () => {
  it('sólo los archivos revisados leen el plan por una primitiva vieja', () => {
    const encontrados: Record<string, string[]> = {}
    for (const { rel, src } of fuentes()) {
      const usa = llamadas(src, VIEJAS)
      if (usa.length) encontrados[rel] = usa
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(LECTORES_VIEJOS).map(([p, r]) => [p, r.usa])))
  })

  it('la recomendación «Sube a <plan>» lleva el negocio, salvo donde no existe', () => {
    const encontrados: Record<string, number> = {}
    for (const { rel, src } of fuentes()) {
      if (rel === 'mcp/planGate.ts') continue
      const veces = sinNegocio(src)
      if (veces) encontrados[rel] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(SIN_NEGOCIO).map(([p, r]) => [p, r.veces])))
  })

  it('ningún texto nuevo escribe a mano el nombre de un plan', () => {
    const encontrados: Record<string, number> = {}
    for (const { rel, src } of fuentes()) {
      const veces = aMano(src)
      if (veces) encontrados[rel] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(NOMBRES_A_MANO).map(([p, r]) => [p, r.veces])))
  })

  it('cada entrada de las listas dice por qué', () => {
    expect(conRazon(LECTORES_VIEJOS) && conRazon(SIN_NEGOCIO) && conRazon(NOMBRES_A_MANO)).toBe(true)
  })

  it('el detector ve las llamadas, los alias y la falta de negocio (y no las propiedades)', () => {
    expect(llamadas('const x = await planQueManda(v, a)', VIEJAS)).toEqual(['planQueManda'])
    expect(llamadas("import { loQueVence as lqv } from './x'\nconst y = await lqv(v, a)", VIEJAS)).toEqual(['loQueVence'])
    expect(llamadas('const f = p.finDeCobertura ?? null', VIEJAS)).toEqual([])
    expect(llamadas('export async function planQueManda(v) {}\nplanQueManda(v)', VIEJAS)).toEqual([])
    expect(sinNegocio("await textoDePlanRequerido('X', 'Y')")).toBe(1)
    expect(sinNegocio("await textoDePlanRequerido('X', 'Y', venueId)")).toBe(0)
    expect(sinNegocio("await nombreDelPlanParaTexto(f('a'), 'Y', venueIdDelTexto)")).toBe(0)
  })

  it('el detector ve cada forma de escribir un plan a mano (y no un código ni otro «plan»)', () => {
    for (const texto of [
      "'es del plan Pro'",
      "'es del plan PRO.'",
      "'requiere el plan PREMIUM'",
      "'del plan Premium'",
      "'plan Básico'",
      "'Gratis'",
    ]) {
      expect([texto, aMano(texto)]).toEqual([texto, 1])
    }
    for (const texto of ["conPlan('PRO')", "'PLAN_PRO'", "'el plan PROMOCIONAL'", '`el plan ${plan}`']) {
      expect([texto, aMano(texto)]).toEqual([texto, 0])
    }
  })
})
