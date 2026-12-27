---
title: Gestionar inventario avanzado
description: Revisa órdenes de compra, conteos, transferencias, reabastecimientos y rentabilidad.
product: dashboard
category: inventario
featureCode: AVOQADO_INVENTORY
dashboardRoutes:
  - inventory/purchase-orders
  - inventory/auto-reorder
  - inventory/stock-counts
  - inventory/transfers
  - inventory/restocks
  - inventory/profitability
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-14
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-inventario
  - revisar-reportes-ventas
keywords:
  - órdenes de compra
  - conteo de inventario
  - transferencias
  - rentabilidad
  - la orden automática aparece por enviar
  - el proveedor no recibió la orden automática
  - no le llegó el pedido al proveedor
  - el reorden automático no pidió un insumo
  - por qué no se pide un insumo en el re-orden
  - ningún proveedor tiene su precio
  - no hay cantidad que pedir
  - el re-orden dice que ya está pedido
  - esto es lo que se pediría al prenderlo
  - bajo la orden mínima del proveedor
  - cómo pongo la orden mínima de un proveedor
  - cambiar el precio de un proveedor
  - cuánto me cobra cada proveedor
  - el precio del proveedor no se guardó
  - el insumo se guardó pero no el precio
  - el total de la orden queda bajo la orden mínima
  - reenviar pedido
  - mandar la orden de compra por correo
  - la orden de compra no sube el stock
  - el conteo no coincide
  - la orden cambió mientras la editabas
  - no pudimos confirmar el guardado
  - reintentar guardar orden de compra
  - cerré la pantalla y no sé si se creó la orden
  - me salió que ya existe una orden igual
  - se duplicó mi pedido
  - orden de compra duplicada
  - guardando la orden
  - guardando proveedor
  - crear orden está apagado mientras guardo el proveedor
  - escríbelo sin comas
  - no se pudo guardar la configuración del re-orden automático
  - no puedo cambiar el proveedor de una orden de compra
  - no sé si se guardó el proveedor
  - ya pedido
  - ya está en otra orden
  - ya viene en camino
  - pedí dos veces lo mismo
  - me sale ya pedido al crear la orden
  - el IVA sale mal en la orden de compra
  - el IVA de la orden de compra es de más
  - ¿dónde pongo el IVA del insumo?
  - la tortilla no lleva IVA
  - insumo exento en la orden de compra
  - Editar tarifas no deja cambiar el IVA
  - no encuentro añadir impuesto en la orden
  - IVA estimado y total estimado de la orden
  - pesar en báscula
  - recibir pesando
  - empaque vacío
  - el cartón de la caja
  - la báscula da menos que la nota
  - la báscula da más que la nota
  - se paga lo que dice la nota
  - pedí cajas y me cobran por kilo
  - no deja recibir de más
  - no puedo pesar este renglón
  - la orden se quedó parcial
  - ya no llega lo que falta
  - el proveedor ya no va a mandar el resto
  - cerrar una orden parcial
  - cancelé la orden y desapareció el gasto
  - no me deja cancelar el pedido
  - cerrar lo que falta
---

## Antes de empezar

Inventario avanzado sirve para pasar de revisar existencias a controlar abastecimiento, auditoría y rentabilidad. Antes de crear o revisar
movimientos, confirma que ingredientes, unidades, proveedores y recetas estén bien configurados. Si esos datos base están mal, las órdenes
de compra, conteos y rentabilidad también saldrán mal.

Ten en cuenta que algunas pantallas son operativas y otras son de auditoría. Conteos y transferencias pueden existir para revisar eventos ya
creados por el equipo, mientras que órdenes de compra y rentabilidad requieren decisiones administrativas.

## Pasos

1. Abre **Inventario > Órdenes de compra** para revisar pedidos a proveedores.
2. Verifica proveedor, ingredientes, cantidades, costo, IVA, estado y fecha esperada.
3. Usa **Conteos de inventario** para auditar recuentos físicos y diferencias.
4. Revisa **Transferencias** cuando existan movimientos entre ubicaciones o áreas.
5. Consulta **Reabastecimientos pendientes** para identificar necesidades cuando la pantalla esté disponible.
6. Entra a **Rentabilidad** para comparar precio, costo, margen y productos que necesitan revisión.
7. Antes de ajustar stock o precios, guarda evidencia del dato que explica el cambio.

## Enviar una orden del reorden automático

1. Abre el correo del reorden y toca **Revisar y enviar**. También puedes abrir **Inventario > Órdenes de compra > Por enviar** en el panel.
   Si **Por enviar** no carga, toca **Reintentar** en esa lista o abre el folio desde el aviso del reorden.
2. Si el panel pide iniciar sesión, usa tu cuenta con permiso para gestionar el inventario de esa sucursal.
3. Revisa el proveedor, su correo, la dirección de entrega, las cantidades y el **Total con IVA**, que suma el IVA de cada insumo
   (un insumo en **Tasa 0 %** o **Exento** no lleva IVA). Toca **Enviar al proveedor** para confirmar.
   Si el botón está apagado y ves «El reorden automático está apagado», actívalo en **Inventario > Re-orden automático**. Si el aviso
   dice que el reorden automático no está incluido en tu plan actual, revisa **Tu plan**. Si el panel avisa que no pudo actualizar
   la lista, toca **Reintentar** para revisar los datos vigentes antes de enviar.
4. Si la orden sigue **Por enviar** y el reorden automático está activo en tu plan y en esa sucursal, el aviso nocturno llega por los
   canales que tengas activados. Para recibirlo, necesitas acceso a inventario y permiso de compra en esa sucursal. Si ya no necesitas
   la compra, abre la orden y toca **Cancelar pedido**.
5. Al confirmar, la orden queda **Enviada** y su **Total con IVA** cuenta para el tope del día. En la ficha verás **Enviando correo…**
   y después **Correo enviado** o un aviso del correo. Si el panel dice que no pudo confirmar si salió, pregúntale al proveedor si
   ya lo recibió. Si la dirección fue rechazada o falta, corrígela en **Proveedores** y vuelve a la ficha.
6. Si **no le llegó el pedido al proveedor**, en **Inventario > Órdenes de compra** abre la compra. En una orden que hiciste tú, toca
   **Mandar por correo**, abajo del correo del proveedor, y confirma con **Mandar**; ahí mismo dice si el último correo salió. En una del
   re-orden automático, toca **Reenviar correo**. Lee el aviso y confirma con **Reenviar correo**. Puedes hacerlo incluso si la ficha dice **Correo enviado**. Se envía el mismo folio y resumen.
   Si el proveedor ya lo recibió, le llegará otra vez. El reenvío requiere permiso para editar pedidos y está disponible mientras la
   compra siga **Enviada** y sin recepción, en una sucursal real y con correo del proveedor.
   Si ves «No pudimos confirmar si el reenvío salió.», toca **Reintentar** en esa misma ventana. Si ese intento ya salió,
   el proveedor no recibirá otro correo por el reintento. Cerrar la ventana y confirmar de nuevo cuenta como otro reenvío.
   Si ves «Esta orden no tiene un resumen de compra que se pueda reenviar», verifica el folio con el proveedor.
   Si después de un reintento la ventana sólo ofrece **Cerrar** (el reintento venció, cambió el correo del proveedor, la compra ya
   no se puede reenviar o ya no tienes permiso), pregúntale al proveedor si le llegó antes de confirmar otro reenvío.

Si el panel indica que cambió el nombre o el punto de reorden de un insumo, el proveedor todavía no recibe el correo. Toca
**Cancelar pedido**, abre **Inventario > Re-orden automático** y toca **Ejecutar ahora** para preparar una orden con los datos vigentes.
Si ves «Se rechazó un pedido de uno de estos insumos en los últimos 14 días», el borrador sigue **Por enviar** y el correo no sale.
Para rehacerlo, toca **Cancelar pedido** y después **Ejecutar ahora** en **Inventario > Re-orden automático**. El sistema omite los
insumos con un rechazo vigente.
Si ves «No se pudo ejecutar el reorden» o «Hay una corrida o un guardado en curso», vuelve a tocar **Ejecutar ahora** en esa pantalla.
Si ves «No pudimos confirmar la corrida. Revisa las órdenes de compra antes de volver a ejecutar.», abre **Inventario > Órdenes de compra** antes
de repetirla. **Ejecutar ahora** está apagado mientras tengas cambios sin guardar: toca **Guardar** primero. Si el aviso dice que uno o
más insumos quedaron fuera por el tope diario, esos no entraron en las órdenes de esta corrida.
Si el panel indica que existe otra orden abierta o que se repuso el insumo, revisa el inventario y cancela el borrador que ya no
corresponde. Si el total supera el tope diario, el panel conserva la orden para que la revises.

Si un insumo bajo no aparece en **Por enviar**, abre **Inventario > Re-orden automático** y revisa **Esto se re-ordenaría hoy**.
Si debajo del insumo dice «Bajo la orden mínima de» y el nombre del proveedor, el pedido completo a ese proveedor todavía no llega
a la **Orden Mínima** que tiene en **Inventario > Proveedores**. El aviso indica cuánto falta. El sistema no sube las cantidades:
vuelve a revisar en cada corrida y prepara la orden cuando el pedido alcance ese mínimo. Al tocar **Ejecutar ahora**, el aviso
también dice cuántos insumos no se pidieron por esta razón.

**Esto se re-ordenaría hoy** usa la misma regla que la corrida y se vuelve a leer después de **Ejecutar ahora**: lo que acabas de
pedir pasa a decir que ya está pedido. Primero salen los insumos que sí se pedirían, con su proveedor; los demás llevan un guion
en lugar del proveedor y dicen debajo por qué no:

- «Ya está pedido: tiene una orden de compra abierta.» Busca esa orden en **Inventario > Órdenes de compra**.
- «No se pide: ningún proveedor tiene su precio.» Abre el insumo en **Inventario > Ingredientes**, elige quién lo surte en
  **Proveedores**, revisa en su renglón cuánto te cobra por unidad del insumo y guarda. Al elegirlo, si el insumo tiene costo, el
  renglón ya lo trae escrito: cámbialo si el proveedor te cobra otro. Si queda vacío, sale «Escribe el precio de este proveedor.»
  y no se guarda hasta que lo escribas.
- «No se pide: el precio de su proveedor está en otra unidad o en cero.» Abre el insumo en **Inventario > Ingredientes** y, en
  **Proveedores**, escribe en el renglón de ese proveedor su precio por unidad del insumo y guarda.
- «No se pide: no hay cantidad que pedir.» La cantidad sale de lo consumido en los últimos 90 días; sin consumo registrado no se
  propone ninguna. Si lo necesitas, crea la orden a mano.
- «No se pide: su orden de compra se rechazó hace menos de 14 días.» Vuelve a proponerse al pasar ese plazo; antes, créala a mano.
- «No se pide: su urgencia es menor que la mínima.» Cambia **Urgencia mínima** en esa pantalla y toca **Guardar**.
- «No se pide hoy: no cabe en el tope de gasto diario.» Sube **Tope de gasto diario (MXN)** y toca **Guardar**, o compra a mano.

Si arriba dice «El re-orden automático está apagado: esto es lo que se pediría al prenderlo.», nada de esa lista se pide solo
hasta que lo actives. La lista muestra hasta 50 insumos; abajo dice cuántos quedan fuera («Y 13 insumos más.»).

Si el aviso de **Ejecutar ahora** dice que un insumo «quedó fuera por el tope diario», el pedido pasa del
**Tope de gasto diario (MXN)** de esa pantalla. Cuando el proveedor tiene **Orden Mínima**, su pedido entra completo o no entra:
el sistema no lo parte para ajustarlo al tope. Sube el tope y toca **Guardar**, o haz esa compra manual.

Cada proveedor de un insumo tiene su propio precio, el que usa el re-orden automático (en una orden de compra que haces a mano, el
precio se escribe en la orden). Para verlo o cambiarlo, abre el
insumo en **Inventario > Ingredientes** (tres puntos, **Editar**): en **Proveedores** sale un renglón por proveedor con su precio por
unidad del insumo. Cambia el que quieras y toca **Guardar**: se guarda el precio de los proveedores que agregaste o cambiaste, tal como
se ve en su renglón, y cambiarlo no cambia el costo del insumo. Un proveedor que agregas trae escrito el costo del insumo, si lo tiene;
cámbialo si te cobra otro. Si el renglón dice «Este precio está en otra unidad», escribe el precio por la unidad del insumo. Un precio de $0 no se puede
guardar. Si al guardar sale «El insumo se guardó, pero no el precio de:» con el nombre de un proveedor, ese precio no cambió: el
aviso dice por qué (por ejemplo, alguien más lo cambió mientras editabas y ahora es otro). Si sale «no supimos si quedó el precio
de:», no llegó la confirmación del guardado. En los dos casos abre el insumo otra vez, revisa el precio y vuelve a guardarlo si hace
falta. Para cambiar estos precios o agregar proveedores, tu puesto necesita el permiso de crear en Inventario; sin él, los renglones
se ven pero no se pueden editar.

Para poner, cambiar o quitar la orden mínima de un proveedor, abre **Inventario > Proveedores**, toca el lápiz del proveedor
(**Editar Proveedor**), escribe la cantidad en **Orden Mínima (MXN, con IVA)** y toca **Guardar**. Déjala vacía para quitarla. Si no
ves el lápiz, pídele a tu administrador el permiso para editar inventario. Al crear un proveedor nuevo el campo también aparece. Una
compra manual a ese proveedor por menos de esa cantidad tampoco se puede crear: el panel avisa «El total de la orden queda bajo la
Orden Mínima de este proveedor». Si necesitas el insumo antes de juntar el mínimo, agrega más producto a la compra o baja o quita la
**Orden Mínima** del proveedor.

El resultado del correo sólo cambia el aviso del correo. Para cancelar la compra, abre el pedido y toca **Cancelar pedido**.
Si cancelas una automática confirmada, el diálogo dice «Si el proveedor ya recibió este pedido, avísale que lo cancelaste.» y
«Su importe sigue contando para el tope del día en que se confirmó.» Cada día tiene su propio tope. También puedes hacer una compra manual.

## Recibir pesando en báscula

Sirve cuando el proveedor cobra por kilo (huevo, carne, fruta). Primero, en **Inventario > Ingredientes**, abre el insumo (tres puntos,
**Editar**) y en **Presentaciones de compra y salida**, en la que compras (por ejemplo **Caja**), escribe **Empaque vacío**: lo que pesa
el empaque solo (el cartón de la caja). Toca **Guardar presentaciones**, ahí mismo; el **Guardar** de arriba no guarda las
presentaciones.

1. Abre la orden en **Inventario > Órdenes de compra** y toca **Recibir** en el renglón.
2. Toca **Pesar en báscula**. Si la orden va en cajas, escribe **Cuántas llegaron (Caja)**.
3. Escribe lo que marca la báscula. Si pesas en partes, toca **Otra pesada**: se suman. Una que se quede en blanco se escribe o se
   quita con la ✕.
4. Revisa **Cartón total**, lo que pesa TODO el cartón. En cajas sale ya calculado («50 × 2 kgs por Caja, del ingrediente»);
   corrígelo si hace falta. En un renglón en kilos escríbelo, o pon 0 si vino sin empaque.
5. Escribe **Lo que dice la nota del proveedor**. En cajas es obligatoria; en kilos, opcional.
6. La ventana dice cuántos kilos entran. Toca **Usar** (o **No pesar** para cerrar la báscula) y luego **Guardar**.

Entra lo menor entre la nota y la báscula menos el cartón: lo que le pagas al proveedor. Si la báscula da más que la nota, lo de más no
se paga ni entra; si da menos, se descuenta de la nota.

Si la orden va **en cajas**, las cajas son las que cuentan para la orden y los kilos para el inventario y el dinero: entran los kilos
pesados, no el estimado. Si llegaron todas las cajas, la orden queda **Recibida** aunque pesen menos. Si llegan menos cajas, las demás
quedan pendientes; si ya no van a llegar, usa **Cerrar lo que falta** (abajo).

- **Cartón total** sale en blanco: la presentación no tiene **Empaque vacío**, o cambió de contenido después de que hiciste la orden.
  Escríbelo a mano.
- Si cambias cuántas cajas llegaron, el cartón se vuelve a calcular: si lo habías corregido, corrígelo otra vez.
- «Son más de las que faltan por recibir»: la orden no deja recibir de más. Si de verdad llegaron, corrige la orden.
- **Recibir todo** no cambia lo que ya pesaste; si a ese renglón todavía le faltan, te lo dice y lo demás queda pendiente.
- Al guardar, «Orden recibida exitosamente» sale sólo si ya no falta nada; si falta algo, sale «Recepción guardada. La orden todavía
  tiene renglones por recibir.»; en lo demás, «Recepción guardada.»
- «Este renglón ya tiene capturas de otra forma»: en un mismo renglón captura todo pesado o todo a mano. Toca **Deshacer** en el
  renglón y vuelve a capturar.
- Si no ves **Pesar en báscula**, el insumo no es por peso, el renglón está en una presentación sin equivalencia en kilos o su
  equivalencia tiene tantos decimales que lo pedido no cabe en 3.
- Desde la tablet las cajas se reciben sin pesar, al peso estimado de la orden.

## Cerrar lo que falta de una orden

Úsalo cuando ya llegó parte de una orden y el proveedor te avisa que lo demás ya no va a llegar. Antes la orden se quedaba **Recibida
Parcialmente** para siempre, o se cancelaba con la mercancía ya dentro y su gasto dejaba de contarse.

1. Abre **Inventario > Órdenes de compra** y entra a la orden **Recibida Parcialmente**.
2. Toca los tres puntos **…** y luego **Cerrar lo que falta**. En una orden a la que ya le llegó algo, esta opción aparece en lugar de
   **Cancelar pedido**.
3. La ventana enseña cada renglón que falta, ya marcado: «llegaron 9 de 10 kg · se cierra 1 kg», o «no llegó nada» si no llegó nada.
   También salen, sin casilla, los renglones que marcaste **Dañado** o **No se tramitará**: se cierran junto con lo demás.
4. Abajo verás **Total de la orden**, antes y después (por ejemplo «$510.40 → $354.96»). Mientras se calcula dice «Calculando…».
5. Toca **Cerrar lo que falta**. Al terminar verás «Listo: la orden quedó en $354.96.».

Qué pasa después: lo pedido de cada renglón queda en lo que llegó y el total baja con su IVA. Si ya no queda nada pendiente, la orden
queda **Recibida**. El reorden automático vuelve a poder pedir ese insumo, y deja de contar como «ya pedido». El inventario no cambia:
lo que llegó, ya entró. En la ficha el renglón dice «pediste 10 (1 cerrado)», y el reporte del proveedor sigue contando lo que no
llegó. Si ya subiste la factura del proveedor, se vuelve a revisar contra el total nuevo.

Si lo que faltaba llega después, regístralo en una orden nueva: la cerrada ya no lo acepta. Lo que marcaste **Dañado** o **No se
tramitará** también se cierra y deja de contar en el total. Si la ventana dice que el
impuesto de la orden no sale de su tasa (pasa con algunas órdenes armadas desde la factura del proveedor), esa orden no se puede cerrar así.

## Problemas frecuentes

Si una orden de compra no actualiza stock, revisa si fue recibida o sigue pendiente. Si un conteo no coincide, revisa fecha, usuario y
movimientos posteriores. Si una transferencia no aparece, confirma sucursal y rango de fechas. Si rentabilidad muestra margen bajo, valida
receta, costo de ingrediente y precio de venta antes de cambiar el producto.

Cada insumo trae su propio **IVA de compra** (**16 %**, **Tasa 0 %** o **Exento**), que se cambia en **Inventario > Ingredientes**:
toca los tres puntos del insumo, **Editar**, cambia **IVA de compra** y **Guardar**. Todos empiezan en **16 %**, así que si el IVA de una
orden sale de más, revisa ahí los insumos que no llevan IVA (la tortilla, por ejemplo). Un producto de reventa toma el IVA de venta de su
producto. En **Crear Orden** la columna **IVA** de cada renglón lo muestra, y abajo salen **IVA estimado** y **Total estimado**: el IVA real
es el de la factura del proveedor, y tú no eliges ningún impuesto (ya no hay **Añadir impuesto**). Al abrir una orden verás la columna
**IVA** y, si tiene dos tasas, el desglose por tasa. Las órdenes ya guardadas conservan el IVA con que se crearon. **Editar** (borrador o rechazada)
pone el IVA nuevo sólo si la orden ya es de IVA por renglón; una orden creada antes de este cambio sigue con su único IVA, y para ponerle
el nuevo toca **Duplicar**. En una orden con IVA por renglón, **Editar tarifas** sólo cambia la comisión.
Las órdenes creadas antes de este cambio llevan un solo IVA para toda la orden, se ven y se ajustan como antes, y en ellas **Editar tarifas**
sí cambia el impuesto. Si marcas un renglón como dañado o no tramitado, el total ajustado le quita el IVA con la tasa de ese renglón.
Si un renglón dice **IVA…**, espera a que cargue el catálogo; si dice **Este insumo ya no está activo: cámbialo o quítalo**, elige otro
producto o quita el renglón.

Si al guardar una orden de compra ves **Escríbelo sin comas y con punto decimal**, escribe cantidades, precios y comisión (o el impuesto de una
orden antigua) sin comas de miles y con punto decimal (1500 o 1.5). Si ves **La orden cambió mientras la editabas; ábrela de nuevo.**, revisa la versión vigente que
aparece junto a lo que escribiste. Abre **Editar** o **Editar tarifas** de nuevo para aplicar tu cambio sobre esa versión. Si ves **Esta
captura ya se guardó con otros datos. Ábrela de nuevo.**, abre la orden de nuevo antes de editarla.

Al elegir **Crear Orden**, la orden queda **Confirmada** en ese mismo guardado y, si el proveedor tiene correo en su ficha, el pedido le llega
por correo. **Guardar como Borrador** la deja en **Borrador** y al proveedor no le llega nada, aunque la edites. Cuando esté lista, ábrela en
**Inventario > Órdenes de compra** y toca **Crear Orden**: ahí sale el correo. Si ves
**Para confirmar la orden necesitas el permiso de editar órdenes de compra. Pídeselo a tu administrador.**, aún puedes guardar el borrador;
sin ese permiso tampoco verás **Crear Orden** en el borrador. Si ves **No pudimos confirmar el cambio. Revisa tu conexión: aquí verás cómo quedó
la orden.**, mira su estado: si ya dice **Confirmada**, quedó; si sigue en **Borrador**, vuelve a tocar **Crear Orden**.

Para dar de alta a un proveedor desde **Crear Orden**, busca su nombre y toca **Crear «nombre»**. Se abre la ventana **Detalles del Nuevo
Proveedor** sobre la orden. Toca **Guardar Proveedor**. Mientras ves **Guardando proveedor…**, los campos y la orden quedan bloqueados.
Al guardar un proveedor nuevo, la ventana se cierra y aparece su nombre en la orden. Si ves **Ese proveedor ya existe. Búscalo en la
lista (puede tardar unos segundos en aparecer). Si no aparece, puede estar desactivado: revísalo en Proveedores.**, cierra la ventana y
selecciónalo en la lista de proveedores de la orden. Si no está en esa lista, abre **Inventario > Proveedores** y revisa si su ficha
está desactivada. Mientras la orden dice **Guardando la orden…**, espera a que termine para cambiar datos.
Si ves **No pudimos confirmar si el proveedor se guardó. Búscalo en la lista antes de crearlo otra vez.**, cierra la ventana y
búscalo en la lista de proveedores de la orden.

Al **Editar** una orden, el proveedor sólo se muestra: no se cambia. Para pedirle lo mismo a otro, en **Inventario > Órdenes de compra** abre
los tres puntos de la orden, toca **Duplicar**, cambia ahí el proveedor y cancela la anterior. Si ves **Para guardar cambios necesitas
el permiso de editar órdenes de compra. Pídeselo a tu administrador.**, **Guardar** queda apagado.

Si ves **Sin conexión: la orden no se guardó. Vuelve a guardar cuando regrese el internet.**, el pedido no salió del panel: revisa tu
internet y vuelve a tocar **Crear Orden** o **Guardar como Borrador**.

En las unidades, **Caja de 24** equivale a 24 piezas y **Caja** a una. Para cambiar el estado de una compra, recibirla o guardar el
reorden automático necesitas permiso para editar el inventario; sin él esos botones no aparecen o están apagados. **Editar tarifas**
también pide ese permiso, y dar de alta un proveedor desde la orden pide permiso para crear en el inventario.

En **Inventario > Re-orden automático**, el **Tope de gasto diario** debe ser mayor a 0; déjalo vacío si no quieres tope. Si al tocar
**Guardar** en esa pantalla ves «No pudimos confirmar el guardado. Revisa la configuración y, si falta tu cambio, vuelve a hacerlo.»,
la pantalla vuelve a leer sola y lo que muestra es lo que quedó guardado. Si dice «No pudimos cargar esta información», toca **Reintentar**
cuando tengas conexión. Si falta tu cambio, hazlo otra vez y toca **Guardar**.

Si ves **No pudimos confirmar el guardado** y la captura sigue abierta, toca **Reintentar**. El panel repite el mismo envío aunque el
proveedor ya no aparezca en la lista. Si cerraste la captura, busca el folio en **Inventario > Órdenes de compra** de la misma sucursal antes de
volver a capturar la compra.

Al crear, editar o duplicar una orden, debajo de un renglón puede aparecer **Ya pedido**, por ejemplo «Ya pedido: 30 kg en la orden OC-12
· Enviada». Quiere decir que ese insumo o producto ya está en otra orden abierta de la misma sucursal: la cantidad es lo que falta por recibir de
esa orden, y al final va su estado (Borrador, Pendiente Aprobación, Aprobada, Enviada, Confirmada, Por recibir o Recibida Parcialmente). El
estado es el que tiene guardado la orden; no confirma que el proveedor ya la surtió. «Por recibir» es una orden marcada En Camino. Toca **Ver orden** para abrirla en otra pestaña. Es
sólo un aviso: puedes guardar la orden igual. Se enseñan hasta tres órdenes por renglón y, si hay más, «y … órdenes abiertas más». Si la
otra orden está en cajas y ésta en kilos, cada una sale con su propia unidad; no se suman. El mismo aviso aparece en el detalle de una
orden en Borrador, Pendiente Aprobación, Aprobada, Enviada o Rechazada. El aviso se consulta al agregar el renglón, al abrir la orden y
al regresar a la pestaña; no cambia solo mientras la pantalla sigue abierta, así que si la dejaste abierta un rato y alguien recibió o
canceló la otra orden, cambia de pestaña y regresa (o vuelve a abrir la orden) para verlo al día. El aviso puede tardar
unos segundos en salir después de elegir el insumo o producto, sobre todo con internet lento; no hace falta esperarlo para seguir capturando. Si ya
pasó ese momento y no aparece, es por una de tres cosas: no hay otra orden abierta con ese insumo o producto; sí la hay, pero de él ya no falta nada por recibir (ya llegó completo, o su
renglón se marcó **Dañado** o **No se tramitará**); o no se pudo consultar en ese momento. En los tres casos la orden se guarda normal.
Las órdenes recibidas completas, rechazadas o canceladas no cuentan.

Al tocar **Crear Orden**, puedes ver **Hace … min se creó OC-… con los mismos renglones de este proveedor. ¿Es la misma compra?**. El panel
encontró una orden de esa sucursal en los últimos 30 minutos con el mismo proveedor y los mismos renglones, cantidades, unidades,
presentaciones y precios. Toca **Ver orden** para revisar el folio en otra pestaña. Si hay más de una igual, el aviso las enlista debajo
de **También tienen los mismos renglones:** y cada folio se abre al tocarlo. Vuelve a la pestaña de la captura y, si es otra compra,
toca **Sí, crear otra**: vale para las órdenes que enseña el aviso, y sólo vuelve a preguntar si después se creó otra igual. Al editar la captura, el aviso anterior desaparece. **Guardar como Borrador** se puede usar sin ese aviso.

Si compraste en kilos un insumo que almacenas en gramos, **Editar** y **Duplicar** muestran kilos en la cantidad. Al cambiar el insumo o producto, la
cantidad usa la unidad del nuevo. Si la orden ya tenía dos cajas de 12, **Editar** conserva 12 por caja al corregir cantidad o
precio o al volver a elegir la misma «Caja». Para tomar la equivalencia vigente del catálogo, quita ese renglón y agrega de nuevo el
producto y su presentación. Si es el único renglón, agrega el nuevo primero y después quita el anterior. Al **Duplicar**, la compra nueva
usa la equivalencia vigente de cada presentación.

Si dice **La orden que guardaste se eliminó después. Revisa la lista.**, vuelve a **Órdenes de compra** y revisa las órdenes que quedan. Si el
servidor rechazó la captura, el mensaje indica qué corregir. Si ves **No se encontraron estos insumos en la sucursal**, revisa que los
insumos de la captura sigan disponibles en esa sucursal.

Si **Editar** y **Editar tarifas** están apagados y aparece **No pudimos actualizar la orden.**, toca **Reintentar** en el detalle antes de
editar.

Si pierdes internet antes de tocar **Guardar** en **Inventario > Re-orden automático**, verás **No se pudo guardar la configuración**.
Lo que escribiste sigue en la pantalla y puedes editarlo. Cuando vuelva la conexión, toca **Guardar** de nuevo.

## Cómo investigar diferencias

Empieza por historial y conteos antes de modificar cantidades. Después revisa órdenes recibidas, transferencias y recetas que descuentan
ingredientes. Para rentabilidad, valida unidad de compra contra unidad de consumo; muchas diferencias nacen de gramos, piezas, litros o
porciones mal convertidas.

Si un producto es rentable en papel pero no en operación, revisa modificadores, mermas, descuentos y promociones. La rentabilidad del menú
depende tanto de costos como de cómo se vende el producto.

## Cuándo pedir ayuda

Escala a soporte si una orden recibida no mueve inventario, si un conteo guardado desaparece, si una transferencia muestra cantidades
incorrectas o si rentabilidad calcula costos que no coinciden con recetas revisadas. Incluye ingrediente, producto, fecha, sucursal y
captura del historial.
