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
  type LoQueEntra,
  type LoQueSale,
  produccionYaRegistrada,
  registrarProduccion,
} from '@/services/inventory/produccion.service'
import { ensayar, soloSiEs } from '@/utils/ensayar'
import type { McpScope } from '../scope'
import { costoVisible } from '../costosOcultos'
import { createGuard } from '../guard'
import { text } from '../respond'
import { planGateMessage } from '../planGate'
import { mcpProvenance } from '../audit'
import { cayoEnOtro, YA_CAMBIO } from '../loQueSeVio'
import { deCuantoACuanto, detalles, di, dia, resta, verbo, zonaDe } from './existencias'
import { LO_VISTO_CAMBIO } from '@/services/shared/loVistoCambio'

const CLAVE = /^[A-Za-z0-9_-]{8,100}$/

/**
 * En la zona de la sucursal, no en la del proceso (en producción, UTC: «10:32» salía «16:32»; Codex código r3 #10). Una zona heredada
 * que no es IANA («GMT-6») cae a la Ciudad de México: `Intl` la rechaza y el dueño se quedaba sin vista previa (Codex confirmación #2).
 */
const hora = (iso: string, zona: string) =>
  new Date(iso).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short', timeZone: zona })
/** hz:39ee10e9:D9 · Lo autorizado de una producción. Las existencias no: se sigue vendiendo mientras se confirma, y se enseñan como «hoy». */
const loQueEntra = (zona: string) => (entra: LoQueEntra[]) =>
  entra.map(e => [e.rawMaterialId, e.entra, e.costo, e.caduca && dia(e.caduca, zona)])
const noSePudo = (err: AppError) => (err.code === LO_VISTO_CAMBIO ? YA_CAMBIO : { ok: false, error: err.message, code: err.code })
const loQueSale = (sale: LoQueSale[]) => sale.map(s => [s.rawMaterialId, s.sale, s.yaUsado])

/** Cada insumo que sale al deshacer; `ya` = ya se guardó. */
const enPalabras = (s: LoQueSale, ya: boolean) => {
  const caducado = resta(s.producido, s.sale)
  const queda = resta(s.habia, s.sale)
  // Codex existencias r1 H4: lo que ya no está en su lote se quita de otros, y lo que no alcanza queda debiéndose.
  const usado = s.yaUsado ?? 0
  const deOtros = queda < 0 ? resta(usado, -queda) : usado
  return [
    s.sale > 0
      ? `${ya ? verbo(s.sale, 'Se quitó', 'Se quitaron') : verbo(s.sale, 'Se quita', 'Se quitan')} ${di(s.sale, s.unit)} de «${s.name}»: ${deCuantoACuanto(s.habia, queda, ya)}${queda < 0 && s.yaUsado === null ? ', porque ya habían salido' : ''}.`
      : `De «${s.name}» no se ${ya ? 'quitó' : 'quita'} nada.`,
    ...(usado > 0
      ? [
          `De esa producción ya ${verbo(usado, 'había', 'habían')} salido ${di(usado, s.unit)}: ${
            deOtros <= 0
              ? `por eso ${ya ? 'queda' : 'quedaría'} en negativo`
              : `${deOtros < usado ? `${di(deOtros, s.unit)} se ` : 'se '}${ya ? verbo(deOtros, 'quitó', 'quitaron') : verbo(deOtros, 'quita', 'quitan')} de otros lotes${deOtros < usado ? ' y lo demás queda en negativo' : ''}`
          }.`,
        ]
      : []),
    ...(caducado > 0
      ? [
          `Ya ${verbo(caducado, 'había', 'habían')} caducado ${di(caducado, s.unit)}, que no se ${ya ? verbo(caducado, 'volvió', 'volvieron') : verbo(caducado, 'vuelve', 'vuelven')} a quitar.`,
        ]
      : []),
  ].join(' ')
}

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

      const zona = await zonaDe(venueId)
      const clave = idempotencyKey ?? `prod-${randomUUID()}`
      const vistas = confirm ? expectedLastProductions : Object.fromEntries(insumos.map(i => [i.id, i.lastProductionRunId ?? null]))
      if (!vistas || (confirm && !idempotencyKey) || ids.some(id => !(id in vistas)))
        return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
      const pedido = { idempotencyKey: clave, items: items.map(i => ({ ...i, lastSeenProductionRunId: vistas[i.rawMaterialId] })) }

      try {
        // Lo mismo que va a guardar, o por qué se niega. `null`: ya la registró otra petición con la misma clave.
        const va = await ensayar<LoQueEntra[]>(terminar => registrarProduccion(venueId, scope.staffId, pedido, 'MCP', undefined, terminar))
        const otro = va && cayoEnOtro(loQueEntra(zona)(va))
        if (otro) return otro

        if (confirm !== true) {
          if (!va) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
          const corridas = await describirCorridas(prisma, venueId, [
            ...new Set(insumos.map(i => i.lastProductionRunId).filter((id): id is string => !!id)),
          ])
          const vista = items.map(r => {
            const i = porId.get(r.rawMaterialId)!
            const e = va.find(x => x.rawMaterialId === i.id)!
            const c = i.lastProductionRunId ? corridas.get(i.lastProductionRunId) : undefined
            const ultima = c && {
              quantity: c.items.find(x => x.rawMaterialId === i.id)?.quantity ?? null,
              createdAt: c.createdAt,
              createdByName: c.createdByName,
              undoneAt: c.undoneAt,
            }
            const from = resta(e.quedan, e.entra)
            return {
              dato: {
                ...{ rawMaterialId: i.id, name: i.name, sku: i.sku, unit: i.unit, from, quantity: r.quantity, to: e.quedan },
                lastProduction: ultima ?? null,
              },
              dice: [
                `${verbo(e.entra, 'Entra', 'Entran')} ${di(e.entra, i.unit)} de «${i.name}» (SKU ${i.sku}): ${deCuantoACuanto(from, e.quedan, false)}.`,
                ...detalles(e, { unidad: i.unit, zona, ya: false, dice: costoVisible(guard, venueId) }),
                ultima
                  ? `La última producción fue de ${di(Number(ultima.quantity), i.unit)} (${hora(ultima.createdAt, zona)}${ultima.createdByName ? `, ${ultima.createdByName}` : ''})${ultima.undoneAt ? ' y ya se deshizo' : ''}.`
                  : 'Es su primera producción.',
              ],
            }
          })
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            idempotencyKey: clave,
            expectedLastProductions: vistas,
            items: vista.map(v => v.dato),
            message: [...vista.flatMap(v => v.dice), 'No se descuentan los ingredientes con que se hizo.'].join(' '),
          })
        }

        // Sin `auditMcpWrite`: el servicio deja UNA entrada en la bitácora, con la procedencia del MCP.
        const r = await registrarProduccion(
          ...([venueId, scope.staffId, pedido, 'MCP', await mcpProvenance(scope)] as const),
          va ? soloSiEs(loQueEntra(zona)(va), loQueEntra(zona)) : undefined,
        )
        return text({
          ...{ ok: true, venueId, idempotencyKey: clave, ...r },
          message: r.replayed
            ? 'Esta producción ya estaba registrada; no se sumó otra vez.'
            : `Listo: quedó registrada la producción. ${r.items
                .map(
                  i =>
                    `${verbo(Number(i.quantity), 'Entró', 'Entraron')} ${di(Number(i.quantity), i.unit)} de «${i.name}»: ${deCuantoACuanto(0, Number(i.newStock), true)}.`,
                )
                .join(' ')}`,
        })
      } catch (err) {
        if (err instanceof AppError && err.code === 'PRODUCTION_NEWER_EXISTS') {
          return text({
            ok: false,
            code: err.code,
            idempotencyKey: clave,
            found: (err.details as { found?: unknown })?.found,
            question:
              'Ya se registró una producción que la vista previa no enseñaba (ver found). Enséñasela al operador y pregúntale si ésta es OTRA tanda. Sólo si dice que sí, pide una vista previa nueva con la MISMA idempotencyKey y confírmala; si no, no hagas nada.',
          })
        }
        if (err instanceof AppError) return text(noSePudo(err))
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

      const zona = await zonaDe(venueId)
      const c = (await describirCorridas(prisma, venueId, [runId])).get(runId)
      if (!c)
        return text({ ok: false, needsInput: true, question: 'No encontré esa producción en esta sucursal. Lista las últimas sin runId.' })
      if (c.undoneAt && confirm !== true)
        return text({
          ok: true,
          alreadyUndone: true,
          runId,
          undoneAt: c.undoneAt,
          undoneByName: c.undoneByName,
          message: `Esa producción ya estaba deshecha (${c.undoneByName ?? 'alguien'}, ${hora(c.undoneAt, zona)}). No hay nada que hacer.`,
        })

      try {
        // Lo mismo que va a quitar, o por qué se niega. `null`: ya estaba deshecha.
        const va = await ensayar<LoQueSale[]>(terminar => deshacerProduccion(venueId, scope.staffId, runId, 'MCP', undefined, terminar))
        const otro = va && cayoEnOtro(loQueSale(va))
        if (otro) return otro
        if (confirm !== true) {
          if (!va) return text({ ok: false, needsInput: true, error: 'Solicita una nueva vista previa.' })
          return text({
            ok: false,
            requiresConfirmation: true,
            venueId,
            runId,
            items: c.items.map(i => ({ ...i, stockNow: va.find(v => v.rawMaterialId === i.rawMaterialId)?.habia ?? null })),
            message: [
              `Se deshace la producción del ${hora(c.createdAt, zona)}${c.createdByName ? ` (${c.createdByName})` : ''}.`,
              ...va.map(v => enPalabras(v, false)),
              'Queda marcada como deshecha, y eso no se puede revertir.',
            ].join(' '),
          })
        }

        let salio: LoQueSale[] = []
        const soloLoVisto = va && soloSiEs(loQueSale(va), loQueSale)
        const r = await deshacerProduccion(venueId, scope.staffId, runId, 'MCP', await mcpProvenance(scope), sale => {
          soloLoVisto?.(sale)
          salio = sale
        })
        return text({
          ok: true,
          venueId,
          ...r,
          message: r.alreadyUndone
            ? 'Esa producción ya estaba deshecha; no se quitó nada otra vez.'
            : ['Listo: la producción quedó deshecha.', ...salio.map(v => enPalabras(v, true))].join(' '),
        })
      } catch (err) {
        if (err instanceof AppError) return text(noSePudo(err))
        throw err
      }
    },
  )
}
