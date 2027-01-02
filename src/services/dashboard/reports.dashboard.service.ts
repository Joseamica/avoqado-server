/**
 * Dashboard Reports Service
 *
 * Financial and operational reports for venue management.
 */

import prisma from '@/utils/prismaClient'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import { diaDeLaFecha } from '@/services/workOrders/reglas'
import { debeDesde, folioDeEncargo } from '../shared/cuentaDeEncargo'
import { duenoDeLaCuenta, NO_ES_COBRO_DEL_MOMENTO } from '../shared/porCobrar'

/**
 * Pay-Later Aging Report
 *
 * Returns all pay-later orders grouped by age brackets (0-30, 31-60, 61-90, 90+ days)
 * with summary totals and detailed order information.
 */
export async function getPayLaterAgingReport(venueId: string) {
  const now = new Date()

  // Helper function to calculate days old
  const daysOld = (cuenta: Parameters<typeof debeDesde>[0]) => {
    const diffMs = now.getTime() - debeDesde(cuenta).getTime()
    return Math.floor(diffMs / (1000 * 60 * 60 * 24))
  }

  // Fetch all pay-later orders (PENDING/PARTIAL + has customer), sin los cobros del momento que fallaron (`porCobrar.ts`)
  // y sin canceladas ni borradas, la misma regla que el saldo del cliente y su «Liquidar todo».
  const payLaterOrders = await prisma.order.findMany({
    where: {
      venueId,
      paymentStatus: { in: ['PENDING', 'PARTIAL'] },
      remainingBalance: { gt: 0 },
      status: { notIn: ['CANCELLED', 'DELETED'] },
      orderCustomers: { some: {} }, // Must have customer linkage
      ...NO_ES_COBRO_DEL_MOMENTO,
    },
    include: {
      orderCustomers: {
        include: {
          customer: {
            select: {
              firstName: true,
              lastName: true,
              phone: true,
            },
          },
        },
      },
      table: {
        select: {
          number: true,
        },
      },
      workOrder: { select: { number: true, deliveredAt: true, creditDueOn: true } },
    },
    orderBy: { createdAt: 'asc' }, // Oldest first
  })
  // La de un encargo se debe desde que se entregó: se ordena por la fecha que se enseña. Las demás quedan como llegaron.
  payLaterOrders.sort((a, b) => +debeDesde(a) - +debeDesde(b))

  // Categorize by age
  const aging_0_30 = payLaterOrders.filter(o => daysOld(o) <= 30)
  const aging_31_60 = payLaterOrders.filter(o => daysOld(o) > 30 && daysOld(o) <= 60)
  const aging_61_90 = payLaterOrders.filter(o => daysOld(o) > 60 && daysOld(o) <= 90)
  const aging_90_plus = payLaterOrders.filter(o => daysOld(o) > 90)

  // Helper to sum remaining balance
  const sumBalance = (orders: typeof payLaterOrders) => orders.reduce((sum, o) => sum + Number(o.remainingBalance), 0)

  // Format orders for response
  const formatOrders = (orders: typeof payLaterOrders) =>
    orders.map(o => {
      // El titular, no el primer vínculo que llegue: una cuenta puede llevar acompañantes (Codex código r4 #3, hz:e255fb63:D1).
      const dueno = duenoDeLaCuenta(o)
      const deQuien = o.orderCustomers.find(c => c.customerId === dueno) ?? o.orderCustomers[0]
      return {
        id: o.id,
        orderNumber: o.orderNumber,
        total: Number(o.total),
        paidAmount: Number(o.paidAmount),
        remainingBalance: Number(o.remainingBalance),
        daysOld: daysOld(o),
        createdAt: o.createdAt,
        tableName: o.table?.number || null,
        customerId: deQuien?.customerId ?? null,
        customer: deQuien ? { name: nombreDeLaClienta(deQuien.customer) ?? '', phone: deQuien.customer.phone } : null,
        ...(o.workOrder && {
          workOrderId: o.workOrderId,
          folio: folioDeEncargo(o.workOrder.number),
          dueOn: o.workOrder.creditDueOn && diaDeLaFecha(o.workOrder.creditDueOn),
        }),
      }
    })

  return {
    summary: {
      aging_0_30_total: sumBalance(aging_0_30),
      aging_0_30_count: aging_0_30.length,
      aging_31_60_total: sumBalance(aging_31_60),
      aging_31_60_count: aging_31_60.length,
      aging_61_90_total: sumBalance(aging_61_90),
      aging_61_90_count: aging_61_90.length,
      aging_90_plus_total: sumBalance(aging_90_plus),
      aging_90_plus_count: aging_90_plus.length,
      total_balance: sumBalance(payLaterOrders),
      total_count: payLaterOrders.length,
    },
    orders: {
      aging_0_30: formatOrders(aging_0_30),
      aging_31_60: formatOrders(aging_31_60),
      aging_61_90: formatOrders(aging_61_90),
      aging_90_plus: formatOrders(aging_90_plus),
    },
  }
}
