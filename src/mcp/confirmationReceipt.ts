/**
 * Una confirmación del asistente se aplica UNA vez (hz:39ee10e9:D4).
 *
 * La firma de la vista previa dura 10 minutos y no se gasta: si la respuesta se perdía y el asistente repetía la misma confirmación,
 * «suma 10 al stock» dejaba +20. Aquí la confirmación se aparta en la base ANTES de aplicar (restricción única sobre su huella) y su
 * respuesta se guarda al terminar; repetirla contesta lo guardado. No hay camino que la libere: inicia a lo más una vez, también si el
 * proceso murió a la mitad, y para intentarlo de nuevo se pide otra vista previa.
 *
 * Las herramientas que confirman con su propia llave no pasan por aquí (ver `LLAVES_PROPIAS` en catalog.ts).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto'
import jwt from 'jsonwebtoken'
import logger from '@/config/logger'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { pendingCancellation, runWithoutCancellation } from '@/utils/requestCancellation'
import { looksInternal } from './errors'
import { isUserFacingError } from './instrument'
import { text } from './respond'
import type { McpScope } from './scope'

/** Pasado este tiempo sin respuesta guardada, ya no se dice «se está aplicando» sino «no se sabe si quedó». */
const EN_CURSO_MS = 2 * 60_000
/** Cuánto atrás avisa una vista previa nueva que ese mismo cambio ya se confirmó. */
const AVISO_MS = 12 * 3_600_000
const TOPE_DE_RESPUESTA = 64 * 1024

/**
 * Sin aviso de «ya se hizo»: las existencias tendrán su propia pregunta en el servicio (el último movimiento que se vio), que también cubre
 * lo capturado en el panel. Dos avisos distintos confundirían.
 */
const PREGUNTAN_EN_SU_SERVICIO = new Set(['adjust_stock', 'adjust_raw_material_stock'])

type Resultado = {
  content?: Array<{ type?: string; text?: string }>
  isError?: boolean
  structuredContent?: { status: string; data: unknown }
}

const huellaDe = (token: string) => createHash('sha256').update(token).digest('hex')

/**
 * Lo que se pidió, para reconocer el mismo cambio en una vista previa nueva. Sale de los argumentos del asistente, sin las versiones ni las
 * existencias que se VIERON: ésas cambian justo porque el cambio ya se aplicó. Viaja firmada en la confirmación.
 */
export function huellaDelCambio(scope: McpScope, tool: string, pedido: Record<string, unknown>): string {
  const sinLoVisto = Object.fromEntries(Object.entries(pedido).filter(([k]) => !/^(expected|lastSeen)/.test(k)))
  return operationHash([scope.activeOrg, scope.staffId, tool, sinLoVisto])
}

/**
 * La respuesta se guarda cifrada con una llave que sale de la propia confirmación, de la que la base sólo tiene la huella: la lee quien la
 * presente otra vez y nadie más (algunas traen datos de clientes o ligas de acceso).
 */
const llaveDe = (token: string) => createHash('sha256').update(`respuesta:${token}`).digest()

function cifrar(token: string, resultado: Resultado): Buffer | null {
  const claro = Buffer.from(JSON.stringify({ content: resultado.content, isError: resultado.isError }))
  if (claro.length > TOPE_DE_RESPUESTA) return null
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', llaveDe(token), iv)
  const cifrado = Buffer.concat([c.update(claro), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), cifrado])
}

function descifrar(token: string, guardado: Uint8Array): Resultado | null {
  try {
    const b = Buffer.from(guardado)
    const d = createDecipheriv('aes-256-gcm', llaveDe(token), b.subarray(0, 12))
    d.setAuthTag(b.subarray(12, 28))
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString())
  } catch {
    return null
  }
}

/**
 * Aparta la confirmación y aplica, o contesta cómo terminó la primera vez. `null`: ya venció y nunca se confirmó (nada que contestar).
 * El recibo es contabilidad, no trabajo de la herramienta: va fuera del freno de lecturas, para no contar como su primera escritura.
 */
export async function aplicarUnaVez(
  { token, scope, tool, vigente }: { token: string; scope: McpScope; tool: string; vigente: boolean },
  aplicar: () => Promise<Resultado>,
): Promise<Resultado | null> {
  const deQuien = { tokenHash: huellaDe(token), staffId: scope.staffId, orgId: scope.activeOrg }
  if (vigente) {
    // La firma ya se revisó. Una confirmación de antes de publicar esto no trae `cambio`: se aplica igual, sólo que ninguna vista previa la avisa.
    const { cambio } = jwt.decode(token) as jwt.JwtPayload
    const { count } = await runWithoutCancellation(() =>
      prisma.mcpConfirmationReceipt.createMany({
        data: [{ ...deQuien, toolName: tool, changeHash: cambio ?? '' }],
        skipDuplicates: true,
      }),
    )
    if (count === 1) return aplicarYGuardar(token, tool, aplicar)
  }
  const recibo = await runWithoutCancellation(() => prisma.mcpConfirmationReceipt.findFirst({ where: deQuien }))
  return recibo && contestar(token, recibo)
}

async function aplicarYGuardar(token: string, tool: string, aplicar: () => Promise<Resultado>): Promise<Resultado> {
  // Lo que ya se aplicó nunca se vuelve un error por no poder guardar su recibo: se queda «en curso» y al repetir dirá «no se sabe».
  const guardar = async (outcome: 'ok' | 'error' | 'threw', resultado: Resultado | null) => {
    try {
      const response = resultado && cifrar(token, resultado)
      await runWithoutCancellation(() =>
        prisma.mcpConfirmationReceipt.update({
          where: { tokenHash: huellaDe(token) },
          data: { outcome, response: response && new Uint8Array(response) },
        }),
      )
    } catch (err) {
      logger.error('mcp.confirmation receipt not saved', { mcp: true, tool, outcome, error: (err as Error).message })
    }
  }
  let resultado: Resultado
  try {
    resultado = await aplicar()
    const cortada = pendingCancellation()
    if (cortada) throw cortada
  } catch (err) {
    // Un motivo escrito para la persona (permiso, plan, la petición se cortó antes de escribir) es una respuesta; lo demás es una duda.
    if (isUserFacingError(err)) await guardar('error', { ...text({ ok: false, error: (err as Error).message }), isError: true })
    else await guardar('threw', null)
    throw err
  }
  const error = (resultado.structuredContent?.data as { error?: unknown } | null)?.error
  if (resultado.structuredContent?.status === 'success') await guardar('ok', resultado)
  else if (typeof error === 'string' && looksInternal(error)) await guardar('threw', null)
  else await guardar('error', resultado)
  return resultado
}

function contestar(
  token: string,
  { outcome, response, createdAt }: { outcome: string | null; response: Uint8Array | null; createdAt: Date },
): Resultado {
  const guardada = response && descifrar(token, response)
  if (outcome === 'ok') {
    const avisoDeRepeticion = 'Esta confirmación ya estaba hecha: no se aplicó otra vez.'
    if (guardada) return conAviso(guardada, avisoDeRepeticion)
    return text({ ok: true, alreadyConfirmed: true, avisoDeRepeticion: `${avisoDeRepeticion} Consulta cómo quedó antes de pedir otra.` })
  }
  if (outcome === 'error') {
    // El motivo es de AQUEL intento, no de cómo está hoy. No se dice «no se hizo nada»: alguna guarda una parte y lo cuenta en su motivo.
    const { error, message, question } = datosDe(guardada)
    const motivo = [error, message, question].find(m => typeof m === 'string')
    return text({
      ok: false,
      alreadyConfirmed: true,
      error:
        'Esta confirmación ya se intentó, no se completó y no se intentó otra vez.' +
        (motivo ? ` El motivo en ese intento fue: «${motivo}»` : '') +
        ' Si ya cambió, pide otra vista previa.',
    })
  }
  if (outcome === null && Date.now() - createdAt.getTime() < EN_CURSO_MS) {
    return text({
      ok: false,
      inProgress: true,
      error:
        'Esta confirmación se está aplicando en este momento. Espera unos segundos y repite esta misma confirmación para ver cómo quedó: no se aplica dos veces.',
    })
  }
  return text({
    ok: false,
    outcomeUnknown: true,
    error:
      'No se sabe si este cambio quedó. Revísalo antes de pedir otra vista previa: esta confirmación no se vuelve a aplicar y pedir otra podría repetirlo.',
  })
}

/** Los campos de una respuesta guardada; un texto suelto va tal cual en `message`. */
function datosDe(guardada: Resultado | null): Record<string, unknown> {
  const crudo = guardada?.content?.[0]?.text
  if (crudo === undefined) return {}
  try {
    const data = JSON.parse(crudo)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {
    /* texto suelto */
  }
  return { message: crudo }
}

function conAviso(guardada: Resultado, avisoDeRepeticion: string): Resultado {
  const [repetida] = text({ alreadyConfirmed: true, avisoDeRepeticion, ...datosDe(guardada) }).content
  return { ...guardada, content: [repetida, ...(guardada.content ?? []).slice(1)] }
}

/**
 * Quien perdió la respuesta puede pedir otra vista previa en vez de repetir: que la persona sepa que ese mismo cambio ya se confirmó. No
 * bloquea (puede querer hacerlo dos veces) y, si no se puede leer, no estorba.
 */
export async function avisoDeCambioRepetido(scope: McpScope, tool: string, cambio: string): Promise<string | null> {
  if (PREGUNTAN_EN_SU_SERVICIO.has(tool)) return null
  const anterior = await prisma.mcpConfirmationReceipt
    .findFirst({
      where: {
        changeHash: cambio,
        staffId: scope.staffId,
        orgId: scope.activeOrg,
        createdAt: { gte: new Date(Date.now() - AVISO_MS) },
        OR: [{ outcome: null }, { outcome: { in: ['ok', 'threw'] } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { outcome: true, createdAt: true },
    })
    .catch(() => null)
  if (!anterior) return null
  const min = Math.max(1, Math.round((Date.now() - anterior.createdAt.getTime()) / 60_000))
  const hace = min < 60 ? `${min} min` : `${Math.round(min / 60)} h`
  return anterior.outcome === 'ok'
    ? `Este mismo cambio ya se hizo hace ${hace} con el asistente. Díselo a la persona: sólo si quiere hacerlo OTRA vez se confirma de nuevo.`
    : `Este mismo cambio se confirmó hace ${hace} con el asistente y no se supo si quedó. Que la persona lo revise antes de confirmarlo otra vez.`
}
