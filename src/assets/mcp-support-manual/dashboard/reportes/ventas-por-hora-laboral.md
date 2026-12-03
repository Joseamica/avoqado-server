---
title: Entender «Ventas por hora laboral» del Inicio en el panel
description: Lo cobrado entre las horas registradas en el checador, por día de negocio (de 4:00 a. m. a 4:00 a. m.), con la cuenta a la vista.
product: dashboard
category: reportes
task: ventas-por-hora-laboral
requiredPermissions:
  - home:read
  - analytics:read
  - attendance:read
sourceRepo: avoqado-web-dashboard
sourceRef: 76fa6f62fadd872c9e24d88fab6a5954448bbb16
keywords:
  - ventas por hora laboral
  - ventas por hora trabajada
  - cuánto vendo por hora
  - productividad del personal
  - pesos por hora
  - no aparece ventas por hora laboral
  - el checador está apagado
  - sin horas registradas en el checador
  - checadas por revisar
  - no cuadra con total ventas
  - empieza a las 4 de la mañana
  - día de negocio
  - elige 366 días o menos
---

## Antes de empezar

La fila sale en *Inicio* › *Rendimiento* sólo en negocios de comida (restaurantes, bares, cafeterías y parecidos) y sólo para quien, además de ver el inicio y las analíticas, puede ver *Asistencia*. Las horas salen del checador: si el personal no checa entrada y salida, la fila no tiene cifra.

## Pasos

1. En *Inicio* › *Rendimiento*, la fila *Ventas por hora laboral* dice cuánto se cobró por cada hora trabajada: lo cobrado entre las horas del checador, por ejemplo «$281.12/h».
2. Debajo viene la cuenta, por ejemplo «$5,330.00 cobrado ÷ 18 h 57 min · mié 2 de dic, 4:00 a.m. – ahora». Lo cobrado es *Total ventas* sin propina; las horas, las del checador sin descansos.
3. El día de esta fila va de las 4:00 a. m. a las 4:00 a. m. del día siguiente, como el corte de la caja: antes de las 4:00 a. m., *Hoy* sigue siendo ayer. Por eso puede no cuadrar con las demás cifras.
4. La flecha compara contra *en comparación con*; si el periodo todavía no termina, hasta la misma hora. Si el periodo de comparación no tiene horas en el checador, sale «N/D».

## Problemas frecuentes

- Las horas no cuentan descansos ni checadas rechazadas; una checada abierta cuenta hasta ahora. Las demás cifras de *Inicio* cuentan de medianoche a medianoche: la cuenta dice de qué hora a qué hora es esta fila.
- No aparece la fila: el negocio no es de comida o tu usuario no tiene permiso de *Asistencia*. Pídeselo al dueño o a un administrador.
- «— · El checador está apagado: actívalo en Asistencia»: el checador del negocio está apagado. La liga lleva a *Asistencia*.
- «— · Sin horas registradas en el checador»: nadie checó en esa ventana. No es $0: sin horas no hay cifra.
- «N checadas por revisar en Asistencia»: hay salidas olvidadas, turnos de más de 24 horas o checadas encimadas de la misma persona. Corrígelas en *Asistencia* y la cifra se ajusta sola.
- «— · Faltan cobros por leer: no se calcula»: no se pudieron leer todos los cobros del periodo. Vuelve a intentar en unos minutos.
- «Elige 366 días o menos para ver las ventas por hora laboral»: la fila lee a lo más un año.
- «No se pudo leer. Reintentar»: toca *Reintentar*. Si sigue, revisa *Total ventas* y *Asistencia* del mismo periodo.
