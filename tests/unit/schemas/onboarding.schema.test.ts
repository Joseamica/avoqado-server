import { UpdateStep5Schema, V2StepParamsSchema } from '../../../src/schemas/onboarding.schema'

const ORG = 'cjld2cjxh0000qzrmn831i7rn' // valid cuid shape

const parseStep = (stepNumber: string) => V2StepParamsSchema.safeParse({ params: { organizationId: ORG, stepNumber } })

describe('V2StepParamsSchema stepNumber regex', () => {
  // REGRESSION (full-testing 2026-06-02): the step-number regex was capped at /^[1-8]$/.
  // When the wizard grew the buy-TPV (9) and plan (10) steps, saving those steps 400'd with
  // "Numero de paso invalido (1-8)", which blocked onboarding completion AND the subscription
  // flow entirely. The regex must accept 1-10.
  it.each(['1', '2', '7', '8', '9', '10'])('accepts valid step "%s"', s => {
    expect(parseStep(s).success).toBe(true)
  })

  it.each(['0', '11', '12', '99', 'abc', '', ' 9'])('rejects invalid step "%s"', s => {
    expect(parseStep(s).success).toBe(false)
  })
})

// hz:4f44541a:D1 (y hz:d37ead4e:D1): el alta V1 ya no deja invitar a alguien como SUPERADMIN (acceso a toda la plataforma).
describe('UpdateStep5Schema · rol de los invitados', () => {
  const pedido = (role: string) => ({
    params: { organizationId: 'cjld2cjxh0000qzrmn831i7rn' },
    body: { teamInvites: [{ email: 'otro@negocio.mx', firstName: 'X', lastName: 'Y', role }] },
  })

  it('rechaza SUPERADMIN con su mensaje en español', () => {
    const r = UpdateStep5Schema.safeParse(pedido('SUPERADMIN'))
    expect(r.success).toBe(false)
    expect(JSON.stringify(r.error?.issues)).toContain('No puedes invitar a alguien como superadministrador')
  })

  it.each(['OWNER', 'ADMIN', 'MANAGER', 'WAITER'])('sigue aceptando %s', role => {
    expect(UpdateStep5Schema.safeParse(pedido(role)).success).toBe(true)
  })
})
