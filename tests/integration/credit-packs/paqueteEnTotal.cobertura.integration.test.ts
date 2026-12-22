/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: qué saldo paga una clase y qué paquete se vende cuando un renglón sirve para varias.
 *
 * Lo que un mock no ve: que la clase pedida y la que acepta paquetes sean LA MISMA, y que `every` + `OR` de Prisma deje vender mientras quede
 * una clase usable en cada renglón.
 */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { saldosQueCubren } from '@/services/credits/coberturaDelSaldo'
import { aceptaPaquetes, PAQUETE_TODO_CANJEABLE, PAQUETE_VENDIBLE_EN_LINEA, seVendeEnLinea } from '@/services/credits/paqueteVendible'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const APAGADA = { allowCreditRedemption: false }

describe('D5 · un saldo o un renglón para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>

  beforeEach(async () => {
    estudio = await sembrarEstudio('cobertura')
  })
  afterEach(() => estudio.limpiar())

  const cambiar = (id: string, data: Prisma.ProductUpdateInput) => prisma.product.update({ where: { id }, data })
  /** Cuántos saldos de Ana salen al pedir esas clases. */
  const saldos = (ids?: string[]) =>
    prisma.creditItemBalance.count({ where: { creditPackPurchase: { customerId: estudio.ana.id }, ...saldosQueCubren(ids) } })
  const cuenta = (id: string, regla: Prisma.CreditPackWhereInput) => prisma.creditPack.count({ where: { id, ...regla } })

  it('un saldo sale al pedir cualquiera de sus clases, y no con otra', async () => {
    const { hatha, yin, vinyasa } = estudio.clases
    await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })
    expect([await saldos([hatha]), await saldos([yin]), await saldos([vinyasa, yin]), await saldos([vinyasa])]).toEqual([1, 1, 1, 0])
  })

  it('🔴 la clase pedida y la que acepta paquetes son LA MISMA', async () => {
    const { hatha, yin } = estudio.clases
    await estudio.saldo({ cubre: [hatha, yin], cantidad: 8 })

    await cambiar(hatha, APAGADA)
    expect([await saldos([hatha]), await saldos([yin]), await saldos()]).toEqual([0, 1, 1])

    await cambiar(yin, APAGADA)
    expect([await saldos([hatha]), await saldos([yin]), await saldos()]).toEqual([0, 0, 0])
  })

  it('un saldo normal: con su producto archivado sigue saliendo, y apagado no, como hoy', async () => {
    const { masaje } = estudio.servicios
    await estudio.saldo({ cubre: [masaje], cantidad: 5 })

    await cambiar(masaje, { deletedAt: new Date() })
    expect([await saldos([masaje]), await saldos()]).toEqual([1, 1])

    await cambiar(masaje, APAGADA)
    expect([await saldos([masaje]), await saldos()]).toEqual([0, 0])
  })

  it('🔴 el paquete se vende mientras a cada renglón le quede UNA clase usable', async () => {
    const { hatha, yin } = estudio.clases
    const id = await estudio.paquete([{ cubre: [hatha, yin], quantity: 8 }])
    const seVende = () => cuenta(id, PAQUETE_VENDIBLE_EN_LINEA)
    expect(await seVende()).toBe(1)

    await cambiar(hatha, APAGADA)
    expect(await seVende()).toBe(1)

    await cambiar(yin, { deletedAt: new Date() })
    expect(await seVende()).toBe(0) // Hatha apagada y Yin archivada

    await cambiar(yin, { ...APAGADA, deletedAt: null })
    expect(await seVende()).toBe(0) // las dos apagadas
  })

  it('lo que se enseña (predicado) y lo que se vende (`where`) dicen lo mismo de una clase, en sus 8 combinaciones', async () => {
    const { hatha } = estudio.clases
    const id = await estudio.paquete([{ cubre: [hatha], quantity: 8 }])
    for (const allowCreditRedemption of [true, false])
      for (const active of [true, false])
        for (const deletedAt of [null, new Date()]) {
          const p = await cambiar(hatha, { allowCreditRedemption, active, deletedAt })
          const enLaBase = [await cuenta(id, PAQUETE_TODO_CANJEABLE), await cuenta(id, PAQUETE_VENDIBLE_EN_LINEA)]
          expect({ allowCreditRedemption, active, deletedAt, enLaBase }).toMatchObject({
            enLaBase: [Number(aceptaPaquetes(p)), Number(seVendeEnLinea(p))],
          })
        }
  })
})
