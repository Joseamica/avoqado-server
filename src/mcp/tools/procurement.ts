import { randomUUID } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from '../scope'
import { costoVisible } from '../costosOcultos'
import { createGuard } from '../guard'
import { cayoEnOtro, YA_CAMBIO } from '../loQueSeVio'
import { di, dia, porUnidad, zonaDe } from './existencias'
import { LO_VISTO_CAMBIO } from '@/services/shared/loVistoCambio'
import { ensayar, type Revisar, soloSiEs } from '@/utils/ensayar'
import { CONFIRMATION_TTL, issueConfirmation, validConfirmation } from '../confirmation'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { mismoNombre } from '../../utils/mismoNombre'
import {
  createSupplier,
  createSupplierPricing,
  type TarifaQueCambia,
  precioEnTexto,
  precioPorEstaCantidad,
  getSuppliersPage,
  tarifaVigente,
  updateSupplier,
} from '@/services/dashboard/supplier.service'
import prisma from '@/utils/prismaClient'
import { CreateSupplierSchema, costoQueSeGuarda } from '@/schemas/dashboard/inventory.schema'
import {
  cerrarLoQueFalta,
  datosDelCorreoDeLaOrden,
  getPurchaseOrders,
  getPurchaseOrder,
  incluirParaElCorreo,
  type VistaPreviaDelCierre,
} from '@/services/dashboard/purchaseOrder.service'
import { pendientesDe } from '@/services/shared/cerrarLoQueFalta'
import { pedidoEnOrdenesAbiertas } from '@/services/dashboard/purchaseOrderOnOrder.service'
import { getPurchaseOrderWithReview, resendAutoReorderEmail, resendBlockMessages } from '@/services/dashboard/autoReorderDispatch.service'
import { auditMcpWrite, mcpProvenance } from '../audit'
import { invoiceLineIdentification } from '@/schemas/dashboard/supplierInvoiceInventory.schema'
import { PurchaseOrderStatus } from '@prisma/client'
import { costosSugeridosDeCompra, MAX_ARTICULOS_POR_CONSULTA } from '@/services/shared/costoSugeridoDeCompra'
import { correoDeLaOrden, mandarCorreoDeLaOrden } from '@/services/dashboard/correoDeLaOrden.service'
import { envioDeEstaConfirmacion } from '@/services/dashboard/envioDelCorreoDeLaOrden'
import AppError from '@/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '@/services/inventory/decimalesDelCosto'
import { existingId } from '@/schemas/common/existingId.schema'

// Procurement (suppliers + purchase orders) is part of inventory — gate it exactly like the
// other inventory READ tools: the PREMIUM INVENTORY_TRACKING feature. Reads, so venue-scoped
// (own venues only) but no per-action permission, matching low_stock / stock_value / kardex.
const INVENTORY_GATE = ['INVENTORY_TRACKING', 'El control de inventario'] as const

const PO_STATUS_MAP: Record<string, PurchaseOrderStatus> = {
  draft: PurchaseOrderStatus.DRAFT,
  pending_approval: PurchaseOrderStatus.PENDING_APPROVAL,
  rejected: PurchaseOrderStatus.REJECTED,
  approved: PurchaseOrderStatus.APPROVED,
  sent: PurchaseOrderStatus.SENT,
  confirmed: PurchaseOrderStatus.CONFIRMED,
  shipped: PurchaseOrderStatus.SHIPPED,
  partial: PurchaseOrderStatus.PARTIAL,
  received: PurchaseOrderStatus.RECEIVED,
  cancelled: PurchaseOrderStatus.CANCELLED,
}

// Decimal | number | null → number | null (pesos, 1:1 — never cents).
const num = (v: unknown): number | null => (v == null ? null : Number(v))

export function registerProcurementTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'list_suppliers',
    'Suppliers / vendors (proveedores) of a venue you can access: name, contact (person, email, phone), rating, average lead time (days to deliver), minimum order value, and whether active. Defaults to active suppliers. Optionally filter by a name/contact/email search. Answers "¿qué proveedores tengo? ¿a quién le compro X? ¿cuál es el más confiable?". Pass venueId. PREMIUM (INVENTORY_TRACKING). For their orders use list_purchase_orders.',
    {
      venueId: z.string().describe('Venue whose suppliers to list (must be in your scope)'),
      search: z.string().optional().describe('Filter by name / contact / email (partial, case-insensitive)'),
      includeInactive: z.boolean().optional().describe('Also include inactive suppliers (default: only active)'),
      limit: z.number().int().positive().max(100).optional().describe('Max suppliers to return (default 50)'),
      offset: z.number().int().min(0).optional().describe('Continue using nextOffset from the previous page'),
    },
    async ({ venueId, search, includeInactive, limit = 50, offset = 0 }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — supplier PII + PO line prices aren't free-for-all
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE) // PREMIUM tier — mirrors inventory reads
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const { rows, total } = await getSuppliersPage(
        venueId,
        {
          ...(includeInactive ? {} : { active: true }),
          ...(search ? { search } : {}),
        },
        { limit, offset },
      )
      const hasMore = offset + rows.length < total
      return text({
        venueId,
        count: rows.length,
        total,
        limit,
        offset,
        hasMore,
        nextOffset: hasMore ? offset + rows.length : null,
        suppliers: rows.map(s => ({
          id: s.id,
          name: s.name,
          contactName: s.contactName,
          email: s.email,
          phone: s.phone,
          rating: num(s.rating), // 1.0–5.0
          leadTimeDays: s.leadTimeDays,
          minimumOrder: num(s.minimumOrder), // pesos
          active: s.active,
        })),
      })
    },
  )

  server.tool(
    'create_supplier',
    'Create ONE supplier in the selected venue. First search list_suppliers to avoid duplicates. Require its actual name; ask for any contact or delivery details needed instead of inventing them. Preview by default, then use the returned confirmation arguments and token after approval. An existing name (including inactive suppliers) is refused with its id. After a timeout search by name before retrying. Requires inventory:create, mcp:write and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1),
      name: z.string().trim().min(1, 'El nombre es requerido').max(200),
      contactName: z.string().max(200).optional(),
      email: z.string().email('El correo no es válido').optional(),
      phone: z.string().max(50).optional(),
      leadTimeDays: z.number().int().positive().max(365).optional(),
      notes: z.string().max(2000).optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, confirm, ...fields }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:create', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const existing = await prisma.supplier.findFirst({
        where: { venueId, name: mismoNombre(fields.name) },
        select: { id: true, name: true, active: true, deletedAt: true },
      })
      if (existing)
        return text({
          ok: false,
          needsInput: true,
          existingSupplier: { id: existing.id, name: existing.name, active: existing.active, archived: existing.deletedAt !== null },
          error:
            'Este proveedor ya existe. Verifica si corresponde a lo solicitado; no lo crees de nuevo ni cambies su nombre para duplicarlo.',
        })
      const data = CreateSupplierSchema.shape.body.parse(fields)
      if (!confirm)
        return text({
          ok: true,
          requiresConfirmation: true,
          venueId,
          supplier: data,
          message: `Crear el proveedor "${data.name}" en esta sucursal. Plazo inicial ${data.leadTimeDays} días (valor predeterminado si no se indicó). Confirma los datos mostrados.`,
        })
      const created = await createSupplier(venueId, data, { staffId: scope.staffId, source: 'customer-mcp' })
      return text({
        ok: true,
        venueId,
        supplier: { id: created.id, name: created.name },
        message: 'Proveedor creado. Conserva su id para verificarlo antes de reintentar.',
      })
    },
  )

  server.tool(
    'update_supplier',
    'Edit ONE existing supplier of the selected venue: name, contact (person, email, phone), delivery lead time in days, notes or minimum order value («Orden Mínima», pesos; 0 = no minimum). Get its exact id with list_suppliers; never create another supplier to correct one. The minimum order decides which purchase orders can be created and what automatic reorder prepares, and purchase orders are emailed to the supplier address. Show current → new values, then confirm with the returned arguments and token. Does not deactivate or delete suppliers. Requires inventory:update, mcp:write and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1),
      supplierId: z.string().min(1),
      name: z.string().trim().min(1, 'El nombre es requerido').max(200).optional(),
      contactName: z.string().max(200).optional(),
      email: z.string().email('El correo no es válido').optional(),
      phone: z.string().max(50).optional(),
      leadTimeDays: z.number().int().positive().max(365).optional(),
      minimumOrder: z
        .number()
        .min(0)
        .max(9_999_999_999.99)
        .refine(v => Number(v.toFixed(2)) === v, 'La orden mínima admite máximo dos decimales')
        .optional()
        .describe('Pesos; 0 = no minimum'),
      notes: z.string().max(2000).optional(),
      expectedUpdatedAt: z.string().datetime().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, supplierId, expectedUpdatedAt, confirm, ...fields }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId) // same gate as the dashboard's edit
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const changes = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as Partial<typeof fields>
      const keys = Object.keys(changes) as Array<keyof typeof fields>
      if (!keys.length) return text({ ok: false, needsInput: true, error: 'Indica qué dato del proveedor deseas cambiar.' })
      const existing = await prisma.supplier.findFirst({ where: { id: supplierId, venueId, deletedAt: null } })
      if (!existing) return text({ ok: false, needsInput: true, error: 'No encontré ese proveedor en esta sucursal. Usa list_suppliers.' })
      if (changes.name) {
        const other = await prisma.supplier.findFirst({
          where: { venueId, id: { not: supplierId }, name: mismoNombre(changes.name) },
          select: { id: true },
        })
        if (other)
          return text({
            ok: false,
            needsInput: true,
            existingSupplierId: other.id,
            error: 'Ya existe otro proveedor con ese nombre en esta sucursal.',
          })
      }
      const from = Object.fromEntries(keys.map(k => [k, k === 'minimumOrder' ? num(existing.minimumOrder) : existing[k]]))
      const version = existing.updatedAt.toISOString()
      if (!confirm)
        return text({
          ok: true,
          requiresConfirmation: true,
          expectedUpdatedAt: version,
          venueId,
          supplierId,
          change: { from, to: changes },
          message: `Editar el proveedor "${existing.name}" en esta sucursal. Confirma los valores mostrados.`,
        })
      const stale = () => text({ ok: false, needsInput: true, error: 'El proveedor cambió desde la vista previa. Solicita una nueva.' })
      if (expectedUpdatedAt !== version) return stale()
      try {
        // En la bitácora van los NOMBRES de lo que cambió, no el correo ni las notas: la lee más gente que el proveedor.
        await updateSupplier(venueId, supplierId, changes, {
          staffId: scope.staffId,
          expectedUpdatedAt: existing.updatedAt,
          log: { campos: keys, ...(await mcpProvenance(scope)) },
        })
      } catch (error) {
        const { code, statusCode } = error as { code?: string; statusCode?: number }
        if (code === 'P2025' || statusCode === 404) return stale() // alguien lo guardó o lo borró justo antes de escribir
        throw error
      }
      return text({ ok: true, venueId, supplier: { id: supplierId, name: changes.name ?? existing.name }, change: { from, to: changes } })
    },
  )

  server.tool(
    'supplier_invoices',
    'Supplier CFDI invoices of ONE venue (phase 2): both order-attached and standalone (NO_ORDER). Shows match verdict (MATCHED / PARTIAL / AMOUNT_MISMATCH / LINES_MISMATCH / SUPPLIER_MISMATCH / NO_ORDER), totals in pesos, and per-line identification. Never touches inventory or costs.',
    {
      venueId: z.string().describe('Venue whose supplier invoices to read'),
      supplierId: z.string().optional().describe('Filter by supplier'),
      onlyNoOrder: z.boolean().optional().describe('Only standalone invoices (no purchase order)'),
    },
    async ({ venueId, supplierId, onlyNoOrder }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const { listSupplierInvoices } = await import('../../services/dashboard/purchaseOrderInvoice.service')
      const invoices = await listSupplierInvoices(venueId, { supplierId, onlyNoOrder })
      return text(
        invoices.map(inv => ({
          id: inv.id,
          uuid: inv.uuid,
          supplier: inv.supplier?.name ?? inv.emisorNombre,
          purchaseOrder: inv.purchaseOrder?.orderNumber ?? null,
          fechaEmision: inv.fechaEmision,
          total: inv.totalCents / 100, // pesos, unidades mayores
          matchStatus: inv.matchStatus,
          lines: inv.lines.length,
          unidentifiedLines: inv.lines.filter(l => !l.rawMaterialId && !l.productId && !l.purchaseOrderItemId).length,
        })),
      )
    },
  )

  server.tool(
    'import_supplier_invoice_xml',
    'Register a supplier purchase XML in ONE branch and identify known supplier codes. Uploading records evidence only; stock is received separately with supplier_invoice_inventory after human review and purchase authorization. Requires inventory:update, mcp:write and Premium inventory plus CFDI. Only use an XML provided by the operator.',
    {
      venueId: z.string().min(1),
      xml: z
        .string()
        .min(1)
        .max(2 * 1024 * 1024),
    },
    async ({ venueId, xml }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      for (const code of ['INVENTORY_TRACKING', 'CFDI']) {
        const gate = await planGateMessage(venueId, code, 'Las compras desde XML')
        if (gate) return text({ ok: false, planRequired: true, error: gate })
      }
      const { registerSupplierInvoice } = await import('../../services/dashboard/purchaseOrderInvoice.service')
      const invoice = await registerSupplierInvoice({ venueId, xml, uploadedById: scope.staffId })
      await auditMcpWrite(scope, { venueId, action: 'SUPPLIER_INVOICE_IMPORTED', entity: 'PurchaseOrderInvoice', entityId: invoice.id })
      return text({
        ok: true,
        invoiceId: invoice.id,
        uuid: invoice.uuid,
        total: invoice.totalCents / 100,
        lines: invoice.lines.map(l => ({
          id: l.id,
          description: l.descripcion,
          quantity: Number(l.cantidad),
          satUnit: l.claveUnidad,
          rawMaterialId: l.rawMaterialId,
          productId: l.productId,
          purchaseUnit: l.purchaseUnit,
          presentationName: l.presentationName,
          netAmount: (l.importeCents - l.descuentoCents) / 100,
        })),
        message: 'XML registrado. Revisa los artículos y unidades antes de preparar la compra. El inventario todavía no cambió.',
      })
    },
  )

  // D2 (hz:b3f543f2:D2): el precio de compra de UN proveedor para UN insumo, el que usa el reorden automático. Lo mismo
  // que el renglón de precio del editor de insumos del panel: sólo se cambia la tarifa que se vio; la programada no se toca.
  server.tool(
    'set_supplier_price',
    'Set what ONE supplier charges for ONE raw material (ingredient), per the raw material base unit. It is the price automatic reorder uses (a manual purchase order keeps the price typed on it); it does not change the raw material cost. Get exact ids with list_suppliers and list_raw_materials. Shows the current → new price, then confirm with the returned arguments and token. If someone changed that price after the preview it is not overwritten: ask for a new preview. A price scheduled for a future date is kept. Requires inventory:create, mcp:write and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1),
      supplierId: z.string().min(1),
      rawMaterialId: z.string().min(1),
      pricePerUnit: costoQueSeGuarda('El precio debe ser mayor a $0').describe('Pesos per raw material base unit'),
      expectedPricingId: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, supplierId, rawMaterialId, pricePerUnit, expectedPricingId, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:create', venueId) // la misma que la ruta del panel
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const [supplier, rawMaterial] = await Promise.all([
        prisma.supplier.findFirst({ where: { id: supplierId, venueId, deletedAt: null }, select: { name: true } }),
        prisma.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId, deletedAt: null }, select: { name: true, unit: true } }),
      ])
      if (!supplier) return text({ ok: false, needsInput: true, error: 'No encontré ese proveedor en esta sucursal. Usa list_suppliers.' })
      if (!rawMaterial)
        return text({ ok: false, needsInput: true, error: 'No encontré ese insumo en esta sucursal. Usa list_raw_materials.' })
      const vigente = await prisma.supplierPricing.findFirst({
        where: { supplierId, rawMaterialId, ...tarifaVigente(new Date()) },
        orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
        select: { id: true, pricePerUnit: true, unit: true },
      })
      const version = vigente?.id ?? 'sin-precio'
      const pedido = new Decimal(pricePerUnit).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
      const change = {
        from: vigente ? { pricePerUnit: num(vigente.pricePerUnit), unit: vigente.unit } : null,
        to: { pricePerUnit: pedido.toNumber(), unit: rawMaterial.unit },
      }
      const stale = () => text({ ...YA_CAMBIO, error: 'Ese precio cambió desde la vista previa. Solicita una nueva.' })
      const yaLoTiene = () =>
        text({
          // Vale lo pedido, aunque la lectura de arriba sea de antes de que otra persona lo guardara (Codex existencias r1 H14).
          ...{ ok: true, unchanged: true, venueId, supplierId, rawMaterialId, change: { from: change.to, to: change.to } },
          message: `«${supplier.name}» ya cobra $${precioEnTexto(pedido)} ${porUnidad(rawMaterial.unit)} de «${rawMaterial.name}».`,
        })
      // Codex r1 #6: si la confirmación anterior sí se guardó y se perdió la respuesta, ya vale lo pedido: no hay nada que repetir.
      // Se compara como lo guarda la columna, a 8 decimales (Codex r2 #6).
      const yaQuedo = vigente?.unit === rawMaterial.unit && new Decimal(vigente.pricePerUnit).eq(pedido)
      if (yaQuedo) return yaLoTiene()
      if (confirm && expectedPricingId !== version) return stale()
      const guardar = (revisar: Revisar<TarifaQueCambia>) =>
        createSupplierPricing(
          venueId,
          supplierId,
          {
            rawMaterialId,
            pricePerUnit,
            unit: rawMaterial.unit,
            minimumQuantity: 1,
            effectiveFrom: new Date().toISOString(),
            // La tarifa que se vio, o null si no tenía: el SERVIDOR lo comprueba dentro de su candado (Codex r1 #8).
            replacesPricingId: vigente?.id ?? null,
          },
          { staffId: scope.staffId, source: 'customer-mcp', revisar },
        )
      const de = (t: TarifaQueCambia['queda']) => ({
        ...{ precio: new Decimal(t.pricePerUnit).toString(), unidad: t.unit, minimo: new Decimal(t.minimumQuantity).toNumber() },
        descuento: t.bulkDiscount === null ? null : new Decimal(t.bulkDiscount).toNumber(),
      })
      const exacto = ({ antes, queda, siguiente }: TarifaQueCambia) => ({
        ...{ antes: antes && de(antes), queda: de(queda), hasta: queda.effectiveTo },
        despues: siguiente && de(siguiente),
      })
      try {
        const va = await ensayar<TarifaQueCambia>(terminar => guardar(terminar))
        // Otra persona puso justo ese precio en este segundo.
        if (!va) return yaLoTiene()
        const otro = cayoEnOtro(exacto(va))
        if (otro) return otro
        const zona = await zonaDe(venueId)
        const cuenta = ({ antes, queda, siguiente }: TarifaQueCambia, ya: boolean) => {
          const [a, q, s] = [antes && de(antes), de(queda), siguiente && de(siguiente)]
          const cuesta = (t: typeof q) => `$${precioEnTexto(new Decimal(t.precio))}`
          const mismaUnidad = a?.unidad === q.unidad
          const condiciones = (t: typeof q) =>
            t.descuento
              ? `su descuento de ${new Decimal(t.descuento).mul(100).toString()} % desde ${di(t.minimo, t.unidad)}`
              : t.minimo === 1
                ? null
                : `su mínimo de ${di(t.minimo, t.unidad)}`
          const conserva = condiciones(q)
          const pierde = a && !mismaUnidad ? condiciones(a) : null
          return [
            a
              ? `«${supplier.name}» ${ya ? 'pasó' : 'pasa'} de cobrar ${cuesta(a)}${mismaUnidad ? '' : ` ${porUnidad(a.unidad)}`} a ${cuesta(q)} ${porUnidad(q.unidad)} de «${rawMaterial.name}».`
              : `«${supplier.name}» ${ya ? 'ya cobra' : 'cobrará'} ${cuesta(q)} ${porUnidad(q.unidad)} de «${rawMaterial.name}»${ya ? '' : ': hoy no tiene precio'}.`,
            ...(conserva
              ? [
                  `Conserva ${conserva}${q.descuento ? `: ahí sale en $${precioEnTexto(new Decimal(precioPorEstaCantidad(queda, q.minimo)))}` : ''}.`,
                ]
              : []),
            ...(pierde ? [`Ya no ${ya ? 'tiene' : 'tendrá'} ${pierde}, porque era ${porUnidad(a!.unidad)}.`] : []),
            s
              ? `Vale desde hoy hasta el ${dia(queda.effectiveTo!, zona)}, cuando empieza el precio de ${cuesta(s)} ${porUnidad(s.unidad)} que ya estaba programado.`
              : 'Vale desde hoy, sin fecha de término.',
            ...(ya ? [] : ['Es el precio que usa el reorden automático; no cambia el costo del insumo.']),
          ].join(' ')
        }
        if (!confirm)
          return text({
            ok: true,
            requiresConfirmation: true,
            expectedPricingId: version,
            venueId,
            supplierId,
            rawMaterialId,
            change,
            message: cuenta(va, false),
          })
        const soloLoVisto = soloSiEs(exacto(va), exacto)
        let hizo: TarifaQueCambia | undefined
        await guardar(h => {
          soloLoVisto(h)
          hizo = h
        })
        return hizo ? text({ ok: true, venueId, supplierId, rawMaterialId, change, message: cuenta(hizo, true) }) : yaLoTiene()
      } catch (error) {
        if ((error as { code?: string }).code === 'SUPPLIER_PRICE_CHANGED') return stale()
        if ((error as { code?: string }).code === LO_VISTO_CAMBIO) return text(YA_CAMBIO)
        throw error
      }
    },
  )

  server.tool(
    'identify_supplier_invoice_line',
    'Identify ONE supplier invoice line using the exact raw material OR resale product id selected by the operator. Optionally confirm the purchase unit or an existing purchase presentation. A box needs its actual presentation; never assume one box equals one base unit. The supplier code remembers the chosen item and presentation for future XMLs. Requires inventory:update, mcp:write and Premium inventory plus CFDI.',
    { venueId: z.string().min(1), invoiceId: z.string().min(1), lineId: z.string().min(1), ...invoiceLineIdentification.shape },
    async ({ venueId, invoiceId, lineId, ...fields }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      for (const code of ['INVENTORY_TRACKING', 'CFDI']) {
        const gate = await planGateMessage(venueId, code, 'Las compras desde XML')
        if (gate) return text({ ok: false, planRequired: true, error: gate })
      }
      const { identifyInvoiceLine } = await import('../../services/dashboard/purchaseOrderInvoice.service')
      const line = await identifyInvoiceLine({ venueId, invoiceId, lineId, ...fields, actorId: scope.staffId })
      await auditMcpWrite(scope, {
        venueId,
        action: 'SUPPLIER_INVOICE_LINE_IDENTIFIED',
        entity: 'PurchaseOrderInvoiceLine',
        entityId: lineId,
        data: fields,
      })
      return text({
        ok: true,
        lineId: line.id,
        rawMaterialId: line.rawMaterialId,
        productId: line.productId,
        purchaseUnit: line.purchaseUnit,
        presentationName: line.presentationName,
      })
    },
  )

  server.tool(
    'supplier_invoice_inventory',
    'Review a supplier XML purchase in ONE branch before changing inventory. No manual supplier registration is needed: preparation reuses the XML issuer by RFC or registers it automatically, as shown in the preview. An invoice without a purchase order prepares a purchase pending authorization; an authorized purchase can be received once. Shows actual base quantities, explicit presentations and net costs in pesos. IVA is excluded; explicitly choose whether IEPS belongs in cost. First call returns a Spanish preview and confirmationToken. After operator approval call with confirm:true and that exact token. Ordinary order-attached invoices and already received purchases cannot add stock again. Requires inventory:create, inventory:update, mcp:write and Premium inventory plus CFDI.',
    {
      venueId: z.string().min(1),
      invoiceId: z.string().min(1),
      includeIeps: z.boolean().optional(),
      confirm: z.boolean().optional(),
      confirmationToken: z.string().optional(),
    },
    async ({ venueId, invoiceId, includeIeps = false, confirm: confirmed, confirmationToken }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:create', venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      for (const code of ['INVENTORY_TRACKING', 'CFDI']) {
        const gate = await planGateMessage(venueId, code, 'Las compras desde XML')
        if (gate) return text({ ok: false, planRequired: true, error: gate })
      }
      const { previewSupplierInvoiceInventory, confirmSupplierInvoiceInventory } = await import(
        '../../services/dashboard/supplierInvoiceInventory.service'
      )
      // La huella de la revisión (review.confirmationToken) no lleva firma: el panel da la misma. El asistente confirma con un token
      // firmado para ESTA persona, que vence y está atado a la huella que se vio; si la factura cambió, la huella es otra (hz:02084675:D1).
      const firmado = (huella: string) => ({ venueId, invoiceId, includeIeps, huella })
      if (!confirmed || !confirmationToken) {
        const review = await previewSupplierInvoiceInventory(venueId, invoiceId, includeIeps)
        return text({
          ok: false,
          requiresConfirmation: true,
          review,
          confirmationToken: issueConfirmation(scope, 'supplier_invoice_inventory', firmado(review.confirmationToken)),
          message:
            review.action === 'PREPARE'
              ? `Confirma los artículos, unidades y costos. ${review.supplierWillBeCreated ? `El proveedor se registrará automáticamente con el RFC ${review.supplierRfc} del XML. ` : ''}Se creará una compra pendiente de autorización; todavía no se sumará inventario.`
              : 'Confirma las cantidades base y costos mostrados. La mercancía se sumará una sola vez al inventario.',
        })
      }
      const vigente = await previewSupplierInvoiceInventory(venueId, invoiceId, includeIeps)
      if (!validConfirmation(confirmationToken, scope, 'supplier_invoice_inventory', firmado(vigente.confirmationToken))) {
        return text({
          ok: false,
          error: `La vista previa venció (dura ${CONFIRMATION_TTL / 60} minutos), no es de esta factura o la compra cambió desde que se vio. Pide una vista previa nueva y confírmala tal cual.`,
        })
      }
      const result = await confirmSupplierInvoiceInventory(venueId, invoiceId, vigente.confirmationToken, scope.staffId, includeIeps)
      await auditMcpWrite(scope, {
        venueId,
        action: 'SUPPLIER_INVOICE_INVENTORY_CONFIRMED',
        entity: 'PurchaseOrderInvoice',
        entityId: invoiceId,
        data: result,
      })
      return text({ ok: true, ...result })
    },
  )

  server.tool(
    'list_purchase_orders',
    'Purchase orders (órdenes de compra) of a venue you can access: order number, supplier, status (draft/pending_approval/approved/sent/received/cancelled…), order date, expected delivery, total amount (pesos), how many line items, and whether it was auto-generated by the reorder job. Newest first. Filter by status. Answers "¿qué órdenes de compra tengo pendientes? ¿qué le pedí a tal proveedor? ¿cuáles ya llegaron?". Pass venueId. PREMIUM (INVENTORY_TRACKING). For the line items of one order use purchase_order_detail.',
    {
      venueId: z.string().describe('Venue whose purchase orders to list (must be in your scope)'),
      status: z
        .enum(['draft', 'pending_approval', 'rejected', 'approved', 'sent', 'confirmed', 'shipped', 'partial', 'received', 'cancelled'])
        .optional()
        .describe('Filter by status (omit for all)'),
      limit: z.number().int().positive().max(100).optional().describe('Max orders to return (default 25, newest first)'),
    },
    async ({ venueId, status, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — supplier PII + PO line prices aren't free-for-all
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE) // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const orders = await getPurchaseOrders(venueId, {
        ...(status ? { status: [PO_STATUS_MAP[status]] } : {}),
      })
      const rows = orders.slice(0, limit ?? 25)
      return text({
        venueId,
        count: rows.length,
        purchaseOrders: rows.map(po => ({
          id: po.id,
          orderNumber: po.orderNumber,
          supplier: (po as { supplier?: { name?: string } }).supplier?.name ?? null,
          status: po.status,
          orderDate: po.orderDate.toISOString(),
          expectedDeliveryDate: po.expectedDeliveryDate?.toISOString() ?? null,
          receivedDate: po.receivedDate?.toISOString() ?? null,
          // Quién recibió la mercancía. Va junto a la fecha porque una recepción sin
          // responsable no sirve para auditar, que es para lo que se consulta.
          receivedBy: (po as { receivedBy?: string | null }).receivedBy ?? null,
          total: num(po.total), // pesos
          itemCount: (po as { items?: unknown[] }).items?.length ?? 0,
          autoGenerated: po.autoGenerated, // true = created by the auto-reorder job
        })),
      })
    },
  )

  server.tool(
    'resend_purchase_order_email',
    'Check or request a new email for one confirmed automatic purchase order. Preview first, then send only after the operator approves. Pass confirm:true with the confirmationKey and previewToken from that preview. If the result is uncertain, repeat with the same confirmation arguments. The order and its spend stay as recorded.',
    {
      venueId: z.string().cuid(),
      purchaseOrderId: z.string().cuid(),
      confirmationKey: z.string().uuid().optional(),
      // Se llama previewToken (y no confirmationToken) a propósito: el catálogo le pone su propia confirmación a toda escritura con
      // `confirm` que no traiga previewToken, y le quitaba este token al confirmar: el reenvío nunca salía (hz:db2bd45c:D5).
      previewToken: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, purchaseOrderId, confirmationKey, previewToken, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const tool = 'resend_purchase_order_email'
      if (confirm && (confirmationKey || previewToken)) {
        // El correo va firmado, como en send_purchase_order_email: si el proveedor cambió de dirección, no es lo que se confirmó.
        const orden = await prisma.purchaseOrder.findFirst({
          where: { id: purchaseOrderId, venueId },
          select: { supplier: { select: { email: true } } },
        })
        const to = orden?.supplier.email?.trim() || null
        if (!confirmationKey || !validConfirmation(previewToken, scope, tool, { venueId, purchaseOrderId, confirmationKey, to })) {
          return text({
            ok: false,
            error:
              'La confirmación no corresponde a este folio y sucursal, el proveedor cambió de correo o ya venció. Solicita la vista previa.',
          })
        }
        const provenance = await mcpProvenance(scope)
        const result = await resendAutoReorderEmail(venueId, purchaseOrderId, scope.staffId, confirmationKey, provenance, to)
        return text({
          ok: result.state === 'SENT',
          purchaseOrderId,
          emailState: result.state,
          uncertain: 'uncertain' in result ? result.uncertain : undefined,
        })
      }
      const order = await getPurchaseOrderWithReview(venueId, purchaseOrderId)
      const resend = order?.autoReorderResend
      if (!order || !resend) return text({ ok: false, error: resendBlockMessages.NO_SUMMARY })
      if (resend.blockedReason) return text({ ok: false, error: resendBlockMessages[resend.blockedReason] })
      const key = randomUUID()
      const to = resend.supplierEmail
      return text({
        ok: false,
        requiresConfirmation: true,
        purchaseOrderId,
        supplierEmail: to,
        confirmationKey: key,
        previewToken: issueConfirmation(scope, tool, { venueId, purchaseOrderId, confirmationKey: key, to }),
        preview: `${order.orderNumber} · ¿Reenviar el pedido a ${resend.supplierName}, al correo ${to}? Si ya lo recibió, le llegará otra vez.`,
      })
    },
  )

  // hz:99a60f18:D1 (founder «A», como Square): el correo al proveedor es un paso aparte, confirmado por quien lo manda.
  server.tool(
    'send_purchase_order_email',
    'Email one already-sent manual purchase order to its supplier, using the standard order email. Preview first: it says to which address it would go, lists the items, quantities, prices and total the email carries, and returns, as data, how the last email of the order ended (ultimoCorreo) and the one that may have reached the supplier (pudoLlegar), like the order screen shows them; the question itself does not warn (like Square). Send only after the operator approves, passing confirm:true with previewToken, orderVersion, supplierEmail and emailRevision from that preview. If the supplier email or the order changed since the preview, nothing is sent. If the result is uncertain (EN_DUDA) or the answer was lost, repeat with the same arguments, even after the preview expired: the supplier never gets it twice for the same confirmation. If it says it did not go out (NO_SALIO), that confirmation is closed: ask for a new preview. Does not change the order.',
    {
      venueId: z.string().cuid(),
      purchaseOrderId: z.string().cuid(),
      // `previewToken` y no `confirmationToken` (Codex r14 #1): con ese nombre el catálogo del MCP deja pasar la firma propia de esta
      // herramienta (versión, destino y revisión del correo); con el otro la cambiaba por la suya, sin esos tres, y el correo nunca salía.
      previewToken: z.string().optional(),
      orderVersion: z.string().optional(),
      supplierEmail: z.string().optional(),
      emailRevision: z.number().int().min(0).optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, purchaseOrderId, previewToken, orderVersion, supplierEmail, emailRevision, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const tool = 'send_purchase_order_email'
      if (confirm && previewToken) {
        // El correo va firmado (Codex r8 #1): la confirmación es de ESA dirección.
        const args = { venueId, purchaseOrderId, orderVersion, supplierEmail, emailRevision }
        const invalida = {
          ok: false,
          error: 'La confirmación no corresponde a esta orden y sucursal o ya venció. Solicita la vista previa.',
        }
        if (!orderVersion || !supplierEmail || emailRevision === undefined) return text(invalida)
        const confirmacion = {
          purchaseOrderId,
          staffId: scope.staffId,
          vista: orderVersion,
          correo: supplierEmail,
          revision: emailRevision,
        }
        // Codex r15 #5: la vista previa vence a los 10 min, pero una confirmación que ya empezó (se perdió la respuesta) se termina: su
        // envío está guardado. Si nunca empezó, sí hace falta otra vista previa.
        if (
          !validConfirmation(previewToken, scope, tool, args) &&
          !(validConfirmation(previewToken, scope, tool, args, true) && (await envioDeEstaConfirmacion(prisma, confirmacion)))
        ) {
          return text(invalida)
        }
        try {
          const result = await mandarCorreoDeLaOrden({ ...confirmacion, venueId, provenance: await mcpProvenance(scope) })
          return text({ ok: result.estado === 'ENVIADO', purchaseOrderId, ...result })
        } catch (error) {
          if (error instanceof AppError) return text({ ok: false, error: error.message })
          throw error
        }
      }
      // Codex r15 #1: lo que se enseña y la versión que se firma salen de la MISMA lectura, la que arma el correo.
      const po = await prisma.purchaseOrder.findFirst({ where: { id: purchaseOrderId, venueId }, include: incluirParaElCorreo })
      if (!po) return text({ ok: false, error: `No encontré la orden de compra "${purchaseOrderId}" en este local.` })
      const correo = await correoDeLaOrden(po)
      if (!correo.puedeMandar) return text({ ok: false, error: correo.motivo })
      const version = po.updatedAt.toISOString()
      const destino = correo.correo ?? ''
      const firmados = { venueId, purchaseOrderId, orderVersion: version, supplierEmail: destino, emailRevision: correo.revision }
      // Lo mismo que leerá el proveedor: quien confirma ve cantidades, precios y total de ESTA versión.
      const pedido = datosDelCorreoDeLaOrden(po, null)
      const renglones = pedido.items.map(i => `${i.quantity} ${i.unit} · ${i.name} a $${i.unitPrice} = $${i.total}`).join('; ')
      return text({
        ok: false,
        requiresConfirmation: true,
        purchaseOrderId,
        orderVersion: version,
        supplierEmail: destino,
        emailRevision: correo.revision,
        previewToken: issueConfirmation(scope, tool, firmados),
        // Founder, 10-dic, «B» (como Square): la pregunta no avisa de un correo anterior; va como dato, igual que en la ficha de la orden.
        ultimoCorreo: correo.ultimo,
        pudoLlegar: correo.pudoLlegar,
        preview:
          `${po.orderNumber} · ¿Mandar el pedido a ${po.supplier.name} por correo (${correo.correo})? ` +
          `Lleva: ${renglones}. Total $${pedido.total} (IVA $${pedido.taxAmount}).`,
      })
    },
  )

  // D54: «¿ya pedí café?». Por nombre o SKU, porque quien pregunta no conoce los ids; revisa hasta 25 insumos y 25 productos.
  const ARTICULOS_POR_BUSQUEDA = 25
  server.tool(
    'items_on_order',
    'What is ALREADY ordered and still pending to arrive for the items whose name or SKU matches a search, in a venue you can access: for each item (kitchen ingredient = INSUMO, or resale product = MERCANCIA_DE_REVENTA) the open purchase orders that still carry it — order number, the status the staff recorded on the order (draft, pending_approval, approved, sent, confirmed, shipped, partial) and the quantity still pending in the unit it was ordered in (`unidad` is the purchase presentation, e.g. "Caja", when it was bought that way; never summed across units). A status is only what was recorded: it is NOT proof that the supplier received the order or that anything shipped (a draft may already have been emailed, and "sent" can be set by hand) — report it as the order\'s status, never as "ya se envió" or "viene en camino". Shows up to 3 orders per item (those marked sent or later first, then newest) plus `totalDeOrdenes`. Cancelled, rejected and fully received orders do not count. Answers "¿ya pedí café? ¿qué tengo pedido de leche? ¿hay otra orden abierta con este insumo?" — check it before suggesting a new purchase. Pass venueId + search (name or SKU). PREMIUM (INVENTORY_TRACKING). For the full order (and what a presentation contains) use purchase_order_detail.',
    {
      venueId: z.string().describe('Venue to check (must be in your scope)'),
      search: z.string().trim().min(1).max(80).describe('Item name or SKU, or part of either, e.g. "café" (case-insensitive)'),
    },
    async ({ venueId, search }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Por nombre o por SKU: con muchos artículos del mismo nombre, el SKU es lo que deja llegar al que se busca (Codex r2 #6).
      const texto = { contains: search, mode: 'insensitive' as const }
      const where = { venueId, deletedAt: null, OR: [{ name: texto }, { sku: texto }] }
      const select = { id: true, name: true, sku: true }
      const orderBy = [{ name: 'asc' as const }, { id: 'asc' as const }]
      // El artículo cuyo SKU es EXACTAMENTE lo buscado va primero: 25 parecidos («CAF-01»…) no lo dejan fuera (Codex r3 #13).
      const delSku = { venueId, deletedAt: null, sku: { equals: search, mode: 'insensitive' as const } }
      const [parecidos, insumosDelSku, productosParecidos, productosDelSku] = await Promise.all([
        prisma.rawMaterial.findMany({ where, select, orderBy, take: ARTICULOS_POR_BUSQUEDA }),
        prisma.rawMaterial.findMany({ where: delSku, select, orderBy, take: ARTICULOS_POR_BUSQUEDA }),
        prisma.product.findMany({ where: { ...where, trackInventory: true }, select, orderBy, take: ARTICULOS_POR_BUSQUEDA }),
        prisma.product.findMany({ where: { ...delSku, trackInventory: true }, select, orderBy, take: ARTICULOS_POR_BUSQUEDA }),
      ])
      const primeroElExacto = <T extends { id: string }>(exactos: T[], demas: T[]) =>
        [...exactos, ...demas.filter(d => !exactos.some(e => e.id === d.id))].slice(0, ARTICULOS_POR_BUSQUEDA)
      const insumos = primeroElExacto(insumosDelSku, parecidos)
      const productos = primeroElExacto(productosDelSku, productosParecidos)
      if (insumos.length + productos.length === 0) {
        return text({ ok: true, search, yaPedidos: [], sinOrdenAbierta: [], nota: `No encontré artículos con «${search}» en este local.` })
      }

      const pedidos = await pedidoEnOrdenesAbiertas(venueId, {
        rawMaterialIds: insumos.map(i => i.id),
        productIds: productos.map(p => p.id),
      })
      const deInsumo = new Map(pedidos.filter(p => p.rawMaterialId).map(p => [p.rawMaterialId, p]))
      const deProducto = new Map(pedidos.filter(p => p.productId).map(p => [p.productId, p]))
      const articulos = [
        ...insumos.map(i => ({ ...i, tipo: 'INSUMO' as const, pedido: deInsumo.get(i.id) })),
        ...productos.map(p => ({ ...p, tipo: 'MERCANCIA_DE_REVENTA' as const, pedido: deProducto.get(p.id) })),
      ]
      const alTope = parecidos.length === ARTICULOS_POR_BUSQUEDA || productosParecidos.length === ARTICULOS_POR_BUSQUEDA
      return text({
        ok: true,
        search,
        yaPedidos: articulos.flatMap(a =>
          a.pedido
            ? [
                {
                  articulo: a.name,
                  sku: a.sku,
                  tipo: a.tipo,
                  totalDeOrdenes: a.pedido.totalDeOrdenes,
                  ordenes: a.pedido.ordenes.map(o => ({
                    purchaseOrderId: o.id,
                    orderNumber: o.orderNumber,
                    status: o.status.toLowerCase(),
                    pendiente: o.pendiente,
                    // Comprado por presentación, la cantidad son cajas (no kilos): se dice la presentación, nunca la unidad base.
                    unidad: o.presentationName || o.unit,
                  })),
                },
              ]
            : [],
        ),
        sinOrdenAbierta: articulos.filter(a => !a.pedido).map(a => a.name),
        ...(alTope
          ? {
              nota: `Revisé los primeros ${ARTICULOS_POR_BUSQUEDA} artículos de cada tipo: usa un nombre más específico o el SKU del artículo.`,
            }
          : {}),
      })
    },
  )

  server.tool(
    'purchase_order_detail',
    'Full detail of ONE purchase order in a venue you can access, by its id (from list_purchase_orders): supplier + contact, status, order/expected/received dates, amounts (subtotal, tax, total — pesos), whether auto-generated, approval/rejection info, notes, and every LINE ITEM (nombre del artículo, su `tipo` — INSUMO de cocina o MERCANCIA_DE_REVENTA para tienda de conveniencia —, unit, quantity ordered vs received, receive status, unit price, line total, and — si el insumo se compró en presentación — la unidad de compra ("caja") y cuántas unidades base trae). Answers "¿qué traía la orden OC-123? ¿cuánto recibí de cada cosa?". Pass venueId + purchaseOrderId.',
    {
      venueId: z.string().describe('Venue that owns the order (must be in your scope)'),
      purchaseOrderId: z.string().min(1).describe('Purchase order id (from list_purchase_orders)'),
    },
    async ({ venueId, purchaseOrderId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('inventory:read', venueId) // WHY: mirror the dashboard's inventory:read gate — supplier PII + PO line prices aren't free-for-all
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE) // PREMIUM tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const po = await getPurchaseOrder(venueId, purchaseOrderId)
      if (!po) return text({ found: false, error: `No encontré la orden de compra "${purchaseOrderId}" en este local.` })

      const supplier = (po as { supplier?: { name?: string; contactName?: string | null; email?: string | null; phone?: string | null } })
        .supplier
      const items = (
        po as {
          items?: Array<{
            // Un renglón apunta a un insumo de cocina O a un producto de reventa
            // (tienda de conveniencia). Si sólo se lee `rawMaterial`, las órdenes de
            // mercancía salen con el nombre en null y el operador recibe renglones
            // anónimos con precio: parece que la orden está vacía cuando no lo está.
            rawMaterial?: { name?: string; sku?: string | null; unit?: string } | null
            product?: { name?: string; sku?: string | null; unit?: string } | null
            unit: string
            presentationName?: string | null
            presentationFactor?: unknown
            weighedAt?: Date | null
            quantityOrdered: unknown
            quantityReceived: unknown
            quantityOrderedOriginal?: unknown
            receiveStatus: string
            unitPrice: unknown
            total: unknown
          }>
        }
      ).items
      return text({
        found: true,
        purchaseOrder: {
          id: po.id,
          orderNumber: po.orderNumber,
          status: po.status,
          supplier: supplier
            ? {
                name: supplier.name ?? null,
                contactName: supplier.contactName ?? null,
                email: supplier.email ?? null,
                phone: supplier.phone ?? null,
              }
            : null,
          orderDate: po.orderDate.toISOString(),
          expectedDeliveryDate: po.expectedDeliveryDate?.toISOString() ?? null,
          receivedDate: po.receivedDate?.toISOString() ?? null,
          // Quién recibió la mercancía. Va junto a la fecha porque una recepción sin
          // responsable no sirve para auditar, que es para lo que se consulta.
          receivedBy: (po as { receivedBy?: string | null }).receivedBy ?? null,
          subtotal: num(po.subtotal),
          taxAmount: num(po.taxAmount),
          total: num(po.total),
          autoGenerated: po.autoGenerated,
          approvedAt: po.approvedAt?.toISOString() ?? null,
          rejectionReason: po.rejectionReason ?? null,
          notes: po.notes ?? null,
          items: (items ?? []).map(it => ({
            // `material` se conserva por compatibilidad (nunca se quita un campo de
            // una respuesta), pero ahora también resuelve el producto de reventa.
            material: it.rawMaterial?.name ?? it.product?.name ?? null,
            sku: it.rawMaterial?.sku ?? it.product?.sku ?? null,
            // Qué se compró: insumo de cocina o mercancía para revender. Sin esto el
            // agente no puede distinguir "compré harina" de "compré refrescos", que es
            // justo la diferencia entre un restaurante y una tienda.
            tipo: it.product ? 'MERCANCIA_DE_REVENTA' : 'INSUMO',
            unit: it.unit,
            // Comprado en presentación ("50 cajas"): sin esto el agente reporta
            // "50" sin saber 50 de QUÉ, y el precio parece 360 por pieza.
            purchaseUnit: it.presentationName ?? null,
            baseUnitsPerPurchaseUnit: it.presentationFactor != null ? num(it.presentationFactor) : null,
            // Recibido pesando (cajas que cuentan, kilos que pagan): desde esa fecha lo que entró al inventario es el peso real de
            // báscula, no cajas × baseUnitsPerPurchaseUnit (que queda como el estimado de la orden).
            weighedAt: it.weighedAt?.toISOString() ?? null,
            quantityOrdered: num(it.quantityOrdered),
            quantityReceived: num(it.quantityReceived),
            // «Cerrar lo que falta» (hz:5e629f81:D1): lo pedido al principio (null si nunca se cerró) y cuánto se cerró sin llegar.
            quantityOrderedOriginal: num(it.quantityOrderedOriginal),
            quantityClosed:
              it.quantityOrderedOriginal == null
                ? 0
                : Number(new Decimal(String(it.quantityOrderedOriginal)).sub(String(it.quantityOrdered)).toFixed(3)),
            receiveStatus: it.receiveStatus, // PENDING | PARTIAL | RECEIVED …
            unitPrice: num(it.unitPrice), // pesos
            total: num(it.total), // pesos
          })),
        },
      })
    },
  )

  // hz:99a60f18:D1: el mismo costo que la tablet le pone a cada renglón al armar una orden de compra.
  server.tool(
    'costo_sugerido_de_compra',
    'Suggested purchase cost per unit for items (insumos or resale products) of a venue you can access, the same one the POS tablet pre-fills when building a purchase order: the current price list of THAT supplier in the item unit if above zero, otherwise the item own cost, otherwise empty (null). Also returns the purchase IVA (IVA_16, IVA_0 or EXENTO), whether the item can be bought (a product prepared from a recipe cannot: buy its ingredients) and why not. Pesos, 1:1. Answers "¿a cuánto le compro X a este proveedor? ¿qué costo le pongo a la orden?". Pass venueId, the item ids (up to 100) and optionally supplierId. PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().describe('Venue that owns the items (must be in your scope)'),
      ids: z.array(z.string()).min(1).max(MAX_ARTICULOS_POR_CONSULTA).describe('Ids of the insumos or products to price (up to 100)'),
      supplierId: z.string().optional().describe('Supplier whose current price list to use; without it, only the item cost'),
    },
    async ({ venueId, ids, supplierId }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:read', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const articulos = await costosSugeridosDeCompra(prisma, venueId, supplierId ?? null, ids)
      return text({ ok: true, venueId, supplierId: supplierId ?? null, articulos })
    },
  )

  // «Cerrar lo que falta» (hz:5e629f81:D1): el proveedor ya no va a mandar lo que falta de una orden «Parcial». Dos pasos: la vista
  // previa dice qué renglones y cómo queda el total; la confirmación cierra EXACTAMENTE eso (renglones, versión y número de operación
  // de la vista previa, firmados en el previewToken), nunca vuelve a resolver «todos».
  server.tool(
    'close_purchase_order_remaining',
    'Close what is still missing on a partially received purchase order when the supplier will not send the rest: each chosen line keeps only what arrived, the order total goes down to what arrived and the order becomes received; stock does not change and the supplier report keeps what was originally ordered. Preview first (omit itemIds to preview every pending line), then pass confirm:true with the itemIds, version, operationId and previewToken from that preview. Amounts in pesos.',
    {
      venueId: z.string().cuid(),
      purchaseOrderId: z.string().cuid(),
      itemIds: z.array(existingId()).min(1).max(1000).optional(),
      version: z.string().datetime().optional(),
      operationId: z.string().uuid().optional(),
      previewToken: z.string().optional(),
      confirm: z.boolean().optional(),
    },
    async ({ venueId, purchaseOrderId, itemIds, version, operationId, previewToken, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:update', venueId)
      guard.requirePermission('mcp:write', venueId)
      const gate = await planGateMessage(venueId, ...INVENTORY_GATE)
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      const tool = 'close_purchase_order_remaining'
      // Como `resend_purchase_order_email`: `confirm` sin la vista previa firmada vuelve a enseñar la vista previa.
      if (confirm && previewToken) {
        const args = { venueId, purchaseOrderId, itemIds: [...(itemIds ?? [])].sort(), version, operationId }
        if (!itemIds || !version || !operationId || !validConfirmation(previewToken, scope, tool, args)) {
          return text({ ok: false, error: 'Falta la vista previa de este cierre o ya venció. Pide la vista previa otra vez.' })
        }
        // La bitácora la escribe el servicio en la MISMA transacción del cierre, con el origen del MCP; un reintento con el mismo número
        // devuelve lo guardado sin escribir otra (Codex r3 #6: antes la herramienta agregaba una segunda fila en cada confirmación).
        const order = (await cerrarLoQueFalta(
          venueId,
          purchaseOrderId,
          { itemIds, version, operationId },
          scope.staffId,
          await mcpProvenance(scope),
        )) as { id: string; orderNumber: string; status: string; total: unknown }
        return text({ ok: true, purchaseOrderId, orderNumber: order.orderNumber, status: order.status, total: num(order.total) })
      }

      const po = await getPurchaseOrder(venueId, purchaseOrderId)
      if (!po) return text({ ok: false, error: `No encontré la orden de compra "${purchaseOrderId}" en este local.` })
      const items = (po as unknown as { items: Parameters<typeof pendientesDe>[0]['items'] }).items
      const elegidos = itemIds ?? pendientesDe({ items } as Parameters<typeof pendientesDe>[0]).map(i => i.id)
      if (elegidos.length === 0) return text({ ok: false, error: 'Esta orden no tiene renglones pendientes por cerrar.' })
      const { vistaPrevia } = (await cerrarLoQueFalta(venueId, purchaseOrderId, {
        itemIds: elegidos,
        version: po.updatedAt.toISOString(),
        dryRun: true,
      })) as { vistaPrevia: VistaPreviaDelCierre }
      const key = randomUUID()
      const args = { venueId, purchaseOrderId, itemIds: [...vistaPrevia.itemIds].sort(), version: vistaPrevia.version, operationId: key }
      const costo = costoVisible(guard, venueId)
      const pesos = (n: number) => costo(`$${n.toFixed(2)}`)
      return text({
        ok: false,
        requiresConfirmation: true,
        purchaseOrderId,
        itemIds: args.itemIds,
        version: args.version,
        operationId: key,
        previewToken: issueConfirmation(scope, tool, args),
        preview: [
          `${po.orderNumber} · Cerrar lo que falta:`,
          ...vistaPrevia.renglones.map(r =>
            r.tipo === 'descartado'
              ? `${r.nombre}: ya marcado, no se paga (${pesos(r.importeAntes)} → ${pesos(r.importeDespues)})`
              : `${r.nombre}: ${r.pedido} → ${r.recibido} ${r.unidad} (se cierra ${r.cerrado})`,
          ),
          `Total: ${pesos(vistaPrevia.totalAntes)} → ${pesos(vistaPrevia.totalDespues)}`,
        ].join('\n'),
      })
    },
  )
}
