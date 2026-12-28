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
import cuid from 'cuid'
import logger from '@/config/logger'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { conRecibo } from '@/utils/quedaHecho'
import { pendingCancellation, runWithoutCancellation } from '@/utils/requestCancellation'
import { loFirmado } from './confirmation'
import { looksInternal } from './errors'
import { isUserFacingError } from './instrument'
import { text } from './respond'
import type { McpScope } from './scope'

/** Pasado este tiempo sin respuesta guardada, ya no se pide esperar: «no se sabe si quedó». */
const EN_CURSO_MS = 2 * 60_000
/** Cuánto atrás avisa una vista previa nueva que ese mismo cambio ya se confirmó, y cuánto se reconoce lo creado sin confirmar. */
const AVISO_MS = 3_600_000
/** Más de lo que una petición puede tardar antes de buscar su recibo (fila, permisos, candado: `MCP_REQUEST_TIMEOUT_MS`): la hora es desde que LLEGA. */
const TARDA_EN_LLEGAR_MS = 45_000
const TOPE_DE_RESPUESTA = 512 * 1024 // cabe la lista de 500 códigos de `set_stock_by_code`

type Resultado = {
  content?: Array<{ type?: string; text?: string }>
  isError?: boolean
  structuredContent?: { status: string; data: unknown }
}

const huellaDe = (token: string) => createHash('sha256').update(token).digest('hex')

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
  // La firma ya se revisó. Una de antes de publicar esto no es de las que se aplican una vez y pudo aplicarse sin dejar recibo: nunca se aplica, y vencida
  // tampoco pide otra como si nada (Codex r1 #1, r2 #7).
  const firmado = loFirmado(token)
  if (!firmado) return noSeSabe()
  const deQuien = { tokenHash: huellaDe(token), staffId: scope.staffId, orgId: scope.activeOrg }
  if (vigente) {
    const { count } = await runWithoutCancellation(() =>
      prisma.mcpConfirmationReceipt.createMany({
        data: [{ ...deQuien, toolName: tool, changeHash: firmado.repite }],
        skipDuplicates: true,
      }),
    )
    if (count === 1) return aplicarYGuardar(token, tool, aplicar)
  }
  const recibo = await runWithoutCancellation(() => prisma.mcpConfirmationReceipt.findFirst({ where: deQuien }))
  return recibo && contestar(token, recibo, filtrar)
}

/** Con qué se guarda lo de una llave propia: la misma llave es el mismo renglón, con cualquier confirmación. */
export const huellaDeLlavePropia = (scope: McpScope, tool: string, llave: unknown) =>
  huellaDe(JSON.stringify(['llave', scope.staffId, scope.activeOrg, tool, llave]))

/**
 * La que reconoce la repetición por su propia llave no pasa por el recibo, pero pedir lo mismo con OTRA llave sí lo repite: ya que contestó,
 * se anota que se confirmó para que esa vista previa lo diga. No espera a la base ni guarda la respuesta: el aviso es una ayuda y nunca
 * retrasa ni frena lo que se pidió (Codex r9 #7). Si contestó que no se aplicó, no se anota (#9).
 */
export async function aplicarYAnotar(
  { huella, repite, scope, tool }: { huella: string; repite: string; scope: McpScope; tool: string },
  aplicar: () => Promise<Resultado>,
): Promise<Resultado> {
  const anotar = (outcome: Desenlace) => {
    if (outcome === 'error') return
    const data = [{ tokenHash: huella, staffId: scope.staffId, orgId: scope.activeOrg, toolName: tool, changeHash: repite, outcome }]
    void runWithoutCancellation(() => prisma.mcpConfirmationReceipt.createMany({ data, skipDuplicates: true })).catch(err =>
      logger.warn('mcp.confirmation own-key change not noted', { mcp: true, tool, error: (err as Error).message }),
    )
  }
  let resultado: Resultado
  try {
    resultado = await aplicar()
  } catch (err) {
    anotar(isUserFacingError(err) ? 'error' : 'threw')
    throw err
  }
  anotar(desenlaceDe(resultado))
  return resultado
}

type Desenlace = 'ok' | 'error' | 'unsure' | 'threw'
const desenlaceDe = (r: Resultado): Desenlace => (r.structuredContent?.status === 'success' ? 'ok' : enDuda(r) ? 'unsure' : 'error')

async function aplicarYGuardar(token: string, tool: string, aplicar: () => Promise<Resultado>): Promise<Resultado> {
  // Lo que ya se aplicó nunca se vuelve un error por no poder guardar su recibo: se queda «en curso» y al repetir dirá «no se sabe».
  const guardar = async (outcome: Desenlace, resultado: Resultado | null) => {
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
  await guardar(desenlaceDe(resultado), resultado)
  return resultado
}

/**
 * Lo que se crea SIN pedir confirmación se crea una vez (hz:39ee10e9:D5). No hay firma de dónde agarrarse: si se pierde la respuesta, el
 * asistente vuelve a llamar con los mismos datos. Se reconoce por quién lo pide, en qué herramienta y con TODOS sus datos, durante una hora.
 *
 * Manda lo ÚLTIMO que se creó con ese pedido: repetirlo no opina ni da por hecho que sea el mismo, contesta lo de esa vez y pregunta si
 * quiere OTRO, como en las existencias y los canjes («¿Es otro?»). Sólo crea uno más quien trae `otroIgual`, el id de ese último, que nadie
 * conoce sin haber visto la pregunta; cualquier otro id es una repetición. Se decide y se aparta bajo un candado por pedido.
 *
 * Si quedó lo dice la base, nunca el error (founder, 27-dic): el recibo se marca «hecho» en la misma transacción que crea (`quedaHecho`).
 * Uno sin marca no guardó nada y se cancela borrándolo: si estaba por terminar, el borrado lo espera y ya lo encuentra hecho; si llega
 * después, ya no encuentra su recibo y se deshace. Por eso repetir siempre es seguro y nunca hay que contestar «no se sabe».
 */
export async function crearUnaVez(
  {
    scope,
    tool,
    args,
    otroIgual,
    ofreceOtro,
    filtrar,
  }: {
    scope: McpScope
    tool: string
    args: Record<string, unknown>
    otroIgual?: string
    /** El MCP certificado no tiene ese campo: ahí, para otro igual se agrega un dato que lo distinga. */
    ofreceOtro: boolean
    filtrar: (guardada: Resultado) => Resultado
  },
  aplicar: () => Promise<Resultado>,
): Promise<Resultado> {
  const cambio = operationHash(['sin confirmar', scope.staffId, scope.activeOrg, tool, sinLoVacio({ ...args, confirm: null })])
  const changeHash = huellaDe(cambio) // sólo su huella: del `cambio` sale la llave con que se cifra la respuesta
  const tokenDe = (recibo: string) => operationHash([cambio, recibo])
  const id = cuid()
  const desde = new Date(Date.now() - AVISO_MS - TARDA_EN_LLEGAR_MS)
  const anterior = await runWithoutCancellation(() =>
    prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp-crear:${changeHash}`}, 0))::text`
      for (;;) {
        const ultimo = await tx.mcpConfirmationReceipt.findFirst({
          where: { changeHash, createdAt: { gte: desde } },
          orderBy: { createdAt: 'desc' },
        })
        if (!ultimo || ultimo.id === otroIgual) break
        if (ultimo.outcome || Date.now() - ultimo.createdAt.getTime() < EN_CURSO_MS) return ultimo
        await tx.mcpConfirmationReceipt.deleteMany({ where: { id: ultimo.id, outcome: null } }) // se quedó a medias: manda el anterior
      }
      await tx.mcpConfirmationReceipt.create({
        data: { id, tokenHash: huellaDe(tokenDe(id)), staffId: scope.staffId, orgId: scope.activeOrg, toolName: tool, changeHash },
      })
      return null
    }),
  )
  if (!anterior) return crearConRecibo(id, tokenDe(id), tool, aplicar)
  if (!anterior.outcome)
    return text({
      ok: false,
      outcomeUnknown: true,
      error:
        'Esto mismo se acaba de pedir y todavía no hay una respuesta guardada: puede seguir en curso. Espera unos segundos y pídelo igual para ver cómo quedó: no se hace dos veces.',
    })
  const guardada = anterior.response && descifrar(tokenDe(anterior.id), anterior.response)
  return text({
    ok: false,
    needsInput: true,
    yaSeHizo: true,
    ...(ofreceOtro ? { lastSeenCreationId: anterior.id } : {}),
    question:
      `Esto mismo ya se hizo con el asistente (la última vez, hace ${haceCuanto(anterior.createdAt)}) y no se repitió. ` +
      (guardada ? 'Lo que contestó esa última vez va en ultimaRespuesta. ' : 'El detalle de lo que contestó no se guardó: consúltalo. ') +
      'Si lo pediste otra vez porque no llegó la respuesta, casi seguro es ése; si ya se habían pedido varios iguales, revisa cuál. ' +
      'Si la persona quiere OTRO igual, pregúntale primero y ' +
      (ofreceOtro
        ? 'llama otra vez con este lastSeenCreationId.'
        : 'agrega un dato que lo distinga (el nombre, la descripción o una nota).'),
    ...(guardada ? { ultimaRespuesta: datosDe(filtrar(guardada)) } : {}),
  })
}

async function crearConRecibo(id: string, token: string, tool: string, aplicar: () => Promise<Resultado>): Promise<Resultado> {
  const recibos = prisma.mcpConfirmationReceipt
  const conLaBase = async <T>(hacer: () => Promise<T>) =>
    runWithoutCancellation(hacer).catch(err => {
      // Sin la base no se cancela ni se guarda la respuesta: el recibo se queda como está y al repetir se resuelve.
      logger.error('mcp.creation receipt not settled', { mcp: true, tool, error: (err as Error).message })
      return null
    })
  let resultado: Resultado
  let falla: unknown
  try {
    resultado = await conRecibo({ id, herramienta: tool }, aplicar)
    falla = pendingCancellation()
    if (!falla && resultado.structuredContent?.status === 'success') {
      const response = cifrar(token, resultado)
      const data = { outcome: 'ok', response: response && new Uint8Array(response) }
      await conLaBase(() => recibos.updateMany({ where: { id }, data }))
      return resultado
    }
  } catch (err) {
    falla = err
  }
  const quedo = await conLaBase(async () => {
    await recibos.deleteMany({ where: { id, outcome: null } })
    return recibos.findUnique({ where: { id } })
  })
  if (quedo) {
    logger.error('mcp.creation saved but its answer failed', { mcp: true, tool, error: String((falla as Error)?.message ?? falla) })
    return text({
      ok: true,
      aviso: 'Sí quedó guardado, pero algo falló al terminar y el detalle no llegó. No lo pidas otra vez: consúltalo.',
    })
  }
  if (falla) throw falla
  return resultado!
}

/**
 * Un dato vacío o un espacio de sobra no lo vuelve otro pedido, tampoco dentro de un renglón: al crear, estas herramientas los descartan
 * (Codex r1 #5, r2 #3, r3 #4, r4 #2). Si junta dos que sí eran distintos, sólo pregunta; al revés, duplicaría.
 */
function sinLoVacio(v: unknown): unknown {
  if (typeof v === 'string') return v.trim().replace(/\s+/g, ' ')
  if (Array.isArray(v)) return v.map(sinLoVacio)
  if (!v || typeof v !== 'object') return v
  return Object.fromEntries(
    Object.entries(v)
      .map(([k, x]) => [k, sinLoVacio(x)])
      .filter(([, x]) => x != null && x !== ''),
  )
}

const SIN_RESPUESTA = /fetch failed|socket hang up|network|timed? ?out|aborted/i
/** Contestó que no, pero pudo quedar: no hubo respuesta a tiempo o el error es interno (p. ej. la base se cortó al guardar). */
function enDuda(resultado: Resultado): boolean {
  const d = resultado.structuredContent?.data as { outcomeUnknown?: unknown; status?: unknown; error?: unknown } | null
  return (
    d?.outcomeUnknown === true ||
    d?.status === 'timeout' ||
    (typeof d?.error === 'string' && (looksInternal(d.error) || SIN_RESPUESTA.test(d.error)))
  )
}

const noSeSabe = (yaSeUso = '') =>
  text({
    ok: false,
    outcomeUnknown: true,
    error: `${yaSeUso}No se sabe si este cambio quedó. Revísalo antes de pedir otra vista previa: esta confirmación no se vuelve a aplicar y pedir otra podría repetirlo.`,
  })

function contestar(
  token: string,
  { outcome, response, createdAt }: { outcome: string | null; response: Uint8Array | null; createdAt: Date },
  filtrar: (guardada: Resultado) => Resultado,
): Resultado {
  const guardada = response && descifrar(token, response)
  if (outcome === 'ok' || (outcome && guardada)) {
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
      outcomeUnknown: true,
      error:
        'Esta confirmación ya se usó y todavía no hay una respuesta guardada: puede seguir en curso. Espera unos segundos y repite esta misma confirmación para ver qué contestó: no se aplica dos veces.',
    })
  }
  return noSeSabe('Esta confirmación ya se usó. ')
}

export function haceCuanto(cuando: Date): string {
  const min = Math.floor((Date.now() - cuando.getTime()) / 60_000)
  if (min < 1) return 'menos de 1 min'
  if (min < 60) return `${min} min`
  return min < 48 * 60 ? `${Math.floor(min / 60)} h` : `${Math.floor(min / 1440)} días`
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
 * Quien perdió la respuesta puede pedir otra vista previa en vez de repetir: que la persona sepa que eso mismo ya se confirmó. Es una
 * ayuda: no bloquea, no opina cómo quedó (Codex r5) y sólo sale donde repetir hace daño (`siSeRepite`). Si no se puede leer, lo dice.
 */
export async function avisoDeCambioRepetido(scope: McpScope, tool: string, repite: string, miHuella?: string): Promise<string | null> {
  try {
    const anterior = await prisma.mcpConfirmationReceipt.findFirst({
      where: {
        changeHash: repite,
        ...(miHuella ? { tokenHash: { not: miHuella } } : {}),
        toolName: tool,
        staffId: scope.staffId,
        orgId: scope.activeOrg,
        createdAt: { gte: new Date(Date.now() - AVISO_MS) },
        // Si contestó que no se aplicó, pedirlo otra vez es lo correcto: avisar ahí sólo frena.
        OR: [{ outcome: null }, { outcome: { not: 'error' } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    return (
      anterior &&
      `Un cambio igual ya se confirmó hace ${haceCuanto(anterior.createdAt)} con el asistente (el motivo o la nota pueden ser otros). Que la persona revise si es el mismo y cómo quedó, aunque sea una parte, antes de confirmarlo otra vez.`
    )
  } catch (err) {
    logger.warn('mcp.confirmation repeat check failed', { mcp: true, error: (err as Error).message })
    return 'No se pudo revisar si un cambio igual ya se había confirmado con el asistente. Si la persona cree que ya lo pidió, que lo revise antes de confirmar.'
  }
}
