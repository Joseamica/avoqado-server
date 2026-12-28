/**
 * Catálogo de «Cobros por servicio» de una sucursal (hz:bbceb700:D9): lo que el dueño da de alta y la tablet, la terminal y el MCP ofrecen o
 * ponen solo en una mesa (`service-charge.mobile.service.ts`).
 *
 * - Cambiar o apagar uno NO mueve las cuentas abiertas: `OrderServiceCharge` guarda su propia copia, y la regla «desde N personas» sólo
 *   se revisa en las cuentas que se abren después de su último cambio (`syncAutomaticServiceChargesInTransaction`).
 * - Se apaga, no se borra. Un solo nombre activo por sucursal.
 * - El valor lleva el IVA adentro y siempre lo causa (`ivaDeOrden.ts`): es ingreso del negocio; la propina va por su propio flujo.
 */
import { Prisma, ServiceCharge, ServiceChargeType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { esPorcentajeValido, PORCENTAJE_INVALIDO } from '../../schemas/dashboard/serviceCharge.schema'
import { TOPE_POR_SUCURSAL } from '../shared/cargoPorRenglones'
import { logAction } from './activity-log.service'
import { normalizeTenderName as sinAcentosNiMayusculas } from './tenderType.dashboard.service'

export interface ServiceChargeInput {
  name: string
  type: ServiceChargeType
  value: number
  /** Desde cuántas personas se pone solo; vacío = sólo a mano. */
  autoApplyMinCovers?: number | null
}
export type ServiceChargeChanges = Partial<ServiceChargeInput> & { active?: boolean }

const paraLeer = (c: ServiceCharge) => ({
  id: c.id,
  name: c.name,
  type: c.type,
  value: Number(c.value),
  autoApplyMinCovers: c.autoApplyMinCovers,
  active: c.active,
  updatedAt: c.updatedAt,
})

const limpiar = (name: string) => name.trim().replace(/\s+/g, ' ')

/** Dos altas o ediciones a la vez en la misma sucursal van una después de la otra: el nombre y el tope se revisan con esto tomado. */
const tomarCatalogo = (tx: Prisma.TransactionClient, venueId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`service-charges:${venueId}`}, 0))`

const leerCatalogo = (db: Pick<Prisma.TransactionClient, 'serviceCharge'>, venueId: string) =>
  db.serviceCharge.findMany({
    where: { venueId },
    orderBy: [{ active: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    take: TOPE_POR_SUCURSAL,
  })

function exigirNombreLibre(filas: ServiceCharge[], name: string, exceptoId?: string) {
  if (filas.some(f => f.active && f.id !== exceptoId && sinAcentosNiMayusculas(f.name) === sinAcentosNiMayusculas(name))) {
    throw new ConflictError(`Ya tienes un cobro por servicio encendido que se llama «${name}».`)
  }
}

/** Para un alta: nombre libre y lugar en el catálogo. */
export async function exigirQueCabe(db: Pick<Prisma.TransactionClient, 'serviceCharge'>, venueId: string, name: string) {
  const filas = await leerCatalogo(db, venueId)
  exigirNombreLibre(filas, limpiar(name))
  if (filas.length >= TOPE_POR_SUCURSAL) {
    throw new BadRequestError(
      `Una sucursal puede tener hasta ${TOPE_POR_SUCURSAL} cobros por servicio. Edita o enciende uno de los que ya tienes.`,
    )
  }
}

/** Para una edición: el porcentaje como quedaría y el nombre libre si queda encendido. */
export async function exigirCambioPosible(
  db: Pick<Prisma.TransactionClient, 'serviceCharge'>,
  venueId: string,
  actual: Pick<ServiceCharge, 'id' | 'name' | 'type' | 'active'> & { value: Prisma.Decimal | number },
  cambios: ServiceChargeChanges,
) {
  if ((cambios.type ?? actual.type) === 'PERCENTAGE' && !esPorcentajeValido(cambios.value ?? Number(actual.value))) {
    throw new BadRequestError(PORCENTAJE_INVALIDO)
  }
  // Encendido con nombre nuevo, o que se vuelve a encender. Apagar siempre se puede.
  if ((cambios.active ?? actual.active) && (cambios.name !== undefined || !actual.active)) {
    exigirNombreLibre(await leerCatalogo(db, venueId), limpiar(cambios.name ?? actual.name), actual.id)
  }
}

/** Encendidos y apagados: lo apagado se ve. */
export async function listServiceChargeCatalog(venueId: string) {
  return (await leerCatalogo(prisma, venueId)).map(paraLeer)
}

/** `procedencia`: lo que el MCP agrega a la bitácora (`mcpProvenance`), para no dejar dos entradas de un cambio. */
export async function createServiceCharge(
  venueId: string,
  input: ServiceChargeInput,
  performedBy?: string,
  procedencia: Record<string, string> = {},
) {
  const name = limpiar(input.name)
  const creado = await prisma.$transaction(async tx => {
    await tomarCatalogo(tx, venueId)
    await exigirQueCabe(tx, venueId, name)
    return tx.serviceCharge.create({
      data: {
        venueId,
        name,
        type: input.type,
        value: new Prisma.Decimal(input.value),
        taxable: true,
        autoApplyMinCovers: input.autoApplyMinCovers ?? null,
      },
    })
  })
  const { id, updatedAt: _u, ...data } = paraLeer(creado)
  void logAction({
    staffId: performedBy,
    venueId,
    action: 'SERVICE_CHARGE_CREATED',
    entity: 'ServiceCharge',
    entityId: id,
    data: { ...data, ...procedencia },
  })
  return paraLeer(creado)
}

/** `visto`: el `updatedAt` que tenía en pantalla quien edita. Si alguien más ya lo cambió, 409 y no se escribe nada. */
export async function updateServiceCharge(
  venueId: string,
  serviceChargeId: string,
  visto: Date,
  cambios: ServiceChargeChanges,
  performedBy?: string,
  procedencia: Record<string, string> = {},
) {
  const { antes, despues } = await prisma.$transaction(async tx => {
    await tomarCatalogo(tx, venueId)
    const actual = await tx.serviceCharge.findFirst({ where: { id: serviceChargeId, venueId } })
    if (!actual) throw new NotFoundError('Cobro por servicio no encontrado.')

    const name = cambios.name === undefined ? actual.name : limpiar(cambios.name)
    await exigirCambioPosible(tx, venueId, actual, cambios)

    const { count } = await tx.serviceCharge.updateMany({
      where: { id: serviceChargeId, venueId, updatedAt: visto },
      data: {
        ...(cambios.name !== undefined && { name }),
        ...(cambios.type !== undefined && { type: cambios.type }),
        ...(cambios.value !== undefined && { value: new Prisma.Decimal(cambios.value) }),
        ...(cambios.autoApplyMinCovers !== undefined && { autoApplyMinCovers: cambios.autoApplyMinCovers }),
        ...(cambios.active !== undefined && { active: cambios.active }),
      },
    })
    if (count === 0)
      throw new ConflictError(
        'Alguien más cambió este cobro mientras lo editabas. Revisa cómo quedó e intenta de nuevo.',
        'SERVICE_CHARGE_CHANGED',
      )
    return { antes: actual, despues: await tx.serviceCharge.findFirstOrThrow({ where: { id: serviceChargeId, venueId } }) }
  })

  const viejo = paraLeer(antes) as Record<string, unknown>
  const tocados = Object.keys(cambios).filter(k => cambios[k as keyof ServiceChargeChanges] !== undefined)
  void logAction({
    staffId: performedBy,
    venueId,
    action: 'SERVICE_CHARGE_UPDATED',
    entity: 'ServiceCharge',
    entityId: serviceChargeId,
    data: {
      name: antes.name,
      antes: Object.fromEntries(tocados.map(k => [k, viejo[k]])),
      despues: Object.fromEntries(tocados.map(k => [k, cambios[k as keyof ServiceChargeChanges]])),
      ...procedencia,
    } as Prisma.InputJsonValue,
  })
  return paraLeer(despues)
}
