# Offline-first + Hub LAN — lo que hay que saber antes de tocar esto

Aplica a **avoqado-android, avoqado-ios y avoqado-server a la vez**. Los tres comparten un contrato; romper uno rompe los otros en silencio.

🔴 **Y el criterio de aceptación, que aplica a TODO el workspace y no sólo a este subsistema:** `.claude/rules/todo-funciona-sin-red.md` en
el root — las cuatro preguntas que se responden antes de dar por terminado cualquier cosa que toque un aparato, y cómo se prueba apagando la
red de verdad.

---

## 1. El modelo mental en 60 segundos

Sin internet, cada POS escribe cada mutación como un **intent append-only** en su outbox local y la reproduce al reconectar (FIFO por
dispositivo). El server tiene un **reducer** que aplica esos intents usando **los mismos servicios que la ruta online** — sincronizar no es
una puerta trasera: el feature gating y la propiedad de mesa se evalúan igual.

Encima de eso, el **hub LAN** (PREMIUM) hace que los POS se coordinen entre sí por el WiFi del local para PREVENIR conflictos en vez de
detectarlos al reconectar.

```
POS sin red → outbox (intents) → replay al reconectar → reducer del server
                    ↑
            hub LAN (opcional): leases de mesa entre POS, sin internet
```

---

## 2. Reglas que NO se negocian

### 2.1 El contrato de intents se espeja por nombre EXACTO

`SyncIntentType` en `avoqado-server/src/services/mobile/sync.mobile.service.ts` es la fuente de verdad. Los 15 tipos actuales:

```
OPEN_TABLE · ADD_ITEMS · PAY_CASH · APPLY_DISCOUNT · APPLY_SERVICE_CHARGE
COMP_ORDER · UPDATE_DETAILS · CANCEL_ORDER · MOVE_ORDER · ASSIGN_ORDER
CLEAR_TABLE · SPLIT_ORDER · SPLIT_BY_SEAT · MERGE_ORDERS · KDS_TICKET_MARK
```

`KDS_TICKET_MARK` (etapa 3 del KDS, 27-sep): el server lo conoce primero; Android e iOS lo agregan en las fases 3.4/3.5.

Agregar uno = tocar server + Android + el MCP `pos_sync_status`, en el MISMO cambio, y anotarlo en la ficha de iOS (iOS va después). Nunca se renombra ni se quita uno que iOS
ya use. Un tipo que el server no conoce se rechaza con
`UNKNOWN_INTENT_TYPE` (no se pierde, cae en cuarentena).

### 2.2 Tres estados de ack, y el del medio es el que la gente olvida

- `ACKED` — aplicado, terminal.
- `REJECTED` — rechazo de NEGOCIO permanente → **cuarentena visible**.
- `RETRY` — condición TRANSITORIA (hoy sólo `VERSION_CONFLICT`): el cliente lo deja PENDING y **corta el batch** para preservar el FIFO. NO
  se persiste.

Si conviertes un error transitorio en `REJECTED`, el intent se pierde para siempre. Ese fue un P1 real.

### 2.3 "Offline es estado normal, no error"

Un fallo de RED se convierte en intent (`orQueueOffline` / `queueOfflineOrRethrow`). Un rechazo de NEGOCIO (403/409/4xx) se propaga tal cual
al usuario. Confundirlos es el bug clásico: o tragas errores reales, o le dices "error" a algo que salió bien.

Corolario que costó un bug real: **jamás pintes un éxito encolado como pantalla de Error.** Ver `avoqado-tpv`
(`AngelPayPaymentViewModel.handleRecordFailure`), que sigue teniendo ese defecto.

### 2.4 Identidad local: `localOrderId` y `externalId`

Un dispositivo sin red no conoce ids del server. Genera UUIDs locales:

- **`localOrderId`** — la orden. `OPEN_TABLE` lo mapea al id real, y los intents posteriores lo resuelven vía el mapa del batch o
  `PosSyncIntent.localRef`.
- **`externalId`** — las LÍNEAS. `ADD_ITEMS` inyecta `sync:<intentId>:<idx>`, que es determinista y por tanto el cliente lo puede predecir.
  Es lo que permite separar un cheque que aún no sincroniza.

El `deviceId` se reusa del outbox. **No inventes otro**: si cambia al reiniciar, el mismo POS se ve como dos peers y la elección de árbitro
deja de ser estable.

### 2.5 Dinero: idempotencia y todo-o-nada

- `PAY_CASH` viaja con `idempotencyKey` (= id del intent). El server deduplica por `[venueId, idempotencyKey]`. Sin esto, un reintento cobra
  dos veces.
- `ADD_ITEMS` usa CAS real sobre `version` (no incremento ciego) + `externalId`.
- `SPLIT_ORDER` resuelve las referencias **todo-o-nada**: si UNA no resuelve, rechaza. Un cheque partido a medias cobra de menos a un
  cliente y de más a otro, y el mesero no tiene cómo notarlo.

---

## 3. Hub LAN (PREMIUM `OFFLINE_LAN_HUB`)

Código: `core/data/lan/` (Android) · `Services/LAN/` (iOS). Cuatro capas:

1. **Núcleo** (`TableLease`, `LeaseRegistry`, `ArbiterElection`) — lógica PURA, sin red y con el reloj por parámetro. Toda la corrección
   vive aquí.
2. **Protocolo** (`LeaseProtocol`) — JSON por línea sobre TCP crudo.
3. **Transporte + descubrimiento** (`LeaseServer`, `LeaseClient`, `LanDiscovery`) — mDNS `_avoqado-pos._tcp`.
4. **Coordinador + wiring** (`LanHubCoordinator`, `LanHubService`).

### 3.1 Lo que hay que entender antes de tocarlo

- **LEASE, no candado.** Un candado sin caducidad deja la mesa muerta si la tablet se apaga. TTL 30s, renovación a 1/3.
- **ÉPOCA (fencing token).** Sube SIEMPRE — ni al caducar ni al soltar la mesa se reinicia. Si la reinicias, un dispositivo zombi con la
  época vieja vuelve a parecer válido y pisa el trabajo de otro.
- **Elección determinista:** cableado > mayor uptime > `deviceId`. El desempate por deviceId NO es cosmético: sin él, dos equipos idénticos
  pueden elegirse distinto y habría DOS árbitros.
- **El árbitro NO es fuente de verdad.** Lo sigue siendo el server. Si el árbitro se equivoca, el server rechaza al reconectar y cae en
  cuarentena. Por eso NO hace falta consenso tipo Raft.
- 🔴 **DEGRADAR, NUNCA BLOQUEAR.** Sin hub, con el árbitro caído, con permiso de red denegado o con error de protocolo → `NoHub` y el POS
  sigue como isla. El hub PREVIENE conflictos, no autoriza ventas: **jamás puede impedir un cobro.**

### 3.2 Asimetría de cable Kotlin ↔ Swift (real, silenciosa)

- Kotlin serializa con `encodeDefaults = true` → manda `"lease":null` EXPLÍCITO.
- Swift (`JSONEncoder`) **omite** los opcionales nil.

Ambos lados tienen un test con el JSON literal que produce el otro. Si cambias `decodeIfPresent` por `decode`, o quitas un default, truena
en el test — no en un salón con un iPad y una tablet.

### 3.3 Trampas de plataforma

- **Android — MulticastLock:** sin él, muchos equipos tiran el multicast al apagarse la pantalla. "Funciona en el escritorio y falla en el
  salón".
- **Android — resolves EN SERIE:** `resolveService` revienta con `FAILURE_ALREADY_ACTIVE` si hay otro en curso.
- **iOS — `NSBonjourServices`:** `_avoqado-pos._tcp` DEBE estar en el Info.plist. iOS no permite descubrir un servicio no declarado y
  **falla en silencio**.
- **iOS — permiso de red local:** en dispositivo real sale un diálogo que alguien tiene que aceptar. En simulador no aparece.
- **Filtro por venue en el TXT:** plazas y food courts comparten WiFi. Un peer de otro negocio se ignora; arbitrar mesas ajenas sería
  catastrófico y silencioso.
- El propio anuncio se filtra por `deviceId`, **no por nombre** (el SO renombra a "(2)" si hay colisión).

---

## 4. Impresión offline (varios bugs reales)

`PrintConfigRepository` **debe ser cache-first y NUNCA borrar una config buena en un refresh fallido.**

Antes lo hacía: al fallar, la pisaba con `PrintConfig()` vacío → cero estaciones → cero ruteo → **la comanda no se imprimía sin internet**,
aunque las impresoras estuvieran en la misma LAN. Y peor: un bache de WiFi a media comida dejaba al local sin imprimir hasta reiniciar la
app.

El razonamiento original ("fail-safe over stale") es equivocado en este dominio: el "fail-safe" era **no imprimir nada**, o sea que la
cocina nunca se entera del pedido. Una IP de impresora ligeramente vieja es muchísimo menos dañina.

> **Consecuencia operativa:** un POS recién instalado que NUNCA se conectó con internet no tiene config de impresoras y no imprimirá
> offline. Hay que abrir la app con internet una vez. Está en `docs/INSTALACION-HUB-LAN.md`.

---

### 4.1 Tres trampas más, encontradas tocando el hardware (2026-07-28)

**a) Sin estaciones configuradas NO se imprimía NADA.** `printRoundComandas` exigía al menos una estación activa antes de intentar. Un local
sin estaciones, o un POS recién instalado que nunca pudo bajarlas, se quedaba sin comandas **aunque tuviera su impresora de cocina conectada
y con rol**. Contradecía al propio motor, que es fail-open ("SIN ESTACIÓN") y cae a la impresora KITCHEN local. El guard impedía llegar ahí.
Nunca vuelvas a poner un guard de configuración delante de la impresión: en este dominio el fail-safe no puede ser no imprimir.

**b) Los resolves de mDNS deben ir EN SERIE.** `NsdManager.resolveService` mata todo lo que no sea el primero con `FAILURE_ALREADY_ACTIVE`
(3), y el fallo es SILENCIOSO: la impresora simplemente no aparece. Medido: de 4 anuncios, 3 fallaban y sólo 1 llegaba a la lista. Un local
con cocina + barra + caja vería UNA. Es el MISMO tropiezo que el hub LAN — el fix nunca se había portado al descubrimiento de impresoras.
Deduplica por DIRECCIÓN: la misma impresora se anuncia en `_printer`, `_pdl-datastream` e `_ipp`.

**c) La impresora fantasma entra por DOS puertas.** Sunmi preinstala el servicio AIDL en toda su gama Y anuncia la interna por Bluetooth
como "InnerPrinter". En una T3 Pro (sin cabezal) ambas mienten. Cerrar sólo la puerta AIDL no basta — por BT ya estaba configurada como
impresora de recibos diciendo "Conectada". Detalle: `updatePrinterState()` devuelve **505** ("no printer detected") con modal/serial vacíos;
`printerPaper` devuelve 1 igual, o sea que MIENTE.

**Alta manual de impresora por IP: YA EXISTE en las dos apps** (ios `62dc231`, android `c97ae22`; corregido aquí el 9-oct-2026,
la copia de Android e iOS de esta regla ya lo decía). Es la salida cuando una impresora no se anuncia por mDNS (VLAN, aislamiento de
cliente, IP fija sin anuncio), y prueba la conexión antes de guardar.

**El permiso de "dispositivos cercanos"** (Android 13+) es obligatorio para descubrir impresoras: si alguien lo rechaza en la instalación,
la lista sale vacía y —sin alta manual— el local se queda sin imprimir.

### 4.2 La impresora que se encuentra sola (Testarudo, 2-oct-2026)

Las tablets encuentran solas una impresora de red que cambió de IP (DHCP) y lo avisan con
`POST /mobile/venues/:venueId/printers/:printerId/observed` (`reportarImpresoraObservada`): sólo red local, CAS sobre la
dirección que la tablet vio (nunca pisa una corrección más nueva), `stableKey` (`mac:…`/`mdns:…`) se aprende una vez y no
se reemplaza, `ActivityLog` `PRINTER_ADDRESS_AUTO_UPDATED`. `PrintGateway.address` NO se usa para imprimir. Detalle del
lado de las apps: §4.2 de la misma regla en avoqado-android / avoqado-ios.

## 5. Qué es online-only A PROPÓSITO

No "se nos olvidó": quitar descuento/cargo ya aplicado, cortesía de UN item ya enviado, canje de lealtad, pago con TARJETA (Blumon necesita
red), turnos, entrar con correo y cerrar sesión.

**Cambiar de persona con PIN SÍ funciona sin red** (hz:45c542ef:D4) para quien ya entró con su PIN en ese aparato. Cada persona conserva su
propia sesión: con `conservar`, `switch-user` y `screen-unlock` ya no cierran la de quien sale. Al volver la red, la caja cambia la
`credencialDeRelevo` (`src/security.ts`: persona, sucursal, aparato y versión del PIN; 60 días) por una sesión, con `credencial` en lugar de
`pin`. No es un token de acceso: ninguna ruta la acepta para entrar. En la caja viaja también como `firmaDelAutor` y sólo dice de quién es lo
que se hizo. No hagas que `conservar` cierre otras sesiones de esa persona: su caja puede estar subiendo algo con una de ellas.

**El reloj checador SÍ funciona sin red** (hz:45c542ef:D4). No es un `SyncIntentType`: la caja sube cada checada a `POST
/mobile/venues/:venueId/time-clock/registrar` (`checadorDelPos.service.ts`) con su llave, la hora del toque y la firma que recibió en
`time-clock/identify` (`firmarChecador`, 60 días, persona + negocio + aparato dado de alta). La persona sale de la firma, nunca del cuerpo. Los
códigos que la app reintenta 48 h y los definitivos están en ese archivo: agregar uno obliga a tocar `ColaDeChecadas` en ANDROID y en la TPV.
ANDROID nuevo manda juntas las pendientes de una persona a `registrar-juntas` (hz:47a60776:D7): las guarda en orden con ese mismo código, se detiene en
la primera que no sabe cómo quedó y contesta una por una. Cada respuesta, también un rechazo, trae `ahora`: cómo quedó la persona, que la caja copia.
Un rechazo dice además `details.hora` (a qué hora se tocó, con el reloj de aquí), y el turno abierto, `vigenteHasta` (cuándo se dará por olvidado; `null`:
nunca). Nunca los quites: con ellos la caja no compara su reloj, que puede ir corrido, con el del SERVIDOR.
La TPV (hz:47a60776:D2) usa la misma ruta, con y sin internet: su firma llega en `firmaChecador` al entrar con PIN (`auth.tpv.service.ts`), y manda
además ubicación, direcciones de sus fotos y `skipReason`. `clock-in` / `clock-out` se quedan para las terminales que no se actualicen.
Iniciar un descanso también (founder, 29-dic, hz:47a60776:D7; lo publicado de ANDROID todavía lo pide con internet): cada toque se guarda en
`toques_de_descanso` y los renglones de `time_entry_breaks` se vuelven a calcular, uno por cada inicio, así que da lo mismo qué aparato subió
primero. `src/services/shared/toquesDeDescanso.ts` es el único que escribe los que no tocó el gerente. `break/start` y `break/end` siguen
escribiendo directo: el siguiente toque los lee.

---

## 6. Cómo probar esto de verdad

La lógica pura tiene tests; lo demás necesita hardware. Recetas que funcionan:

**Simular "sin internet" con la LAN viva** (lo que pasa en un apagón real):

```bash
./gradlew assembleDebug -Pavoqado.devBaseUrl=http://<ip-del-mac>:3009/api/v1
# nada escuchando en 3009 → la API falla, el WiFi/LAN sigue vivo
```

**Intermitencia** (la prueba de fuego de la idempotencia): `flaky-proxy.mjs` con modo `DROP_RESPONSE` — reenvía el request (el efecto SÍ
ocurre) pero mata la respuesta, así que el cliente reintenta. Es el escenario del doble-cobro.

**Peer LAN falso** para probar el hub sin un segundo dispositivo:

```bash
dns-sd -R "Avoqado-POS-fake" "_avoqado-pos._tcp" local 9911 \
    did=fake-device wired=1 boot=1000 venue=<venueId>
```

**Impresora ESC/POS falsa:** escuchar en `:9100` y decodificar lo que llega. Verifica todo el camino menos el papel.

**adb inalámbrico:** si el daemon se reinicia se pierde el dispositivo. Se recupera con `adb mdns services` (da el puerto real, **cambia
cada vez**) y `adb connect <ip>:<puerto>`. El 5555 NO sirve en Android 11+.

⚠️ Al probar leases a mano: el TTL es 30s. Entre tomar la mesa desde un peer y tocar en la tablet tienen que pasar MENOS de 30s, o el lease
caduca y parece un bug que no lo es.

---

## 7. Estado y límites honestos (2026-07-25)

**Funciona y está verificado en hardware:** abrir mesa, rondas, efectivo, descuentos, cargos, cortesías, mover/asignar/anular, liberar,
separar y fusionar cheques, dividir por puesto — todo sin red. Hub LAN previniendo el doble-abre. Comanda imprimiendo offline. Cuarentena
visible para rechazos.

**NO está hecho:**

- **KDS por el WiFi del local (etapa 3.5, 29-sep): construido y con pruebas en Android e iOS; falta el QA en aparato apagando la
  red** (detalle en la copia de esta regla en avoqado-android / avoqado-ios, §3.4). Corregido aquí el 9-oct-2026: antes decía «KDS
  offline — es lo único grande que falta».
- **Fencing del lado del server** (rechazar intents con época vieja): necesita persistir `lastLeaseEpoch` por mesa. Sin eso el sistema ya es
  seguro (ADD_ITEMS fusiona, PAY_CASH es idempotente, la propiedad de mesa rechaza cruces), pero es la capa que falta.
- Indicador visual de árbitro/isla en el plano.
- El fix de impresión offline de **iOS** se hizo por paridad y lectura de código: **no se ha probado con un iPad y una impresora físicos.**

**No vender:** "servicio completo offline multi-terminal" mientras el KDS offline no exista.
