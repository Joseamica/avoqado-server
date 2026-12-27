/**
 * Los dos mensajes de referidos que escribe el negocio (hz:5f9d6fb6:D1). Toman el lugar del párrafo de entrada de su correo; el código, el
 * cupón, su vigencia y el botón de WhatsApp los pone siempre el sistema, así que un mensaje no puede dejar al cliente sin su premio.
 */
import { BadRequestError } from '@/errors/AppError'
import { sustituir, variablesDesconocidas } from '@/services/crm/email/templateVars'

const TOPE = 1000

const MENSAJES = {
  welcomeMessageTemplate: { nombre: 'bienvenida', datos: ['nombre', 'negocio', 'codigo'] },
  tierUpMessageTemplate: { nombre: 'subida de nivel', datos: ['nombre', 'negocio', 'nivel', 'referidos', 'premio', 'cupon', 'dias'] },
} as const

const conLlaves = (datos: readonly string[]) => datos.map(d => `{{${d}}}`).join(', ')

/** Para la descripción de la herramienta del asistente: qué hace el mensaje y qué datos admite. */
export const comoSeEscribe = (campo: keyof typeof MENSAJES) =>
  `Texto simple, hasta ${TOPE.toLocaleString('en-US')} letras; vacío = el de siempre. Datos que se rellenan solos: ${conLlaves(MENSAJES[campo].datos)}`

/** Se rechaza AL GUARDAR: un `{{precio}}` que nadie rellena le llegaría así al cliente. */
export function validarMensajes(mensajes: Partial<Record<keyof typeof MENSAJES, string | null>>): void {
  for (const campo of Object.keys(MENSAJES) as (keyof typeof MENSAJES)[]) {
    const texto = mensajes[campo]
    if (!texto) continue
    const { nombre, datos } = MENSAJES[campo]
    // Letras como las ve quien escribe: un emoji o una «é» con su acento aparte cuentan una.
    if ([...texto.normalize('NFC')].length > TOPE) {
      throw new BadRequestError(`El mensaje de ${nombre} pasa de ${TOPE.toLocaleString('en-US')} letras.`)
    }
    const otras = variablesDesconocidas(texto, datos)
    if (otras.length) {
      throw new BadRequestError(
        `El mensaje de ${nombre} usa ${conLlaves(otras)}, que no existe${otras.length > 1 ? 'n' : ''}. Puedes usar ${conLlaves(datos)}.`,
      )
    }
  }
}

/** El mensaje con sus datos puestos (sin escapar), o `null` si va el de siempre: vacío, o guardado antes con un dato que no existe. */
export function mensajeDelNegocio(mensaje: string | null | undefined, datos: Record<string, string>): string | null {
  const texto = mensaje?.trim()
  return !texto || variablesDesconocidas(texto, Object.keys(datos)).length ? null : sustituir(texto, datos)
}
