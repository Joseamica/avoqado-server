/**
 * S4 (hz:ca384958:D3), revisión #2: el escaneo de una caja que no declara combos lee los premios por SQL crudo (`premiosParaLaCaja`).
 * Aquí, contra Postgres real: el combo (`parts` con más de una parte) se quita EN la base, antes del tope de 100, y no cuenta en
 * `pendingRewardsTotal`; un premio sin partes pasa, lo guarde como `null` de JSON o como `NULL` de SQL. La caja que sí declara combos los
 * ve con su `version` (el `createdAt`).
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { scanWalletPass } from '@/services/wallet/scanWalletPass.service'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
let venueId: string | undefined

const COMBO = [
  { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
  { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
]
const UNA_PARTE = [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }]

/** Una clienta con su pase y un premio PENDING por cada `parts` (uno por cartilla, en orden de creación). */
async function clientaConPremios(partes: Array<Prisma.InputJsonValue | typeof Prisma.JsonNull | typeof Prisma.DbNull>) {
  const customerId = (await prisma.customer.create({ data: { venueId: venueId!, firstName: `Escaneo ${cuid()}` } })).id
  const qrToken = cuid()
  await prisma.walletPass.create({
    data: { venueId: venueId!, customerId, serialNumber: cuid(), authToken: cuid(), qrToken, platform: 'GOOGLE' },
  })
  const base = Date.parse('2026-11-01T12:00:00Z')
  const cartillas = partes.map((_, i) => ({
    id: cuid(),
    venueId: venueId!,
    customerId,
    cycle: i + 1,
    stampsRequired: 5,
    stampsEarned: 5,
    completedAt: new Date(base + i * 1000),
  }))
  await prisma.stampCard.createMany({ data: cartillas })
  const premios = partes.map((parts, i) => ({
    id: cuid(),
    stampCardId: cartillas[i].id,
    venueId: venueId!,
    customerId,
    rewardType: 'FREE_PRODUCT' as const,
    rewardLabel: `Premio ${i + 1}`,
    parts,
    createdAt: new Date(base + i * 1000),
  }))
  await prisma.stampReward.createMany({ data: premios })
  return { qrToken, ids: premios.map(p => p.id), creados: premios.map(p => p.createdAt) }
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST Escaneo ${sello}`, email: `itest-escaneo-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { name: `itest-escaneo-${sello}`, slug: `itest-escaneo-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.walletPass.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('S4 · el escaneo y los combos (Postgres real)', () => {
  it('sin la marca: sale todo menos el combo (también `null` de JSON y `NULL` de SQL) y el total no lo cuenta; con la marca, el combo con su version', async () => {
    const { qrToken, ids, creados } = await clientaConPremios([COMBO, Prisma.JsonNull, Prisma.DbNull, UNA_PARTE])
    const [combo, jsonNull, sqlNull, unaParte] = ids

    const vieja = await scanWalletPass(venueId!, qrToken, { aceptaCombos: false })
    expect(vieja.rewardsToClaim?.map(p => p.id)).toEqual([jsonNull, sqlNull, unaParte])
    expect(vieja.pendingRewardsTotal).toBe(3)
    expect(vieja.rewardsToClaim?.some(p => 'version' in p)).toBe(false)

    const nueva = await scanWalletPass(venueId!, qrToken, { aceptaCombos: true })
    expect(nueva.rewardsToClaim?.map(p => p.id)).toEqual([combo, jsonNull, sqlNull, unaParte])
    expect(nueva.rewardsToClaim?.[0]).toMatchObject({ id: combo, parts: COMBO, version: creados[0].toISOString() })
    expect(nueva.pendingRewardsTotal).toBe(4)
  })

  it('105 premios con 5 combos (los más viejos): la caja vieja ve 100 compatibles y el total dice 100', async () => {
    const partes = [...Array.from({ length: 5 }, () => COMBO), ...Array.from({ length: 100 }, () => UNA_PARTE)]
    const { qrToken, ids } = await clientaConPremios(partes)

    const vieja = await scanWalletPass(venueId!, qrToken, { aceptaCombos: false })
    expect(vieja.rewardsToClaim).toHaveLength(100)
    expect(vieja.rewardsToClaim?.map(p => p.id)).toEqual(ids.slice(5))
    expect(vieja.pendingRewardsTotal).toBe(100)
  })
})
