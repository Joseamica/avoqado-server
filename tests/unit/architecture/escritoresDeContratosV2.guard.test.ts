/**
 * Planes libres, olas r11 (A) y r12 (D): con el interruptor apagado no nace ningún contrato v2. Esta lista dice QUIÉN escribe, en `src/`
 * o en `scripts/`, y por qué con el interruptor apagado no nace un contrato v2. La prueba de que cada puerta se niega es
 * `tests/integration/planesLibres/apagadoSinContratoV2.integration.test.ts`.
 *
 * Se busca de más a propósito (sin distinguir mayúsculas, aunque salgan falsos positivos):
 * - `contrato`: un `ContratoLocal` o un `HybridContract` —con o sin `planId`— creado, cambiado (create, createMany, upsert, update,
 *   updateMany, `crearContratoLocal`, `entregarElCambioDePlan`), creado por una relación anidada o por SQL (`INSERT INTO`/`UPDATE`);
 * - `marca`: `Venue.conContratosNuevos` escrito (en el `data`/`create`/`update` de una escritura, la opción `conContratoNuevo: true` o
 *   un `SET` de SQL), nunca en un `where` o un `select`;
 * - `cotizacion`: la cotización de un `IntentoDePago` (con la que confirmar crea el PREPAGO);
 * - una transición: cambiarle el `planId` a un contrato o revivir uno terminado (`endedAt: null`). Hoy ninguna: la prueba lo exige.
 *
 * Y el porqué de cada archivo:
 * - `raiz`: el único `create` local y la única marca; sólo la llaman los de abajo.
 * - `interruptor`: decide un contrato nuevo y se niega con el interruptor apagado (llama a `planesLibresAbiertos`).
 * - `entrega`: aplica lo que una puerta con el interruptor ya decidió (la transferencia instruida o elegida, la compra aceptada).
 * - `obligacion`: atiende un contrato que ya existe (lo termina, lo concilia o le cambia lo que trae); decide por el contrato, no por el
 *   interruptor, y no le cambia el plan.
 *
 * Un escritor nuevo: decide en cuál cae, pon su puerta (o di de qué contrato existente depende) y agrégalo aquí.
 */
import fs from 'fs'
import path from 'path'

const REPO = path.resolve(__dirname, '../../..')
const CONTRATO =
  /(?<!function )\b(?:crearContratoLocal|entregarElCambioDePlan)\(|\b(?:contratoLocal|hybridContract)\.(?:create|createMany|upsert|update|updateMany)\(|\b(?:contratosLocales|hybridContracts|contracts|contract|localContract)\s*:\s*\{\s*(?:create|createMany|upsert|connectOrCreate)\b|(?:INSERT\s+INTO|UPDATE)\s+"?(?:ContratoLocal|HybridContract)\b/gi
const MARCA_SUELTA = /\bconContratoNuevo:\s*true\b|SET\b[^;`]*"conContratosNuevos"/gi
const COTIZACION_SQL = /(?:INSERT\s+INTO|UPDATE)\s+"?IntentoDePago"?[^;`]*cotizacion/gi
const ESCRITURA_DE_CONTRATO = /\b(?:contratoLocal|hybridContract)\.(?:update|updateMany|upsert)\(/gi

type Porque = 'raiz' | 'interruptor' | 'entrega' | 'obligacion'
type Veces = { contrato?: number; marca?: number; cotizacion?: number }
const REVISADOS: Record<string, Veces & { porque: Porque }> = {
  // El `create`, sus cierres y el uso de la selección; `recalcularElPlan(…, { conContratoNuevo: true })` y la marca en
  // `sincronizarTierDelNegocio`.
  'src/services/planesLibres/contratoLocal.service.ts': { contrato: 4, marca: 2, porque: 'raiz' },
  // La prueba del alta y la de la conversión de la demo (`venue.dashboard.service.ts`): las dos por `puedeEmpezarPruebaLocal`.
  'src/services/planesLibres/pruebaLocal.service.ts': { contrato: 1, porque: 'interruptor' },
  'src/services/planesLibres/cortesia.service.ts': { contrato: 1, porque: 'interruptor' },
  // La cotización de una transferencia: «Pagar por transferencia» y «Elegir qué aplicar» de un plan nuevo, las dos con el interruptor;
  // renovar pide un contrato v2 que ya existe (`cotizar`, SIN_DERECHO_DE_TITULAR).
  'src/services/planesLibres/pagoManual/intentos.service.ts': { cotizacion: 1, porque: 'interruptor' },
  'src/services/planesLibres/pagoManual/avisosDePago.service.ts': { cotizacion: 1, porque: 'interruptor' },
  // El PREPAGO de una transferencia sale de esa cotización; la `cotizacion` que se ve aquí es su copia en la bitácora (falso positivo).
  'src/services/planesLibres/pagoManual/confirmar.service.ts': { contrato: 1, cotizacion: 1, porque: 'entrega' },
  // La compra híbrida aceptada: cotizar y aceptar pasan por `exigirCompraNuevaPermitida` (un `planId`, PLAN_FUERA_DE_VENTA apagado),
  // «Tu plan» por `cotizarPlan` y las rutas nuevas por `soloConPlanesLibres`; la del apunte de cobro atiende el contrato que lo dejó.
  'src/services/planesLibres/entregaDePlan.ts': { contrato: 1, marca: 1, porque: 'entrega' },
  'src/services/launchCampaigns/hybridDelivery.service.ts': { contrato: 5, porque: 'entrega' },
  'src/services/launchCampaigns/hybridProvision.service.ts': { contrato: 1, marca: 1, porque: 'entrega' },
  // La prórroga copia un contrato v2 que acaba de terminar (sin su `ofertaNumero` no nace); el corte y el inicio procesado.
  'src/services/planesLibres/barrido.service.ts': { contrato: 3, porque: 'obligacion' },
  // El cursor y el sello de la conciliación de un PREPAGO que ya existe.
  'src/services/planesLibres/conciliarPrepagos.service.ts': { contrato: 3, porque: 'obligacion' },
  // Los de develop sobre contratos híbridos que ya existen: terminarlos (baja, Stripe los canceló, usuarios), cancelarlos o ponerles al
  // día sus funciones.
  'src/services/launchCampaigns/hybridLifecycle.service.ts': { contrato: 2, porque: 'obligacion' },
  'src/services/launchCampaigns/hybridManagement.service.ts': { contrato: 2, porque: 'obligacion' },
  'src/services/launchCampaigns/hybridPlanCatchUp.ts': { contrato: 1, porque: 'obligacion' },
  'src/services/launchCampaigns/hybridSeats.ts': { contrato: 1, porque: 'obligacion' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : archivos(p)
    return /\.(?:ts|js|mjs|cjs|sql)$/.test(e.name) ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
const leer = (p: string) => sinComentarios(fs.readFileSync(path.join(REPO, p), 'utf8'))
const todos = () => ['src', 'scripts'].flatMap(r => archivos(path.join(REPO, r))).map(a => path.relative(REPO, a).split(path.sep).join('/'))

/** El texto entre llaves (balanceadas) que sigue a cada `clave`. */
function bloques(s: string, clave: RegExp): string[] {
  const fuera: string[] = []
  for (const m of s.matchAll(clave)) {
    let i = (m.index ?? 0) + m[0].length
    while (/\s/.test(s[i] ?? '')) i++
    if (s[i] !== '{') continue
    let j = i
    for (let d = 0; j < s.length; j++)
      if (s[j] === '{') d++
      else if (s[j] === '}' && --d === 0) break
    fuera.push(s.slice(i, j + 1))
  }
  return fuera
}
const escrituras = (s: string) => bloques(s, /\b(?:data|create|update)\s*:/g)

function veces(s: string): Veces {
  const datos = escrituras(s)
  const v: Veces = {
    contrato: [...s.matchAll(CONTRATO)].length,
    marca: datos.filter(b => /conContratosNuevos/i.test(b)).length + [...s.matchAll(MARCA_SUELTA)].length,
    cotizacion: datos.filter(b => /\bcotizacion\s*:/i.test(b)).length + [...s.matchAll(COTIZACION_SQL)].length,
  }
  return Object.fromEntries(Object.entries(v).filter(([, n]) => n)) as Veces
}

/** Las escrituras de un contrato que le cambian el plan o lo reviven. */
function transiciones(s: string): string[] {
  return [...s.matchAll(ESCRITURA_DE_CONTRATO)].flatMap(m => {
    const i = (m.index ?? 0) + m[0].length - 1
    let j = i
    for (let d = 0; j < s.length; j++)
      if (s[j] === '(') d++
      else if (s[j] === ')' && --d === 0) break
    const datos = escrituras(s.slice(i, j + 1)).join(' ')
    return /\bplanId\b|\bendedAt\s*:\s*null\b/i.test(datos) ? [datos.replace(/\s+/g, ' ')] : []
  })
}

describe('🔴 (olas r11 y r12) quién escribe un contrato v2, y por qué apagado no nace ninguno', () => {
  it('sólo los revisados escriben un contrato (local o híbrido), la marca de contratos nuevos o la cotización de una transferencia', () => {
    const encontrados: Record<string, Veces> = {}
    for (const p of todos()) {
      const v = veces(leer(p))
      if (Object.keys(v).length) encontrados[p] = v
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(REVISADOS).map(([p, { porque: _porque, ...v }]) => [p, v])))
  })

  it('ninguna escritura le cambia el plan a un contrato ni revive uno terminado', () => {
    expect(Object.fromEntries(todos().flatMap(p => (transiciones(leer(p)).length ? [[p, transiciones(leer(p))]] : [])))).toEqual({})
  })

  it.each(Object.entries(REVISADOS).filter(([, r]) => r.porque === 'interruptor'))('%s se niega con el interruptor apagado', p => {
    // Una llamada, no la definición (revisión de la r11, Minor 3).
    expect(leer(p)).toMatch(/(?<!function )\bplanesLibresAbiertos\(/)
  })

  it('la búsqueda sí ve las formas que se le escapaban a la de la r11', () => {
    const formas = [
      'await tx.HybridContract.updateMany({ where: { id }, data: { endedAt: null } })',
      'await prisma.venue.create({ data: { name, contratosLocales: { create: { tipo: "PRUEBA" } } } })',
      'await tx.$executeRaw`UPDATE "Venue" SET "conContratosNuevos" = true WHERE id = ${id}`',
      'await tx.$executeRaw`INSERT INTO "HybridContract" (id) VALUES (${id})`',
      'await tx.intentoDePago.update({ where: { id }, data: { cotizacion: c } })',
    ]
    expect(formas.map(veces)).toEqual([{ contrato: 1 }, { contrato: 1 }, { marca: 1 }, { contrato: 1 }, { cotizacion: 1 }])
    expect(transiciones(formas[0])).toHaveLength(1)
    expect(transiciones('await tx.contratoLocal.update({ where: { id }, data: { planId: "PREMIUM" } })')).toHaveLength(1)
    // Un `where` o un `select` con la marca no cuenta.
    expect(veces('await tx.venue.findFirst({ where: { conContratosNuevos: true }, select: { conContratosNuevos: true } })')).toEqual({})
  })
})
