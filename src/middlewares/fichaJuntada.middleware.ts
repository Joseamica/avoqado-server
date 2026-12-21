/**
 * El id de una ficha que se JUNTÓ con otra, al entrar (hz:95925cb6:D13; dirección 1 del founder, 18-dic-2026, parada 2:
 * docs/audit/2026-12-17-juntar-fichas-de-clientes/direccion.md). Tres usos del id, tres respuestas:
 *
 * - Leer (GET) la ficha vieja lleva a la que quedó, como Square (su API devuelve el cliente nuevo; su panel abre el combinado).
 * - Cambiar a mano la ficha vieja (editar, eliminar, ajustar, canjear desde el panel o el POS) responde 409 `CUSTOMER_MERGED`
 *   «Ábrela de nuevo»: una página abierta desde antes nunca borra ni cambia la que quedó (`fichaJuntadaEnRuta`).
 * - La cuenta de la TPV (quitar a la clienta de una cuenta) y el cuerpo o la consulta sin llave siguen a la que quedó
 *   (`fichaJuntadaEnCuenta`, `fichaJuntadaEnCuerpo`).
 *
 * Un cuerpo con llave (`httpOperation` o la cabecera `Idempotency-Key`) llega TAL CUAL: su recibo guarda la petición original y un reintento la
 * reconoce; el servicio resuelve la ficha dentro de su transacción. Lo que no pasa por aquí (un id dentro de otra estructura, un
 * job, el MCP) lo guarda la base en la que quedó (`ficha_juntada_a_la_que_quedo`) y lo resuelve el servicio que decide.
 * Si la base falla, sigue sin cambiar nada: nunca tumba la petición.
 */
import type { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import { ConflictError } from '@/errors/AppError'
import { TEXTO_FICHA_JUNTADA } from '@/services/customer/fichaVigente'
import prisma from '@/utils/prismaClient'

/** La que quedó, buscada en el negocio de la ruta cuando lo trae (Codex r5 #4: una ficha de otro negocio no dice nada). */
async function laQueQuedo(id: unknown, venueId?: unknown): Promise<string | null> {
  if (typeof id !== 'string' || id.length === 0 || id.length > 64) return null
  const enNegocio = typeof venueId === 'string' ? { venueId } : {}
  const c = await prisma.customer.findFirst({ where: { id, ...enNegocio }, select: { juntadaConId: true } })
  return c?.juntadaConId ?? null
}

/** Un reintento con llave (`Idempotency-Key` o recibo HTTP) llega TAL CUAL: su recibo contesta lo ya hecho (Codex r5 #1). */
const conLlave = (req: Request) =>
  Boolean(req.headers['idempotency-key']) ||
  (typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) && 'httpOperation' in req.body)

async function revisarRuta(req: Request, next: NextFunction, customerId: string, cambiarAMano: boolean): Promise<void> {
  let queda: string | null = null
  try {
    queda = await laQueQuedo(customerId, req.params.venueId)
  } catch (error) {
    logger.warn('[ficha juntada] no se pudo revisar el id de la ruta; sigue igual', { error: String(error) })
  }
  if (queda && cambiarAMano) return next(new ConflictError(TEXTO_FICHA_JUNTADA, 'CUSTOMER_MERGED'))
  if (queda) req.params.customerId = queda
  next()
}

const soloLee = (req: Request) => req.method === 'GET' || req.method === 'HEAD'

/**
 * Rutas de la ficha (panel, POS, pase), como `router.param`: leer lleva a la que quedó. Corre ANTES de la entrada y del permiso,
 * así que sólo cambia el id que se lee (la respuesta es la misma: 401/403 o la ficha que quedó). Un cambio pasa tal cual: lo
 * decide `fichaJuntadaTrasPermiso`.
 */
export async function fichaJuntadaEnRuta(req: Request, _res: Response, next: NextFunction, customerId: string): Promise<void> {
  if (!soloLee(req)) return next()
  return revisarRuta(req, next, customerId, false)
}

/**
 * Cambiar a mano una ficha juntada (editar, eliminar, ajustar, canjear) responde 409 «Ábrela de nuevo». Va en la ruta DESPUÉS de
 * la entrada y del permiso (Codex r6 #4): «esta ficha se juntó» es un dato del negocio y sólo lo oye quien ya pudo cambiarla.
 * Un cambio con llave no se toca: si es nuevo, el servicio dice «Ábrela de nuevo» dentro de su transacción.
 */
export async function fichaJuntadaTrasPermiso(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (conLlave(req)) return next()
  return revisarRuta(req, next, req.params.customerId, true)
}

/** Rutas de la TPV sobre una cuenta: la cuenta ya tiene a la que quedó, así que el id viejo se vuelve el suyo. */
export function fichaJuntadaEnCuenta(req: Request, _res: Response, next: NextFunction, customerId: string): Promise<void> {
  return revisarRuta(req, next, customerId, false)
}

export async function fichaJuntadaEnCuerpo(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const cuerpo = req.body as { customerId?: unknown } | undefined
    // Con llave (cabecera o recibo HTTP) llega tal cual: la huella del reintento es la de la petición original (Codex r7).
    if (cuerpo && typeof cuerpo === 'object' && !Array.isArray(cuerpo) && !conLlave(req)) {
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
