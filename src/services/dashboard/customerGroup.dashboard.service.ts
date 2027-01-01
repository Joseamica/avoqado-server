/**
 * Customer Group Service (HTTP-Agnostic Business Logic)
 *
 * WHY: Customer segmentation (VIP, Regular, New) for targeted marketing, loyalty programs, and discounts.
 *
 * PATTERN: Thin Controller + Fat Service Architecture
 * - This service contains ALL business logic
 * - Controllers only orchestrate HTTP (extract params, call service, return response)
 * - Services know NOTHING about Express (req, res, next)
 * - This allows reusing logic in CLI tools, background jobs, tests
 *
 * Example Controller Usage:
 * ```typescript
 * export async function getCustomerGroups(req: Request, res: Response) {
 *   const { venueId } = req.params
 *   const query = req.query
 *   const result = await customerGroupService.getCustomerGroups(venueId, query)
 *   return res.status(200).json(result)
 * }
 * ```
 */

import { BadRequestError, NotFoundError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { logAction } from './activity-log.service'
import { getContext } from '@/observability/executionContext'

/**
 * Get all customer groups for a venue with pagination and search
 */
export async function getCustomerGroups(
  venueId: string,
  options: {
    page?: number
    pageSize?: number
    search?: string
  } = {},
) {
  const page = options.page || 1
  const pageSize = options.pageSize || 20
  const skip = (page - 1) * pageSize

  const whereCondition: any = {
    venueId, // ✅ CRITICAL: Multi-tenant filter
  }

  // Search by name or description
  if (options.search) {
    whereCondition.OR = [
      { name: { contains: options.search, mode: 'insensitive' } },
      { description: { contains: options.search, mode: 'insensitive' } },
    ]
  }

  const [groups, totalCount] = await prisma.$transaction([
    prisma.customerGroup.findMany({
      where: whereCondition,
      skip,
      take: pageSize,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        name: true,
        description: true,
        color: true,
        autoAssignRules: true,
        active: true,
        createdAt: true,
        _count: {
          select: {
            customers: { where: { active: true } },
          },
        },
      },
    }),
    prisma.customerGroup.count({ where: whereCondition }),
  ])

  const totalPages = Math.ceil(totalCount / pageSize)

  return {
    data: groups.map(group => ({
      ...group,
      customerCount: group._count.customers,
      _count: undefined, // Remove _count from response
    })),
    meta: {
      totalCount,
      pageSize,
      currentPage: page,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  }
}

/**
 * Get a single customer group by ID with detailed stats
 */
export async function getCustomerGroupById(venueId: string, groupId: string) {
  const group = await prisma.customerGroup.findFirst({
    where: {
      id: groupId,
      venueId, // ✅ CRITICAL: Multi-tenant filter
    },
    include: {
      customers: {
        where: { active: true },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          totalSpent: true,
          totalVisits: true,
          loyaltyPoints: true,
          createdAt: true,
        },
        orderBy: { totalSpent: 'desc' },
      },
    },
  })

  if (!group) {
    throw new NotFoundError('El grupo de clientes no existe en este negocio')
  }

  // Calculate group statistics
  const stats = {
    totalCustomers: group.customers.length,
    totalSpent: group.customers.reduce((sum, c) => sum + c.totalSpent.toNumber(), 0),
    totalVisits: group.customers.reduce((sum, c) => sum + c.totalVisits, 0),
    totalLoyaltyPoints: group.customers.reduce((sum, c) => sum + c.loyaltyPoints, 0),
    avgSpentPerCustomer:
      group.customers.length > 0 ? group.customers.reduce((sum, c) => sum + c.totalSpent.toNumber(), 0) / group.customers.length : 0,
    avgVisitsPerCustomer:
      group.customers.length > 0 ? group.customers.reduce((sum, c) => sum + c.totalVisits, 0) / group.customers.length : 0,
  }

  return {
    ...group,
    customers: group.customers.map(c => ({
      ...c,
      totalSpent: c.totalSpent.toNumber(),
    })),
    stats,
  }
}

/**
 * Create a new customer group
 */
export async function createCustomerGroup(
  venueId: string,
  data: {
    name: string
    description?: string
    color?: string
    autoAssignRules?: any
    active?: boolean
  },
) {
  // Check for duplicate name in venue
  const existing = await prisma.customerGroup.findFirst({
    where: {
      venueId,
      name: data.name,
    },
  })

  if (existing) {
    throw new BadRequestError(`Ya existe un grupo de clientes llamado "${data.name}" en este negocio`)
  }

  const group = await prisma.customerGroup.create({
    data: {
      venueId,
      name: data.name,
      description: data.description,
      color: data.color || '#6B7280', // Default gray
      autoAssignRules: data.autoAssignRules,
      active: data.active,
    },
    include: {
      _count: {
        select: {
          customers: true,
        },
      },
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'CUSTOMER_GROUP_CREATED',
    entity: 'CustomerGroup',
    entityId: group.id,
    data: { name: group.name },
  })

  return {
    ...group,
    customerCount: group._count.customers,
    _count: undefined,
  }
}

/**
 * Update a customer group
 */
export async function updateCustomerGroup(
  venueId: string,
  groupId: string,
  data: {
    name?: string
    description?: string
    color?: string
    autoAssignRules?: any
    active?: boolean
  },
) {
  // Check if group exists and belongs to venue
  const existing = await prisma.customerGroup.findFirst({
    where: {
      id: groupId,
      venueId,
    },
  })

  if (!existing) {
    throw new NotFoundError('El grupo de clientes no existe en este negocio')
  }

  // Check for duplicate name (excluding current group)
  if (data.name) {
    const duplicate = await prisma.customerGroup.findFirst({
      where: {
        venueId,
        name: data.name,
        id: { not: groupId },
      },
    })

    if (duplicate) {
      throw new BadRequestError(`Ya existe un grupo de clientes llamado "${data.name}" en este negocio`)
    }
  }

  const group = await prisma.customerGroup.update({
    where: { id: groupId },
    data: {
      name: data.name,
      description: data.description,
      color: data.color,
      autoAssignRules: data.autoAssignRules,
      active: data.active,
    },
    include: {
      _count: {
        select: {
          customers: true,
        },
      },
    },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'CUSTOMER_GROUP_UPDATED',
    entity: 'CustomerGroup',
    entityId: group.id,
    data: { name: group.name },
  })

  return {
    ...group,
    customerCount: group._count.customers,
    _count: undefined,
  }
}

/**
 * Delete a customer group (soft delete)
 */
export async function deleteCustomerGroup(venueId: string, groupId: string) {
  const group = await prisma.customerGroup.findFirst({
    where: {
      id: groupId,
      venueId,
    },
  })

  if (!group) {
    throw new NotFoundError('El grupo de clientes no existe en este negocio')
  }

  // Soft delete - set active to false
  await prisma.customerGroup.update({
    where: { id: groupId },
    data: { active: false },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'CUSTOMER_GROUP_DELETED',
    entity: 'CustomerGroup',
    entityId: groupId,
    data: { name: group.name },
  })

  return { success: true, message: 'Customer group deleted successfully' }
}

/**
 * Bitácora de meter o sacar en lote: entrar a un grupo cambia lo que paga la persona (hz:2eb4740a:D14). Si nadie cambió, no hay nada
 * que contar. Hasta 100 ids, que son los que acepta la ruta; `total` siempre va completo.
 */
function registrarLote(action: string, venueId: string, group: { id: string; name: string }, cambiados: { id: string }[]) {
  if (cambiados.length === 0) return
  logAction({
    staffId: getContext()?.userId,
    venueId,
    action,
    entity: 'CustomerGroup',
    entityId: group.id,
    data: { name: group.name, total: cambiados.length, customerIds: cambiados.slice(0, 100).map(c => c.id) },
  })
}

/**
 * Assign customers to a group
 */
export async function assignCustomersToGroup(venueId: string, groupId: string, customerIds: string[]) {
  // Verify group exists and belongs to venue
  const group = await prisma.customerGroup.findFirst({
    where: {
      id: groupId,
      venueId,
    },
  })

  if (!group) {
    throw new NotFoundError('El grupo de clientes no existe en este negocio')
  }

  // Verify all customers exist and belong to venue
  const customers = await prisma.customer.findMany({
    where: {
      id: { in: customerIds },
      venueId,
      active: true,
    },
  })

  if (customers.length !== customerIds.length) {
    throw new BadRequestError('Uno o más clientes no existen en este negocio')
  }

  // Assign customers to group. Sólo a quien no estaba ya en él: lo que regresa es quién cambió de verdad (hz:2eb4740a:D14).
  const metidos = await withDeadlockRetry(
    tx =>
      tx.customer.updateManyAndReturn({
        where: {
          id: { in: customerIds },
          venueId,
          // Con `not` a secas, SQL deja fuera a quien no tiene grupo (null).
          OR: [{ customerGroupId: null }, { customerGroupId: { not: groupId } }],
        },
        data: {
          customerGroupId: groupId,
        },
        select: { id: true },
      }),
    { etiqueta: 'assignCustomersToGroup' },
  )
  registrarLote('CUSTOMERS_ASSIGNED_TO_GROUP', venueId, group, metidos)

  return {
    success: true,
    message: `${customerIds.length} customer(s) assigned to group "${group.name}"`,
    assignedCount: customerIds.length,
  }
}

/**
 * Remove customers from a group
 */
export async function removeCustomersFromGroup(venueId: string, groupId: string, customerIds: string[]) {
  // Verify group exists and belongs to venue
  const group = await prisma.customerGroup.findFirst({
    where: {
      id: groupId,
      venueId,
    },
  })

  if (!group) {
    throw new NotFoundError('El grupo de clientes no existe en este negocio')
  }

  // Remove customers from group (set customerGroupId to null)
  const sacados = await withDeadlockRetry(
    tx =>
      tx.customer.updateManyAndReturn({
        where: {
          id: { in: customerIds },
          venueId,
          customerGroupId: groupId,
        },
        data: {
          customerGroupId: null,
        },
        select: { id: true },
      }),
    { etiqueta: 'removeCustomersFromGroup' },
  )
  registrarLote('CUSTOMERS_REMOVED_FROM_GROUP', venueId, group, sacados)

  return {
    success: true,
    message: `${sacados.length} customer(s) removed from group "${group.name}"`,
    removedCount: sacados.length,
  }
}

/**
 * Get customer group statistics
 */
export async function getCustomerGroupStats(venueId: string) {
  const groups = await prisma.customerGroup.findMany({
    where: {
      venueId,
      active: true,
    },
    include: {
      customers: {
        // hz:575c6f3a:D1: las fichas eliminadas no cuentan en los números del grupo.
        where: { active: true },
        select: {
          totalSpent: true,
          totalVisits: true,
          loyaltyPoints: true,
        },
      },
    },
  })

  const stats = groups.map(group => ({
    id: group.id,
    name: group.name,
    color: group.color,
    customerCount: group.customers.length,
    totalSpent: group.customers.reduce((sum, c) => sum + c.totalSpent.toNumber(), 0),
    totalVisits: group.customers.reduce((sum, c) => sum + c.totalVisits, 0),
    totalLoyaltyPoints: group.customers.reduce((sum, c) => sum + c.loyaltyPoints, 0),
    avgSpentPerCustomer:
      group.customers.length > 0 ? group.customers.reduce((sum, c) => sum + c.totalSpent.toNumber(), 0) / group.customers.length : 0,
  }))

  return {
    totalGroups: groups.length,
    totalCustomersInGroups: groups.reduce((sum, g) => sum + g.customers.length, 0),
    groups: stats,
  }
}
