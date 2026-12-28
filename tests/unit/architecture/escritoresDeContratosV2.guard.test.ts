/**
 * Planes libres, olas r11 (A), r12 (D) y r13 (D): con el interruptor apagado no nace ningún contrato v2. Esta lista dice QUIÉN escribe,
 * en `src/`, `scripts/` o `prisma/` (semillas y migraciones), y por qué con el interruptor apagado no nace un contrato v2. La prueba de que cada puerta se niega es
 * `tests/integration/planesLibres/apagadoSinContratoV2.integration.test.ts`.
 *
 * Se busca de más a propósito (sin distinguir mayúsculas, aunque salgan falsos positivos):
 * - `contrato`: un `ContratoLocal` o un `HybridContract` —con o sin `planId`— creado, cambiado (create, createMany, createManyAndReturn,
 *   upsert, update, updateMany, updateManyAndReturn, `crearContratoLocal`, `entregarElCambioDePlan`), creado o cambiado por una relación
 *   anidada o por SQL (`INSERT INTO`/`UPDATE`, con o sin esquema);
 * - `marca`: `Venue.conContratosNuevos` escrito (en el `data`/`create`/`update` de una escritura, la opción `conContratoNuevo: true`, un
 *   `SET` o un `INSERT INTO "Venue"` de SQL), nunca en un `where` o un `select`;
 * - `cotizacion`: la cotización de un `IntentoDePago` (con la que confirmar crea el PREPAGO), también abreviada (`{ cotizacion }`); leer
 *   una propiedad suya (`cotizacion.planId`, la copia en la bitácora) no escribe la columna y no cuenta;
 * - las obligaciones que después autorizan un contrato (ola r13, D): `compra`, una `HybridPurchase` creada (la de un plan trae `planId`
 *   en su línea, y de ahí lo copia su contrato), y `apunte`, un `CobroAlVencer` creado o revivido (un `estado` que no es de los que
 *   terminan: HECHO, FALLO, VENCIDO, REEMPLAZADO, QUITADO). Con él, la compra del apunte no pasa por el interruptor;
 * - una transición: cambiarle el `planId` a un contrato o revivir uno terminado (`endedAt: null`). Hoy ninguna: la prueba lo exige.
 *
 * Y el porqué de cada archivo:
 * - `raiz`: el único `create` local y la única marca; sólo la llaman los de abajo.
 * - `interruptor`: decide un contrato nuevo y se niega con el interruptor apagado (llama a `planesLibresAbiertos`, o a la `puerta` que
 *   dice su renglón).
 * - `entrega`: aplica lo que una puerta con el interruptor ya decidió (la transferencia instruida o elegida, la compra aceptada).
 * - `obligacion`: atiende un contrato que ya existe (lo termina, lo concilia o le cambia lo que trae); decide por el contrato, no por el
 *   interruptor, y no le cambia el plan.
 *
 * Un escritor nuevo: decide en cuál cae, pon su puerta (o di de qué contrato existente depende) y agrégalo aquí. Una forma nueva de
 * escribir que se quiera cubrir es un renglón más en `FORMAS`. Lo que hoy no existe en el repo y no está en la lista no bloquea (freno 1,
 * `direccion.md` «Tras la r11»): no se persiguen formas exóticas como `prisma[modelo]`.
 */
import fs from 'fs'
import path from 'path'

const REPO = path.resolve(__dirname, '../../..')
/** SQL: la tabla con o sin esquema y comillas (`"HybridContract"`, `public."HybridContract"`, `hybridcontract`). */
const T = String.raw`(?:INSERT\s+INTO|UPDATE)\s+(?:"?public"?\.)?"?`
const re = (...partes: string[]) => new RegExp(partes.join('|'), 'gi')
const CREA = 'create|createMany|createManyAndReturn|upsert'
const CAMBIA = 'update|updateMany|updateManyAndReturn|upsert'
const CONTRATOS = 'contratosLocales|hybridContracts|contracts|contract|localContract'
const CONTRATO = re(
  String.raw`(?<!function )\b(?:crearContratoLocal|entregarElCambioDePlan)\(`,
  String.raw`\b(?:contratoLocal|hybridContract)\.(?:${CREA}|${CAMBIA})\(`,
  String.raw`\b(?:${CONTRATOS})\s*:\s*\{\s*(?:create|createMany|upsert|connectOrCreate|update|updateMany)\b`,
  String.raw`${T}(?:ContratoLocal|HybridContract)\b`,
)
const MARCA_SUELTA = re(
  String.raw`\bconContratoNuevo:\s*true\b`,
  String.raw`SET\b[^;\x60]*"conContratosNuevos"`,
  String.raw`INSERT\s+INTO\s+(?:"?public"?\.)?"?Venue"?[^;\x60]*"conContratosNuevos"`,
)
const COTIZACION_SQL = re(String.raw`${T}IntentoDePago"?[^;\x60]*cotizacion`)
const COMPRA = re(
  String.raw`\bhybridPurchase\.(?:${CREA})\(`,
  String.raw`\b(?:hybridPurchases|purchase)\s*:\s*\{\s*(?:create|createMany|upsert|connectOrCreate)\b`,
  String.raw`INSERT\s+INTO\s+(?:"?public"?\.)?"?HybridPurchase\b`,
)
const APUNTE_CREADO = re(
  String.raw`\bcobroAlVencer\.(?:${CREA})\(`,
  String.raw`\bcobrosAlVencer\s*:\s*\{\s*(?:create|createMany|upsert|connectOrCreate)\b`,
  String.raw`INSERT\s+INTO\s+(?:"?public"?\.)?"?CobroAlVencer\b`,
  // SQL que le pone un `estado` (se busca de más: cualquier estado).
  String.raw`UPDATE\s+(?:"?public"?\.)?"?CobroAlVencer"?[^;\x60]*"estado"`,
)
const APUNTE_CAMBIADO = re(String.raw`\bcobroAlVencer\.(?:update|updateMany|updateManyAndReturn)\(`)
/** Un `estado` que no es de los que terminan un apunte: lo deja (o lo puede dejar) vivo. */
const REVIVE = /\bestado\b(?!\s*:\s*'(?:HECHO|FALLO|VENCIDO|REEMPLAZADO|QUITADO)')/i
const ESCRITURA_DE_CONTRATO = re(
  String.raw`\b(?:contratoLocal|hybridContract)\.(?:${CAMBIA})\(`,
  String.raw`\b(?:${CONTRATOS})\s*:\s*(?=\{\s*(?:update|updateMany|upsert)\b)`,
)
const TRANSICION_SQL = re(
  String.raw`UPDATE\s+(?:"?public"?\.)?"?(?:ContratoLocal|HybridContract)"?\s+SET\b[^;\x60]*(?:"planId"|"endedAt"\s*=\s*NULL)`,
)

type Porque = 'raiz' | 'interruptor' | 'entrega' | 'obligacion'
type Veces = { contrato?: number; marca?: number; cotizacion?: number; compra?: number; apunte?: number }
const REVISADOS: Record<string, Veces & { porque: Porque; puerta?: RegExp }> = {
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
  // El sexto (B4 P6) copia a un contrato que ya existe la baja que alguien programó o quitó en Stripe (`cancelAt`): ni crea ni revive.
  'src/services/launchCampaigns/hybridDelivery.service.ts': { contrato: 6, porque: 'entrega' },
  // El `apunte`: devuelve a PENDIENTE (o cierra) el apunte cuya compra no se cobró; el mismo apunte, con su plan.
  'src/services/launchCampaigns/hybridProvision.service.ts': { contrato: 1, marca: 1, apunte: 1, porque: 'entrega' },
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
  // Ola r13 (D): las obligaciones que después autorizan un contrato.
  // La compra híbrida: `createHybridQuote` → `observeHybridQuote` → `exigirCompraNuevaPermitida`, que con un `planId` y el interruptor
  // apagado contesta 409 antes de leer nada; sólo deja pasar la compra de un apunte (`derecho: 'APUNTE'`), que depende del de abajo.
  'src/services/launchCampaigns/hybridPurchase.service.ts': { compra: 1, porque: 'interruptor', puerta: /\bexigirCompraNuevaPermitida\(/ },
  // El apunte: sólo lo crea `aplicarTarjeta`, con la tarjeta que preparó `prepararTarjeta` (se niega apagado); «Cambiar tarjeta» copia el
  // plan del apunte que ya existe.
  'src/services/planesLibres/cobroAlVencer/tarjeta.service.ts': {
    apunte: 1,
    porque: 'interruptor',
    // La primera línea de `prepararTarjeta`.
    puerta: /function prepararTarjeta\([\s\S]{0,300}?\n {2}if \(!PLANES_LIBRES_LISTOS\) throw apagado\(\)/,
  },
  // Cobra al vencer un apunte que ya existe (COBRANDO, con su compra) o lo cierra (`estado`: VENCIDO, FALLO o REEMPLAZADO); no crea.
  'src/services/planesLibres/cobroAlVencer/cobrar.service.ts': { apunte: 2, porque: 'obligacion' },
  // Las migraciones: la marca sólo se llenó a quien ya tenía un contrato local o uno v2; el inicio procesado de los contratos locales
  // que ya existían.
  'prisma/migrations/20261215171000_planes_libres_negocio_con_contratos_nuevos/migration.sql': { marca: 1, porque: 'obligacion' },
  'prisma/migrations/20261218220000_planes_libres_inicio_procesado/migration.sql': { contrato: 1, porque: 'obligacion' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : archivos(p)
    return /\.(?:ts|js|mjs|cjs|sql)$/.test(e.name) ? [p] : []
  })
const sinComentarios = (s: string, sql = false) => {
  const t = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  return sql ? t.replace(/--[^\n]*/g, '') : t
}
const leer = (p: string) => sinComentarios(fs.readFileSync(path.join(REPO, p), 'utf8'), p.endsWith('.sql'))
const todos = () =>
  ['src', 'scripts', 'prisma'].flatMap(r => archivos(path.join(REPO, r))).map(a => path.relative(REPO, a).split(path.sep).join('/'))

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

/** Los argumentos de cada escritura: entre paréntesis si es una llamada, entre llaves si va anidada en una relación. */
function argumentos(s: string, patron: RegExp): string[] {
  return [...s.matchAll(patron)].map(m => {
    const i = (m.index ?? 0) + m[0].length - (m[0].endsWith('(') ? 1 : 0)
    const [abre, cierra] = s[i] === '(' ? ['(', ')'] : ['{', '}']
    let j = i
    for (let d = 0; j < s.length; j++)
      if (s[j] === abre) d++
      else if (s[j] === cierra && --d === 0) break
    return s.slice(i, j + 1)
  })
}

function veces(s: string): Veces {
  const datos = escrituras(s)
  const v: Veces = {
    contrato: [...s.matchAll(CONTRATO)].length,
    marca: datos.filter(b => /conContratosNuevos/i.test(b)).length + [...s.matchAll(MARCA_SUELTA)].length,
    cotizacion: datos.filter(b => /\bcotizacion\b(?!\s*\.)/i.test(b)).length + [...s.matchAll(COTIZACION_SQL)].length,
    compra: [...s.matchAll(COMPRA)].length,
    apunte:
      [...s.matchAll(APUNTE_CREADO)].length + argumentos(s, APUNTE_CAMBIADO).filter(a => escrituras(a).some(d => REVIVE.test(d))).length,
  }
  return Object.fromEntries(Object.entries(v).filter(([, n]) => n)) as Veces
}

/** Las escrituras de un contrato que le cambian el plan o lo reviven. */
function transiciones(s: string): string[] {
  return [
    ...argumentos(s, ESCRITURA_DE_CONTRATO).flatMap(a => {
      const datos = escrituras(a).join(' ')
      return /\bplanId\b|\bendedAt\s*:\s*null\b/i.test(datos) ? [datos.replace(/\s+/g, ' ')] : []
    }),
    ...[...s.matchAll(TRANSICION_SQL)].map(m => m[0].replace(/\s+/g, ' ')),
  ]
}

describe('🔴 (olas r11 y r12) quién escribe un contrato v2, y por qué apagado no nace ninguno', () => {
  it('sólo los revisados escriben un contrato (local o híbrido), la marca de contratos nuevos o la cotización de una transferencia', () => {
    const encontrados: Record<string, Veces> = {}
    for (const p of todos()) {
      const v = veces(leer(p))
      if (Object.keys(v).length) encontrados[p] = v
    }
    expect(encontrados).toEqual(
      Object.fromEntries(Object.entries(REVISADOS).map(([p, { porque: _porque, puerta: _puerta, ...v }]) => [p, v])),
    )
  })

  it('ninguna escritura le cambia el plan a un contrato ni revive uno terminado', () => {
    expect(Object.fromEntries(todos().flatMap(p => (transiciones(leer(p)).length ? [[p, transiciones(leer(p))]] : [])))).toEqual({})
  })

  it.each(Object.entries(REVISADOS).filter(([, r]) => r.porque === 'interruptor'))('%s se niega con el interruptor apagado', (p, r) => {
    // Una llamada, no la definición (revisión de la r11, Minor 3).
    expect(leer(p)).toMatch(r.puerta ?? /(?<!function )\bplanesLibresAbiertos\(/)
  })

  // Ola r13 (D): una forma por renglón; cada una la tiene que ver la búsqueda (y la transición, si le cambia el plan o lo revive).
  const FORMAS: Array<[string, string, Veces, number?]> = [
    ['update con otra mayúscula', 'await tx.HybridContract.updateMany({ where: { id }, data: { endedAt: null } })', { contrato: 1 }, 1],
    [
      'relación anidada (create)',
      'await prisma.venue.create({ data: { name, contratosLocales: { create: { tipo: "PRUEBA" } } } })',
      { contrato: 1 },
    ],
    [
      'relación anidada (updateMany)',
      'await tx.venue.update({ where: { id }, data: { hybridContracts: { updateMany: { where: {}, data: { planId: "PREMIUM" } } } } })',
      { contrato: 1 },
      1,
    ],
    ['createManyAndReturn', 'await tx.hybridContract.createManyAndReturn({ data: filas })', { contrato: 1 }],
    ['updateManyAndReturn', 'await tx.contratoLocal.updateManyAndReturn({ where: { id }, data: { endedAt: null } })', { contrato: 1 }, 1],
    ['SQL con esquema', 'await tx.$executeRaw`INSERT INTO public."HybridContract" (id) VALUES (${id})`', { contrato: 1 }],
    [
      'SQL en minúsculas',
      'await tx.$executeRawUnsafe(\'update hybridcontract set "planId" = $1 where id = $2\', p, id)',
      { contrato: 1 },
      1,
    ],
    ['migración (con su comentario)', '-- llenado\nINSERT INTO "ContratoLocal" ("id") SELECT "id" FROM "Venue";', { contrato: 1 }],
    ['cotización abreviada', 'await tx.intentoDePago.create({ data: { venueId, folio, cotizacion } })', { cotizacion: 1 }],
    ['cotización por SQL', 'await tx.$executeRaw`UPDATE "IntentoDePago" SET "cotizacion" = ${c} WHERE id = ${id}`', { cotizacion: 1 }],
    ['marca por UPDATE', 'await tx.$executeRaw`UPDATE "Venue" SET "conContratosNuevos" = true WHERE id = ${id}`', { marca: 1 }],
    ['marca por INSERT', 'INSERT INTO "Venue" ("id", "name", "conContratosNuevos") VALUES ($1, $2, true);', { marca: 1 }],
    ['marca en la escritura', 'await tx.venue.update({ where: { id }, data: { conContratosNuevos: true } })', { marca: 1 }],
    ['compra', 'await prisma.hybridPurchase.create({ data: { venueId, quote } })', { compra: 1 }],
    ['compra anidada', 'await tx.venue.update({ where: { id }, data: { hybridPurchases: { create: { quote } } } })', { compra: 1 }],
    ['apunte creado', 'await tx.cobroAlVencer.createManyAndReturn({ data: filas })', { apunte: 1 }],
    ['apunte revivido', 'await tx.cobroAlVencer.updateMany({ where: { id }, data: { estado: "PENDIENTE" } })', { apunte: 1 }],
    ['apunte revivido (abreviado)', 'await tx.cobroAlVencer.update({ where: { id }, data: { estado, revision: 1 } })', { apunte: 1 }],
    [
      'apunte revivido por SQL',
      'await tx.$executeRaw`UPDATE "CobroAlVencer" SET "estado" = \'PENDIENTE\' WHERE id = ${id}`',
      { apunte: 1 },
    ],
  ]
  it.each(FORMAS)('la búsqueda ve: %s', (_forma, texto, esperado, cambios = 0) => {
    const sql = sinComentarios(texto, true)
    expect(veces(sql)).toEqual(esperado)
    expect(transiciones(sql)).toHaveLength(cambios)
  })

  it('y no cuenta lo que no escribe: un `where`, un `select`, la copia de la cotización ni cerrar un apunte', () => {
    expect(veces('await tx.venue.findFirst({ where: { conContratosNuevos: true }, select: { conContratosNuevos: true } })')).toEqual({})
    expect(veces('await logAction({ data: { planId: cotizacion.planId, importe: cotizacion.importeCents } })')).toEqual({})
    expect(veces("await tx.cobroAlVencer.updateMany({ where: { id, estado: 'PENDIENTE' }, data: { estado: 'QUITADO' } })")).toEqual({})
  })

  it('recorre también las migraciones y las semillas de prisma', () => {
    expect(todos()).toEqual(expect.arrayContaining(['prisma/seed.ts', expect.stringMatching(/^prisma\/migrations\/.+\.sql$/)]))
  })
})
