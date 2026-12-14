import { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ForbiddenError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { permisosEnElVenue } from '@/middlewares/permissionFlag.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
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
 * Lo que llega IGUAL a lo guardado se QUITA del cuerpo antes de decidir (sólo en lo que quien guarda ya puede leer, Codex r5 #2):
 * no pide nada y no se escribe. Así una pantalla que manda
 * todo su formulario (TpvConfiguration manda la zona horaria siempre) no exige un permiso por un campo que no tocó, ni regresa el
 * valor que otra persona cambió un instante antes. Sin cambios no se escribe nada y basta cualquiera de los dos (Codex r6 #4).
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
  'logo',
  'logoFull',
  'heroImageUrl',
  'primaryColor',
  'secondaryColor',
])

/** Escala de las columnas decimales (`@db.Decimal(10, 8)` y `(11, 8)`): Postgres redondea a ella al guardar (Codex r1 #6). */
const ESCALA_DECIMAL: Readonly<Record<string, number>> = { latitude: 8, longitude: 8 }
/** Lo que cabe en la columna y en el mundo (Codex r3 #9): fuera de esto, 400 y no un 500 de la base. */
const RANGO: Readonly<Record<string, number>> = { latitude: 90, longitude: 180 }

export function igualALoGuardado(enviado: unknown, guardada: Record<string, unknown>, campo: string): boolean {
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

/**
 * `legibles`: los campos que quien guarda ya puede leer. Sólo en ésos «igual a lo guardado» se quita (Codex r5 #2): en uno que no
 * puede leer, la respuesta (200 si adivinó su valor, 403 si no) se lo enseñaría. Sin `legibles`, todos (quien administra lee todo).
 */
export function queNecesitaElGuardado(
  body: Record<string, unknown>,
  guardada: Record<string, unknown> | null,
  legibles?: ReadonlySet<string>,
): { cuerpo: Record<string, unknown>; permisos: string[] } {
  const cuerpo = Object.fromEntries(
    Object.entries(body).filter(
      ([campo, valor]) => !guardada || (legibles && !legibles.has(campo)) || !igualALoGuardado(valor, guardada, campo),
    ),
  )
  const pide = (campos: string[]) => {
    const datos = campos.length === 0 || campos.some(c => DATOS_DE_LA_SUCURSAL.has(c))
    const otros = campos.some(c => !DATOS_DE_LA_SUCURSAL.has(c))
    return [...(datos ? [PERMISO_DATOS_DE_LA_SUCURSAL] : []), ...(otros ? [PERMISO_ADMINISTRAR_SUCURSAL] : [])]
  }
  // Sin cambios no se escribe nada: basta cualquiera de los dos, y el middleware niega a quien no tiene ninguno (Codex r6 #4).
  const cambiados = Object.keys(cuerpo)
  return { cuerpo, permisos: cambiados.length > 0 ? pide(cambiados) : [] }
}

export const MENSAJE_SIN_PERMISO_DEL_PORTAL =
  'Para poner o cambiar la tarjeta del plan necesitas los permisos «Gestionar Suscripciones» y «Gestionar Métodos de Pago». Pídeselos al dueño o a tu administrador.'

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
    // Los dos de UNA lectura del puesto (Codex r2 #1).
    const tiene = venueId ? await permisosEnElVenue(req, venueId, [PERMISO_DATOS_DE_LA_SUCURSAL, PERMISO_ADMINISTRAR_SUCURSAL]) : {}
    const { cuerpo, permisos } = queNecesitaElGuardado(
      req.body ?? {},
      guardada as Record<string, unknown> | null,
      tiene[PERMISO_ADMINISTRAR_SUCURSAL] ? undefined : VISTA_DE_DATOS,
    )
    const ninguno = !tiene[PERMISO_DATOS_DE_LA_SUCURSAL] && !tiene[PERMISO_ADMINISTRAR_SUCURSAL]
    const faltan = ninguno ? [PERMISO_DATOS_DE_LA_SUCURSAL] : permisos.filter(p => !tiene[p])
    if (faltan.length > 0) {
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
      // Codex r7 #1: lo «igual» de arriba se midió sin la fila tomada; sólo decide el permiso. Los datos que este puesto puede escribir
      // siguen al servicio aunque parezcan iguales: él compara con la fila tomada y no escribe lo que de verdad quedó igual. Así un
      // «Quitar» el logo que llega mientras la subida todavía no se confirma no se pierde.
      if (tiene[PERMISO_DATOS_DE_LA_SUCURSAL])
        for (const [campo, valor] of Object.entries(req.body ?? {})) if (DATOS_DE_LA_SUCURSAL.has(campo)) cuerpo[campo] = valor
      // Codex r4 #4: los datos son texto (o null para quitarlo); otra cosa es un 400 aquí, no un 500 de la base.
      for (const [campo, valor] of Object.entries(cuerpo)) {
        if (!DATOS_DE_LA_SUCURSAL.has(campo) || campo in ESCALA_DECIMAL) continue
        if (valor !== null && typeof valor !== 'string') throw new BadRequestError(`«${campo}» debe ser texto.`)
      }
      // Codex r2 #10: una latitud o longitud que no es número es un 400 aquí, no un 500 de Prisma.
      for (const campo of Object.keys(ESCALA_DECIMAL)) {
        const valor = cuerpo[campo]
        if (valor === undefined || valor === null) continue
        const esNumero =
          typeof valor === 'number'
            ? Number.isFinite(valor)
            : typeof valor === 'string' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(valor.trim()) // «1e-8»: así sale de la ficha (Codex r8 #4)
        const nombre = campo === 'latitude' ? 'Latitud' : 'Longitud'
        if (!esNumero) throw new BadRequestError(`«${nombre}» debe ser un número.`)
        // Codex r9 #3: una coordenada vieja fuera de rango que llega igual a la guardada no frena el guardado de lo demás.
        const igual = guardada !== null && igualALoGuardado(valor, guardada as Record<string, unknown>, campo)
        if (!igual && Math.abs(Number(valor)) > RANGO[campo])
          throw new BadRequestError(`«${nombre}» debe estar entre -${RANGO[campo]} y ${RANGO[campo]}.`)
      }
      req.body = cuerpo
      // Quien no administra la sucursal recibe de vuelta sólo los datos (Codex r4 #1).
      if (!tiene[PERMISO_ADMINISTRAR_SUCURSAL]) (req as any).soloDatosDeLaSucursal = true
    }
  } catch (error) {
    rechazo = error ?? new Error('No se pudo revisar el permiso para guardar la sucursal')
  }
  return rechazo ? next(rechazo) : next()
}

const pideVerLaSucursal = checkPermission('venues:read')

/**
 * `GET /venues/:venueId` (hz:a3cf9914:D31, Codex r3 #1): «Este local» lee la sucursal para editarla. Quien tiene «Editar datos de la
 * sucursal» la lee sin necesitar `venues:read`, que además abre `GET /venues` (todas las sucursales de la organización): darle esa
 * casilla a un GERENTE de una sola sucursal no debe enseñarle las demás. Los demás pasan por el `checkPermission('venues:read')` de
 * siempre (mismo 403, mismo PIN, misma bitácora): las apps que leen esta ruta no notan nada.
 */
export const verLaSucursal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const venueId = req.params.venueId
    if (venueId) {
      const tiene = await permisosEnElVenue(req, venueId, ['venues:read', PERMISO_DATOS_DE_LA_SUCURSAL])
      // Con la casilla y sin `venues:read`: sólo los datos que «Este local» usa (Codex r4 #1), nunca KYC, Stripe ni aparatos.
      if (!tiene['venues:read'] && tiene[PERMISO_DATOS_DE_LA_SUCURSAL]) {
        ;(req as any).soloDatosDeLaSucursal = true
        return next()
      }
    }
  } catch (error) {
    return next(error)
  }
  return pideVerLaSucursal(req, res, next)
}

/**
 * Lo que «Este local» lee y guarda (Codex r4 #1): los datos, lo que la pantalla enseña apagado (giro, papel, ventas, zona horaria,
 * moneda, correo). Para quien entra sólo con «Editar datos de la sucursal»: no lleva KYC, Stripe, aparatos ni ajustes (Codex r6 #2:
 * quien no lee la configuración no ve el bloque de ajustes de «Información básica»).
 */
export const CAMPOS_DE_LA_VISTA_DE_DATOS: readonly string[] = [
  'id',
  'slug',
  ...DATOS_DE_LA_SUCURSAL,
  'email',
  'type',
  'operationalRole',
  'salesEnabled',
  'timezone',
  'currency',
]
const VISTA_DE_DATOS: ReadonlySet<string> = new Set(CAMPOS_DE_LA_VISTA_DE_DATOS)
export const vistaDeDatosDeLaSucursal = <T extends Record<string, unknown>>(venue: T): Partial<T> =>
  Object.fromEntries(Object.entries(venue).filter(([campo]) => VISTA_DE_DATOS.has(campo))) as Partial<T>
;(verLaSucursal as any).requiredPermission = 'venues:read'
;(verLaSucursal as any).alsoAccepts = [PERMISO_DATOS_DE_LA_SUCURSAL]
