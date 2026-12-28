/** hz:1ec664cb:D1 — lo que el SUPERADMIN cambia se guarda con su persona. Leían `req.user`, que no existe: quedaba vacío o «unknown». */
import { prismaMock } from '@tests/__helpers__/setup'

import {
  deleteAngelPayUserAccountController,
  updateAngelPayUserAccountStatusController,
} from '@/controllers/superadmin/angelpayUserAccount.controller'
import {
  bulkCreateSettlementConfigurations,
  createSettlementConfiguration,
} from '@/controllers/superadmin/settlementConfiguration.controller'
import * as cuentas from '@/services/superadmin/angelpayUserAccount.service'
import * as depositos from '@/services/superadmin/settlementConfiguration.service'

const PERSONA = 'staff-super'
const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), end: jest.fn() } as any
const next = jest.fn()
const pide = (body: object, params = {}) => ({ params, query: {}, body, authContext: { userId: PERSONA } }) as any

const PLAZO = { cardType: 'DEBIT', settlementDays: 1, settlementDayType: 'BUSINESS_DAYS', cutoffTime: '23:00', cutoffTimezone: 'UTC' }

beforeEach(() => {
  jest.spyOn(cuentas, 'getAngelPayUserAccountById').mockResolvedValue({ id: 'a1', venueId: 'v1' } as any)
  prismaMock.merchantAccount.findUnique.mockResolvedValue({ id: 'm1' } as any)
})

it('un plazo de depósito nuevo', async () => {
  const guarda = jest.spyOn(depositos, 'createSettlementConfiguration').mockResolvedValue({ id: 's1' } as any)
  await createSettlementConfiguration(pide({ merchantAccountId: 'm1', effectiveFrom: '2026-12-23', ...PLAZO }), res, next)
  expect(guarda).toHaveBeenCalledWith(expect.objectContaining({ createdBy: PERSONA }))
})

it('varios plazos de depósito de una vez', async () => {
  const guarda = jest.spyOn(depositos, 'bulkCreateSettlementConfigurations').mockResolvedValue([] as any)
  await bulkCreateSettlementConfigurations(pide({ merchantAccountId: 'm1', effectiveFrom: '2026-12-23', configs: [PLAZO] }), res, next)
  expect(guarda).toHaveBeenCalledWith('m1', [PLAZO], expect.any(Date), PERSONA)
})

it('suspender y borrar una cuenta de AngelPay', async () => {
  const suspende = jest.spyOn(cuentas, 'suspendAngelPayUserAccount').mockResolvedValue({ id: 'a1' } as any)
  const borra = jest.spyOn(cuentas, 'softDeleteAngelPayUserAccount').mockResolvedValue({ id: 'a1' } as any)
  await updateAngelPayUserAccountStatusController(pide({ status: 'SUSPENDED', reason: 'prueba' }, { id: 'a1' }), res, next)
  await deleteAngelPayUserAccountController(pide({}, { id: 'a1' }), res, next)
  expect(suspende).toHaveBeenCalledWith('a1', 'prueba', PERSONA)
  expect(borra).toHaveBeenCalledWith('a1', PERSONA)
})
