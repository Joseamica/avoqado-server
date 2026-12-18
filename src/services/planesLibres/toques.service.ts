/**
 * Planes libres D5: «Sube a <plan>» sale del uso. Cada vez que alguien toca una función que su plan no incluye se anota (aquí), y el
 * correo de fin de plan (D4) pregunta `sugerenciaDeSubida`. El plan que manda lo lee `planQueManda` (el único lector); aquí no se decide.
 */
import prisma from '@/utils/prismaClient'
import { BadRequestError } from '@/errors/AppError'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { ofertaVigente } from '@/services/billing/planOffer'
import { aV2, planDe, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { planQueManda, type PlanQueManda } from './planQueManda'

/** Doble clic o tres toques seguidos de la misma persona a la misma función cuentan UNO si caen dentro de este margen. */
const MARGEN_DEL_DOBLE_TOQUE_MS = 60_000
const VENTANA_DE_TOQUES_MS = 30 * 86_400_000
/** Toques en la ventana a partir de los cuales una función cerrada empuja a subir de plan. */
const TOQUES_PARA_SUGERIR = 3

/** Las funciones del plan que manda: las de su contrato; con Gratis o un clásico (`featureCodes` null), las de ese plan en la vigente. */
const funcionesDelPlan = (actual: PlanQueManda, vigente: PlanOfferDefinitionV2) =>
  new Set(actual.featureCodes ?? planDe(vigente, actual.planId)?.features ?? [])

/**
 * Anota que `staffId` tocó `featureCode`, una función que su plan no incluye. Una función que no existe es 400 `FUNCION_DESCONOCIDA`
 * (nadie ensucia la tabla con códigos inventados). Con planes libres apagado, o si el plan que manda ya trae esa función (las mismas
 * que cuenta `sugerenciaDeSubida`), no se anota nada (Codex b1d r1 #6). El candado por persona+función hace que tres clics en el mismo
 * segundo, incluso concurrentes, cuenten uno. Sin ActivityLog: es un evento frecuente.
 *
 * ponytail: las filas se guardan para siempre, a lo más una por persona y función por minuto; si la tabla crece, agregar una purga
 * (los toques de más de 30 días ya no cuentan para nada).
 */
export async function registrarToqueCerrado(
  venueId: string,
  staffId: string | null,
  featureCode: string,
  ahora: Date = new Date(),
): Promise<void> {
  if (!PLANES_LIBRES_LISTOS) return
  const existe = await prisma.feature.findUnique({ where: { code: featureCode }, select: { id: true } })
  if (!existe) throw new BadRequestError('Esa función no existe.', 'FUNCION_DESCONOCIDA')
  const [actual, oferta] = await Promise.all([planQueManda(venueId, ahora), ofertaVigente()])
  if (funcionesDelPlan(actual, aV2(oferta.definition)).has(featureCode)) return

  await prisma.$transaction(async tx => {
    const llave = `toque:${venueId}:${staffId}:${featureCode}`
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${llave}))::text`
    const reciente = await tx.toqueDeFuncionCerrada.findFirst({
      where: { venueId, staffId, featureCode, createdAt: { gt: new Date(ahora.getTime() - MARGEN_DEL_DOBLE_TOQUE_MS) } },
      select: { id: true },
    })
    if (!reciente) await tx.toqueDeFuncionCerrada.create({ data: { venueId, staffId, featureCode, createdAt: ahora } })
  })
}

/**
 * El plan EN_VENTA de menor rango por encima del suyo que trae una función cerrada con 3 toques o más en los últimos 30 días, o null.
 * «Su plan» es el que manda hoy; con Gratis o un clásico (`featureCodes` null en `planQueManda`) sus funciones son las de ese plan en
 * la oferta vigente.
 */
export async function sugerenciaDeSubida(venueId: string, ahora: Date): Promise<{ planId: string; planName: string } | null> {
  const [actual, oferta, toques] = await Promise.all([
    planQueManda(venueId, ahora),
    ofertaVigente(),
    prisma.toqueDeFuncionCerrada.groupBy({
      by: ['featureCode'],
      where: { venueId, createdAt: { gte: new Date(ahora.getTime() - VENTANA_DE_TOQUES_MS) } },
      _count: { _all: true },
    }),
  ])
  const vigente = aV2(oferta.definition)
  const suyas = funcionesDelPlan(actual, vigente)
  const tocadas = new Set(toques.filter(t => t._count._all >= TOQUES_PARA_SUGERIR && !suyas.has(t.featureCode)).map(t => t.featureCode))
  if (!tocadas.size) return null

  const arriba = vigente.planes
    .filter(p => p.estado === 'EN_VENTA' && p.rango > actual.rango && p.features.some(f => tocadas.has(f)))
    .sort((a, b) => a.rango - b.rango)[0]
  return arriba ? { planId: arriba.id, planName: arriba.displayName } : null
}
