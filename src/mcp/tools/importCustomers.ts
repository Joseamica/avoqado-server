import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { importarClientas, previsualizar } from '@/services/customers/importar/importarClientas'
import type { RenglonRevisado } from '@/services/customers/importar/revisarRenglones'
import { palabrasDelPaquete } from '@/services/credits/palabrasDelPaquete'
import { operationHash } from '@/utils/operationHash'
import { createGuard } from '../guard'
import { veContacto } from '../contactoOculto'
import { text } from '../respond'
import type { McpScope } from '../scope'

const celda = (descripcion: string) => z.string().max(500).optional().describe(descripcion)

/**
 * hz:c222f6db:D1 · Importar clientas con su paquete vigente, sólo en el MCP libre. Es el mismo servicio que la ventana «Importar» del panel: decide
 * igual, y repetir la lista no duplica. Lo que trae un aviso no entra hasta que la persona lo acepta en otra vista previa.
 */
const unidadDe = (renglones: RenglonRevisado[]) => palabrasDelPaquete(renglones.flatMap(r => r.paquete?.productTypes ?? [])).unidad
const porQueNo = (r: RenglonRevisado) => (r.sinPaquete === 'VENCIDO' ? 'ya venció' : `ya no le quedan ${unidadDe([r])}`)

export function registerImportCustomersTool(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'import_customers',
    'Bring MANY customers of a venue you can access from another system in one go (1-100 rows), each with the class or credit package she already bought there: purchase date, classes left and expiry. It is NOT a sale: nothing is charged, nothing counts as revenue, and no email or WhatsApp is sent. The package must already exist in the venue, written with the same name (see list_credit_packs). One row per package; a customer with two packages takes two rows with the same phone. By DEFAULT it only PREVIEWS: which rows are ready, which need review (with the warning to read to the operator), which have an error, and which were already there. To accept rows that need review, call the PREVIEW again adding acceptWarningsForRows with their row numbers; then confirm that second preview with confirm:true. Existing customers are matched by phone and never modified. Expired packages, or with 0 classes left, are not created (only the customer is). If anything changed since the preview, nothing is saved. Repeating the same list is safe: it does not duplicate. This WRITES — requires customers:create, and creditPacks:sell plus creditPacks:update when any row has a package.',
    {
      venueId: z.string().describe('Venue to import into (must be in your scope)'),
      rows: z
        .array(
          z.object({
            firstName: z.string().max(500).describe('First name'),
            lastName: celda('Last name(s)'),
            phone: z.string().max(500).describe('Phone, 10 digits (Mexico) or with country code'),
            email: celda('Email'),
            pack: celda('Package name exactly as in the venue; omit to bring only the customer'),
            purchaseDate: celda('Date she bought it: YYYY-MM-DD or day/month/year'),
            classesLeft: celda('Classes left, as a number, e.g. "5"; omit when the package is unlimited'),
            expiresOn: celda('Date it expires, only if it differs from purchase date + the days of the package'),
            note: celda('Note to keep with the package'),
          }),
        )
        .min(1, 'Manda al menos un cliente')
        .max(100, 'A lo más 100 renglones por llamada'),
      acceptWarningsForRows: z
        .array(z.number().int().positive())
        .max(100)
        .optional()
        .describe('Row numbers (1 = first row) whose warnings the operator read and accepted'),
      expectedSourceFingerprint: z.string().optional().describe('Exact fingerprint returned by the preview'),
      confirm: z.boolean().optional().describe('Must be true to save; without it you get a preview'),
    },
    async ({ venueId, rows, acceptWarningsForRows = [], expectedSourceFingerprint, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('customers:create', venueId)
      if (rows.some(r => r.pack?.trim())) {
        guard.requirePermission('creditPacks:sell', venueId)
        guard.requirePermission('creditPacks:update', venueId)
      }
      const renglones = rows.map((r, i) => ({
        fila: i + 1,
        nombre: r.firstName,
        apellidos: r.lastName,
        telefono: r.phone,
        correo: r.email,
        paquete: r.pack,
        fechaDeCompra: r.purchaseDate,
        quedan: r.classesLeft,
        vence: r.expiresOn,
        nota: r.note,
      }))
      const sinContacto = !veContacto(guard, venueId)
      const revisados = await previsualizar(venueId, renglones, { sinContacto })
      const aceptados = new Set(acceptWarningsForRows)
      const entran = revisados.filter(r => r.estado === 'LISTA' || (r.estado === 'POR_REVISAR' && aceptados.has(r.fila)))
      const porRevisar = revisados.filter(r => r.estado === 'POR_REVISAR' && !aceptados.has(r.fila))
      const conError = revisados.filter(r => r.estado === 'ERROR')
      const yaEstaban = revisados.filter(r => r.estado === 'YA_ESTABA')
      // Ya tienen ficha, pero el paquete de su renglón no se entrega: nunca se esconde en «ya estaban».
      const sinPaquete = yaEstaban.filter(r => r.sinPaquete)
      const resumen = {
        ready: entran.length,
        needsReview: porRevisar.length,
        withError: conError.length,
        alreadyThere: yaEstaban.length,
        packNotAdded: sinPaquete.length,
      }
      const listas = {
        summary: resumen,
        ready: entran.map(r => ({
          row: r.fila,
          name: r.nombre,
          newCustomer: r.clienta === 'NUEVA',
          pack: r.paquete,
          ...(r.sinPaquete ? { packNotCreated: porQueNo(r) } : {}),
          ...(r.avisos.length ? { acceptedWarnings: r.avisos.map(a => a.texto) } : {}),
        })),
        needsReview: porRevisar.map(r => ({ row: r.fila, name: r.nombre, pack: r.paquete, warnings: r.avisos.map(a => a.texto) })),
        withError: conError.map(r => ({ row: r.fila, name: r.nombre, error: r.error })),
        packNotAdded: sinPaquete.map(r => ({
          row: r.fila,
          name: r.nombre,
          pack: r.paquete,
          reason: porQueNo(r),
          ...(r.avisos.length ? { notes: r.avisos.map(a => a.texto) } : {}),
        })),
      }
      if (entran.length === 0)
        return text({
          ok: yaEstaban.length === revisados.length,
          imported: 0,
          message:
            yaEstaban.length === revisados.length
              ? sinPaquete.length
                ? `No hay nada que importar. ${sinPaquete.length} ya tienen ficha, pero su paquete no se agrega porque ya venció o no le quedan ${unidadDe(sinPaquete)} (ver packNotAdded).`
                : 'Todas ya estaban: no hay nada que importar.'
              : 'Todavía no hay renglones listos: corrige los que tienen error, o vuelve a pedir la vista previa con acceptWarningsForRows para los que la persona ya revisó.',
          ...listas,
        })
      const huella = operationHash(entran.map(r => [r.fila, r.huella, r.avisos.map(a => a.codigo)]))
      if (!confirm)
        return text({
          ok: false,
          requiresConfirmation: true,
          expectedSourceFingerprint: huella,
          message:
            `Se importarán ${entran.length} renglón(es). No se cobra nada ni se avisa a los clientes.` +
            (porRevisar.length
              ? ` ${porRevisar.length} por revisar NO entran: léele sus avisos a la persona y, si los acepta, vuelve a pedir la vista previa con acceptWarningsForRows.`
              : '') +
            (conError.length ? ` ${conError.length} con error no entran.` : ''),
          ...listas,
        })
      if (expectedSourceFingerprint !== huella)
        return text({
          ok: false,
          stale: true,
          needsInput: true,
          error: 'Algo cambió desde la vista previa: no se guardó nada. Pide una vista previa nueva y confírmala.',
          imported: 0,
          ...listas,
        })

      const vista = new Map(entran.map(r => [r.fila, r]))
      const resultados = await importarClientas(
        venueId,
        renglones.flatMap(r => {
          const v = vista.get(r.fila)
          return v ? [{ ...r, huella: v.huella, aceptados: v.avisos.map(a => a.codigo) }] : []
        }),
        { staffId: scope.staffId, origen: 'MCP' },
        { sinContacto },
      )
      const importadas = resultados.filter(r => r.resultado === 'IMPORTADA').length
      const fallaron = resultados.filter(r => r.resultado === 'ERROR' || r.resultado === 'CAMBIO')
      return text({
        ok: fallaron.length === 0,
        imported: importadas,
        message: `Se importaron ${importadas} renglón(es).` + (fallaron.length ? ` ${fallaron.length} no se guardaron (ver failed).` : ''),
        failed: fallaron.map(r => ({ row: r.fila, error: r.error ?? 'Cambió desde la vista previa: vuelve a pedirla.' })),
        needsReview: listas.needsReview,
        withError: listas.withError,
      })
    },
  )
}
