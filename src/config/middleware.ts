import express, { Express } from 'express'
import helmet from 'helmet'
import cors from 'cors'
import cookieParser from 'cookie-parser'
import compression from 'compression'
import { getCorsConfig, Environment } from './corsOptions' // Assuming corsOptions.ts is in src/config
import { requestLoggerMiddleware } from '../middlewares/requestLogger' // Assuming requestLogger.ts is in src/middlewares
import logger from './logger'
import { NODE_ENV, COOKIE_SECRET, BODY_JSON_LIMIT, BODY_URLENCODED_LIMIT } from './env'
import sessionMiddleware from './session'
import { usarCuerposJson } from './cuerpoJson'
import { recibirEnvio } from '../middlewares/envioUnico.middleware'
import { fichaJuntadaEnCuerpo } from '../middlewares/fichaJuntada.middleware'

export const configureCoreMiddlewares = (app: Express) => {
  app.set('trust proxy', 1)

  // Apply compression first for all responses
  app.use(compression())

  // Request logger (should be early, but after static files or health checks if they shouldn't be logged extensively)
  app.use(requestLoggerMiddleware)

  // Security headers with Helmet
  app.use(helmet())

  // CORS configuration
  app.use(cors(getCorsConfig(NODE_ENV as Environment)))

  // hz:dffff673:D9: el número de cada guardado del panel, antes que quien mira `Idempotency-Key`; tras CORS, que contesta solo el preflight.
  app.use('/api/v1/dashboard', recibirEnvio)

  // Body parsers with size limits
  logger.info(`Configuring body-parser: JSON limit ${BODY_JSON_LIMIT}, URL-encoded limit ${BODY_URLENCODED_LIMIT}`)
  // El cierre y la duda de la máquina de efectivo leen hasta 4 MiB (Codex servidor r7 #2); lo demás, `BODY_JSON_LIMIT`.
  usarCuerposJson(app)
  app.use(express.urlencoded({ extended: true, limit: BODY_URLENCODED_LIMIT }))
  // hz:95925cb6:D13: el id de una ficha que se juntó con otra se vuelve el de la que quedó, antes de que alguien decida con él.
  app.use(fichaJuntadaEnCuerpo)

  // Cookie parser with secret
  app.use(cookieParser(COOKIE_SECRET))

  // Session middleware (depends on cookie parser and database pool)
  app.use(sessionMiddleware)

  logger.info('Core middlewares configured.')
}
