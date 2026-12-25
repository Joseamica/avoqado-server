/**
 * Huella en lugar del PIN (hz:45c542ef:D1): las rutas de la caja (POS de WINDOWS en fase 1). Delgado: lee la petición y llama al
 * servicio (`plantillaDactilar.service.ts`). La sesión es `authContext.sid`; la caja sale del aparato GUARDADO en esa sesión, y
 * prueba que es ella con el secreto que recibió al activarse (`X-Dactilar-Caja`, revisión final #2). Ese encabezado nunca se loguea.
 */
import { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import logger from '../../config/logger'
import { rolEfectivoDeFicha } from '../../services/access/rangoEnLaSucursal'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { getRoleDisplayNamesForVenues } from '../../services/dashboard/venueRoleConfig.dashboard.service'
import * as servicio from '../../services/mobile/dactilar/plantillaDactilar.service'
import { VERSION_VIGENTE_DEL_PERMISO } from '../../services/mobile/dactilar/textosDelPermiso'

const ctx = (req: Request) => (req as any).authContext ?? {}
const sesionId = (req: Request): string | null => ctx(req).sid ?? null
/** El secreto de la caja (`X-Dactilar-Caja`); dos copias del encabezado llegan juntas y no coinciden con nada. */
const secreto = (req: Request): string | null => {
  const valor = req.headers['x-dactilar-caja']
  return typeof valor === 'string' && valor ? valor : null
}
/** El gerente de la autorización por PIN (ya gastada por `checkPermission`) o, sin ella, la ficha de quien tiene la sesión. */
const autoriza = (req: Request) =>
  servicio.quienAutoriza({
    venueId: req.params.venueId,
    staffId: ctx(req).userId,
    overrideAuthorizedBy: ctx(req).overrideAuthorizedBy ?? null,
  })

/** El rol en esta sucursal de quien autoriza: el del gerente de la autorización por PIN o, sin ella, el que resolvió `checkPermission`. */
async function rolDeQuienAutoriza(req: Request): Promise<StaffRole | null> {
  const deLaSesion = ((req as any).resolvedRole as StaffRole | undefined) ?? null
  const gerente = ctx(req).overrideAuthorizedBy
  // Si la ficha del gerente no aparece o ya está dada de baja, el candado no se salta: cuenta el rol de la sesión.
  return (gerente && (await rolEfectivoDeFicha(req.params.venueId, gerente, { soloActiva: true }))) || deLaSesion
}

/** Primero de toda ruta `/dactilar` (tras el JWT y la membresía): sin llave del servidor, 422 HUELLA_NO_DISPONIBLE. */
export function exigirDactilar(_req: Request, _res: Response, next: NextFunction) {
  next(servicio.dactilarDisponible() ? undefined : servicio.errorDeHuella('HUELLA_NO_DISPONIBLE'))
}

const permisoDeRegistrar = checkPermission('teams:update')

/** Para `checkPermission('teams:update', …)` de empezar el alta: si la persona del alta es la de la sesión, su StaffVenue (lo deja
 *  `revisarPersonaDelAlta`); sólo se gasta una autorización que pidió ella. Si no, null. */
export const gastarAutorizacionDelAltaPropia = (_req: Request, res: Response): string | null =>
  typeof res.locals.altaPropiaDe === 'string' ? res.locals.altaPropiaDe : null

/**
 * Antes de `checkPermission`: la caja, el aviso que la persona vio, la persona y su PIN. Así un PIN mal tecleado o un aviso que
 * cambió mientras se leía no gastan la autorización del gerente; el PIN se compara sólo aquí.
 * Sin una autorización VIVA en la petición (`X-Permission-Override`; uno inventado no cuenta), primero el permiso de la sesión:
 * si no lo tiene, el MISMO 403 de `checkPermission` sin comparar el PIN de nadie (no hay nada que gastar). Si no, una cajera sin
 * el permiso podría probar si un PIN es de una compañera (422 contra 403).
 */
export async function revisarPersonaDelAlta(req: Request, res: Response, next: NextFunction) {
  try {
    const encabezado = req.headers['x-permission-override']
    const tokens = (typeof encabezado === 'string' ? encabezado : '')
      .split(',')
      .map(t => t.trim())
      .filter(Boolean)
    if (!(await servicio.hayAutorizacionViva({ venueId: req.params.venueId, tokens }))) {
      let tienePermiso = false
      await permisoDeRegistrar(req, res, () => {
        tienePermiso = true
      })
      if (!tienePermiso) return // `checkPermission` ya contestó (403, o 500 si no pudo revisar)
    }
    const { texto, persona } = await servicio.revisarPersonaDelAlta({
      venueId: req.params.venueId,
      sesionId: sesionId(req),
      secreto: secreto(req),
      staffVenueId: req.body.staffVenueId,
      pinDeLaPersona: req.body.pinDeLaPersona,
      consentimientoVersion: req.body.consentimientoVersion,
      consentimientoSha256: req.body.consentimientoSha256,
    })
    // El texto que se comparó contra el sha256 de la caja: `empezarAlta` lo sella en la llave y la constancia lo guarda.
    res.locals.textoDelPermiso = texto
    // Tu propia huella (Codex windows-arreglos r1 #1): la autorización de OTRO gerente se gasta aunque la sesión tenga el permiso
    // (`gastarAutorizacionDelAltaPropia`); sin ella el alta queda a tu nombre y `empezarAlta` la rechaza (HUELLA_TU_MISMO). Sólo la
    // que pidió esta persona (r2 #6): `persona.id` es su StaffVenue en esta sucursal, el `requestedById` con que se emitió.
    res.locals.altaPropiaDe = persona.staffId === ctx(req).userId ? persona.id : null
    next()
  } catch (error) {
    next(error)
  }
}

/** @route POST /api/v1/mobile/venues/:venueId/dactilar/caja — `{ activadaAt, secreto }`: el secreto sale sólo aquí. */
export async function activarCaja(req: Request, res: Response, next: NextFunction) {
  try {
    res
      .status(200)
      .json(await servicio.activarCaja({ venueId: req.params.venueId, sesionId: sesionId(req), autorizoStaffVenueId: await autoriza(req) }))
  } catch (error) {
    next(error)
  }
}

/** @route POST /api/v1/mobile/venues/:venueId/dactilar/altas */
export async function empezarAlta(req: Request, res: Response, next: NextFunction) {
  try {
    const { staffVenueId, consentimientoVersion, consentimientoSha256 } = req.body
    const r = await servicio.empezarAlta({
      venueId: req.params.venueId,
      sesionId: sesionId(req),
      secreto: secreto(req),
      autorizoStaffVenueId: await autoriza(req),
      staffVenueId,
      consentimientoVersion,
      consentimientoSha256,
      consentimientoTexto: res.locals.textoDelPermiso,
    })
    res.status(201).json(r)
  } catch (error) {
    next(error)
  }
}

/** @route POST /api/v1/mobile/venues/:venueId/dactilar/altas/guardar — 201, o 200 si ya estaba guardada con esa llave. */
export async function guardarAlta(req: Request, res: Response, next: NextFunction) {
  try {
    const { llave, formato, plantillas, versionComparada } = req.body
    const r = await servicio.guardarAlta({
      venueId: req.params.venueId,
      sesionId: sesionId(req),
      secreto: secreto(req),
      llave,
      formato,
      plantillas,
      versionComparada,
    })
    res.status(r.yaEstaba ? 200 : 201).json(r)
  } catch (error) {
    next(error)
  }
}

/**
 * Agrega `rolNombre`, el puesto como lo llama el negocio (hz:2d212ea6:D3), para «Lector de huellas» en Ajustes. Sólo se pinta: si no
 * se pudo leer, las filas salen sin él y la caja dice el de siempre.
 * ponytail: en la lista guardada en la caja, un puesto renombrado no se pone al día hasta que cambie alguna huella de la sucursal.
 */
async function conNombreDelPuesto<T extends { rol: string }>(venueId: string, filas: T[]): Promise<Array<T & { rolNombre?: string }>> {
  try {
    const roles = [...new Set(filas.map(f => f.rol as StaffRole))]
    const nombres = await getRoleDisplayNamesForVenues(roles.map(role => ({ venueId, role })))
    return filas.map(f => ({ ...f, rolNombre: nombres.get(`${venueId}:${f.rol}`) }))
  } catch (error) {
    logger.error('No se pudo leer el nombre de los puestos para la lista de huellas', { venueId, error })
    return filas
  }
}

/** @route GET /api/v1/mobile/venues/:venueId/dactilar?version=N */
export async function huellas(req: Request, res: Response, next: NextFunction) {
  try {
    const version = (req.query as { version?: number }).version
    const { venueId } = req.params
    const lista = await servicio.huellasParaLaCaja({ venueId, sesionId: sesionId(req), secreto: secreto(req), version })
    res.status(200).json('huellas' in lista ? { ...lista, huellas: await conNombreDelPuesto(venueId, lista.huellas) } : lista)
  } catch (error) {
    next(error)
  }
}

/** @route GET /api/v1/mobile/venues/:venueId/dactilar/personas?buscar=&pagina= */
export async function personas(req: Request, res: Response, next: NextFunction) {
  try {
    const { buscar, pagina } = req.query as { buscar?: string; pagina?: number }
    const r = await servicio.personasParaRegistrar({
      venueId: req.params.venueId,
      sesionId: sesionId(req),
      secreto: secreto(req),
      buscar,
      pagina,
    })
    res.status(200).json({ ...r, personas: await conNombreDelPuesto(req.params.venueId, r.personas) })
  } catch (error) {
    next(error)
  }
}

/** @route GET /api/v1/mobile/venues/:venueId/dactilar/permiso?staffVenueId= — `{ version, texto, sha256 }` */
export async function permiso(req: Request, res: Response, next: NextFunction) {
  try {
    const { staffVenueId } = req.query as { staffVenueId: string }
    res.status(200).json(
      await servicio.permisoParaLaCaja({
        venueId: req.params.venueId,
        sesionId: sesionId(req),
        secreto: secreto(req),
        staffVenueId,
        version: VERSION_VIGENTE_DEL_PERMISO,
      }),
    )
  } catch (error) {
    next(error)
  }
}

/** @route DELETE /api/v1/mobile/venues/:venueId/dactilar/:staffVenueId?revision=R */
export async function quitar(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, staffVenueId } = req.params
    // La caja (sesión y secreto) la revisa el servicio DENTRO de la transacción de quitar: una caja sacada a media petición no quita.
    const r = await servicio.quitarPlantillaDactilar({
      venueId,
      staffVenueId,
      revision: (req.query as { revision: string }).revision,
      quitadaPorStaffVenueId: await autoriza(req),
      // La bitácora nombra a quien tiene la sesión aunque la autorización no traiga ficha, como ya hace el panel.
      actorStaffId: ctx(req).userId ?? null,
      caja: { sesionId: sesionId(req), secreto: secreto(req) },
      // Quien quita: el gerente que autorizó con su PIN o, sin autorización, quien tiene la sesión (hz:4f44541a:D3).
      rolDeQuienQuita: await rolDeQuienAutoriza(req),
      por: 'pos',
    })
    res.status(200).json(r)
  } catch (error) {
    next(error)
  }
}
