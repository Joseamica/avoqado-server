import { AreaTicketInventoryReservationMode, InventoryMethod, Prisma, StaffRole, TerminalStatus, TerminalType, Unit } from '@prisma/client'

import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import {
  addTicketToCheckout,
  createAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

/**
 * hz:090f52b0:D1, contra Postgres: un vale con un extra de SUSTITUCIÓN descuenta lo mismo con «Reservar al emitir»
 * (HOLD_AVAILABLE_STOCK) que con «Consumir al pagar» (NONE), y lo mismo que una venta normal: la sustitución sólo cuenta si
 * reemplaza un renglón variable (no opcional) de la receta ligado a su grupo. Antes, con «Reservar al emitir», se apartaba (y al
 * cobrar se consumía) el insumo de una sustitución en un producto por piezas o en una receta que no la usa.
 */
type Esperado = { producto?: string; base?: string; sustituto: string }
type Escena = { productId: string; modifierId: string; productoDe?: string; baseId?: string; sustitutoId: string; esperado: Esperado }

describe('Vales V7 — una sustitución descuenta lo mismo en los dos modos (hz:090f52b0:D1)', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let categoryId: string
  const issueDeviceUid = `sust-issue-${suffix}`
  const checkoutDeviceUid = `sust-caja-${suffix}`

  beforeAll(async () => {
    organizationId = (
      await prisma.organization.create({
        data: { name: `Vales sust ${suffix}`, email: `vales-sust-${suffix}@example.com`, phone: '5555555555' },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { organizationId, name: `Vales sust ${suffix}`, slug: `vales-sust-${suffix}`, seatCapExempt: true },
      })
    ).id
    await encenderIvaPorProducto(venueId)
    staffId = (
      await prisma.staff.create({ data: { email: `vales-sust-staff-${suffix}@example.com`, firstName: 'Caja', lastName: 'Sust' } })
    ).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })
    const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Cocina ${suffix}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
    await prisma.terminal.createMany({
      data: [
        {
          venueId,
          name: 'Cocina',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: issueDeviceUid,
          fulfillmentAreaId: area.id,
          canIssueAreaTickets: true,
        },
        {
          venueId,
          name: 'Caja',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: checkoutDeviceUid,
          canCheckoutAreaTickets: true,
        },
      ],
    })
    await prisma.venueAreaTicketSettings.create({
      data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
    })
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: `comida-${suffix}`, availableDays: [] } })).id
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.areaTicketFulfillment.deleteMany({ where: { fulfillmentArea: { venueId } } })
    await prisma.areaTicketPrintAttempt.deleteMany({ where: { areaTicket: { venueId } } })
    await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: { venueId } } })
    await prisma.paymentAllocation.deleteMany({ where: { payment: { venueId } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId } } })
    await prisma.modifier.deleteMany({ where: { group: { venueId } } })
    await prisma.modifierGroup.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
    if (staffId) await prisma.staff.delete({ where: { id: staffId } })
    if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  // ── Catálogo ──
  async function producto(name: string, inventoryMethod: InventoryMethod | null, stock?: string): Promise<string> {
    const id = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId,
          sku: `${name.toUpperCase().replace(/\s+/g, '-')}-${suffix}`,
          name,
          price: new Prisma.Decimal('10.00'),
          taxRate: new Prisma.Decimal(0),
          tags: [],
          allergens: [],
          trackInventory: true,
          inventoryMethod,
          unit: Unit.PIECE,
        },
      })
    ).id
    if (stock != null) await prisma.inventory.create({ data: { venueId, productId: id, currentStock: new Prisma.Decimal(stock) } })
    return id
  }
  async function insumo(name: string): Promise<string> {
    const id = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name,
          sku: `${name.toUpperCase().replace(/\s+/g, '-')}-${suffix}`,
          category: 'OTHER',
          currentStock: new Prisma.Decimal('1000'),
          unit: Unit.GRAM,
          unitType: 'WEIGHT',
          minimumStock: new Prisma.Decimal('0'),
          reorderPoint: new Prisma.Decimal('0'),
          costPerUnit: new Prisma.Decimal('0.05'),
          avgCostPerUnit: new Prisma.Decimal('0.05'),
        },
      })
    ).id
    await createStockBatch(venueId, id, { quantity: 1000, unit: Unit.GRAM, costPerUnit: 0.05, receivedDate: new Date() })
    return id
  }
  async function sustitucion(tag: string, rawMaterialId: string | null, gramos: string) {
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Relleno ${tag}` } })
    const extra = await prisma.modifier.create({
      data: {
        groupId: grupo.id,
        name: `Cambio ${tag}`,
        price: 0,
        rawMaterialId,
        quantityPerUnit: rawMaterialId ? new Prisma.Decimal(gramos) : null,
        unit: rawMaterialId ? Unit.GRAM : null,
        inventoryMode: 'SUBSTITUTION',
      },
    })
    return { grupoId: grupo.id, modifierId: extra.id }
  }
  async function receta(productId: string, baseId: string, linkedModifierGroupId: string | null, isOptional = false) {
    await prisma.recipe.create({
      data: {
        productId,
        portionYield: 1,
        totalCost: new Prisma.Decimal('1.00'),
        lines: {
          create: [
            {
              rawMaterialId: baseId,
              quantity: new Prisma.Decimal('100'),
              unit: Unit.GRAM,
              isOptional,
              isVariable: linkedModifierGroupId != null,
              linkedModifierGroupId,
            },
          ],
        },
      },
    })
  }

  // ── Las escenas (cada una crea su propio catálogo por modo) ──
  const escenas: Array<{ nombre: string; preparar: (tag: string) => Promise<Escena> }> = [
    {
      nombre: 'producto por piezas con una sustitución: sólo baja la pieza (no hay receta que sustituir)',
      preparar: async tag => {
        const productId = await producto(`Paquete ${tag}`, InventoryMethod.QUANTITY, '10')
        const sustitutoId = await insumo(`Cochinita ${tag}`)
        const { modifierId } = await sustitucion(tag, sustitutoId, '30')
        return { productId, modifierId, productoDe: productId, sustitutoId, esperado: { producto: '9', sustituto: '1000' } }
      },
    },
    {
      nombre: 'receta con una sustitución que no reemplaza ningún renglón: baja la receta, no el sustituto',
      preparar: async tag => {
        const productId = await producto(`Quesadilla ${tag}`, InventoryMethod.RECIPE)
        const baseId = await insumo(`Queso ${tag}`)
        const sustitutoId = await insumo(`Panela ${tag}`)
        const { modifierId } = await sustitucion(tag, sustitutoId, '40')
        await receta(productId, baseId, null)
        return { productId, modifierId, baseId, sustitutoId, esperado: { base: '900', sustituto: '1000' } }
      },
    },
    {
      nombre: 'receta con un renglón OPCIONAL ligado al grupo: ni el renglón ni el sustituto bajan (como la venta normal)',
      preparar: async tag => {
        const productId = await producto(`Taco ${tag}`, InventoryMethod.RECIPE)
        const baseId = await insumo(`Salsa ${tag}`)
        const sustitutoId = await insumo(`Salsa verde ${tag}`)
        const { grupoId, modifierId } = await sustitucion(tag, sustitutoId, '40')
        await receta(productId, baseId, grupoId, true)
        return { productId, modifierId, baseId, sustitutoId, esperado: { base: '1000', sustituto: '1000' } }
      },
    },
    {
      nombre: 'regresión: receta con el renglón variable ligado al grupo: baja el sustituto en vez de la base',
      preparar: async tag => {
        const productId = await producto(`Flauta ${tag}`, InventoryMethod.RECIPE)
        const baseId = await insumo(`Relleno ${tag}`)
        const sustitutoId = await insumo(`Papa ${tag}`)
        const { grupoId, modifierId } = await sustitucion(tag, sustitutoId, '40')
        await receta(productId, baseId, grupoId)
        return { productId, modifierId, baseId, sustitutoId, esperado: { base: '1000', sustituto: '960' } }
      },
    },
    {
      nombre: 'Codex r1 #1: dos renglones ligados al mismo grupo: la sustitución baja UNA vez y ninguna base',
      preparar: async tag => {
        const productId = await producto(`Gringa ${tag}`, InventoryMethod.RECIPE)
        const baseId = await insumo(`Tortilla ${tag}`)
        const otraBaseId = await insumo(`Tortilla 2 ${tag}`)
        const sustitutoId = await insumo(`Harina ${tag}`)
        const { grupoId, modifierId } = await sustitucion(tag, sustitutoId, '40')
        await receta(productId, baseId, grupoId)
        const recipe = await prisma.recipe.findUniqueOrThrow({ where: { productId }, select: { id: true } })
        await prisma.recipeLine.create({
          data: {
            recipeId: recipe.id,
            rawMaterialId: otraBaseId,
            quantity: new Prisma.Decimal('100'),
            unit: Unit.GRAM,
            isVariable: true,
            linkedModifierGroupId: grupoId,
          },
        })
        return { productId, modifierId, baseId, sustitutoId, esperado: { base: '1000', sustituto: '960' } }
      },
    },
    {
      nombre: 'Codex r1 #3: producto viejo con el método vacío y receta: baja su receta, como la venta normal',
      preparar: async tag => {
        const productId = await producto(`Sope ${tag}`, null)
        const baseId = await insumo(`Masa ${tag}`)
        const sustitutoId = await insumo(`Frijol ${tag}`)
        const { modifierId } = await sustitucion(tag, sustitutoId, '40')
        await receta(productId, baseId, null)
        return { productId, modifierId, baseId, sustitutoId, esperado: { base: '900', sustituto: '1000' } }
      },
    },
  ]

  const modos = [
    { modo: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK, letra: 'h' },
    { modo: AreaTicketInventoryReservationMode.NONE, letra: 'n' },
  ]

  async function emitirYCobrar(tag: string, escena: Escena) {
    const vale = await issueAreaTicket(venueId, {
      idempotencyKey: `${tag}-vale-${suffix}`,
      deviceUid: issueDeviceUid,
      staffId,
      lines: [{ clientLineId: `${tag}-l-${suffix}`, productId: escena.productId, quantity: '1', modifierIds: [escena.modifierId] }],
    })
    const caja = await createAreaTicketCheckout(venueId, { idempotencyKey: `${tag}-caja-${suffix}`, deviceUid: checkoutDeviceUid, staffId })
    await addTicketToCheckout(venueId, caja.id, vale.code, {
      idempotencyKey: `${tag}-claim-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
    })
    const armada = await materializeAreaTicketCheckout(venueId, caja.id, {
      idempotencyKey: `${tag}-armar-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
      source: 'AVOQADO_ANDROID',
      normalItems: [],
    })
    const centavos = Math.round(Number(armada.order!.total) * 100)
    await payCashOrder(venueId, armada.order!.id, { amount: centavos, tip: 0, staffId, idempotencyKey: `${tag}-pago-${suffix}` })
  }

  async function existencias(escena: Escena): Promise<Esperado> {
    const stock = async (id: string) =>
      (await prisma.rawMaterial.findUniqueOrThrow({ where: { id }, select: { currentStock: true } })).currentStock.toString()
    return {
      ...(escena.productoDe
        ? {
            producto: (
              await prisma.inventory.findUniqueOrThrow({ where: { productId: escena.productoDe }, select: { currentStock: true } })
            ).currentStock.toString(),
          }
        : {}),
      ...(escena.baseId ? { base: await stock(escena.baseId) } : {}),
      sustituto: await stock(escena.sustitutoId),
    }
  }

  escenas.forEach((caso, numero) => {
    it.each(modos)(`${caso.nombre} — modo $modo`, async ({ modo, letra }) => {
      await prisma.venueAreaTicketSettings.update({ where: { venueId }, data: { inventoryReservationMode: modo } })
      const tag = `s${numero}${letra}`
      const escena = await caso.preparar(tag)
      await emitirYCobrar(tag, escena)
      const quedo = await existencias(escena)
      expect(quedo).toEqual(
        Object.fromEntries(Object.entries(escena.esperado).map(([k, v]) => [k, new Prisma.Decimal(v).toString()])) as Esperado,
      )
    })
  })
})
