/**
 * Planes libres B4 (P6): lo que contesta cada pantalla de UNA sucursal, leída por su camino de verdad, para compararla con lo que se
 * escribió a mano. No decide nada: sólo lee y recorta.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '@/mcp/scope'
import { registerPlanAdminTools } from '@/mcp/tools/planAdmin'
import { registerSubscriptionTools } from '@/mcp/tools/subscriptions'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { estadoDeLasCandidatas, resultadoDeHoySql } from '@/services/billing/planOfferVersionsReport'
import type { CrmAccess } from '@/services/crm/access.service'
import { listClients } from '@/services/crm/clients.service'
import type { PlanState } from '@/services/dashboard/planState.service'
import { conciliarTiers } from '@/services/planesLibres/conciliadorDelTier.service'
import { getVenueSubscriptions } from '@/services/superadmin/subscription.service'
import { planStatus } from '@/services/support/data/capabilities/planStatus'
import type { DataScope } from '@/services/support/data/catalog'
import { checkRendered } from '@/services/support/data/check'
import { fmtDate } from '@/services/support/data/format'
import { renderPlan } from '@/services/support/data/planText'

type Corredor = (args: { venueId: string }) => Promise<{ content: Array<{ text: string }> }>

/** Una herramienta del MCP registrada de verdad, con una conexión que puede leer esa sucursal. */
export async function herramienta(nombre: 'subscription_status' | 'get_venue_plan_status', venueId: string) {
  const alcance = {
    staffId: 'c-pantallas',
    activeOrg: 'o-pantallas',
    allowedVenueIds: [venueId],
    perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions: ['*:*'] }]]),
  } as unknown as McpScope
  const registradas = new Map<string, Corredor>()
  const server = { tool: (...a: unknown[]) => registradas.set(a[0] as string, a[a.length - 1] as Corredor) } as never
  for (const registrar of [registerPlanAdminTools, registerSubscriptionTools]) registrar(server, alcance)
  return JSON.parse((await registradas.get(nombre)!({ venueId })).content[0].text)
}

/** «Tu plan», como lo contesta su ruta: lo de `getPlanState` y el nombre de hoy de su plan. */
export async function tuPlan(venueId: string): Promise<PlanState> {
  // Import diferido: el controlador carga medio panel, y la matriz (que simula Stripe a medias) no lo necesita.
  const { getVenuePlan } = await import('@/controllers/dashboard/venue.dashboard.controller')
  return new Promise<PlanState>((ver, fallar) => {
    const res = { status: () => ({ json: (cuerpo: { data: PlanState }) => ver(cuerpo.data) }) }
    void getVenuePlan({ params: { venueId } } as never, res as never, fallar)
  })
}

const EQUIPO = { staffId: 'cnadie0000000000000000001', isSuperadmin: true, ver: 'todos', configurar: true } as unknown as CrmAccess

/**
 * Las tres pantallas del equipo de Avoqado y la herramienta: «Suscripciones» = `subscription_status` (lo que usa, lo que se le cobra, el día
 * y el ingreso mensual), su renglón de «Clientes» (nivel, condición y mensualidad) y dónde cuenta hoy su organización en «Versiones».
 */
export async function renglon(venueId: string, vigente: PlanOfferDefinitionV2) {
  const ahora = new Date()
  const { organizationId, organization } = await prisma.venue.findUniqueOrThrow({
    where: { id: venueId },
    select: { organizationId: true, organization: { select: { name: true } } },
  })
  // «Clientes» lee la foto que deja esta pasada.
  await conciliarTiers(ahora)

  // La herramienta es la misma fila de «Suscripciones», sin los contratos (sólo sirven para corregirlos en el panel).
  const [fila] = await getVenueSubscriptions([venueId])
  const { venues } = await herramienta('subscription_status', venueId)
  expect(venues).toHaveLength(1)
  expect({ ...venues[0], contratosLocales: fila.contratosLocales }).toEqual(fila)
  const { planV2, obligacion, currentPeriodEnd, mrr } = fila

  const { rows } = await listClients(EQUIPO, { q: organization.name, altas: true, limit: 100 }, ahora)
  const { plan, ingreso } = rows.find(r => r.id === organizationId)!

  const [de, donde] = [Prisma.sql`"Organization" o`, Prisma.sql`o."id" = ${organizationId}`]
  const { rechazadas, ilegibles } = await estadoDeLasCandidatas(ahora, { de, donde })
  const rangos = Object.fromEntries(vigente.planes.map(p => [p.id, p.rango]))
  const [{ resultado }] = await prisma.$queryRaw<Array<{ resultado: string }>>(
    Prisma.sql`SELECT ${resultadoDeHoySql(ahora, rangos, rechazadas, ilegibles)} AS "resultado" FROM ${de} WHERE ${donde}`,
  )

  return {
    usa: planV2 ? { planId: planV2.planId, planName: planV2.planName, origen: planV2.origen } : null,
    cobro: obligacion
      ? {
          tipo: obligacion.tipo,
          planId: obligacion.planId,
          planName: obligacion.planName,
          importe: obligacion.importe,
          estado: obligacion.estado,
          el: obligacion.seCobraEl,
        }
      : null,
    fin: currentPeriodEnd,
    ingreso: mrr,
    clientes: [plan.nivel, plan.condicion, ingreso.mensualidad],
    versiones: resultado,
  }
}

const ZONA = 'America/Mexico_City'
/** Un día como lo escribe el bot. */
export const fecha = (d: Date) => fmtDate(d, ZONA)

/** El texto entero con que el bot contesta «¿qué plan tengo?», ya pasado por su propia revisión y sin la hora del corte. */
export async function bot(venueId: string): Promise<string> {
  const alcance = {
    venueId,
    organizationId: 'o',
    venueName: 'Negocio de prueba',
    timezone: ZONA,
    day: '',
    kycVerified: true,
    now: new Date(),
    rows: 5,
    openOrdersDays: 7,
    depositGroups: 2000,
    depositTimeoutMs: 3000,
  } as DataScope
  const respuesta = renderPlan(alcance, await planStatus.read(alcance, {}))
  expect(checkRendered(respuesta, ZONA)).toBe(true)
  return respuesta.text.replace(/ \(corte [^)]*\)/, '')
}
