/**
 * Planes libres, B6 (E9): las correcciones a mano del SUPERADMIN sobre los contratos locales, en /api/v1/superadmin/planes-libres.
 * C5: «Avisos de pago» (lista, detalle, elegir, ligar y buscar), en el mismo router. C6: «Confirmar», «No llegó» y «Devolver».
 * Hereda el token y el rol SUPERADMIN del router padre (`superadmin.routes.ts`).
 *
 * Delgado: `zod` revisa sólo la forma (estricta, en español) y responde 400 `PLANES_LIBRES_INVALIDO` antes de llamar al servicio; las
 * reglas (interruptor, revisión, fechas contra el contrato) son de `cortesia.service.ts` y sus errores pasan tal cual.
 */
import { z } from 'zod'
import { BadRequestError } from '@/errors/AppError'
import { corregirFin, darCortesia, extenderPrueba } from '@/services/planesLibres/cortesia.service'
import {
  buscarIntento,
  buscarPedidosDeTerminal,
  detalleDelAviso,
  elegirOferta,
  ESTADOS_DEL_INTENTO,
  ligarAviso,
  listarAvisos,
} from '@/services/planesLibres/pagoManual/avisosDePago.service'
import {
  confirmarIntento,
  devolverAviso,
  marcarNoLlego,
  type Confirmacion,
  type Devolucion,
} from '@/services/planesLibres/pagoManual/confirmar.service'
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

const revision = z.number({ errorMap }).int('La revisión debe ser un número entero.').min(1, 'La revisión empieza en 1.')
const consultaDeAvisos = z.object(
  {
    estado: z.enum(ESTADOS_DEL_INTENTO, { errorMap: () => ({ message: 'Ese estado no existe.' }) }).optional(),
    cursor: z.string({ errorMap }).min(1).max(500, 'La página pedida no es válida: vuelve a la primera.').optional(),
    // Sin máximo aquí: el servicio lo acota a 50.
    limite: z.coerce.number({ errorMap }).int('El límite debe ser un número entero.').min(1, 'Pide al menos uno.').optional(),
  },
  { errorMap },
)
const cuerpoDeElegir = z
  .object(
    {
      revision,
      motivo: z.enum(['NUEVO', 'RENOVAR'], { errorMap: () => ({ message: 'Elige si es un plan nuevo o una renovación.' }) }),
      planId: z.string({ errorMap }).min(1, 'Elige un plan.'),
      opcion: z.enum(['MES', 'TRES_MESES', 'ANIO'], { errorMap: () => ({ message: 'Elige 1 mes, 3 meses o 12 meses.' }) }),
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
const cuerpoDeLigar = z
  .object({ intentoId: id, revisiones: z.object({ aviso: revision, intento: revision }, { errorMap }).strict(NO_ADMITIDO) }, { errorMap })
  .strict(NO_ADMITIDO)
const centavos = z.number({ errorMap }).int('El monto va en centavos, sin decimales.').min(1, 'El monto debe ser mayor que cero.')
/** Codex C r1 #2: lo que dice el estado de cuenta, si ningún comprobante marcado trae lo capturado. */
const importeDelBanco = z.object({ recibidoCents: centavos }, { errorMap }).strict(NO_ADMITIDO).optional()
/** El SPEI se revisa en `normalizarDeposito` (C2, la única entrada), con su propio 400; aquí sólo la forma de lo demás. */
const cuerpoDeConfirmar = z
  .object(
    {
      revision,
      deposito: z.record(z.unknown(), { errorMap }),
      mismoAbono: z.array(id, { errorMap }).max(50, 'Marca a lo más 50 comprobantes.'),
      aceptarDiferencia: z
        .object({ cotizadoCents: centavos, recibidoCents: centavos, motivo: z.string({ errorMap }) }, { errorMap })
        .strict(NO_ADMITIDO)
        .optional(),
      importeDelBanco,
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
const cuerpoDeNoLlego = z.object({ revision }, { errorMap }).strict(NO_ADMITIDO)
/** Como confirmar, sin diferencia aceptada (se devuelve lo que llegó) y con el motivo de la devolución. */
const cuerpoDeDevolver = z
  .object(
    {
      revision,
      deposito: z.record(z.unknown(), { errorMap }),
      mismoAbono: z.array(id, { errorMap }).max(50, 'Marca a lo más 50 comprobantes.'),
      motivo: z.string({ errorMap }).min(1, 'Escribe por qué se devuelve.'),
      importeDelBanco,
    },
    { errorMap },
  )
  .strict(NO_ADMITIDO)
const consultaDeFolio = z.object(
  { venueId: id, folio: z.string({ errorMap }).trim().min(1, 'Escribe el folio.').max(20, 'El folio es de 20 caracteres a lo más.') },
  { errorMap },
)
const consultaDePedidos = z.object(
  {
    montoCents: z.coerce.number({ errorMap }).int('El monto va en centavos, sin decimales.').min(1, 'El monto debe ser mayor que cero.'),
    fecha: z.string({ errorMap }).regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha va como AAAA-MM-DD.'),
  },
  { errorMap },
)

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

/** `GET /avisos-de-pago?estado&cursor&limite` — por default los AVISADO; 50 por página, con total y cursor. */
export const avisosDePago = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await listarAvisos(parse(consultaDeAvisos, req.query)) })
})

/** `GET /avisos-de-pago/buscar?venueId&folio` — cualquier intento del negocio por su folio (R27). */
export const buscarAvisoPorFolio = asyncHandler(async (req, res) => {
  const { venueId, folio } = parse(consultaDeFolio, req.query)
  res.json({ success: true, data: await buscarIntento(venueId, folio) })
})

/** `GET /avisos-de-pago/:intentoId` — lo que el founder necesita para decidir. */
export const detalleDeAviso = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await detalleDelAviso(parse(id, req.params.intentoId)) })
})

/** `POST /avisos-de-pago/:intentoId/elegir` — qué aplicar a un aviso sin instrucción (R9). */
export const elegirOfertaDelAviso = asyncHandler(async (req, res) => {
  const intentoId = parse(id, req.params.intentoId)
  const cuerpo = parse(cuerpoDeElegir, req.body)
  res.json({ success: true, data: await elegirOferta(intentoId, req.authContext!.userId, cuerpo) })
})

/** `POST /avisos-de-pago/:intentoId/ligar` — liga el aviso sin instrucción `:intentoId` al intento `intentoId` del cuerpo (R16). */
export const ligarAvisoAIntento = asyncHandler(async (req, res) => {
  const avisoId = parse(id, req.params.intentoId)
  const { intentoId, revisiones } = parse(cuerpoDeLigar, req.body)
  res.json({ success: true, data: await ligarAviso(avisoId, intentoId, req.authContext!.userId, revisiones) })
})

/** `POST /avisos-de-pago/:intentoId/confirmar` — C6-1: registra el abono y aplica el plan cotizado (R34). */
export const confirmarAviso = asyncHandler(async (req, res) => {
  const intentoId = parse(id, req.params.intentoId)
  const cuerpo = parse(cuerpoDeConfirmar, req.body)
  res.json({ success: true, data: await confirmarIntento(intentoId, req.authContext!.userId, cuerpo as Confirmacion) })
})

/** `POST /avisos-de-pago/:intentoId/no-llego` — C6-2: el abono no aparece en el banco (§4); 409 si el negocio tiene uno sin aplicar. */
export const noLlegoAviso = asyncHandler(async (req, res) => {
  const intentoId = parse(id, req.params.intentoId)
  const cuerpo = parse(cuerpoDeNoLlego, req.body)
  res.json({ success: true, data: await marcarNoLlego(intentoId, req.authContext!.userId, cuerpo) })
})

/** `POST /avisos-de-pago/:intentoId/devolver` — C6-2: registra el abono y lo reserva para devolverlo (§5, r7 #7). */
export const devolverAvisoDePago = asyncHandler(async (req, res) => {
  const intentoId = parse(id, req.params.intentoId)
  const cuerpo = parse(cuerpoDeDevolver, req.body)
  res.json({ success: true, data: await devolverAviso(intentoId, req.authContext!.userId, cuerpo as Devolucion) })
})

/** `GET /pedidos-de-terminal?montoCents&fecha` — pedidos SPEI de toda la plataforma por monto, del más cercano a la fecha (R33). */
export const pedidosDeTerminal = asyncHandler(async (req, res) => {
  res.json({ success: true, data: await buscarPedidosDeTerminal(parse(consultaDePedidos, req.query)) })
})
