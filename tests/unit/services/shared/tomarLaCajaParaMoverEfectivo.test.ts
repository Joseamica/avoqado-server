/**
 * D1 v9.3 · un solo escritor por caja: quien MUEVE efectivo (cobro, devolución, retiro) toma el candado de la caja como primera
 * sentencia de su transacción, dentro de un SAVEPOINT y con espera acotada (lo menor entre 5 s y lo que le queda al presupuesto de la
 * transacción). 🔴 Nunca tumba un cobro (Codex v9-plan r3 #3, #4, #5): si no lo obtiene, regresa al savepoint, devuelve `false` y quien
 * llama sigue como hoy (el movimiento va después del commit y lo repone el conciliador). El tope se restaura: el resto de la
 * transacción (orden, turno, vales) no lo hereda.
 */
import { PresupuestoDeEspera } from '@/utils/esperaDeCandados'
import { TOPE_CANDADO_DE_LA_CAJA_MS, tomarLaCajaParaMoverEfectivo } from '@/services/shared/shiftLifecycleLock'

const textoDe = (q: unknown) => (Array.isArray(q) ? (q as string[]).join('?') : String((q as { sql?: string })?.sql ?? q))

function txFalso(candado: () => Promise<unknown> = async () => [{ pg_advisory_xact_lock: '' }]) {
  const orden: string[] = []
  const tx = {
    $queryRaw: jest.fn(async (q: unknown, ...valores: unknown[]) => {
      const texto = textoDe(q)
      if (texto.includes("current_setting('lock_timeout')")) {
        orden.push('leer')
        return [{ previo: '0' }]
      }
      if (texto.includes('pg_advisory_xact_lock')) {
        orden.push('candado')
        return candado()
      }
      if (texto.includes('set_config')) {
        orden.push(`restaurar:${valores[0]}`)
        return [{ set_config: valores[0] }]
      }
      return []
    }),
    $executeRaw: jest.fn(async (q: unknown) => {
      orden.push(textoDe(q).trim())
      return 0
    }),
    $executeRawUnsafe: jest.fn(async (sql: string) => {
      orden.push(sql)
      return 0
    }),
  }
  return { tx: tx as any, orden }
}

const esperaDe = (orden: string[]) => Number(orden.find(s => s.startsWith('SET LOCAL lock_timeout'))!.match(/(\d+)ms/)![1])

describe('tomarLaCajaParaMoverEfectivo (D1 v9.3)', () => {
  it('toma el candado de la caja de ESA sucursal dentro de un savepoint, con tope de 5 s, y restaura el tope previo', async () => {
    const { tx, orden } = txFalso()
    expect(await tomarLaCajaParaMoverEfectivo(tx, 'venue-1')).toBe(true)
    expect(TOPE_CANDADO_DE_LA_CAJA_MS).toBe(5_000)
    expect(orden[0]).toMatch(/^SAVEPOINT /)
    expect(orden[1]).toBe('leer')
    expect(orden[2]).toMatch(/^SET LOCAL lock_timeout = '\d+ms'$/)
    expect(esperaDe(orden)).toBeLessThanOrEqual(5_000)
    expect(orden[3]).toBe('candado')
    expect(orden[4]).toBe('restaurar:0')
    expect(orden[5]).toMatch(/^RELEASE SAVEPOINT /)
    const llamadaDelCandado = tx.$queryRaw.mock.calls.find((c: unknown[]) => textoDe(c[0]).includes('pg_advisory_xact_lock'))
    expect(JSON.stringify(llamadaDelCandado)).toContain('avoqado:shift-lifecycle:v1:venue-1')
  })

  it('si la caja sigue ocupada al vencer la espera, regresa al savepoint y devuelve false SIN lanzar (el cobro sigue como hoy)', async () => {
    const vencido = Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010', meta: { code: '55P03' } })
    const { tx, orden } = txFalso(async () => {
      throw vencido
    })
    expect(await tomarLaCajaParaMoverEfectivo(tx, 'venue-1')).toBe(false)
    expect(orden[orden.length - 1]).toMatch(/^ROLLBACK TO SAVEPOINT /)
    expect(orden.some(s => s.startsWith('restaurar'))).toBe(false)
  })

  it('comparte el presupuesto de la transacción: espera lo que le queda, y sin presupuesto ni lo intenta', async () => {
    const corto = txFalso()
    expect(await tomarLaCajaParaMoverEfectivo(corto.tx, 'venue-1', { presupuesto: new PresupuestoDeEspera(2_000) })).toBe(true)
    expect(esperaDe(corto.orden)).toBeLessThanOrEqual(2_000)

    const agotado = txFalso()
    const sinNada = new PresupuestoDeEspera(1_000)
    sinNada.descontar(1_000)
    expect(await tomarLaCajaParaMoverEfectivo(agotado.tx, 'venue-1', { presupuesto: sinNada })).toBe(false)
    expect(agotado.orden).toEqual([])
  })

  it('otro error de la base sube tal cual', async () => {
    const { tx } = txFalso(async () => {
      throw new Error('se cayó la conexión')
    })
    await expect(tomarLaCajaParaMoverEfectivo(tx, 'venue-1')).rejects.toThrow('se cayó la conexión')
  })
})
