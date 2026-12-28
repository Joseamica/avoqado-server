import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StaffRole } from '@prisma/client'
import { z } from 'zod'
import logger from '@/config/logger'
import { authorizeCatalogRequest } from '@/services/master-catalog/catalogAuthorization.service'
import { getCatalogItem, listCatalogItems } from '@/services/master-catalog/catalogItem.service'
import { confirmCatalogImport, previewCatalogImport } from '@/services/master-catalog/catalogImport.service'
import {
  CATALOG_OVERRIDE_REQUEST_CAP,
  confirmCatalogOverrideRequest,
  previewCatalogOverrideRequest,
} from '@/services/master-catalog/catalogOverride.service'
import {
  CATALOG_PUBLICATION_TARGET_CAP,
  isCatalogPublicationIdempotencyKey,
} from '@/services/master-catalog/catalogPublicationPreview.service'
import { catalogPublicationService } from '@/services/master-catalog/catalogPublication.service'
import {
  CATALOG_IVA_HISTORIC_NOTE,
  CATALOG_IVA_NOT_MANAGED_CODE,
  CATALOG_IVA_NOT_MANAGED_MESSAGE,
  isCatalogIvaField,
} from '@/services/master-catalog/catalogManagedMask.service'
import { resolveCatalogVenueContext } from '@/services/master-catalog/masterCatalogRead.service'
import { ScopeError, requireCatalogWriteScope } from '../guard'
import { loQueImporta, loQueImporto, loQuePublica, loQuePublico, otrosQueImporta } from '../loQueCambiaEnElCatalogo'
import { text } from '../respond'
import type { McpScope } from '../scope'

function authContext(scope: McpScope) {
  return {
    userId: scope.staffId,
    orgId: scope.activeOrg,
    venueId: '',
    role: StaffRole.VIEWER,
    realUserId: scope.staffId,
    realRole: StaffRole.VIEWER,
    isImpersonating: false,
    impersonation: null,
  }
}

function organizationId(scope: McpScope): string {
  if (!scope.organizationId || !scope.orgRole || scope.isSuperAdmin) throw new ScopeError('Active organization membership required')
  return scope.organizationId
}

function readContext(scope: McpScope) {
  return authorizeCatalogRequest({
    authContext: authContext(scope),
    routeOrganizationId: organizationId(scope),
    capability: 'READ',
    requiredGate: 'CORE',
  })
}

function commandContext(scope: McpScope) {
  requireCatalogWriteScope(scope)
  return authorizeCatalogRequest({
    authContext: authContext(scope),
    routeOrganizationId: organizationId(scope),
    capability: 'COMMAND',
    commandCapability: 'MUTATE_CONTENT',
    requiredGate: 'CORE',
  })
}

// D15: el IVA se configura en cada negocio. El catálogo lo dice con su motivo antes de tocar ningún servicio.
const IVA_NOT_MANAGED = { ok: false, code: CATALOG_IVA_NOT_MANAGED_CODE, error: CATALOG_IVA_NOT_MANAGED_MESSAGE } as const

/** Ya se guardó: que falle la lectura para contarlo no es que no se haya hecho (Codex dinero r2 N3). */
function sinPoderLeerlo(err: unknown): string {
  logger.warn('[MCP] catálogo maestro: quedó guardado y no se pudo leer cómo quedó', { error: (err as Error).message })
  return 'Quedó guardado, pero no pude leer cómo quedó. No lo repitas: revísalo en el catálogo.'
}

function decidesCatalogIva(targets: ReadonlyArray<Record<string, unknown>>): boolean {
  return targets.some(
    target =>
      Array.isArray(target.decisions) &&
      target.decisions.some(
        decision => typeof decision === 'object' && decision !== null && isCatalogIvaField((decision as { field?: unknown }).field),
      ),
  )
}

export function registerMasterCatalogTools(server: McpServer, scope: McpScope) {
  server.tool(
    'list_catalog_items',
    'List corporate catalog items in the active organization.',
    {
      cursor: z.string().max(512).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
      status: z.enum(['ACTIVE', 'RETIRED']).optional(),
    },
    async input => text(await listCatalogItems(await readContext(scope), input as never)),
  )

  server.tool(
    'get_catalog_item',
    'Get one corporate catalog item by id.',
    { catalogItemId: z.string().min(1).max(256) },
    async ({ catalogItemId }) => text(await getCatalogItem(await readContext(scope), catalogItemId)),
  )

  server.tool(
    'preview_catalog_import',
    'Validate a base64 XLSX import and create a confirmation preview. The VAT columns (iva_rate, objeto_imp) are historical: they may be blank and never configure VAT on venue products.',
    {
      fileBase64: z
        .string()
        .min(1)
        .max(14 * 1024 * 1024),
      originalFilename: z.string().min(1).max(255),
    },
    async ({ fileBase64, originalFilename }) => {
      const context = await commandContext(scope)
      const vista = await previewCatalogImport(context, {
        buffer: Buffer.from(fileBase64, 'base64'),
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        originalFilename,
      })
      return text({ ...vista, ...(await loQueImporta(context.organizationId, vista)), ivaNote: CATALOG_IVA_HISTORIC_NOTE })
    },
  )

  server.tool(
    'get_catalog_import_changes',
    'Read another page (50 items) of what a previewed catalog import would change, with today and new values. preview_catalog_import returns page 1 in `changes`; when it also returns `totalPages`, read the remaining pages before asking the user to confirm.',
    { importBatchId: z.string().min(1).max(256), page: z.number().int().min(1).max(1000) },
    async ({ importBatchId, page }) => text(await otrosQueImporta(await readContext(scope), importBatchId, page)),
  )

  server.tool(
    'confirm_catalog_import',
    'Confirm a previously previewed catalog import.',
    {
      importBatchId: z.string().min(1).max(256),
      previewToken: z.string().min(1).max(512),
      idempotencyKey: z.string().min(1).max(200),
      confirm: z.literal(true),
    },
    async input => {
      const context = await commandContext(scope)
      const quedo = await confirmCatalogImport(context, input)
      return text({ ...quedo, message: await loQueImporto(context.organizationId, quedo).catch(sinPoderLeerlo) })
    },
  )

  server.tool(
    'preview_catalog_publication',
    'Preview a catalog publication operation. VAT is not published by the catalog: it is configured in each venue, so decisions on taxRate or objetoImp are rejected.',
    {
      operation: z.enum(['CATALOG_FIELDS_PUBLISH', 'CATALOG_PRODUCT_ACTIVATION', 'CATALOG_FIELDS_REVERSION']),
      idempotencyKey: z.string().refine(isCatalogPublicationIdempotencyKey),
      targets: z.array(z.record(z.string(), z.unknown())).min(1).max(CATALOG_PUBLICATION_TARGET_CAP),
    },
    async input => {
      const context = await commandContext(scope)
      if (input.operation === 'CATALOG_FIELDS_PUBLISH' && decidesCatalogIva(input.targets)) return text(IVA_NOT_MANAGED)
      const vista = await catalogPublicationService.preview(context, input as never)
      return text({ ...vista, ...(await loQuePublica(context.organizationId, vista)) })
    },
  )

  server.tool(
    'confirm_catalog_publication',
    'Confirm a previously previewed catalog publication.',
    {
      publicationBatchId: z.string().min(1).max(256),
      previewToken: z.string().min(1).max(512),
      idempotencyKey: z.string().refine(isCatalogPublicationIdempotencyKey),
      confirm: z.literal(true),
    },
    async input => {
      const context = await commandContext(scope)
      const quedo = await catalogPublicationService.confirm(context, input as never)
      const dicho = await loQuePublico(context.organizationId, quedo).catch(err => ({ message: sinPoderLeerlo(err) }))
      return text({ ...quedo, ...dicho })
    },
  )

  server.tool(
    'request_catalog_override',
    'Request a local managed-field override for a catalog-bound venue product. VAT (taxRate, objetoImp) is not managed by the catalog: it is configured in each venue, and those fields are rejected.',
    {
      phase: z.enum(['PREVIEW', 'CONFIRM']),
      venueId: z.string().min(1).max(256),
      bindingId: z.string().min(1).max(256).optional(),
      idempotencyKey: z.string().min(1).max(200),
      requests: z
        .array(
          z.object({
            field: z.enum([
              'cost',
              'description',
              'imageUrl',
              'name',
              'objetoImp',
              'satProductKey',
              'satUnitKey',
              'taxRate',
              'type',
              'unit',
            ]),
            reason: z.string().min(1).max(1000),
          }),
        )
        .min(1)
        .max(CATALOG_OVERRIDE_REQUEST_CAP)
        .optional(),
      requestBatchId: z.string().min(1).max(256).optional(),
      previewToken: z.string().min(1).max(512).optional(),
      confirm: z.literal(true).optional(),
    },
    async input => {
      const previewSchema = z
        .object({
          phase: z.literal('PREVIEW'),
          venueId: z.string().min(1).max(256),
          bindingId: z.string().min(1).max(256),
          idempotencyKey: z.string().min(1).max(200),
          requests: z
            .array(
              z.object({
                field: z.enum([
                  'cost',
                  'description',
                  'imageUrl',
                  'name',
                  'objetoImp',
                  'satProductKey',
                  'satUnitKey',
                  'taxRate',
                  'type',
                  'unit',
                ]),
                reason: z.string().min(1).max(1000),
              }),
            )
            .min(1)
            .max(CATALOG_OVERRIDE_REQUEST_CAP),
        })
        .strict()
      const confirmSchema = z
        .object({
          phase: z.literal('CONFIRM'),
          venueId: z.string().min(1).max(256),
          requestBatchId: z.string().min(1).max(256),
          previewToken: z.string().min(1).max(512),
          idempotencyKey: z.string().min(1).max(200),
          confirm: z.literal(true),
        })
        .strict()
      const parsed = input.phase === 'PREVIEW' ? previewSchema.parse(input) : confirmSchema.parse(input)
      // Local override authority is the live Task 8 StaffVenue/custom-permission
      // check. Recheck active organization/gate with READ, not corporate mutate,
      // so an org VIEWER who is a venue MANAGER keeps the same HTTP permission.
      requireCatalogWriteScope(scope)
      if (parsed.phase === 'PREVIEW' && parsed.requests.some(request => isCatalogIvaField(request.field))) return text(IVA_NOT_MANAGED)
      const context = await readContext(scope)
      const venueContext = await resolveCatalogVenueContext(parsed.venueId, context.actor, context.organizationId)
      if (parsed.phase === 'PREVIEW') {
        const { bindingId, idempotencyKey, requests } = parsed
        return text(await previewCatalogOverrideRequest(venueContext, { bindingId, idempotencyKey, requests }))
      }
      const { requestBatchId, previewToken, idempotencyKey, confirm } = parsed
      return text(await confirmCatalogOverrideRequest(venueContext, { requestBatchId, previewToken, idempotencyKey, confirm }))
    },
  )
}
