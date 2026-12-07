---
title: Confirmar, registrar la llegada o completar una cita en el POS Android
description: Abre una cita del Calendario y márcala como confirmada, llegada, completada o no presentada en el POS Android.
product: android
category: reservas
task: atender-una-cita
requiredPermissions:
  - reservations:read
  - reservations:update
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - confirmar cita
  - check-in
  - registrar llegada
  - completar cita
  - no se presentó
  - no show
---

## Antes de empezar

*Calendario* sólo sale cuando en este aparato se activaron las reservas (en *Más*, *Reservaciones* y luego *Activar reservas*) y el plan las incluye.

## Pasos

1. En *Calendario*, toca la cita.
2. Si el cliente confirmó que viene, toca *Confirmar*.
3. Cuando llegue, toca *Check-in*.
4. Al terminar el servicio, toca *Completar*.
5. Si no llegó, toca *No se presentó*.

## Problemas frecuentes

- Cada botón se prende sólo en su momento: *Confirmar* en una cita pendiente, *Check-in* y *No se presentó* antes de la llegada, y *Completar* después del *Check-in*.
- Sin el permiso de editar reservaciones, los botones salen apagados.

## Sin internet

- Si aparece «Sin conexión: … al volver el internet.», la acción quedó guardada en el aparato: la app la manda sola cuando vuelve el internet. Desde la versión 2.25.74 también cuando el aparato siguió conectado a su red y sólo volvió el internet (lo revisa cada 10 segundos); en una versión anterior, en ese caso puede quedarse esperando hasta que el aparato se vuelva a conectar a la red o se reinicie la app. Cuando vuelva el internet, revisa la cita en *Calendario*.
- Desde la versión 2.25.74, si el servidor todavía no acepta un cambio guardado (por ejemplo, está ocupado), la app lo vuelve a intentar sola, cada vez más espaciado (a los 30 segundos, al minuto, a los 2 y luego cada 5 minutos), y *Calendario* sigue diciendo «1 cambio por subir»: no lo repitas. Si en 24 horas no entra, pasa a *Operaciones por revisar* con «Lleva más de 24 horas sin poder subirse…»: revisa la cita y hazlo otra vez si hace falta.
- Desde la versión 2.25.74, si al registrar la llegada, confirmar, completar o marcar *No se presentó* con internet sale «Primero tiene que subir un cambio de esta reserva que se guardó sin conexión. Inténtalo otra vez en un momento.», esa cita tiene un cambio que se guardó en el aparato sin internet y todavía no se manda: no se registró nada. Toca otra vez en un momento: la app manda primero ese cambio y después lo que tocaste.
