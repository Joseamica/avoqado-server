---
title: Crear una orden de compra en el panel
description: Pide mercancía a un proveedor con una orden de compra desde Inventario › Órdenes de compra en el panel; cada renglón trae su IVA y el total es estimado.
product: dashboard
category: inventario
task: crear-orden-de-compra
requiredPermissions:
  - inventory:read
  - inventory:create
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: da823579eb5293e92c32b13f3ddb2ae53bce6052
keywords:
  - orden de compra
  - pedido a proveedor
  - comprar insumos
  - nueva orden de compra
  - no le llegó la orden al proveedor
  - mandar la orden de compra por correo
  - volver a mandarle el pedido al proveedor
  - cómo convierto un borrador en orden
  - el proveedor recibió un borrador
  - cambió el costo del ingrediente
  - costo promedio
  - el IVA sale mal en la orden de compra
  - el IVA de la orden de compra es de más
  - la tortilla no lleva IVA
  - insumo exento en la orden de compra
  - no encuentro añadir impuesto en la orden de compra
  - Editar tarifas no deja cambiar el IVA
  - IVA estimado y total estimado
  - IVA de cada artículo de la orden
---

## Antes de empezar

El inventario es para los negocios que tienen incluida la función de inventario. Necesitas permiso para ver el inventario y para crear en él; *Crear Orden* también pide permiso para editarlo.

## Pasos

1. En *Inventario* › *Órdenes de compra*, toca *Crear Orden de Compra*.
2. En *Nombre de proveedor*, toca *Seleccionar proveedor* y elige uno. Si no existe, escribe su nombre, toca *Crear "…"*, llena sus datos y toca *Guardar Proveedor*.
3. En *Productos e insumos de la orden*, toca *Agregar producto o insumo*, elige qué pides y llena la *Cantidad* y el *Precio Unitario*. Repite por cada producto.
4. Mira la columna *IVA* de cada renglón (*16 %*, *Tasa 0 %* o *Exento*) y, abajo, el *IVA estimado* y el *Total estimado*. Tú no eliges el impuesto: lo trae cada producto.
5. Toca *Crear Orden*: queda confirmada y, si el proveedor tiene correo en su ficha, le llega por correo. Si todavía no está lista, toca *Guardar como Borrador*: al proveedor no le llega nada, aunque la edites.
6. Para pedir un borrador, ábrelo en *Inventario* › *Órdenes de compra* y toca *Crear Orden*: ahí le llega el correo.
7. Para mandársela otra vez, ábrela, toca *Mandar por correo*, abajo del correo del proveedor, y confirma con *Mandar*. Ahí mismo dice «Correo enviado a…» con la fecha y la hora.

## Cómo se calcula el IVA

Cada ingrediente trae su propio *IVA de compra* (*16 %*, *Tasa 0 %* o *Exento*), que se cambia en su ficha: *Inventario* › *Ingredientes* › *Editar*. Un producto de reventa toma el IVA de venta de su producto; si su producto es de 8 % o tiene el IVA bloqueado, se compra al *16 %*, y si es «No objeto», como *Exento*. La orden suma el IVA renglón por renglón, por eso ya no hay «Añadir impuesto». Es una estimación: el IVA real es el de la factura del proveedor.

Al abrir la orden verás la columna *IVA* de cada renglón y, si hay dos tasas, el desglose por tasa («IVA 16 % sobre $100.00: $16.00» y «Tasa 0 % sobre $100.00»).

## Problemas frecuentes

- Si sale «Debes seleccionar un proveedor» o «Debes agregar al menos un renglón», revisa: un renglón sin producto no cuenta. Si sale «Revisa la cantidad y el precio del renglón…», ese renglón los trae en cero o mal escritos; si sale «Escríbelo sin comas y con punto decimal: 1500 o 1.5», quita las comas de miles.
- Si el IVA sale de más, es porque los ingredientes empiezan en *16 %*. Si la tortilla o un insumo no lleva IVA, abre su ficha, cambia *IVA de compra* a *Tasa 0 %* o *Exento* y toca *Guardar*. Las órdenes ya guardadas conservan el IVA con que se crearon. *Editar* (borrador o rechazada) pone el IVA nuevo sólo si la orden ya es de IVA por renglón; una orden creada antes de este cambio sigue con su único IVA, y para ponerle el nuevo toca *Duplicar* y crea la orden de nuevo.
- Si un renglón dice «IVA…», el panel todavía lee el catálogo: espera, porque mientras tanto no deja crear ni guardar. Si dice «Este insumo ya no está activo: cámbialo o quítalo», elige otro producto o quita el renglón. Si dice «No se pudo leer el catálogo», toca *Reintentar*.
- En una orden nueva, *Editar tarifas* sólo cambia la *Comisión*: el IVA sale de cada renglón. Las órdenes creadas antes de este cambio llevan un solo IVA para toda la orden: se ven y se ajustan como antes y ahí *Editar tarifas* sí cambia el impuesto.
- Si un renglón de la orden queda como *Dañado* o *No tramitado*, el total ajustado le quita el IVA con la tasa de ese renglón.
- *Crear Orden* crea la orden y la deja confirmada en el mismo guardado. Si sale «Para confirmar la orden necesitas el permiso de editar órdenes de compra. Pídeselo a tu administrador.», todavía puedes usar *Guardar como Borrador*. Sin ese permiso, el borrador tampoco muestra *Crear Orden*.
- Si en el borrador sale «No pudimos confirmar el cambio. Revisa tu conexión: aquí verás cómo quedó la orden.», mira su estado: si ya dice *Confirmada*, quedó; si sigue en *Borrador*, toca *Crear Orden* otra vez.
- Si al proveedor no le llegó, abre la orden: si dice «Correo enviado a…», revisa esa dirección con él y toca *Mandar por correo*. Si dice «no salió» o «No sabemos si salió», también toca *Mandar por correo*. Si no ves el botón, la orden sigue en *Borrador*, ya se recibió o se canceló, el proveedor no tiene correo en su ficha (lo dice ahí) o te falta el permiso de editar inventario.
- Si sale «No pudimos confirmar si el correo salió», toca *Reintentar* en esa ventana: si ya le llegó, no se le manda otro. Si sale «Ya hay otro correo de esta orden que no estabas viendo», no se mandó nada: lee cómo terminó ése y, si hace falta, toca *Mandar por correo* otra vez.
- Si sale «No pudimos confirmar el guardado. Toca «Reintentar» para confirmar este mismo envío.», toca *Reintentar*: repite el mismo envío y no crea otra orden. Si ya cerraste la pantalla, busca el folio en *Inventario* › *Órdenes de compra* antes de capturarla otra vez.
- Si sale «¿Es la misma compra?», el panel encontró una orden reciente con los mismos renglones de ese proveedor. Toca *Ver orden* para revisarla y, si es otra compra, toca *Sí, crear otra*.
- Si sale «Error al crear la orden de compra» u otro aviso, lee lo que dice y corrígelo. Si no queda claro, pide que lo revise una persona del equipo de Avoqado.
- Si un ingrediente estaba en negativo porque se vendió sin tenerlo registrado, lo que recibes cubre primero lo que faltaba: con −200 g y 1 kg recibido, quedan 800 g.
- Al recibir la orden, el *Costo por Unidad* del ingrediente queda en el promedio de lo que tienes: con 10 kg a $20 y 10 kg recibidos a $25, queda en $22.50, y el costo de sus recetas se actualiza solo en unos segundos. Lo ya vendido no cambia, y un producto recibido a $0 suma existencia sin mover el costo.
