/**
 * Una confirmación del asistente se aplica UNA vez (hz:39ee10e9:D4).
 *
 * La firma de la vista previa dura 10 minutos y no se gasta: si la respuesta se perdía y el asistente repetía la misma confirmación,
 * «suma 10 al stock» dejaba +20. Aquí la confirmación se aparta en la base ANTES de aplicar (restricción única sobre su huella) y su
 * respuesta se guarda al terminar; repetirla contesta lo guardado. No hay camino que la libere: inicia a lo más una vez, también si el
 * proceso murió a la mitad, y para intentarlo de nuevo se pide otra vista previa.
 *
 * 🔴 El recibo es historia, no el estado de hoy (Codex r2): la primera respuesta va ENTERA y aparte, en `primeraRespuesta`, con su
 * antigüedad. Entera, porque ahí van el folio, lo que faltó y las advertencias; aparte, porque «ACTIVE», «falta devolver» o «requiere
 * confirmación» eran ciertos entonces. Y por eso no opina: dice que ya se usó y qué contestó, nunca que «ya quedó hecho» (founder, 26-dic:
 * docs/audit/2026-12-26-confirmacion-del-asistente-una-vez/direccion.md del workspace). Una herramienta puede contestar `ok` sin hacer nada.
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

/** Campos con los que se ELIGE a quién va el cambio, o que la vista previa pone al encontrarlo: la misma ficha llega de las dos formas. */
const A_QUIEN = ['expectedCustomerId', 'purchaseId', 'staffVenueIds']

/** A quién iba, según la vista previa o, si no pudo decirlo, según lo que se eligió. `null`: no se sabe (Codex r4 #1 a #3). */
export function huellaDelDestino(pedido: Record<string, unknown>, vista: Record<string, unknown> | null): string | null {
  const destino = A_QUIEN.map(k => vista?.[k] ?? pedido[k] ?? null).map(v => (Array.isArray(v) ? [...v].sort() : v))
  return destino.some(v => v !== null) ? operationHash(destino) : null
}

/**
 * Lo que se pidió, para reconocer el mismo cambio en una vista previa nueva. Sale de los argumentos del asistente, sin lo que VIO o resolvió
 * la vista previa: eso cambia justo porque el cambio ya se aplicó. «ana» y « Ana » buscan lo mismo. Viaja firmada en la confirmación.
 * Son los datos que se escribieron, no a quién resolvieron: por eso el aviso dice «con estos mismos datos». A quién va, si se sabe, viaja
 * aparte en `huellaDelDestino`.
 */
export function huellaDelCambio(scope: McpScope, tool: string, pedido: Record<string, unknown>): string {
  const sinLoVisto = Object.fromEntries(
    Object.entries(pedido)
      .filter(([k]) => !/^(expected[A-Z]|resolved|lastSeen)/.test(k) && !A_QUIEN.includes(k))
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
  {
    token,
    scope,
    tool,
    vigente,
    filtrar,
  }: { token: string; scope: McpScope; tool: string; vigente: boolean; filtrar: (guardada: Resultado) => Resultado },
  aplicar: () => Promise<Resultado>,
): Promise<Resultado | null> {
  // La firma ya se revisó. Una de antes de publicar esto no trae `cambio` y pudo aplicarse sin dejar recibo: nunca se aplica, y vencida
  // tampoco pide otra como si nada (Codex r1 #1, r2 #7).
  const { cambio, destino } = jwt.decode(token) as jwt.JwtPayload
  if (!cambio) return noSeSabe()
  const deQuien = { tokenHash: huellaDe(token), staffId: scope.staffId, orgId: scope.activeOrg }
  if (vigente) {
    const { count } = await runWithoutCancellation(() =>
      prisma.mcpConfirmationReceipt.createMany({
        data: [{ ...deQuien, toolName: tool, changeHash: cambio, targetHash: destino ?? null }],
        skipDuplicates: true,
      }),
    )
    if (count === 1) return aplicarYGuardar(token, tool, aplicar)
  }
  const recibo = await runWithoutCancellation(() => prisma.mcpConfirmationReceipt.findFirst({ where: deQuien }))
  return recibo && contestar(token, recibo, filtrar)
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
  await guardar(resultado.structuredContent?.status === 'success' ? 'ok' : 'error', resultado)
  return resultado
}

const NO_SE_SABE =
  'No se sabe si este cambio quedó. Revísalo antes de pedir otra vista previa: esta confirmación no se vuelve a aplicar y pedir otra podría repetirlo.'
const noSeSabe = () => text({ ok: false, outcomeUnknown: true, error: NO_SE_SABE })

function contestar(
  token: string,
  { outcome, response, createdAt }: { outcome: string | null; response: Uint8Array | null; createdAt: Date },
  filtrar: (guardada: Resultado) => Resultado,
): Resultado {
  const guardada = response && descifrar(token, response)
  if (outcome === 'ok' || (outcome === 'error' && guardada)) {
    return text({
      ok: outcome === 'ok',
      alreadyConfirmed: true,
      avisoDeRepeticion:
        `Esta confirmación ya se usó hace ${haceCuanto(createdAt)}: no se aplicó otra vez. ` +
        (guardada
          ? 'Lo que contestó entonces va en primeraRespuesta: dice cómo salió aquella vez, no cómo está ahora. '
          : 'Entonces contestó que sí, pero el detalle no se guardó. ') +
        'Consulta cómo está hoy antes de decirle a la persona si quedó o qué falta, o de pedir otra vista previa.',
      ...(guardada ? { primeraRespuesta: datosDe(filtrar(guardada)) } : {}),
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
  return noSeSabe()
}

function haceCuanto(cuando: Date): string {
  const min = Math.max(1, Math.round((Date.now() - cuando.getTime()) / 60_000))
  if (min < 60) return `${min} min`
  return min < 48 * 60 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} días`
}

/** Lo que dijo la herramienta. El texto interno que traiga lo limpia `instrument.ts` sólo en el primer nivel: aquí, no se repite. */
function datosDe(guardada: Resultado): unknown {
  const crudo = guardada.content?.[0]?.text ?? ''
  try {
    const data = JSON.parse(crudo)
    if (typeof data?.error === 'string' && looksInternal(data.error)) return { ...data, error: 'Error interno de Avoqado.' }
    return data
  } catch {
    return crudo
  }
}

/**
 * Quien perdió la respuesta puede pedir otra vista previa en vez de repetir: que la persona sepa que eso mismo ya se confirmó. No
 * bloquea (puede querer hacerlo dos veces) y, si no se puede leer, lo dice (Codex r4 #5).
 */
export async function avisoDeCambioRepetido(scope: McpScope, cambio: string, destino: string | null): Promise<string | null> {
  let anterior: { outcome: string | null; createdAt: Date } | null
  try {
    anterior = await prisma.mcpConfirmationReceipt.findFirst({
      where: {
        changeHash: cambio,
        // Los mismos datos para OTRA ficha no son el mismo cambio; si de alguna de las dos no se sabe a quién iba, se avisa.
        ...(destino && { OR: [{ targetHash: null }, { targetHash: destino }] }),
        staffId: scope.staffId,
        orgId: scope.activeOrg,
        createdAt: { gte: new Date(Date.now() - AVISO_MS) },
      },
      orderBy: { createdAt: 'desc' },
      select: { outcome: true, createdAt: true },
    })
  } catch (err) {
    logger.warn('mcp.confirmation repeat check failed', { mcp: true, error: (err as Error).message })
    return 'No se pudo revisar si este mismo cambio ya se había confirmado con el asistente. Si la persona cree que ya lo pidió, que lo revise antes de confirmar.'
  }
  if (!anterior) return null
  const hace = haceCuanto(anterior.createdAt)
  if (anterior.outcome === 'ok')
    return `Un cambio pedido con estos mismos datos ya se confirmó hace ${hace} con el asistente. Díselo a la persona: sólo si quiere hacerlo OTRA vez se confirma de nuevo.`
  const comoQuedo = anterior.outcome === 'error' ? 'la respuesta no dijo que quedara' : 'no se supo si quedó'
  return `Un cambio pedido con estos mismos datos ya se intentó hace ${hace} con el asistente y ${comoQuedo}. Que la persona revise si quedó, o si quedó una parte, antes de confirmarlo otra vez.`
}
