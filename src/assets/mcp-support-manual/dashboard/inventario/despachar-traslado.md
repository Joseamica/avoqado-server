---
title: Aprobar, despachar o cancelar un traslado en el panel
description: Aprueba lo que otra sucursal te pidió, envíalo completo o incompleto, o cancela un traslado desde el panel.
product: dashboard
category: inventario
task: despachar-traslado
requiredPermissions:
  - inventory:read
  - inventory-transfers:read
  - inventory-transfers:approve
  - inventory-transfers:dispatch
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ccca8a4bed4d1eea1c545d8ad31be0963beb78ab
keywords:
  - aprobar traslado
  - despachar traslado
  - cancelar traslado
  - enviar mercancía a otra sucursal
  - mandar menos de lo que pidieron
  - no me sale el botón Despachar
  - no me sale el botón Aprobar
  - existencia insuficiente para despachar
  - despaché de más
  - remisión
  - imprimir la nota de lo que mandé
  - descargar remisión del traslado
  - dónde está guardado el insumo
  - la remisión sale sin precio
---

## Antes de empezar

Para aprobar y despachar, elige arriba la sucursal **a la que le piden** la mercancía (la de origen).

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, abre el traslado. Con *Requieren mi acción* ves los que te toca atender.
2. Si está en *Solicitado*, toca *Aprobar*. Todavía no se mueve inventario.
3. Toca *Despachar*. En *Cantidad* viene lo solicitado, en cajas o en kilos según se pidió, y abajo su *Ubicación* en el almacén si la tiene.
4. Si vas a mandar menos, baja la cantidad y escribe *Motivo de la cantidad no despachada*.
5. Toca *Confirmar*. Queda *En tránsito* y los insumos salen de tu inventario. No se puede deshacer.

## Si mandaste menos o de más

- Lo que no mandaste queda pendiente: la sucursal que recibe lo cierra con *Cerrar diferencia*, tipo *No despachado*.
- Un insumo no puede ir en 0. Si de uno no tienes nada, cancela el traslado y creen otro sin él.
- Si mandaste de más, la otra sucursal lo recibe y te lo regresa con un traslado nuevo.

## Remisión

- Cuando el traslado ya salió, toca *Descargar remisión*: baja un PDF con lo que salió, a qué área va, el precio de surtido, el importe y dónde firman quien entrega y quien recibe.
- Es un papel para que la mercancía vaya acompañada. No es factura y no cobra nada.
- Si un renglón sale sin precio, esa presentación no tiene *Precio de surtido* o el traslado se pidió en la unidad del insumo. Ponerlo después no cambia los traslados ya creados.
- Si sale «No se pudo descargar la remisión. Intenta de nuevo.», vuelve a tocar el botón: descargarla no mueve nada.

## Cancelar

- *Cancelar* sale sólo antes del envío (*Solicitado* o *Aprobado*): tócalo, escribe el *Motivo* (mínimo 3 caracteres) y toca *Confirmar*. No se mueve inventario.
- En la sucursal de origen pide el permiso de aprobar traspasos; en la de destino, el de solicitar.

## Problemas frecuentes

- Si no salen *Aprobar* o *Despachar*, revisa la sucursal elegida, el estado del traslado y tus permisos.
- Si sale «Existencia insuficiente para despachar «<insumo>»», no hay suficiente de ese insumo (antes el mensaje traía un código, o decía «Stock insuficiente para el traslado»). Cuéntalo o baja la cantidad.
- Si sale «No supimos si se guardó. Vuelve a tocar «Confirmar»: si ya había entrado, no se registra dos veces.» (se cortó el internet o el servidor no contestó), no cierres la ventana: toca *Confirmar* otra vez. Si ya la cerraste o recargaste, mira el estado antes de repetir: si dice *En tránsito*, ya salió.
- Si sale «Este traslado cambió mientras capturabas…», alguien más ya lo movió (lo despachó, lo canceló o lo cambió) y no salió nada de tu inventario: la ventana se cierra; mira cómo quedó.
