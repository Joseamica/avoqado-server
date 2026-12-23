import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { resumenPorPersona, valorarClases } from '@/services/dashboard/staffPay/valoracion'
import { fechaComoDbDate } from '@/services/dashboard/staffPay/periodos'
import { borrarMundo, clase, crearMundo, Mundo, TZ } from './_mundo'
import { activar } from './_ventas'

/**
 * Llegada con código del kiosco (`KIOSK_CODE`): es una llegada verificada y paga sus lugares como QR o STAFF. Una reserva de
 * 3 lugares prueba la clase, el total del periodo (otro agregado SQL) y el recibo. Contra Postgres de verdad.
 */
let m: Mundo
const DESDE = new Date('2026-11-01T06:00:00.000Z')
const HASTA = new Date('2026-12-01T06:00:00.000Z')
const AHORA = new Date('2026-11-20T00:00:00.000Z')
const filtro = () => ({ venueId: m.venueId, organizationId: m.orgId, tz: TZ, desde: DESDE, hasta: HASTA, ahora: AHORA })

beforeAll(async () => {
  m = await crearMundo('asistencia-codigo')
  await activar(m, { desde: '2026-11-01', propinasDesde: null })
  const t = await prisma.servicePayTable.create({ data: { venueId: m.venueId, name: 'Tabla código', productIds: [] } })
  const v = await prisma.servicePayTableVersion.create({
    data: { tableId: t.id, effectiveFrom: fechaComoDbDate('2026-01-01'), revision: 1, maxCount: 10, countMode: 'ATTENDED' },
  })
  await prisma.servicePayTableCell.createMany({
    data: [m.hc, m.coach].flatMap(payLevelId =>
      Array.from({ length: 11 }, (_, count) => ({ versionId: v.id, payLevelId, count, amount: new Prisma.Decimal(count * 100) })),
    ),
  })
})
afterAll(async () => {
  await borrarMundo(m)
})

describe('KIOSK_CODE cuenta como llegada verificada', () => {
  let id: string
  beforeAll(async () => {
    id = await clase(m, {
      staffId: m.ana,
      inicioIso: '2026-11-10T15:00:00.000Z',
      reservas: [
        { status: 'CHECKED_IN', partySize: 3, checkInMethod: 'KIOSK_CODE' },
        { status: 'CHECKED_IN', checkInMethod: 'QR' },
      ],
    })
    // Un grupo de 3 llegado queda «por confirmar» (fase 0b): se corrige el conteo a 4 lugares y el desglose sigue diciendo lo registrado.
    await prisma.classSessionPayState.create({ data: { classSessionId: id, payCountOverride: 4, overrideReason: 'llegaron los 4' } })
  })

  it('la clase: 3 lugares con código y 1 con celular', async () => {
    const v = (await valorarClases(prisma, filtro(), { limite: 50 })).find(c => c.classSessionId === id)!
    expect(v.estado).toBe('OK')
    expect(v.llegadas).toMatchObject({ code: 3, qr: 1, sinMetodo: 0 })
    expect(v.conteo).toBe(4)
  })

  it('el total del periodo de la coach suma los 3 lugares con código', async () => {
    const ana = (await resumenPorPersona(prisma, filtro())).find(f => f.staffId === m.ana)!
    expect(ana.llegadas).toMatchObject({ code: 3, qr: 1 })
  })

  it('el reporte y el recibo dicen «3 con código del kiosco»', async () => {
    const { reportePeriodo } = await import('@/services/dashboard/staffPay/reporte.service')
    const r = await reportePeriodo({ userId: m.owner, venueId: m.venueId, fecha: '2026-11-15', offset: 0, limit: 50 })
    expect((r.personas.items.find(i => i.staffId === m.ana) as any).llegadas).toMatchObject({ code: 3, qr: 1 })
    const { reciboDePersona } = await import('@/services/dashboard/staffPay/recibos.service')
    const rec = await reciboDePersona({ userId: m.owner, venueId: m.venueId, staffId: m.ana, fecha: '2026-11-15', limit: 100 })
    expect(rec.llegadas).toMatchObject({ code: 3, qr: 1 })
    expect(rec.renglones.some(x => /3 con código del kiosco/.test(x.concepto))).toBe(true)
  })
})
