/**
 * Varias cajas (hz:de3ca3e4:D1, Task 10, D-M18): con qué caja NACE un aparato.
 *  - TPV: siempre la principal (sin consultar).
 *  - POS: la principal si su sucursal usó caja (una `CashDrawerSession` abierta, abierta o cerrada) en los últimos 30 días; si no,
 *    «Ninguna».
 * Los límites de 29/31 días y la zona de la sesión de la base se prueban contra Postgres (`variasCajas.arranque.test.ts`).
 */
import type { Prisma, TerminalType } from '@prisma/client'
import { cajaPorDefectoDelNegocio, DIAS_PARA_USAR_CAJA } from '@/services/shared/cajaPorDefecto'

function db(sesion: { id: string } | null) {
  const findFirst = jest.fn().mockResolvedValue(sesion)
  return { findFirst, db: { cashDrawerSession: { findFirst } } as unknown as Pick<Prisma.TransactionClient, 'cashDrawerSession'> }
}

describe('cajaPorDefectoDelNegocio', () => {
  it.each<TerminalType>(['TPV_ANDROID', 'TPV_IOS'])('%s: siempre la principal, sin consultar la sucursal', async tipo => {
    const { db: cliente, findFirst } = db(null)
    await expect(cajaPorDefectoDelNegocio(cliente, 'v1', tipo)).resolves.toEqual({ cashRegisterId: null, sinCaja: false })
    expect(findFirst).not.toHaveBeenCalled()
  })

  it.each<TerminalType>(['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'])('%s en una sucursal que usó caja: la principal', async tipo => {
    const { db: cliente } = db({ id: 's1' })
    await expect(cajaPorDefectoDelNegocio(cliente, 'v1', tipo)).resolves.toEqual({ cashRegisterId: null, sinCaja: false })
  })

  it.each<TerminalType>(['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'])('%s en una sucursal sin caja en 30 días: «Ninguna»', async tipo => {
    const { db: cliente } = db(null)
    await expect(cajaPorDefectoDelNegocio(cliente, 'v1', tipo)).resolves.toEqual({ cashRegisterId: null, sinCaja: true })
  })

  it('pregunta por ESA sucursal: una sesión abierta, o abierta o cerrada desde hace 30 días exactos (reloj real, UTC)', async () => {
    const { db: cliente, findFirst } = db(null)
    const ahora = new Date('2026-12-05T18:00:00.000Z')
    await cajaPorDefectoDelNegocio(cliente, 'v1', 'POS_ANDROID', ahora)
    const desde = new Date('2026-11-05T18:00:00.000Z')
    expect(DIAS_PARA_USAR_CAJA).toBe(30)
    expect(findFirst).toHaveBeenCalledWith({
      where: { venueId: 'v1', OR: [{ status: 'OPEN' }, { openedAt: { gte: desde } }, { closedAt: { gte: desde } }] },
      select: { id: true },
    })
  })

  it('impresoras y pantallas de cocina no manejan efectivo pero se quedan en la principal (el default seguro), sin consultar', async () => {
    const { db: cliente, findFirst } = db(null)
    for (const tipo of ['PRINTER_RECEIPT', 'PRINTER_KITCHEN', 'KDS'] as TerminalType[]) {
      await expect(cajaPorDefectoDelNegocio(cliente, 'v1', tipo)).resolves.toEqual({ cashRegisterId: null, sinCaja: false })
    }
    expect(findFirst).not.toHaveBeenCalled()
  })
})
