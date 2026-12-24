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
sourceRef: 832984e877159bf3d1325f1bd9f403b28d0063ac
keywords:
  - cuántas alumnas asistieron
  - asistencia a clases
  - reporte de asistencia
  - cuántos llegaron a la clase
  - quién faltó a la clase
  - inscritos contra llegaron
  - no se presentaron
  - clases sin marcar
  - faltas en automático
  - dice que no se presentaron y sí fueron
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
- *En automático*, junto a *No se presentaron*: nadie marcó su llegada y el sistema les puso la falta al pasar la tolerancia. Pudieron haber ido. Para corregirlo, abre la reserva en *Reservaciones* y toca *Sí llegó*. No se puede con una reserva de TotalPass o Wellhub ni con una clase cancelada.
- *Sin marcar*: la clase ya empezó y todavía nadie marcó si llegaron o no.
- Una reserva de 2 personas cuenta como 2, también si llegó una sola: la llegada se marca por reserva.
- Las reservas canceladas no cuentan. Una clase cancelada sale con *Cancelada* y ni su cupo ni su gente suman en los totales.
- Una clase que todavía no empieza no sale.
- Aquí se cuentan personas, no nombres. Los nombres están en cada clase, en *Reservaciones*.
- «Todavía no has dado clases» sale cuando el negocio no tiene ninguna clase programada.
