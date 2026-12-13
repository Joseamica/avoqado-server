import { ForbiddenError, NotFoundError } from '@/errors/AppError'

/**
 * Lo que contesta `getUserAccess` cuando la persona no tiene acceso a la sucursal (403) o la sucursal no existe (404)
 * (hz:e2ddd08c:D2). El mensaje es para quien lo lee —el panel, el asistente del MCP— y por eso va en español; quien necesita
 * distinguirlo pregunta con `esSinAccesoASucursal` / `esSucursalInexistente`, nunca por el texto.
 *
 * Módulo propio y sin efectos a propósito: varias pruebas simulan `access.service` completo y, si estas funciones vivieran
 * ahí, quedarían `undefined` dentro de quien decide si alguien puede trabajar.
 */
export const CODIGO_SIN_ACCESO_A_SUCURSAL = 'VENUE_ACCESS_DENIED'
export const CODIGO_SUCURSAL_NO_EXISTE = 'VENUE_NOT_FOUND'

export const sinAccesoASucursal = () => new ForbiddenError('No tienes acceso a esta sucursal.', CODIGO_SIN_ACCESO_A_SUCURSAL)
export const sucursalNoExiste = () => new NotFoundError('Esta sucursal no existe.', CODIGO_SUCURSAL_NO_EXISTE)

// Hasta el 12-dic `getUserAccess` lanzaba un `Error` simple con estos textos; se siguen reconociendo (pruebas que lo simulan).
const TEXTO_VIEJO_SIN_ACCESO = /has no access to venue/
const TEXTO_VIEJO_NO_EXISTE = /^Venue \S+ not found$/

const codigo = (err: unknown) => (typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined)
const texto = (err: unknown) => (err instanceof Error ? err.message : '')

export function esSinAccesoASucursal(err: unknown): boolean {
  return codigo(err) === CODIGO_SIN_ACCESO_A_SUCURSAL || TEXTO_VIEJO_SIN_ACCESO.test(texto(err))
}

export function esSucursalInexistente(err: unknown): boolean {
  return codigo(err) === CODIGO_SUCURSAL_NO_EXISTE || TEXTO_VIEJO_NO_EXISTE.test(texto(err))
}
