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
sourceRef: 5991d001c657bb12fb7846cecb73e9a658228297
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
---

## Antes de empezar

Arriba, elige la sucursal que recibe. Los traslados son para los negocios que tienen incluida la función de inventario, y tu puesto necesita los permisos de ver y de recibir traspasos. La mercancía de un proveedor se recibe en *Pedidos*.

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, abre el traslado que llegó. Con *Requieren mi acción* ves los que te toca atender.
2. Toca *Recibir*; sale cuando está *En tránsito* o en *Recepción parcial*.
3. En cada insumo, deja en *Cantidad* lo que de verdad llegó (viene con lo disponible). Si de un insumo no llegó nada, déjalo en 0: no se registra y sigue pendiente. Si quieres, escribe *Notas*.
4. Toca *Confirmar*.
5. Si sale «El traslado se actualizó correctamente.», lo capturado ya entró. Queda *Completado*, o en *Recepción parcial* si falta algo.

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
- Si sale «No se pudo actualizar el traslado.» o se cortó el internet, no toques *Confirmar* otra vez: recarga la página y mira *Recibido*. Captura sólo lo que todavía no aparece; en una recepción parcial, repetirla la suma dos veces.
- Si todo está en 0, sale «Escribe al menos una cantidad mayor que 0.» y no se registra nada.
- Si sale «Otra persona actualizó este traslado mientras capturabas.», revisa *Disponible* en cada insumo y corrige la *Cantidad* antes de tocar *Confirmar*.
- Si sale «La recepción supera la cantidad pendiente del traslado», ya se recibió o se cerró una parte: recarga y captura sólo lo que falta.
- Si ya recibiste de más, no captures nada más: pide que lo revise una persona del equipo de Avoqado.
