/**
 * hz:3d4be3d8:D3 · Qué aparatos del negocio ya ponen SOLOS un descuento marcado para la caja. Misma forma que `ReceiptDevices`.
 * Versión desconocida o sin mínimo = no lo hace: decirle al dueño que ya entra cuando no lo sabemos es peor que pedirle actualizar.
 */
import { normalizeTerminalBrand } from '@/lib/providerDeviceCompatibility'
import { type ReceiptDevices, TIPOS_QUE_INTERPRETAN, versionAlMenos } from '@/services/dashboard/receiptLayout/readiness.service'
import { cajasActivas } from '@/services/loyalty/cajasDeLaTarjetaDeSellos'
import prisma from '@/utils/prismaClient'

/**
 * Primera versión PUBLICADA de ANDROID que lo pone sola (WINDOWS también: se registra como `POS_ANDROID`). `null` = todavía ninguna;
 * se pone al publicarla. La variable `AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION` manda. Terminales, iPad y `POS_DESKTOP`: no en la fase 1.
 */
export const AUTOMATICO_MIN_POS_ANDROID_VERSION: string | null = null

export async function aparatosQuePonenSoloElDescuento(
  venueId: string,
  env: NodeJS.ProcessEnv = process.env,
  ahora = new Date(),
): Promise<ReceiptDevices> {
  const minima = env.AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION ?? AUTOMATICO_MIN_POS_ANDROID_VERSION
  // Las cajas «activas» de la tarjeta de sellos (sin retiradas y vistas en 30 días), más las terminales: el panel las nombra aparte.
  // ponytail: tope de 200 por negocio, el de la lista del ticket; si alguno se acerca, contar con `groupBy` como el combo de sellos.
  const aparatos = await prisma.terminal.findMany({
    where: { ...cajasActivas(venueId, ahora), type: { in: [...TIPOS_QUE_INTERPRETAN] } },
    select: { name: true, type: true, brand: true, version: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: 200,
  })

  const devices: ReceiptDevices = { supporting: 0, notSupporting: [] }
  for (const a of aparatos) {
    if (a.type === 'POS_ANDROID' && versionAlMenos(a.version, minima)) devices.supporting += 1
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
