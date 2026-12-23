import { StaffRole, PlanTier, VenueType, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { venueTypeToCategory } from '../../utils/venueTypeCategory'
import { planMasAltoWhere } from '../access/basePlan.service'
import { sinPlanNuevoWhere } from '../crm/clientFacts'

export interface AudienceFilters {
  audienceRoles: StaffRole[]
  targetPlanTiers: PlanTier[]
  targetCategories: string[]
  targetVenueIds: string[]
}

export interface AudienceMember {
  staffId: string
  venueId: string
}

/**
 * Los negocios a los que les toca un anuncio para `tier`: los que USAN ese plan hoy, no los que dice `Venue.planTier`. Esa columna está
 * vacía en los Premium regalados (les llegaba «Sube a Pro») y sigue en Pro en quien ya se quedó sin plan (no le llegaba). Un negocio sin
 * plan cuenta como «Gratis» (founder, 27-ago). Con contratos nuevos sí vale la columna: la pone al día su conciliador.
 */
function delPlanWhere(tier: PlanTier, now: Date): Prisma.VenueWhereInput {
  // Enterprise no tiene fila ni contrato que leer: lo dice la columna, y entonces no entra a ningún otro. (`not` a secas dejaría fuera los NULL.)
  if (tier === PlanTier.ENTERPRISE) return { planTier: tier }
  const noEsEnterprise: Prisma.VenueWhereInput = { OR: [{ planTier: null }, { planTier: { not: PlanTier.ENTERPRISE } }] }
  if (tier === PlanTier.GRATIS) return { AND: [noEsEnterprise, planMasAltoWhere('FREE', now), sinPlanNuevoWhere(now)] }
  return {
    OR: [
      { conContratosNuevos: true, planTier: tier },
      { AND: [{ conContratosNuevos: false }, noEsEnterprise, planMasAltoWhere(tier, now)] },
    ],
  }
}

/**
 * Construye el filtro de audiencia de un anuncio de plataforma.
 *
 * Todos los ejes son AND; una lista vacía NO agrega su condición ("todos").
 *
 * 🔴 `active: true` en los DOS lados (el vínculo y la persona): sin eso se le reparte
 * a gente dada de baja, y además se le infla el conteo al superadmin antes de publicar.
 */
function buildWhere(f: AudienceFilters): Prisma.StaffVenueWhereInput {
  const venue: Prisma.VenueWhereInput = {}

  if (f.targetVenueIds.length > 0) venue.id = { in: f.targetVenueIds }

  if (f.targetPlanTiers.length > 0) {
    const now = new Date()
    venue.OR = f.targetPlanTiers.map(tier => delPlanWhere(tier, now))
  }
  if (f.targetCategories.length > 0) {
    const tipos = (Object.keys(venueTypeToCategory) as VenueType[]).filter(t => f.targetCategories.includes(venueTypeToCategory[t]))
    venue.type = { in: tipos }
  }

  return {
    active: true,
    staff: { active: true },
    role: { in: f.audienceRoles },
    venue,
  }
}

/** Pares (persona, venue) a los que se reparte el anuncio. */
export async function resolveAudience(f: AudienceFilters): Promise<AudienceMember[]> {
  const filas = await prisma.staffVenue.findMany({
    where: buildWhere(f),
    select: { staffId: true, venueId: true },
  })
  return filas.map(r => ({ staffId: r.staffId, venueId: r.venueId }))
}

/**
 * Lo que ve el superadmin ANTES de publicar.
 *
 * Son DOS números distintos a propósito: una persona puede administrar varios
 * negocios, así que "37 negocios" y "37 personas" casi nunca coinciden.
 */
export async function countAudience(f: AudienceFilters): Promise<{ venues: number; people: number }> {
  const where = buildWhere(f)
  // 🔴 `groupBy`, NO `distinct`. El `distinct` de Prisma se resuelve EN MEMORIA del
  // cliente salvo que el generator active `nativeDistinct` — y este schema no lo activa,
  // así que habría traído todos los vínculos igual. `groupBy` sí baja a GROUP BY en SQL.
  // Esto corre en cada tecla del compositor: el cliente además debe debouncear.
  const [venues, people] = await Promise.all([
    prisma.staffVenue.groupBy({ by: ['venueId'], where }),
    prisma.staffVenue.groupBy({ by: ['staffId'], where }),
  ])
  return { venues: venues.length, people: people.length }
}
