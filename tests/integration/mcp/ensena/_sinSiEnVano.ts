import prisma from '@/utils/prismaClient'
import type { Mundo } from './_mundo'

interface Pedido {
  /** Lo que se pide y el SERVIDOR rechazaría al confirmar. */
  pide: Record<string, unknown>
  /** El mismo pedido, ya posible: cambia los argumentos o, si es una función, el estado. */
  corregido: Record<string, unknown> | (() => Promise<Record<string, unknown>>)
}

/** hz:3d4be3d8:D1 · Lo que no se va a poder se contesta desde la primera respuesta, con su motivo y sin pedir un «sí». Lo posible sí lo pide. */
export function sinSiEnVano(
  mundo: Mundo,
  herramienta: string,
  caso: string,
  contesta: Record<string, unknown>,
  sembrar: () => Promise<Pedido>,
) {
  it(`${herramienta} · ${caso}`, async () => {
    const { pide, corregido } = await sembrar()
    const args = { venueId: mundo.m.venueId, ...pide }
    const bitacora = () => prisma.activityLog.count({ where: { venueId: mundo.m.venueId } })
    const antes = await bitacora()

    const no = await mundo.c.call(herramienta, args)
    expect(no).toMatchObject({ ok: false, ...contesta })
    expect(no).not.toHaveProperty('requiresConfirmation')
    expect(no).not.toHaveProperty('confirmationToken')
    expect(await bitacora()).toBe(antes)

    const cambio = typeof corregido === 'function' ? await corregido() : corregido
    const si = await mundo.c.call(herramienta, { ...args, ...cambio })
    expect(si).toMatchObject({ requiresConfirmation: true, confirmationToken: expect.any(String) })
  })
}
