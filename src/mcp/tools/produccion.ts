/**
 * MCP de clientes — «Registrar producción» y «Deshacer producción» (hz:ddfcd1d0:D4): entrada de los insumos «Lo hacemos aquí» (la
 * pieza horneada que va dentro de la receta del producto que se vende) y su corrección. Mismo servicio que el panel.
 *
 * - Dos pasos sobre IDS (de `list_raw_materials`): la confirmación ejecuta exactamente los ids y cantidades que se vieron, nunca
 *   un nombre re-resuelto (Codex r4 #5).
 * - La vista previa entrega una clave (`idempotencyKey`) y la última producción de cada insumo que ENSEÑÓ (`expectedLastProductions`);
 *   las dos quedan firmadas. Si al confirmar ya hay otra producción que la vista previa no enseñaba, no se suma: el SERVIDOR dice
 *   cuáles y se pregunta «¿Es otra tanda?» con una vista previa nueva CON LA MISMA CLAVE (dirección A, 7-dic; Codex r5 #9).
 * - Repetir la confirmación devuelve lo guardado; y si el permiso de confirmar ya venció, volver a pedir la vista previa CON ESA
 *   CLAVE dice si ya se registró (y si alguien la deshizo), sin sumar otra vez (Codex r4 #6, r5 #3).
 * - Auditoría: el servicio escribe la bitácora con origen MCP; aquí no se duplica.
 */
import { randomUUID } from 'crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Decimal } from '@prisma/client/runtime/library'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import AppError from '@/errors/AppError'
import {
  describirCorridas,
  deshacerProduccion,
  listarProducciones,
  produccionYaRegistrada,
  registrarProduccion,
} from '@/services/inventory/produccion.service'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { mcpProvenance } from '../audit'
import { zonaValida } from '@/utils/datetime'

const CLAVE = /^[A-Za-z0-9_-]{8,100}$/

/**
 * En la zona de la sucursal, no en la del proceso (en producción, UTC: «10:32» salía «16:32»; Codex código r3 #10). Una zona heredada
 * que no es IANA («GMT-6») cae a la Ciudad de México: `Intl` la rechaza y el dueño se quedaba sin vista previa (Codex confirmación #2).
 */
const hora = (iso: string, zona: string) =>
  new Date(iso).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short', timeZone: zona })
const zonaDe = async (venueId: string) =>
  zonaValida((await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone)

export function registerProductionTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)

  server.tool(
    'register_production',
    'Register what the venue PRODUCED in house (e.g. 40 baked conchas): adds stock to ingredients marked «Lo hacemos aquí» (made here), such as the baked piece used inside the recipe of the product that is sold. It is NOT for purchases (receive the purchase order) nor for counts. Get each exact id and unit from list_raw_materials (producedInHouse: true). quantity is what was produced, in the ingredient unit. Preview by default: show the ingredients, «antes → después» and the last production already registered of each one to the operator, then confirm with the returned arguments and token. If the answer says a production was already registered that the preview did not show (PRODUCTION_NEWER_EXISTS), show those productions and ask the operator whether this is ANOTHER batch; only if yes, request a new preview WITH THE SAME idempotencyKey and confirm it. If the confirmation timed out or its answer was lost, NEVER start a new preview without the key: call again with the same idempotencyKey and it tells you whether it was already registered. Requires inventory:adjust and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1, 'La sucursal es requerida').describe('Exact venue chosen by the operator'),
      items: z
        .array(
          z.object({
            rawMaterialId: z.string().min(1, 'El insumo es requerido').describe('Exact ingredient id from list_raw_materials'),
            quantity: z
              .number()
              .finite('La cantidad debe ser finita')
              .positive('La cantidad debe ser mayor a cero')
              .max(999_999, 'La cantidad es demasiado grande')
              .refine(v => new Decimal(v).decimalPlaces() <= 3, 'La cantidad admite hasta 3 decimales')
              .describe('How much was produced, in the ingredient unit'),
          }),
        )
        .min(1, 'Agrega al menos un insumo')
        .max(100, 'Registra a lo más 100 insumos a la vez')
        .refine(items => new Set(items.map(i => i.rawMaterialId)).size === items.length, 'Cada insumo va una sola vez'),
      idempotencyKey: z
        .string()
        .regex(CLAVE, 'La clave del registro no es válida')
        .optional()
        .describe('Leave empty on a new registration. Pass the key of a previous preview to check or finish THAT registration.'),
      expectedLastProductions: z
        .record(z.string(), z.string().nullable())
        .optional()
        .describe('Do not fill it: the preview returns it (the last production of each ingredient that was shown).'),
      confirm: z.boolean().optional().describe('True only after the operator authorizes the preview'),
    },
    async ({ venueId, items, idempotencyKey, expectedLastProductions, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Con la clave de una corrida ya guardada, la vista previa Y la confirmación repetida devuelven su comprobante, aunque el
      // insumo haya cambiado después (Codex código r1 #5: desmarcado entre la confirmación perdida y la repetida).
      if (idempotencyKey) {
        try {
          const guardada = await produccionYaRegistrada(venueId, idempotencyKey, items)
          if (guardada) {
            return text({
              ok: true,
              alreadyRegistered: true,
              ...guardada,
              message: guardada.undoneAt
                ? `Esta producción ya estaba registrada y ${guardada.undoneByName ?? 'alguien'} la deshizo (${hora(guardada.undoneAt, await zonaDe(venueId))}). No se sumó otra vez.`
                : 'Esta producción ya estaba registrada; no se sumó otra vez.',
            })
          }
        } catch (err) {
          if (err instanceof AppError && err.code === 'PRODUCTION_KEY_REUSED')
            return text({ ok: false, error: 'Esa clave ya registró otra producción. Para un registro nuevo, llama sin idempotencyKey.' })
          throw err
        }
      }

      const ids = items.map(i => i.rawMaterialId)
      const insumos = await prisma.rawMaterial.findMany({
        where: { venueId, id: { in: ids }, deletedAt: null },
        select: {
          id: true,
          name: true,
          sku: true,
          unit: true,
          currentStock: true,
          active: true,
          producedInHouse: true,
          lastProductionRunId: true,
        },
        take: ids.length,
      })
      const porId = new Map(insumos.map(i => [i.id, i]))
      const faltan = ids.filter(id => !porId.has(id))
      if (faltan.length)
        return text({
          ok: false,
          needsInput: true,
          question: `No encontré ${faltan.length === 1 ? 'ese insumo' : 'esos insumos'} en esta sucursal (${faltan.join(', ')}). Revisa los ids con list_raw_materials; no uses otro como sustituto.`,
        })
      for (const i of insumos) {
        if (!i.active) return text({ ok: false, error: `«${i.name}» está inactivo.` })
        if (!i.producedInHouse) return text({ ok: false, error: `Marca «Lo hacemos aquí» en «${i.name}» para registrar su producción.` })
      }

      if (confirm !== true) {
        const corridas = await describirCorridas(prisma, venueId, [
          ...new Set(insumos.map(i => i.lastProductionRunId).filter((id): id is string => !!id)),
        ])
        const vista = items.map(r => {
          const i = porId.get(r.rawMaterialId)!
          const antes = new Decimal(i.currentStock)
          const c = i.lastProductionRunId ? corridas.get(i.lastProductionRunId) : undefined
          return {
            rawMaterialId: i.id,
            name: i.name,
            sku: i.sku,
            unit: i.unit,
            from: antes.toNumber(),
            quantity: r.quantity,
            to: antes.add(r.quantity).toNumber(),
            lastProduction: c
              ? {
                  quantity: c.items.find(x => x.rawMaterialId === i.id)?.quantity ?? null,
                  createdAt: c.createdAt,
                  createdByName: c.createdByName,
                  undoneAt: c.undoneAt,
                }
              : null,
          }
        })
        const zona = await zonaDe(venueId)
        const ultima = (v: (typeof vista)[number]) =>
          v.lastProduction
            ? ` (última producción: ${v.lastProduction.quantity} ${v.unit}, ${hora(v.lastProduction.createdAt, zona)}${v.lastProduction.createdByName ? `, ${v.lastProduction.createdByName}` : ''}${v.lastProduction.undoneAt ? ', deshecha' : ''})`
            : ' (sin producciones antes)'
        return text({
          ok: false,
          requiresConfirmation: true,
          venueId,
          idempotencyKey: idempotencyKey ?? `prod-${randomUUID()}`,
          expectedLastProductions: Object.fromEntries(insumos.map(i => [i.id, i.lastProductionRunId ?? null])),
          items: vista,
          message: `Registrar producción en esta sucursal: ${vista.map(v => `«${v.name}» (SKU ${v.sku}) ${v.from} → ${v.to} ${v.unit}${ultima(v)}`).join('; ')}. Confirma con el operador.`,
        })
      }

      if (!idempotencyKey || !expectedLastProductions || ids.some(id => !(id in expectedLastProductions)))
        return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      try {
        // Sin `auditMcpWrite`: el servicio deja UNA entrada en la bitácora, con la procedencia del MCP.
        const r = await registrarProduccion(
          venueId,
          scope.staffId,
          { idempotencyKey, items: items.map(i => ({ ...i, lastSeenProductionRunId: expectedLastProductions[i.rawMaterialId] })) },
          'MCP',
          await mcpProvenance(scope),
        )
        return text({ ok: true, venueId, idempotencyKey, ...r })
      } catch (err) {
        if (err instanceof AppError && err.code === 'PRODUCTION_NEWER_EXISTS') {
          return text({
            ok: false,
            code: err.code,
            idempotencyKey,
            found: (err.details as { found?: unknown })?.found,
            question:
              'Ya se registró una producción que la vista previa no enseñaba (ver found). Enséñasela al operador y pregúntale si ésta es OTRA tanda. Sólo si dice que sí, pide una vista previa nueva con la MISMA idempotencyKey y confírmala; si no, no hagas nada.',
          })
        }
        if (err instanceof AppError) return text({ ok: false, error: err.message, code: err.code })
        throw err
      }
    },
  )

  server.tool(
    'undo_production',
    'Undo a production registered by mistake («Deshacer producción»): takes out what that production added (its own batch first; what was already sold leaves the stock negative), valued at the cost it entered with. The production is kept and marked undone with who and when; it can be undone only once. Without runId it lists the latest productions so the operator can choose one. With runId it previews what will be taken out; confirm with the returned arguments and token only after the operator authorizes. Requires inventory:adjust and PREMIUM (INVENTORY_TRACKING).',
    {
      venueId: z.string().min(1, 'La sucursal es requerida').describe('Exact venue chosen by the operator'),
      runId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,100}$/, 'La producción no es válida')
        .optional()
        .describe('Production id from the list; leave empty to list'),
      confirm: z.boolean().optional().describe('True only after the operator authorizes the preview'),
    },
    async ({ venueId, runId, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('inventory:adjust', venueId)
      const gate = await planGateMessage(venueId, 'INVENTORY_TRACKING', 'El control de inventario')
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      if (!runId) {
        const lista = await listarProducciones(venueId, { limit: 20 })
        return text({
          ok: true,
          ...lista,
          message: 'Éstas son las últimas producciones. Pregunta al operador cuál deshacer y llama con su runId.',
        })
      }

      if (confirm !== true) {
        const c = (await describirCorridas(prisma, venueId, [runId])).get(runId)
        if (!c)
          return text({
            ok: false,
            needsInput: true,
            question: 'No encontré esa producción en esta sucursal. Lista las últimas sin runId.',
          })
        if (c.undoneAt)
          return text({
            ok: true,
            alreadyUndone: true,
            runId,
            undoneAt: c.undoneAt,
            undoneByName: c.undoneByName,
            message: `Esa producción ya estaba deshecha (${c.undoneByName ?? 'alguien'}, ${hora(c.undoneAt, await zonaDe(venueId))}). No hay nada que hacer.`,
          })
        const existencias = await prisma.rawMaterial.findMany({
          where: { venueId, id: { in: c.items.map(i => i.rawMaterialId) } },
          select: { id: true, currentStock: true },
          take: c.items.length,
        })
        const hoy = new Map(existencias.map(e => [e.id, new Decimal(e.currentStock).toNumber()]))
        // Codex r5 #9: lo que se autoriza es QUITAR esas cantidades sobre la existencia que haya al confirmar (puede quedar en
        // negativo si ya se vendieron), no un «después» fijo que una venta en medio cambiaría.
        return text({
          ok: false,
          requiresConfirmation: true,
          venueId,
          runId,
          items: c.items.map(i => ({ ...i, stockNow: hoy.get(i.rawMaterialId) ?? null })),
          message: `Deshacer la producción del ${hora(c.createdAt, await zonaDe(venueId))}${c.createdByName ? ` (${c.createdByName})` : ''}: se quitarán ${c.items
            .map(i => `${i.quantity} ${i.unit} de «${i.name}» (hoy hay ${hoy.get(i.rawMaterialId) ?? '?'})`)
            .join(
              '; ',
            )}. Se quita sobre la existencia que haya al confirmar; si ya se vendieron, puede quedar en negativo. Lo de esta tanda que ya caducó salió del inventario y no se vuelve a quitar. Confirma con el operador.`,
        })
      }

      try {
        const r = await deshacerProduccion(venueId, scope.staffId, runId, 'MCP', await mcpProvenance(scope))
        return text({
          ok: true,
          venueId,
          ...r,
          message: r.alreadyUndone
            ? 'Esa producción ya estaba deshecha; no se quitó nada otra vez.'
            : `Producción deshecha.${r.items
                .filter(i => i.alreadyExpired && new Decimal(i.alreadyExpired).greaterThan(0))
                .map(i => ` De «${i.name}», ${i.alreadyExpired} ${i.unit} ya habían caducado y no se volvieron a quitar.`)
                .join('')}`,
        })
      } catch (err) {
        if (err instanceof AppError) return text({ ok: false, error: err.message, code: err.code })
        throw err
      }
    },
  )
}
