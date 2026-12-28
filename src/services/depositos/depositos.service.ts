/**
 * Planes libres C2: el registro de los abonos SPEI comprobados en el banco y su ÚNICO destino.
 *
 * Dos pasos (r9, familia A): «registrar el abono» en su propia transacción corta (queda `SIN_APLICAR`, el dinero comprobado no se
 * pierde con un rollback) y «aplicarlo» con `darDestino`, un CAS de `SIN_APLICAR` a su destino dentro de la transacción de quien
 * aplica. Familia S: `montoCents = aplicadoCents + pendiente + devueltoCents + explicadoCents`; lo pendiente se resuelve con salidas
 * del banco (`SalidaBancaria`, una fila por transferencia) o explicándolo por escrito. La base respalda todo con CHECK y triggers
 * (migración `20261217001000_depositos_recibidos`).
 *
 * 🔴 No importa nada de planes ni de la oferta: los caminos de planes (C3–C6) lo llaman a él. El aviso que se devolvía pasa a DEVUELTO
 * aquí, con un CAS sobre su fila y sin servicios de planes (Fallo #5); su correo sale después del commit.
 */
import { Prisma, type DepositoRecibido, type SalidaBancaria } from '@prisma/client'
import cuid from 'cuid'
import { addMonths } from 'date-fns'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { env } from '@/config/env'
import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'
import { abrirCasos, type CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import emailService from '@/services/email.service'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { buildPrivateFilePath, savePrivateFileAtPath } from '@/services/privateStorage.service'
import { CORREGIR_CAPTURAS_SPEI_LISTO } from '@/services/billing/planesLibresListos'
import { zonaValida } from '@/utils/datetime'
import { PARTICIPANTES_SPEI } from './participantesSpei'

type Tx = Prisma.TransactionClient
type Db = Tx | typeof prisma

// ─── La entrada: abonos, salidas y los tres destinos capturan por aquí (r6 #2) ────────────────────────────────────────────────

const CLAVE_DE_RASTREO = /^[A-Z0-9]{1,30}$/
const BANCO = /^[0-9]{4,5}$/

export const bancoPorConfirmar = (codigo: string) => `Ese banco no está en nuestra lista: confirma que el CEP dice ${codigo}`

/** Un día real del calendario en `AAAA-MM-DD` (nunca una fecha con hora). */
const esDiaReal = (s: string) => {
  const d = new Date(`${s}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

export const depositoSchema = z
  .object({
    bancoEmisor: z
      .string({ required_error: 'Falta el banco emisor del CEP.', invalid_type_error: 'El banco emisor es un código del CEP.' })
      .trim()
      .regex(BANCO, 'El banco emisor es el código del CEP: 4 o 5 dígitos.'),
    fechaOperacion: z
      .string({ required_error: 'Falta la fecha de operación.', invalid_type_error: 'La fecha de operación va como AAAA-MM-DD.' })
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'La fecha de operación va como AAAA-MM-DD.')
      .refine(esDiaReal, 'La fecha de operación no es un día válido.'),
    clave: z
      .string({ required_error: 'Falta la clave de rastreo.', invalid_type_error: 'La clave de rastreo es texto.' })
      .transform(s => s.replace(/\s+/g, '').toUpperCase())
      .pipe(z.string().regex(CLAVE_DE_RASTREO, 'La clave de rastreo lleva de 1 a 30 letras o números.')),
    montoCents: z
      .number({ required_error: 'Falta el importe.', invalid_type_error: 'El importe va en centavos.' })
      .int('El importe va en centavos enteros.')
      .positive('El importe debe ser mayor que cero.')
      .max(2_000_000_000, 'El importe es demasiado grande.'),
    bancoNuevoConfirmado: z.literal(true, { invalid_type_error: 'La confirmación del banco es «true».' }).optional(),
  })
  .superRefine((d, ctx) => {
    // El catálogo pone el nombre; no es candado (r16 #2): fuera de la lista basta confirmar que el CEP lo dice.
    if (BANCO.test(d.bancoEmisor) && !PARTICIPANTES_SPEI[d.bancoEmisor] && d.bancoNuevoConfirmado !== true)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bancoEmisor'],
        message: bancoPorConfirmar(d.bancoEmisor),
        params: { code: 'BANCO_POR_CONFIRMAR' },
      })
  })

export type DepositoCapturado = z.infer<typeof depositoSchema>

export interface DepositoNormalizado {
  bancoEmisor: string
  fechaOperacion: Date
  clave: string
  montoCents: number
}

type IssuePropio = Extract<z.ZodIssue, { code: 'custom' }>

/** El código de error de un problema del esquema: el de su `params.code` (p. ej. `BANCO_POR_CONFIRMAR`) o `DEPOSITO_INVALIDO`. */
export function errorDelDeposito(error: z.ZodError): BadRequestError {
  const propio = error.issues.find((i): i is IssuePropio => i.code === z.ZodIssueCode.custom && typeof i.params?.code === 'string')
  const issue = propio ?? error.issues[0]
  return new BadRequestError(issue?.message ?? 'Revisa los datos del SPEI.', (propio?.params?.code as string) ?? 'DEPOSITO_INVALIDO', {
    issues: error.issues,
  })
}

/** La ÚNICA entrada de un SPEI (abonos y salidas): vuelve a validar, normaliza la clave y fija el día a medianoche UTC. */
export function normalizarDeposito(d: DepositoCapturado): DepositoNormalizado {
  const r = depositoSchema.safeParse(d)
  if (!r.success) throw errorDelDeposito(r.error)
  return {
    bancoEmisor: r.data.bancoEmisor,
    fechaOperacion: new Date(`${r.data.fechaOperacion}T00:00:00.000Z`),
    clave: r.data.clave,
    montoCents: r.data.montoCents,
  }
}

// ─── Destinos, casos y textos ─────────────────────────────────────────────────────────────────────────────────────────────

export type Destino =
  | { destino: 'PLAN'; intentoId: string; aplicadoCents: number; motivoDiferencia?: string }
  | { destino: 'PEDIDO_TERMINAL'; terminalOrderId: string }
  | { destino: 'DEVOLUCION'; motivo: string; intentoId?: string; pedidoDeLaDevolucionId?: string }

interface Quien {
  venueId: string
  staffId: string
}

export const CASO = {
  SIN_APLICAR: 'SPEI_SIN_APLICAR',
  DEVOLUCION: 'SPEI_DEVOLUCION',
  SOBRANTE: 'SPEI_SOBRANTE',
  SALIDA_DE_MAS: 'SPEI_SALIDA_DE_MAS',
  SALIDA_SIN_REVISAR: 'SPEI_SALIDA_SIN_REVISAR',
  IMPORTE_DISTINTO: 'SPEI_IMPORTE_DISTINTO',
  SALIDA_EN_OTRA_DEVOLUCION: 'SPEI_SALIDA_EN_OTRA_DEVOLUCION',
  SENTIDO_EN_CONFLICTO: 'SPEI_SENTIDO_EN_CONFLICTO',
  DESTINO_EN_CONFLICTO: 'SPEI_DESTINO_EN_CONFLICTO',
} as const

export const llaveDeAbonoSinAplicar = (depositoId: string) => `spei-sin-aplicar:${depositoId}`
export const llaveDeDevolucion = (depositoId: string) => `spei-devolucion:${depositoId}`
export const llaveDeSobrante = (depositoId: string) => `spei-sobrante:${depositoId}`
/** Fallo #3: un caso por cada vez que se acorta un PREPAGO pagado, con el importe de ESA corrección. */
export const llaveDeSobrantePorCorreccion = (depositoId: string, instante: Date) => `sobrante:${depositoId}:${instante.toISOString()}`
export const llaveDeSalidaDeMas = (salidaId: string) => `spei-salida-de-mas:${salidaId}`
export const llaveDeSalidaSinRevisar = (salidaId: string) => `spei-salida-sin-revisar:${salidaId}`
/** Codex C r1 #1: un caso por cada importe distinto con que se captura la misma llave (abono o salida). */
export const llaveDeImporteDistinto = (tipo: 'abono' | 'salida', filaId: string, capturadoCents: number) =>
  `spei-importe-distinto:${tipo}:${filaId}:${capturadoCents}`
/** Codex C r2 #1: un caso por cada devolución e importe con que se captura una salida que ya cerró otra devolución. */
export const llaveDeSalidaEnOtra = (salidaId: string, depositoIntentado: string, capturadoCents: number) =>
  `spei-salida-en-otra:${salidaId}:${depositoIntentado}:${capturadoCents}`
/**
 * Codex C r3 #3: un caso por cada fila que ya existe en un sentido (`abono:<id>` o `salida:<id>`), lo que se intentó en el otro (la
 * devolución, o el aviso, pedido o negocio del abono) y el importe capturado.
 */
export const llaveDeSentidoEnConflicto = (existente: 'abono' | 'salida', filaId: string, intentado: string, capturadoCents: number) =>
  `spei-sentido-en-conflicto:${existente}:${filaId}:${intentado}:${capturadoCents}`
/** Codex C r4 #1: un caso por cada abono y cada destino OTRO que se le quiso dar (el aviso, el pedido o el negocio de la devolución). */
export const llaveDeDestinoEnConflicto = (abonoId: string, intentado: string) => `spei-destino-en-conflicto:${abonoId}:${intentado}`

export const TEXTO = {
  SIN_ESTRENO: 'Esto se abre al publicar la primera oferta v2',
  IMPORTE_DISTINTO: 'Revisa los datos del SPEI: este depósito ya está registrado con otro importe',
  EN_DEVOLUCION: 'Este depósito se está devolviendo',
  DEVUELTO: 'Este depósito ya fue devuelto',
  ABONO_CAMBIO: 'Corrigieron este abono: vuelve a cotejarlo',
  PEDIDO_YA_PAGADO: 'Este pedido ya está pagado con otro depósito',
  FALTA_BANCO: 'Falta configurar la cuenta de Avoqado de donde salen las devoluciones: no transfieras todavía',
  YA_REGISTRADO: 'Ya hay otro depósito registrado con esos datos del SPEI',
  SALIDA_ES_UN_ABONO: 'Esa clave es de un depósito que recibimos, no de la transferencia de salida',
  ABONO_ES_UNA_SALIDA: 'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido',
  SALIDA_YA_USADA: 'Esa transferencia de salida ya cerró otra devolución',
  SALIDA_IMPORTE_DISTINTO: 'Esa transferencia de salida ya está registrada con otro importe',
  SIN_RESERVAR: 'Primero reserva este depósito como devolución',
  SALIDA_SIN_REVISAR: 'Guardamos la salida; el banco emisor no es la cuenta de Avoqado configurada: queda en revisión',
  SIN_PENDIENTE: 'Este depósito ya no tiene nada pendiente por resolver',
  CON_DESTINO: 'Este depósito ya tiene destino: no se corrige',
  PAGO_CON_SOBRANTE_EN_CURSO: 'El sobrante de este pago ya se está devolviendo o ya se resolvió: no se puede acortar',
  CASO_NO_GUARDADO: 'No pudimos guardar el caso de este SPEI en «Casos de dinero». Intenta otra vez.',
  FALTA_CORREGIR_CAPTURAS:
    'El registro de depósitos no se estrena hasta que exista la corrección de capturas y la conciliación contra el banco',
} as const

export const devolucionTomada = (persona: string) => `La está devolviendo ${persona}`
export const yaAplicado = (sucursal: string, fecha: string) => `Este depósito ya se aplicó a ${sucursal} el ${fecha}`
export const enOtroNegocio = (sucursal: string) =>
  `Este depósito se registró en ${sucursal}. Si era para este negocio, corrígelo antes de aplicarlo`
export const pesos = (cents: number) => `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
export const salidaDeMas = (salidaCents: number, sedebianCents: number, deMasCents: number) =>
  `Esta transferencia fue de ${pesos(salidaCents)} y se debían ${pesos(sedebianCents)}: guardamos ${pesos(deMasCents)} como salida de más y abrimos su caso`

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
/**
 * «4-ene» en la zona del negocio. A más de 6 meses lleva su año, «6-nov-2027»: con 12 meses pagados por adelantado, «el 6-nov» parece el
 * noviembre que viene. Una fecha pasada nunca lo lleva.
 */
export function fechaCorta(d: Date, timezone: string | null | undefined): string {
  const partes = new Intl.DateTimeFormat('en-US', {
    timeZone: zonaValida(timezone),
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  }).formatToParts(d)
  const parte = (tipo: 'day' | 'month' | 'year') => partes.find(p => p.type === tipo)?.value
  const corta = `${parte('day')}-${MESES[Number(parte('month')) - 1]}`
  return d > addMonths(new Date(), 6) ? `${corta}-${parte('year')}` : corta
}

const centsAPesos = (cents: number) => (cents / 100).toFixed(2)
const pendienteDe = (d: Pick<DepositoRecibido, 'montoCents' | 'aplicadoCents' | 'devueltoCents' | 'explicadoCents'>) =>
  d.montoCents - d.aplicadoCents - d.devueltoCents - d.explicadoCents

const esP2002 = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'

// ─── Un 409 que lleva su caso: el mismo SPEI con otro importe (Codex C r1 #1 y #2), en otra devolución (Codex C r2 #1) o en el
// otro sentido (Codex C r3 #3) ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Un 409 que lleva su caso de dinero: la transacción que lo lanza se revierte, así que el caso lo abre `conCasoSiElImporteNoCuadra`
 * DESPUÉS, fuera de ella.
 */
export class ConflictoConCaso extends ConflictError {
  constructor(
    sinCaso: string,
    code: string,
    readonly caso: CasoNuevo,
  ) {
    super(`${sinCaso}. Quedó un caso en «Casos de dinero» para revisarlo`, code)
  }
}

type FilaSpei = Pick<DepositoRecibido, 'id' | 'bancoEmisor' | 'fechaOperacion' | 'clave' | 'montoCents'>

function importeDistinto(tipo: 'abono' | 'salida', fila: FilaSpei, venueId: string, capturadoCents: number): CasoNuevo {
  return {
    category: CASO.IMPORTE_DISTINTO,
    key: llaveDeImporteDistinto(tipo, fila.id, capturadoCents),
    venueId,
    amount: centsAPesos(Math.abs(capturadoCents - fila.montoCents)),
    expectedState: {
      [tipo === 'abono' ? 'depositoId' : 'salidaId']: fila.id,
      venueId,
      motivo: 'Se capturó el mismo SPEI con otro importe: coteja el estado de cuenta y corrige lo que falte (devolver, cobrar o explicar)',
    },
    observedState: {
      tipo,
      bancoEmisor: fila.bancoEmisor,
      banco: PARTICIPANTES_SPEI[fila.bancoEmisor] ?? null,
      fechaOperacion: fila.fechaOperacion.toISOString().slice(0, 10),
      clave: fila.clave,
      guardado: centsAPesos(fila.montoCents),
      capturado: centsAPesos(capturadoCents),
    },
  }
}

/** El abono de esa llave ya existe con otro importe: 409 `DEPOSITO_IMPORTE_DISTINTO` con su caso en el negocio del abono. */
export const abonoConOtroImporte = (abono: FilaSpei & Pick<DepositoRecibido, 'venueId'>, capturadoCents: number) =>
  new ConflictoConCaso(TEXTO.IMPORTE_DISTINTO, 'DEPOSITO_IMPORTE_DISTINTO', importeDistinto('abono', abono, abono.venueId, capturadoCents))

/**
 * La salida ya cerró la devolución de otro depósito (Codex C r2 #1): una de las dos capturas está mal. El caso va al negocio del
 * depósito al que quedó ligada (el que pudo cerrarse por error), por el importe capturado ahora.
 */
function salidaEnOtraDevolucion(
  previa: Pick<SalidaBancaria, 'id' | 'depositoId' | 'bancoEmisor' | 'fechaOperacion' | 'clave' | 'montoCents'>,
  venueId: string,
  depositoIntentado: string,
  capturadoCents: number,
): CasoNuevo {
  return {
    category: CASO.SALIDA_EN_OTRA_DEVOLUCION,
    key: llaveDeSalidaEnOtra(previa.id, depositoIntentado, capturadoCents),
    venueId,
    amount: centsAPesos(capturadoCents),
    expectedState: {
      salidaId: previa.id,
      depositoId: previa.depositoId,
      venueId,
      motivo:
        'La misma transferencia de salida se capturó para dos devoluciones: coteja el estado de cuenta; si la primera captura fue un error, corrige esa devolución',
    },
    observedState: {
      salidaId: previa.id,
      bancoEmisor: previa.bancoEmisor,
      banco: PARTICIPANTES_SPEI[previa.bancoEmisor] ?? null,
      fechaOperacion: previa.fechaOperacion.toISOString().slice(0, 10),
      clave: previa.clave,
      depositoLigado: previa.depositoId,
      depositoIntentado,
      guardado: centsAPesos(previa.montoCents),
      capturado: centsAPesos(capturadoCents),
    },
  }
}

type Existente =
  | { tipo: 'abono'; fila: FilaSpei & Pick<DepositoRecibido, 'venueId' | 'destino' | 'aplicadoCents'> }
  | { tipo: 'salida'; fila: FilaSpei & Pick<SalidaBancaria, 'depositoId'>; venueId: string | null }
type Intentado =
  | { tipo: 'salida'; depositoId: string }
  | { tipo: 'abono'; venueId: string; registradoEnIntentoId?: string; registradoEnPedidoId?: string }

/**
 * Codex C r3 #3: la misma llave SPEI ya es un abono y se captura como salida, o al revés. Una de las dos capturas está mal y no se
 * sabe cuál sin el CEP. El caso lleva las dos versiones: la fila que existe y lo intentado. Va al negocio que puede quedar mal: el del
 * abono que ya existe (se pudo aplicar con un ingreso que no existe) o el de la captura del abono.
 */
function sentidoEnConflicto(e: Existente, i: Intentado, venueId: string, capturadoCents: number): CasoNuevo {
  const intentado = i.tipo === 'salida' ? i.depositoId : (i.registradoEnIntentoId ?? i.registradoEnPedidoId ?? i.venueId)
  return {
    category: CASO.SENTIDO_EN_CONFLICTO,
    key: llaveDeSentidoEnConflicto(e.tipo, e.fila.id, intentado, capturadoCents),
    venueId,
    amount: centsAPesos(capturadoCents),
    expectedState: {
      existente: {
        id: e.fila.id,
        tipo: e.tipo,
        venueId: e.tipo === 'abono' ? e.fila.venueId : e.venueId,
        importe: centsAPesos(e.fila.montoCents),
        ...(e.tipo === 'abono' ? { destino: e.fila.destino, aplicadoCents: e.fila.aplicadoCents } : { depositoId: e.fila.depositoId }),
      },
      venueId,
      motivo:
        'La misma clave SPEI se capturó como depósito recibido y como devolución: coteja en el banco a qué cuenta llegó (CEP) y corrige la captura equivocada',
    },
    observedState: {
      intentado: {
        tipo: i.tipo,
        importe: centsAPesos(capturadoCents),
        ...(i.tipo === 'salida'
          ? { depositoId: i.depositoId }
          : {
              venueId: i.venueId,
              registradoEnIntentoId: i.registradoEnIntentoId ?? null,
              registradoEnPedidoId: i.registradoEnPedidoId ?? null,
            }),
      },
      bancoEmisor: e.fila.bancoEmisor,
      banco: PARTICIPANTES_SPEI[e.fila.bancoEmisor] ?? null,
      fechaOperacion: e.fila.fechaOperacion.toISOString().slice(0, 10),
      clave: e.fila.clave,
    },
  }
}

/**
 * Codex C r4 #1: el destino que se le quiso dar a un abono. `id` es el aviso (PLAN), el pedido (PEDIDO_TERMINAL) o el aviso o pedido de
 * la devolución; `null` si la devolución no es de ninguno (entonces lo identifica su negocio).
 */
export interface DestinoIntentado {
  tipo: 'PLAN' | 'PEDIDO_TERMINAL' | 'DEVOLUCION'
  id: string | null
  venueId: string
}

/** A qué quedó ligado un abono con destino: lo mismo que `DestinoIntentado.id`. */
const ligadoA = (d: Pick<DepositoRecibido, 'destino' | 'intentoId' | 'terminalOrderId' | 'pedidoDeLaDevolucionId'>) =>
  d.destino === 'PEDIDO_TERMINAL' ? d.terminalOrderId : d.destino === 'DEVOLUCION' ? (d.intentoId ?? d.pedidoDeLaDevolucionId) : d.intentoId

/**
 * Codex C r4 #1: el abono ya tiene destino y se quiso usar para OTRO. Una de las dos capturas está mal (el dinero de uno pagó lo de otro).
 * El caso va al negocio del abono, donde quedó aplicado (quizá por error), por todo su importe, con las dos versiones.
 */
function destinoEnConflicto(d: DepositoRecibido, i: DestinoIntentado): CasoNuevo {
  return {
    category: CASO.DESTINO_EN_CONFLICTO,
    key: llaveDeDestinoEnConflicto(d.id, i.id ?? i.venueId),
    venueId: d.venueId,
    amount: centsAPesos(d.montoCents),
    expectedState: {
      abono: {
        id: d.id,
        destino: d.destino,
        ligadoA: ligadoA(d),
        venueId: d.venueId,
        importe: centsAPesos(d.montoCents),
        aplicadoCents: d.aplicadoCents,
      },
      venueId: d.venueId,
      motivo:
        'El mismo depósito se quiso usar para dos cosas: coteja en el banco de quién es la transferencia y, si la primera fue un error, corrige la captura',
    },
    observedState: {
      intentado: { tipo: i.tipo, id: i.id, venueId: i.venueId },
      bancoEmisor: d.bancoEmisor,
      banco: PARTICIPANTES_SPEI[d.bancoEmisor] ?? null,
      fechaOperacion: d.fechaOperacion.toISOString().slice(0, 10),
      clave: d.clave,
    },
  }
}

/**
 * Corre la transacción y, si salió con un `ConflictoConCaso`, abre su caso (ya revertida) y lo vuelve a lanzar. Conserva su nombre
 * de r1, pero no sólo cubre el otro importe: también la salida capturada en otra devolución (Codex C r2 #1) y la llave capturada en
 * el otro sentido, abono contra salida (Codex C r3 #3), y el abono que ya tiene destino y se quiso usar para otro (Codex C r4 #1).
 * Todo llamador de `registrarAbono`, `registrarSalida`, `darDestino` y `porQueNoSePuede` con lo intentado pasa por aquí.
 *
 * Codex C r3 #4: si el caso no se guarda, `logger.error` y un 503 `CASO_NO_GUARDADO` para que lo intenten otra vez, nunca el 409
 * sin caso (la discrepancia que ya cotejó el founder quedaría sólo en el log). Al reintentar, la misma captura vuelve a chocar y
 * vuelve a abrir el caso: su llave lo hace idempotente.
 */
export async function conCasoSiElImporteNoCuadra<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    if (!(e instanceof ConflictoConCaso)) throw e
    try {
      await abrirCasos(prisma, [e.caso])
    } catch (error) {
      logger.error('SPEI en conflicto: no se pudo abrir su caso de dinero', { key: e.caso.key, venueId: e.caso.venueId, error })
      throw new ServiceUnavailableError(TEXTO.CASO_NO_GUARDADO, 'CASO_NO_GUARDADO')
    }
    throw e
  }
}

/** La cuenta de Avoqado de donde salen las devoluciones (r13 #3); un valor que no es un código del CEP cuenta como faltante. */
export function bancoDeAvoqado(): string | null {
  const v = env.SPEI_BANCO_DE_AVOQADO?.trim()
  return v && BANCO.test(v) ? v : null
}

function exigirBancoDeAvoqado(): void {
  if (!bancoDeAvoqado()) throw new ServiceUnavailableError(TEXTO.FALTA_BANCO, 'FALTA_BANCO_DE_AVOQADO')
}

// ─── El estreno (Astra 4, opción C) ───────────────────────────────────────────────────────────────────────────────────────

export async function registroEstrenado(db: Db = prisma): Promise<{ estrenadoEn: Date } | null> {
  return db.estrenoDelRegistroSpei.findUnique({ where: { id: 1 }, select: { estrenadoEn: true } })
}

async function exigirEstreno(db: Db): Promise<void> {
  if (!(await registroEstrenado(db))) throw new ConflictError(TEXTO.SIN_ESTRENO, 'REGISTRO_SIN_ESTRENO')
}

/**
 * En la transacción que activa la primera v2: frena las escrituras de pedidos hasta el commit, exige cero pedidos SPEI (los de antes
 * se migran aparte) y deja la marca. Si la marca ya existe, no hace nada más (publicar otra v2 no vuelve a estrenar). Sin la
 * corrección de capturas (`CORREGIR_CAPTURAS_SPEI_LISTO`), 409 `FALTA_CORREGIR_CAPTURAS` antes del candado.
 */
export async function estrenarRegistroDeDepositos(tx: Tx, staffId: string | null): Promise<void> {
  if (await registroEstrenado(tx)) return
  // Codex C r3 #2 y #3 (Astra): sin «Corregir captura» ni la conciliación contra el banco, no se estrena (409, sin escribir).
  if (!CORREGIR_CAPTURAS_SPEI_LISTO) throw new ConflictError(TEXTO.FALTA_CORREGIR_CAPTURAS, 'FALTA_CORREGIR_CAPTURAS')
  await tx.$executeRawUnsafe('LOCK TABLE "TerminalOrder" IN SHARE ROW EXCLUSIVE MODE')
  if (await registroEstrenado(tx)) return
  const pedidosSpei = await tx.terminalOrder.count({ where: { paymentMethod: 'SPEI' } })
  if (pedidosSpei > 0)
    throw new ConflictError(
      `Hay ${pedidosSpei} ${pedidosSpei === 1 ? 'pedido' : 'pedidos'} de terminal por transferencia: el estreno espera su migración`,
      'PEDIDOS_SPEI_ANTES_DEL_ESTRENO',
      { pedidos: pedidosSpei },
    )
  await tx.$executeRaw`INSERT INTO "EstrenoDelRegistroSpei" ("id", "estrenadoEn", "estrenadoPorId")
    VALUES (1, (now() AT TIME ZONE 'utc'), ${staffId}) ON CONFLICT ("id") DO NOTHING`
}

/**
 * Codex C r1 #3: una llave SPEI (banco emisor + fecha + clave) es de un abono (`DepositoRecibido`) o de una salida (`SalidaBancaria`),
 * nunca de los dos. Las dos tablas tienen su propia llave única y ninguna ve a la otra, así que los TRES escritores de una llave toman
 * este candado antes de mirar la otra tabla: el segundo espera al primero y ve lo que escribió.
 *
 * Orden: el candado de la llave va antes que cualquier fila de depósito. `registrarSalida` lo toma antes del `FOR UPDATE` del
 * depósito que devuelve, `registrarAbono` antes de su `createMany` y `corregirAbono` (Codex C r2 #2, la llave nueva) antes de leer o
 * escribir la fila que corrige. Ninguno toma un candado de llave teniendo ya una fila de depósito, así que entre ellos no hay ciclo.
 * Con «Confirmar» tampoco: sólo su primera transacción (`registrarElAbonoDelAviso`) pide el candado, con el aviso tomado y sólo si el
 * aviso sigue AVISADO; `registrarSalida` sólo toca un aviso EN_DEVOLUCION (`avisoADevuelto`, el del depósito que devuelve), que no es
 * ése, y `corregirAbono` no toca avisos. La transacción principal de «Confirmar» nunca pide el candado. Lo mismo con el pedido de
 * terminal: ni `registrarSalida` ni `corregirAbono` tocan pedidos.
 */
async function candadoDeLaLlaveSpei(tx: Tx, llave: { bancoEmisor: string; fechaOperacion: Date; clave: string }): Promise<void> {
  const texto = `spei-llave:${llave.bancoEmisor}:${llave.fechaOperacion.toISOString().slice(0, 10)}:${llave.clave}`
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${texto}, 0))::text`
}

// ─── Paso 1: registrar el abono ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Crea el abono `SIN_APLICAR` o encuentra el de esa llave (dos capturas a la vez dejan uno). Con otro importe, 409 sin escribir; con
 * el mismo, lo devuelve tenga o no destino: quien llama decide. Si la llave ya es una salida, 409 `ABONO_ES_UNA_SALIDA` con su caso
 * `SPEI_SENTIDO_EN_CONFLICTO` en el negocio de esta captura (Codex C r3 #3). Si el que ya existe es de este negocio, sigue sin destino y no está
 * ligado a ningún aviso ni pedido, lo liga al de esta captura (r15 NB) y lo deja en la bitácora (`DEPOSITO_SPEI_LIGADO`, Codex C r1 #6).
 */
export async function registrarAbono(
  tx: Tx,
  d: DepositoNormalizado,
  r: Quien & { registradoEnIntentoId?: string; registradoEnPedidoId?: string },
): Promise<DepositoRecibido> {
  await exigirEstreno(tx)
  const llave = { bancoEmisor: d.bancoEmisor, fechaOperacion: d.fechaOperacion, clave: d.clave }
  await candadoDeLaLlaveSpei(tx, llave)
  const salida = await tx.salidaBancaria.findUnique({ where: { bancoEmisor_fechaOperacion_clave: llave } })
  if (salida) {
    // Codex C r3 #3: 409 con su caso en el negocio de esta captura; la transacción se revierte y el caso lo abre el envoltorio.
    const ligado = await tx.depositoRecibido.findUnique({ where: { id: salida.depositoId }, select: { venueId: true } })
    throw new ConflictoConCaso(
      TEXTO.ABONO_ES_UNA_SALIDA,
      'ABONO_ES_UNA_SALIDA',
      sentidoEnConflicto(
        { tipo: 'salida', fila: salida, venueId: ligado?.venueId ?? null },
        {
          tipo: 'abono',
          venueId: r.venueId,
          registradoEnIntentoId: r.registradoEnIntentoId,
          registradoEnPedidoId: r.registradoEnPedidoId,
        },
        r.venueId,
        d.montoCents,
      ),
    )
  }
  const { count: creado } = await tx.depositoRecibido.createMany({
    data: [
      {
        ...llave,
        montoCents: d.montoCents,
        venueId: r.venueId,
        registradoPorId: r.staffId,
        registradoEnIntentoId: r.registradoEnIntentoId ?? null,
        registradoEnPedidoId: r.registradoEnPedidoId ?? null,
      },
    ],
    skipDuplicates: true,
  })
  const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { bancoEmisor_fechaOperacion_clave: llave } })
  if (abono.montoCents !== d.montoCents) throw abonoConOtroImporte(abono, d.montoCents)
  if (creado === 1) {
    await writeLegacyActivityAuditTx(tx, {
      staffId: r.staffId,
      venueId: r.venueId,
      action: 'DEPOSITO_SPEI_REGISTRADO',
      entity: 'DepositoRecibido',
      entityId: abono.id,
      data: {
        bancoEmisor: abono.bancoEmisor,
        fechaOperacion: abono.fechaOperacion.toISOString().slice(0, 10),
        clave: abono.clave,
        montoCents: abono.montoCents,
        registradoEnIntentoId: abono.registradoEnIntentoId,
        registradoEnPedidoId: abono.registradoEnPedidoId,
      },
    })
    return abono
  }

  const ligar = r.registradoEnIntentoId ?? r.registradoEnPedidoId
  if (
    ligar &&
    abono.venueId === r.venueId &&
    abono.destino === 'SIN_APLICAR' &&
    !abono.registradoEnIntentoId &&
    !abono.registradoEnPedidoId
  ) {
    const ligado = await tx.depositoRecibido.updateMany({
      where: { id: abono.id, destino: 'SIN_APLICAR', venueId: r.venueId, registradoEnIntentoId: null, registradoEnPedidoId: null },
      data: {
        registradoEnIntentoId: r.registradoEnIntentoId ?? null,
        registradoEnPedidoId: r.registradoEnPedidoId ?? null,
        revision: { increment: 1 },
      },
    })
    if (ligado.count === 1) {
      const fila = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: abono.id } })
      // Codex C r1 #6: quién lo ligó a este aviso o pedido, en la misma transacción.
      await writeLegacyActivityAuditTx(tx, {
        staffId: r.staffId,
        venueId: r.venueId,
        action: 'DEPOSITO_SPEI_LIGADO',
        entity: 'DepositoRecibido',
        entityId: fila.id,
        data: {
          bancoEmisor: fila.bancoEmisor,
          fechaOperacion: fila.fechaOperacion.toISOString().slice(0, 10),
          clave: fila.clave,
          montoCents: fila.montoCents,
          registradoEnIntentoId: fila.registradoEnIntentoId,
          registradoEnPedidoId: fila.registradoEnPedidoId,
          revision: fila.revision,
        },
      })
      return fila
    }
  }
  return abono
}

// ─── Por qué un abono ya no recibe destino ────────────────────────────────────────────────────────────────────────────────

const nombreDeSucursal = async (db: Db, venueId: string) =>
  db.venue.findUnique({ where: { id: venueId }, select: { name: true, timezone: true } })

/**
 * El destino ya tomado primero (r11 #6): aplicado, en devolución o devuelto. Luego, con `venueId`, si sigue sin destino en otro negocio
 * (r14 #3). `null` si sigue sin destino en este negocio (o sin `venueId`).
 *
 * Codex C r4 #1: con `intentado`, si ya tiene OTRO destino, el mismo 409 lleva su caso `SPEI_DESTINO_EN_CONFLICTO` (lo abre
 * `conCasoSiElImporteNoCuadra`). El mismo destino (respuesta perdida, doble clic) no abre caso. `corregirAbono` no lo pasa.
 *
 * Ajuste de r7: el MISMO aviso o pedido tampoco abre caso aunque cambie el tipo (Devolver y luego Confirmar el mismo aviso: dos
 * decisiones sobre el mismo dinero, no una captura equivocada). El caso queda sólo entre avisos, pedidos o negocios DISTINTOS.
 */
export async function porQueNoSePuede(
  db: Db,
  depositoId: string,
  venueId?: string,
  intentado?: DestinoIntentado,
): Promise<ConflictError | null> {
  const d = await db.depositoRecibido.findUnique({ where: { id: depositoId } })
  if (!d) throw new NotFoundError('No encontramos ese depósito')
  const mismoObjeto = !!intentado?.id && [d.intentoId, d.terminalOrderId, d.pedidoDeLaDevolucionId].includes(intentado.id)
  const otro =
    intentado && !mismoObjeto && (intentado.tipo !== d.destino || (intentado.id ?? intentado.venueId) !== (ligadoA(d) ?? d.venueId))
      ? intentado
      : null
  const conflicto = (texto: string, code: string) =>
    otro ? new ConflictoConCaso(texto, code, destinoEnConflicto(d, otro)) : new ConflictError(texto, code)
  if (d.destino === 'PLAN' || d.destino === 'PEDIDO_TERMINAL') {
    const v = await nombreDeSucursal(db, d.venueId)
    return conflicto(yaAplicado(v?.name ?? 'otra sucursal', fechaCorta(d.aplicadoEn ?? d.updatedAt, v?.timezone)), 'DEPOSITO_YA_APLICADO')
  }
  if (d.destino === 'DEVOLUCION')
    return pendienteDe(d) > 0 ? conflicto(TEXTO.EN_DEVOLUCION, 'DEPOSITO_EN_DEVOLUCION') : conflicto(TEXTO.DEVUELTO, 'DEPOSITO_DEVUELTO')
  if (venueId && d.venueId !== venueId) {
    const v = await nombreDeSucursal(db, d.venueId)
    return new ConflictError(enOtroNegocio(v?.name ?? 'otra sucursal'), 'DEPOSITO_EN_OTRO_NEGOCIO')
  }
  return null
}

// ─── Los casos de un abono ────────────────────────────────────────────────────────────────────────────────────────────────

/** Los casos abiertos de una categoría para este abono: la llave base y las de cada corrección (`<base>:<instante>`). */
const casosAbiertos = (tx: Tx, category: string, llaves: string[]) =>
  tx.moneyAnomaly.findMany({
    where: { category, resolvedAt: null, OR: llaves.flatMap(k => [{ stripeEventId: k }, { stripeEventId: { startsWith: `${k}:` } }]) },
    select: { id: true, amount: true, stripeEventId: true },
    orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }],
    take: 100,
  })

async function cerrarCasos(tx: Tx, ids: string[], kind: 'DEVUELTO' | 'EXPLICADO', texto: string): Promise<void> {
  if (ids.length === 0) return
  await tx.moneyAnomaly.updateMany({
    where: { id: { in: ids }, resolvedAt: null },
    data: { resolvedAt: new Date(), resolvedBy: 'SYSTEM', resolutionKind: kind, resolution: texto },
  })
}

const llavesDeLoQueSeDebe = (d: Pick<DepositoRecibido, 'id' | 'destino'>) =>
  d.destino === 'DEVOLUCION'
    ? { category: CASO.DEVOLUCION, llaves: [llaveDeDevolucion(d.id)] }
    : { category: CASO.SOBRANTE, llaves: [llaveDeSobrante(d.id), `sobrante:${d.id}`] }

/**
 * Lo devuelto baja la deuda: cierra (DEVUELTO) los casos que cubre, del más viejo al más nuevo, y deja el primero que no alcanza
 * abierto por lo que falta (r12 #2). Si ya no se debe nada, cierra todos.
 */
async function bajarLosCasosDeLaDeuda(tx: Tx, d: DepositoRecibido, devueltoCents: number, pendienteDespues: number): Promise<void> {
  const { category, llaves } = llavesDeLoQueSeDebe(d)
  const abiertos = await casosAbiertos(tx, category, llaves)
  const texto = 'Se guardó la transferencia de salida de la devolución'
  if (pendienteDespues === 0)
    return cerrarCasos(
      tx,
      abiertos.map(c => c.id),
      'DEVUELTO',
      texto,
    )
  let porCubrir = devueltoCents
  const cerrar: string[] = []
  for (const c of abiertos) {
    if (porCubrir <= 0) break
    const caso = c.amount ? Math.round(Number(c.amount) * 100) : 0
    if (caso <= porCubrir) {
      cerrar.push(c.id)
      porCubrir -= caso
    } else {
      await tx.moneyAnomaly.updateMany({ where: { id: c.id, resolvedAt: null }, data: { amount: centsAPesos(caso - porCubrir) } })
      porCubrir = 0
    }
  }
  await cerrarCasos(tx, cerrar, 'DEVUELTO', texto)
}

// ─── Paso 2: darle destino ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * El ÚNICO escritor del destino: un CAS de `SIN_APLICAR` a su destino con la revisión que se cotejó, sin cambiar su negocio. Cierra
 * el `SPEI_SIN_APLICAR` del abono; una `DEVOLUCION` abre `SPEI_DEVOLUCION` y queda tomada por quien la reserva; un `PLAN` con lo
 * aplicado menor que el monto abre `SPEI_SOBRANTE`. Si el abono ya tiene OTRO destino, su 409 lleva el caso `SPEI_DESTINO_EN_CONFLICTO`
 * (Codex C r4 #1): quien llama corre dentro de `conCasoSiElImporteNoCuadra`.
 *
 * Codex C r7 #2: el destino se revisa ANTES que la cuenta de salida, el motivo y el importe. Un abono ya usado para otro destino da su
 * 409 con caso aunque falte la cuenta de Avoqado (si no, el 503 lo escondía y nadie se enteraba del error de captura).
 */
export async function darDestino(tx: Tx, depositoId: string, revision: number, r: Quien, a: Destino): Promise<DepositoRecibido> {
  await exigirEstreno(tx)
  const actual = await tx.depositoRecibido.findUnique({ where: { id: depositoId } })
  if (!actual) throw new NotFoundError('No encontramos ese depósito')
  // Codex C r4 #1: con el destino intentado, otro destino ya tomado lleva su caso.
  const intentado: DestinoIntentado = {
    tipo: a.destino,
    id:
      a.destino === 'PLAN'
        ? a.intentoId
        : a.destino === 'PEDIDO_TERMINAL'
          ? a.terminalOrderId
          : (a.intentoId ?? a.pedidoDeLaDevolucionId ?? null),
    venueId: r.venueId,
  }
  // Lo viejo antes que el rango: quien trae otra revisión recarga (lo mismo que daría el CAS de abajo, que sigue mandando).
  if (actual.destino !== 'SIN_APLICAR' || actual.revision !== revision || actual.venueId !== r.venueId)
    throw (await porQueNoSePuede(tx, depositoId, r.venueId, intentado)) ?? new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
  if (a.destino === 'DEVOLUCION') {
    exigirBancoDeAvoqado()
    if (!a.motivo?.trim()) throw new BadRequestError('Escribe por qué se devuelve.', 'MOTIVO_REQUERIDO')
    if (a.intentoId && a.pedidoDeLaDevolucionId)
      throw new BadRequestError('Una devolución es de un aviso o de un pedido, no de los dos.', 'DEVOLUCION_DE_DOS')
  }
  if (a.destino === 'PLAN' && (!Number.isInteger(a.aplicadoCents) || a.aplicadoCents < 1 || a.aplicadoCents > actual.montoCents))
    throw new BadRequestError('Lo aplicado va de un centavo al importe del depósito.', 'APLICADO_FUERA_DE_RANGO')

  const ahora = new Date()
  const comun = { destino: a.destino, aplicadoEn: ahora, aplicadoPorId: r.staffId, revision: revision + 1 }
  const data: Prisma.DepositoRecibidoUncheckedUpdateManyInput =
    a.destino === 'PLAN'
      ? { ...comun, intentoId: a.intentoId, aplicadoCents: a.aplicadoCents, motivoDiferencia: a.motivoDiferencia?.trim() || null }
      : a.destino === 'PEDIDO_TERMINAL'
        ? { ...comun, terminalOrderId: a.terminalOrderId, aplicadoCents: actual.montoCents }
        : {
            ...comun,
            aplicadoCents: 0,
            motivo: a.motivo.trim(),
            intentoId: a.intentoId ?? null,
            pedidoDeLaDevolucionId: a.pedidoDeLaDevolucionId ?? null,
            // Fallo #9: reservar es tomarla (r11 #4).
            devolucionTomadaPor: r.staffId,
            devolucionTomadaEn: ahora,
          }

  let cambio: { count: number }
  try {
    cambio = await tx.depositoRecibido.updateMany({
      where: { id: depositoId, destino: 'SIN_APLICAR', revision, venueId: r.venueId },
      data,
    })
  } catch (e) {
    // El único parcial (un pedido se paga una vez) aborta la transacción: no se lee nada más.
    if (esP2002(e) && a.destino === 'PEDIDO_TERMINAL') throw new ConflictError(TEXTO.PEDIDO_YA_PAGADO, 'PEDIDO_YA_PAGADO')
    throw e
  }
  if (cambio.count === 0)
    throw (await porQueNoSePuede(tx, depositoId, r.venueId, intentado)) ?? new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')

  const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
  const sinAplicar = await casosAbiertos(tx, CASO.SIN_APLICAR, [llaveDeAbonoSinAplicar(depositoId)])
  await cerrarCasos(
    tx,
    sinAplicar.map(c => c.id),
    'EXPLICADO',
    `Recibió destino: ${a.destino}`,
  )

  const pendiente = pendienteDe(abono)
  const base = {
    depositoId,
    bancoEmisor: abono.bancoEmisor,
    clave: abono.clave,
    fechaOperacion: abono.fechaOperacion.toISOString().slice(0, 10),
  }
  if (a.destino === 'DEVOLUCION')
    await abrirCasos(tx, [
      {
        category: CASO.DEVOLUCION,
        key: llaveDeDevolucion(depositoId),
        venueId: abono.venueId,
        amount: centsAPesos(pendiente),
        expectedState: {
          ...base,
          venueId: abono.venueId,
          motivo: 'Devolver el depósito completo a quien lo transfirió y guardar la salida del banco',
        },
        observedState: { ...base, monto: centsAPesos(abono.montoCents), motivoDeLaDevolucion: abono.motivo, reservadaPor: r.staffId },
      },
    ])
  else if (a.destino === 'PLAN' && pendiente > 0)
    await abrirCasos(tx, [
      {
        category: CASO.SOBRANTE,
        key: llaveDeSobrante(depositoId),
        venueId: abono.venueId,
        amount: centsAPesos(pendiente),
        expectedState: { ...base, venueId: abono.venueId, motivo: 'Devolver el sobrante del pago o explicarlo por escrito' },
        observedState: {
          ...base,
          monto: centsAPesos(abono.montoCents),
          aplicado: centsAPesos(abono.aplicadoCents),
          intentoId: a.intentoId,
        },
      },
    ])

  await writeLegacyActivityAuditTx(tx, {
    staffId: r.staffId,
    venueId: abono.venueId,
    action: 'DEPOSITO_SPEI_APLICADO',
    entity: 'DepositoRecibido',
    entityId: depositoId,
    data: {
      destino: a.destino,
      terminalOrderId: abono.terminalOrderId,
      aplicadoCents: abono.aplicadoCents,
      pendienteCents: pendiente,
      revision: abono.revision,
    },
  })
  return abono
}

// ─── Acortar un PREPAGO pagado (Fallo #3): el único que baja lo aplicado ──────────────────────────────────────────────────

/**
 * Baja `aplicadoCents` de un abono `PLAN` con CAS y abre UN `SPEI_SOBRANTE` por esta corrección, con lo que bajó y la llave
 * `sobrante:<depositoId>:<instante>`. Nunca cambia el importe de un caso abierto. Si su sobrante ya se está devolviendo o ya se
 * resolvió (devuelto, explicado o tomado), 409 `PAGO_CON_SOBRANTE_EN_CURSO`. Lo usa `moverFinDelContratoLocal` (C6).
 */
export async function bajarLoAplicado(
  tx: Tx,
  depositoId: string,
  c: { bajaCents: number; staffId: string | null; instante: Date },
): Promise<DepositoRecibido> {
  if (!Number.isInteger(c.bajaCents) || c.bajaCents < 1) throw new BadRequestError('Lo que se acorta va en centavos, mayor que cero.')
  const cambio = await tx.depositoRecibido.updateMany({
    where: {
      id: depositoId,
      destino: 'PLAN',
      devueltoCents: 0,
      explicadoCents: 0,
      devolucionTomadaPor: null,
      aplicadoCents: { gte: c.bajaCents },
    },
    data: { aplicadoCents: { decrement: c.bajaCents }, revision: { increment: 1 } },
  })
  if (cambio.count === 0) throw new ConflictError(TEXTO.PAGO_CON_SOBRANTE_EN_CURSO, 'PAGO_CON_SOBRANTE_EN_CURSO')
  const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
  const base = {
    depositoId,
    bancoEmisor: abono.bancoEmisor,
    clave: abono.clave,
    fechaOperacion: abono.fechaOperacion.toISOString().slice(0, 10),
  }
  await abrirCasos(tx, [
    {
      category: CASO.SOBRANTE,
      key: llaveDeSobrantePorCorreccion(depositoId, c.instante),
      venueId: abono.venueId,
      amount: centsAPesos(c.bajaCents),
      expectedState: {
        ...base,
        venueId: abono.venueId,
        motivo: 'Se acortó un prepago pagado: devolver lo que ya no se aplica o explicarlo',
      },
      observedState: {
        ...base,
        bajaCents: c.bajaCents,
        aplicadoDespues: centsAPesos(abono.aplicadoCents),
        instante: c.instante.toISOString(),
      },
    },
  ])
  await writeLegacyActivityAuditTx(tx, {
    staffId: c.staffId,
    venueId: abono.venueId,
    action: 'DEPOSITO_SPEI_APLICADO_BAJO',
    entity: 'DepositoRecibido',
    entityId: depositoId,
    data: { bajaCents: c.bajaCents, aplicadoCents: abono.aplicadoCents, instante: c.instante.toISOString() },
  })
  return abono
}

// ─── Corregir un abono sin destino ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Error de captura, sólo mientras está `SIN_APLICAR`: CAS por revisión, con motivo y bitácora. Cambiar el negocio (r14 #3) suelta
 * dónde se registró. Su `SPEI_SIN_APLICAR` abierto nunca cambia de importe (Fallo #3): si cambian el importe o el negocio, se cierra
 * y nace uno por esta corrección con lo nuevo.
 */
export async function corregirAbono(
  depositoId: string,
  staffId: string,
  revision: number,
  d: DepositoNormalizado,
  motivo: string,
  venueId?: string,
): Promise<DepositoRecibido> {
  const porQue = motivo?.trim()
  if (!porQue) throw new BadRequestError('Escribe por qué se corrige.', 'MOTIVO_REQUERIDO')
  return prisma.$transaction(async tx => {
    await exigirEstreno(tx)
    // Codex C r2 #2: la llave NUEVA tampoco puede ser de una salida; el candado va antes que la fila (ver candadoDeLaLlaveSpei).
    const llave = { bancoEmisor: d.bancoEmisor, fechaOperacion: d.fechaOperacion, clave: d.clave }
    await candadoDeLaLlaveSpei(tx, llave)
    if (await tx.salidaBancaria.findUnique({ where: { bancoEmisor_fechaOperacion_clave: llave }, select: { id: true } }))
      throw new BadRequestError(TEXTO.ABONO_ES_UNA_SALIDA, 'ABONO_ES_UNA_SALIDA')
    const antes = await tx.depositoRecibido.findUnique({ where: { id: depositoId } })
    if (!antes) throw new NotFoundError('No encontramos ese depósito')
    if (antes.destino !== 'SIN_APLICAR') throw (await porQueNoSePuede(tx, depositoId)) ?? new ConflictError(TEXTO.CON_DESTINO)
    if (antes.revision !== revision) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    const otroNegocio = venueId && venueId !== antes.venueId ? venueId : null
    if (otroNegocio && !(await tx.venue.findUnique({ where: { id: otroNegocio }, select: { id: true } })))
      throw new NotFoundError('No encontramos esa sucursal')

    let cambio: { count: number }
    try {
      cambio = await tx.depositoRecibido.updateMany({
        where: { id: depositoId, destino: 'SIN_APLICAR', revision },
        data: {
          bancoEmisor: d.bancoEmisor,
          fechaOperacion: d.fechaOperacion,
          clave: d.clave,
          montoCents: d.montoCents,
          revision: revision + 1,
          ...(otroNegocio ? { venueId: otroNegocio, registradoEnIntentoId: null, registradoEnPedidoId: null } : {}),
        },
      })
    } catch (e) {
      if (esP2002(e)) throw new ConflictError(TEXTO.YA_REGISTRADO, 'DEPOSITO_YA_REGISTRADO')
      throw e
    }
    if (cambio.count === 0) throw (await porQueNoSePuede(tx, depositoId)) ?? new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    const despues = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })

    if (despues.montoCents !== antes.montoCents || despues.venueId !== antes.venueId) {
      const abiertos = await casosAbiertos(tx, CASO.SIN_APLICAR, [llaveDeAbonoSinAplicar(depositoId)])
      if (abiertos.length > 0) {
        await cerrarCasos(
          tx,
          abiertos.map(c => c.id),
          'EXPLICADO',
          `Corrigieron el abono: ${porQue}`,
        )
        await abrirCasos(tx, [casoDeAbonoSinAplicar(despues, `${llaveDeAbonoSinAplicar(depositoId)}:${new Date().toISOString()}`)])
      }
    }

    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId: despues.venueId,
      action: 'DEPOSITO_SPEI_CORREGIDO',
      entity: 'DepositoRecibido',
      entityId: depositoId,
      data: {
        motivo: porQue,
        antes: {
          bancoEmisor: antes.bancoEmisor,
          fechaOperacion: antes.fechaOperacion.toISOString().slice(0, 10),
          clave: antes.clave,
          montoCents: antes.montoCents,
          venueId: antes.venueId,
        },
        despues: {
          bancoEmisor: despues.bancoEmisor,
          fechaOperacion: despues.fechaOperacion.toISOString().slice(0, 10),
          clave: despues.clave,
          montoCents: despues.montoCents,
          venueId: despues.venueId,
        },
        revision: despues.revision,
      },
    })
    return despues
  })
}

/** El caso de un abono sin destino de más de 24 h (lo abre el detector; `corregirAbono` lo vuelve a abrir con lo nuevo). */
export function casoDeAbonoSinAplicar(
  d: Pick<
    DepositoRecibido,
    | 'id'
    | 'venueId'
    | 'montoCents'
    | 'bancoEmisor'
    | 'clave'
    | 'fechaOperacion'
    | 'createdAt'
    | 'registradoEnIntentoId'
    | 'registradoEnPedidoId'
  >,
  key = llaveDeAbonoSinAplicar(d.id),
) {
  return {
    category: CASO.SIN_APLICAR,
    key,
    venueId: d.venueId,
    amount: centsAPesos(d.montoCents),
    expectedState: {
      depositoId: d.id,
      venueId: d.venueId,
      motivo: 'Un abono SPEI comprobado en el banco lleva más de 24 h sin destino: aplícalo a lo que paga o devuélvelo',
    },
    observedState: {
      depositoId: d.id,
      bancoEmisor: d.bancoEmisor,
      banco: PARTICIPANTES_SPEI[d.bancoEmisor] ?? null,
      fechaOperacion: d.fechaOperacion.toISOString().slice(0, 10),
      clave: d.clave,
      monto: centsAPesos(d.montoCents),
      registrado: d.createdAt.toISOString(),
      registradoEnIntentoId: d.registradoEnIntentoId,
      registradoEnPedidoId: d.registradoEnPedidoId,
    },
  }
}

// ─── Lo pendiente: tomar la devolución, sus salidas o explicarlo ──────────────────────────────────────────────────────────

const nombreDe = async (db: Db, staffId: string) => {
  const s = await db.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } })
  return s ? `${s.firstName} ${s.lastName}`.trim() : 'otra persona'
}

/** «Devolver», antes de transferir (r11 #4): avisa quién va a transferir. La toma sólo avisa; no impide guardar una salida real. */
export async function tomarDevolucion(
  depositoId: string,
  staffId: string,
  revision: number,
): Promise<{ deposito: DepositoRecibido; yaEstaba: boolean }> {
  exigirBancoDeAvoqado()
  return prisma.$transaction(async tx => {
    const decidir = async (d: DepositoRecibido | null) => {
      if (!d) throw new NotFoundError('No encontramos ese depósito')
      if (d.devolucionTomadaPor === staffId) return { deposito: d, yaEstaba: true }
      if (d.devolucionTomadaPor) throw new ConflictError(devolucionTomada(await nombreDe(tx, d.devolucionTomadaPor)), 'DEVOLUCION_TOMADA')
      if (d.destino === 'SIN_APLICAR') throw new ConflictError(TEXTO.SIN_RESERVAR, 'DEVOLUCION_SIN_RESERVAR')
      if (pendienteDe(d) <= 0) throw new ConflictError(TEXTO.SIN_PENDIENTE, 'SIN_PENDIENTE')
      if (d.revision !== revision) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
      return null
    }
    const yaDecidido = await decidir(await tx.depositoRecibido.findUnique({ where: { id: depositoId } }))
    if (yaDecidido) return yaDecidido
    const ahora = new Date()
    const cambio = await tx.depositoRecibido.updateMany({
      where: { id: depositoId, revision, devolucionTomadaPor: null, destino: { not: 'SIN_APLICAR' } },
      data: { devolucionTomadaPor: staffId, devolucionTomadaEn: ahora, revision: revision + 1 },
    })
    if (cambio.count === 0) {
      // Otra persona (o yo, en otra pestaña) la tomó entre la lectura y el CAS: se dice quién; si no, cambió la revisión.
      const otraVez = await decidir(await tx.depositoRecibido.findUnique({ where: { id: depositoId } }))
      if (otraVez) return otraVez
      throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    }
    const deposito = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId: deposito.venueId,
      action: 'DEPOSITO_SPEI_DEVOLUCION_TOMADA',
      entity: 'DepositoRecibido',
      entityId: depositoId,
      data: { pendienteCents: pendienteDe(deposito), revision: deposito.revision },
    })
    return { deposito, yaEstaba: false }
  })
}

const EXTENSION: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }

/**
 * Una transferencia que salió del banco de Avoqado para devolver (r12 #2). Nunca se rechaza por importe ni por banco: hasta lo
 * pendiente suma a lo devuelto, lo que pase abre `SPEI_SALIDA_DE_MAS`, y un banco que no es el de Avoqado configurado abre
 * `SPEI_SALIDA_SIN_REVISAR`. La misma salida no cierra dos deudas (llave única): capturarla en otra devolución da 409 `SALIDA_YA_USADA`
 * con su caso `SPEI_SALIDA_EN_OTRA_DEVOLUCION` (Codex C r2 #1), y con la llave de un abono, 409 `SALIDA_ES_UN_ABONO` con su caso
 * `SPEI_SENTIDO_EN_CONFLICTO` en el negocio de ese abono (Codex C r3 #3). Cuando cubre todo lo pendiente de la devolución de un aviso, ese aviso
 * pasa de EN_DEVOLUCION a DEVUELTO en la misma transacción y, después del commit, la dueña recibe «Te devolvimos tu transferencia»
 * (C6-2): ese texto sólo sale con evidencia de todo.
 */
export async function registrarSalida(
  depositoId: string,
  staffId: string,
  salida: { deposito: DepositoCapturado; archivo?: { buffer: Buffer; mimeType: string } },
): Promise<{
  deposito: DepositoRecibido
  salida: SalidaBancaria
  yaEstaba: boolean
  deMasCents: number
  tomadaPor: string | null
  enRevision: boolean
}> {
  const s = normalizarDeposito(salida.deposito)
  const llave = { bancoEmisor: s.bancoEmisor, fechaOperacion: s.fechaOperacion, clave: s.clave }
  const banco = bancoDeAvoqado()
  const enRevision = banco !== s.bancoEmisor

  let archivoPath: string | null = null
  if (salida.archivo) {
    const ext = EXTENSION[salida.archivo.mimeType]
    if (!ext) throw new BadRequestError('La evidencia va en PDF, PNG, JPG o WEBP.', 'EVIDENCIA_INVALIDA')
    if (salida.archivo.buffer.length > 10 * 1024 * 1024) throw new BadRequestError('La evidencia pesa más de 10 MB.', 'EVIDENCIA_INVALIDA')
    // Ruta propia por subida (create-only): un intento que falla deja su archivo suelto, sin pisar ninguno.
    archivoPath = buildPrivateFilePath(`depositos/${depositoId}`, `salida-${cuid()}.${ext}`)
    await savePrivateFileAtPath(archivoPath, salida.archivo.buffer, salida.archivo.mimeType)
  }

  let avisoDevuelto = null as { id: string; venueId: string } | null
  try {
    const r = await conCasoSiElImporteNoCuadra(() =>
      prisma.$transaction(async tx => {
        await candadoDeLaLlaveSpei(tx, llave) // antes de la fila del depósito (ver el orden en candadoDeLaLlaveSpei)
        const [bloqueado] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "DepositoRecibido" WHERE id = ${depositoId} FOR UPDATE`
        if (!bloqueado) throw new NotFoundError('No encontramos ese depósito')
        const abono = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
        const tomadaPorOtro = async (d: DepositoRecibido) =>
          d.devolucionTomadaPor && d.devolucionTomadaPor !== staffId ? devolucionTomada(await nombreDe(tx, d.devolucionTomadaPor)) : null

        const previa = await tx.salidaBancaria.findUnique({ where: { bancoEmisor_fechaOperacion_clave: llave } })
        if (previa) {
          if (previa.depositoId !== depositoId) {
            const ligado = await tx.depositoRecibido.findUnique({ where: { id: previa.depositoId }, select: { venueId: true } })
            throw new ConflictoConCaso(
              TEXTO.SALIDA_YA_USADA,
              'SALIDA_YA_USADA',
              salidaEnOtraDevolucion(previa, ligado?.venueId ?? abono.venueId, depositoId, s.montoCents),
            )
          }
          if (previa.montoCents !== s.montoCents)
            throw new ConflictoConCaso(
              TEXTO.SALIDA_IMPORTE_DISTINTO,
              'SALIDA_IMPORTE_DISTINTO',
              importeDistinto('salida', previa, abono.venueId, s.montoCents),
            )
          return {
            deposito: abono,
            salida: previa,
            yaEstaba: true,
            deMasCents: previa.montoCents - previa.devueltoCents,
            tomadaPor: await tomadaPorOtro(abono),
            enRevision: banco !== previa.bancoEmisor,
          }
        }
        const abonoDeLaLlave = await tx.depositoRecibido.findUnique({ where: { bancoEmisor_fechaOperacion_clave: llave } })
        if (abonoDeLaLlave)
          // Codex C r3 #3: 409 con su caso en el negocio del abono que ya existe (el que pudo aplicarse con un ingreso que no existe).
          throw new ConflictoConCaso(
            TEXTO.SALIDA_ES_UN_ABONO,
            'SALIDA_ES_UN_ABONO',
            sentidoEnConflicto(
              { tipo: 'abono', fila: abonoDeLaLlave },
              { tipo: 'salida', depositoId },
              abonoDeLaLlave.venueId,
              s.montoCents,
            ),
          )
        if (abono.destino === 'SIN_APLICAR') throw new ConflictError(TEXTO.SIN_RESERVAR, 'DEVOLUCION_SIN_RESERVAR')

        const pendiente = pendienteDe(abono)
        const devuelto = Math.min(s.montoCents, pendiente)
        const deMas = s.montoCents - devuelto
        const fila = await tx.salidaBancaria.create({
          data: { ...llave, montoCents: s.montoCents, devueltoCents: devuelto, depositoId, archivoPath, registradoPorId: staffId },
        })
        const ahora = new Date()
        await tx.depositoRecibido.update({
          where: { id: depositoId },
          data: {
            devueltoCents: { increment: devuelto },
            revision: { increment: 1 },
            ...(abono.devolucionTomadaPor ? {} : { devolucionTomadaPor: staffId, devolucionTomadaEn: ahora }),
          },
        })
        const deposito = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
        if (devuelto > 0) await bajarLosCasosDeLaDeuda(tx, deposito, devuelto, pendienteDe(deposito))
        if (deposito.destino === 'DEVOLUCION' && deposito.intentoId && pendienteDe(deposito) === 0)
          avisoDevuelto = await avisoADevuelto(tx, deposito.intentoId, staffId, depositoId)

        const base = {
          depositoId,
          salidaId: fila.id,
          bancoEmisor: fila.bancoEmisor,
          banco: PARTICIPANTES_SPEI[fila.bancoEmisor] ?? null,
          clave: fila.clave,
          fechaOperacion: fila.fechaOperacion.toISOString().slice(0, 10),
          monto: centsAPesos(fila.montoCents),
        }
        const casos = []
        if (deMas > 0)
          casos.push({
            category: CASO.SALIDA_DE_MAS,
            key: llaveDeSalidaDeMas(fila.id),
            venueId: deposito.venueId,
            amount: centsAPesos(deMas),
            expectedState: {
              depositoId,
              venueId: deposito.venueId,
              motivo: 'Salió más de lo que se debía: que la dueña lo regrese o explicar que Avoqado lo absorbe',
            },
            observedState: { ...base, seDebian: centsAPesos(devuelto), deMas: centsAPesos(deMas) },
          })
        if (enRevision)
          casos.push({
            category: CASO.SALIDA_SIN_REVISAR,
            key: llaveDeSalidaSinRevisar(fila.id),
            venueId: deposito.venueId,
            amount: centsAPesos(fila.montoCents),
            expectedState: { depositoId, venueId: deposito.venueId, motivo: 'Cotejar la salida con el estado de cuenta de Avoqado' },
            observedState: { ...base, bancoDeAvoqadoConfigurado: banco },
          })
        await abrirCasos(tx, casos)

        await writeLegacyActivityAuditTx(tx, {
          staffId,
          venueId: deposito.venueId,
          action: 'DEPOSITO_SPEI_SALIDA_REGISTRADA',
          entity: 'DepositoRecibido',
          entityId: depositoId,
          data: {
            salidaId: fila.id,
            montoCents: fila.montoCents,
            devueltoCents: devuelto,
            deMasCents: deMas,
            enRevision,
            revision: deposito.revision,
          },
        })
        return { deposito, salida: fila, yaEstaba: false, deMasCents: deMas, tomadaPor: await tomadaPorOtro(abono), enRevision }
      }),
    )
    if (avisoDevuelto) await avisarDevuelto(avisoDevuelto)
    return r
  } catch (e) {
    // Dos a la vez con la misma salida en abonos distintos: la llave única decide.
    if (esP2002(e)) throw new ConflictError(TEXTO.SALIDA_YA_USADA, 'SALIDA_YA_USADA')
    throw e
  }
}

/** CAS de EN_DEVOLUCION a DEVUELTO, con su bitácora. Conserva quién y cuándo decidió devolver (`cerradoPorId`, `cerradoEn`). */
async function avisoADevuelto(
  tx: Tx,
  intentoId: string,
  staffId: string,
  depositoId: string,
): Promise<{ id: string; venueId: string } | null> {
  const paso = await tx.intentoDePago.updateMany({
    where: { id: intentoId, estado: 'EN_DEVOLUCION' },
    data: { estado: 'DEVUELTO', revision: { increment: 1 } },
  })
  if (!paso.count) return null
  const aviso = await tx.intentoDePago.findUnique({ where: { id: intentoId }, select: { id: true, venueId: true, folio: true } })
  if (!aviso) return null
  await writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId: aviso.venueId,
    action: 'PLAN_AVISO_DEVUELTO',
    entity: 'IntentoDePago',
    entityId: intentoId,
    data: { folio: aviso.folio, depositoId },
  })
  return { id: aviso.id, venueId: aviso.venueId }
}

/** «Te devolvimos tu transferencia», después del commit. Si falla, sólo el log: el aviso ya quedó DEVUELTO. */
async function avisarDevuelto(aviso: { id: string; venueId: string }): Promise<void> {
  const ctx = { venueId: aviso.venueId, intentoId: aviso.id }
  try {
    const [destino, venue] = await Promise.all([
      resolvePlanNotificationTarget(aviso.venueId),
      prisma.venue.findUnique({ where: { id: aviso.venueId }, select: { slug: true } }),
    ])
    if (!destino.email) {
      logger.warn('depósitos: no hay a quién mandarle «Te devolvimos tu transferencia»', ctx)
      return
    }
    const salio = await emailService.sendTransferenciaDevueltaEmail(destino.email, {
      venueName: destino.venueName,
      billingUrl: billingPageUrl(venue?.slug),
      idempotencyKey: `devuelto-${aviso.id}`,
    })
    if (!salio) logger.warn('depósitos: no salió «Te devolvimos tu transferencia» (la salida ya quedó)', ctx)
  } catch (e) {
    logger.error('depósitos: no salió «Te devolvimos tu transferencia» (la salida ya quedó)', {
      ...ctx,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

/** El sobrante de un `PLAN` que no se devuelve (r11 #2): pasa a `explicadoCents`, con su motivo; `aplicadoCents` no cambia. */
export async function explicarSobrante(depositoId: string, staffId: string, revision: number, motivo: string): Promise<DepositoRecibido> {
  const porQue = motivo?.trim()
  if (!porQue) throw new BadRequestError('Escribe por qué no se devuelve el sobrante.', 'MOTIVO_REQUERIDO')
  return prisma.$transaction(async tx => {
    const d = await tx.depositoRecibido.findUnique({ where: { id: depositoId } })
    if (!d) throw new NotFoundError('No encontramos ese depósito')
    if (d.devolucionTomadaPor && d.devolucionTomadaPor !== staffId)
      throw new ConflictError(devolucionTomada(await nombreDe(tx, d.devolucionTomadaPor)), 'DEVOLUCION_TOMADA')
    const pendiente = pendienteDe(d)
    if (d.destino !== 'PLAN' || d.explicadoCents > 0 || pendiente <= 0) throw new ConflictError(TEXTO.SIN_PENDIENTE, 'SIN_PENDIENTE')
    const cambio = await tx.depositoRecibido.updateMany({
      where: {
        id: depositoId,
        destino: 'PLAN',
        revision,
        explicadoCents: 0,
        OR: [{ devolucionTomadaPor: null }, { devolucionTomadaPor: staffId }],
      },
      data: { explicadoCents: pendiente, motivoDiferencia: porQue, revision: revision + 1 },
    })
    if (cambio.count === 0) throw new ConflictError(TEXTO.ABONO_CAMBIO, 'ABONO_CAMBIO')
    const deposito = await tx.depositoRecibido.findUniqueOrThrow({ where: { id: depositoId } })
    const { category, llaves } = llavesDeLoQueSeDebe(deposito)
    await cerrarCasos(
      tx,
      (await casosAbiertos(tx, category, llaves)).map(c => c.id),
      'EXPLICADO',
      porQue,
    )
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId: deposito.venueId,
      action: 'DEPOSITO_SPEI_SOBRANTE_EXPLICADO',
      entity: 'DepositoRecibido',
      entityId: depositoId,
      data: { explicadoCents: pendiente, motivo: porQue, revision: deposito.revision },
    })
    return deposito
  })
}

// ─── Devolver un depósito que no viene de un aviso (el de un pedido, o uno que juntó plan y terminal) ─────────────────────

/**
 * Registra el abono (si no estaba) en su transacción y, en otra, `darDestino` DEVOLUCION con la revisión registrada. Sin la cuenta de
 * Avoqado, el abono queda registrado `SIN_APLICAR` (su caso a las 24 h) y el 503 `FALTA_BANCO_DE_AVOQADO` lo da `darDestino`, como en
 * «Devolver» de un aviso (r13 #3). Sin motivo, igual: queda registrado y `darDestino` da `MOTIVO_REQUERIDO` (Codex C r7 #2).
 */
export async function devolverDeposito(
  i: { deposito: DepositoNormalizado; venueId: string; motivo: string; pedidoDeLaDevolucionId?: string },
  staffId: string,
): Promise<DepositoRecibido> {
  // Codex C r7 #2: el motivo lo exige `darDestino` después de revisar el destino (un abono usado en otro lado abre su caso igual).
  const quien = { venueId: i.venueId, staffId }
  if (i.pedidoDeLaDevolucionId) {
    const pedido = await prisma.terminalOrder.findUnique({ where: { id: i.pedidoDeLaDevolucionId }, select: { venueId: true } })
    if (!pedido || pedido.venueId !== i.venueId) throw new NotFoundError('Pedido no encontrado')
  }
  const abono = await conCasoSiElImporteNoCuadra(() =>
    prisma.$transaction(tx => registrarAbono(tx, i.deposito, { ...quien, registradoEnPedidoId: i.pedidoDeLaDevolucionId })),
  )
  // Codex C r4 #1: si el abono ya tiene otro destino, su caso se abre con la transacción ya revertida.
  return conCasoSiElImporteNoCuadra(() =>
    prisma.$transaction(tx =>
      darDestino(tx, abono.id, abono.revision, quien, {
        destino: 'DEVOLUCION',
        motivo: i.motivo,
        pedidoDeLaDevolucionId: i.pedidoDeLaDevolucionId,
      }),
    ),
  )
}
