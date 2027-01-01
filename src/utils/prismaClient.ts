import { PrismaClient } from '@prisma/client'
import { extensionResultadoGigante } from './queryResultGuard'
import { extensionCancellableReads, extensionCancellableTransactions } from './requestCancellation'
import { buildDatasourceUrl } from './datasourceUrl'
import { extensionAparatoDelPos } from './aparatoDelPos'
import { extensionBaseReiniciada, limpiarCon } from './baseReiniciada'
import { extensionVentasApagadas } from './ventasApagadas'
import { extensionSerieRetirada } from './serieRetirada'
import { extensionCuentaDeEncargo } from './cuentaDeEncargoEnLaBase'
import { SIN_DOCUMENTOS_KYC } from './documentosKyc'

/**
 * Prisma Client Singleton
 *
 * ⚠️ CRITICAL DESIGN DECISION:
 * This file exports a SINGLE instance of PrismaClient to prevent multiple connection pools.
 *
 * Why singleton?
 * - Each PrismaClient instance creates its own connection pool to the database
 * - Multiple instances = exhausted database connections + performance degradation
 * - Singleton pattern = one pool shared across entire application
 *
 * Usage: Import this instance everywhere you need database access
 * ```typescript
 * import prisma from '@/utils/prismaClient'
 * const users = await prisma.user.findMany()
 * ```
 *
 * Connection pooling is configured via DATABASE_URL parameters
 */

// La receta del pool vive aparte (sin Prisma) y se reexporta: la usan el tope de simulaciones (S10) y la medición del poll.
export { buildDatasourceUrl }

const datasourceUrl = buildDatasourceUrl()

// These H1 server-only scalars are opt-in provenance/fence inputs, not legacy
// response fields. Global omit also protects Product rows nested by endpoints
// we did not enumerate; internal H1 readers can override with select/omit=false.
// Terminal: the Windows POS drawing report (hz:a5fa2439:D1) stays out of every
// existing Terminal response; only its own readers ask for it.
// «Lotes con importe» (hz:77bc0e80:D41): hasta la fase F3 ninguna consulta de hoy debe devolver las seis columnas nuevas del importe
// (interruptor apagado = respuestas idénticas a hoy, también las de los modelos anidados que no enumeramos). Sólo los escritores
// prendidos y la carga las piden, con `omit: { …: false }`, `select` o SQL.
const serverOnlyOmit = {
  product: { createdById: true },
  timeEntry: { clockOutAparato: true },
  // Llaves de Google Business Profile (hz:b82ca1b7:D1): nunca salen en una respuesta; sólo googleBusinessProfile.service las pide con select.
  // Ligas del KYC y posConfig (hz:9ec1f8a5:D2): tampoco salen; el KYC las pide con omit: CON_DOCUMENTOS_KYC (utils/documentosKyc).
  venue: {
    catalogGovernanceEnforcedAt: true,
    googleAccessToken: true,
    googleRefreshToken: true,
    posConfig: true,
    // Planes libres C6b (r20 #4): los perfiles de Stripe retirados; sólo la conciliación de prepagos los pide con select.
    stripeCustomerIdsAnteriores: true,
    // Planes libres E (Codex b1e r2 #6): la revisión de la tarjeta guardada; sólo la tarjeta guardada la pide con select.
    revisionDeTarjeta: true,
    ...SIN_DOCUMENTOS_KYC,
  },
  // El código de activación y el resumen de la llave de órdenes (hz:7d798c6d:D1): con serie + código cualquiera activa la terminal. Sólo
  // salen para quien los pide por su nombre; la lista, con su razón, en tests/unit/architecture/codigoDeActivacionSoloPorSuNombre.test.ts.
  terminal: { deviceDiagnostics: true, activationCode: true, commandTokenHash: true },
  // El PIN del personal (hz:d4e88578:D2): sólo sale para quien lo pide por su nombre (`select: { pin: true }` u `omit: { pin: false }`).
  staffVenue: { pin: true },
  // La contraseña cifrada de la cuenta del cliente (hz:60d1595d:D1): sólo la pide por su nombre quien entra con ella y «juntar fichas».
  customer: { password: true },
  // Huella en lugar del PIN (hz:45c542ef:D1): la plantilla cifrada sólo la lee quien la pide por nombre (el reparto a las cajas).
  plantillaDactilar: { plantillasCifradas: true },
  stockBatch: { remainingValue: true, priceMissing: true },
  // Lo que se debe por ventas sin existencia (hz:77bc0e80:D41): sólo lo lee `deudaConValor.ts`, con select.
  rawMaterial: { negativeStockQuantity: true, negativeStockValue: true },
  interVenueTransferAllocation: { valueDispatched: true },
  rawMaterialMovement: { cogsCredit: true, cogsCreditQuantity: true, cogsCreditAfterReversal: true },
  purchaseOrderItem: { valuedAtLineRate: true },
  // Historial de cocina (hz:nube0000:na45839e): a qué hora se mandó en el aparato; sólo quien arma la comanda la pide con select.
  // Descuento de un grupo (hz:2eb4740a:D14): lo que recuerda el renglón; sólo quien decide otra vez su descuento lo pide con select.
  orderItem: { sentAt: true, automaticosQuitados: true, agregadoEn: true },
  // Planes libres C2: la forma de aprobar un pedido SPEI no sale en ninguna respuesta de hoy; sólo la piden por nombre la subida y la
  // aprobación con depósito (`omit: { aprobacionSpei: false }`).
  terminalOrder: { aprobacionSpei: true },
} as const

// Prisma encodes global omit in the client's generic type, which otherwise
// makes this singleton incompatible with the repo's many narrow PrismaClient /
// TransactionClient ports. The stable public type preserves those ports while
// the constructed runtime client still enforces the omit; H1 readers opt in
// explicitly with select or omit:false.
const prismaBase = datasourceUrl
  ? new PrismaClient({
      datasources: { db: { url: datasourceUrl } },
      omit: serverOnlyOmit,
      // log: process.env.NODE_ENV === 'development' ? ['query', 'info', 'warn', 'error'] : ['error'],
    })
  : new PrismaClient({
      omit: serverOnlyOmit,
      // log: process.env.NODE_ENV === 'development' ? ['query', 'info', 'warn', 'error'] : ['error'],
    })

// Guardia del incidente 2026-09-01: todo findMany que devuelva un resultado gigante se
// denuncia en el log con modelo + tamaño (el contexto le estampa el endpoint). Nunca
// recorta ni lanza — ver src/utils/queryResultGuard.ts. El mismo cast de abajo aplica:
// $extends cambia el tipo genérico y rompería los puertos estrechos del repo.
//
// Freno del incidente 2026-09-23: dentro de una petición cancelada (sólo el MCP las marca hoy), la
// siguiente LECTURA se rechaza en vez de seguir quemando el único hilo. Una escritura nunca se corta, y
// tras la primera escritura ya no se corta nada. Fuera de una petición cancelable es un no-op — ver
// src/utils/requestCancellation.ts. La última extensión envuelve `$transaction`: dentro de una petición del MCP, una
// transacción cuenta como UN trabajo de principio a fin y recupera el cupo antes de empezar; fuera, devuelve la promesa
// de Prisma tal cual (el resto de la plataforma no cambia).
const prisma = prismaBase
  .$extends(extensionResultadoGigante)
  .$extends(extensionCancellableReads)
  // hz:6ee38407:D1: antes de la de transacciones, para que el `tx` de una transacción interactiva también anote el aparato.
  .$extends(extensionAparatoDelPos)
  // hz:ddfcd1d0:D5: traduce el rechazo del disparador de ventas apagadas al 403 de siempre; también dentro de un `tx`.
  .$extends(extensionVentasApagadas)
  .$extends(extensionSerieRetirada)
  .$extends(extensionCuentaDeEncargo)
  // hz:17c2d399:D1: al ver una conexión muerta (P1017) limpia el juego por fuera; no cambia ni repite la operación.
  .$extends(extensionBaseReiniciada)
  .$extends(extensionCancellableTransactions) as unknown as PrismaClient

limpiarCon(prismaBase, datasourceUrl)

// Graceful shutdown to close database connections
process.on('beforeExit', async () => {
  await prisma.$disconnect()
})

process.on('SIGINT', async () => {
  await prisma.$disconnect()
  process.exit(0)
})

process.on('SIGTERM', async () => {
  await prisma.$disconnect()
  process.exit(0)
})

// For debugging (uncomment if needed):
// const prisma = new PrismaClient({
//   log: [
//     {
//       emit: 'stdout',
//       level: 'query',
//     },
//     {
//       emit: 'stdout',
//       level: 'info',
//     },
//     {
//       emit: 'stdout',
//       level: 'warn',
//     },
//     {
//       emit: 'stdout',
//       level: 'error',
//     },
//   ],
// });

export default prisma
