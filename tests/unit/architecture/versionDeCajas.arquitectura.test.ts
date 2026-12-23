/**
 * hz:de3ca3e4:D1 (salida A, S1): todo lo que cambia lo que ve el sondeo del POS sobre su caja sube el número de las cajas de la
 * sucursal (`subirVersionDeCajas`) como última escritura de su transacción. Si uno se lo salta, el POS puede quedarse con una foto
 * vieja que ya no reconoce como vieja.
 *
 * Inventario cerrado: lee `src/` y falla si aparece un escritor nuevo (o desaparece uno) de:
 *  - el estado de una gaveta (`CashDrawerSession.status`, también al crearla),
 *  - la sucursal o la caja de un aparato (`Terminal.venueId`, `cashRegisterId`, `sinCaja`),
 *  - y el SQL crudo que escriba esas columnas.
 * Cada archivo del inventario dice cuántos tiene y por qué: «cambio» exige que el archivo llame `subirVersionDeCajas(`; «alta» y «baja»
 * (crear una terminal, borrar un negocio o un aparato) quedan fuera a propósito: no cambian la caja de un aparato que ya sondea.
 *
 * ponytail: el detector lee el texto. Ve la caja asignada a una variable (`data.cashRegisterId = …`), pero no un `...variable` cuyo
 * contenido arma otra función (hoy sólo `updateTerminalStateForCommand`, que pone candado y estado) ni una escritura anidada
 * (`terminals: { update: … }`). Si algún día hay una, va aquí a mano.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname, '../../../src')

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
  })
}

function cierre(s: string, i: number, abre: string, cierra: string): number {
  let d = 0
  for (let j = i; j < s.length; j++) {
    if (s[j] === abre) d++
    else if (s[j] === cierra && --d === 0) return j
  }
  return s.length
}

type Tipo = 'cambio' | 'alta' | 'baja'
const LLAMADA = /\b(terminal|cashDrawerSession)\s*\.\s*(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/g
const CAMPOS = { terminal: ['venueId', 'cashRegisterId', 'sinCaja'], cashDrawerSession: ['status'] } as const
const SQL_GAVETA = /(?:UPDATE|INSERT\s+INTO)\s+(?:public\.)?"CashDrawerSession"[\s\S]{0,400}?"status"/gi
// Sólo entre SET y WHERE: el `WHERE "venueId" = …` de casi todo UPDATE es un filtro, no una escritura.
const SQL_TERMINAL = /UPDATE\s+(?:public\.)?"Terminal"[^`]*?\bSET\b(?:(?!\bWHERE\b)[^`])*?"(?:venueId|cashRegisterId|sinCaja)"\s*=/gi

/** Los escritores de un texto, por tipo. */
export function escritores(texto: string): Tipo[] {
  const out: Tipo[] = []
  for (const m of texto.matchAll(LLAMADA)) {
    const modelo = m[1] as keyof typeof CAMPOS
    const metodo = m[2]
    if (metodo.startsWith('delete')) {
      out.push('baja')
      continue
    }
    const a = m.index! + m[0].length - 1
    const args = texto.slice(a, cierre(texto, a, '(', ')'))
    let toca = false
    for (const d of args.matchAll(/\b(?:data|create|update)\s*:\s*\{/g)) {
      const i = d.index! + d[0].length - 1
      const cuerpo = args.slice(i, cierre(args, i, '{', '}'))
      if (CAMPOS[modelo].some(c => new RegExp(`(?<![\\w.])${c}\\s*[:,}]`).test(cuerpo))) toca = true
    }
    if (!toca) continue
    // Una gaveta que nace abierta cambia lo que ve el sondeo; una terminal que nace no (todavía no sondea).
    out.push(metodo.startsWith('create') && modelo === 'terminal' ? 'alta' : 'cambio')
  }
  // La caja armada en una variable que luego se escribe (`data.cashRegisterId = …`, Codex plan r2 #1): un escritor por grupo de
  // líneas seguidas.
  let ultima = -10
  texto.split('\n').forEach((l, i) => {
    if (!/\.\s*(?:cashRegisterId|sinCaja)\s*=(?!=)/.test(l) || /^\s*(?:\/\/|\*)/.test(l)) return
    if (i - ultima > 3) out.push('cambio')
    ultima = i
  })
  for (const _ of texto.matchAll(SQL_GAVETA)) out.push('cambio')
  for (const _ of texto.matchAll(SQL_TERMINAL)) out.push('cambio')
  return out
}

const INVENTARIO: Record<string, Partial<Record<Tipo, number>> & { porque: string }> = {
  'services/shared/turnoDeCaja.ts': {
    cambio: 4,
    porque: 'abrir (gaveta nueva, relevo que cierra la de ayer, ficha a la principal) y cerrar la gaveta con el turno',
  },
  'services/mobile/cash-drawer.mobile.service.ts': { cambio: 1, porque: 'cerrar la caja desde el POS' },
  'services/shared/cashDrawerAutoClose.ts': { cambio: 1, porque: 'el cierre automático de la caja olvidada' },
  'services/shared/setCajaDelAparato.ts': { cambio: 1, porque: '«Usar caja en este aparato»' },
  'services/tpv/command-queue.service.ts': { cambio: 1, porque: 'la mudanza diferida (protocolo 2) al ejecutar el borrado' },
  'services/dashboard/terminal-migration.service.ts': { cambio: 2, porque: 'cancelar o descartar una mudanza: la terminal regresa' },
  'services/dashboard/terminals.superadmin.service.ts': {
    cambio: 1,
    alta: 1,
    baja: 1,
    porque: 'la mudanza directa (protocolo viejo); alta y baja de una terminal',
  },
  'controllers/superadmin/onboarding.controller.ts': { alta: 1, porque: 'alta de terminales del onboarding' },
  'services/dashboard/tpv.dashboard.service.ts': {
    cambio: 1,
    alta: 1,
    baja: 1,
    porque: 'cambiar el tipo de un aparato le da la caja de ese tipo; alta y baja de una terminal desde el panel',
  },
  'services/mobile/deviceRegistry.service.ts': { alta: 1, porque: 'alta de un POS nuevo' },
  'services/superadmin/bulkVenueCreation.service.ts': { alta: 1, porque: 'alta masiva de sucursales con sus terminales' },
  'services/cleanup/liveDemoCleanup.service.ts': { baja: 2, porque: 'limpieza de un negocio demo' },
  'services/dashboard/venue.dashboard.service.ts': { baja: 2, porque: 'borrar un negocio entero' },
}

describe('autoprueba del detector (un escritor nuevo SÍ lo hace fallar)', () => {
  it.each([
    ['cierra una gaveta', "await tx.cashDrawerSession.updateMany({ where: { id }, data: { status: 'CLOSED' } })"],
    ['abre una gaveta', "await tx.cashDrawerSession.create({\n  data: {\n    venueId,\n    status: 'OPEN',\n  },\n})"],
    ['cambia la caja de un aparato', 'await tx.terminal.update({ where: { id }, data: { cashRegisterId: null, sinCaja: true } })'],
    ['muda un aparato con «…(x && {})»', 'await tx.terminal.update({ where: { id }, data: { ...(x && { venueId: otro }) } })'],
    ['SQL crudo de la gaveta', 'await tx.$executeRaw`UPDATE "CashDrawerSession" SET "status" = \'CLOSED\' WHERE id = ${id}`'],
    ['SQL crudo de la terminal', 'await tx.$executeRaw`UPDATE "Terminal" SET "cashRegisterId" = NULL WHERE id = ${id}`'],
    [
      'la caja armada en una variable',
      'const data: X = {}\nif (cambia) {\n  data.cashRegisterId = c.id\n  data.sinCaja = c.sin\n}\nawait upd(data)',
    ],
  ])('%s', (_n, texto) => {
    expect(escritores(texto)).toEqual(['cambio'])
  })
  it('no marca un candado, un filtro por sucursal ni otra columna', () => {
    expect(escritores('await tx.cashDrawerSession.updateMany({ where: { id, venueId }, data: { updatedAt: ahora } })')).toEqual([])
    expect(escritores("await tx.terminal.update({ where: { id, venueId }, data: { name: 'Caja 2' } })")).toEqual([])
    expect(escritores('await tx.$executeRaw`UPDATE "Terminal" SET "assignedMerchantIds" = x WHERE "venueId" = ${v}`')).toEqual([])
    expect(
      escritores('await tx.$executeRaw`UPDATE "Terminal" SET "customerDisplayAck" = ${a}::jsonb WHERE id = ${i}\n AND "venueId" = ${v}`'),
    ).toEqual([])
  })
  it('separa altas y bajas', () => {
    expect(escritores('await prisma.terminal.create({ data: { venueId, sinCaja: false } })')).toEqual(['alta'])
    expect(escritores('await tx.terminal.deleteMany({ where: { venueId } })')).toEqual(['baja'])
  })
})

describe('el número de las cajas sube en cada escritor (inventario cerrado)', () => {
  const vistos: Record<string, Partial<Record<Tipo, number>>> = {}
  for (const p of archivos(SRC)) {
    const tipos = escritores(fs.readFileSync(p, 'utf8'))
    if (tipos.length === 0) continue
    const rel = path.relative(SRC, p)
    vistos[rel] = {}
    for (const t of tipos) vistos[rel][t] = (vistos[rel][t] ?? 0) + 1
  }

  it('los escritores de src/ son exactamente los del inventario (uno nuevo se agrega aquí A PROPÓSITO, con su razón)', () => {
    const quitarPorque = (r: typeof INVENTARIO) =>
      Object.fromEntries(Object.entries(r).map(([k, { porque: _p, ...n }]) => [k, n])) as Record<string, Partial<Record<Tipo, number>>>
    expect(vistos).toEqual(quitarPorque(INVENTARIO))
  })

  it.each(Object.entries(INVENTARIO).filter(([, v]) => v.cambio))('%s sube el número', archivo => {
    expect(fs.readFileSync(path.join(SRC, archivo), 'utf8')).toMatch(/\bsubirVersionDeCajas\(/)
  })

  // Codex plan r3 #1: subir el número no basta; el sondeo sirve la foto guardada hasta 30 s. Cada escritor la olvida tras su commit.
  it.each(Object.entries(INVENTARIO).filter(([, v]) => v.cambio))('%s olvida la foto guardada', archivo => {
    expect(fs.readFileSync(path.join(SRC, archivo), 'utf8')).toMatch(/\bolvidarCajasAbiertas\(/)
  })
})
