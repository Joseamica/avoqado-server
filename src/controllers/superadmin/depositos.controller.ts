/**
 * Planes libres C2: el registro de abonos SPEI en el SUPERADMIN (/api/v1/superadmin/depositos y la aprobación con depósito de
 * /api/v1/superadmin/tpv-orders/:id/aprobar-spei). Hereda el token y el rol SUPERADMIN del router padre (`superadmin.routes.ts`).
 *
 * Delgado: `zod` revisa la forma (en español) y el SPEI entra por `normalizarDeposito`, la única entrada, que da 400 con su código
 * (`BANCO_POR_CONFIRMAR`, `DEPOSITO_INVALIDO`). Las reglas son de `depositos.service.ts` y sus errores pasan tal cual.
 */
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'
import { aprobarSpeiConDeposito, quienAprueba } from '@/services/dashboard/terminalOrder/terminalOrder.service'
import {
  corregirAbono,
  devolverDeposito,
  explicarSobrante,
  normalizarDeposito,
  registrarSalida,
  salidaDeMas,
  TEXTO,
  tomarDevolucion,
  type DepositoCapturado,
} from '@/services/depositos/depositos.service'
import { asyncHandler } from '@/utils/asyncHandler'

const errorMap: z.ZodErrorMap = () => ({ message: 'Falta este dato o no tiene el formato esperado.' })
const id = z.string({ errorMap }).min(1, 'Falta el identificador.')
const revision = z.number({ errorMap }).int('La revisión es un número entero.').min(1, 'La revisión empieza en 1.')
const motivo = z
  .string({ errorMap })
  .trim()
  .min(3, 'Escribe el motivo (al menos 3 caracteres).')
  .max(300, 'El motivo es de 300 caracteres a lo más.')
const CAMPOS_DEL_SPEI = ['bancoEmisor', 'fechaOperacion', 'clave', 'montoCents', 'bancoNuevoConfirmado'] as const

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input)
  if (!result.success) {
    const issues = result.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    throw new BadRequestError(
      `Revisa lo que mandaste: ${issues.map(i => (i.path ? `${i.path}: ` : '') + i.message).join(' ')}`,
      'DEPOSITO_INVALIDO',
      { issues },
    )
  }
  return result.data
}

/** Los campos del SPEI del cuerpo. En multipart los números y la confirmación llegan como texto. */
function crudoDelSpei(body: Record<string, unknown> | undefined): DepositoCapturado {
  const crudo: Record<string, unknown> = {}
  for (const k of CAMPOS_DEL_SPEI) if (body?.[k] !== undefined) crudo[k] = body[k]
  if (typeof crudo.montoCents === 'string' && /^\d+$/.test(crudo.montoCents)) crudo.montoCents = Number(crudo.montoCents)
  if (crudo.bancoNuevoConfirmado === 'true') crudo.bancoNuevoConfirmado = true
  return crudo as DepositoCapturado
}
/** El SPEI del cuerpo por la única entrada (400 con su código). */
const speiDelCuerpo = (body: Record<string, unknown> | undefined) => normalizarDeposito(crudoDelSpei(body))
/** Lo demás del cuerpo, sin los campos del SPEI (que valida la entrada de arriba). */
const resto = (body: Record<string, unknown> | undefined) =>
  Object.fromEntries(Object.entries(body ?? {}).filter(([k]) => !(CAMPOS_DEL_SPEI as readonly string[]).includes(k)))

const NO_ADMITIDO = 'Trae un campo que no se conoce.'
const cuerpoDeAprobar = z
  .object({ comprobanteSubidoEn: z.string({ errorMap }).datetime({ message: 'La hora del comprobante va en formato ISO.' }) }, { errorMap })
  .strict(NO_ADMITIDO)
const cuerpoDeDevolucion = z.object({ venueId: id, motivo, pedidoDeLaDevolucionId: id.optional() }, { errorMap }).strict(NO_ADMITIDO)
const cuerpoDeRevision = z.object({ revision }, { errorMap }).strict(NO_ADMITIDO)
const cuerpoDeExplicar = z.object({ revision, motivo }, { errorMap }).strict(NO_ADMITIDO)
const cuerpoDeCorregir = z.object({ revision, motivo, venueId: id.optional() }, { errorMap }).strict(NO_ADMITIDO)

/** `POST /tpv-orders/:id/aprobar-spei` — aprueba un pedido SPEI con los datos de su depósito. */
export const aprobarSpei = asyncHandler(async (req, res) => {
  const orderId = parse(id, req.params.id)
  const deposito = speiDelCuerpo(req.body)
  const { comprobanteSubidoEn } = parse(cuerpoDeAprobar, resto(req.body))
  const r = await aprobarSpeiConDeposito(orderId, await quienAprueba(req.authContext!.userId), {
    comprobanteSubidoEn: new Date(comprobanteSubidoEn),
    deposito,
  })
  res.json({ success: true, data: { orderId: r.pedido.id, orderNumber: r.pedido.orderNumber, yaEstaba: r.yaEstaba } })
})

/** `POST /depositos/devolucion` — registra el abono (si no estaba) y lo reserva para devolverlo. */
export const devolucion = asyncHandler(async (req, res) => {
  const deposito = speiDelCuerpo(req.body)
  const { venueId, motivo: porQue, pedidoDeLaDevolucionId } = parse(cuerpoDeDevolucion, resto(req.body))
  const abono = await devolverDeposito({ deposito, venueId, motivo: porQue, pedidoDeLaDevolucionId }, req.authContext!.userId)
  res.status(201).json({ success: true, data: abono })
})

/** `POST /depositos/:id/tomar` — «Devolver»: avisa quién va a transferir. */
export const tomar = asyncHandler(async (req, res) => {
  const depositoId = parse(id, req.params.id)
  const { revision: r } = parse(cuerpoDeRevision, req.body)
  res.json({ success: true, data: await tomarDevolucion(depositoId, req.authContext!.userId, r) })
})

/** `POST /depositos/:id/devuelto` — la transferencia de salida (multipart `evidencia` opcional). */
export const devuelto = asyncHandler(async (req, res) => {
  const depositoId = parse(id, req.params.id)
  parse(z.object({}, { errorMap }).strict(NO_ADMITIDO), resto(req.body))
  const archivo = req.file ? { buffer: req.file.buffer, mimeType: req.file.mimetype } : undefined
  const r = await registrarSalida(depositoId, req.authContext!.userId, { deposito: crudoDelSpei(req.body), archivo })
  const avisos: string[] = []
  if (r.deMasCents > 0) avisos.push(salidaDeMas(r.salida.montoCents, r.salida.devueltoCents, r.deMasCents))
  if (r.enRevision) avisos.push(TEXTO.SALIDA_SIN_REVISAR)
  if (r.tomadaPor) avisos.push(r.tomadaPor)
  res.status(r.yaEstaba ? 200 : 201).json({ success: true, data: { ...r, avisos } })
})

/** `POST /depositos/:id/explicar` — el sobrante de un pago que no se devuelve, con su motivo. */
export const explicar = asyncHandler(async (req, res) => {
  const depositoId = parse(id, req.params.id)
  const { revision: r, motivo: porQue } = parse(cuerpoDeExplicar, req.body)
  res.json({ success: true, data: await explicarSobrante(depositoId, req.authContext!.userId, r, porQue) })
})

/** `POST /depositos/:id/corregir` — error de captura de un abono sin destino (también de negocio). */
export const corregir = asyncHandler(async (req, res) => {
  const depositoId = parse(id, req.params.id)
  const deposito = speiDelCuerpo(req.body)
  const { revision: r, motivo: porQue, venueId } = parse(cuerpoDeCorregir, resto(req.body))
  res.json({ success: true, data: await corregirAbono(depositoId, req.authContext!.userId, r, deposito, porQue, venueId) })
})
