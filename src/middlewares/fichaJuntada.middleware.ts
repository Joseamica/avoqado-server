/**
 * hz:95925cb6:D13, opción 1 del founder (18-dic-2026): un id de una ficha que se JUNTÓ con otra se vuelve, al entrar, el de la que quedó
 * (como la API de Square: el id viejo de un cliente fusionado devuelve el nuevo). Así ningún servicio decide con el id viejo: la tablet
 * con su lista vieja o su cola sin red, el panel abierto desde antes, una liga vieja.
 *
 * - `router.param('customerId', fichaJuntadaEnRuta)` en cada router con `:customerId`.
 * - `fichaJuntadaEnCuerpo`, global tras leer el cuerpo: `customerId` del cuerpo y de la consulta.
 * Lo que no pasa por aquí (un id dentro de otra estructura, un job) lo guarda la base en la que quedó (`ficha_juntada_a_la_que_quedo`)
 * y lo resuelve `candadoDeFichaEnTx` en los puntos y sellos. Si la base falla, sigue sin cambiar nada: nunca tumba la petición.
 */
import type { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'

async function laQueQuedo(id: unknown): Promise<string | null> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return null
  const c = await prisma.customer.findUnique({ where: { id }, select: { juntadaConId: true } })
  return c?.juntadaConId ?? null
}

export async function fichaJuntadaEnRuta(req: Request, _res: Response, next: NextFunction, customerId: string): Promise<void> {
  try {
    const queda = await laQueQuedo(customerId)
    if (queda) req.params.customerId = queda
  } catch (error) {
    logger.warn('[ficha juntada] no se pudo revisar el id de la ruta; sigue igual', { error: String(error) })
  }
  next()
}

export async function fichaJuntadaEnCuerpo(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const cuerpo = req.body as { customerId?: unknown } | undefined
    if (cuerpo && typeof cuerpo === 'object' && !Array.isArray(cuerpo)) {
      const queda = await laQueQuedo(cuerpo.customerId)
      if (queda) cuerpo.customerId = queda
    }
    const enConsulta = await laQueQuedo(req.query?.customerId)
    if (enConsulta) req.query.customerId = enConsulta
  } catch (error) {
    logger.warn('[ficha juntada] no se pudo revisar el id del cuerpo; sigue igual', { error: String(error) })
  }
  next()
}
