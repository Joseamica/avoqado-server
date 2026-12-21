/**
 * Mobile Inventory Transfer Service
 *
 * Inventory transfer management between locations for iOS/Android POS apps.
 * Uses the InventoryTransfer model with JSON items.
 */

import prisma from '../../utils/prismaClient'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { logAction } from '../dashboard/activity-log.service'

// ============================================================================
// LIST TRANSFERS
// ============================================================================

/**
 * List inventory transfers for a venue.
 */
export async function listTransfers(venueId: string, page: number, pageSize: number) {
  const skip = (page - 1) * pageSize

  const [transfers, total] = await Promise.all([
    prisma.inventoryTransfer.findMany({
      where: { venueId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.inventoryTransfer.count({ where: { venueId } }),
  ])

  return {
    transfers: await conNombres(transfers),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

// ============================================================================
// GET TRANSFER DETAIL
// ============================================================================

/**
 * Get a single transfer with details.
 */
export async function getTransfer(transferId: string, venueId: string) {
  const transfer = await prisma.inventoryTransfer.findFirst({
    where: { id: transferId, venueId },
  })

  if (!transfer) {
    throw new NotFoundError('Transferencia no encontrada')
  }

  return (await conNombres([transfer]))[0]
}

// ============================================================================
// CREATE TRANSFER
// ============================================================================

interface TransferItem {
  productId: string
  productName: string
  quantity: number
}

interface CreateTransferParams {
  venueId: string
  staffId: string
  fromLocationName: string
  toLocationName: string
  items: TransferItem[]
  notes?: string
}

/**
 * Create a new inventory transfer.
 */
export async function createTransfer(params: CreateTransferParams) {
  const { venueId, staffId, fromLocationName, toLocationName, items, notes } = params

  if (!fromLocationName || !toLocationName) {
    throw new BadRequestError('fromLocationName y toLocationName son requeridos')
  }

  if (!items || items.length === 0) {
    throw new BadRequestError('Se requiere al menos un producto')
  }

  // El nombre sale de la sesión, no de la app: las instaladas no lo mandan (hz:8a5afd58:D7)
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } })

  const transfer = await prisma.inventoryTransfer.create({
    data: {
      venueId,
      fromLocationName: fromLocationName.trim(),
      toLocationName: toLocationName.trim(),
      status: 'DRAFT',
      notes: notes || null,
      itemsJson: JSON.stringify(items),
      createdById: staffId,
      createdByName: nombreCompleto(staff),
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'INVENTORY_TRANSFER_CREATED',
    entity: 'InventoryTransfer',
    entityId: transfer.id,
    data: {
      from: fromLocationName,
      to: toLocationName,
      itemCount: items.length,
      source: 'MOBILE',
    },
  })

  return formatTransfer(transfer)
}

// ============================================================================
// UPDATE STATUS
// ============================================================================

const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['IN_TRANSIT', 'CANCELLED'],
  IN_TRANSIT: ['COMPLETED', 'CANCELLED'],
}

// Los mismos nombres que muestran las apps
const ESTADO_EN_PANTALLA: Record<string, string> = {
  DRAFT: 'Borrador',
  IN_TRANSIT: 'En tránsito',
  COMPLETED: 'Completado',
  CANCELLED: 'Cancelado',
}

const yaEsta = (actual: string, pedido: string) =>
  new BadRequestError(
    `La transferencia ya está «${ESTADO_EN_PANTALLA[actual] ?? actual}»: no se puede pasar a «${ESTADO_EN_PANTALLA[pedido] ?? pedido}».`,
  )

/**
 * Update the status of an inventory transfer.
 */
export async function updateStatus(transferId: string, venueId: string, newStatus: string, staffId: string, fromStatus?: string) {
  const transfer = await prisma.inventoryTransfer.findFirst({
    where: { id: transferId, venueId },
  })

  if (!transfer) {
    throw new NotFoundError('Transferencia no encontrada')
  }

  // La tablet vio otro estado (otra ya la envió o la canceló): no se guarda sobre lo que el usuario no vio (Codex r1 #1)
  if (fromStatus && fromStatus !== transfer.status) throw yaEsta(transfer.status, newStatus)
  const allowed = VALID_TRANSITIONS[transfer.status] || []
  if (!allowed.includes(newStatus)) throw yaEsta(transfer.status, newStatus)

  // Sólo guarda si sigue como la leímos: si otra tablet la cambió en medio, a ésta no le sale «listo» (hz:a96be2f0:D2)
  const [updated] = await prisma.inventoryTransfer.updateManyAndReturn({
    where: { id: transferId, venueId, status: transfer.status },
    data: { status: newStatus as any },
  })
  if (!updated) {
    const ahora = await prisma.inventoryTransfer.findFirst({ where: { id: transferId, venueId }, select: { status: true } })
    if (!ahora) throw new NotFoundError('Transferencia no encontrada')
    throw yaEsta(ahora.status, newStatus)
  }

  // If completing the transfer, create inventory movements
  if (newStatus === 'COMPLETED' && transfer.itemsJson) {
    try {
      const items: TransferItem[] = JSON.parse(transfer.itemsJson)
      for (const item of items) {
        // Find product inventory
        const inventory = await prisma.inventory.findFirst({
          where: {
            product: { id: item.productId, venueId },
          },
        })

        if (inventory) {
          const previousStock = Number(inventory.currentStock)
          // For transfers, the source location loses stock
          // In a single-venue model this is tracked as metadata
          await prisma.inventoryMovement.create({
            data: {
              inventoryId: inventory.id,
              type: 'TRANSFER',
              quantity: item.quantity,
              previousStock,
              newStock: previousStock, // Stock stays same in single-venue (metadata only)
              reason: `Transferencia de ${transfer.fromLocationName} a ${transfer.toLocationName}`,
              reference: transfer.id,
              createdBy: staffId,
            },
          })
        }
      }
    } catch {
      // If JSON parsing fails, skip inventory movements
    }
  }

  logAction({
    staffId,
    venueId,
    action: 'INVENTORY_TRANSFER_STATUS_UPDATED',
    entity: 'InventoryTransfer',
    entityId: transfer.id,
    data: { from: transfer.status, to: newStatus, source: 'MOBILE' },
  })

  // Ya quedó guardado: si falla la consulta del nombre, no se contesta como error. Al leer sí, y la app conserva lo que tenía.
  return (await conNombres([updated]).catch(() => [formatTransfer(updated)]))[0]
}

// ============================================================================
// HELPERS
// ============================================================================

function nombreCompleto(staff?: { firstName: string; lastName: string } | null) {
  return staff ? [staff.firstName, staff.lastName].filter(Boolean).join(' ') : ''
}

/** Las filas guardadas con el «Staff» de antes muestran al leerse el nombre de quien las creó (hz:8a5afd58:D7). */
async function conNombres(transfers: any[]) {
  const ids = [...new Set(transfers.filter(t => t.createdByName === 'Staff' && t.createdById).map(t => t.createdById as string))]
  const staff = ids.length
    ? await prisma.staff.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true }, take: ids.length })
    : []
  const nombres = new Map(staff.map(s => [s.id, nombreCompleto(s)]))
  const nombreDe = (id: string | null) => (id ? nombres.get(id) || 'Usuario eliminado' : '')

  return transfers.map(t => formatTransfer(t.createdByName === 'Staff' ? { ...t, createdByName: nombreDe(t.createdById) } : t))
}

function formatTransfer(transfer: any) {
  let items: any[] = []
  if (transfer.itemsJson) {
    try {
      items = JSON.parse(transfer.itemsJson)
    } catch {
      items = []
    }
  }

  return {
    id: transfer.id,
    venueId: transfer.venueId,
    fromLocationName: transfer.fromLocationName,
    toLocationName: transfer.toLocationName,
    status: transfer.status,
    notes: transfer.notes,
    // Las apps exigen un `id` por renglón para pintar la lista; no se guarda (hz:8a5afd58:D1)
    items: items.map((item, i) => ({ ...item, id: `${transfer.id}-${i}` })),
    createdById: transfer.createdById,
    createdByName: transfer.createdByName,
    createdAt: transfer.createdAt.toISOString(),
    updatedAt: transfer.updatedAt.toISOString(),
  }
}
