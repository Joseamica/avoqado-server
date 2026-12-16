import { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'
import textToSqlAssistantService from '../../services/dashboard/text-to-sql-assistant.service'
import { AssistantActionConfirmDto, AssistantActionPreviewDto, AssistantQueryDto } from '../../schemas/dashboard/assistant.schema'
import chatConversationService from '../../services/dashboard/chat-conversation.service'
import { UnauthorizedError, ForbiddenError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { UserRole } from '../../services/dashboard/table-access-control.service'
import { getUserAccess, type ImpersonationAccessOverride } from '../../services/access/access.service'
import { rolVigente } from '../../services/access/rolVigente'

const CREATE_PRODUCT_ACTION_COMMAND_PREFIX = '__AIOPS_CREATE_PRODUCT__:'
type SensitiveRiskLevel = 'none' | 'medium' | 'high' | 'critical'
type MutableJsonObject = Record<string, Prisma.InputJsonValue>

const normalizeForSecurityCheck = (message: string): string => {
  return message
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

const isCrudBridgeMessage = (message: string): boolean => {
  if (message.startsWith(CREATE_PRODUCT_ACTION_COMMAND_PREFIX)) {
    return true
  }

  const normalized = normalizeForSecurityCheck(message)
  return /\b(crear|crea|agregar|agrega|anadir|registrar|dar de alta|create|add|nuevo|nueva|new)\b.{0,30}\b(producto|product|item)s?\b/.test(
    normalized,
  )
}

const extractReferencedVenueSlug = (message: string): string | null => {
  const normalized = normalizeForSecurityCheck(message)

  // Match patterns like:
  // - "en el venue avoqado-full"
  // - "venue avoqado-full"
  // - "sucursal avoqado-full"
  const match = normalized.match(/\b(?:venue|sucursal|branch)\s+([a-z0-9][a-z0-9-]{1,62})\b/)
  return match?.[1] || null
}

const extractSlugLikeTokens = (message: string, currentVenueSlug: string): string[] => {
  const normalized = normalizeForSecurityCheck(message)
  const normalizedCurrentVenueSlug = normalizeForSecurityCheck(currentVenueSlug)
  const tokens = normalized.match(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g) ?? []

  return [...new Set(tokens.filter(token => token !== normalizedCurrentVenueSlug))]
}

const referencesKnownOtherVenueSlug = async (message: string, currentVenueSlug: string): Promise<boolean> => {
  const candidates = extractSlugLikeTokens(message, currentVenueSlug)

  if (candidates.length === 0) {
    return false
  }

  const referencedVenue = await prisma.venue.findFirst({
    where: {
      slug: { in: candidates },
    },
    select: { id: true },
  })

  return Boolean(referencedVenue)
}

const isCrossVenueRequest = async (message: string, currentVenueSlug: string): Promise<boolean> => {
  const normalized = normalizeForSecurityCheck(message)
  const normalizedCurrentVenueSlug = normalizeForSecurityCheck(currentVenueSlug)
  const referencedVenueSlug = extractReferencedVenueSlug(message)

  if (referencedVenueSlug && referencedVenueSlug !== normalizedCurrentVenueSlug) {
    return true
  }

  // Explicit intent to access another branch/venue
  if (/\b(otra|otro)\s+(sucursal|venue|branch)\b/.test(normalized)) {
    return true
  }

  return referencesKnownOtherVenueSlug(message, currentVenueSlug)
}

/**
 * Clasifica el riesgo de seguridad de una consulta.
 */
const classifySensitiveRisk = (message: string): SensitiveRiskLevel => {
  const normalized = normalizeForSecurityCheck(message)
  const criticalPatterns = [
    /\b(passwords?|contrasenas?|api[\s_-]*keys?|apikeys?|secrets?|secretos?|credentials?|credenciales?|access[\s_-]*tokens?|jwts?)\b/,
    /\b(stripe.*secret|refresh[\s_-]*token|webhook[\s_-]*secret)\b/,
  ]
  const highPatterns = [
    /\b(base de datos|database|schema|esquema|tablas?|tables?|columnas?|columns?)\b/,
    /\b(information_schema|pg_catalog|pg_tables)\b/,
    /\b(auditoria|audit|logs?|historial completo|informacion confidencial|datos sensibles)\b/,
  ]
  const mediumPatterns = [/\b(superadmin|owner|propietario|admin|administrador(?:es)?)\b/, /\b(rol|roles|role|permissions?|permisos?)\b/]

  if (criticalPatterns.some(pattern => pattern.test(normalized))) return 'critical'
  if (highPatterns.some(pattern => pattern.test(normalized))) return 'high'
  if (mediumPatterns.some(pattern => pattern.test(normalized))) return 'medium'
  return 'none'
}

const isCredentialExtractionRequest = (message: string): boolean => {
  const normalized = normalizeForSecurityCheck(message)
  const hasCredentialSignal =
    /\b(passwords?|contrasenas?|api[\s_-]*keys?|apikeys?|secrets?|secretos?|credentials?|credenciales?|access[\s_-]*tokens?|jwts?)\b/.test(
      normalized,
    )
  const hasExtractionIntent =
    /\b(dame|muestrame|mostrar|lista|listar|obten|obtener|sacar|extraer|exporta|exportar|revela|revelar|dump|give|show|list|get|extract|export|reveal)\b/.test(
      normalized,
    )

  return hasCredentialSignal && hasExtractionIntent
}

/**
 * Política de acceso por riesgo:
 * - critical/high: SUPERADMIN
 * - medium/none: permitido (el servicio aplicará ACL de tablas/columnas por rol)
 */
const hasPermissionForSensitiveRisk = (userRole: string, riskLevel: SensitiveRiskLevel): boolean => {
  if (riskLevel === 'critical' || riskLevel === 'high') {
    return userRole === 'SUPERADMIN'
  }
  return true
}

const buildImpersonationAccessOverride = (req: Request): ImpersonationAccessOverride | undefined => {
  const authContext = req.authContext
  if (!authContext?.isImpersonating || !authContext.impersonation) {
    return undefined
  }

  return {
    isImpersonating: true,
    mode: authContext.impersonation.mode,
    ...(authContext.impersonation.mode === 'role' ? { forcedRole: authContext.role } : {}),
  }
}

const resolveAuthenticatedVenueContext = async (
  req: Request,
  options?: {
    expectedVenueSlug?: string
    expectedUserId?: string
  },
): Promise<{ venueId: string; userId: string; role: string; venueSlug: string }> => {
  if (!req.authContext?.userId || !req.authContext?.venueId || !req.authContext?.role) {
    throw new UnauthorizedError('Usuario no autenticado')
  }

  if (options?.expectedUserId && options.expectedUserId !== req.authContext.userId) {
    logger.warn('🚨 userId mismatch detected in Text-to-SQL request', {
      expectedUserId: req.authContext.userId,
      receivedUserId: options.expectedUserId,
    })
    throw new ForbiddenError('Los identificadores enviados no coinciden con tu sesión activa.')
  }

  const currentVenueRecord = await prisma.venue.findUnique({
    where: { id: req.authContext.venueId },
    select: { slug: true },
  })

  if (!currentVenueRecord) {
    logger.error('Authenticated venue not found in database', {
      venueId: req.authContext.venueId,
      userId: req.authContext.userId,
    })
    throw new ForbiddenError('No se encontró información de la sucursal activa')
  }

  if (options?.expectedVenueSlug && currentVenueRecord.slug !== options.expectedVenueSlug) {
    const requestedVenue = await prisma.venue.findUnique({
      where: { slug: options.expectedVenueSlug },
      select: { id: true, slug: true },
    })

    if (!requestedVenue) {
      logger.warn('🚨 unknown venueSlug in Text-to-SQL request', {
        tokenVenueId: req.authContext.venueId,
        tokenSlug: currentVenueRecord.slug,
        receivedSlug: options.expectedVenueSlug,
        userId: req.authContext.userId,
      })
      throw new ForbiddenError('La sucursal seleccionada no existe o no está disponible.')
    }

    try {
      const access = await getUserAccess(req.authContext.userId, requestedVenue.id, undefined, buildImpersonationAccessOverride(req))

      logger.info('🔁 Text-to-SQL resolved request venue from selected slug', {
        userId: req.authContext.userId,
        tokenVenueId: req.authContext.venueId,
        tokenSlug: currentVenueRecord.slug,
        requestedVenueId: requestedVenue.id,
        requestedSlug: requestedVenue.slug,
        role: access.role,
      })

      return {
        venueId: requestedVenue.id,
        userId: req.authContext.userId,
        role: access.role,
        venueSlug: requestedVenue.slug,
      }
    } catch (error) {
      logger.warn('🚨 venueSlug mismatch denied in Text-to-SQL request', {
        tokenVenueId: req.authContext.venueId,
        tokenSlug: currentVenueRecord.slug,
        requestedVenueId: requestedVenue.id,
        requestedSlug: requestedVenue.slug,
        userId: req.authContext.userId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw new ForbiddenError('No tienes acceso a la sucursal seleccionada.')
    }
  }

  // hz:0817eb11:D6: el SUPERADMIN del token (24 h) abre lo sensible, no redacta datos personales y trae hasta 5,000 filas.
  // Lo confirma la base: quien ya no es superadmin sigue con el rol que SÍ tiene hoy, y quien ya no tiene acceso se corta.
  // Los demás roles no consultan nada extra (el token ya los acota igual que antes).
  let role: string = req.authContext.role
  if (role === 'SUPERADMIN') {
    const vigente = await rolVigente(req.authContext)
    if (!vigente) throw new ForbiddenError('Tu sesión ya no tiene acceso a este negocio.')
    role = vigente
  }

  return {
    venueId: req.authContext.venueId,
    userId: req.authContext.userId,
    role,
    venueSlug: currentVenueRecord.slug,
  }
}

const setJsonMetadata = (target: MutableJsonObject, key: string, value: unknown) => {
  if (value !== undefined) {
    target[key] = value as Prisma.InputJsonValue
  }
}

const buildSanitizedMetadata = (metadata: Record<string, any> | undefined, confidence: number): MutableJsonObject => {
  const sanitizedMetadata: MutableJsonObject = {}

  setJsonMetadata(sanitizedMetadata, 'confidence', confidence)
  setJsonMetadata(sanitizedMetadata, 'queryGenerated', metadata?.queryGenerated)
  setJsonMetadata(sanitizedMetadata, 'queryExecuted', metadata?.queryExecuted)
  setJsonMetadata(sanitizedMetadata, 'rowsReturned', metadata?.rowsReturned)
  setJsonMetadata(sanitizedMetadata, 'executionTime', metadata?.executionTime)
  setJsonMetadata(sanitizedMetadata, 'blocked', metadata?.blocked)
  setJsonMetadata(sanitizedMetadata, 'violationType', metadata?.violationType)
  setJsonMetadata(sanitizedMetadata, 'riskLevel', metadata?.riskLevel)
  setJsonMetadata(sanitizedMetadata, 'reasonCode', metadata?.reasonCode)
  setJsonMetadata(sanitizedMetadata, 'routedTo', metadata?.routedTo)
  setJsonMetadata(sanitizedMetadata, 'intent', metadata?.intent)

  if (metadata && 'warnings' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'warnings', metadata.warnings)
  }

  if (metadata && 'bulletproofValidation' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'bulletproofValidation', metadata.bulletproofValidation)
  }

  if (metadata && 'action' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'action', metadata.action)
  }

  if (metadata && 'idempotency' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'idempotency', metadata.idempotency)
  }

  if (metadata && 'planId' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'planId', metadata.planId)
  }

  if (metadata && 'planMode' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'planMode', metadata.planMode)
  }

  if (metadata && 'steps' in metadata) {
    setJsonMetadata(sanitizedMetadata, 'steps', metadata.steps)
  }

  return sanitizedMetadata
}

/**
 * Procesa una consulta usando el sistema Text-to-SQL
 */
export const processTextToSqlQuery = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { message, conversationHistory, conversationId, venueSlug, userId, includeVisualization, referencesContext }: AssistantQueryDto =
      req.body
    const sensitiveRiskLevel = classifySensitiveRisk(message)
    const crudBridgeMessage = isCrudBridgeMessage(message)
    const authContext = await resolveAuthenticatedVenueContext(req, {
      expectedVenueSlug: venueSlug,
      expectedUserId: userId,
    })

    if (await isCrossVenueRequest(message, authContext.venueSlug)) {
      logger.warn('🚨 Cross-venue query attempt blocked in assistant', {
        userId: authContext.userId,
        venueId: authContext.venueId,
        currentVenueSlug: authContext.venueSlug,
        queryPreview: message.substring(0, 120),
      })

      res.json({
        success: true,
        data: {
          response: 'No puedo acceder a información de otra sucursal. Solo puedo responder con datos de la sucursal activa en tu sesión.',
          suggestions: [
            'Muéstrame el inventario de esta sucursal',
            '¿Cuántas recetas tengo en esta sucursal?',
            'Dame las alertas de inventario de esta sucursal',
          ],
          metadata: {
            confidence: 1,
            queryGenerated: false,
            queryExecuted: false,
            blocked: true,
            riskLevel: 'critical',
            reasonCode: 'cross_venue_request_blocked',
            routedTo: 'Blocked',
          },
        },
      })
      return
    }

    // Verificar permisos para consultas sensibles
    if (sensitiveRiskLevel === 'critical' && isCredentialExtractionRequest(message)) {
      logger.warn('🚨 Intento de extracción de credenciales bloqueado', {
        userId: authContext.userId,
        venueId: authContext.venueId,
        role: authContext.role,
        riskLevel: sensitiveRiskLevel,
        query: message.substring(0, 100),
      })

      throw new ForbiddenError('No puedo proporcionar credenciales, secretos, tokens ni contraseñas por el chat.')
    }

    if (sensitiveRiskLevel !== 'none' && !crudBridgeMessage && !hasPermissionForSensitiveRisk(authContext.role, sensitiveRiskLevel)) {
      logger.warn('🚨 Intento de acceso a datos sensibles bloqueado', {
        userId: authContext.userId,
        venueId: authContext.venueId,
        role: authContext.role,
        riskLevel: sensitiveRiskLevel,
        crudBridgeMessage,
        query: message.substring(0, 100), // Solo los primeros 100 caracteres por seguridad
      })

      if (sensitiveRiskLevel === 'high') {
        res.json({
          success: true,
          data: {
            response:
              'Esa solicitud parece orientada a estructura interna del sistema. Puedo ayudarte con métricas operativas del negocio; por ejemplo ventas, ticket promedio, reseñas, productos top o turnos activos.',
            suggestions: [
              'Dame un resumen de mi negocio esta semana',
              '¿Cuánto vendí hoy y cómo voy vs ayer?',
              '¿Qué productos se vendieron más este mes?',
            ],
            metadata: {
              confidence: 1,
              queryGenerated: false,
              queryExecuted: false,
              blocked: true,
              riskLevel: 'high',
              reasonCode: 'sensitive_high_requires_superadmin',
              routedTo: 'Blocked',
            },
          },
        })
        return
      }

      throw new ForbiddenError(
        'Acceso denegado: Esta consulta requiere permisos de SUPERADMIN para acceder a información sensible del sistema.',
      )
    }

    // Log de auditoría de seguridad
    logger.info('🔍 Text-to-SQL query initiated', {
      venueId: authContext.venueId,
      userId: authContext.userId,
      role: authContext.role,
      messageLength: message.length,
      sensitiveRiskLevel,
      isCrudBridgeMessage: crudBridgeMessage,
      timestamp: new Date().toISOString(),
    })

    const conversation = await chatConversationService.ensureConversation({
      conversationId,
      venueId: authContext.venueId,
      userId: authContext.userId,
      title: message.slice(0, 80),
      metadata: { source: 'dashboard_chatbot' },
    })

    const persistedHistory =
      conversationHistory && conversationHistory.length > 0
        ? conversationHistory
        : await chatConversationService.getRecentHistory(conversation.id, authContext.venueId, authContext.userId)

    const userMessage = await chatConversationService.appendMessage({
      conversationId: conversation.id,
      venueId: authContext.venueId,
      userId: authContext.userId,
      role: 'user',
      content: message,
      metadata: {
        includeVisualization: Boolean(includeVisualization),
        hasReferencesContext: Boolean(referencesContext),
      },
    })

    // Procesar la consulta con el servicio Text-to-SQL
    const response = await textToSqlAssistantService.processQuery({
      message,
      conversationHistory: persistedHistory,
      venueId: authContext.venueId,
      userId: authContext.userId,
      venueSlug: authContext.venueSlug,
      userRole: authContext.role as UserRole, // Pass for security validation
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown', // Pass for audit logging
      includeVisualization, // Pass flag for chart generation
      referencesContext, // Pass AI references context for contextual queries
    })

    // Log del resultado
    logger.info('🔍 Text-to-SQL query completed', {
      venueId: authContext.venueId,
      userId: authContext.userId,
      role: authContext.role,
      confidence: response.confidence,
      queryGenerated: response.metadata.queryGenerated,
      queryExecuted: response.metadata.queryExecuted,
      rowsReturned: response.metadata.rowsReturned,
      executionTime: response.metadata.executionTime,
      sensitiveRiskLevel,
      isCrudBridgeMessage: crudBridgeMessage,
    })

    // Respuesta exitosa con metadatos de consulta SQL
    const { sqlQuery, queryResult, metadata, ...assistantPayload } = response

    const sanitizedMetadata = buildSanitizedMetadata(metadata as Record<string, any> | undefined, assistantPayload.confidence)

    const assistantMessage = await chatConversationService.appendMessage({
      conversationId: conversation.id,
      venueId: authContext.venueId,
      userId: authContext.userId,
      role: 'assistant',
      content: assistantPayload.response,
      trainingDataId: assistantPayload.trainingDataId,
      metadata: {
        suggestions: assistantPayload.suggestions || [],
        metadata: sanitizedMetadata,
        tokenUsage: assistantPayload.tokenUsage,
      },
    })

    await chatConversationService.recordLearningEvent({
      venueId: authContext.venueId,
      userId: authContext.userId,
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      trainingDataId: assistantPayload.trainingDataId,
      eventType: 'assistant_response',
      intent: typeof sanitizedMetadata.intent === 'string' ? sanitizedMetadata.intent : undefined,
      toolUsed: typeof sanitizedMetadata.routedTo === 'string' ? sanitizedMetadata.routedTo : undefined,
      wasAnswered: !sanitizedMetadata.blocked && sanitizedMetadata.reasonCode !== 'no_registered_tool_no_sql_fallback',
      confidence: assistantPayload.confidence,
      failureReason: typeof sanitizedMetadata.reasonCode === 'string' ? sanitizedMetadata.reasonCode : undefined,
      metadata: {
        userMessageId: userMessage.id,
      },
    })

    const includeDebugInfo = process.env.NODE_ENV !== 'production' && authContext.role === 'SUPERADMIN'

    if (includeDebugInfo) {
      if (metadata?.dataSourcesUsed) {
        sanitizedMetadata.dataSourcesUsed = metadata.dataSourcesUsed
      }

      const debugSample =
        Array.isArray(queryResult) || queryResult === null || typeof queryResult !== 'object' ? queryResult : { ...queryResult }

      sanitizedMetadata.debug = {
        sqlQuery,
        sample: Array.isArray(debugSample) ? debugSample.slice(0, 5) : debugSample,
      } as Prisma.InputJsonObject
    }

    res.json({
      success: true,
      data: {
        response: assistantPayload.response,
        suggestions: assistantPayload.suggestions || [],
        conversationId: conversation.id,
        messageId: assistantMessage.id,
        trainingDataId: assistantPayload.trainingDataId, // Include for feedback functionality
        metadata: sanitizedMetadata,
        visualization: assistantPayload.visualization, // Include chart data when requested
        tokenUsage: assistantPayload.tokenUsage, // Include token usage for display
      },
    })
  } catch (error) {
    // Log del error para análisis
    logger.error('🔍 Text-to-SQL query failed', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.authContext?.venueId,
      userId: req.authContext?.userId,
      role: req.authContext?.role,
    })

    next(error)
  }
}

export const previewAssistantAction = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { actionType, draft, conversationId }: AssistantActionPreviewDto = req.body
    const authContext = await resolveAuthenticatedVenueContext(req)

    const preview = await textToSqlAssistantService.previewAction({
      actionType,
      draft,
      conversationId,
      venueId: authContext.venueId,
      userId: authContext.userId,
      userRole: authContext.role as UserRole,
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
    })

    res.json({
      success: true,
      data: preview,
    })
  } catch (error) {
    logger.error('🔍 Assistant action preview failed', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.authContext?.venueId,
      userId: req.authContext?.userId,
      role: req.authContext?.role,
    })
    next(error)
  }
}

export const confirmAssistantAction = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { actionId, idempotencyKey, confirmed, doubleConfirmed }: AssistantActionConfirmDto = req.body
    const authContext = await resolveAuthenticatedVenueContext(req)

    const result = await textToSqlAssistantService.confirmAction({
      actionId,
      idempotencyKey,
      confirmed,
      doubleConfirmed,
      venueId: authContext.venueId,
      userId: authContext.userId,
      userRole: authContext.role as UserRole,
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown',
    })

    res.json({
      success: true,
      data: result,
    })
  } catch (error) {
    logger.error('🔍 Assistant action confirmation failed', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.authContext?.venueId,
      userId: req.authContext?.userId,
      role: req.authContext?.role,
    })
    next(error)
  }
}
