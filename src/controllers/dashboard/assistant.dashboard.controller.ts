import { NextFunction, Request, Response } from 'express'
import assistantService from '../../services/dashboard/assistant.dashboard.service'
import { AILearningService } from '../../services/dashboard/ai-learning.service'
import {
  AssistantConversationListDto,
  AssistantConversationParamsDto,
  AssistantCreateConversationDto,
  AssistantQueryDto,
  FeedbackSubmissionDto,
} from '../../schemas/dashboard/assistant.schema'
import chatConversationService from '../../services/dashboard/chat-conversation.service'
import { UnauthorizedError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { SqlValidationService } from '../../services/dashboard/sql-validation.service'
import { rolVigente } from '../../services/access/rolVigente'

const aiLearningService = new AILearningService()

/**
 * Interface para el usuario autenticado en la request
 */
interface AuthenticatedRequest extends Request {
  user?: {
    id: string
    venueId: string
    role: string
  }
}

/**
 * Procesa una consulta del asistente de IA
 *
 * @param {AuthenticatedRequest} req - El objeto de la solicitud de Express con usuario autenticado
 * @param {Response} res - El objeto de la respuesta de Express
 * @param {NextFunction} next - La función next de Express
 */
export const processAssistantQuery = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { message, conversationHistory, venueSlug, userId }: AssistantQueryDto = req.body

    // Verificar que el usuario esté autenticado
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    if (userId && userId !== req.authContext.userId) {
      logger.warn('🚨 userId mismatch detected in assistant query', {
        expectedUserId: req.authContext.userId,
        receivedUserId: userId,
      })
      throw new ForbiddenError('Los identificadores enviados no coinciden con tu sesión activa.')
    }

    if (venueSlug) {
      const venueRecord = await prisma.venue.findUnique({
        where: { id: req.authContext.venueId },
        select: { slug: true },
      })

      if (!venueRecord || venueRecord.slug !== venueSlug) {
        logger.warn('🚨 venueSlug mismatch detected in assistant query', {
          expectedVenueId: req.authContext.venueId,
          expectedSlug: venueRecord?.slug,
          receivedSlug: venueSlug,
        })
        throw new ForbiddenError('La sucursal seleccionada no coincide con tu sesión activa.')
      }
    }

    // Procesar la consulta del asistente (el schema ya convierte los timestamps)
    const response = await assistantService.processQuery({
      message,
      conversationHistory,
      venueId: req.authContext.venueId,
      userId: req.authContext.userId,
    })

    logger.info('Assistant query processed successfully', {
      userId: req.authContext.userId,
      venueId: req.authContext.venueId,
      messageLength: message.length,
    })

    res.status(200).json({
      success: true,
      data: response,
    })
  } catch (error) {
    logger.error('Error in processAssistantQuery controller', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })

    next(error)
  }
}

/**
 * Obtiene sugerencias predefinidas para el asistente
 *
 * @param {AuthenticatedRequest} req - El objeto de la solicitud de Express con usuario autenticado
 * @param {Response} res - El objeto de la respuesta de Express
 * @param {NextFunction} next - La función next de Express
 */
export const getAssistantSuggestions = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    // Verificar que el usuario esté autenticado
    if (!req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    // Sugerencias predefinidas basadas en las funcionalidades de Avoqado
    const suggestions = [
      '¿Cuáles fueron las ventas de hoy?',
      '¿Qué mesero generó más propinas esta semana?',
      '¿Cuáles son los productos más vendidos del mes?',
      '¿Hay alguna alerta que deba revisar?',
      '¿Cómo van las calificaciones de clientes?',
      'Muéstrame el resumen del día de ayer',
      '¿Qué productos tienen stock bajo?',
      '¿Cómo puedo mejorar las ventas de productos lentos?',
    ]

    logger.info('Assistant suggestions retrieved', {
      userId: req.authContext.userId,
      venueId: req.authContext.venueId,
    })

    res.status(200).json({
      success: true,
      data: {
        suggestions,
      },
    })
  } catch (error) {
    logger.error('Error in getAssistantSuggestions controller', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })

    next(error)
  }
}

export const listConversations = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    const { limit, cursor } = req.query as unknown as AssistantConversationListDto
    const result = await chatConversationService.listConversations(req.authContext.venueId, req.authContext.userId, limit, cursor)

    res.status(200).json({
      success: true,
      data: result,
    })
  } catch (error) {
    logger.error('Error listing assistant conversations', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })
    next(error)
  }
}

export const createConversation = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    const { title } = req.body as AssistantCreateConversationDto
    const conversation = await chatConversationService.createConversation(req.authContext.venueId, req.authContext.userId, title)

    res.status(201).json({
      success: true,
      data: {
        id: conversation.id,
        title: conversation.title,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
      },
    })
  } catch (error) {
    logger.error('Error creating assistant conversation', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })
    next(error)
  }
}

export const getConversation = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    const { conversationId } = req.params as AssistantConversationParamsDto
    const conversation = await chatConversationService.getConversation(conversationId, req.authContext.venueId, req.authContext.userId)

    res.status(200).json({
      success: true,
      data: conversation,
    })
  } catch (error) {
    logger.error('Error getting assistant conversation', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })
    next(error)
  }
}

export const deleteConversation = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    const { conversationId } = req.params as AssistantConversationParamsDto
    await chatConversationService.deleteConversation(conversationId, req.authContext.venueId, req.authContext.userId)

    res.status(200).json({
      success: true,
      message: 'Conversación eliminada correctamente',
    })
  } catch (error) {
    logger.error('Error deleting assistant conversation', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })
    next(error)
  }
}

/**
 * Procesa feedback del usuario sobre una respuesta del asistente
 *
 * @param {AuthenticatedRequest} req - El objeto de la solicitud de Express con usuario autenticado
 * @param {Response} res - El objeto de la respuesta de Express
 * @param {NextFunction} next - La función next de Express
 */
export const submitFeedback = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { trainingDataId, feedbackType, correctedResponse, correctedSql, userNotes }: FeedbackSubmissionDto = req.body

    // Verificar que el usuario esté autenticado
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    const trainingData = await prisma.chatTrainingData.findUnique({
      where: { id: trainingDataId },
      select: {
        id: true,
        venueId: true,
      },
    })

    if (!trainingData) {
      throw new NotFoundError('No se encontró el registro de entrenamiento para este feedback.')
    }

    if (trainingData.venueId !== req.authContext.venueId) {
      logger.warn('🚨 Cross-venue feedback attempt blocked', {
        trainingDataId,
        requestedVenueId: req.authContext.venueId,
        ownerVenueId: trainingData.venueId,
        userId: req.authContext.userId,
      })
      throw new ForbiddenError('No tienes permisos para enviar feedback sobre conversaciones de otra sucursal.')
    }

    // hz:0817eb11:D6: ADMIN y GERENTE siguen decidiendo por el token, como antes. Sólo el SUPERADMIN del token (que dura 24 h) se
    // confirma en la base: si ya no lo es, cuenta su puesto de hoy (quien pasó a ADMIN o GERENTE conserva el permiso).
    let isPrivilegedForSqlCorrection = ['ADMIN', 'MANAGER'].includes(req.authContext.role)
    if (!isPrivilegedForSqlCorrection && req.authContext.role === 'SUPERADMIN') {
      const puestoVigente = await rolVigente(req.authContext)
      isPrivilegedForSqlCorrection = !!puestoVigente && ['SUPERADMIN', 'ADMIN', 'MANAGER'].includes(puestoVigente)
    }
    const safeCorrectedSql = isPrivilegedForSqlCorrection ? correctedSql : undefined

    if (correctedSql && !isPrivilegedForSqlCorrection) {
      logger.warn('🚫 correctedSql stripped from non-privileged feedback submission', {
        userId: req.authContext.userId,
        venueId: req.authContext.venueId,
        role: req.authContext.role,
        trainingDataId,
      })
    }

    if (safeCorrectedSql) {
      const sqlValidation = SqlValidationService.validateSchema(safeCorrectedSql)
      if (!sqlValidation.isValid) {
        throw new ForbiddenError('El SQL corregido no cumple con las reglas de seguridad del asistente.')
      }
    }

    // Procesar el feedback usando el servicio de aprendizaje
    await aiLearningService.processFeedback({
      trainingDataId,
      feedbackType: feedbackType as any, // El enum ya está validado por Zod
      correctedResponse,
      correctedSql: safeCorrectedSql,
      adminNotes: userNotes,
    })

    logger.info('User feedback processed successfully', {
      userId: req.authContext.userId,
      venueId: req.authContext.venueId,
      trainingDataId,
      feedbackType,
    })

    res.status(200).json({
      success: true,
      message: 'Feedback procesado correctamente',
    })
  } catch (error) {
    logger.error('Error in submitFeedback controller', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })

    next(error)
  }
}

/**
 * Genera un título para una conversación basado en su contenido usando LLM
 *
 * @param {AuthenticatedRequest} req - El objeto de la solicitud de Express con usuario autenticado
 * @param {Response} res - El objeto de la respuesta de Express
 * @param {NextFunction} next - La función next de Express
 */
export const generateConversationTitle = async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { conversationSummary } = req.body

    // Verificar que el usuario esté autenticado
    if (!req.authContext?.userId || !req.authContext?.venueId) {
      throw new UnauthorizedError('Usuario no autenticado')
    }

    if (!conversationSummary) {
      res.status(400).json({
        success: false,
        error: 'conversationSummary is required',
      })
      return
    }

    // Generar título usando el servicio de asistente
    const title = await assistantService.generateConversationTitle(conversationSummary)

    logger.info('Conversation title generated successfully', {
      userId: req.authContext.userId,
      venueId: req.authContext.venueId,
      titleLength: title.length,
    })

    res.status(200).json({
      success: true,
      data: {
        title,
      },
    })
  } catch (error) {
    logger.error('Error in generateConversationTitle controller', {
      error,
      userId: req.authContext?.userId,
      venueId: req.authContext?.venueId,
    })
    next(error)
  }
}
