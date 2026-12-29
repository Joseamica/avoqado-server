/**
 * hz:3d4be3d8:D3 · Qué aparatos del negocio ya ponen SOLOS un descuento marcado para la caja. Misma forma que `ReceiptDevices`.
 * Versión desconocida = no lo hace: decirle al dueño que ya entra cuando no lo sabemos es peor que pedirle actualizar.
 */
import logger from '@/config/logger'
import { normalizeTerminalBrand } from '@/lib/providerDeviceCompatibility'
import { type ReceiptDevices, TIPOS_QUE_INTERPRETAN, versionAlMenos } from '@/services/dashboard/receiptLayout/readiness.service'
import { cajasActivas } from '@/services/loyalty/cajasDeLaTarjetaDeSellos'
import prisma from '@/utils/prismaClient'

/**
 * Primera versión que lo pone sola. ANDROID (WINDOWS también: se registra como `POS_ANDROID`) y, con hz:2eb4740a:D13, la terminal de cobro
 * (PAX y Nexgo salen de la misma versión). iPad y `POS_DESKTOP`, todavía no.
 * 🔴 Al publicar cada una se comprueba que traiga el trabajo (una urgente podría salir antes con ese número); si no, se corrige aquí o con su
 * variable, que manda.
 */
const DESDE: Record<string, { variable: string; version: string }> = {
  POS_ANDROID: { variable: 'AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION', version: '2.25.88' },
  TPV_ANDROID: { variable: 'AUTO_DISCOUNT_MIN_TPV_ANDROID_VERSION', version: '2.25.4' },
}

export async function aparatosQuePonenSoloElDescuento(
  venueId: string,
  env: NodeJS.ProcessEnv = process.env,
  ahora = new Date(),
): Promise<ReceiptDevices> {
  const minimaDe = new Map<string, string | null>()
  for (const [tipo, { variable, version }] of Object.entries(DESDE)) {
    // Sólo `x.y.z`: el comparador lee `2,26,0` como 2.0.0, así que un dedazo en la variable lo prendería en todos los de ese tipo.
    const escrita = env[variable] ?? version
    minimaDe.set(tipo, escrita.trim().match(/^\d+\.\d+\.\d+$/)?.[0] ?? null)
    if (!minimaDe.get(tipo)) logger.warn(`[descuento en la caja] ${variable} mal escrita (${JSON.stringify(escrita)}): ninguno cuenta`)
  }
  // Las cajas «activas» de la tarjeta de sellos (sin retiradas y vistas en 30 días), más las terminales.
  // ponytail: tope de 200 por negocio, el de la lista del ticket; si alguno se acerca, contar con `groupBy` como el combo de sellos.
  const aparatos = await prisma.terminal.findMany({
    where: { ...cajasActivas(venueId, ahora), type: { in: [...TIPOS_QUE_INTERPRETAN] } },
    select: { name: true, type: true, brand: true, version: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: 200,
  })

  const devices: ReceiptDevices = { supporting: 0, notSupporting: [] }
  for (const a of aparatos) {
    if (versionAlMenos(a.version, minimaDe.get(a.type))) devices.supporting += 1
    // El tipo va tal cual (una PC sigue siendo `POS_ANDROID`): con él decide el panel a quién pedirle que actualice.
    else
      devices.notSupporting.push({
        name: a.name,
        platform: a.type,
        brand: normalizeTerminalBrand(a.brand) ?? null,
        appVersion: a.version,
      })
  }
  return devices
}
