import { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { sinCamposReservados } from '@/services/access/camposReservados'

/**
 * Guardar la sucursal (`PUT /dashboard/venues/:venueId`) pide el permiso de lo que CAMBIA (hz:a3cf9914:D31, founder «A», 14-dic).
 *
 * - Los datos de la sucursal (abajo) piden «Editar datos de la sucursal» (`venues:edit-info`), la casilla que un GERENTE puede
 *   recibir, como «Editar la información de tu negocio» de Square.
 * - Todo lo demás (giro, papel, ventas, zona horaria, moneda, idioma, propinas, wifi, POS externo, llaves de cobro, `feature`, o un
 *   campo que no sea columna) sigue con `venues:manage`, que sólo traen ADMIN y DUEÑO: cambian cómo cobra o cuenta la sucursal.
 *   También el CORREO de la sucursal (Codex r1 #1): es el primer destinatario de los avisos del plan, que traen la liga al portal de
 *   Stripe y el importe del cobro fallido; cambiarlo es decidir quién recibe la facturación.
 *
 * Lo que llega IGUAL a lo guardado se QUITA del cuerpo antes de decidir: no pide nada y no se escribe. Así una pantalla que manda
 * todo su formulario (TpvConfiguration manda la zona horaria siempre) no exige un permiso por un campo que no tocó, ni regresa el
 * valor que otra persona cambió un instante antes. Sin cambios, pide el permiso de lo que mandó (un cuerpo vacío, el de datos).
 *
 * Decide con `tienePermisoEnVenue` (la misma evaluación de `checkPermission`; falla cerrado). El 403 dice en español qué casilla
 * falta; quien no tiene ninguna de las dos recibe uno genérico, que no revela qué campos se compararon.
 */
export const PERMISO_DATOS_DE_LA_SUCURSAL = 'venues:edit-info'
export const PERMISO_ADMINISTRAR_SUCURSAL = 'venues:manage'

export const DATOS_DE_LA_SUCURSAL: ReadonlySet<string> = new Set([
  'name',
  'address',
  'city',
  'state',
  'country',
  'zipCode',
  'latitude',
  'longitude',
  'phone',
  'website',
  'instagram',
  'logo',
  'logoFull',
  'image',
  'heroImageUrl',
  'primaryColor',
  'secondaryColor',
])

/** Escala de las columnas decimales (`@db.Decimal(10, 8)` y `(11, 8)`): Postgres redondea a ella al guardar (Codex r1 #6). */
const ESCALA_DECIMAL: Readonly<Record<string, number>> = { latitude: 8, longitude: 8 }

function igualALoGuardado(enviado: unknown, guardada: Record<string, unknown>, campo: string): boolean {
  if (!(campo in guardada)) return false // no es columna: nunca «igual»
  const guardado = guardada[campo]
  if (Prisma.Decimal.isDecimal(guardado)) {
    if (enviado === null || enviado === '' || (typeof enviado !== 'number' && typeof enviado !== 'string')) return false
    try {
      const nuevo = new Prisma.Decimal(enviado)
      const escala = ESCALA_DECIMAL[campo]
      return (guardado as Prisma.Decimal).equals(escala === undefined ? nuevo : nuevo.toDecimalPlaces(escala))
    } catch {
      return false
    }
  }
  if (enviado === null || typeof enviado !== 'object') return enviado === (guardado ?? null)
  return false // objetos y listas: cuentan como cambio (sólo los manda quien administra)
}

export function queNecesitaElGuardado(
  body: Record<string, unknown>,
  guardada: Record<string, unknown> | null,
): { cuerpo: Record<string, unknown>; permisos: string[] } {
  const cuerpo = Object.fromEntries(Object.entries(body).filter(([campo, valor]) => !guardada || !igualALoGuardado(valor, guardada, campo)))
  const pide = (campos: string[]) => {
    const datos = campos.length === 0 || campos.some(c => DATOS_DE_LA_SUCURSAL.has(c))
    const otros = campos.some(c => !DATOS_DE_LA_SUCURSAL.has(c))
    return [...(datos ? [PERMISO_DATOS_DE_LA_SUCURSAL] : []), ...(otros ? [PERMISO_ADMINISTRAR_SUCURSAL] : [])]
  }
  const cambiados = Object.keys(cuerpo)
  const enviados = Object.keys(body)
  // Sin cambios: el de lo que mandó, sin pedir los dos (un formulario completo sin tocar no exige venues:manage por la zona).
  const permisos = cambiados.length > 0 ? pide(cambiados) : enviados.some(c => DATOS_DE_LA_SUCURSAL.has(c)) ? pide([]) : pide(enviados)
  return { cuerpo, permisos }
}

const SIN_NINGUNO = 'No tienes permiso para editar esta sucursal. Pídeselo al dueño o a un administrador.'
const SIN_DATOS =
  'Necesitas el permiso «Editar datos de la sucursal» para cambiar el nombre, la dirección, el contacto, el logo, la portada o los colores. Pídeselo al dueño o a un administrador.'
const SIN_ADMINISTRAR =
  'Sólo el dueño o un administrador pueden cambiar el giro, el papel de la sucursal, las ventas, la zona horaria, la moneda y los demás ajustes de la sucursal.'

export const permisoDelGuardadoDeLaSucursal = async (req: Request, _res: Response, next: NextFunction) => {
  let rechazo: unknown
  try {
    const venueId = req.params.venueId
    const guardada = venueId ? await prisma.venue.findUnique({ where: { id: venueId } }) : null
    const { cuerpo, permisos } = queNecesitaElGuardado(req.body ?? {}, guardada as Record<string, unknown> | null)
    const tiene = new Map<string, boolean>()
    for (const p of [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL]) tiene.set(p, await tienePermisoEnVenue(req, p))
    const faltan = permisos.filter(p => !tiene.get(p))
    if (faltan.length > 0) {
      const ninguno = !tiene.get(PERMISO_DATOS_DE_LA_SUCURSAL) && !tiene.get(PERMISO_ADMINISTRAR_SUCURSAL)
      rechazo = new ForbiddenError(
        ninguno ? SIN_NINGUNO : faltan.map(p => (p === PERMISO_DATOS_DE_LA_SUCURSAL ? SIN_DATOS : SIN_ADMINISTRAR)).join(' '),
        'PERMISSION_DENIED',
      )
      // Como `checkPermission`: el rechazo de una escritura queda en la bitácora del dueño.
      void logAction({
        staffId: (req as any).authContext?.userId ?? null,
        venueId,
        action: 'PERMISSION_DENIED',
        entity: 'permission',
        entityId: faltan.join(','),
        data: { permission: faltan.join(','), method: req.method, path: req.originalUrl?.split('?')[0] } as Prisma.InputJsonValue,
      })
    } else {
      sinCamposReservados(req.body) // 400 de siempre aunque el campo reservado llegue igual a lo guardado
      req.body = cuerpo
    }
  } catch (error) {
    rechazo = error ?? new Error('No se pudo revisar el permiso para guardar la sucursal')
  }
  return rechazo ? next(rechazo) : next()
}
