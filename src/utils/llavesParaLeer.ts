import crypto from 'crypto'
import jwt from 'jsonwebtoken'

/**
 * hz:1122f93f:D4 · las llaves con que se LEE lo que ya salió firmado con `ACCESS_TOKEN_SECRET` y vive más que un cambio de llave (la cola sin
 * red de la terminal, la foto de un paquete vendido, las ligas de los correos). La vigente y, mientras esté puesta, la anterior.
 * 🔴 Sólo para LEER, y nunca para un pase de acceso: con la anterior no entra nadie. Firmar es siempre con la vigente.
 */
const llavesParaLeer = (): string[] =>
  [process.env.ACCESS_TOKEN_SECRET, process.env.ACCESS_TOKEN_SECRET_ANTERIOR].filter((llave): llave is string => !!llave)

/** `jwt.verify` con cualquiera de ellas. Lanza el error de la última que probó. */
export function verificarJwtFirmadoAntes(token: string, opciones: jwt.VerifyOptions & { complete?: false }): jwt.JwtPayload {
  let error: unknown = new Error('ACCESS_TOKEN_SECRET no está configurada')
  for (const llave of llavesParaLeer()) {
    try {
      return jwt.verify(token, llave, opciones) as jwt.JwtPayload
    } catch (e) {
      error = e
    }
  }
  throw error
}

/** ¿La firma que viene es la que sale de `firmar` con alguna de ellas? En tiempo constante. */
export function esFirmaNuestra(dada: string, firmar: (llave: string) => string): boolean {
  const recibida = Buffer.from(dada)
  return llavesParaLeer().some(llave => {
    const esperada = Buffer.from(firmar(llave))
    return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada)
  })
}

/** ¿Este pase lo firmó la llave anterior? No lo hace valer: sólo distingue «cambiamos de llave» de «esto no es nuestro». */
export function loFirmoLaAnterior(token: string): boolean {
  const anterior = process.env.ACCESS_TOKEN_SECRET_ANTERIOR
  if (!anterior) return false
  try {
    jwt.verify(token, anterior, { algorithms: ['HS256'] })
    return true
  } catch {
    return false
  }
}
