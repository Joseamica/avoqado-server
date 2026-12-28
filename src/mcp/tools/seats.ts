import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { StaffRole } from '@prisma/client'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { auditMcpWrite, mcpProvenance } from '../audit'
import {
  equipoAlPasarAGratis,
  getVenueSeatStatus,
  getDowngradePreview,
  previewSeatCapReactivation,
  reactivateSeatCapSuspended,
  scheduleDowngradeToFree,
} from '@/services/dashboard/seatReconciliation.service'
import { cancellationAuditData, cancellationFields } from '@/services/shared/cancellationReason'
import { getPlanState, type PlanState } from '@/services/dashboard/planState.service'
import { getPendingInvitationCount } from '@/services/access/seatCap.service'
import { GRANDFATHER_SELECT, resolveGrandfathered } from '@/services/access/grandfather'
import prisma from '@/utils/prismaClient'
import { cayoEnOtro, porQueNo } from '../loQueSeVio'
import { estadoDelPlan } from '@/services/planesLibres/planQueManda'
import { quitarTarjeta, YA_SE_HABIA_COBRADO } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { nombresDeLasObligaciones } from '@/services/planesLibres/obligacionPublica'
import { enLista } from '@/services/credits/coberturaDelSaldo'

/** Hasta cuándo conserva el plan clásico: debiendo un pago manda el plazo para pagarlo, aunque ya estuviera cancelado. Sin acceso, null. */
function hastaCuando(p: PlanState): string | null {
  if (p.state === 'suspended' || p.state === 'canceled') return null
  return p.state === 'past_due' ? (p.trialEndsAt ?? p.gracePeriodEndsAt) : p.currentPeriodEnd
}

/** Cómo termina el plan clásico al bajarlo, según cómo esté hoy: lo que hace `cancelPlan` en cada caso. */
function comoTermina(p: PlanState, plan: string, fecha: (iso: string) => string): string {
  const hasta = hastaCuando(p)
  if (p.cancelAtPeriodEnd && (p.state === 'suspended' || p.state === 'canceled'))
    return `El ${plan} ya estaba cancelado y hoy no está activo.`
  if (p.cancelAtPeriodEnd) return `El ${plan} ya estaba cancelado y termina ${hasta ? `el ${fecha(hasta)}` : 'al acabar su periodo'}.`
  if (p.state === 'suspended') return `El ${plan} está suspendido por un pago pendiente: se cancela y ya no se intentará cobrarlo.`
  if (p.state === 'canceled') return `El ${plan} ya no está activo: se cancela su suscripción para que no se renueve.`
  if (p.state === 'past_due')
    return `Se cancela el ${plan} y ya no se intentará cobrar el pago pendiente: lo conservas ${hasta ? `hasta el ${fecha(hasta)}` : 'hasta que acabe tu plazo para pagar'}.`
  return `Se cancela el ${plan}: lo conservas ${hasta ? `hasta el ${fecha(hasta)}` : 'hasta que acabe el periodo'} y ya no se renueva.`
}

/**
 * MCP tools for the Free-tier seat cap + Pro→Free downgrade reconciliation:
 *  - get_venue_seat_status     (read)  — cap / current / can-add / exempt / limite (the plan of that cap and the one that gives more)
 *  - get_venue_downgrade_preview (read) — who'd be affected by a downgrade
 *  - downgrade_venue_to_free   (write) — schedule the downgrade keeping ≤2 users
 *  - reactivate_seat_cap_suspended_users (write) — «Volver a activarlas»: bring back whom the cap turned off
 * Kept in lockstep with the dashboard plan portal + seatReconciliation.service.
 */
export function registerSeatTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'get_venue_seat_status',
    'User-seat status for a venue you can access, on the Free tier or on a plan with its own user cap: the seat cap (null = unlimited on a paid plan or grandfathered venue), how many seats are in use right now broken down into ACTIVE non-support users and OUTSTANDING (pending, not-yet-expired) invitations, the combined total, whether another user can still be invited/added, whether the venue is exempt (grandfathered) from the cap, and who the cap turned off (suspendedByCap: total and the most recent names; they do NOT come back by themselves when the plan is paid again — the owner brings them back with reactivate_seat_cap_suspended_users or «Volver a activarlas» in Equipo). When known, limite gives the name of the plan that sets the cap and the first plan with more seats (limite.sube; usuarios null = unlimited, sube null = none on sale has more: contact Avoqado). Pending invitations COUNT against the cap (a venue at the cap via pending invites can\'t send more). Answers "¿cuántos usuarios puedo tener? ¿ya llegué al límite (contando invitaciones pendientes)? ¿puedo agregar a alguien más?". Pass venueId. Read-only — does not add, remove or change any user.',
    {
      venueId: z.string().describe('Venue whose seat status to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('teams:read', venueId)
      const status = await getVenueSeatStatus(venueId)
      return text({
        venueId,
        cap: status.cap, // null = unlimited (paid plan or grandfathered)
        active: status.active, // active, non-SUPERADMIN users
        pending: status.pending, // outstanding (pending, not-yet-expired) invitations — also count against the cap
        current: status.current, // active + pending — total seats counting against the cap
        allowed: status.allowed, // whether one more seat can be added/invited right now
        exempt: status.exempt, // grandfathered → cap never enforced
        suspendedByCap: status.suspendedByCap, // turned off by the cap; nobody comes back alone (hz:4f44541a:D13)
        limite: status.limite, // the plan that sets the cap and the one that gives more seats (absent when not known)
      })
    },
  )

  server.tool(
    'get_venue_downgrade_preview',
    'Preview what a Pro→Free downgrade would require for a venue you can access. Free allows only 2 active users; if the venue has more, the owner must choose who stays and the rest get DEACTIVATED (not deleted) when the paid period ends; anyone who still does not fit then is deactivated automatically (pending invitations first, then the longest-inactive users). Returns whether a choice is required, the cap, the current active-user count, the max you may keep, and the roster to pick from (the OWNER is flagged isOwner and is always kept). Read-only — schedules nothing. To actually downgrade, use downgrade_venue_to_free.',
    {
      venueId: z.string().describe('Venue to preview the downgrade for (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('billing:subscriptions:read', venueId)
      // hz:11b514ad:D1: trae nombre, correo y puesto de cada persona; «Ver suscripciones» sólo no basta para leer al personal (el panel
      // la pide con «Gestionar suscripciones», que aquí sería escritura y una conexión de sólo lectura no podría usarla).
      guard.requirePermission('teams:read', venueId)
      const preview = await getDowngradePreview(venueId)
      return text(preview)
    },
  )

  server.tool(
    'downgrade_venue_to_free',
    "Schedule a Pro→Free downgrade for a venue you can access, choosing which users stay. The paid plan stops renewing and the venue keeps it until the date the preview gives in change.until (normally the end of the paid period; with a payment overdue, the deadline to pay it; null = it has no access today); when it drops to Free, every active user NOT in keepStaffVenueIds is DEACTIVATED (not deleted — once a paid plan has room the owner brings them back with reactivate_seat_cap_suspended_users; nobody comes back by themselves); with an empty list (accepted only when the venue is already at/under the cap) the current team stays, and anyone who no longer fits when it drops is deactivated automatically, pending invitations first and then the longest-inactive users. Free cap is 2 users; the OWNER must be included and is always kept. Reactivating the plan before that date cancels this. This WRITES — requires billing:subscriptions:manage. Call get_venue_downgrade_preview first to get the roster (staffVenueId values) and whether a choice is required. Returns the updated plan state. Optionally pass the owner's cancellation reason (reason) and a comment; they are kept with the plan change. If the venue is on one of the newer plans (e.g. Básico), the same call stops charging it instead (as «Tu plan» does): it is not renewed and what was already paid is respected (get_venue_plan_status says until when and what comes next), keepStaffVenueIds is not used and whoever no longer fits is deactivated automatically in the order above.",
    {
      venueId: z.string().describe('Venue to downgrade (must be in your scope)'),
      keepStaffVenueIds: z
        .array(z.string())
        .describe(
          'staffVenueId values to KEEP active on Free (≤2, MUST include the owner). Empty only when the venue is already at/under the cap.',
        ),
      ...cancellationFields,
      confirm: z.boolean().optional().describe('Must be true to actually schedule the downgrade; without it you get a preview'),
    },
    async ({ venueId, keepStaffVenueIds, reason, comment, confirm }) => {
      guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('billing:subscriptions:manage', venueId) // write gate (per-venue role)
      const why = cancellationAuditData({ reason, comment })
      // P2 (planes libres): con un plan nuevo (contrato local o híbrido v2) la baja es la de «Tu plan»: dejar de
      // cobrar (`quitarTarjeta`, que vuelve a decidir con su lectura estricta). El camino clásico de abajo sólo conoce
      // las suscripciones de Pro y Premium. Sólo con la marca del negocio se pregunta por el estado común (sin ella, como siempre).
      const marca = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { conContratosNuevos: true, name: true, timezone: true, ...GRANDFATHER_SELECT },
      })
      const dia = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: marca?.timezone || 'America/Mexico_City' })
      // Los nombres del equipo piden su propio permiso; sin él, cuántas personas.
      const verEquipo = guard.tienePermiso('teams:read', venueId)
      const cuantas = (n: number) => `${n} ${n === 1 ? 'persona' : 'personas'}`
      const lista = (personas: Array<{ staff: { firstName: string; lastName: string } }>) =>
        verEquipo ? personas.map(p => `${p.staff.firstName} ${p.staff.lastName}`.trim()) : personas.length ? [cuantas(personas.length)] : []
      const estado = marca?.conContratosNuevos ? await estadoDelPlan(venueId, new Date()) : null
      const nuevo = estado && (estado.manda.fuente === 'LOCAL' || estado.manda.fuente === 'HIBRIDO') ? estado.manda : null
      // Codex b2-s1 r1 #3: lo que se deja de cobrar es lo que ella autorizó pagar (`obligacion`, como «Tu plan»), no lo que usa hoy
      // (una cortesía Premium encima de su Básico con tarjeta deja de cobrar el Básico). Sin obligación no hay cobro que quitar.
      // Codex b2-s1 r2 #2: una suscripción v2 que todavía cobra sin cobertura (periodo reembolsado) también va por «Tu plan».
      const ob = estado?.obligacion ?? null
      if (estado && (nuevo || ob)) {
        // B4 P6: ni qué plan sigue ni cuándo: con un clásico debajo, una cortesía encima o el mes devuelto sería falso. Lo dice
        // `get_venue_plan_status`. Aquí van la regla y lo de HOY.
        if (!ob)
          return text({
            ok: true,
            nothingToCancel: true,
            message: `El plan ${nuevo!.planName} no tiene un cobro automático que quitar. No se cambió nada.`,
          })
        // También se detiene si la vista previa fue la del plan clásico y entretanto contrató uno nuevo.
        const otro = cayoEnOtro(['TU_PLAN', ob.id, ob.revision])
        if (otro) return otro
        if (!confirm) {
          // El nombre de la versión que ella autorizó, como «Tu plan».
          const nombres = await nombresDeLasObligaciones(new Map([[venueId, { ob, manda: estado.manda }]]))
          const cobrado = nombres.get(venueId)?.nombre ?? ob.planId
          const [{ tope, seQuedan, seVan, elegidos, lugares }, invitaciones] = await Promise.all([
            equipoAlPasarAGratis(venueId, null),
            getPendingInvitationCount(venueId),
          ])
          // El último día con acceso, como lo dice «Tu plan» al quitarlo.
          const llegaA = ob.sigueHasta && dia.format(new Date(ob.sigueHasta.getTime() - 1))
          const { manda } = estado
          const usaHoy =
            manda.fuente === 'NINGUNO'
              ? 'Hoy no tienes un plan activo.'
              : manda.planId === ob.planId
                ? null
                : `Hoy usas el plan ${manda.planName}.`
          const cuantasInv = (n: number) => `${n} ${n === 1 ? 'invitación' : 'invitaciones'}`
          // Las que ya no cabrían con el equipo de hoy: se cancelan antes de quitarle el acceso a alguien, y no se reactivan en Equipo.
          const canceladas = Math.max(0, invitaciones - lugares)
          const pasaria = [
            seVan.length && `${seVan.length > 1 ? 'perderían' : 'perdería'} el acceso ${enLista(lista(seVan))}`,
            canceladas && `se ${canceladas > 1 ? 'cancelarían' : 'cancelaría'} ${cuantasInv(canceladas)}`,
          ].filter(x => !!x) as string[]
          const siSobran = elegidos.length
            ? `Ya habías elegido quién se queda y así sigue${keepStaffVenueIds.length ? ', no con la selección de ahora' : ''}: al terminar ${seQuedan.length > 1 ? 'se quedan' : 'se queda'} ${enLista(lista(seQuedan))}, y quien no esté ahí pierde el acceso, nunca los propietarios.`
            : `Con este plan no se elige quién se queda${keepStaffVenueIds.length ? ', así que tu selección no se usa' : ''}: si al terminar ya no caben todos, pierden el acceso los que sobren, primero las invitaciones pendientes y luego quien lleve más tiempo sin entrar, nunca los propietarios.`
          const hoySon =
            cuantas(seQuedan.length + seVan.length) +
            (invitaciones ? ` y ${cuantasInv(invitaciones)} ${invitaciones === 1 ? 'pendiente' : 'pendientes'}` : '')
          return text({
            ok: false,
            requiresConfirmation: true,
            change: { label: 'Plan', from: cobrado, to: 'sin cobro automático', ...why },
            message: [
              `Se detendrá el cobro del plan ${cobrado}; lo que ya pagó se respeta${llegaA ? `: hoy llega hasta el ${llegaA}` : ''}.`,
              usaHoy,
              ...(resolveGrandfathered(marca)
                ? ['Tu equipo no cambia, porque este negocio no tiene tope de usuarios.']
                : [
                    siSobran,
                    `Sin otro plan caben ${tope}: con tu equipo de hoy (${hoySon}) ${pasaria.length ? enLista(pasaria) : 'nadie lo perdería'}.`,
                    `Nadie se borra: los vuelves a activar en Equipo${canceladas ? '; una invitación cancelada se tiene que volver a mandar' : ''}.`,
                  ]),
            ]
              .filter(Boolean)
              .join(' '),
          })
        }
        try {
          const { mensaje, quitada } = await quitarTarjeta(venueId, scope.staffId, { obligacionId: ob.id, revision: ob.revision })
          // La renovación se cobró justo antes: no se programó nada (se le pide repetir), y no se registra como baja.
          if (mensaje === YA_SE_HABIA_COBRADO) return text({ ok: false, error: mensaje })
          // Codex b2-s1 r2 #3: otra petición ya la había quitado: nada cambió y no se audita una baja que no hizo.
          if (!quitada) return text({ ok: true, nothingToCancel: true, mensaje })
          await auditMcpWrite(scope, {
            action: 'PLAN_DOWNGRADE_SCHEDULED',
            entity: 'Venue',
            entityId: venueId,
            venueId,
            data: { tier: 'FREE', planId: ob.planId, via: 'QUITAR_TARJETA', ...why },
          })
          return text({ ok: true, mensaje })
        } catch (err) {
          return text({ ok: false, error: (err as Error).message })
        }
      }
      let plan: PlanState
      let equipo: Awaited<ReturnType<typeof equipoAlPasarAGratis>>
      try {
        ;[plan, equipo] = await Promise.all([getPlanState(venueId), equipoAlPasarAGratis(venueId, keepStaffVenueIds)])
      } catch (err) {
        return text({ ok: false, error: (err as Error).message })
      }
      if (!plan.stripeSubscriptionId)
        return text({
          ok: false,
          error: plan.hasPlan
            ? 'No hay suscripción de Stripe que cancelar. Contacta a soporte.'
            : 'Esta sucursal no tiene un plan base activo.',
        })
      const { seQuedan, seVan, elegidos, tope } = equipo
      const invitaciones = await getPendingInvitationCount(venueId)
      const otro = cayoEnOtro([
        'CLASICO',
        [plan.stripeSubscriptionId, plan.state, plan.cancelAtPeriodEnd, hastaCuando(plan), plan.grandfathered],
        // Sin orden: que alguien cambie de puesto sin cambiar quién se queda no es otro resultado.
        seQuedan.map(p => p.id).sort(),
        seVan.map(p => p.id).sort(),
        invitaciones > 0,
      ])
      if (otro) return otro
      if (!confirm) {
        // High-impact (plan/billing + deactivates users) → never act on a vague request without confirmation.
        const nombre = plan.planName ?? 'actual'
        const hasta = hastaCuando(plan)
        const quedan = plan.grandfathered ? [...seQuedan, ...seVan] : seQuedan
        const van = plan.grandfathered ? [] : seVan
        const [stay, leave] = [lista(quedan), lista(van)]
        const canceladas = Math.max(0, invitaciones - equipo.lugares)
        // Quién se va se decide el día que termina, con el equipo de entonces: se dice con el de hoy y la regla.
        const quienes = plan.grandfathered
          ? 'tu equipo no cambia, porque este negocio no tiene tope de usuarios'
          : elegidos.length
            ? `se ${quedan.length > 1 ? 'quedan' : 'queda'} ${enLista(stay)}; ${van.length ? 'pierden' : 'pierde'} el acceso ${enLista([...leave, 'quien agregues después'])}. Los propietarios siempre se quedan: si llega otro y ya no hay lugar, puede ocupar el de alguien más`
            : `cabe todo tu equipo de hoy (${enLista(stay)}). Si entonces son más, pierde el acceso primero quien lleve más tiempo sin entrar, nunca los propietarios`
        return text({
          ok: false,
          requiresConfirmation: true,
          change: {
            label: 'Plan',
            from: plan.planTier,
            to: `FREE${hasta ? ` (el ${dia.format(new Date(hasta))})` : ''}`,
            until: hasta,
            keepUsers: quedan.length,
            stay,
            leave,
            ...why,
          },
          message: [
            comoTermina(plan, `${/^plan\b/i.test(nombre) ? '' : 'plan '}${nombre} de ${marca?.name}`, iso => dia.format(new Date(iso))),
            `Si al terminar no tienes otro plan, pasa a Gratis, de ${tope} usuarios: ${quienes}.`,
            leave.length ? 'Nadie se borra: con un plan que tenga lugar los vuelves a activar en Equipo.' : null,
            invitaciones && !plan.grandfathered
              ? `Las invitaciones pendientes que ya no quepan se cancelan: hoy ${canceladas ? `${canceladas > 1 ? 'serían' : 'sería'} ${canceladas} de ${invitaciones}` : 'caben todas'}.`
              : null,
          ]
            .filter(Boolean)
            .join(' '),
        })
      }
      try {
        const planState = await scheduleDowngradeToFree(venueId, keepStaffVenueIds, {
          reason,
          comment,
          staffId: scope.staffId,
          suscripcion: plan.stripeSubscriptionId,
          elegidos,
        })
        await auditMcpWrite(scope, {
          action: 'PLAN_DOWNGRADE_SCHEDULED',
          entity: 'Venue',
          entityId: venueId,
          venueId,
          data: { keepStaffVenueIds, tier: 'FREE', ...why },
        })
        return text({ ok: true, planState })
      } catch (err) {
        return text(porQueNo(err))
      }
    },
  )

  server.tool(
    'reactivate_seat_cap_suspended_users',
    "«Volver a activarlas»: bring back the users the plan's user cap turned off at a venue you can access. Paying a plan again never brings them back by itself. First call (no confirm): a preview of exactly who would come back — whom the cap turned off, still in the organization, not above your own role, most recently turned off first, only as many as the plan has room for (active users + pending invitations count). Pass staffVenueIds to preview only those. Then call again with confirm:true and the SAME staffVenueIds the preview returned in wouldRestore; only those can come back. WRITES (changes who can sign in) — requires teams:update.",
    {
      venueId: z.string().describe('Venue (must be in your scope)'),
      staffVenueIds: z
        .array(z.string())
        .min(1)
        .max(100)
        .optional()
        .describe('Who: for the preview, optional; with confirm:true, required — the wouldRestore ids of the preview'),
      confirm: z.boolean().optional().describe('Must be true to actually bring them back; without it you get a preview'),
    },
    async ({ venueId, staffVenueIds, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('teams:update', venueId)
      // Sin puesto conocido no prende a nadie (VIEWER no tiene a quién).
      const callerRole = scope.perVenueAccess.get(venueId)?.role ?? StaffRole.VIEWER
      const porQue = {
        NO_ROOM: 'ya no cabe en el plan',
        OUT_OF_REACH: 'tiene un puesto mayor al tuyo; pídeselo a quien administra el negocio',
        NOT_SUSPENDED: 'ya no estaba apagada por el tope (alguien la activó o la dio de baja)',
      } as const
      if (!confirm || !staffVenueIds?.length) {
        const [status, preview] = await Promise.all([
          getVenueSeatStatus(venueId),
          previewSeatCapReactivation(venueId, { callerRole, staffVenueIds }),
        ])
        // Con lista, el motivo de cada nombre (Codex c7 #5 y c8 #6), no la cuenta de la sucursal.
        const noVolverian = preview.wouldNotRestore.map(n => ({ staffVenueId: n.id, name: n.name ?? n.id, why: porQue[n.reason] }))
        const porNombre = noVolverian.map(n => `${n.name} ${n.why}`).join('; ')
        return text({
          ok: false,
          // Sin nadie que vuelva no hay nada que confirmar (Codex c4 #1): sin vista previa con nombres, el catálogo no da token,
          // y una confirmación posterior no puede prender a alguien que nunca se nombró aunque después se libere lugar.
          requiresConfirmation: preview.wouldRestore.length > 0,
          waiting: status.suspendedByCap.total,
          room: preview.room, // null = unlimited
          wouldRestore: preview.people.map(p => ({ staffVenueId: p.id, name: `${p.firstName} ${p.lastName}`.trim() })),
          // La confirmación queda atada a ESTA lista (Codex c3 #2): con confirm:true sólo vuelven los que aquí se nombraron,
          // aunque luego se libere más lugar.
          ...(preview.wouldRestore.length > 0 ? { staffVenueIds: preview.wouldRestore } : {}),
          ...(noVolverian.length > 0 ? { wouldNotRestore: noVolverian } : {}),
          message:
            preview.wouldRestore.length === 0 && noVolverian.length > 0
              ? `Nadie de la lista volvería: ${porNombre}.`
              : status.suspendedByCap.total === 0
                ? 'No hay nadie apagado por el tope de usuarios en esta sucursal.'
                : preview.wouldRestore.length === 0
                  ? // La razón que de verdad la frena (Codex c5 #6): mejorar el plan no ayuda si el plan tiene lugar.
                    preview.room === 0
                    ? `Hay ${status.suspendedByCap.total} persona(s) apagada(s) por el tope, pero el plan ya está lleno. Para volver a activarlas, mejora el plan.`
                    : `Hay ${status.suspendedByCap.total} persona(s) apagada(s) por el tope, pero ninguna está a tu alcance: tienen un puesto mayor al tuyo. Pídele a quien administra el negocio que las vuelva a activar.`
                  : `Esto volverá a activar a ${preview.wouldRestore.length} de las ${status.suspendedByCap.total} persona(s) apagada(s) por el tope (wouldRestore).${noVolverian.length > 0 ? ` No volverían: ${porNombre}.` : ''} Confirma con el operador y vuelve a llamar con confirm:true y esos mismos staffVenueIds.`,
        })
      }
      const result = await reactivateSeatCapSuspended(venueId, {
        actorStaffId: scope.staffId,
        callerRole,
        staffVenueIds,
        // Una sola entrada de bitácora, con la procedencia del MCP (Codex p2 #8).
        auditData: await mcpProvenance(scope),
      })
      // Lo que vio el SERVIDOR al escribir, no la vista previa (parada 2 de D13): quién no volvió y por qué.
      return text({
        ok: result.restored.length > 0,
        ...(result.restored.length > 0 ? {} : { error: 'No se volvió a activar a nadie: el motivo de cada persona va en notRestored.' }),
        restored: result.restored.length,
        restoredIds: result.restored,
        notRestored: result.notRestored.map(n => ({ staffVenueId: n.id, reason: n.reason, why: porQue[n.reason] })),
        remaining: result.remaining,
      })
    },
  )
}
