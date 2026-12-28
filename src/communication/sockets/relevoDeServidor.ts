/**
 * Al publicar, el SERVIDOR viejo suelta a las terminales en cuanto ya contesta el nuevo (hz:fefe1a4f:D5).
 *
 * Render pasa las peticiones al nuevo, pero un socket abierto se queda con el viejo hasta que Render lo mata, ~90 s después. En ese rato
 * el nuevo no conoce a las terminales y la tablet decía «Sin terminal conectada» (4 de 4 publicaciones medidas). Aquí el viejo pregunta
 * en su propia dirección pública quién atiende y, si ya es otro más nuevo, suelta a las que no tienen nada abierto: se vuelven a unir
 * solas, y les contesta el nuevo.
 *
 * 🔴 Nunca a una terminal con algo abierto: la Nexgo sin socket cobra sin preguntarle al SERVIDOR si la caja ya canceló.
 * 🔴 No se guarda «ya atiende otro»: cada vuelta suelta sólo con SU respuesta. Si el nuevo se cae, el viejo deja de soltar.
 */
import logger from '../../config/logger'
import { terminalPaymentService } from '../../services/terminal-payment.service'
import { INSTANCIA } from '../../utils/instancia'
import socketManager from './managers/socketManager'
import { terminalRegistry } from './terminal-registry'

const CADA_MS = 3_000
const TOPE_DE_LA_PREGUNTA_MS = 2_500

async function soltarTerminalesLibres(): Promise<void> {
  const conectadas = terminalRegistry.getAllWithSocket()
  if (conectadas.length === 0) return
  const conAlgoAbierto = await terminalPaymentService.terminalesConCobroAbierto(conectadas.map(t => t.terminalId))
  // Después de esperar a la base, y sin volver a esperar nada: lo que haya empezado mientras tanto ya se cuenta aquí.
  const libres = conectadas.filter(t => !conAlgoAbierto.has(t.terminalId) && !terminalPaymentService.terminalEnUso(t.terminalId))
  // `conn.close()` y no `disconnect(true)`: con el segundo el cliente entiende «me sacaron» y no vuelve solo.
  for (const t of libres) socketManager.getServer()?.sockets.sockets.get(t.socketId)?.conn.close()
  logger.info(
    `[Publicación] Ya atiende otro servidor: ${libres.length} terminales sueltas, ${conectadas.length - libres.length} con algo abierto`,
  )
}

/** Una vuelta: ¿quién contesta en la dirección pública? Nunca truena; ante la duda no suelta a nadie. */
export async function preguntarQuienAtiende(direccion: string): Promise<void> {
  try {
    const respuesta = await fetch(`${direccion}/health/instancia`, {
      headers: { connection: 'close' }, // una conexión reusada seguiría llegando a donde llegó la primera
      signal: AbortSignal.timeout(TOPE_DE_LA_PREGUNTA_MS),
    })
    if (!respuesta.ok) return
    const { arranque } = (await respuesta.json()) as { arranque?: unknown }
    // Mientras el nuevo arranca, en la dirección pública sigue contestando el viejo: por eso cuenta sólo uno MÁS NUEVO.
    if (typeof arranque !== 'number' || arranque <= INSTANCIA.arranque) return
    await soltarTerminalesLibres()
  } catch (error) {
    logger.debug('[Publicación] No se pudo saber quién atiende; se queda como está', { error: String(error) })
  }
}

/** Se llama una vez, con los sockets ya arriba. Fuera de Render (sin `RENDER_EXTERNAL_URL`) no hace nada. */
export function vigilarRelevo(): NodeJS.Timeout | undefined {
  const direccion = process.env.RENDER_EXTERNAL_URL
  if (!direccion) return undefined
  let preguntando = false
  const reloj = setInterval(() => {
    if (preguntando) return
    preguntando = true
    void preguntarQuienAtiende(direccion).finally(() => (preguntando = false))
  }, CADA_MS)
  reloj.unref()
  return reloj
}
