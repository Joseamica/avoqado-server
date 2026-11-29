/**
 * sync.tpv.controller — el TPV está aislado a /api/v1/tpv/* y nunca llama a /mobile
 * (Plan B Task 3, 2026-07-27). El reducer de intents offline (sync.mobile.service.ts)
 * es la ÚNICA fuente de verdad del replay: si /tpv tuviera su propia copia del
 * controller/handler, los dos namespaces divergirían en silencio (P1 real class of bug
 * — ver .claude/rules/offline-first-y-hub-lan.md).
 *
 * Redondeo de efectivo (Codex código r5 #2): la TPV está FUERA del redondeo, así que su handler es una envoltura que quita
 * `cashRoundingCents`/`cashRoundingMode` de cada PAY_CASH y delega en el MISMO controller de /mobile, sin tocar nada más.
 */
jest.mock('../../../../src/controllers/mobile/sync.mobile.controller', () => ({ syncIntents: jest.fn().mockResolvedValue(undefined) }))

import * as syncTpvController from '../../../../src/controllers/tpv/sync.tpv.controller'
import * as syncMobileController from '../../../../src/controllers/mobile/sync.mobile.controller'

describe('sync.tpv.controller', () => {
  it('delega en el MISMO controller que /mobile, con el mismo req y res (no una copia del reducer)', async () => {
    const req: any = { params: { venueId: 'v1' }, body: { deviceId: 'd1', intents: [] } }
    const res: any = {}
    await syncTpvController.syncIntents(req, res)
    expect(syncMobileController.syncIntents).toHaveBeenCalledWith(req, res)
  })

  it('quita el redondeo SÓLO de los PAY_CASH; lo demás del lote viaja igual', async () => {
    const pago = { orderId: 'o1', amountCents: 3992, tipCents: 0, cashRoundingCents: 8, cashRoundingMode: 'UP' }
    const otro = { orderId: 'o1', cashRoundingCents: 8 }
    const req: any = {
      params: { venueId: 'v1' },
      body: {
        deviceId: 'd1',
        intents: [
          { id: 'a', type: 'PAY_CASH', payload: pago },
          { id: 'b', type: 'ADD_ITEMS', payload: otro },
          { id: 'c', type: 'PAY_CASH' },
        ],
      },
    }
    await syncTpvController.syncIntents(req, {} as any)
    expect(req.body.intents[0].payload).toEqual({ orderId: 'o1', amountCents: 3992, tipCents: 0 })
    expect(req.body.intents[1].payload).toEqual({ orderId: 'o1', cashRoundingCents: 8 })
    expect(req.body.intents[2]).toEqual({ id: 'c', type: 'PAY_CASH' })
  })

  it('un cuerpo sin intents[] llega intacto al controller de /mobile (que contesta su 400)', async () => {
    const req: any = { params: { venueId: 'v1' }, body: { deviceId: 'd1' } }
    await syncTpvController.syncIntents(req, {} as any)
    expect(req.body).toEqual({ deviceId: 'd1' })
    expect(syncMobileController.syncIntents).toHaveBeenLastCalledWith(req, {})
  })
})
