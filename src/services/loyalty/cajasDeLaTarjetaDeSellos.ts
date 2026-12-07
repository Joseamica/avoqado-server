/**
 * Tarjeta de sellos, fase 1 (hz:ca384958:D2, D1b): qué cajas del negocio todavía NO aplican «qué da sello» ni el premio de un producto o
 * de una categoría. Una caja anterior (no manda `stampRewardPartsAware`) regala lo más caro de la cuenta aunque el premio sea un café, y
 * dice «esta compra le suma otro» aunque no sume. El DASHBOARD las lista junto al selector para que el dueño las actualice.
 *
 * `null` = esa app todavía no lo aplica (iOS va después): se fija al publicar su versión con este cambio, en el MISMO commit.
 */
import type { TerminalType } from '@prisma/client'

import { versionAlMenos } from '@/services/dashboard/receiptLayout/readiness.service'
import prisma from '@/utils/prismaClient'

export const TARJETA_DE_SELLOS_MIN_APP_VERSION: Record<'POS_ANDROID' | 'POS_IOS' | 'POS_DESKTOP', string | null> = {
  POS_ANDROID: '2.25.70',
  POS_IOS: null,
  POS_DESKTOP: '2.25.70', // WINDOWS es la misma app (avoqado-android/desktop) con su propio tipo
}

const CAJAS = Object.keys(TARJETA_DE_SELLOS_MIN_APP_VERSION) as TerminalType[]
/** Una caja que no se ve hace 30 días ya no cobra: listarla asusta sin informar (mismo criterio que el IVA por producto). */
const DIAS_VISTA = 30
const DIA_MS = 24 * 60 * 60 * 1000
// ponytail: tope de 200 cajas por negocio (hoy el que más tiene anda en decenas); paginar si alguno se acerca.
const TOPE = 200

export interface CajaQueNoAplica {
  name: string
  platform: string
  appVersion: string | null
}

/** ¿Esta caja ya aplica las reglas nuevas? Sin versión, sin mínima o sin prefijo numérico: no (no se adivina). */
export function cajaAplicaLaTarjetaDeSellos(type: string, version: string | null | undefined): boolean {
  return versionAlMenos(version, (TARJETA_DE_SELLOS_MIN_APP_VERSION as Record<string, string | null>)[type] ?? null)
}

export async function cajasQueNoAplicanLaTarjeta(venueId: string, ahora = new Date()): Promise<CajaQueNoAplica[]> {
  const cajas = await prisma.terminal.findMany({
    where: {
      venueId,
      type: { in: CAJAS },
      status: { not: 'RETIRED' },
      lastHeartbeat: { gte: new Date(ahora.getTime() - DIAS_VISTA * DIA_MS) },
    },
    select: { name: true, type: true, version: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: TOPE,
  })
  return cajas
    .filter(c => !cajaAplicaLaTarjetaDeSellos(c.type, c.version))
    .map(c => ({ name: c.name, platform: plataformaDeLaCaja(c.type, c.version), appVersion: c.version }))
}

/**
 * WINDOWS se registra como POS_ANDROID con la versión «…-escritorio» (medido en producción el 5-dic: 18 de 18). Mismo criterio que
 * `support/deviceContext.service.ts` y `scripts/versiones-vivas.py`, para que el DUEÑO no lea «POS Android» en una PC.
 */
function plataformaDeLaCaja(type: string, version: string | null): string {
  return type === 'POS_ANDROID' && version?.includes('escritorio') ? 'POS_DESKTOP' : type
}
