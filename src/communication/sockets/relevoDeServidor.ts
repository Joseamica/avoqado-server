/**
 * Al publicar, el SERVIDOR viejo suelta a las terminales en cuanto ya contesta el nuevo (hz:fefe1a4f:D5).
 *
 * Render pasa las peticiones al nuevo, pero un socket abierto se queda con el viejo hasta que Render lo mata, ~90 s después. En ese rato
 * el nuevo no conoce a las terminales y la tablet decía «Sin terminal conectada» (4 de 4 publicaciones medidas). Aquí el viejo pregunta
 * en su propia dirección pública quién atiende y, si ya es otro más nuevo, suelta a las que nadie ha usado hace poco: se vuelven a unir
 * solas, y les contesta el nuevo. La recién usada puede tener algo en pantalla: se queda hasta el final, como antes.
 *
 * 🔴 No se guarda «ya atiende otro» para soltar: cada vuelta suelta sólo con SU respuesta. Si el nuevo se cae, el viejo deja de soltar.
 */
import logger from '../../config/logger'
import { terminalPaymentService } from '../../services/terminal-payment.service'
import { INSTANCIA } from '../../utils/instancia'
import socketManager from './managers/socketManager'
import { terminalRegistry } from './terminal-registry'

const CADA_MS = 3_000
const TOPE_DE_LA_PREGUNTA_MS = 2_500
/** Render mata al viejo a los ~2 min. Si sigue vivo, no era un relevo (dos fijos, una dirección equivocada): deja de soltar. */
const RENDIRSE_MS = 5 * 60_000

async function soltarTerminalesQuietas(): Promise<void> {
  const conectadas = terminalRegistry.getAllWithSocket()
  if (conectadas.length === 0) return
  const usadas = await terminalPaymentService.terminalesUsadasHacePoco()
  // Después de esperar a la base, y sin volver a esperar nada: lo que haya empezado mientras tanto ya se cuenta aquí.
  const quietas = conectadas.filter(t => !usadas.has(t.terminalId) && !terminalPaymentService.terminalRecienUsada(t.terminalId))
  for (const t of quietas) {
    // Fuera del registro ANTES de cerrarle: a los 10 s de una desconexión se da por ida a la terminal, y ésta no se fue.
    terminalRegistry.unregisterBySocketId(t.socketId)
    const conexion = socketManager.getServer()?.sockets.sockets.get(t.socketId)?.conn
    // 🔴 Primero se le corta el cable, como cuando Render mata al proceso. El cierre amable de WebSocket no lo oye la app de la terminal
    // (el cliente de Java no implementa `onClosing`): se enteraba a los 36 s, por su aviso de vida (N86, medido).
    const cable = (conexion?.transport as unknown as { socket?: { terminate?: () => void } } | undefined)?.socket
    cable?.terminate?.()
    // `conn.close()` y no `disconnect(true)`: con el segundo el cliente entiende «me sacaron» y no vuelve solo.
    conexion?.close()
  }
  logger.info(`[Publicación] Ya atiende otro servidor: ${quietas.length} terminales sueltas, ${conectadas.length - quietas.length} en uso`)
}

/** Una vuelta: ¿ya atiende otro más nuevo? Nunca truena; ante la duda no suelta a nadie. Con `soltar` en false sólo lo contesta. */
export async function preguntarQuienAtiende(direccion: string, soltar = true): Promise<boolean> {
  try {
    const respuesta = await fetch(`${direccion}/health/instancia`, {
      headers: { connection: 'close' }, // una conexión reusada seguiría llegando a donde llegó la primera
      signal: AbortSignal.timeout(TOPE_DE_LA_PREGUNTA_MS),
    })
    if (!respuesta.ok) return false
    const { arranque } = (await respuesta.json()) as { arranque?: unknown }
    // Mientras el nuevo arranca, en la dirección pública sigue contestando el viejo: por eso cuenta sólo uno MÁS NUEVO.
    if (typeof arranque !== 'number' || arranque <= INSTANCIA.arranque) return false
    if (soltar) await soltarTerminalesQuietas()
    return true
  } catch (error) {
    logger.debug('[Publicación] No se pudo saber quién atiende; se queda como está', { error: String(error) })
    return false
  }
}

/** Se llama una vez, con los sockets ya arriba. Fuera de Render (sin `RENDER_EXTERNAL_URL`) no hace nada. */
export function vigilarRelevo(): NodeJS.Timeout | undefined {
  const direccion = process.env.RENDER_EXTERNAL_URL
  if (!direccion) return undefined
  let preguntando = false
  let desde: number | undefined
  // Suelta hasta la segunda vuelta SEGUIDA en que contesta otro: un cobro que alcanzó a llegar aquí todavía puede estar validando al
  // empleado, y no se cuenta como uso hasta que se admite. En esos ~3 s termina.
  let yaEraOtro = false
  const reloj = setInterval(() => {
    if (preguntando) return
    if (desde && Date.now() - desde > RENDIRSE_MS) return clearInterval(reloj)
    preguntando = true
    void preguntarQuienAtiende(direccion, yaEraOtro).then(yaEsOtro => {
      preguntando = false
      yaEraOtro = yaEsOtro
      if (yaEsOtro) desde ??= Date.now()
    })
  }, CADA_MS)
  reloj.unref()
  return reloj
}
