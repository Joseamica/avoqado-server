---
title: Recibir o rechazar un traslado entre sucursales en el panel
description: Registra en el panel lo que llegó de otra sucursal, cierra lo que no va a llegar y rechaza una solicitud de traslado.
product: dashboard
category: inventario
task: recibir-traslado
requiredPermissions:
  - inventory:read
  - inventory-transfers:read
  - inventory-transfers:receive
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ccca8a4bed4d1eea1c545d8ad31be0963beb78ab
keywords:
  - recibir traslado
  - llegó un traslado
  - traspaso entre sucursales
  - recibir de otra sucursal
  - rechazar traslado
  - rechazar solicitud de otra sucursal
  - cerrar diferencia
  - llegó incompleto
  - llegó menos de lo enviado
  - llegó dañado
  - no me sale el botón Recibir
  - no me deja poner cero
  - se recibió dos veces
  - son otras
  - el traslado cambió mientras capturabas
  - recibir en cajas
  - contar en kilos lo que llegó en cajas
  - llegó una caja incompleta
  - recibí el traslado y no subió la existencia
  - llegó caducado
---

## Antes de empezar

Arriba, elige la sucursal que recibe. Los traslados son para los negocios que tienen incluida la función de inventario, y tu puesto necesita los permisos de ver y de recibir traspasos. La mercancía de un proveedor se recibe en *Órdenes de compra*.

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, abre el traslado que llegó. Con *Requieren mi acción* ves los que te toca atender.
2. Toca *Recibir*; sale cuando está *En tránsito* o en *Recepción parcial*.
3. En cada insumo, deja en *Cantidad* lo que de verdad llegó (viene con lo pendiente). Si no llegó nada, déjalo en 0: no se registra y sigue pendiente. Si quieres, escribe *Notas*.
4. Toca *Confirmar*.
5. Si sale «El traslado se actualizó correctamente.», lo capturado ya entró. Queda *Completado*, o en *Recepción parcial* si falta algo.

## Si se surtió en cajas

- La cantidad se captura en cajas (o conos, o como se haya surtido). Si llegó una caja incompleta o prefieres pesar, toca *Contar en* kg y escribe los kilos. Con el mismo enlace regresas a cajas.
- Puedes recibir unas en cajas y otras en kilos: lo pendiente sale en cajas sólo cuando son cajas completas.
- *Cerrar diferencia* siempre va en la unidad del insumo (kilos, litros o piezas).

## Si llegó menos o llegó dañado

- Lo que falta sigue pendiente; no se registra como merma solo. Si llega después, vuelve a tocar *Recibir*.
- Si ya no va a llegar, toca *Cerrar diferencia*, revisa *Tipo de diferencia* (*Dañado*, *Perdido en tránsito*, *Error de cantidad*, *No despachado* u *Otro*) y *Cantidad*, y toca *Confirmar*. Lo cerrado ya no se puede recibir ni regresa a la sucursal que lo envió.
- En *Cerrar diferencia*, deja en 0 lo que no quieras cerrar todavía.

## Rechazar o cancelar

- *Rechazar* sale sólo en la sucursal a la que le pidieron la mercancía, con el traslado en *Solicitado*: tócalo, escribe el *Motivo* y toca *Confirmar*.
- Un envío que ya va *En tránsito* no se puede rechazar: no lo recibas y usa *Cerrar diferencia*.
- *Cancelar* sólo sale antes del envío (*Solicitado* o *Aprobado*).

## Problemas frecuentes

- Si no sale *Recibir*, revisa la sucursal elegida, que la otra ya lo haya despachado y tus permisos.
- Si sale «No supimos si se guardó. Vuelve a tocar «Confirmar»: si ya había entrado, no se registra dos veces.» (se cortó el internet o el servidor no contestó), no cierres la ventana: toca *Confirmar* otra vez. Si ya cerraste la ventana o recargaste, mira *Recibido* antes de capturar otra vez.
- Si sale «Este traslado cambió mientras capturabas…», ya había entrado otra recepción o se cerró una diferencia (de otra persona, o tu propio envío que no se confirmó) y no se registró nada de lo que capturaste: la ventana se cierra. Revisa *Recibido* y captura sólo lo que falta.
- Si sale «¿Son otras?», hace menos de 10 minutos ya se recibió esa misma cantidad de ese insumo. Si de verdad llegó otra entrega igual, toca *Sí, llegaron otras*. Si son las mismas, toca *Volver* y pon esas cantidades en 0: ya se registraron. Lo demás que hayas capturado sí se registra al confirmar.
- Si sale «Esta recepción ya se había registrado con otras cantidades…», cambiaste las cantidades después de un envío que sí había entrado: no se registró lo nuevo. Cierra la ventana, revisa *Recibido* y captura sólo lo que falta.
- Si todo está en 0, sale «Escribe al menos una cantidad mayor que 0.» y no se registra nada.
- Si dentro de la ventana sale «Este traslado cambió mientras capturabas. Si tú ya habías tocado «Confirmar», tócalo otra vez: no se suma dos veces.», tócalo otra vez sólo si fuiste tú; si no, cierra la ventana y revisa *Recibido*.
- Si sale «La recepción supera la cantidad pendiente del traslado», ya se recibió o se cerró una parte: recarga y captura sólo lo que falta.
- Si recibiste un insumo y su existencia no subió, su historial dice por qué, en *Inventario* › *Historial*. «Lote … caducado», justo después de la entrada del traslado, quiere decir que ese lote caducó ayer o antes, mientras venía en camino: al recibirlo sale solo de la existencia. Lo que caduca hoy sí queda a la venta el resto del día.
- Si ya recibiste de más, no captures nada más: pide que lo revise una persona del equipo de Avoqado.
