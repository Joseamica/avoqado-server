import { randomUUID } from 'node:crypto'

/** Quién es ESTE proceso. Al publicar conviven dos ~90 s: así se distinguen (hz:fefe1a4f:D5). Lo sirve `GET /health/instancia`. */
export const INSTANCIA = { id: randomUUID() as string, arranque: Date.now() }
