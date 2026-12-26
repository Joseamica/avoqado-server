---
title: Recibir la mercancía de una orden de compra en el panel
description: Registra en el panel lo que llegó de una orden de compra y qué hacer si sale «¿Son otras?», «La orden cambió» o «No supimos si se guardó».
product: dashboard
category: inventario
task: recibir-mercancia
requiredPermissions:
  - inventory:read
  - inventory:update
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ace2f8929039a671801d9daedb68611b95a2a43b
keywords:
  - recibir mercancía
  - recibir orden de compra
  - recibir todo
  - me llegó el pedido
  - ya llegó la mercancía
  - me sale ¿Son otras?
  - la orden cambió
  - alguien más recibió mientras capturaba
  - no supimos si se guardó
  - recibí dos veces
  - se sumó dos veces
  - dañado en la entrega
  - no se tramitará
  - no puedo recibir la orden
  - se borró del menú
  - no puedo borrar el producto
  - viene en la orden
---

## Antes de empezar

El inventario es para los negocios que tienen incluida la función de inventario. Necesitas permiso para ver el inventario y para editarlo: sin el de editar, el servidor rechaza lo que guardes.

## Pasos

1. En *Inventario* › *Órdenes de compra*, abre la orden de compra que llegó.
2. En el renglón que llegó, toca *Recibir*, escribe cuántos en *¿Cuántos llegaron ahora?* y toca *Guardar* en esa ventana. Si llegó todo, toca *Recibir todo*, arriba de la tabla.
3. Si algo llegó roto o no se va a surtir, toca los tres puntos del renglón y elige *Dañado en la entrega* o *No se tramitará*. En un *Borrador* esos puntos no salen: ahí quita el renglón con *Editar*.
4. Para quitar un renglón de lo capturado toca *Deshacer*; para limpiar todo, *Recibir ninguno*.
5. Arriba, toca *Guardar*: hasta entonces no se suma nada al inventario (el *Guardar* de la ventana sólo anota la cantidad).
6. Si sale «Orden recibida exitosamente», ya quedó y el renglón dice *Recibido*.

## Problemas frecuentes

- Si sale la ventana «¿Son otras?» con «Hace N min… ya se registraron…», no se guardó nada: ese renglón ya tuvo esa misma cantidad hace menos de 10 minutos. Si son las mismas, toca *Volver* y quítalas con *Deshacer*; si llegaron otras, toca *Sí, llegaron otras*.
- Si sale «La orden cambió: alguien más recibió mercancía mientras capturabas», no se guardó tu captura y se borró. Revisa lo que ya dice *Recibido* y captura sólo lo que todavía no aparece.
- Si sale «No supimos si se guardó», se perdió la respuesta (internet lento o cortado) y el panel no lo repite solo. Revisa *Recibido* en la orden recargada y, si no aparece lo que capturaste, vuelve a capturarlo: no se suma dos veces.
- Si dice que tampoco se pudo cargar cómo quedó la orden, recarga la página y revisa *Recibido* antes de capturar otra vez.
- Si ya recibiste de más (por ejemplo, confirmaste «Sí, llegaron otras» sin ser otras), no captures nada más: pide que lo revise una persona del equipo de Avoqado.
- Si sale «No se puede recibir: «X» se borró del menú», ese producto se borró después de pedirlo y no se suma al inventario de algo que ya no se ve. Márcalo *No se tramitará* o quítalo de la orden; si sí lo vas a seguir vendiendo, vuelve a darlo de alta antes de recibirlo.
- Si al borrar un producto sale «No se puede borrar «X»: viene en la orden …», primero recibe esa orden, marca el producto *No se tramitará* o quítalo de la orden, y luego bórralo.
