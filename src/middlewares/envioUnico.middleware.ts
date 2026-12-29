/**
 * Un guardado del panel se hace UNA vez (hz:dffff673:D9).
 *
 * El panel manda cada toque de «Guardar» con su número (`Idempotency-Key: envio_<uuid>`). Si se pierde la respuesta, pregunta en `POST /envios/cerrar`,
 * que nunca hace nada: «sí llegó, y esto contesté» o «no llegó, y ya no va a entrar». Un cambio que chocó con un corte antes lo repite una vez, al
 * segundo, con el MISMO número: si ya se había hecho, se contesta lo de la primera vez; si no había llegado, se hace. Antes se veía «Error, intenta de
 * nuevo», la persona tocaba otra vez y quedaban dos iguales. Aquí nadie adivina por datos parecidos.
 *
 * - `rutaDeUnaVez` va primero que todo: esos guardados llegan por `/dashboard/una-vez/…`, que una versión anterior no conoce y contesta 404. Así
 *   ningún número lo atiende quien no lo respetaría (al publicar o al regresar de versión).
 * - El número trae además a la persona que lo pidió (`envio_<uuid>_<primera mitad de su huella>`): si entró otra en ese navegador, no se hace a su nombre.
 * - `recibirEnvio` va antes que todo lo que mira `Idempotency-Key`: toma el número y quita el encabezado, para que las rutas que lo usan con otro
 *   sentido no lo vean. Y pone el aviso `X-Envio-Unico`, con el que el panel sabe que puede preguntar.
 * - `envioUnico` va al final de `authenticateTokenMiddleware`: aparta el número en la base ANTES de hacer nada y anota la respuesta ANTES de
 *   mandarla. Guarda toda respuesta nuestra, también un 4xx o un 5xx.
 *
 * 🔴 «No llegó» sólo lo dice la base: apartar y cerrar son el mismo `INSERT`, y gana uno. Si se apartó y no hay respuesta anotada, contesta
 * `sin-saber` y lo revisa una persona.
 */
import { createHash, randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import { cifrarCon, descifrarCon } from '@/utils/cifradoConSecreto'
import prisma from '@/utils/prismaClient'

/** Con o sin guiones: sin HTTPS el navegador no da `randomUUID` (`llaveNueva` del panel). */
const NUMERO = /^(envio_[0-9a-f-]{32,36})(?:_([0-9a-f]{8}))?$/i
const UNA_VEZ = '/api/v1/dashboard/una-vez/'
const ESCRITURAS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const TOPE_DE_RESPUESTA = 5 * 1024 * 1024
/** Al publicar, el proceso anterior sigue terminando lo suyo ~110 s (medido el 27-dic): hasta aquí, lo que él tomó «se está haciendo». */
const DEL_PROCESO_ANTERIOR_MS = 3 * 60_000

const ARRANQUE = randomUUID()
/** En `arranque`: nadie lo había empezado y ya nadie lo va a hacer. */
const CERRADO = 'cerrado'
const RUTA_DE_CERRAR = '/envios/cerrar'
/** Lo que este proceso está haciendo ahora mismo (id de la fila). */
const haciendose = new Set<string>()
/**
 * Lo que ya llegó y todavía no se aparta: se está revisando su sesión. Si en eso se corta la conexión y el panel pregunta, cerrarlo perdería un guardado
 * que sí venía. Va por petición y no por número: que rechacen la repetición no dice nada de la primera. Lo que nunca se aparta ni se contesta, se olvida.
 */
const enLaPuerta = new Map<NonNullable<Request['envio']>, NodeJS.Timeout>()
const EN_LA_PUERTA_MS = 60_000

const salirDeLaPuerta = (envio: NonNullable<Request['envio']>) => {
  clearTimeout(enLaPuerta.get(envio))
  enLaPuerta.delete(envio)
}

const NEGATIVAS = {
  cerrado: [409, 'ENVIO_CERRADO', 'No se guardó: se perdió la conexión. Vuelve a intentarlo.'],
  'en-curso': [409, 'ENVIO_EN_CURSO', 'Este cambio todavía se está guardando.'],
  'sin-saber': [409, 'ENVIO_SIN_SABER', 'No sabemos si se guardó. Revísalo antes de repetirlo.'],
  ajeno: [409, 'ENVIO_AJENO', 'No sabemos si se guardó. Revísalo antes de repetirlo.'],
  'no-disponible': [503, 'ENVIO_NO_DISPONIBLE', 'No se pudo guardar en este momento. Intenta de nuevo.'],
} as const

export function rutaDeUnaVez(req: Request, _res: Response, next: NextFunction): void {
  if (req.url.startsWith(UNA_VEZ)) req.url = req.originalUrl = `/api/v1/dashboard/${req.url.slice(UNA_VEZ.length)}`
  next()
}

export function recibirEnvio(req: Request, res: Response, next: NextFunction): void {
  // Apagado (`ENVIO_UNICO=off`) el panel vuelve a como era. Un número que ya salió se sigue respetando, y se dice de quién es la sesión (`off_<huella>`):
  // si no, a quien entrara después se le contaría lo que dejó otra persona.
  req.avisaEnvioUnico = process.env.ENVIO_UNICO !== 'off'
  if (req.avisaEnvioUnico) res.setHeader('X-Envio-Unico', '1')
  const [, numero, persona] = NUMERO.exec(req.get('Idempotency-Key') ?? '') ?? []
  if (numero && ESCRITURAS.has(req.method)) {
    delete req.headers['idempotency-key']
    const cerrar = req.path === RUTA_DE_CERRAR
    const envio = (req.envio = { numero, persona, cerrar })
    if (!cerrar) {
      const salir = () => salirDeLaPuerta(envio)
      enLaPuerta.set(envio, setTimeout(salir, EN_LA_PUERTA_MS).unref())
      res.once('finish', salir) // lo rechazaron antes de empezar (la sesión, un tope)
    }
  }
  next()
}

/** De quién es esta sesión. */
const mitad = (...partes: unknown[]) => createHash('sha256').update(JSON.stringify(partes)).digest('hex').slice(0, 8)
/** Primera mitad, la persona: lo que dejó a medias no se le cuenta a quien entre después. Segunda, con qué sucursal, puesto y «Ver como» lo hizo. */
const huellaDeLaSesion = ({ userId, realUserId, orgId, venueId, role }: NonNullable<Request['authContext']>) =>
  mitad(realUserId ?? userId) + mitad(userId, realUserId, orgId, venueId, role)

/** Con cada respuesta de una sesión, el panel sabe de quién es. `/auth/status` no pasa por `authenticateTokenMiddleware` y lo dice por su cuenta. */
export function decirDeQuienEs(req: Request, res: Response, sesion: NonNullable<Request['authContext']>): void {
  if (req.avisaEnvioUnico !== undefined) res.setHeader('X-Envio-Unico', (req.avisaEnvioUnico ? '' : 'off_') + huellaDeLaSesion(sesion))
}

export async function envioUnico(req: Request, res: Response, next: NextFunction): Promise<void> {
  const deEstaSesion = huellaDeLaSesion(req.authContext!)
  decirDeQuienEs(req, res, req.authContext!)
  if (!req.envio) return next()
  const envio = req.envio
  const { numero, persona, cerrar } = envio
  req.envio = undefined // hay rutas que revisan la sesión dos veces en la misma petición
  if (persona && !deEstaSesion.startsWith(persona.toLowerCase()) && !cerrar) return negar(res, 'ajeno')

  const id = createHash('sha256').update(numero).digest('hex')
  const staffId = req.authContext!.realUserId ?? req.authContext!.userId
  if (cerrar && [...enLaPuerta.keys()].some(e => e.numero === numero)) return negar(res, 'en-curso')
  try {
    // Se marca antes de ir a la base: dos iguales a la vez aquí mismo, la segunda ya sabe que la primera está en camino.
    if (!haciendose.has(id)) {
      haciendose.add(id)
      salirDeLaPuerta(envio)
      let nuevo = false
      try {
        nuevo =
          (await prisma.panelEnvio.createMany({ data: [{ id, staffId, arranque: cerrar ? CERRADO : ARRANQUE }], skipDuplicates: true }))
            .count === 1
      } finally {
        if (!nuevo || cerrar) haciendose.delete(id)
      }
      if (nuevo && cerrar) return negar(res, 'cerrado')
      if (nuevo) {
        res.setHeader('X-Envio-Estado', 'nuevo')
        anotarAlContestar(res, id, numero)
        return next()
      }
    }
    await contestarRepetido(res, id, numero, staffId)
  } catch (error) {
    logger.error('[envío único] la base no dejó apartar o leer un guardado del panel', { error: String(error) })
    negar(res, 'no-disponible')
  }
}

async function contestarRepetido(res: Response, id: string, numero: string, staffId: string): Promise<void> {
  // Se mira ANTES de leer la fila: la respuesta se anota antes de dejar de «estarse haciendo».
  const aqui = haciendose.has(id)
  const fila = await prisma.panelEnvio.findUnique({ where: { id } })
  if (fila?.arranque === CERRADO) return negar(res, 'cerrado') // lo haya cerrado quien sea: no se hizo, y eso no enseña nada de nadie
  if (fila && fila.staffId !== staffId) return negar(res, 'ajeno')
  if (fila?.status != null) {
    logger.info('Guardado del panel: se perdió una respuesta', { envioUnico: 'hecho' })
    res.setHeader('X-Envio-Estado', 'hecho')
    if (fila.tipo) res.setHeader('Content-Type', fila.tipo)
    res.status(fila.status).send(descifrarCon(numero, fila.cuerpo!))
    return
  }
  const enElAnterior = fila && fila.arranque !== ARRANQUE && Date.now() - fila.createdAt.getTime() < DEL_PROCESO_ANTERIOR_MS
  negar(res, aqui || enElAnterior ? 'en-curso' : 'sin-saber')
}

function negar(res: Response, estado: keyof typeof NEGATIVAS): void {
  const [status, code, message] = NEGATIVAS[estado]
  logger.info('Guardado del panel: se perdió una respuesta', { envioUnico: estado })
  res.setHeader('X-Envio-Estado', estado)
  res.status(status).json({ code, message })
}

/** Envuelve `res.end` (por ahí salen `json`, `send`, un 204 y el texto): anota lo que se va a contestar y DESPUÉS lo manda. */
function anotarAlContestar(res: Response, id: string, numero: string): void {
  const terminar = res.end as (...args: unknown[]) => Response
  let contestada = false
  res.end = ((...args: unknown[]) => {
    if (contestada) return res
    const porPartes = res.headersSent
    // Compromete el status y los encabezados ya, sin mandarlos: quien pregunte `headersSent` mientras se anota ve lo mismo que hoy.
    if (!porPartes) res.writeHead(res.statusCode)
    contestada = true
    const [trozo, codificacion] = args
    const cuerpo =
      typeof trozo === 'string'
        ? Buffer.from(trozo, typeof codificacion === 'string' ? (codificacion as BufferEncoding) : 'utf8')
        : trozo instanceof Uint8Array
          ? Buffer.from(trozo)
          : Buffer.alloc(0)
    const anotada = porPartes || cuerpo.length > TOPE_DE_RESPUESTA ? Promise.resolve() : anotar(res, id, numero, cuerpo)
    void anotada.finally(() => {
      haciendose.delete(id)
      terminar.apply(res, args)
    })
    return res
  }) as typeof res.end
}

async function anotar(res: Response, id: string, numero: string, cuerpo: Buffer): Promise<void> {
  const tipo = res.getHeader('Content-Type')
  const data = { status: res.statusCode, tipo: tipo ? String(tipo) : null, cuerpo: cifrarCon(numero, cuerpo) }
  for (let intento = 1; ; intento++) {
    try {
      await prisma.panelEnvio.updateMany({ where: { id }, data })
      return
    } catch (error) {
      if (intento === 2) return void logger.error('[envío único] se hizo, pero no se pudo anotar su respuesta', { error: String(error) })
    }
  }
}
