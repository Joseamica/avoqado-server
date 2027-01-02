import type { Prisma, TerminalType } from '@prisma/client'

/**
 * Varias cajas (hz:de3ca3e4:D1, D-M18): con qué caja NACE un aparato, y la que toma al cambiar de tipo o de sucursal.
 *  - TPV: siempre la principal.
 *  - POS: la principal si su sucursal usó caja (una `CashDrawerSession` de cualquier caja, abierta, o abierta o cerrada en los
 *    últimos 30 días); si no, «Ninguna». La regla es por SUCURSAL, no por aparato (vc-r1 #11).
 *  - Impresoras y KDS: la principal (el default seguro de D-M2: pide caja, no esconde efectivo; no cobran).
 * La migración `…_varias_cajas_arranque` aplica la MISMA regla en SQL (`variasCajas.arranque.test.ts` las compara).
 */
export const DIAS_PARA_USAR_CAJA = 30

export const TIPOS_POS: ReadonlySet<TerminalType> = new Set<TerminalType>(['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'])

/** ¿La sucursal usa caja? Una de cualquiera de sus cajas: abierta, o abierta o cerrada en los últimos 30 días. */
export async function usaCaja(
  db: Pick<Prisma.TransactionClient, 'cashDrawerSession'>,
  venueId: string,
  ahora: Date = new Date(),
): Promise<boolean> {
  // Prisma guarda y compara UTC real: el corte no depende de la zona de la sesión de la base (Codex r1 #10).
  const desde = new Date(ahora.getTime() - DIAS_PARA_USAR_CAJA * 24 * 60 * 60 * 1000)
  return !!(await db.cashDrawerSession.findFirst({
    where: { venueId, OR: [{ status: 'OPEN' }, { openedAt: { gte: desde } }, { closedAt: { gte: desde } }] },
    select: { id: true },
  }))
}

export async function cajaPorDefectoDelNegocio(
  db: Pick<Prisma.TransactionClient, 'cashDrawerSession'>,
  venueId: string,
  tipo: TerminalType,
  ahora: Date = new Date(),
): Promise<{ cashRegisterId: null; sinCaja: boolean }> {
  if (!TIPOS_POS.has(tipo)) return { cashRegisterId: null, sinCaja: false }
  return { cashRegisterId: null, sinCaja: !(await usaCaja(db, venueId, ahora)) }
}
