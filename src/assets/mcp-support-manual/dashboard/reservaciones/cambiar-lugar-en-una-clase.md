---
title: Cambiar a una persona de lugar en la misma clase, en el panel
description: En una clase con mapa de lugares, dale a una persona otra cama, bici o tapete sin sacarla de la clase ni mover su pago.
product: dashboard
category: reservaciones
task: cambiar-lugar-en-una-clase
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 581ac9e7400c23894458b4a4e4680985ecaaf443
browserTested: 2026-12-30
keywords:
  - cambiar de lugar en la clase
  - cambiar de cama
  - cambiar de bici
  - cambiar de reformer
  - máquina descompuesta
  - quiere otro lugar
  - sin lugar en el mapa
  - elegir lugar a una alumna
  - en qué lugar va
  - ese lugar ya está ocupado
---

## Antes de empezar

Necesitas permiso para editar reservaciones, que vienen en el plan Pro. La clase debe tener *Mapa de lugares* en su servicio.

## Pasos

1. En *Reservaciones* › *Calendario*, toca la clase y baja hasta *Asistentes*. Cada persona dice su lugar, por ejemplo *Lugar 9*.
2. Junto a su lugar, toca *Cambiar lugar*. Si dice *Sin lugar en el mapa*, toca *Elegir lugar*. También está en su reservación, en *Lugar en el mapa*.
3. Toca el lugar nuevo. Los grises ya están ocupados. Si reservó para dos o más, primero suelta el lugar que cambia y luego toca el otro.
4. Toca *Guardar lugar*: sale «Listo: lugar cambiado».

## Problemas frecuentes

- Sigue en la misma clase, con su mismo código y su mismo pago. Avoqado no le avisa del cambio: dile tú.
- Se puede cambiar aunque ya haya llegado, mientras la clase no esté terminada ni cancelada.
- Si sale «El lugar 9 ya está ocupado: elige otro.», alguien lo tomó mientras tenías el mapa abierto. El mapa se actualiza: elige otro.
- Si sale «Alguien más ya le cambió el lugar. Revisa el de ahora y vuelve a elegir.», otra persona la movió mientras tenías el mapa abierto. No se cambió nada: mira dónde quedó y, si hace falta, vuelve a elegir.
- Si sale «Está terminando de pagar en línea. Cámbiale el lugar cuando su reserva quede pagada.», espera a que termine su pago.
- Si dice «No hay otro lugar libre en esta clase.», no hay a dónde moverla. Para intercambiar a dos personas necesitas un lugar libre: mueve ahí a una, pasa a la otra y acomoda a la primera.
- *Sin lugar en el mapa*: entró con un pase, la anotaste tú, o su lugar se quitó del mapa. Está en la clase; sólo le falta lugar.
- Si se va el internet al guardar, sale «No supimos si el cambio quedó; puede tardar unos segundos en verse. Revisa el lugar antes de repetirlo.». Mira qué lugar dice. Si sigue igual, hazlo otra vez.
- Para pasarla a otro día u hora, abre su reservación y usa *Reagendar*.
- Si no ves *Cambiar lugar*, la clase no tiene mapa o tu puesto no puede editar reservaciones.
