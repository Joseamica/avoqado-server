import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { hasPermission } from '@/services/access/access.service'
import type { McpScope } from '../scope'
import { ScopeError, enforceWriteScope } from '../guard'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { mapPaymentForm, parseAmount, resolveIccid, resolveStaffByCode, resolveVenue } from '@/services/dashboard/manualSale.resolvers'
import { createOneManualSale, isPortabilidadSale, resolveRowNumbers } from '@/services/dashboard/manualSale.service'
import { normalizeSerial } from '@/services/serialized-inventory/serializedInventory.service'
import prisma from '@/utils/prismaClient'
import { cayoEnOtro, porQueNo } from '../loQueSeVio'
import { sinRuido } from '../decimales'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { isLinkingNumberEnabledForOrg } from '@/services/playtelecom/linkingNumber.flag'
import type { ManualSaleRowInput } from '@/schemas/dashboard/manualSale.schema'

/** El día que se tecleó, tal cual (el mediodía UTC no lo corre). */
const FECHA = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: 'UTC' })

/**
 * record_serialized_sale — single-row version of "Subir ventas fuera de TPV"
 * (Task 4's `createOneManualSale`), exposed through the customer MCP so an
 * operator can record ONE external SIM sale (decided offline — PlayTelecom /
 * Walmart) by conversation, without the bulk upload flow. Confirm-gated like
 * every money/inventory-affecting MCP write: it both creates a paid Order +
 * Payment AND flips a SerializedItem to SOLD.
 *
 * `saleStatus` mirrors the sheet's "Estatus de Venta" column: "Aprobada"
 * (default) records a good sale; "Rechazada" records a LOST one — the SIM left
 * the shelf but the line could not be linked/ported and the customer is gone.
 * Both flip the SIM to SOLD; only the SaleVerification differs (COMPLETED vs
 * REJECTED). The confirmation preview says which one out loud, because an
 * LLM-driven "regístrala como rechazada" that lands on the wrong branch is only
 * undone by hand.
 *
 * ORG-level write, not per-venue: the caller does not pre-select a venueId —
 * `createOneManualSale` resolves `storeName` against the org's own venues
 * internally (see `manualSale.resolvers.ts`). So this mirrors
 * `saleVerifications.ts`'s `requireReviewAccess()` pattern (any venue in the
 * connected staff's ACTIVE org that grants the permission) rather than
 * `guard.venueFilter(venueId)` + `guard.requirePermission(perm, venueId)`,
 * which both assume a single pre-known venue.
 */
export function registerManualSaleTools(server: McpServer, scope: McpScope) {
  /** Same shape as saleVerifications.ts's requireReviewAccess: gate on the ACTIVE org, any venue. */
  function requireManualSaleAccess(): void {
    // Org-level WRITE — must participate in the same mcp:write kill-switch as venue writes.
    enforceWriteScope(scope, 'manual-sales:create')
    for (const access of scope.perVenueAccess.values()) {
      if (access.organizationId === scope.activeOrg && hasPermission(access, 'manual-sales:create')) return
    }
    throw new ScopeError('Missing permission manual-sales:create in this organization')
  }

  server.tool(
    'record_serialized_sale',
    'Record ONE SIM sale made OUTSIDE the TPV (PlayTelecom / Walmart external sale, already documentation-approved offline) — creates a paid order + payment and flips the SIM (by ICCID) to SOLD in a single step. This is the single-sale sibling of the dashboard\'s bulk "Subir ventas fuera de TPV" upload. Identify the SIM by iccid, the seller by promoterCode OR promoterName (at least one), and the store by storeName (must match a venue in your org). saleDate is the venue-local calendar day (YYYY-MM-DD). amount is in PESOS (e.g. 250.00), never cents. When the organization has the número de vinculación turned on, linkingNumber (número de vinculación, 9 or 10 digits) is required, and portedNumber (número portado) too when saleType is a Portabilidad; otherwise both are ignored. By DEFAULT this only PREVIEWS the sale; call again with confirm:true to actually record it. This WRITES — requires manual-sales:create in your organization.',
    {
      iccid: z.string().min(5).describe('ICCID printed/encoded on the SIM being sold'),
      promoterCode: z.string().optional().describe("Seller's employee code. Provide this OR promoterName (at least one)"),
      promoterName: z.string().optional().describe("Seller's full name, used when promoterCode is not known"),
      storeName: z.string().min(1).describe('Store name — must match a venue in your organization (e.g. "BAE Unidad Pavón (898)")'),
      saleDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (usa AAAA-MM-DD)')
        .describe('Venue-local calendar day the sale happened, YYYY-MM-DD'),
      saleType: z.string().min(1).describe('Sale type, e.g. "Línea nueva" or "Portabilidad"'),
      paymentForm: z.string().min(1).describe('How it was paid, e.g. "Efectivo", "Tarjeta", "No aplica"'),
      amount: z.union([z.number(), z.string()]).describe('Sale amount in PESOS (major units), e.g. 250.00 — never cents'),
      simType: z.string().optional().describe("SIM type/category label; falls back to the SIM's existing category if omitted"),
      saleStatus: z
        .enum(['Aprobada', 'Rechazada'])
        .optional()
        .describe(
          'Outcome of the sale. "Aprobada" (default) = good sale. "Rechazada" = the SIM left but the line could not be linked/ported and the sale was lost — the SIM still leaves inventory, but the sale is not billable.',
        ),
      rejectionNote: z
        .string()
        .optional()
        .describe('Free-text reason, only used when saleStatus is "Rechazada" (e.g. "no se pudo vincular, el cliente ya se lo llevó")'),
      linkingNumber: z
        .string()
        .optional()
        .describe(
          'Número de vinculación de la línea (9 o 10 dígitos). Obligatorio cuando la organización tiene activado el número de vinculación',
        ),
      portedNumber: z
        .string()
        .optional()
        .describe(
          'Número portado (9 o 10 dígitos), sólo en una Portabilidad; ahí es obligatorio cuando la organización tiene activado el número de vinculación',
        ),
      confirm: z.boolean().optional().describe('Must be true to actually record the sale; without it you get a preview'),
    },
    async ({
      iccid,
      promoterCode,
      promoterName,
      storeName,
      saleDate,
      saleType,
      paymentForm,
      amount,
      simType,
      saleStatus,
      rejectionNote,
      linkingNumber,
      portedNumber,
      confirm,
    }) => {
      requireManualSaleAccess() // throws ScopeError if no venue in the active org grants manual-sales:create

      if (!promoterCode && !promoterName) {
        return text({ ok: false, error: 'Necesito promoterCode o promoterName para identificar al vendedor.' })
      }

      // El importe que de verdad queda: el mismo cálculo del servicio. «No aplica» registra $0 aunque traiga precio, y se enseñaba $250
      // (hz:39ee10e9:D4, Codex r12 #1).
      const { method, amountApplies } = mapPaymentForm(paymentForm)
      let monto
      try {
        monto = new Prisma.Decimal(sinRuido(2)(parseAmount(amount, amountApplies).toNumber()))
      } catch {
        monto = null
      }
      if (!monto?.isFinite() || monto.isNegative() || monto.decimalPlaces() > 2)
        return text({ ok: false, error: `El importe «${amount}» no es válido: va en pesos, de 0 en adelante y con hasta 2 decimales.` })

      const dia = new Date(`${saleDate}T12:00:00Z`)
      if (isNaN(dia.getTime()) || dia.toISOString().slice(0, 10) !== saleDate)
        return text({ ok: false, error: `La fecha ${saleDate} no existe.` })

      // Lo mismo que resuelve el servicio al registrar (el código manda sobre el nombre), para enseñar a quién y dónde quedará.
      const [sim, vendedor, tienda, porNombre] = await Promise.all([
        resolveIccid(scope.activeOrg, iccid, prisma),
        resolveStaffByCode(scope.activeOrg, promoterCode, promoterName, prisma),
        resolveVenue(scope.activeOrg, storeName, undefined, prisma),
        promoterCode && promoterName ? resolveStaffByCode(scope.activeOrg, undefined, promoterName, prisma) : null,
      ])
      const falta = [sim, vendedor, tienda].find(r => 'error' in r)
      if ('error' in sim || 'error' in vendedor || 'error' in tienda) return text({ ok: false, error: (falta as { error: string }).error })
      if (porNombre && 'staff' in porNombre && porNombre.staff.id !== vendedor.staff.id)
        return text({ ok: false, error: `El código ${promoterCode} no es de ${promoterName}. Pregunta cuál de los dos es el vendedor.` })
      const row: ManualSaleRowInput = {
        iccid,
        promoterCode,
        promoterName,
        storeName,
        saleDate,
        saleType,
        paymentForm,
        amount: monto.toFixed(2),
        simType,
        saleStatus,
        rejectionNote,
        linkingNumber,
        portedNumber,
      }
      // Con el interruptor prendido el servicio exige el número; apagado, no lo guarda (igual que siempre).
      const requireLinkingNumber = await isLinkingNumberEnabledForOrg(scope.activeOrg)
      const numeros = resolveRowNumbers(row, requireLinkingNumber)
      if ('error' in numeros) return text({ ok: false, error: numeros.error })
      // `markAsSold` vende la ficha de la tienda si existe; la de la organización, que es la que busca el ICCID, se queda como estaba.
      const deLaTienda = await prisma.serializedItem.findUnique({
        where: { venueId_serialNumber: { venueId: tienda.venue.id, serialNumber: normalizeSerial(sim.item.serialNumber) } },
        select: { id: true },
      })
      const otro = cayoEnOtro([sim.item.id, deLaTienda?.id ?? null, vendedor.staff.id, tienda.venue.id, requireLinkingNumber])
      if (otro) return otro

      const seller = `${vendedor.staff.firstName} ${vendedor.staff.lastName}`.trim()
      const isRejected = saleStatus === 'Rechazada'

      if (!confirm) {
        const pesos = formatoPesos(monto)
        const comoQueda = !amountApplies
          ? ': no se registra dinero'
          : method === 'OTHER'
            ? ', que se guarda como «Otro»'
            : /^d[eé]bito$/i.test(paymentForm.trim())
              ? ', que se guarda como tarjeta de crédito'
              : ''
        const cobro = `${pesos} (${paymentForm}${comoQueda})`
        // Lo que se pidió y no se va a guardar: se dice, y va aparte de lo que sí queda.
        const sinGuardar = requireLinkingNumber
          ? []
          : [linkingNumber && `número de vinculación ${linkingNumber}`, portedNumber && `número portado ${portedNumber}`].filter(Boolean)
        const pedido = typeof amount === 'number' ? amount : Number(amount)
        return text({
          ok: false,
          requiresConfirmation: true,
          change: {
            iccid: sim.item.serialNumber,
            seller,
            storeName: tienda.venue.name,
            saleDate,
            saleType,
            simType,
            paymentForm,
            amount: row.amount,
            ...(!amountApplies && pedido > 0 ? { requestedAmount: pedido.toFixed(2) } : {}),
            saleStatus: isRejected ? 'RECHAZADA (venta perdida)' : 'Aprobada',
            // Con la captura apagada van los que se pidieron, como siempre, y aparte se dice que no se guardan.
            linkingNumber: requireLinkingNumber ? (numeros.linkingNumber ?? undefined) : linkingNumber,
            portedNumber: requireLinkingNumber ? (numeros.portedNumber ?? undefined) : portedNumber,
            ...(sinGuardar.length ? { numbersSaved: false } : {}),
          },
          message: [
            `Se registra la venta del SIM ${sim.item.serialNumber} a nombre de ${seller} en ${tienda.venue.name}, con fecha ${FECHA.format(dia)}: ${cobro}, ${saleType}.`,
            isRejected
              ? `El SIM queda como vendido${monto.isZero() ? '' : ` y el pago de ${pesos}, registrado`}, pero la venta queda RECHAZADA y no cuenta como buena.${rejectionNote ? ` Motivo: «${rejectionNote}».` : ''}`
              : 'El SIM queda como vendido y la venta, aprobada.',
            deLaTienda
              ? 'Esa serie está dada de alta dos veces: se vende la de la tienda, y la de la organización sigue contando como disponible.'
              : null,
            isPortabilidadSale(saleType) && !/^portabilidad$/i.test(saleType.trim())
              ? 'Como dice «portabilidad», se guarda como una portabilidad.'
              : null,
            !isRejected && rejectionNote ? 'El motivo de rechazo no se guarda, porque la venta va aprobada.' : null,
            numeros.linkingNumber
              ? `Número de vinculación: ${numeros.linkingNumber}.${numeros.portedNumber ? ` Número portado: ${numeros.portedNumber}.` : ''}`
              : null,
            sinGuardar.length
              ? `El ${sinGuardar.join(' y el ')} no se ${sinGuardar.length > 1 ? 'guardan' : 'guarda'} en la venta: tu organización no tiene activada esa captura.`
              : null,
          ]
            .filter(Boolean)
            .join(' '),
        })
      }

      const result = await createOneManualSale(scope.activeOrg, scope.staffId, row, {
        requireLinkingNumber,
        visto: { ficha: deLaTienda?.id ?? sim.item.id, tienda: tienda.venue.id, vendedor: vendedor.staff.id },
      })
      if (!result.ok) return text(porQueNo({ code: result.code, message: result.error }))

      await auditMcpWrite(scope, {
        action: 'MANUAL_SALE_RECORDED_VIA_MCP',
        entity: 'Order',
        entityId: result.orderId,
        venueId: result.venueId,
        data: { iccid, seller, storeName, saleDate, amount: row.amount, saleStatus: result.saleStatus, linkingNumber, portedNumber },
      })

      return text({
        ok: true,
        orderId: result.orderId,
        verificationId: result.verificationId,
        venueId: result.venueId,
        saleStatus: result.saleStatus,
        message: isRejected
          ? `Venta RECHAZADA registrada: el SIM ${iccid} queda como vendido, y la venta de ${seller} en ${tienda.venue.name} queda marcada como perdida.`
          : `Venta registrada: SIM ${iccid} vendido por ${seller} en ${tienda.venue.name}.`,
      })
    },
  )
}
