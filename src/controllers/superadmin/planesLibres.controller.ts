/**
 * Planes libres, B6 (E9): las correcciones a mano del SUPERADMIN sobre los contratos locales, en /api/v1/superadmin/planes-libres.
 * Hereda el token y el rol SUPERADMIN del router padre (`superadmin.routes.ts`).
 *
 * Delgado: `zod` revisa sólo la forma (estricta, en español) y responde 400 `PLANES_LIBRES_INVALIDO` antes de llamar al servicio; las
 * reglas (interruptor, revisión, fechas contra el contrato) son de `cortesia.service.ts` y sus errores pasan tal cual.
 */
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'
import { corregirFin, darCortesia, extenderPrueba } from '@/services/planesLibres/cortesia.service'
import { asyncHandler } from '@/utils/asyncHandler'

const errorMap: z.ZodErrorMap = () => ({ message: 'Falta este dato o no tiene el formato esperado.' })
const NO_ADMITIDO = 'Trae un campo que no se conoce.'
const fecha = z
  .string({ errorMap })
  .datetime({ message: 'La fecha debe venir en formato ISO (por ejemplo 2027-01-04T06:00:00.000Z).' })
  .transform(s => new Date(s))
const id = z.string({ errorMap }).min(1, 'Falta el identificador.')

const cuerpoDeCortesia = z
  .object({ planId: z.string({ errorMap }).min(1, 'Elige un plan.'), hasta: fecha }, { errorMap })
  .strict(NO_ADMITIDO)
const cuerpoDeExtender = z
  .object(
    {
      dias: z
        .number({ errorMap })
        .int('Los días deben ser un número entero.')
        .min(1, 'Extiende al menos un día.')
        .max(365, 'Se extiende a lo más 365 días.'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
const cuerpoDeCorregir = z
  .object(
    {
      hasta: fecha,
      revision: z.number({ errorMap }).int('La revisión debe ser un número entero.').min(0, 'La revisión no puede ser negativa.'),
      motivo: z
        .string({ errorMap })
        .trim()
        .min(3, 'Escribe el motivo (al menos 3 caracteres).')
        .max(300, 'El motivo es de 300 caracteres a lo más.'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    throw new BadRequestError(
      `Revisa lo que mandaste: ${issues.map(i => (i.path ? `${i.path}: ` : '') + i.message).join(' ')}`,
      'PLANES_LIBRES_INVALIDO',
      { issues },
    )
  }
  return result.data
}

/** `POST /venues/:venueId/cortesia` — una CORTESIA de `planId` desde ahora hasta `hasta`. */
export const cortesia = asyncHandler(async (req, res) => {
  const venueId = parse(id, req.params.venueId)
  const { planId, hasta } = parse(cuerpoDeCortesia, req.body)
  res.status(201).json({ success: true, data: await darCortesia(venueId, req.authContext!.userId, { planId, hasta }) })
})

/** `POST /venues/:venueId/extender-prueba` — mueve el fin de la PRUEBA `dias` días. */
export const extender = asyncHandler(async (req, res) => {
  const venueId = parse(id, req.params.venueId)
  const { dias } = parse(cuerpoDeExtender, req.body)
  res.json({ success: true, data: await extenderPrueba(venueId, req.authContext!.userId, { dias }) })
})

/** `PATCH /contratos/:contratoId/fin` — corrige el fin de una PRUEBA, un PREPAGO o una CORTESIA (también hacia atrás). */
export const corregir = asyncHandler(async (req, res) => {
  const contratoId = parse(id, req.params.contratoId)
  const cuerpo = parse(cuerpoDeCorregir, req.body)
  res.json({ success: true, data: await corregirFin(contratoId, req.authContext!.userId, cuerpo) })
})
