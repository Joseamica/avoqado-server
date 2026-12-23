/**
 * Planes libres D5: «Sube a <plan>» sale del uso. Cada vez que alguien toca una función que su plan no incluye se anota (aquí), y el
 * correo de fin de plan (D4) pregunta `sugerenciaDeSubida`. El plan que manda lo lee `planQueManda` (el único lector); «¿ya la tiene?» lo
 * contesta el lector de acceso de la plataforma, el mismo de `checkFeatureAccess` (`venueHasFeatureAccess`; Comisiones, que también se da
 * por módulo, `venueHasCommissionsAccess`, como sus rutas); aquí no se decide.
 */
import prisma from '@/utils/prismaClient'
import { BadRequestError } from '@/errors/AppError'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import { venueHasCommissionsAccess, venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { ofertaVigente } from '@/services/billing/planOffer'
import { planQueManda } from './planQueManda'
import { puedeComprarOtroPlan } from './compraDePlan.service'
import { primerPlanQueLeSirve } from './planQueLeSirve'

/** Doble clic o tres toques seguidos de la misma persona a la misma función cuentan UNO si caen dentro de este margen. */
const MARGEN_DEL_DOBLE_TOQUE_MS = 60_000
const VENTANA_DE_TOQUES_MS = 30 * 86_400_000
/** Toques en la ventana a partir de los cuales una función cerrada empuja a subir de plan. */
const TOQUES_PARA_SUGERIR = 3

/** Si el negocio ya puede usar la función hoy, por cualquier camino. Comisiones es de doble concesión: módulo O plan (Codex b1d r3 #1). */
const yaLaTiene = (venueId: string, code: string) =>
  code === 'COMMISSIONS' ? venueHasCommissionsAccess(venueId) : venueHasFeatureAccess(venueId, code)

/**
 * Anota que `staffId` tocó `featureCode`, una función que su plan no incluye. «Existe» es estar en el catálogo, del que se arman los
 * planes (no en la tabla `Feature`: a varias que el panel cierra les falta su fila); otra es 400 `FUNCION_DESCONOCIDA` (nadie ensucia la
 * tabla con códigos inventados). Con planes libres apagado, o si el negocio ya la tiene hoy por cualquier camino (su plan, una compra
 * suelta, una concesión, cliente de antes), no se anota nada (Codex b1d r1 #6, r2 #3). El candado por persona+función hace que tres
 * clics en el mismo segundo, incluso concurrentes, cuenten uno. Sin ActivityLog: es un evento frecuente.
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
  if (!FEATURE_CATALOG.some(e => e.featureCode === featureCode)) throw new BadRequestError('Esa función no existe.', 'FUNCION_DESCONOCIDA')
  if (await yaLaTiene(venueId, featureCode)) return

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
 * El primer plan por encima del suyo, como la compra se lo vendería, que trae una función cerrada con 3 toques o más en los últimos
 * 30 días, o null.
 * «Su plan» es el que manda hoy; una función que el negocio ya tiene hoy por cualquier camino no empuja (Codex b1d r2 #3).
 */
export async function sugerenciaDeSubida(
  venueId: string,
  ahora: Date,
  reemplaza: string | null = null,
): Promise<{ planId: string; planName: string } | null> {
  const [actual, oferta, toques] = await Promise.all([
    // Sólo el botón «Sube a…» de un correo: lee degradando (ola 12).
    planQueManda(venueId, ahora, prisma, { degradar: true }),
    ofertaVigente(),
    prisma.toqueDeFuncionCerrada.groupBy({
      by: ['featureCode'],
      where: { venueId, createdAt: { gte: new Date(ahora.getTime() - VENTANA_DE_TOQUES_MS) } },
      _count: { _all: true },
    }),
  ])
  const tocadas = new Set<string>()
  for (const t of toques) if (t._count._all >= TOQUES_PARA_SUGERIR && !(await yaLaTiene(venueId, t.featureCode))) tocadas.add(t.featureCode)
  if (!tocadas.size) return null

  // Ola r6 (H): como la compra se lo vendería a ELLA (`primerPlanQueLeSirve`): nunca su plan, nunca Gratis, nunca una versión sin la función.
  const arriba = await primerPlanQueLeSirve(oferta, venueId, p => p.rango > actual.rango && p.features.some(f => tocadas.has(f)))
  if (!arriba) return null
  // «Sube a…» abre la misma compra que «Elegir»: la MISMA regla que la rechazaría (su 409) decide no ofrecerlo, en «Tu plan» y en el
  // correo (ola r7, ronda 1, M3). `reemplaza`: la suscripción que esa compra reemplazaría, si se sabe.
  if (!(await puedeComprarOtroPlan(venueId, ahora, reemplaza))) return null
  return { planId: arriba.id, planName: arriba.displayName }
}
