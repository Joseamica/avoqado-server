import { Request, Response, NextFunction } from 'express'
import { InvitationStatus, StaffRole } from '@prisma/client'
import {
  cuentasDeLaOrganizacion,
  exigirConfirmacionDePosiciones,
  tomarCandado as tomarCandadoDePosiciones,
} from '@/services/shared/candadoDePosiciones'
import { assertVenueHasNoDocumentLinksTx } from '../../services/document-requests/venueLinks.service'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import AppError from '../../errors/AppError'
import { generateValidatedSlug } from '../../utils/slugify'
import { logAction } from '../../services/dashboard/activity-log.service'
import { negocioCambioDeOrganizacionError } from '../../services/fiscal/exclusionContable'
import { traducirErrorDeIva } from '../../services/fiscal/normalizarIvaDeProducto'
import {
  bloquearOrganizacion,
  bloquearSedeExclusiva,
  historiaDeSede,
  sedeConPagoAlPersonalError,
} from '../../services/dashboard/staffPay/participacion'
import { PresupuestoDeEspera, tomarCandado } from '../../utils/esperaDeCandados'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { regresaComoMiembro } from '../../services/staffOrganization.service'
import {
  bulkCreateVenues as bulkCreateVenuesService,
  ValidationError as BulkValidationError,
} from '../../services/superadmin/bulkVenueCreation.service'

/**
 * Venues Superadmin Controller
 * Create venues and transfer them between organizations.
 *
 * Base path: /api/v1/dashboard/superadmin/venues
 */

/**
 * POST /venues
 * Create a new venue and assign it to an organization.
 */
export async function createVenue(req: Request, res: Response, next: NextFunction) {
  try {
    const { organizationId, name, type, timezone, currency, address, city, state } = req.body

    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true },
    })

    if (!organization) {
      return res.status(404).json({ error: `Organization ${organizationId} not found` })
    }

    // Generate unique slug
    let slug = generateValidatedSlug(name)

    // Ensure slug uniqueness by appending a suffix if needed
    const existingVenue = await prisma.venue.findUnique({ where: { slug } })
    if (existingVenue) {
      const suffix = Date.now().toString(36).slice(-4)
      slug = `${slug}-${suffix}`
    }

    const venue = await prisma.$transaction(async tx => {
      const newVenue = await tx.venue.create({
        data: {
          organizationId,
          name,
          slug,
          type: type || 'RESTAURANT',
          timezone: timezone || 'America/Mexico_City',
          currency: currency || 'MXN',
          address: address || null,
          city: city || null,
          state: state || null,
          status: 'PENDING_ACTIVATION',
        },
      })

      await tx.venueSettings.create({
        data: {
          venueId: newVenue.id,
        },
      })

      return newVenue
    })

    logger.info(`[VENUES_SUPERADMIN] Created venue "${name}" in org "${organization.name}"`, {
      venueId: venue.id,
      organizationId,
      slug,
    })

    return res.status(201).json({ venue })
  } catch (error) {
    logger.error('[VENUES_SUPERADMIN] Error creating venue', { error })
    next(error)
  }
}

/** El traslado declara su timeout (antes heredaba los 5 s de Prisma); su presupuesto de espera sale de él (B9: 6 s). */
const TIMEOUT_TRASLADO_MS = 10_000

/**
 * PATCH /venues/:venueId/transfer
 * Transfer a venue to a different organization.
 *
 * IVA por producto, plan 4: el trigger `Venue_trasladoIva_guard` impone la barrera (un negocio con pólizas no se mueve; uno
 * con IVA mixto no entra a una organización con contabilidad). Aquí se toman los candados en el orden global —las dos
 * organizaciones por id, luego el negocio—, se relee dentro de la transacción y se responde con lo que ésta devolvió.
 *
 * Pago al personal (fase 3, B9; diseño r7.1): el negocio se toma `FOR UPDATE` ANTES de mirar su historia, y una sede con
 * historia de pago al personal (ventanas o devengos) no se traslada: 409 SEDE_CON_PAGO_AL_PERSONAL. `FOR NO KEY UPDATE`
 * no bastaba: no choca con el `FOR KEY SHARE` de quien está escribiendo su primer devengo.
 *
 * Invitaciones (hz:f5c19a81:D1): las pendientes se van con el negocio, como su personal. Se cancelan las de Propietario y las de
 * «a todas las sucursales»: las dio la organización de antes y, movidas, darían poder sobre la nueva. También las que no son del origen.
 * Un bloqueo mutuo (40P01) repite la transacción completa: su cuerpo sólo toca la base, y lo de después del commit sale de su retorno.
 */
export async function transferVenue(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { targetOrganizationId } = req.body
    const authContext = (req as any).authContext
    const transferredBy = authContext?.userId || 'system'

    // Validate venue exists
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        name: true,
        organizationId: true,
        organization: { select: { name: true } },
      },
    })

    if (!venue) {
      return res.status(404).json({ error: `Venue ${venueId} not found` })
    }

    if (venue.organizationId === targetOrganizationId) {
      return res.status(400).json({ error: 'Venue is already in the target organization' })
    }

    // Validate target org exists
    const targetOrg = await prisma.organization.findUnique({
      where: { id: targetOrganizationId },
      select: { id: true, name: true },
    })

    if (!targetOrg) {
      return res.status(404).json({ error: `Target organization ${targetOrganizationId} not found` })
    }

    const sourceOrgName = venue.organization.name

    const resultado = await withDeadlockRetry(
      async tx => {
        // B9: el presupuesto de espera de TODA la transacción, creado al entrar (las dos organizaciones y el negocio).
        const presupuesto = PresupuestoDeEspera.para(TIMEOUT_TRASLADO_MS)
        // 1. El origen, ya dentro de la transacción: sigue donde se validó, o alguien lo movió.
        const [antes] = await tx.$queryRaw<Array<{ organizationId: string }>>`
        SELECT "organizationId" FROM "Venue" WHERE id = ${venueId}`
        if (antes?.organizationId !== venue.organizationId) throw negocioCambioDeOrganizacionError()
        const fromOrganizationId = antes.organizationId

        // 2. Las dos organizaciones en orden de id (el orden global: organización → negocio), una por una con el presupuesto.
        for (const organizationId of [fromOrganizationId, targetOrganizationId as string].sort()) {
          await bloquearOrganizacion(tx, organizationId, presupuesto)
        }

        // 2b. Candado de posiciones (tarifa al comercio, paso 1; Codex p12-r1 #1): sin configuración propia el negocio pasa a las
        // cuentas de la organización destino, y su tarifa de respaldo también cambia; eso se confirma antes de mover. Va DESPUÉS
        // de las organizaciones (no chocan con quien inserta filas que apuntan a ellas) y ANTES del candado exclusivo del negocio
        // (Codex p12-r3 #3 y r4 #1): así nadie del candado espera al negocio, y el negocio bloqueado —que hace esperar a los cobros
        // que insertan su pago— no espera ningún candado de posiciones ni de tarifas. Si otro traslado lo movió mientras tanto,
        // la relectura del paso 3 lo rechaza.
        await tomarCandadoDePosiciones(tx, { venueId }, targetOrganizationId as string)
        const configPropia = await tx.venuePaymentConfig.findUnique({
          where: { venueId },
          select: { primaryAccountId: true, secondaryAccountId: true, tertiaryAccountId: true },
        })
        const positionChanges = await exigirConfirmacionDePosiciones(tx, {
          objetivo: { venueId },
          siguiente: configPropia
            ? {
                PRIMARY: configPropia.primaryAccountId,
                SECONDARY: configPropia.secondaryAccountId,
                TERTIARY: configPropia.tertiaryAccountId,
              }
            : await cuentasDeLaOrganizacion(tx, targetOrganizationId as string),
          organizacionDespues: targetOrganizationId as string,
          siguienteCalculado: true,
          confirmaciones: req.body.positionConfirmations,
        })

        // 2c. Las invitaciones pendientes ANTES que el negocio (hz:f5c19a81:D1): aceptar toma la invitación y luego el negocio, y al
        // revés se trababan. También las vencidas («Reenviar» las revive). Una por una: cada espera cuenta contra el presupuesto.
        const pendientes = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' ORDER BY "id"`
        for (const { id } of pendientes) {
          await tomarCandado(tx, () => tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${id} FOR UPDATE`, { presupuesto })
        }

        // 3. El negocio bajo candado EXCLUSIVO: si ya no está en el origen, otro traslado ganó.
        const relectura = await bloquearSedeExclusiva(tx, venueId, presupuesto)
        if (relectura?.organizationId !== fromOrganizationId) throw negocioCambioDeOrganizacionError()

        await assertVenueHasNoDocumentLinksTx(tx, venueId)

        // 3b. Su historia de pago al personal, en OTRA sentencia y ya con el candado: ve lo que confirmó quien esperaba.
        if (await historiaDeSede(tx, venueId)) throw sedeConPagoAlPersonalError('trasladar')

        // 4. Quién trabaja en el negocio, leído dentro de la transacción.
        const staffIds = (await tx.staffVenue.findMany({ where: { venueId }, select: { staffId: true } })).map(sv => sv.staffId)

        // 5. Move venue to target org (el trigger `Venue_trasladoIva_guard` impone la barrera de IVA)
        await tx.venue.update({
          where: { id: venueId },
          data: { organizationId: targetOrganizationId },
        })

        // 5b. Sus invitaciones pendientes, releídas con el negocio ya tomado: nadie puede crear otra hasta el commit.
        const suyas = { venueId, status: InvitationStatus.PENDING }
        const { count: invitationsRevoked } = await tx.invitation.updateMany({
          where: {
            ...suyas,
            OR: [
              { role: StaffRole.OWNER },
              { permissions: { path: ['inviteToAllVenues'], equals: true } },
              // Traía otra organización desde un traslado anterior y ya no se podía aceptar: moverla la volvería válida (Codex r1 #4).
              { organizationId: { not: fromOrganizationId } },
            ],
          },
          data: { status: InvitationStatus.REVOKED },
        })
        const { count: invitationsMoved } = await tx.invitation.updateMany({
          where: suyas,
          data: { organizationId: targetOrganizationId },
        })

        // 6. Ensure each staff member has a StaffOrganization in the target org
        await regresaComoMiembro(targetOrganizationId as string, staffIds, tx)
        for (const staffId of staffIds) {
          await tx.staffOrganization.upsert({
            where: {
              staffId_organizationId: {
                staffId,
                organizationId: targetOrganizationId,
              },
            },
            create: {
              staffId,
              organizationId: targetOrganizationId,
              role: 'MEMBER',
              isPrimary: false,
              isActive: true,
            },
            update: {
              isActive: true,
              leftAt: null,
            },
          })
        }

        // 6b. Si el negocio que la recibe no tiene dueña, lo es la del negocio de antes que trabaja en esta sucursal: su ficha de
        // Propietario ya no le abre el negocio, y nadie más podría (hz:0817eb11:D2).
        let tieneDuena = true
        const duenaVigente = { role: 'OWNER', isActive: true, leftAt: null, staff: { active: true } } as const
        if (
          !(await tx.staffOrganization.findFirst({
            where: { organizationId: targetOrganizationId, ...duenaVigente },
            select: { id: true },
          }))
        ) {
          const suyasDeAntes = await tx.staffOrganization.findMany({
            where: {
              organizationId: fromOrganizationId,
              ...duenaVigente,
              staff: { active: true, venues: { some: { venueId, active: true } } },
            },
            select: { staffId: true },
            take: staffIds.length, // una por persona y organización (llave única)
          })
          await tx.staffOrganization.updateMany({
            where: { organizationId: targetOrganizationId, staffId: { in: suyasDeAntes.map(d => d.staffId) } },
            data: { role: 'OWNER' },
          })
          tieneDuena = suyasDeAntes.length > 0
        }

        // 7. La marca del destino y el negocio tal como quedó DENTRO de la transacción (la respuesta no relee después).
        const destino = await tx.organization.findUniqueOrThrow({
          where: { id: targetOrganizationId },
          select: { ivaMixtoAlgunaVez: true },
        })
        const updatedVenue = await tx.venue.findUnique({
          where: { id: venueId },
          include: {
            organization: { select: { id: true, name: true } },
          },
        })

        return {
          positionChanges,
          invitationsMoved,
          invitationsRevoked,
          fromOrganizationId,
          toOrganizationId: targetOrganizationId as string,
          staffMembersUpdated: staffIds.length,
          ivaMixtoDestino: destino.ivaMixtoAlgunaVez,
          targetHasOwner: tieneDuena,
          venue: updatedVenue,
        }
      },
      { etiqueta: 'transferVenue', timeout: TIMEOUT_TRASLADO_MS },
    )

    logger.info(`[VENUES_SUPERADMIN] Transferred venue "${venue.name}" from "${sourceOrgName}" to "${targetOrg.name}"`, {
      venueId,
      sourceOrganizationId: resultado.fromOrganizationId,
      targetOrganizationId,
      staffMembersUpdated: resultado.staffMembersUpdated,
      invitationsMoved: resultado.invitationsMoved,
      invitationsRevoked: resultado.invitationsRevoked,
      transferredBy,
    })

    void logAction({
      staffId: authContext?.userId ?? null,
      venueId,
      organizationId: resultado.toOrganizationId,
      action: 'VENUE_TRANSFERRED',
      entity: 'Venue',
      entityId: venueId,
      data: {
        positionChanges: resultado.positionChanges,
        fromOrganizationId: resultado.fromOrganizationId,
        toOrganizationId: resultado.toOrganizationId,
        staffMembersUpdated: resultado.staffMembersUpdated,
        invitationsMoved: resultado.invitationsMoved,
        invitationsRevoked: resultado.invitationsRevoked,
        ivaMixtoDestino: resultado.ivaMixtoDestino,
        targetHasOwner: resultado.targetHasOwner,
      },
    })

    return res.status(200).json({
      success: true,
      message: `Venue "${venue.name}" transferred from "${sourceOrgName}" to "${targetOrg.name}"`,
      venue: resultado.venue,
      staffMembersUpdated: resultado.staffMembersUpdated,
      // Sin dueña, nadie abre las pantallas del negocio hasta que SOPORTE la asigne.
      targetHasOwner: resultado.targetHasOwner,
    })
  } catch (error) {
    try {
      traducirErrorDeIva(error) // la barrera del trigger (P0001) sale como 409 con su motivo
    } catch (conflicto) {
      return next(conflicto)
    }
    // Un rechazo esperado (p. ej. el 409 de la relectura cuando otro traslado ganó) no es un fallo del servidor: no alerta.
    if (error instanceof AppError && error.statusCode < 500) {
      logger.warn('[VENUES_SUPERADMIN] Transfer rejected', { venueId: req.params.venueId, code: error.code, message: error.message })
    } else {
      logger.error('[VENUES_SUPERADMIN] Error transferring venue', { error })
    }
    next(error)
  }
}

/**
 * POST /venues/bulk
 * Create multiple venues in a single request (all-or-nothing).
 */
export async function bulkCreateVenues(req: Request, res: Response, next: NextFunction) {
  try {
    // Superadmin staff id is needed to mark KYC as verified-by when the
    // optional kycApproved override is set on any venue in the batch.
    const superadminStaffId = (req as any).authContext?.userId
    const result = await bulkCreateVenuesService({ ...req.body, superadminStaffId })

    logger.info(`[VENUES_SUPERADMIN] Bulk creation: ${result.summary.venuesCreated} venues created`, {
      venuesCreated: result.summary.venuesCreated,
      terminalsCreated: result.summary.terminalsCreated,
      paymentConfigsCreated: result.summary.paymentConfigsCreated,
    })

    return res.status(201).json(result)
  } catch (error) {
    if (error instanceof BulkValidationError) {
      return res.status(400).json({
        success: false,
        summary: {
          venuesCreated: 0,
          venuesFailed: 0,
          terminalsCreated: 0,
          terminalsFailed: 0,
          paymentConfigsCreated: 0,
        },
        venues: [],
        errors: [{ index: error.index, field: error.field, error: error.message }],
      })
    }
    logger.error('[VENUES_SUPERADMIN] Error in bulk venue creation', { error })
    next(error)
  }
}
