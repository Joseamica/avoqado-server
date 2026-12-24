---
title: Ver cuántas personas asistieron a cada clase en el panel
description: Asistencia a clases dice, por cada clase que ya empezó, cuántos estaban inscritos, cuántos llegaron, cuántos no y cuántos quedaron sin marcar.
product: dashboard
category: reportes
task: asistencia-a-clases
requiredPermissions:
  - reports:read
featureCode: RESERVATIONS
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: c47d1e9c9d27e8b9e568545e99d50798170f1987
keywords:
  - cuántas alumnas asistieron
  - asistencia a clases
  - reporte de asistencia
  - cuántos llegaron a la clase
  - quién faltó a la clase
  - inscritos contra llegaron
  - no se presentaron
  - clases sin marcar
  - cuántas personas dio cada instructor
  - exportar asistencia a excel
---

## Antes de empezar

Necesitas permiso para ver reportes. Viene con las reservaciones, en el plan Pro. Para saber quién llegó, alguien tiene que marcarlo en cada reserva.

## Pasos

1. En *Reportes* › *Asistencia a clases*, elige las fechas (hasta un año). Son días de 4:00 a. m. a 4:00 a. m.
2. Arriba salen los totales del periodo; abajo, cada clase con *Inscritos* (y su cupo), *Llegaron*, *No se presentaron* y *Sin marcar*.
3. Para ver una sola clase o a un solo instructor, elígelos arriba. Cada filtro sale cuando hay más de uno.
4. Con *Exportar a Excel* bajas todas las clases del periodo con esos filtros, no sólo la página que ves.

## Problemas frecuentes

- *Inscritos* no es lo mismo que *Llegaron*: el primero es quién apartó su lugar; el segundo, a quién le marcaron la llegada.
- *Sin marcar*: la clase ya empezó y nadie marcó si llegaron o no. No se sabe si asistieron. Para corregirlo, abre la reserva en *Reservaciones* y márcala.
- Una reserva de 2 personas cuenta como 2.
- Las reservas canceladas no cuentan. Una clase cancelada sale con *Cancelada* y no suma en los totales.
- Una clase que todavía no empieza no sale.
- Aquí se cuentan personas, no nombres. Los nombres están en cada clase, en *Reservaciones*.
- Si sale «Todavía no has dado clases», ninguna clase programada ha empezado en este negocio.
