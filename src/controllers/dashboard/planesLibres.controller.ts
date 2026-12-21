/**
 * Planes libres C4: la dueña paga su plan por transferencia (/api/v1/dashboard/venues/:venueId/plan/transferencia). El token va en el
 * montaje y el permiso en cada ruta (`planesLibres.routes.ts`). E2: la cotización de «Pagar con tarjeta» (`compraDePlan.routes.ts`).
 * E4: la tarjeta que se guarda para el día que vence el plan (`tarjetaDelPlan.routes.ts`). E8: «Pagar ahora» en los 3 días
 * (`pagarAhora.routes.ts`).
 *
 * Delgado: `zod` revisa la forma (en español) y las reglas son de `intentos.service.ts`, cuyos errores pasan tal cual. En el aviso
 * (multipart) los números llegan como texto.
 */
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'
import { avisarPago, instruirTransferencia, misIntentos } from '@/services/planesLibres/pagoManual/intentos.service'
import { registrarToqueCerrado } from '@/services/planesLibres/toques.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import {
  aplicarTarjeta,
  cambiarIntervalo,
  prepararTarjeta,
  quitarTarjeta,
  soloConAlgoV2SiEstaApagado,
} from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { pagarAhora } from '@/services/planesLibres/cobroAlVencer/pagarAhora.service'
import { asyncHandler } from '@/utils/asyncHandler'

const errorMap: z.ZodErrorMap = () => ({ message: 'Falta este dato o no tiene el formato esperado.' })
const NO_ADMITIDO = 'Trae un campo que no se conoce.'

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown, codigo = 'TRANSFERENCIA_INVALIDA'): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    throw new BadRequestError(`Revisa lo que mandaste: ${issues.map(i => (i.path ? `${i.path}: ` : '') + i.message).join(' ')}`, codigo, {
      issues,
    })
  }
  return result.data
}

const cuerpoDeInstruir = z
  .object(
    {
      // B2-S2: lo decide el SERVIDOR (`motivoDeLaTransferencia`); se acepta y se ignora para quien todavía lo manda.
      motivo: z
        .enum(['NUEVO', 'RENOVAR', 'CAMBIO'], {
          errorMap: () => ({ message: 'Elige si es un plan nuevo, una renovación o un cambio.' }),
        })
        .optional(),
      planId: z.string({ errorMap }).trim().min(1, 'Elige un plan.').max(24, 'Ese plan no existe.'),
      opcion: z.enum(['MES', 'TRES_MESES', 'ANIO'], { errorMap: () => ({ message: 'Elige 1, 3 o 12 meses.' }) }).optional(),
      ligaToken: z
        .string({ errorMap })
        .trim()
        .min(1, 'La liga del plan viene vacía.')
        .max(200, 'La liga del plan es demasiado larga.')
        .optional(),
      keepStaffVenueIds: z
        .array(z.string({ errorMap }).min(1, 'Falta el identificador de una persona.'), { errorMap })
        .max(500, 'Elige a lo más 500 personas.')
        .optional(),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

const fechaDeCalendario = (s: string) => {
  const d = new Date(`${s}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s)
}
const cuerpoDeAviso = z
  .object(
    {
      clientKey: z.string({ errorMap }).min(1, 'Falta la llave del aviso.'),
      intentoId: z.string({ errorMap }).nullable(),
      montoCents: z
        .number({ errorMap })
        .int('El monto va en centavos, sin decimales.')
        .positive('Escribe cuánto transferiste.')
        .max(100_000_000, 'Revisa el monto.'),
      banco: z
        .string({ errorMap })
        .trim()
        .min(1, 'Escribe el banco desde el que transferiste.')
        .max(80, 'El banco es de 80 caracteres a lo más.'),
      cuentaOrigen: z
        .string({ errorMap })
        .trim()
        .min(1, 'Escribe la cuenta de origen (bastan los últimos 4 dígitos).')
        .max(40, 'La cuenta de origen es de 40 caracteres a lo más.'),
      fechaOperacion: z.string({ errorMap }).refine(fechaDeCalendario, 'La fecha de la transferencia va como AAAA-MM-DD.'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

/** `POST /venues/:venueId/plan/transferencia` — «Pagar por transferencia»: la cotización congelada, la cuenta y la nota. */
export const instruir = asyncHandler(async (req, res) => {
  const cuerpo = parse(cuerpoDeInstruir, req.body)
  const r = await instruirTransferencia(req.params.venueId, req.authContext!.userId, cuerpo)
  res.status(201).json({ success: true, data: r })
})

/** `GET /venues/:venueId/plan/transferencia/intentos` — sus intentos de los últimos 90 días, con su texto. */
export const intentos = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await misIntentos(req.params.venueId) })
})

/**
 * `POST /venues/:venueId/plan/transferencia/aviso` — «Ya te pagué» (multipart `comprobante`). Sin archivo sólo recupera el aviso de esa
 * llave (B2-S2): si no lo hay, 400 `COMPROBANTE_REQUERIDO`.
 */
export const avisar = asyncHandler(async (req, res) => {
  const crudo: Record<string, unknown> = { ...(req.body ?? {}) }
  if (typeof crudo.montoCents === 'string' && /^\d+$/.test(crudo.montoCents)) crudo.montoCents = Number(crudo.montoCents)
  if (crudo.intentoId === undefined || crudo.intentoId === '') crudo.intentoId = null
  const cuerpo = parse(cuerpoDeAviso, crudo)
  const r = await avisarPago(req.params.venueId, req.authContext!.userId, {
    ...cuerpo,
    ...(req.file ? { archivo: { buffer: req.file.buffer, mimeType: req.file.mimetype } } : {}),
  })
  res.status(201).json({ success: true, data: r })
})

const cuerpoDeCompra = z
  .object(
    {
      planId: z.string({ errorMap }).trim().min(1, 'Elige un plan.').max(24, 'Ese plan no existe.'),
      intervalo: z.enum(['MONTHLY', 'YEARLY'], { errorMap: () => ({ message: 'Elige si pagas cada mes o cada año.' }) }),
      ligaToken: z
        .string({ errorMap })
        .trim()
        .min(1, 'La liga del plan viene vacía.')
        .max(200, 'La liga del plan es demasiado larga.')
        .optional(),
      keepStaffVenueIds: z
        .array(z.string({ errorMap }).min(1, 'Falta el identificador de una persona.'), { errorMap })
        .max(50, 'Elige a lo más 50 personas.')
        .optional(),
      // Coherencia B1 r1 #5: al bajar a un plan menor, las funciones que la dueña confirma que deja (la compra las coteja con el cambio).
      dropFeatureCodes: z
        .array(z.string({ errorMap }).regex(/^[A-Z][A-Z0-9_]{0,63}$/, 'Esa función no existe.'), { errorMap })
        .max(100, 'Confirma a lo más 100 funciones.')
        .optional(),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

/**
 * `POST /venues/:venueId/plan/compra/cotizar` — E2, «Pagar con tarjeta»: la cotización de la compra híbrida con la lista del plan (la
 * de su contrato si es la titular). Se acepta con `POST /venues/:venueId/plan/compra/:id/aceptar`.
 */
export const cotizarCompra = asyncHandler(async (req, res) => {
  const cuerpo = parse(cuerpoDeCompra, req.body, 'COMPRA_INVALIDA')
  res.status(201).json({ success: true, data: await cotizarPlan(req.params.venueId, req.authContext!.userId, cuerpo) })
})

const intervalo = z.enum(['MONTHLY', 'YEARLY'], { errorMap: () => ({ message: 'Elige si pagas cada mes o cada año.' }) })
const cuerpoDePreparar = z
  .object({ planId: z.string({ errorMap }).trim().min(1, 'Elige un plan.').max(24, 'Ese plan no existe.'), intervalo }, { errorMap })
  .strict(NO_ADMITIDO)
const cuerpoDeConfirmar = z
  .object(
    {
      setupIntentId: z
        .string({ errorMap })
        .trim()
        .regex(/^seti_[A-Za-z0-9]{1,100}$/, 'La tarjeta que mandaste no es válida. Ponla otra vez.'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
// Ola r6 (C): el apunte y la revisión que vio la dueña al confirmar (Tu plan › `cobroAlVencer.apunteId` y `revision`).
const cuerpoDeIntervalo = z
  .object(
    {
      intervalo,
      apunteId: z.string({ errorMap }).trim().min(1, 'Revisa tu plan.').max(40, 'Revisa tu plan.'),
      revision: z.number({ errorMap }).int('Revisa tu plan.').nonnegative('Revisa tu plan.'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

/**
 * `POST /venues/:venueId/plan/tarjeta/preparar` — E4, «Pagar con tarjeta» con el plan todavía cubierto: abre la ventana del banco para
 * guardar la tarjeta (no cobra nada hoy). Responde el `clientSecret`, el importe con IVA y la revisión de la tarjeta.
 */
export const prepararTarjetaDelPlan = asyncHandler(async (req, res) => {
  const cuerpo = parse(cuerpoDePreparar, req.body, 'TARJETA_INVALIDA')
  res.status(201).json({ success: true, data: await prepararTarjeta(req.params.venueId, req.authContext!.userId, cuerpo) })
})

/** `POST /venues/:venueId/plan/tarjeta/confirmar` — E4: después de la ventana del banco, guarda la tarjeta si sigue siendo la última. */
export const confirmarTarjetaDelPlan = asyncHandler(async (req, res) => {
  const { setupIntentId } = parse(cuerpoDeConfirmar, req.body, 'TARJETA_INVALIDA')
  res.status(200).json({ success: true, data: await aplicarTarjeta(setupIntentId, req.params.venueId) })
})

/** `DELETE /venues/:venueId/plan/tarjeta` — E4, «Quitar tarjeta». Sin cuerpo. */
// B2-S2 (Codex d3 plan r1 #2, r3 H3, H7): la obligación que vio la dueña (id y revisión, juntos) y, al pasar a Gratis, quién se queda.
// Todo opcional: sin cuerpo, como antes (apps y MCP viejos).
const cuerpoDeQuitar = z
  .object(
    {
      obligacionId: z.string({ errorMap }).trim().min(1, 'Revisa tu plan.').max(40, 'Revisa tu plan.').optional(),
      revision: z.number({ errorMap }).int('Revisa tu plan.').nonnegative('Revisa tu plan.').optional(),
      keepStaffVenueIds: z
        .array(z.string({ errorMap }).min(1, 'Falta el identificador de una persona.'), { errorMap })
        .max(500, 'Elige a lo más 500 personas.')
        .optional(),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
  .refine(c => (c.obligacionId === undefined) === (c.revision === undefined), { message: 'Revisa tu plan.' })

export const quitarTarjetaDelPlan = asyncHandler(async (req, res) => {
  const cuerpo = parse(cuerpoDeQuitar, req.body ?? {}, 'TARJETA_INVALIDA')
  res.status(200).json({ success: true, data: await quitarTarjeta(req.params.venueId, req.authContext!.userId, cuerpo) })
})

/** `POST /venues/:venueId/plan/tarjeta/intervalo` — E4, «Paga 12 meses» (o cada mes) con la tarjeta ya guardada. */
export const cambiarIntervaloDelPlan = asyncHandler(async (req, res) => {
  const cuerpo = parse(cuerpoDeIntervalo, req.body, 'TARJETA_INVALIDA')
  res.status(200).json({ success: true, data: await cambiarIntervalo(req.params.venueId, req.authContext!.userId, cuerpo) })
})

const cuerpoDePagarAhora = z
  .object(
    {
      clientKey: z
        .string({ errorMap })
        .min(8, 'La llave de intento está incompleta.')
        .max(120, 'La llave de intento es demasiado larga.')
        .regex(/^[A-Za-z0-9_-]+$/, 'La llave de intento sólo lleva letras, números, «-» y «_».'),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)

/**
 * `POST /venues/:venueId/plan/pagar-ahora` — E8, «Pagar ahora» en los 3 días después de que el cobro con tarjeta no pasó. Responde
 * `{ tipo: 'FACTURA', url }` (la liga de la factura abierta) o `{ tipo: 'COMPRA', quoteId, quoteHash }`: una compra ya aceptada con
 * esta llave, que la pantalla paga como «Pagar con tarjeta» (`POST /plan/compra/:quoteId/aceptar` con `quoteHash` y la misma llave).
 */
export const pagarAhoraDelPlan = asyncHandler(async (req, res) => {
  const { clientKey } = parse(cuerpoDePagarAhora, req.body, 'PAGAR_AHORA_INVALIDO')
  res.status(200).json({ success: true, data: await pagarAhora(req.params.venueId, req.authContext!.userId, clientKey) })
})

/** Ola r12 (B): va en cada ruta nueva del plan, después del permiso (`soloConAlgoV2SiEstaApagado`). */
export const soloConPlanesLibres = asyncHandler(async (req, _res, next) => {
  await soloConAlgoV2SiEstaApagado(req.params.venueId)
  next()
})

/** `POST /venues/:venueId/plan/toque-cerrado` — alguien tocó una función que su plan no incluye (D5). Sin cuerpo en la respuesta. */
export const toqueCerrado = asyncHandler(async (req, res) => {
  await registrarToqueCerrado(req.params.venueId, req.authContext!.userId, req.body.featureCode)
  res.status(204).end()
})
