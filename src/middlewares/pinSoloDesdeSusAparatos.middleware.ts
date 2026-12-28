import { TerminalStatus } from '@prisma/client'
import type { NextFunction, Request, Response } from 'express'

import { ConflictError } from '@/errors/AppError'
import { terminalQuePuedeEntrar } from '@/services/tpv/auth.tpv.service'
import prisma from '@/utils/prismaClient'
import { readDeviceIdentityFromRequest } from './registerDevice.middleware'

/**
 * hz:4c6cc82a:D2: el PIN del personal se revisa en aparatos de esa sucursal. Los dos van ANTES del tope de intentos
 * (`pinLoginRateLimiter`), que es para quien teclea en un aparato suyo.
 */

const SIN_REGISTRAR =
  'Este aparato todavía no está dado de alta en esta sucursal. Espera un minuto y vuelve a intentar; si sigue igual, cierra sesión y entra otra vez con tu cuenta.'
/** Volver a entrar no lo regresa: de «Retirado» sólo lo quita un superadmin. */
const RETIRADO = 'Este aparato está retirado de esta sucursal. Usa otro aparato o escribe a soporte de Avoqado.'

/**
 * Reloj checador del POS. 🔴 409 a propósito: con un 401 la app olvida el PIN que guarda para checar sin internet, con un 403 enseña «No
 * tienes permiso» y con un 5xx cree que no hay internet.
 */
export async function exigirAparatoDeLaSucursal(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const deviceUid = readDeviceIdentityFromRequest(req)?.deviceUid
    const aparato =
      deviceUid && (await prisma.terminal.findUnique({ where: { venueId_deviceUid: { venueId, deviceUid } }, select: { status: true } }))
    if (!aparato) throw new ConflictError(SIN_REGISTRAR, 'APARATO_SIN_REGISTRAR')
    if (aparato.status === TerminalStatus.RETIRED) throw new ConflictError(RETIRADO, 'APARATO_RETIRADO')
    next()
  } catch (error) {
    next(error)
  }
}

/** Entrada con PIN de la terminal. Va después de validar el cuerpo: necesita la serie. */
export async function exigirTerminalQuePuedeEntrar(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    await terminalQuePuedeEntrar(req.params.venueId, req.body.serialNumber)
    next()
  } catch (error) {
    next(error)
  }
}
