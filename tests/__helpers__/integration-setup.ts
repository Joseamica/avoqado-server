// tests/__helpers__/integration-setup.ts
//
// Integration test setup - Uses REAL Prisma client (no mocks)
// This file is executed once per test file for integration tests.

// Load .env file for integration tests
import * as dotenv from 'dotenv'
import { motivoParaRechazarBaseDePruebas } from './baseDePruebasPermitida'
import { vaciarLlavesDeEnvio } from './sinLlavesDeEnvio'

const testDatabaseUrlWasPresent = Object.prototype.hasOwnProperty.call(process.env, 'TEST_DATABASE_URL')
const testDatabaseUrlFromCaller = process.env.TEST_DATABASE_URL

dotenv.config()

// Integration teardown performs broad fixture cleanup. Only a TEST_DATABASE_URL
// explicitly supplied by the caller before dotenv loading is allowed to select
// that database; DATABASE_URL and dotenv values are never accepted as fallbacks.
if (!testDatabaseUrlWasPresent || !testDatabaseUrlFromCaller?.trim()) {
  delete process.env.DATABASE_URL
  delete process.env.TEST_DATABASE_URL
  throw new Error('Export a non-empty TEST_DATABASE_URL before running integration tests.')
}

// Nunca la base compartida ni una remota: una limpieza con `venueId` undefined borra tablas enteras
// (ver baseDePruebasPermitida.ts). Se decide aquí, antes de que exista ningún gancho de las suites.
const motivoDeRechazo = motivoParaRechazarBaseDePruebas(testDatabaseUrlFromCaller)
if (motivoDeRechazo) {
  delete process.env.DATABASE_URL
  delete process.env.TEST_DATABASE_URL
  throw new Error(
    `Las pruebas de integración no corren aquí: ${motivoDeRechazo}. ` +
      'Crea una base desechable (createdb avoqado_<tarea>_test_<fecha>) y exporta TEST_DATABASE_URL hacia ella.',
  )
}

process.env.TEST_DATABASE_URL = testDatabaseUrlFromCaller
process.env.DATABASE_URL = testDatabaseUrlFromCaller

// Set longer timeout for integration tests (real database operations)
jest.setTimeout(60000)

// Set required environment variables for tests
process.env.NODE_ENV = 'test'
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret'
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret'
process.env.SESSION_SECRET = 'test-session-secret'
process.env.COOKIE_SECRET = 'test-cookie-secret'
process.env.OTP_PEPPER = 'test-otp-pepper-secret'
// Parte A (sesiones revocables): sin esta llave la ventana de retransmisión de 60 s queda
// APAGADA y la integración probaría el modo degradado en vez del real — un reintento del
// refresco se leería como robo. Hex de 32 bytes, igual que en el setup de unit.
process.env.SESSION_SUCCESSOR_ENC_KEY = process.env.SESSION_SUCCESSOR_ENC_KEY || 'b'.repeat(64)
// Tarjetas de regalo: las mismas llaves de prueba que el setup de unit (hex de 32 bytes).
process.env.GIFT_CARD_CODE_KEY = process.env.GIFT_CARD_CODE_KEY || 'c'.repeat(64)
process.env.GIFT_CARD_HMAC_KEY = process.env.GIFT_CARD_HMAC_KEY || 'd'.repeat(64)
// Huella en lugar del PIN (hz:45c542ef:D1): sin ella las rutas y el servicio de `/dactilar` contestan HUELLA_NO_DISPONIBLE.
process.env.DACTILAR_PLANTILLA_KEY = process.env.DACTILAR_PLANTILLA_KEY || 'e'.repeat(64)
// Some app-level integration suites import module-load singletons. A dummy key
// lets those deterministic paths initialize without authorizing a real request.
process.env.OPENAI_API_KEY = 'sk-test-dummy-for-jest'
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy_for_jest'
// Never inherit a developer or release broker from dotenv in integration tests.
// Port 1 is deliberately inert; suites that exercise messaging mock the client.
process.env.RABBITMQ_URL = 'amqp://127.0.0.1:1'
// Nunca mandar correo ni WhatsApp de verdad desde una prueba (hz:6dab954e:D1): `dotenv.config()` de arriba trae la llave real
// de la Mac, y las pruebas de pedidos en línea mandaron ~40 correos en un minuto, gastando el cupo diario de Resend que
// también usan el login y los recibos de clientes reales. VACÍAS y no borradas (hz:77c9a361:D1): borradas, @prisma/client relee el
// .env y las revive; el 14-dic una corrida en la Mac mandó 185 correos a @test.com y dejó a producción sin correo hasta las 18:00.
vaciarLlavesDeEnvio()

console.log('ℹ️  Using caller-supplied TEST_DATABASE_URL for integration tests')

// Mock logger to prevent console noise during tests
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    log: jest.fn(),
  },
}))

// Mock activity log service (fire-and-forget, not relevant for integration test assertions)
jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

console.log('Integration test setup loaded (using REAL Prisma client)')

if (typeof afterAll === 'function') {
  // Fixture afterAll hooks may still use these clients. The environment closes
  // them at run_finish, after every hook, while Jest's module runtime is alive.
  ;(globalThis as typeof globalThis & { disposeIntegrationClients?: () => Promise<void> }).disposeIntegrationClients = async () => {
    const { default: prisma } = await import('@/utils/prismaClient')
    const { default: pgPool } = await import('@/config/database')
    await Promise.all([
      typeof prisma.$disconnect === 'function' ? prisma.$disconnect() : Promise.resolve(),
      pgPool.ended ? Promise.resolve() : pgPool.end(),
    ])
  }
}

// Note: We do NOT mock Prisma for integration tests
// Integration tests use the real Prisma client to test actual database operations
