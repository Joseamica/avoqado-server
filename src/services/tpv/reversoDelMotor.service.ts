/**
 * S-motor-1 (SDK propio, hito 1): lo que la terminal REPORTA de un reverso del motor, guardado por folio.
 *
 * `POST /api/v1/tpv/venues/:venueId/terminal-payment/attempts/:folio/reverso/resultado`. La terminal (`ReversoDelServidorHttp` de
 * `:cobropropio`) manda cómo terminó el reverso de una venta del motor; aquí se guarda UNA fila de `ProviderEventLog` por folio
 * (`motor-reverso-<folio>`, tipo `REVERSO_TERMINAL`). Es un registro, no trabajo: nace `PROCESSED` y ningún barrido la toma (todos
 * exigen `blumon-tpv-`, `angelpay-` o `send_transaction`). La leen los pasos de la vuelta de 30 s (`avisoDelMotor.ts`) para abrir o
 * cerrar el caso de dinero de ese cobro.
 *
 *  · El clasificador es el de la terminal (`ResultadoDelReverso.deLaFila`): «REVERSADA» ⇒ `reversed`; «SIN_RESPUESTA» ⇒
 *    `reverse_unconfirmed`; otro código ⇒ `reverse_failed`; ninguno ⇒ 400.
 *  · Se decide bajo `pg_advisory_xact_lock(hashtext('motor-reverso:' || folio))`: dos reportes a la vez del mismo folio se forman.
 *  · 🔴 Lo ajeno contesta 404, nunca 403: la terminal toma el 403 como final y el 404 como «sigue pendiente».
 *  · Con `operacion: 'CANCELACION'` es una DEVOLUCIÓN con tarjeta que quedó en duda: su fila es `motor-cancelacion-<folio>`, tipo
 *    `CANCELACION_TERMINAL`, y la lee `devolucionDelMotor.ts`.
 *  · Las respuestas van en la raíz del JSON y con las llaves EXACTAS que lee la terminal: 200 `{estado, eventLogId, attemptId}` y
 *    409 `{code: 'REVERSAL_RESULT_CONFLICT', estado}`.
 *  · Sin tool del MCP: es plomería interna de la terminal (con él se decide si su caso de dinero nace o se cierra).
 */
import { EventStatus, Prisma, ProviderType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'

export type EstadoDelReverso = 'reversed' | 'reverse_unconfirmed' | 'reverse_failed'

export interface CuerpoDelReporte {
  descripcion?: string | null
  codigo?: string | null
  operationNumber?: number | null
  reversadoEn: string
  /** «CANCELACION» = una devolución con tarjeta que quedó en duda, no el reverso de una venta. Una app vieja no lo manda. */
  operacion?: 'CANCELACION' | null
  /** El folio de la venta que se quiso devolver. */
  folioOriginal?: string | null
}

/** `ResultadoDelReverso.deLaFila` de la terminal, al revés. Un texto en blanco cuenta como ausente. */
export function clasificarResultadoDelReverso(c: { descripcion?: string | null; codigo?: string | null }): EstadoDelReverso | null {
  if (c.descripcion?.trim() === 'REVERSADA') return 'reversed'
  const codigo = c.codigo?.trim()
  if (!codigo) return null
  return codigo === 'SIN_RESPUESTA' ? 'reverse_unconfirmed' : 'reverse_failed'
}

/** La tabla bajo candado: sólo un «sin confirmar» puede subir a «reversado»; lo de otra sucursal u otra terminal no existe. */
export function decidirResultadoDelReverso(
  guardado: { venueId: string | null; terminalId: string | null; estado: string | null } | null,
  nuevo: { venueId: string; terminalId: string; estado: EstadoDelReverso },
): 'CREAR' | 'IGUAL' | 'SUBIR' | 'AJENO' | 'CONFLICTO' {
  if (!guardado) return 'CREAR'
  if (guardado.venueId !== nuevo.venueId || guardado.terminalId !== nuevo.terminalId) return 'AJENO'
  if (guardado.estado === nuevo.estado) return 'IGUAL'
  if (guardado.estado === 'reverse_unconfirmed' && nuevo.estado === 'reversed') return 'SUBIR'
  return 'CONFLICTO'
}

type Respuesta = { http: 200 | 400 | 404 | 409; body: Record<string, unknown> }

const NO_ENCONTRADO: Respuesta = {
  http: 404,
  body: { code: 'REVERSAL_NOT_FOUND', message: 'Este folio no es de esta terminal en esta sucursal.' },
}

export async function guardarResultadoDelReverso(e: {
  venueId: string
  folio: string
  /** `venueId` y `terminalSerialNumber` del JWT de la terminal; `staffId` = la sesión, sólo para la bitácora. */
  jwtVenueId?: string | null
  terminalSerial?: string | null
  staffId?: string | null
  cuerpo: CuerpoDelReporte
}): Promise<Respuesta> {
  const estado = clasificarResultadoDelReverso(e.cuerpo)
  if (!estado) {
    return { http: 400, body: { code: 'REVERSAL_RESULT_INVALID', message: 'El reporte necesita «descripcion» o «codigo».' } }
  }
  if (!e.jwtVenueId || e.jwtVenueId !== e.venueId || !e.terminalSerial) return NO_ENCONTRADO

  // La terminal del token, DENTRO de la sucursal de la ruta, con la misma tolerancia que el latido
  // (`touchTerminalHeartbeat.middleware.ts`). Esa sucursal es la que lleva el caso de dinero de ese cobro.
  const serial = e.terminalSerial
  const terminal = await prisma.terminal.findFirst({
    where: {
      venueId: e.venueId,
      OR: [
        { serialNumber: { equals: serial, mode: 'insensitive' } },
        { serialNumber: { equals: `AVQD-${serial}`, mode: 'insensitive' } },
        { id: serial },
      ],
    },
    select: { id: true },
  })
  if (!terminal) return NO_ENCONTRADO

  // Con otra llave y otro tipo: `folioReversadoSql` no debe contar una devolución en duda como una venta reversada.
  const devolucion = e.cuerpo.operacion === 'CANCELACION'
  const eventId = `${devolucion ? 'motor-cancelacion' : 'motor-reverso'}-${e.folio}`
  const payload = {
    descripcion: e.cuerpo.descripcion ?? null,
    codigo: e.cuerpo.codigo ?? null,
    operationNumber: e.cuerpo.operationNumber ?? null,
    reversadoEn: e.cuerpo.reversadoEn,
    estado,
    ...(devolucion ? { operacion: 'CANCELACION', folioOriginal: e.cuerpo.folioOriginal ?? null } : {}),
  }
  const guardadoBien = (id: string): Respuesta => ({ http: 200, body: { estado, eventLogId: id, attemptId: e.folio } })

  const { respuesta, cambio } = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`motor-reverso:${e.folio}`}))`
    const previo = await tx.providerEventLog.findUnique({
      where: { provider_eventId: { provider: ProviderType.PAYMENT_PROCESSOR, eventId } },
      select: { id: true, venueId: true, terminalId: true, payload: true },
    })
    const estadoPrevio = estadoGuardado(previo?.payload)
    const decision = decidirResultadoDelReverso(previo && { ...previo, estado: estadoPrevio }, {
      venueId: e.venueId,
      terminalId: terminal.id,
      estado,
    })
    switch (decision) {
      case 'CREAR': {
        const fila = await tx.providerEventLog.create({
          data: {
            provider: ProviderType.PAYMENT_PROCESSOR,
            eventId,
            type: devolucion ? 'CANCELACION_TERMINAL' : 'REVERSO_TERMINAL',
            attemptId: e.folio,
            venueId: e.venueId,
            terminalId: terminal.id,
            payload,
            status: EventStatus.PROCESSED,
            processedAt: new Date(),
          },
          select: { id: true },
        })
        return { respuesta: guardadoBien(fila.id), cambio: fila.id }
      }
      case 'SUBIR':
        await tx.providerEventLog.update({
          where: { id: previo!.id },
          data: { payload: { ...payload, previo: previo!.payload as Prisma.InputJsonValue } },
        })
        return { respuesta: guardadoBien(previo!.id), cambio: previo!.id }
      case 'IGUAL':
        return { respuesta: guardadoBien(previo!.id), cambio: null }
      case 'AJENO':
        return { respuesta: NO_ENCONTRADO, cambio: null }
      case 'CONFLICTO':
        return { respuesta: { http: 409 as const, body: { code: 'REVERSAL_RESULT_CONFLICT', estado: estadoPrevio } }, cambio: null }
    }
  })

  if (cambio) {
    void logAction({
      staffId: e.staffId ?? null,
      venueId: e.venueId,
      action: 'MOTOR_REVERSAL_REPORTED',
      entity: 'ProviderEventLog',
      entityId: cambio,
      data: { estado, terminalId: terminal.id, ...(devolucion ? { operacion: 'CANCELACION' } : {}) },
    })
  }
  return respuesta
}

function estadoGuardado(payload: Prisma.JsonValue | undefined): string | null {
  const v = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.estado : null
  return typeof v === 'string' ? v : null
}
