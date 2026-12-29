/**
 * hz:00e03653:D9 — la Bitácora firma con la persona de la sesión lo que ella borra o cambia (antes decía «Sistema»). Sin una persona
 * (un job, un aviso, el público) sigue siendo del sistema: nunca se inventa a nadie.
 */
import { TransactionStatus } from '@prisma/client'
import { offboardVenue } from '@/controllers/superadmin/stripeConnectOffboarding.controller'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { runWithContext } from '@/observability/executionContext'
import { logAction } from '@/services/dashboard/activity-log.service'
import { deleteDiscount } from '@/services/dashboard/discount.dashboard.service'
import { deleteModifierGroup } from '@/services/dashboard/menu.dashboard.service'
import { deletePayment, updatePayment } from '@/services/dashboard/payment.dashboard.service'
import { remove as borrarConjuntoDePermisos } from '@/services/dashboard/permissionSet.service'
import { resetRoleConfig } from '@/services/dashboard/venueRoleConfig.dashboard.service'
import { deactivateReferralProgram } from '@/services/referrals/referralProgram.service'
import { clearTable, clearTableDeLaCuenta } from '@/services/tpv/table.tpv.service'
import { lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { offboardVenueStripeConnect } from '@/services/superadmin/stripeConnectOffboarding.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/access/rangoEnLaSucursal', () => ({ exigirRangoSobreConjunto: jest.fn() }))
jest.mock('@/services/superadmin/stripeConnectOffboarding.service', () => ({ offboardVenueStripeConnect: jest.fn() }))
jest.mock('@/services/shared/tableOrderLock', () => ({
  ...jest.requireActual('@/services/shared/tableOrderLock'),
  lockTableOrderScope: jest.fn(),
}))

const V = 'venue-1'
const PERSONA = 'staff-lupita'
const como = <T>(userId: string | undefined, fn: () => Promise<T>) =>
  runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'prueba', userId }, fn)
const firmas = () => (logAction as jest.Mock).mock.calls.map(([a]) => [a.action, a.staffId])

const cobro = {
  id: 'p1',
  venueId: V,
  status: TransactionStatus.FAILED,
  method: 'CASH',
  amount: 100,
  tipAmount: 0,
  referenceNumber: 'R1',
  transactionCost: null,
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.payment.findFirst.mockResolvedValue(cobro as any)
  prismaMock.payment.update.mockResolvedValue(cobro as any)
  prismaMock.discount.findFirst.mockResolvedValue({ id: 'd1', name: '10 %' } as any)
  prismaMock.discount.delete.mockResolvedValue({ id: 'd1', venueId: V, name: '10 %', type: 'PERCENTAGE', value: 10, scope: 'ITEM' } as any)
  prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: 'g1', name: 'Leches' } as any)
  prismaMock.permissionSet.findFirst.mockResolvedValue({ id: 's1', name: 'Caja', permissions: [], _count: { staffVenues: 1 } } as any)
  prismaMock.order.findFirst.mockResolvedValue(null)
  prismaMock.order.findMany.mockResolvedValue([])
  ;(lockTableOrderScope as jest.Mock).mockResolvedValue({
    tables: [{ id: 'm8', number: '8' }],
    orders: [{ id: 'o1', tableId: 'm8' }],
  })
})

const ACCIONES: [string, () => Promise<unknown>][] = [
  ['PAYMENT_UPDATED', () => updatePayment(V, 'p1', { referenceNumber: 'R2' } as any)],
  ['PAYMENT_DELETED', () => deletePayment(V, 'p1')],
  ['MODIFIER_GROUP_DELETED', () => deleteModifierGroup(V, 'g1')],
  ['PERMISSION_SET_DELETED', () => borrarConjuntoDePermisos(V, 's1')],
  ['ROLE_CONFIG_RESET', () => resetRoleConfig(V, 'WAITER')],
]

describe('la Bitácora dice quién lo hizo', () => {
  it.each(ACCIONES)('%s lleva a la persona de la sesión', async (accion, hacer) => {
    await como(PERSONA, hacer)
    expect(firmas()).toEqual([[accion, PERSONA]])
  })

  it.each(ACCIONES)('%s sin una persona sigue siendo del sistema', async (accion, hacer) => {
    await hacer()
    expect(firmas()).toEqual([[accion, undefined]])
  })

  describe.each<[string, () => Promise<unknown>]>([
    ['REFERRAL_PROGRAM_DEACTIVATED', () => deactivateReferralProgram({ venueId: V, reason: 'temporada' })],
    ['DISCOUNT_DELETED', () => deleteDiscount(V, 'd1')],
  ])('%s (escritura directa, en su transacción)', (accion, hacer) => {
    it.each([
      [PERSONA, PERSONA],
      [undefined, null],
      // Escribe directo en la tabla: el acceso de emergencia no es una ficha y su id rompería la llave foránea.
      [MASTER_ADMIN_PRINCIPAL_ID, null],
    ])('como %s firma %s', async (quien, firma) => {
      await como(quien, hacer)
      expect(prismaMock.activityLog.create.mock.calls.map(([a]: any) => [a.data.action, a.data.staffId])).toEqual([[accion, firma]])
    })
  })

  it.each([
    ['la mesa', () => clearTable(V, 'm8', PERSONA)],
    ['la mesa de su cuenta', () => clearTableDeLaCuenta(V, 'm8', 'o1', PERSONA)],
  ])('liberar %s firma con quien la liberó', async (_n, liberar) => {
    await liberar()
    expect(firmas()).toEqual([['TABLE_CLEARED', PERSONA]])
  })

  it('desconectar Stripe desde el SUPERADMIN pasa a la persona de la sesión (leía `req.user`, que no existe)', async () => {
    await offboardVenue({ params: { venueId: V }, authContext: { userId: PERSONA } } as any, { json: jest.fn() } as any, jest.fn())
    expect(offboardVenueStripeConnect).toHaveBeenCalledWith(V, PERSONA)
  })
})
