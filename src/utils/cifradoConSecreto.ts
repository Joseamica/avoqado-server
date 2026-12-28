import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto'

/**
 * Una respuesta guardada se cifra con un secreto que sólo trae quien la pidió (el número del envío, la confirmación) y del que la base guarda
 * apenas la huella: la lee quien lo presente otra vez y nadie más, ni con la base enfrente. Formato: iv (12) + sello (16) + cifrado.
 */
const llaveDe = (secreto: string) => createHash('sha256').update(`respuesta:${secreto}`).digest()

export function cifrarCon(secreto: string, claro: Buffer): Buffer<ArrayBuffer> {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', llaveDe(secreto), iv)
  const cifrado = Buffer.concat([c.update(claro), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), cifrado])
}

/** Truena si el secreto no es el suyo o si alguien tocó lo guardado. */
export function descifrarCon(secreto: string, guardado: Uint8Array): Buffer {
  const b = Buffer.from(guardado)
  const d = createDecipheriv('aes-256-gcm', llaveDe(secreto), b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()])
}
