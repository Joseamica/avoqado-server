import AppError from '../errors/AppError'

/** Wrap any data in the MCP text-content shape every tool returns. */
export function text(data: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] }
}

/**
 * hz:3d4be3d8:D1: antes de pedir el «sí», la vista previa corre la MISMA regla con la que el servicio va a contestar. Si hoy la rechaza, contesta
 * eso y no pide confirmar; si pasa, `null`. Una falla que no es una regla del negocio sube como siempre.
 */
export async function noSePuede(regla: () => unknown): Promise<ReturnType<typeof text> | null> {
  try {
    await regla()
    return null
  } catch (e) {
    if (!(e instanceof AppError) || !e.isOperational || e.statusCode >= 500) throw e
    return text({ ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) })
  }
}
