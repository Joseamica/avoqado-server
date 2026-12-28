import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'
import { UpdateVenueSettingsSchema } from '@/schemas/dashboard/venueSettings.schema'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'
import prisma from '@/utils/prismaClient'
import { mcpProvenance } from '../audit'
import { createGuard } from '../guard'
import { requireWriteScopeAlways } from '../requireWriteScopeAlways'
import { text } from '../respond'
import type { McpScope } from '../scope'

/** Las mismas reglas del panel: tope de las preguntas y sólo ligas de Google. */
const cambiosSchema = UpdateVenueSettingsSchema.shape.body.pick({
  reviewQuestion: true,
  reviewExtraQuestions: true,
  googleReviewLink: true,
})

/** Las preguntas del dueño y la liga de Google de «Reseñas» del panel. Sólo modo libre. */
export function registerReviewSettingsTools(server: McpServer, scope: McpScope): void {
  const guard = createGuard(scope)
  const actual = async (venueId: string) => {
    const s = await prisma.venueSettings.findUnique({
      where: { venueId },
      select: { reviewQuestion: true, reviewExtraQuestions: true, googleReviewLink: true },
    })
    return {
      reviewQuestion: s?.reviewQuestion ?? null,
      reviewExtraQuestions: s?.reviewExtraQuestions ?? [],
      googleReviewLink: s?.googleReviewLink ?? null,
    }
  }

  const paraMostrar = (s: Awaited<ReturnType<typeof actual>>) => ({
    question: s.reviewQuestion,
    extraQuestions: s.reviewExtraQuestions,
    googleReviewLink: s.googleReviewLink,
  })

  server.tool(
    'configure_reviews',
    'Consulta o cambia lo que se le pregunta al cliente cuando ya pagó: la pregunta principal del negocio (hasta 60 caracteres; sale en la segunda pantalla de la caja y en el ticket digital, no en la terminal), hasta 2 preguntas más que salen debajo, en la misma pantalla y con sus propias estrellas, y su liga de Google, a donde el ticket manda a quien califica con 5 estrellas la principal. Más preguntas llenan la pantalla y menos clientes terminan: sugiere sólo las que el negocio vaya a usar. Todo depende del plan del negocio; quitarlo se puede siempre. Sin question, extraQuestions ni googleReviewLink, sólo consulta. Texto vacío quita el valor: sin pregunta propia sale la de fábrica y sin liga no se manda a Google. Requiere permiso para editar la sucursal y, para cambiar, conexión con escritura. Primero muestra actual → nuevo; sólo tras confirmación expresa del operador repite confirmationArguments con confirm:true y el confirmationToken firmado.',
    {
      venueId: z
        .string({ required_error: 'Indica la sucursal', invalid_type_error: 'La sucursal debe ser texto' })
        .min(1, 'Indica la sucursal')
        .describe('Identificador de una sucursal a la que tienes acceso'),
      question: z
        .string({ invalid_type_error: 'La pregunta debe ser texto' })
        .optional()
        .describe('La pregunta del negocio; vacía la quita'),
      extraQuestions: z
        .array(z.string({ invalid_type_error: 'Cada pregunta debe ser texto' }), {
          invalid_type_error: 'Las otras preguntas deben ser una lista',
        })
        .optional()
        .describe('Las otras preguntas, hasta 2 de 60 caracteres; reemplazan a las guardadas y la lista vacía las quita'),
      googleReviewLink: z
        .string({ invalid_type_error: 'La liga debe ser texto' })
        .optional()
        .describe('Liga para escribir una reseña en Google, o el Place ID; vacía la quita'),
      confirm: z.boolean({ invalid_type_error: 'La confirmación debe ser true o false' }).optional(),
    },
    async ({ venueId, question, extraQuestions, googleReviewLink, confirm }) => {
      guard.venueFilter(venueId)
      guard.requirePermission('venues:update', venueId)
      const antes = await actual(venueId)
      if (question === undefined && extraQuestions === undefined && googleReviewLink === undefined) {
        return text({ ok: true, venueId, ...paraMostrar(antes) })
      }
      requireWriteScopeAlways(scope, 'venues:update', 'cambia lo que se le pregunta al cliente')
      const leido = cambiosSchema.safeParse({
        ...(question !== undefined && { reviewQuestion: question }),
        ...(extraQuestions !== undefined && { reviewExtraQuestions: extraQuestions }),
        ...(googleReviewLink !== undefined && { googleReviewLink }),
      })
      if (!leido.success) throw new BadRequestError(leido.error.issues[0].message)
      const nuevo = leido.data
      if (!confirm) {
        return text({
          ok: false,
          requiresConfirmation: true,
          preview: { actual: antes, nuevo },
          message: 'Confirma con el operador antes de guardar.',
        })
      }
      await updateVenueSettings(venueId, nuevo, scope.staffId, await mcpProvenance(scope))
      return text({ ok: true, venueId, ...paraMostrar(await actual(venueId)) })
    },
  )
}
