/**
 * Una confirmación del asistente se aplica UNA vez (hz:39ee10e9:D4).
 *
 * La firma de la vista previa dura 10 minutos y no se gasta: si la respuesta se perdía y el asistente repetía la misma confirmación,
 * «suma 10 al stock» dejaba +20. Aquí la confirmación se aparta en la base ANTES de aplicar (restricción única sobre su huella) y su
 * respuesta se guarda al terminar; repetirla contesta lo guardado. No hay camino que la libere: inicia a lo más una vez, también si el
 * proceso murió a la mitad, y para intentarlo de nuevo se pide otra vista previa.
 *
 * Repetir contesta la primera respuesta ENTERA con un aviso encima, nunca un resumen: ahí van el folio, lo que faltó y las advertencias
 * que evitan hacerlo dos veces a mano (Codex r1 #4 y #5).
 *
 * Las herramientas que reconocen solas la repetición no pasan por aquí (ver `reconoceLaRepeticion` en catalog.ts).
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
const TOPE_DE_RESPUESTA = 512 * 1024 // cabe la lista de 500 códigos de `set_stock_by_code`

type Resultado = {
  content?: Array<{ type?: string; text?: string }>
  isError?: boolean
  structuredContent?: { status: string; data: unknown }
}

const huellaDe = (token: string) => createHash('sha256').update(token).digest('hex')

/**
 * Lo que se pidió, para reconocer el mismo cambio en una vista previa nueva. Sale de los argumentos del asistente, sin las versiones ni las
 * existencias que se VIERON: ésas cambian justo porque el cambio ya se aplicó. «ana» y « Ana » buscan lo mismo. Viaja firmada en la
 * confirmación. Son los datos que se escribieron, no a quién resolvieron: por eso el aviso dice «con estos mismos datos».
 */
export function huellaDelCambio(scope: McpScope, tool: string, pedido: Record<string, unknown>): string {
  const sinLoVisto = Object.fromEntries(
    Object.entries(pedido)
      .filter(([k]) => !/^(expected|lastSeen)/.test(k))
      .map(([k, v]) => [k, typeof v === 'string' ? v.trim().toLowerCase() : v]),
  )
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
    // La firma ya se revisó. Una de antes de publicar esto no trae `cambio` y pudo aplicarse sin dejar recibo: no se aplica (Codex r1 #1).
    const { cambio } = jwt.decode(token) as jwt.JwtPayload
    if (!cambio) return noSeSabe()
    const { count } = await runWithoutCancellation(() =>
      prisma.mcpConfirmationReceipt.createMany({
        data: [{ ...deQuien, toolName: tool, changeHash: cambio }],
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
  const { error, outcomeUnknown, status } = (resultado.structuredContent?.data ?? {}) as Record<string, unknown>
  // El texto interno que traiga lo limpia `instrument.ts` al contestar, igual que la primera vez.
  const enDuda = outcomeUnknown === true || status === 'timeout' || (typeof error === 'string' && looksInternal(error))
  if (enDuda) await guardar('threw', resultado)
  else await guardar(resultado.structuredContent?.status === 'success' ? 'ok' : 'error', resultado)
  return resultado
}

const NO_SE_SABE =
  'No se sabe si este cambio quedó. Revísalo antes de pedir otra vista previa: esta confirmación no se vuelve a aplicar y pedir otra podría repetirlo.'
const noSeSabe = () => text({ ok: false, outcomeUnknown: true, error: NO_SE_SABE })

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
  // No se dice «no se hizo nada»: alguna guarda una parte y lo cuenta en su respuesta.
  if (outcome === 'error') {
    const avisoDeRepeticion =
      'Esto es lo que contestó la primera vez; no se intentó otra vez. Revisa cómo está hoy antes de pedir otra vista previa.'
    return conAviso(guardada || text({ ok: false, error: 'Esta confirmación no se completó.' }), avisoDeRepeticion)
  }
  if (guardada) return conAviso(guardada, `${NO_SE_SABE} Esto es lo que contestó la primera vez.`, { outcomeUnknown: true })
  if (outcome === null && Date.now() - createdAt.getTime() < EN_CURSO_MS) {
    return text({
      ok: false,
      inProgress: true,
      error:
        'Esta confirmación se está aplicando en este momento. Espera unos segundos y repite esta misma confirmación para ver cómo quedó: no se aplica dos veces.',
    })
  }
  return noSeSabe()
}

/** Los campos de una respuesta guardada; un texto suelto va tal cual en `message`. */
function datosDe(guardada: Resultado): Record<string, unknown> {
  const crudo = guardada.content?.[0]?.text
  if (crudo === undefined) return {}
  try {
    const data = JSON.parse(crudo)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {
    /* texto suelto */
  }
  return { message: crudo }
}

function conAviso(guardada: Resultado, avisoDeRepeticion: string, extra: { outcomeUnknown?: true } = {}): Resultado {
  const [repetida] = text({ alreadyConfirmed: true, ...extra, avisoDeRepeticion, ...datosDe(guardada) }).content
  return { ...guardada, content: [repetida, ...(guardada.content ?? []).slice(1)] }
}

/**
 * Quien perdió la respuesta puede pedir otra vista previa en vez de repetir: que la persona sepa que eso mismo ya se confirmó. No
 * bloquea (puede querer hacerlo dos veces) y, si no se puede leer, no estorba.
 */
export async function avisoDeCambioRepetido(scope: McpScope, cambio: string): Promise<string | null> {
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
    ? `Un cambio pedido con estos mismos datos ya se confirmó hace ${hace} con el asistente. Díselo a la persona: sólo si quiere hacerlo OTRA vez se confirma de nuevo.`
    : `Un cambio pedido con estos mismos datos se confirmó hace ${hace} con el asistente y no se supo si quedó. Que la persona lo revise antes de confirmarlo otra vez.`
}
