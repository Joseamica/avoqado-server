import winston from 'winston'
import path from 'path'
import { inspect } from 'util'
import { sinContactos } from '../observability/contactosTapados'
import { sinLlaves } from '../observability/errorDeRed'
import { capturarContextoAlLlamar, contextFormat } from '../observability/logContext'

const { combine, timestamp, printf, colorize, json, splat } = winston.format

const LOG_DIR = process.env.LOG_DIR || 'logs'
const LOG_LEVEL = process.env.LOG_LEVEL || 'info'
const SIMPLE_LOGGING = process.env.SIMPLE_LOGGING === 'true'

// Asegurarse de que el directorio de logs exista (Winston lo crea si no existe para los transportes de archivo)

const baseFormat = combine(
  contextFormat(), // FIRST: the fields must exist before json()/printf render the record
  sinLlaves(), // Antes de splat(), que mezcla el error en la línea: un error de axios trae la llave del negocio (hz:3e3883b6:D3)
  timestamp({ format: 'YYYY-MM-DDTHH:mm:ss.SSSZ' }),
  splat(), // Permite usar logger.info('mensaje %s', variable)
)

// Formato simple: nivel + mensaje
const simpleFormat = printf(info => {
  return `${info.level}: ${info.message}`
})

const consoleFormat = printf(info => {
  let msg = `${info.timestamp} ${info.level}: ${info.message}`
  if (info.correlationId) {
    msg += ` [correlationId: ${info.correlationId}]`
  }
  // Incluir el stack trace para errores
  if (info.stack) {
    msg += `\n${info.stack}`
  }
  // Incluir metadata adicional si existe y no es un error (ya que el stack se maneja arriba)
  const metadata = Object.keys(info).reduce(
    (acc, key) => {
      if (
        ![
          'level',
          'message',
          'timestamp',
          'correlationId',
          'stack',
          Symbol.for('level'),
          Symbol.for('message'),
          Symbol.for('splat'),
        ].includes(key) &&
        info[key] !== undefined
      ) {
        acc[key] = info[key]
      }
      return acc
    },
    {} as Record<string, any>,
  )

  if (Object.keys(metadata).length > 0) {
    // util.inspect handles circular refs natively (AxiosError, ClientRequest,
    // IncomingMessage all contain them). Using JSON.stringify here would throw
    // TypeError inside Winston's async transform stream → unhandledRejection.
    msg += ` ${inspect(metadata, { depth: 4, breakLength: 120, colors: false })}`
  }
  return msg
})

// `sinContactos()` va al final de CADA salida: tapa teléfonos y correos en la línea ya armada (hz:aadb4841:D3).
const transports: winston.transport[] = []

if (process.env.NODE_ENV !== 'production') {
  transports.push(
    new winston.transports.Console({
      level: LOG_LEVEL === 'debug' ? 'debug' : 'info', // Permite 'debug' en desarrollo si LOG_LEVEL lo indica
      format: SIMPLE_LOGGING
        ? combine(colorize(), simpleFormat, sinContactos())
        : combine(colorize(), baseFormat, consoleFormat, sinContactos()),
    }),
    // Log de desarrollo a archivo
    new winston.transports.File({
      level: LOG_LEVEL, // O 'debug' si quieres todo en el archivo de desarrollo
      filename: path.join(LOG_DIR, 'development.log'),
      format: combine(baseFormat, consoleFormat, sinContactos()), // Formato legible para desarrollo
      maxsize: 5242880, // 5MB
      maxFiles: 3,
    }),
  )
} else {
  // En producción, loguear a la consola en formato JSON para sistemas de recolección de logs
  transports.push(
    new winston.transports.Console({
      level: LOG_LEVEL,
      format: combine(baseFormat, json(), sinContactos()), // JSON para producción en consola
    }),
  )
  // Logs de errores en un archivo separado
  transports.push(
    new winston.transports.File({
      level: 'error',
      filename: path.join(LOG_DIR, 'error.log'),
      format: combine(baseFormat, json(), sinContactos()),
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    }),
  )
  // Todos los logs (desde el nivel configurado) en un archivo combinado
  transports.push(
    new winston.transports.File({
      filename: path.join(LOG_DIR, 'combined.log'),
      format: combine(baseFormat, json(), sinContactos()),
      maxsize: 5242880, // 5MB
      maxFiles: 5,
    }),
  )
  // Nota: Para una gestión de rotación de archivos más avanzada en producción,
  // considera usar 'winston-daily-rotate-file'. La configuración actual
  // usa la rotación básica de Winston por tamaño y cantidad de archivos.
}

// El contexto (negocio, usuario, correlationId) se toma al LLAMAR, no cuando un transporte atorado escribe la línea (D3).
const logger = capturarContextoAlLlamar(
  winston.createLogger({
    level: LOG_LEVEL,
    transports,
    exitOnError: false, // No salir en excepciones manejadas por Winston
  }),
)

// NOTE: process-level 'uncaughtException' / 'unhandledRejection' handlers are
// intentionally NOT registered here. `src/server.ts` is the SINGLE owner of those
// handlers. Registering them here too caused a race on uncaughtException — this
// file's `logger.on('finish', () => process.exit(1))` could fire before (and cut
// off) server.ts's gracefulShutdown DB/Rabbit/Socket cleanup, and emit a false
// crash exit code to Render. Keep this module logging-only.

if (!SIMPLE_LOGGING) {
  logger.info(`Logger initialized. Log level: ${LOG_LEVEL}. NODE_ENV: ${process.env.NODE_ENV}. Log directory: ${path.resolve(LOG_DIR)}`)
} else {
  logger.info('Logger initialized (simple mode)')
}

export default logger
