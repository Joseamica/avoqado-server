---
title: Cambiar el modo de la caja (Mostrador, Mesas o Citas) en el POS Windows
description: Elige si esta computadora trabaja en Mostrador, Mesas o Citas. Cambiarlo pide permiso; sin él, un encargado lo autoriza con su código.
product: windows
category: ayuda
task: cambiar-modo-del-aparato
requiredPermissions:
  - tpv-terminal:settings
versionMin: 2.25.80
sourceRepo: avoqado-android
sourceRef: 1a36b66083d7d69e2942bf0cb1d0202f13253f9e
deviceTested: 2026-12-14
keywords:
  - cambiar modo
  - modo de la caja
  - modo de punto de venta
  - poner mesas
  - quitar mesas
  - no salen las mesas
  - pasar a mostrador
  - modo citas
  - no me deja cambiar el modo
  - no tiene permiso para cambiar el modo
  - se necesita autorización
  - código de encargado
---

## Antes de empezar

Está en todos los planes. Cualquiera puede abrir la lista de modos, pero cambiarlo pide el permiso «Acceder a configuración del terminal» (de fábrica lo tienen Administrador y Propietario; el dueño lo da o lo quita en el panel, en *Roles y permisos*). Vale sólo para esta computadora: las otras cajas del negocio no cambian.

## Pasos

1. Da clic en *Más* y luego en la tarjeta *Modo* (dice el modo de ahora, por ejemplo *Mostrador*). Se abre *Modo de punto de venta*.
2. Da clic en el modo que quieres: *Mostrador* (cobro en el mostrador), *Mesas* (cuentas por mesa y comandas) o *Citas* (agenda; sólo sale si el negocio tiene reservas).
3. Si tu usuario no tiene el permiso, sale *Se necesita autorización*: un encargado con permiso teclea su código y da clic en *Autorizar*. La sesión sigue siendo la tuya.
4. La caja cambia al momento y abre la pantalla de ese modo (*Mesas*, *Cobrar* o *Calendario*).

## Problemas frecuentes

- Si sale en rojo «Tu usuario no tiene permiso para cambiar el modo de esta caja. Pide a alguien con permiso que entre con su usuario.», el negocio tiene apagado el *PIN de gerente*: alguien con permiso entra con *Cambiar usuario* (en *Más*) y lo cambia.
- Si sale «Ese código no autoriza «cambiar los ajustes de esta terminal»» (en versiones anteriores, «Ese código tampoco tiene este permiso»), el código es de alguien sin el permiso (de fábrica, un gerente no lo tiene): pide el de un administrador o del dueño.
- Si tenías una venta a medias en *Cobrar*, se borra al cambiar de modo: cóbrala o dale *Guardar carrito* antes.
- Sin internet, quien tiene el permiso cambia el modo igual (se guarda en esta computadora). El código de un encargado sí necesita internet: sale «Necesitas conexión para pedir autorización» y el modo no cambia. Tampoco se puede usar *Cambiar usuario* sin internet; espera a que vuelva la conexión.
- Al activar reservas en *Más* › *Reservaciones*, la caja pasa a *Citas* sólo si tu usuario puede cambiar el modo; si no, las reservas se activan igual, sale *Calendario* y el modo se queda.
