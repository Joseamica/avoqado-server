/**
 * La liga privada de los correos (hz:7ec64f51:D4), bajo `/public/document-requests/negocio`: hereda de ahí el CORS, `no-store`, `noindex` y el
 * límite por IP. La clave se revisa ANTES de leer el archivo.
 */
import { Request, Response, Router } from 'express'
import rateLimit from 'express-rate-limit'
import multer from 'multer'
import { BadRequestError, TooManyRequestsError } from '../../errors/AppError'
import { preserveContext } from '../../observability/preserveContext'
import * as service from '../../services/onboarding/documentosPorLiga.service'

const router = Router()
const CARGAS_A_LA_VEZ = 4 // van en memoria: a lo más 40 MB
let enCurso = 0

const abrir = (req: Request) => service.abrirLiga(req.params.liga, req.get('X-Document-Token') || '')
const abierta = (res: Response): service.LigaAbierta => res.locals.liga

// Cada archivo guardado le manda un correo al equipo, y el cupo diario de correos es de todo el SERVIDOR: por eso el tope es al día.
const porNegocio = rateLimit({
  windowMs: 86_400_000,
  max: 40,
  keyGenerator: (_req, res) => abierta(res as Response).venue.id,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Van muchos archivos por hoy. Sigue mañana o desde tu panel.' },
})
const unArchivo = preserveContext(
  multer({ storage: multer.memoryStorage(), limits: { fileSize: service.MAX_BYTES, files: 1, fields: 0, parts: 2 } }).single('file'),
)

router.get('/:liga', async (req, res) => {
  res.json(await service.verLiga(await abrir(req)))
})

router.post(
  '/:liga/documents/:key',
  async (req, res, next) => {
    res.locals.liga = await abrir(req)
    next()
  },
  porNegocio,
  (req, res, next) => {
    if (enCurso >= CARGAS_A_LA_VEZ) throw new TooManyRequestsError('Hay varias cargas en curso. Intenta en un momento.')
    // Se cortó mientras se revisaba la clave: ya no habrá `close` que devuelva su lugar.
    if (res.destroyed) return
    enCurso++
    // De principio a fin, no por silencio: quien mande el archivo a gotas también suelta su lugar.
    const tope = setTimeout(() => req.destroy(), 120_000)
    tope.unref()
    res.once('close', () => {
      clearTimeout(tope)
      enCurso--
    })
    unArchivo(req, res, (error?: unknown) => {
      if (!error) return next()
      const muyGrande = (error as { code?: string }).code === 'LIMIT_FILE_SIZE'
      next(new BadRequestError(muyGrande ? 'El archivo pesa más de 10 MB' : 'No pudimos leer el archivo'))
    })
  },
  async (req, res) => {
    if (!req.file) throw new BadRequestError('Falta el archivo')
    res.status(201).json(await service.subirPorLiga(abierta(res), req.params.key, req.file.buffer))
  },
)

router.post('/:liga/submit', async (req, res) => {
  res.json(await service.enviarPorLiga(await abrir(req)))
})

export default router
