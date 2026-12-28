---
title: Agregar un ingrediente en el panel
description: Da de alta un ingrediente o insumo con su unidad, existencias, costo e IVA de compra desde Inventario › Ingredientes en el panel.
product: dashboard
category: inventario
task: agregar-ingrediente
requiredPermissions:
  - inventory:read
  - inventory:create
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: dc3feda5152e2efc0a83a43e2623225ac72cba12
keywords:
  - agregar ingrediente
  - dar de alta insumo
  - materia prima nueva
  - nuevo ingrediente
  - no me deja cambiar la unidad
  - unidad del ingrediente apagada
  - ¿dónde pongo el IVA del insumo?
  - IVA de compra del ingrediente
  - la tortilla no lleva IVA
  - insumo exento de IVA
  - cambiar el IVA de un ingrediente a tasa 0
  - el IVA sale mal en la orden de compra
  - precio de surtido
  - ponerle precio a la caja que mando a otra sucursal
  - ubicación en almacén
  - en qué estante está el insumo
  - me equivoqué en el costo del ingrediente
  - corregí el costo y mis ventas siguen con el costo viejo
  - cambiar el costo de un ingrediente
  - corrección de costo en el historial
---

## Antes de empezar

El inventario es para los negocios que tienen incluida la función de inventario. Necesitas permiso para ver el inventario y para crear en él.

## Pasos

1. En *Inventario* › *Ingredientes*, toca *Agregar Ingrediente*.
2. Escribe el *Nombre* y el *SKU* (el botón de junto genera uno), y revisa la *Categoría* y la *Unidad*: ya traen un valor. Elige bien la *Unidad*: después ya no se puede cambiar.
3. Escribe el *Stock Actual*, el *Stock Mínimo* y el *Punto de Reorden*.
4. En *Costo y Compra*, escribe el *Costo por Unidad*.
5. Al final de *Costo y Compra*, revisa *IVA de compra*: ya trae *16 %*. Si ese ingrediente no lleva IVA (la tortilla, por ejemplo), elige *Tasa 0 %* o *Exento*.
6. Toca *Guardar*: sale «Ingrediente creado exitosamente».

## Problemas frecuentes

- Si sale «El costo debe ser mayor a cero…», escribe el costo; si lo preparan ustedes y su costo ya va en la receta, marca *Lo hacemos aquí*.
- Si debajo de un campo sale «Requerido», llénalo. Si marcas *Perecedero*, también pide la *Vida Útil (días)*.
- Si sale «El stock mínimo debe ser menor o igual al punto de reorden…», sube el *Punto de Reorden* o baja el *Stock Mínimo*.
- Si al tocar *Guardar* sale «Ya existe un ingrediente con este SKU en esta sucursal» o cualquier otro error, no lo vuelvas a crear, tampoco con otro SKU: pudo quedar creado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
- La *Unidad* se elige al crear el ingrediente y después ya no se puede cambiar: al abrirlo en *Inventario* › *Ingredientes* sale apagada con «La unidad se elige al crear el ingrediente y ya no se puede cambiar…», porque cambiarla no convertiría lo que ya se registró. Si quedó mal, crea un ingrediente nuevo con la unidad correcta y cámbialo en sus recetas. Si el anterior tenía existencias, súmalas al nuevo con *Ajustar Stock*, ya en la unidad nueva (5 kg son 5,000 g), y deja el anterior en cero; si es perecedero, revisa la caducidad, porque el ajuste la cuenta desde hoy. Al final puedes borrar el anterior: sólo se puede cuando ya no está en ninguna receta ni en ningún extra.
- ¿Me equivoqué en el costo? En *Inventario* › *Ingredientes* toca los tres puntos del ingrediente, elige *Editar*, cambia *Costo por Unidad* y toca *Guardar*. Lo que ya tienes pasa a valer el costo nuevo y las ventas que siguen suman ése; el aviso dice cuánto valía y cuánto vale. Lo ya vendido no cambia. Lo que entró con orden de compra, llegó de otra sucursal o está retenido conserva su precio. En *Inventario* › *Historial* queda como «Corrección de costo», con quién la hizo.
- Si al cambiar el costo sale «Ese lote se está usando en este momento…», no se guardó nada: hay una venta en curso. Toca *Guardar* otra vez.
- ¿Dónde pongo el IVA del insumo? En su ficha, en *IVA de compra*. Para uno que ya existe, en *Inventario* › *Ingredientes* toca los tres puntos del ingrediente, elige *Editar*, cambia *IVA de compra* y toca *Guardar*. Necesitas permiso para editar inventario.
- El *IVA de compra* sólo lo usa la orden de compra para estimar el IVA de cada renglón; el real es el de la factura del proveedor. Las órdenes ya guardadas conservan el IVA con que se crearon. Las nuevas y las que se hacen con *Duplicar* usan el de hoy; *Editar* lo pone sólo en una orden que ya es de IVA por renglón, no en una creada antes de este cambio.
- Si el IVA sale mal en la orden de compra, casi siempre es porque el ingrediente sigue en *16 %*: todos empiezan ahí. Cámbialo a *Tasa 0 %* o *Exento* en su ficha.
- ¿Dónde pongo en qué estante o tarima está? En la ficha del ingrediente, en *Ubicación en almacén*: texto libre, como lo digan ustedes. Sale al despachar un traslado y en su remisión.
- ¿Cómo le pongo precio a lo que surto a otra sucursal? En *Inventario* › *Ingredientes* toca los tres puntos, elige *Editar* y, en *Presentaciones de compra y salida*, escribe *Precio de surtido* en la caja, el cono o el kilo. Toca *Guardar presentaciones*, ahí mismo: el *Guardar* de arriba no las guarda. Ya lleva IVA, sólo sale en la remisión y no cambia el costo.
- ¿Sale «Alguien cambió las presentaciones mientras las editabas»? Otra persona las guardó antes que tú. No se guardó nada: revisa cómo quedaron y vuelve a hacer tu cambio.
- ¿Sale «No sabemos si se guardaron» en las presentaciones? Falló el internet o el servidor tardó de más. Toca *Guardar presentaciones* otra vez: te confirma cómo quedaron y no se duplica.
