/**
 * El GERENTE se entera de que una impresora de cocina no imprime (hz:ffa5d034:D3).
 *
 * Cada aparato manda la lista COMPLETA de comandas que todavía debe, y aquí se guarda sólo la última de cada uno. No hay un evento por
 * comanda: el de antes (`print-jobs/sync`) usaba la llave `<orden>:<estación>`, y la segunda comanda de la misma cuenta se perdía.
 */
import type { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import type { KitchenPendingInput } from '../../schemas/mobile/print.mobile.schema'

/** La misma vigencia que la libreta del POS (`ComandasPendientesStore.VIGENCIA_MS`). */
const VIGENCIA_MS = 8 * 60 * 60 * 1000
/** El aparato repite su lista cada 5 min mientras deba algo; tras dos faltas, el panel deja de afirmar. */
const CALLADO_MS = 10 * 60 * 1000
const MAX_APARATOS = 200

interface PendingTicket {
  orderNumber: string
  place: string | null
  failedAt: string
  items: Array<{ name: string; quantity: number }>
}
interface PendingStation {
  station: string
  total: number
  cause: string | null
  tickets: PendingTicket[]
}
export interface KitchenPendingAlert {
  /** Cambia cuando el aparato manda algo nuevo: con ella el panel recuerda qué aviso viejo ya se quitó. */
  key: string
  station: string
  since: string
  total: number
  cause: string | null
  /** `true` = el aparato lleva rato sin reportar: es lo último que se supo, no lo que pasa ahora. */
  stale: boolean
  lastSeenAt: string
  devices: Array<{ id: string; name: string | null }>
  tickets: PendingTicket[]
}

export async function reportKitchenPending(venueId: string, input: KitchenPendingInput, now = new Date()) {
  const stations: PendingStation[] = input.stations.map(s => ({
    station: s.station,
    total: Math.max(s.total, s.tickets.length),
    cause: s.cause ?? null,
    tickets: s.tickets.map(t => ({
      orderNumber: t.orderNumber,
      place: t.place ?? null,
      // Un aparato que corrigió su hora puede mandar una edad negativa: nunca una falla en el futuro.
      failedAt: new Date(now.getTime() - Math.min(Math.max(t.ageSeconds * 1000, 0), 2 * VIGENCIA_MS)).toISOString(),
      items: t.items,
    })),
  }))
  const total = stations.reduce((n, s) => n + s.total, 0)
  const data = { rev: BigInt(input.rev), total, stations: stations as unknown as Prisma.InputJsonValue, reportedAt: now }
  const where = { venueId, deviceId: input.deviceId }

  const avanzar = async () => (await prisma.kitchenPendingReport.updateMany({ where: { ...where, rev: { lt: data.rev } }, data })).count > 0
  const crear = async () =>
    (await prisma.kitchenPendingReport.createMany({ data: [{ ...where, ...data }], skipDuplicates: true })).count > 0
  // La segunda vuelta de `avanzar` es para dos primeras altas a la vez: la que perdió puede traer la revisión más nueva.
  if ((await avanzar()) || (await crear()) || (await avanzar())) {
    if (total > 0) {
      logger.info('🧾 Comandas de cocina sin imprimir', {
        ...where,
        stations: stations.map(s => ({ station: s.station, total: s.total, cause: s.cause })),
      })
    }
    return { accepted: true, rev: input.rev }
  }
  const actual = await prisma.kitchenPendingReport.findUnique({ where: { venueId_deviceId: where }, select: { rev: true } })
  return { accepted: false, rev: Number(actual?.rev ?? 0) }
}

/** Un aviso por estación (junta los aparatos que reportan) y, aparte, lo último que se supo de cada aparato callado. */
export async function getKitchenPendingAlerts(venueId: string, now = new Date()): Promise<{ alerts: KitchenPendingAlert[] }> {
  const vence = now.getTime() - VIGENCIA_MS
  const reports = await prisma.kitchenPendingReport.findMany({
    where: { venueId, total: { gt: 0 }, reportedAt: { gte: new Date(vence) } },
    orderBy: { reportedAt: 'desc' },
    take: MAX_APARATOS,
    select: { deviceId: true, rev: true, stations: true, reportedAt: true },
  })
  if (reports.length === 0) return { alerts: [] }
  const terminals = await prisma.terminal.findMany({
    where: { venueId, deviceUid: { in: reports.map(r => r.deviceId) } },
    select: { deviceUid: true, name: true },
    take: MAX_APARATOS,
  })
  const nombre = new Map(terminals.map(t => [t.deviceUid, t.name]))

  const alerts = new Map<string, KitchenPendingAlert>()
  for (const report of reports) {
    const stale = now.getTime() - report.reportedAt.getTime() > CALLADO_MS
    const device = { id: report.deviceId, name: nombre.get(report.deviceId) ?? null }
    for (const s of report.stations as unknown as PendingStation[]) {
      const tickets = s.tickets.filter(t => Date.parse(t.failedAt) > vence)
      if (tickets.length === 0) continue
      const total = s.total - (s.tickets.length - tickets.length)
      const station = s.station.trim()
      const id = stale ? `${report.deviceId}:${report.rev}:${station.toLowerCase()}` : station.toLowerCase()
      const previo = alerts.get(id)
      const juntos = [...(previo?.tickets ?? []), ...tickets].sort((a, b) => a.failedAt.localeCompare(b.failedAt))
      const lastSeenAt = report.reportedAt.toISOString()
      const devices = previo?.devices ?? []
      alerts.set(id, {
        key: id,
        // El nombre lo pone el aparato que lleva más tiempo sin poder imprimir ahí.
        station: previo && previo.since <= tickets[0].failedAt ? previo.station : station,
        since: juntos[0].failedAt,
        total: (previo?.total ?? 0) + total,
        cause: previo?.cause ?? s.cause,
        stale,
        lastSeenAt: previo && previo.lastSeenAt > lastSeenAt ? previo.lastSeenAt : lastSeenAt,
        devices: devices.some(d => d.id === device.id) ? devices : [...devices, device],
        tickets: juntos,
      })
    }
  }
  return { alerts: [...alerts.values()].sort((a, b) => Number(a.stale) - Number(b.stale) || a.since.localeCompare(b.since)) }
}
