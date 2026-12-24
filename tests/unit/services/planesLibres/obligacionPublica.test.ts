import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import { nombresDeLasObligaciones, obligacionPublica } from '@/services/planesLibres/obligacionPublica'
import type { ObligacionDeCobro } from '@/services/planesLibres/planQueManda'

const mockVigente = jest.fn()
jest.mock('@/services/billing/nombresDeLosPlanes', () => ({
  vigenteV2ParaMostrar: (...a: unknown[]) => mockVigente(...a),
}))

const seCobra = new Date('2027-01-15T06:00:00.000Z')
const ob = (o: Partial<ObligacionDeCobro> = {}): ObligacionDeCobro => ({
  tipo: 'SUSCRIPCION',
  id: 'c1',
  revision: 3,
  planId: 'BASICO_2',
  ofertaNumero: null,
  intervalo: 'MONTHLY',
  importeCents: 57884,
  seCobraEl: seCobra,
  hasta: new Date('2027-01-18T06:00:00.000Z'),
  sigueHasta: seCobra,
  estado: 'AL_DIA',
  stripeSubscriptionId: 'sub_secreta',
  ...o,
})

describe('B4 T2a · obligacionPublica (la forma pública de lo que se cobra)', () => {
  it('lista explícita de campos: nada de ids de Stripe, de apuntes ni de la tarjeta', () => {
    const conApunte = ob({
      tipo: 'APUNTE',
      apunte: { id: 'a1', tarjetaMarca: 'visa', tarjetaUltimos4: '4242', purchaseId: 'p1' } as never,
    })
    const publica = obligacionPublica(conApunte, 'Básico')
    expect(Object.keys(publica).sort()).toEqual(['estado', 'hasta', 'importe', 'intervalo', 'planId', 'planName', 'seCobraEl', 'tipo'])
    expect(JSON.stringify(publica)).not.toMatch(/sub_secreta|4242|visa|a1|p1/)
  })

  it('centavos → pesos con IVA; fechas en ISO; sin importe o sin fecha, null (nunca 0 ni una fecha inventada)', () => {
    expect(obligacionPublica(ob(), 'Básico')).toEqual({
      tipo: 'SUSCRIPCION',
      planId: 'BASICO_2',
      planName: 'Básico',
      importe: 578.84,
      intervalo: 'MONTHLY',
      estado: 'AL_DIA',
      seCobraEl: '2027-01-15T06:00:00.000Z',
      hasta: '2027-01-18T06:00:00.000Z',
    })
    expect(obligacionPublica(ob({ importeCents: null, seCobraEl: null, hasta: null }), 'Básico')).toMatchObject({
      importe: null,
      seCobraEl: null,
      hasta: null,
    })
  })
})

describe('B4 T2a · nombresDeLasObligaciones (en lote, aparte del dinero)', () => {
  beforeEach(() => {
    mockVigente.mockReset().mockResolvedValue({ definition: definicionV2DePrueba() })
  })
  const manda = { contratoId: 'otro', planName: 'Premium' }

  it('el nombre de su contrato si es el que manda; si no, el de hoy', async () => {
    const nombres = await nombresDeLasObligaciones(
      new Map([
        ['a', { ob: ob({ id: 'c_a' }), manda: { contratoId: 'c_a', planName: 'Básico (como se llamaba)' } }],
        ['b', { ob: ob(), manda }],
      ]),
    )
    expect(nombres.get('a')?.nombre).toBe('Básico (como se llamaba)')
    expect(nombres.get('b')?.nombre).toBe('Básico')
    expect(prismaMock.planOfferVersion.findMany).not.toHaveBeenCalled()
  })

  it('un apunte con su oferta histórica: UNA lectura agrupada para todos, con el nombre de SU versión', async () => {
    const vieja = definicionV2DePrueba()
    vieja.planes.find(p => p.id === 'BASICO_2')!.displayName = 'Básico viejo'
    prismaMock.planOfferVersion.findMany.mockResolvedValue([{ number: 2, definition: vieja }] as never)
    const apunte = (n: number) => ob({ tipo: 'APUNTE', ofertaNumero: n, apunte: { ofertaNumero: n } as never })
    const nombres = await nombresDeLasObligaciones(
      new Map([
        ['a', { ob: apunte(2), manda }],
        ['b', { ob: apunte(2), manda }],
      ]),
    )
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }))
    expect(nombres.get('a')?.nombre).toBe('Básico viejo')
    expect(nombres.get('b')?.nombre).toBe('Básico viejo')
  })

  // Codex código r2 #4: `manda.planName` sale de la oferta de HOY. Con la versión conocida manda el nombre que la dueña autorizó, aunque
  // el contrato que manda sea el mismo que se cobra.
  it('el mismo contrato manda y se cobra, y su plan cambió de nombre: sale el de SU versión; si no se puede leer, el planId (nunca el de hoy)', async () => {
    const vieja = definicionV2DePrueba()
    vieja.planes.find(p => p.id === 'BASICO_2')!.displayName = 'Básico viejo'
    const mismo = new Map([['a', { ob: ob({ id: 'c_a', ofertaNumero: 2 }), manda: { contratoId: 'c_a', planName: 'Esencial (hoy)' } }]])
    prismaMock.planOfferVersion.findMany.mockResolvedValueOnce([{ number: 2, definition: vieja }] as never)
    expect((await nombresDeLasObligaciones(mismo)).get('a')?.nombre).toBe('Básico viejo')
    prismaMock.planOfferVersion.findMany.mockRejectedValueOnce(new Error('base caída'))
    expect((await nombresDeLasObligaciones(mismo)).get('a')?.nombre).toBe('BASICO_2')
  })

  it('el nombre histórico ilegible NUNCA lanza: con versión conocida sale el planId (no el nombre de hoy), sin versión el de hoy', async () => {
    prismaMock.planOfferVersion.findMany.mockRejectedValue(new Error('base caída'))
    const apunte = ob({ tipo: 'APUNTE', ofertaNumero: 2, apunte: { ofertaNumero: 2 } as never })
    // Codex código r1 #10: el plan se pudo renombrar después de que la dueña lo autorizó; mejor el id que un nombre que ella no vio.
    expect((await nombresDeLasObligaciones(new Map([['a', { ob: apunte, manda }]]))).get('a')?.nombre).toBe('BASICO_2')
    const sinVersion = ob({ tipo: 'APUNTE', ofertaNumero: null as never, apunte: { ofertaNumero: null } as never })
    expect((await nombresDeLasObligaciones(new Map([['a', { ob: sinVersion, manda }]]))).get('a')?.nombre).toBe('Básico')
    mockVigente.mockRejectedValue(new Error('oferta ilegible'))
    expect((await nombresDeLasObligaciones(new Map([['a', { ob: sinVersion, manda }]]))).get('a')?.nombre).toBe('BASICO_2')
  })

  // (P5 T0) El nivel de lo que se cobra, de la MISMA versión que su nombre: nunca el del plan que manda (aquí, Premium).
  it('el nivel propio: el Básico no llega a Pro (OTRO), Pro y Premium son los suyos', async () => {
    prismaMock.planOfferVersion.findMany.mockResolvedValue([{ number: 2, definition: definicionV2DePrueba() }] as never)
    const de = (planId: string) => ({ ob: ob({ planId, ofertaNumero: 2 }), manda })
    const datos = await nombresDeLasObligaciones(
      new Map([
        ['basico', de('BASICO_2')],
        ['pro', de('PRO')],
        ['premium', de('PREMIUM')],
      ]),
    )
    expect(Object.fromEntries(datos)).toEqual({
      basico: { nombre: 'Básico', nivel: 'OTRO' },
      pro: { nombre: 'Pro', nivel: 'PRO' },
      premium: { nombre: 'Premium', nivel: 'PREMIUM' },
    })
  })

  it('un plan que hoy está por encima de Pro pero en SU versión no llegaba: vale su versión; sin poder leerla, null', async () => {
    const hoy = definicionV2DePrueba()
    // En la de hoy el plan subió por encima de Pro (los rangos siguen en orden, como exige el esquema).
    const orden = ['FREE', 'PRO', 'BASICO_2', 'PREMIUM']
    hoy.planes = orden.map((id, rango) => ({ ...hoy.planes.find(p => p.id === id)!, rango }))
    mockVigente.mockResolvedValue({ definition: hoy })
    const nivel = async (ofertaNumero: number | null) =>
      (await nombresDeLasObligaciones(new Map([['a', { ob: ob({ ofertaNumero }), manda }]]))).get('a')?.nivel
    prismaMock.planOfferVersion.findMany.mockResolvedValueOnce([{ number: 2, definition: definicionV2DePrueba() }] as never)
    expect(await nivel(2)).toBe('OTRO')
    expect(await nivel(null)).toBe('PRO')
    prismaMock.planOfferVersion.findMany.mockRejectedValueOnce(new Error('base caída'))
    expect(await nivel(2)).toBeNull()
  })
})
