---
title: Conectar Avoqado con Claude o ChatGPT
description: Consulta y opera tu negocio (ventas, reservaciones, clientes, caja, personal, menú e inventario) desde Claude o ChatGPT con la cuenta y los permisos que ya tienes en Avoqado.
product: dashboard
category: configuracion
dashboardRoutes:
  - settings/role-permissions
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - VIEWER
lastVerified: 2026-12-27
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - asignar-permisos-roles
keywords:
  - no veo conectarme en inicio
  - entré con código y me pide contraseña
  - conectar con chatgpt
  - conectar con claude
  - conector de avoqado
  - claude no encuentra una sucursal
  - chatgpt dice que necesito otro plan
  - no me deja cambiar algo desde claude
  - entrar con google al conectar claude
  - no tengo contraseña para conectar chatgpt
  - el conector dice correo o contraseña incorrectos
---

## Antes de empezar

El conector de Avoqado permite que un asistente de IA, como Claude de Anthropic o ChatGPT de OpenAI, consulte la información de tu negocio y haga cambios que tú le pidas. Necesitas una cuenta activa de Avoqado. El asistente ve y hace **sólo lo que tu usuario ya puede ver y hacer** en cada sucursal: si en una sucursal eres administrador y en otra sólo consultas, el asistente respeta esa diferencia. También cuentan tu plan y si el módulo está activo: hay funciones, como reservaciones, lealtad, reportes avanzados o el control de inventario y recetas, que dependen de tu plan. Mira qué trae cada plan en https://avoqado.io/pricing. Corregir las piezas de un producto se puede en todos los planes; registrar compras o merma por el asistente pide el control de inventario.

Cada conexión queda ligada a **una organización**. Si eres dueño de la organización, el asistente puede responder sobre todas sus sucursales juntas; si perteneces a dos organizaciones, eliges una al conectar y puedes conectar la otra por separado.

El conector cubre la operación diaria: ventas y reportes, órdenes, pagos y reembolsos registrados, menú y catálogo, inventario y compras, traslados entre sucursales, reservaciones y clases, clientes y lealtad, promociones, mesas, caja y turnos, personal y asistencia, comisiones y propinas, impresoras y reseñas. **No incluye** ejecutar cobros ni reembolsos, identificadores oficiales (RFC, CURP, NSS), facturación (CFDI), nómina ni compra de planes.

## Pasos

Si acabas de activar tu prueba sin tarjeta y ves **Avoqado con ChatGPT o Claude** en **Inicio**, toca **Ver ejemplo · 18 s**. Puedes tocar **Conectarme** en cualquier momento del video y elegir tu asistente. La **X** de la invitación la minimiza. Puedes seguir usando el panel y retomar el ejemplo en esa pestaña.

1. Abre la aplicación de tu elección. También puedes hacerlo si ya no ves **Conectarme**.
   - En [las apps de ChatGPT](https://chatgpt.com/apps/), busca **Avoqado** y abre su ficha.
   - En Claude, abre **Customize > Connectors** y busca **Avoqado**. En español es **Personalizar > Conectores**. También puedes ir directo a [Avoqado en Claude](https://claude.ai/directory/connectors/avoqado).
2. Pulsa **Conectar**. Se abre la página de Avoqado. Entra igual que en tu panel:
   - **Con código:** abre [el panel de Avoqado](https://dashboard.avoqado.io) en el mismo navegador, elige **Entrar con código** y confirma el código de tu correo en el panel. Vuelve a tu asistente y toca **Conectar** otra vez.
   - **Con Google:** toca **Continuar con Google** y elige tu cuenta.
   - **Con contraseña:** escribe tu correo y contraseña de Avoqado y toca **Autorizar acceso**.
3. Revisa tu correo y los permisos. Si estás de acuerdo, confirma con **Conectar como** cuando aparezca tu correo. Si perteneces a varias organizaciones, elige cuál quieres conectar y toca **Conectar**.
4. Al volver a Claude, la conexión aparece activa. En Claude o ChatGPT, prueba la conexión con la pregunta «¿Qué sucursales tengo en Avoqado?». Puedes probarlo aunque todavía no tengas ventas.
5. Cuando tengas actividad, prueba estas preguntas y pedidos.
   - «¿Cómo van las ventas de hoy en todas mis sucursales?»
   - «¿Cuáles fueron los 5 productos más vendidos la semana pasada en Centro?»
   - «¿Qué productos se me están acabando?»
   - «¿Qué reservaciones tengo mañana?»
   - «¿Cuánto efectivo debería haber en la caja ahorita?»
   - «¿Quién no ha llegado a trabajar hoy?»
   - «Sube el precio del Café Latte a $55 en la sucursal Norte.»
6. Cuando pides un cambio que afecta a clientes o existencias (precio, disponibilidad de un producto, ajuste de inventario, receta, proveedor), el asistente primero te muestra **una vista previa** con el valor actual y el nuevo. El cambio sólo se aplica cuando confirmas. Crear una categoría, un producto o un insumo nuevo se aplica al momento.

## Problemas frecuentes

- **«Correo o contraseña incorrectos»:** si abriste tu cuenta con Google, no tienes contraseña de Avoqado. Toca **Continuar con Google** y elige esa misma cuenta. Si no ves ese botón, entra a dashboard.avoqado.io con Google en ese mismo navegador y vuelve a pulsar **Conectar** en tu asistente.
- **«Esta cuenta todavía no está ligada a Google»**. Entra al panel con tu correo y código o con tu contraseña y vuelve a conectar desde el mismo navegador.
- **«No encontramos una cuenta de Avoqado con ese correo»:** si ya entras a Avoqado, elegiste otra cuenta de Google: toca **Continuar con Google** otra vez y elige el correo con el que entras. Si te invitaron, primero acepta la invitación desde tu correo. Si eres el dueño y todavía no tienes cuenta, créala en dashboard.avoqado.io.
- **«No se pudo conectar»:** si la página dice «Recarga esta página», recárgala. Si dice «Intenta de nuevo», no la recargues: toca otra vez **Continuar con Google** o el botón que ibas a usar.
- **«Este intento ya no sirve»:** regresa a Claude o ChatGPT y vuelve a pulsar **Conectar**.
- **«No encuentro una sucursal»:** la conexión sólo ve la organización que elegiste y las sucursales donde tu usuario tiene acceso. Revisa tus permisos en **Configuración > Roles y permisos** o desconecta y vuelve a conectar eligiendo la otra organización.
- **«Me dice que necesito otro plan»:** la función depende del plan del negocio o de un módulo apagado. El mensaje indica cuál.
- **«No me deja cambiar algo»:** tu rol en esa sucursal no tiene ese permiso. Pídeselo al dueño o administrador.
- **Ventas en cero:** las cifras se calculan por la zona horaria de cada sucursal y sólo cuentan pagos completados.

## Privacidad y desconexión

Avoqado guarda durante 90 días un registro técnico de las llamadas (qué herramienta, cuándo y si funcionó), sin los datos de la respuesta. El proveedor del asistente procesa tu conversación según sus propias condiciones. Puedes desconectar Avoqado en cualquier momento desde los conectores de tu asistente. Detalle completo en el [Aviso de privacidad, sección 14](/privacy).

## Cuándo pedir ayuda

Escríbenos a hola@avoqado.io con tu correo de Avoqado, la sucursal, la pregunta que hiciste y la respuesta que recibiste.

## In English

Avoqado's connector lets Claude or ChatGPT work with the daily operation of your business (sales and reports, orders, recorded payments, menu, inventory and purchasing, reservations, customers and loyalty, promotions, tables, cash and shifts, staff and attendance, printers and reviews) and make changes you request. Find Avoqado in [ChatGPT apps](https://chatgpt.com/apps/) or [Claude connectors](https://claude.ai/directory/connectors/avoqado) and select Connect. If you use an email code, sign in to the [Avoqado dashboard](https://dashboard.avoqado.io) in the same browser first, then try Connect again. You can also sign in with Google or your Avoqado password. Review the account and permissions before confirming. Each connection is bound to one organization, and every tool enforces your role and permissions at each branch, your plan and module activation. Price, availability, stock, recipe and supplier changes show a preview and apply only after you confirm. Executing payments or refunds, government identifiers, tax invoicing, payroll and plan purchases are not included. Example prompts: "How are today's sales across all my branches?", "Top 5 products last week at Centro", "Which products are running low?", "What reservations do I have tomorrow?", "How much cash should be in the drawer?". Support: hola@avoqado.io. Privacy: https://avoqado.io/privacy (section 14).
