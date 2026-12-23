/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11): el ÚNICO escritor de la caja que alguien ELIGE para un aparato. Lo usan sus tres puertas: el
 * DASHBOARD (`PUT /dashboard/venues/:venueId/tpv/:tpvId/caja`), la tablet (Task 24, misma ruta) y el MCP libre
 * (`set_device_cash_register`). Los otros escritores de `Terminal.cashRegisterId`/`sinCaja` (alta del aparato, abrir caja en «Ninguna»)
 * están listados en `cajaDelAparato.writers.test.ts`.
 *
 * Reglas (spec D-M12, D-M13 y punto 6): bajo el candado de la fila del aparato, con la sucursal releída bajo él;
 *  - la TPV nunca va a «Ninguna» (su candado de turno necesita caja) → `CAJA_NINGUNA_NO_EN_TPV`;
 *  - una caja de otra sucursal (o que no existe) → `CAJA_DE_OTRA_SUCURSAL`; una archivada → `CAJA_ARCHIVADA`;
 *  - una impresora o una KDS no cobra → `APARATO_SIN_CAJA`;
 *  - una app vieja o de versión desconocida no pasa a otra caja («Actualiza la app de X para pasarla a Y») → `APP_VIEJA_PARA_OTRA_CAJA`.
 *    A «Ninguna» sí: queda en la ficha y aplica cuando actualice (hasta entonces cobra en la principal, `cajaEfectiva`).
 * Aplica desde el siguiente cobro: lo ya cobrado no se mueve. El permiso (`cash-registers:manage`) se relee DENTRO de la transacción.
 */
import { Prisma, type TerminalType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import { getUserAccess, hasPermission } from '../access/access.service'
import { normalizeLegacyActivityActor } from '../../lib/activityAuditActor'
import { lockTerminalRow } from './terminalScopedWrites'
import {
  type Caja,
  cajaDeLaFicha,
  cajaKey,
  conVariasCajas,
  NOMBRE_DE_LA_PRINCIPAL,
  NOMBRE_DE_NINGUNA,
  sesionAbiertaDeLaCaja,
  versionDelAparato,
} from './cajaDelAparato'
import { olvidarCajasAbiertas } from './cajasAbiertasEnMemoria'
import { subirVersionDeCajas } from './versionDeCajas'
import { TIPOS_POS } from './cajaPorDefecto'
import { TIPOS_DE_TERMINAL_DE_COBRO } from './candadoDePosiciones'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '../../utils/diaDeNegocio'
import { sqlRangoHoraRealSql } from './horaRealDelAparato'
import { SQL_ES_EFECTIVO } from './cashDrawerPosting'

export const PERMISO_ADMINISTRAR_CAJAS = 'cash-registers:manage'
const esTerminalDeCobro = (tipo: TerminalType) => (TIPOS_DE_TERMINAL_DE_COBRO as readonly TerminalType[]).includes(tipo)
/** ¿Este tipo de aparato cobra (TPV o POS) y por eso tiene caja? Impresoras y KDS, no. */
export const aparatoConCaja = (tipo: TerminalType) => esTerminalDeCobro(tipo) || TIPOS_POS.has(tipo)

export type DestinoDeCaja = 'PRINCIPAL' | 'NINGUNA' | { id: string }
export type ActorDeCaja = {
  staffId: string
  source: 'DASHBOARD' | 'POS' | 'MCP'
  /** Procedencia extra para la bitácora (la app del MCP). Va antes de `source`: no puede pisarlo. */
  extra?: Record<string, string | null>
}
export type ResultadoDeCaja = {
  caja: Caja
  cajaNombre: string
  /** ¿El aparato ya cobra en esa caja? `false` = app vieja en «Ninguna»: aplica cuando actualice. */
  efectiva: boolean
  /** `false` si ya estaba en esa caja (no se escribe; sólo confirmar «Ninguna» deja su «ELEGIDA» en la bitácora). */
  cambio: boolean
  /** El efectivo de hoy que ESTE aparato cobró en la caja que deja, si esa caja sigue abierta (para el aviso de media jornada). */
  efectivoHoyEnLaAnterior: { cents: number; cajaNombre: string } | null
}

/**
 * La validación del destino, compartida por el escritor (dentro de su transacción) y la vista previa del MCP: lo que la vista previa
 * enseña es lo que el escritor va a decir. Lanza el mismo error que el escritor; si no, da la caja, su nombre y si ya aplica.
 */
export async function resolverDestinoDeCaja(
  db: Pick<Prisma.TransactionClient, 'cashRegister'>,
  venueId: string,
  aparato: { name: string; type: TerminalType; systemInfo: unknown },
  destino: DestinoDeCaja,
): Promise<{ caja: Caja; cajaNombre: string; efectiva: boolean }> {
  if (!aparatoConCaja(aparato.type)) {
    throw new BadRequestError('Este aparato no cobra: no tiene caja.', 'APARATO_SIN_CAJA')
  }
  let caja: Caja
  let cajaNombre: string
  if (destino === 'PRINCIPAL') {
    caja = { tipo: 'PRINCIPAL' }
    cajaNombre = NOMBRE_DE_LA_PRINCIPAL
  } else if (destino === 'NINGUNA') {
    if (esTerminalDeCobro(aparato.type)) {
      throw new BadRequestError('Una terminal de cobro siempre cobra en una caja: elige una.', 'CAJA_NINGUNA_NO_EN_TPV')
    }
    caja = { tipo: 'NINGUNA' }
    cajaNombre = NOMBRE_DE_NINGUNA
  } else {
    const registro = await db.cashRegister.findFirst({
      where: { id: destino.id, venueId },
      select: { id: true, name: true, archivedAt: true },
    })
    if (!registro) throw new BadRequestError('Esa caja no es de esta sucursal.', 'CAJA_DE_OTRA_SUCURSAL')
    if (registro.archivedAt) throw new BadRequestError(`La caja «${registro.name}» está archivada.`, 'CAJA_ARCHIVADA')
    caja = { tipo: 'EXTRA', id: registro.id }
    cajaNombre = registro.name
  }

  const nueva = conVariasCajas(aparato.type, versionDelAparato(aparato.systemInfo))
  if (caja.tipo === 'EXTRA' && !nueva) {
    throw new BadRequestError(`Actualiza la app de ${aparato.name} para pasarla a ${cajaNombre}`, 'APP_VIEJA_PARA_OTRA_CAJA')
  }
  return { caja, cajaNombre, efectiva: nueva || caja.tipo === 'PRINCIPAL' }
}

export async function setCajaDelAparato(input: {
  venueId: string
  terminalId: string
  destino: DestinoDeCaja
  actor: ActorDeCaja
}): Promise<ResultadoDeCaja> {
  const { venueId, terminalId, destino, actor } = input

  const r = await prisma.$transaction(async tx => {
    const fila = await lockTerminalRow(tx, terminalId)
    if (!fila) throw new NotFoundError('Este aparato no existe.', 'TERMINAL_NOT_FOUND')
    if (fila.venueId !== venueId) throw new ConflictError('Este aparato ya no es de esta sucursal. Recarga la página.', 'TERMINAL_MOVED')

    // `getUserAccess` dice «sin acceso a esta sucursal» con un `Error` simple; un fallo de la base (error de Prisma) sube tal cual y nunca
    // se disfraza de «No tienes permiso».
    const acceso = await getUserAccess(actor.staffId, venueId, undefined, undefined, tx).catch(e => {
      if (Object.getPrototypeOf(e) === Error.prototype) return null
      throw e
    })
    if (!acceso || !hasPermission(acceso, PERMISO_ADMINISTRAR_CAJAS)) {
      throw new ForbiddenError('No tienes permiso para administrar las cajas.', 'CASH_REGISTERS_MANAGE_REQUIRED')
    }

    const aparato = await tx.terminal.findUnique({
      where: { id: terminalId },
      select: { id: true, name: true, type: true, deviceUid: true, cashRegisterId: true, sinCaja: true, systemInfo: true },
    })
    if (!aparato) throw new NotFoundError('Este aparato no existe.', 'TERMINAL_NOT_FOUND')

    const { caja, cajaNombre, efectiva } = await resolverDestinoDeCaja(tx, venueId, aparato, destino)

    const anterior = cajaDeLaFicha(aparato)
    if (anterior.tipo === caja.tipo && cajaKey(anterior) === cajaKey(caja)) {
      // Confirmar una «Ninguna» que venía del alta también es elegirla: sin este renglón, abrir la caja la pasaría a la principal
      // (`fichasALaPrincipalAlAbrir`; hz:fb02e3e1:D2, Codex r2 #3).
      if (caja.tipo === 'NINGUNA') {
        const elegida = normalizeLegacyActivityActor(actor.staffId, {
          motivo: 'ELEGIDA',
          aparato: aparato.name,
          antes: { cashRegisterId: null, sinCaja: true, nombre: cajaNombre },
          despues: { cashRegisterId: null, sinCaja: true, nombre: cajaNombre },
          ...(actor.extra ?? {}),
          source: actor.source,
        })
        await tx.activityLog.create({
          data: {
            staffId: elegida.staffId,
            venueId,
            action: 'TERMINAL_CASH_REGISTER_CHANGED',
            entity: 'Terminal',
            entityId: terminalId,
            data: elegida.data,
          },
        })
      }
      return { caja, cajaNombre, efectiva, cambio: false, anterior, anteriorNombre: cajaNombre, aparato }
    }

    const anteriorNombre =
      anterior.tipo === 'EXTRA'
        ? ((await tx.cashRegister.findFirst({ where: { id: anterior.id, venueId }, select: { name: true } }))?.name ??
          NOMBRE_DE_LA_PRINCIPAL)
        : anterior.tipo === 'NINGUNA'
          ? NOMBRE_DE_NINGUNA
          : NOMBRE_DE_LA_PRINCIPAL
    const despues = { cashRegisterId: cajaKey(caja), sinCaja: caja.tipo === 'NINGUNA' }

    try {
      await tx.terminal.update({
        where: { id: terminalId, venueId },
        data: { cashRegisterId: despues.cashRegisterId, sinCaja: despues.sinCaja },
      })
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
        throw new ConflictError('Este aparato ya no es de esta sucursal. Recarga la página.', 'TERMINAL_MOVED')
      }
      throw e
    }

    const bitacora = normalizeLegacyActivityActor(actor.staffId, {
      motivo: 'ELEGIDA',
      aparato: aparato.name,
      antes: { cashRegisterId: aparato.cashRegisterId, sinCaja: aparato.sinCaja, nombre: anteriorNombre },
      despues: { ...despues, nombre: cajaNombre },
      ...(actor.extra ?? {}),
      source: actor.source,
    })
    await tx.activityLog.create({
      data: {
        staffId: bitacora.staffId,
        venueId,
        action: 'TERMINAL_CASH_REGISTER_CHANGED',
        entity: 'Terminal',
        entityId: terminalId,
        data: bitacora.data,
      },
    })
    // hz:de3ca3e4:D1 (salida A, S1): la caja del aparato cambió en ESTA transacción; el número de las cajas sube como última escritura.
    await subirVersionDeCajas(tx, venueId)
    return { caja, cajaNombre, efectiva, cambio: true, anterior, anteriorNombre, aparato }
  })

  if (!r.cambio) return { caja: r.caja, cajaNombre: r.cajaNombre, efectiva: r.efectiva, cambio: false, efectivoHoyEnLaAnterior: null }

  olvidarCajasAbiertas(venueId)
  // El cambio ya quedó: si medir el aviso falla, viaja vacío (el aviso es una ayuda, nunca tumba el cambio).
  const efectivoHoyEnLaAnterior = await efectivoDeHoyDelAparato(venueId, r.anterior, r.aparato).then(
    cents => (cents > 0 ? { cents, cajaNombre: r.anteriorNombre } : null),
    error => {
      logger.warn('[varias-cajas] no se pudo medir el efectivo de hoy en la caja anterior', { venueId, terminalId, error })
      return null
    },
  )
  return { caja: r.caja, cajaNombre: r.cajaNombre, efectiva: r.efectiva, cambio: true, efectivoHoyEnLaAnterior }
}

/**
 * El efectivo del día de negocio que ESTE aparato cobró en `caja` (por su terminal o por su `deviceUid`, el POS que creó el cobro),
 * con signo (los reembolsos restan), sólo si esa caja sigue abierta: con la caja cerrada su corte ya se hizo y no hay nada que avisar.
 * Una sola suma acotada por sucursal, día y caja.
 */
export async function efectivoDeHoyDelAparato(
  venueId: string,
  caja: Caja,
  aparato: { id: string; deviceUid: string | null },
): Promise<number> {
  if (caja.tipo === 'NINGUNA') return 0
  if (!(await sesionAbiertaDeLaCaja(prisma, venueId, caja))) return 0
  const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone ?? DEFAULT_TIMEZONE
  const dia = hoyDeNegocio(tz)
  const desde = inicioDelDiaDeNegocio(dia, tz)
  const hasta = finDelDiaDeNegocio(dia, tz)
  const deLaCaja =
    caja.tipo === 'EXTRA' ? Prisma.sql`p."cashRegisterId" = ${caja.id}` : Prisma.sql`p."cashRegisterId" IS NULL AND p."sinCaja" = false`
  const delAparato = aparato.deviceUid
    ? Prisma.sql`(p."terminalId" = ${aparato.id} OR p."createdByDeviceUid" = ${aparato.deviceUid})`
    : Prisma.sql`p."terminalId" = ${aparato.id}`
  const filas = await prisma.$queryRaw<Array<{ total: Prisma.Decimal | number | null }>>`
    SELECT SUM(p.amount + COALESCE(p."tipAmount", 0) + COALESCE(p."cashRoundingAmount", 0)) AS total
    FROM "Payment" p
    WHERE p."venueId" = ${venueId}
      AND p.status = 'COMPLETED'
      AND p.type <> 'TEST'
      AND p."originSystem" = 'AVOQADO'
      AND ${SQL_ES_EFECTIVO('p')}
      AND ${deLaCaja}
      AND ${delAparato}
      AND ${sqlRangoHoraRealSql('p', desde, hasta)}
  `
  return Math.round(Number(filas?.[0]?.total ?? 0) * 100)
}
