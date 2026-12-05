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
 * D5 (pizarrón hz:0555ee15:D5), contra Postgres: el freno al ARMAR la venta de vales nunca es falso. Con el mismo inventario, si armar
 * rechaza, la liquidación también rechaza (y si la liquidación acepta, armar también). Cada caso corre dos veces sobre un catálogo
 * propio e idéntico: «armar» deja el inventario en el estado del caso y arma; «liquidar» arma con el inventario bien, deja el mismo
 * estado y cobra en efectivo (la liquidación es la de `origin/develop`, sin cambios). Lo que armar no ve (cambios entre armar y liquidar,
 * errores al escribir) es residual declarado en la promesa, no una fila de esta tabla.
 */
type Resultado = { ok: true } | { code: string; message: string }
type Linea = { productId: string; quantity: string; modifierIds?: string[] }
type Suelto = { productId: string; quantity: number; modifierIds?: string[] }
/**
 * Desde D14 (hz:ddfcd1d0:D14; founder, 2-dic: «Sí, que reste») la LIQUIDACIÓN de una venta ya cobrada resta el insumo aunque no
 * alcance y lo deja en negativo, y el freno al armar dice lo mismo antes de cobrar (Codex D14 r4 #2): las filas de insumo corto se
 * arman. Sólo frena un apartado de insumo guardado en 0.000 (no deja movimiento) y lo de por piezas. `liquidarDesdeD14` queda para
 * una fila cuyo resultado al liquidar sea distinto al de armar.
 */
type Escena = {
  ajenos?: Linea[]
  vales: Linea[]
  sueltos: Suelto[]
  malo: () => Promise<void>
  armar: Resultado
  liquidarDesdeD14?: Resultado
}
type Caso = { nombre: string; sinApartado?: boolean; preparar: (tag: string) => Promise<Escena> }

const libre = (label: string, disponible: string, requerida: string): Resultado => ({
  code: 'AREA_TICKET_INSUFFICIENT_STOCK',
  message: `No hay existencia libre suficiente de "${label}". Disponible: ${disponible}; requerida: ${requerida}.`,
})
const RESERVA_SIN_EXISTENCIA: Resultado = {
  code: 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED',
  message: 'La existencia reservada ya no está disponible.',
}
const RESERVA_SIN_LOTES: Resultado = {
  code: 'AREA_TICKET_INVENTORY_FINALIZATION_FAILED',
  message: 'Los lotes FIFO no cubren la reserva del vale.',
}

describe('Vales V7 — D5: el freno al armar nunca es falso (si armar rechaza, liquidar también)', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let categoryId: string
  let jamonId: string
  const issueDeviceUid = `tabla-issue-${suffix}`
  const checkoutDeviceUid = `tabla-caja-${suffix}`

  beforeAll(async () => {
    organizationId = (
      await prisma.organization.create({
        data: { name: `Vales tabla ${suffix}`, email: `vales-tabla-${suffix}@example.com`, phone: '5555555555' },
      })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { organizationId, name: `Vales tabla ${suffix}`, slug: `vales-tabla-${suffix}`, seatCapExempt: true },
      })
    ).id
    await encenderIvaPorProducto(venueId)
    staffId = (
      await prisma.staff.create({ data: { email: `vales-tabla-staff-${suffix}@example.com`, firstName: 'Caja', lastName: 'Tabla' } })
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
    jamonId = await producto('Jamon', InventoryMethod.QUANTITY, '1000')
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
  async function producto(name: string, inventoryMethod: InventoryMethod, stock?: string): Promise<string> {
    const id = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId,
          sku: `${name.toUpperCase()}-${suffix}`,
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
  const fijarExistencia = (productId: string, stock: string) =>
    prisma.inventory.update({ where: { productId }, data: { currentStock: new Prisma.Decimal(stock) } })
  async function insumo(name: string, stock: string, enLotes: number, unit: Unit = Unit.GRAM): Promise<string> {
    const id = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name,
          sku: `${name.toUpperCase()}-${suffix}`,
          category: 'OTHER',
          currentStock: new Prisma.Decimal(stock),
          unit,
          unitType: 'WEIGHT',
          minimumStock: new Prisma.Decimal('0'),
          reorderPoint: new Prisma.Decimal('0'),
          costPerUnit: new Prisma.Decimal('0.05'),
          avgCostPerUnit: new Prisma.Decimal('0.05'),
        },
      })
    ).id
    if (enLotes > 0) await createStockBatch(venueId, id, { quantity: enLotes, unit, costPerUnit: 0.05, receivedDate: new Date() })
    return id
  }
  /** Deja los lotes ACTIVE de un insumo en `total` gramos (el primero lo lleva todo; el resto, en cero). */
  async function fijarLotes(rawMaterialId: string, total: string) {
    const lotes = await prisma.stockBatch.findMany({ where: { venueId, rawMaterialId }, orderBy: { receivedDate: 'asc' }, take: 10 })
    for (const [i, lote] of lotes.entries())
      await prisma.stockBatch.update({ where: { id: lote.id }, data: { remainingQuantity: new Prisma.Decimal(i === 0 ? total : '0') } })
  }
  async function platillo(name: string, rawMaterialId: string, gramos: string): Promise<string> {
    const id = await producto(name, InventoryMethod.RECIPE)
    await prisma.recipe.create({
      data: {
        productId: id,
        portionYield: 1,
        totalCost: new Prisma.Decimal('1.00'),
        lines: { create: [{ rawMaterialId, quantity: new Prisma.Decimal(gramos), unit: Unit.GRAM, isOptional: false }] },
      },
    })
    return id
  }

  async function extraDeInsumo(tag: string, rawMaterialId: string, gramos: string): Promise<string> {
    const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Extras ${tag}` } })
    const extra = await prisma.modifier.create({
      data: {
        groupId: grupo.id,
        name: `Con queso ${tag}`,
        price: 5,
        rawMaterialId,
        quantityPerUnit: new Prisma.Decimal(gramos),
        unit: Unit.GRAM,
        inventoryMode: 'ADDITION',
      },
    })
    return extra.id
  }
  /** Deja en 0.000 los primeros `cuantos` apartados (por id) de un insumo: lo que deja el redondeo al emitir (Codex r3 #1). */
  async function apartadosEnCero(rawMaterialId: string, cuantos: number) {
    const apartados = await prisma.areaTicketInventoryReservation.findMany({
      where: { venueId, inventoryId: rawMaterialId },
      orderBy: { id: 'asc' },
      take: cuantos,
    })
    await prisma.areaTicketInventoryReservation.updateMany({
      where: { id: { in: apartados.map(a => a.id) } },
      data: { quantityBaseUnits: new Prisma.Decimal('0') },
    })
  }

  // ── Los dos lados ──
  const emitir = (tag: string, i: number, lineas: Linea[]) =>
    issueAreaTicket(venueId, {
      idempotencyKey: `${tag}-vale-${i}-${suffix}`,
      deviceUid: issueDeviceUid,
      staffId,
      lines: lineas.map((linea, j) => ({ clientLineId: `${tag}-${i}-${j}-${suffix}`, ...linea })),
    })
  const resultado = async (accion: Promise<unknown>): Promise<Resultado> => {
    try {
      await accion
      return { ok: true }
    } catch (error: any) {
      if (!error?.code) throw error
      return { code: error.code, message: error.message }
    }
  }

  async function correr(
    caso: Caso,
    numero: number,
    lado: 'armar' | 'liquidar',
  ): Promise<{ obtenido: Resultado; armar: Resultado; liquidarDesdeD14?: Resultado }> {
    // Corto: las llaves de idempotencia llevan el tag y el sufijo, y el servidor acepta hasta 64 caracteres.
    const tag = `c${numero}${lado === 'armar' ? 'a' : 'l'}`
    if (caso.sinApartado) {
      await prisma.venueAreaTicketSettings.update({
        where: { venueId },
        data: { inventoryReservationMode: AreaTicketInventoryReservationMode.NONE },
      })
    }
    try {
      const escena = await caso.preparar(tag)
      for (const [i, ajeno] of (escena.ajenos ?? []).entries()) await emitir(`${tag}-ajeno`, i, [ajeno])
      const vale = await emitir(tag, 0, escena.vales)
      const caja = await createAreaTicketCheckout(venueId, {
        idempotencyKey: `${tag}-caja-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      await addTicketToCheckout(venueId, caja.id, vale.code, {
        idempotencyKey: `${tag}-claim-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      const armar = () =>
        materializeAreaTicketCheckout(venueId, caja.id, {
          idempotencyKey: `${tag}-armar-${suffix}`,
          deviceUid: checkoutDeviceUid,
          staffId,
          source: 'AVOQADO_ANDROID',
          normalItems: escena.sueltos,
        })
      if (lado === 'armar') {
        await escena.malo()
        return { obtenido: await resultado(armar()), armar: escena.armar }
      }
      const armada = await armar()
      await escena.malo()
      const centavos = Math.round(Number(armada.order!.total) * 100)
      const pago = payCashOrder(venueId, armada.order!.id, { amount: centavos, tip: 0, staffId, idempotencyKey: `${tag}-pago-${suffix}` })
      return { obtenido: await resultado(pago), armar: escena.armar, liquidarDesdeD14: escena.liquidarDesdeD14 }
    } finally {
      if (caso.sinApartado) {
        await prisma.venueAreaTicketSettings.update({
          where: { venueId },
          data: { inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
        })
      }
    }
  }

  // ── La tabla (cada `preparar` crea su propio catálogo: los dos lados no se estorban) ──
  const casos: Caso[] = [
    {
      nombre: 'suelto por piezas sin existencia',
      preparar: async tag => {
        const papas = await producto(`Papas ${tag}`, InventoryMethod.QUANTITY, '5')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: papas, quantity: 2 }],
          malo: async () => void (await fijarExistencia(papas, '1')),
          armar: libre(`Papas ${tag}`, '1.000', '2.000'),
        }
      },
    },
    {
      nombre: 'suelto con receta: el apartado propio toma primero los lotes',
      preparar: async tag => {
        const queso = await insumo(`Queso ${tag}`, '300', 200)
        const quesadilla = await platillo(`Quesadilla ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [{ productId: quesadilla, quantity: 1 }],
          malo: () => fijarLotes(queso, '190'),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'extra de insumo sin existencia',
      preparar: async tag => {
        const queso = await insumo(`Queso extra ${tag}`, '100', 100)
        const taco = await producto(`Taco ${tag}`, InventoryMethod.QUANTITY, '10')
        const extra = await extraDeInsumo(tag, queso, '50')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: taco, quantity: 1, modifierIds: [extra] }],
          malo: async () =>
            void (await prisma.rawMaterial.update({ where: { id: queso }, data: { currentStock: new Prisma.Decimal('30') } })),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'apartado de otro vale (por piezas) resta a lo suelto',
      preparar: async tag => {
        const papas = await producto(`Papas ajenas ${tag}`, InventoryMethod.QUANTITY, '4')
        return {
          ajenos: [{ productId: papas, quantity: '2' }],
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: papas, quantity: 2 }],
          malo: async () => void (await fijarExistencia(papas, '3')),
          armar: libre(`Papas ajenas ${tag}`, '1.000', '2.000'),
        }
      },
    },
    {
      nombre: 'apartado de otro vale (insumo) resta a lo suelto',
      preparar: async tag => {
        const queso = await insumo(`Queso ajeno ${tag}`, '200', 300)
        const quesadilla = await platillo(`Quesadilla ajena ${tag}`, queso, '100')
        return {
          ajenos: [{ productId: quesadilla, quantity: '1' }],
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: quesadilla, quantity: 1 }],
          malo: async () =>
            void (await prisma.rawMaterial.update({ where: { id: queso }, data: { currentStock: new Prisma.Decimal('150') } })),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'apartado propio por piezas sin respaldo',
      preparar: async tag => {
        const papas = await producto(`Papas apartadas ${tag}`, InventoryMethod.QUANTITY, '5')
        return {
          vales: [{ productId: papas, quantity: '2' }],
          sueltos: [],
          malo: async () => void (await fijarExistencia(papas, '1')),
          armar: RESERVA_SIN_EXISTENCIA,
        }
      },
    },
    {
      nombre: 'apartado propio de insumo sin lotes (lote retenido)',
      preparar: async tag => {
        const queso = await insumo(`Queso retenido ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla retenida ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [],
          malo: () => fijarLotes(queso, '50'),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'apartado de insumo que quedó en cero',
      preparar: async tag => {
        const queso = await insumo(`Queso cero ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla cero ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [],
          malo: () => apartadosEnCero(queso, 1),
          armar: RESERVA_SIN_LOTES,
        }
      },
    },
    {
      nombre: 'dos apartados del mismo insumo, uno en cero',
      preparar: async tag => {
        const queso = await insumo(`Queso doble ${tag}`, '500', 500)
        const quesadilla = await platillo(`Quesadilla doble ${tag}`, queso, '100')
        return {
          vales: [
            { productId: quesadilla, quantity: '1' },
            { productId: quesadilla, quantity: '1' },
          ],
          sueltos: [],
          malo: () => apartadosEnCero(queso, 1),
          armar: RESERVA_SIN_LOTES,
        }
      },
    },
    {
      nombre: 'lote ACTIVE que quedó en cero',
      preparar: async tag => {
        const queso = await insumo(`Queso lote cero ${tag}`, '300', 300)
        const quesadilla = await platillo(`Quesadilla lote cero ${tag}`, queso, '100')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: quesadilla, quantity: 1 }],
          malo: () => fijarLotes(queso, '0'),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'insumo sin lotes activos (todos agotados)',
      preparar: async tag => {
        const queso = await insumo(`Queso sin lotes ${tag}`, '300', 300)
        const quesadilla = await platillo(`Quesadilla sin lotes ${tag}`, queso, '100')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: quesadilla, quantity: 1 }],
          malo: async () =>
            void (await prisma.stockBatch.updateMany({ where: { venueId, rawMaterialId: queso }, data: { status: 'DEPLETED' } })),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'cobertura parcial: el vale apartó menos de lo que pide su renglón',
      preparar: async tag => {
        const queso = await insumo(`Queso parcial ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla parcial ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [],
          malo: async () => {
            await prisma.areaTicketInventoryReservation.updateMany({
              where: { venueId, inventoryId: queso },
              data: { quantityBaseUnits: new Prisma.Decimal('40') },
            })
            await prisma.rawMaterial.update({ where: { id: queso }, data: { currentStock: new Prisma.Decimal('90') } })
          },
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    {
      nombre: 'dos fallos a la vez (suelto sin existencia y apartado sin respaldo)',
      preparar: async tag => {
        const papas = await producto(`Papas dobles ${tag}`, InventoryMethod.QUANTITY, '5')
        const queso = await insumo(`Queso fallo ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla fallo ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [{ productId: papas, quantity: 2 }],
          malo: async () => {
            await fijarExistencia(papas, '1')
            await fijarLotes(queso, '50')
          },
          // D14: el apartado del queso se resta aunque sus lotes no alcancen; lo que frena (armar y liquidar) son las papas.
          armar: libre(`Papas dobles ${tag}`, '1.000', '2.000'),
        }
      },
    },
    {
      nombre: 'negocio sin apartado: el producto del propio vale',
      sinApartado: true,
      preparar: async tag => {
        const papas = await producto(`Papas sin apartado ${tag}`, InventoryMethod.QUANTITY, '5')
        return {
          vales: [{ productId: papas, quantity: '2' }],
          sueltos: [],
          malo: async () => void (await fijarExistencia(papas, '1')),
          armar: libre(`Papas sin apartado ${tag}`, '1.000', '2.000'),
        }
      },
    },
    {
      nombre: 'suelto sin fila de inventario',
      preparar: async tag => {
        const papas = await producto(`Papas sin fila ${tag}`, InventoryMethod.QUANTITY, '5')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: papas, quantity: 1 }],
          malo: async () => void (await prisma.inventory.delete({ where: { productId: papas } })),
          armar: { code: 'AREA_TICKET_INVENTORY_MISSING', message: `No existe inventario para "Papas sin fila ${tag}".` },
        }
      },
    },
    {
      nombre: 'falta de verdad por 0.001',
      preparar: async tag => {
        const queso = await insumo(`Queso casi ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla casi ${tag}`, queso, '100')
        return {
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: quesadilla, quantity: 1 }],
          malo: async () =>
            void (await prisma.rawMaterial.update({ where: { id: queso }, data: { currentStock: new Prisma.Decimal('99.999') } })),
          armar: { ok: true }, // D14: el insumo se resta en negativo; ni la liquidación ni el freno al armar lo frenan
        }
      },
    },
    // ── En el límite: la liquidación acepta, así que armar NO puede frenar ──
    {
      nombre: 'justo: existencia y lotes exactos tras el apartado propio',
      preparar: async tag => {
        const papas = await producto(`Papas justas ${tag}`, InventoryMethod.QUANTITY, '5')
        const queso = await insumo(`Queso justo ${tag}`, '200', 200)
        const quesadilla = await platillo(`Quesadilla justa ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [
            { productId: papas, quantity: 2 },
            { productId: quesadilla, quantity: 1 },
          ],
          malo: async () => void (await fijarExistencia(papas, '2')),
          armar: { ok: true },
        }
      },
    },
    {
      nombre: 'justo: apartado de otro vale con lo exacto',
      preparar: async tag => {
        const papas = await producto(`Papas ajenas justas ${tag}`, InventoryMethod.QUANTITY, '6')
        return {
          ajenos: [{ productId: papas, quantity: '2' }],
          vales: [{ productId: jamonId, quantity: '1' }],
          sueltos: [{ productId: papas, quantity: 2 }],
          malo: async () => void (await fijarExistencia(papas, '4')),
          armar: { ok: true },
        }
      },
    },
    {
      nombre: 'justo: cobertura parcial con lo exacto',
      preparar: async tag => {
        const queso = await insumo(`Queso parcial justo ${tag}`, '100', 100)
        const quesadilla = await platillo(`Quesadilla parcial justa ${tag}`, queso, '100')
        return {
          vales: [{ productId: quesadilla, quantity: '1' }],
          sueltos: [],
          malo: async () =>
            void (await prisma.areaTicketInventoryReservation.updateMany({
              where: { venueId, inventoryId: queso },
              data: { quantityBaseUnits: new Prisma.Decimal('40') },
            })),
          armar: { ok: true },
        }
      },
    },
  ]

  const rechaza = (r: Resultado) => !('ok' in r)
  for (const [numero, caso] of casos.entries()) {
    it(`${caso.nombre}: si armar rechaza, liquidar también`, async () => {
      const armar = await correr(caso, numero, 'armar')
      expect(armar.obtenido).toEqual(armar.armar)
      const liquidar = await correr(caso, numero, 'liquidar')
      if (liquidar.liquidarDesdeD14) expect(liquidar.obtenido).toEqual(liquidar.liquidarDesdeD14)
      else if (rechaza(armar.obtenido)) expect(rechaza(liquidar.obtenido)).toBe(true)
      // Las filas de esta tabla no tienen residual: lo que la liquidación acepta, armar también lo aceptó.
      else expect(liquidar.obtenido).toEqual({ ok: true })
    })
  }

  // Codex r5: 5, 11.125 y 40.574 g de harina llevada en onzas suman 2 oz o 2.0000000000000000001 oz según el orden de los renglones
  // (decimales de 20 dígitos al convertir). Con 2 oz justas, armar NO frena en ningún orden: la diferencia es redondeo de la suma.
  for (const [numero, gramos] of [
    ['5', '11.125', '40.574'],
    ['40.574', '11.125', '5'],
  ].entries()) {
    it(`redondeo del orden de la suma: 2 oz justas no frenan al armar (orden ${gramos.join(', ')})`, async () => {
      const tag = `r5${numero}`
      const harina = await insumo(`Harina ${tag}`, '2', 2, Unit.OUNCE)
      const panes = [] as string[]
      for (const [i, g] of gramos.entries()) panes.push(await platillo(`Pan ${tag} ${i}`, harina, g))
      const vale = await emitir(tag, 0, [{ productId: jamonId, quantity: '1' }])
      const caja = await createAreaTicketCheckout(venueId, {
        idempotencyKey: `${tag}-caja-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      await addTicketToCheckout(venueId, caja.id, vale.code, {
        idempotencyKey: `${tag}-claim-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      const armada = await resultado(
        materializeAreaTicketCheckout(venueId, caja.id, {
          idempotencyKey: `${tag}-armar-${suffix}`,
          deviceUid: checkoutDeviceUid,
          staffId,
          source: 'AVOQADO_ANDROID',
          normalItems: panes.map(productId => ({ productId, quantity: 1 })),
        }),
      )
      expect(armada).toEqual({ ok: true })
    })
  }

  // Codex r6: un vale con extras de 5, 11.125 y 40.574 g de harina en onzas aparta 2 oz (su suma guardada); otro vale aparta 1 oz; un
  // ajuste deja 2 oz. Según el orden de los extras la suma es 2 o 2.0000000000000000001 y queda una «demanda sin cubrir» de 1e-19 que
  // se compararía contra −1 oz libre. Lo requerido se trunca a 3 decimales: armar NO frena en ningún orden.
  for (const [numero, gramos] of [
    ['5', '11.125', '40.574'],
    ['11.125', '5', '40.574'],
  ].entries()) {
    it(`polvo de la suma con apartado ajeno: armar no frena (extras en orden ${gramos.join(', ')})`, async () => {
      const tag = `r6${numero}`
      // Existencia de sobra para EMITIR los dos vales (la receta de 28.3495 g se guarda como 28.350 g = 1.0000176 oz); después, el
      // ajuste deja la foto de r6: 2 oz en existencia y en lotes.
      const harina = await insumo(`Harina ${tag}`, '5', 5, Unit.OUNCE)
      const base = await producto(`Base ${tag}`, InventoryMethod.QUANTITY, '100')
      const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Extras ${tag}` } })
      const extras = [] as string[]
      for (const [k, g] of gramos.entries()) {
        extras.push(
          (
            await prisma.modifier.create({
              data: {
                groupId: grupo.id,
                name: `Harina ${tag} ${k}`,
                price: 1,
                rawMaterialId: harina,
                quantityPerUnit: new Prisma.Decimal(g),
                unit: Unit.GRAM,
                inventoryMode: 'ADDITION',
              },
            })
          ).id,
        )
      }
      const panOnza = await platillo(`Pan onza ${tag}`, harina, '28.3495')
      const vale = await emitir(tag, 0, [{ productId: base, quantity: '1', modifierIds: extras }])
      await emitir(`${tag}-ajeno`, 0, [{ productId: panOnza, quantity: '1' }])
      const apartados = await prisma.areaTicketInventoryReservation.findMany({
        where: { venueId, inventoryId: harina },
        orderBy: { quantityBaseUnits: 'desc' },
        take: 5,
      })
      // D14 (Codex r3 #2): cada extra aparta lo que la venta normal descuenta, a 3 decimales cada uno: 0.392 + 0.176 + 1.431 oz.
      expect(apartados.map(a => a.quantityBaseUnits.toFixed(3))).toEqual(['1.999', '1.000'])
      await prisma.rawMaterial.update({ where: { id: harina }, data: { currentStock: new Prisma.Decimal('2') } })
      await fijarLotes(harina, '2')
      const caja = await createAreaTicketCheckout(venueId, {
        idempotencyKey: `${tag}-caja-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      await addTicketToCheckout(venueId, caja.id, vale.code, {
        idempotencyKey: `${tag}-claim-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      const armada = await resultado(
        materializeAreaTicketCheckout(venueId, caja.id, {
          idempotencyKey: `${tag}-armar-${suffix}`,
          deviceUid: checkoutDeviceUid,
          staffId,
          source: 'AVOQADO_ANDROID',
        }),
      )
      expect(armada).toEqual({ ok: true })
    })
  }

  // hz:fadcb147:D37 (Codex código r2 #1): lo que sale sin apartado guarda SU renglón, también un insumo que comparten dos sueltos,
  // repartido entre lotes y con faltante. Así el regreso de un reembolso se liga sólo a la salida de su renglón, nunca a la de otro.
  it('D37: un insumo de dos sueltos sale por renglón (entre lotes y con faltante) y el total no cambia', async () => {
    const tag = 'd37'
    const queso = await insumo(`Queso ${tag}`, '250', 150)
    await createStockBatch(venueId, queso, {
      quantity: 100,
      unit: Unit.GRAM,
      costPerUnit: 0.1,
      receivedDate: new Date(Date.now() + 60_000),
    })
    const quesadilla = await platillo(`Quesadilla ${tag}`, queso, '100')
    const gringa = await platillo(`Gringa ${tag}`, queso, '100')
    const vale = await emitir(tag, 0, [{ productId: jamonId, quantity: '1' }])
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
      normalItems: [
        { productId: quesadilla, quantity: 1 },
        { productId: gringa, quantity: 2 },
      ],
    })
    const orderId = armada.order!.id
    const centavos = Math.round(Number(armada.order!.total) * 100)
    await payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: `${tag}-pago-${suffix}` })

    const renglones = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true, productId: true }, take: 10 })
    const renglonDe = (productId: string) => renglones.find(r => r.productId === productId)!.id
    const salidas = await prisma.rawMaterialMovement.findMany({ where: { venueId, rawMaterialId: queso, reference: orderId }, take: 20 })
    const lotes = await prisma.stockBatch.findMany({ where: { venueId, rawMaterialId: queso }, orderBy: { receivedDate: 'asc' }, take: 5 })
    const { costPerUnit } = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: queso } })
    const suma = (filtro: (s: (typeof salidas)[number]) => boolean, campo: 'quantity' | 'costImpact' = 'quantity') =>
      salidas.filter(filtro).reduce((t, s) => t.add(s[campo] ?? 0), new Prisma.Decimal(0))

    expect(salidas.every(s => s.orderItemId != null)).toBe(true)
    expect(suma(s => s.orderItemId === renglonDe(quesadilla)).toFixed(3)).toBe('-100.000')
    expect(suma(s => s.orderItemId === renglonDe(gringa)).toFixed(3)).toBe('-200.000')
    // El reparto por lote no cambia (FIFO de toda la venta): 150 g del primero, 100 g del segundo y 50 g de faltante sin lote.
    expect(suma(s => s.batchId === lotes[0].id).toFixed(3)).toBe('-150.000')
    expect(suma(s => s.batchId === lotes[1].id).toFixed(3)).toBe('-100.000')
    expect(suma(s => s.batchId == null).toFixed(3)).toBe('-50.000')
    // Ni el costo: 150 g a $0.05 + 100 g a $0.10 + el faltante al costo vigente del insumo.
    const esperado = new Prisma.Decimal('17.5').add(new Prisma.Decimal(50).mul(costPerUnit))
    expect(
      suma(() => true, 'costImpact')
        .neg()
        .toFixed(4),
    ).toBe(esperado.toFixed(4))
  })

  // Codex D37 código r3 #1: dos renglones de 0.125 kg del mismo insumo a $80.0196/kg. D33 guardaba UNA salida de 0.25 kg, $20.0049;
  // por renglón, cada una se redondeaba sola (10.0025 + 10.0025 = $20.0050) y el costo de ventas subía un centavo ($20.01 contra
  // $20.00). Cada renglón guarda lo que le toca del redondeo de lo acumulado: entre los dos suman lo mismo que D33, al diezmilésimo.
  async function dosRenglonesDeUnInsumo(tag: string, rawMaterialId: string) {
    const platilloEnKilos = async (name: string) => {
      const id = await producto(name, InventoryMethod.RECIPE)
      await prisma.recipe.create({
        data: {
          productId: id,
          portionYield: 1,
          totalCost: new Prisma.Decimal('1.00'),
          lines: { create: [{ rawMaterialId, quantity: new Prisma.Decimal('0.125'), unit: Unit.KILOGRAM, isOptional: false }] },
        },
      })
      return id
    }
    const sope = await platilloEnKilos(`Sope ${tag}`)
    const huarache = await platilloEnKilos(`Huarache ${tag}`)
    const vale = await emitir(tag, 0, [{ productId: jamonId, quantity: '1' }])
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
      normalItems: [
        { productId: sope, quantity: 1 },
        { productId: huarache, quantity: 1 },
      ],
    })
    const orderId = armada.order!.id
    const centavos = Math.round(Number(armada.order!.total) * 100)
    await payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: `${tag}-pago-${suffix}` })
    return prisma.rawMaterialMovement.findMany({ where: { venueId, rawMaterialId, reference: orderId }, take: 20 })
  }
  const costoTotal = (salidas: Array<{ costImpact: Prisma.Decimal | null }>) =>
    salidas.reduce((t, s) => t.add(s.costImpact ?? 0), new Prisma.Decimal(0)).toFixed(4)

  it('D37 r3 #1: dos renglones que salen del mismo lote suman el costo de D33 ($20.0049), no un diezmilésimo más', async () => {
    const tag = 'd37c1'
    const masa = await insumo(`Masa ${tag}`, '1', 0, Unit.KILOGRAM)
    await createStockBatch(venueId, masa, { quantity: 1, unit: Unit.KILOGRAM, costPerUnit: 80.0196, receivedDate: new Date() })
    const salidas = await dosRenglonesDeUnInsumo(tag, masa)
    expect(salidas).toHaveLength(2)
    expect(salidas.every(s => s.orderItemId != null && s.batchId != null)).toBe(true)
    expect(costoTotal(salidas)).toBe('-20.0049')
  })

  it('D37 r3 #1: dos renglones de faltante (sin lote) suman el costo de D33 ($20.0049), no un diezmilésimo más', async () => {
    const tag = 'd37c2'
    const masa = await insumo(`Masa ${tag}`, '0', 0, Unit.KILOGRAM)
    await prisma.rawMaterial.update({ where: { id: masa }, data: { costPerUnit: new Prisma.Decimal('80.0196') } })
    const salidas = await dosRenglonesDeUnInsumo(tag, masa)
    expect(salidas).toHaveLength(2)
    expect(salidas.every(s => s.orderItemId != null && s.batchId == null)).toBe(true)
    expect(costoTotal(salidas)).toBe('-20.0049')
  })
})
