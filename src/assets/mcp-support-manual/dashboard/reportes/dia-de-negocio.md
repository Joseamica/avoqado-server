---
title: Entender a qué hora empieza y termina cada día de ventas en el panel
description: Inicio, los reportes de ventas, el correo de la mañana y la IA cuentan cada día de 4:00 a. m. a 4:00 a. m. del día siguiente, en la hora de tu negocio.
product: dashboard
category: reportes
task: dia-de-negocio
requiredPermissions:
  - home:read
  - reports:read
sourceRepo: avoqado-web-dashboard
sourceRef: fc7ad7c84b91b22b4549d21a4786d3f3be045c83
keywords:
  - ventas de la madrugada en el día anterior
  - no cuadra con el corte de caja
  - a qué hora empieza el día
  - a qué hora termina el día
  - la venta de la 1 de la mañana sale en el día anterior
  - ventas después de medianoche
  - hoy no trae lo de la madrugada
  - día de negocio
  - corte del día
  - 4:00 a. m.
  - métodos de pago
---

## Antes de empezar

Necesitas permiso para ver el inicio y los reportes. La hora es la misma para todos los negocios y no se cambia: cada día empieza a las 4:00 a. m. en la zona horaria de tu negocio.

## Pasos

1. En *Inicio* y en *Reportes* › *Resumen de Ventas*, junto a las fechas sale «Días de 4:00 a. m. a 4:00 a. m. del día siguiente»: así se cuenta cada día.
2. Una venta de la 1:30 a. m. del sábado cuenta en el viernes. Así, la noche de un bar que cierra a las 2:00 a. m. queda en un solo día.
3. *Hoy* empieza a las 4:00 a. m. Entre las 12:00 a. m. y las 4:00 a. m., *Hoy* todavía es el día anterior y trae lo que se vendió en la noche.
4. En *Tipo de reporte* › *Días* del *Resumen de Ventas*, cada renglón va de 4:00 a. m. a 4:00 a. m. En *Horas*, cada venta sale a su hora real: la de la 1:30 a. m. sale a la 1.
5. El correo de ventas de cada mañana y las respuestas de la IA cortan el día igual, de 4:00 a. m. a 4:00 a. m.
6. En *Tipo de reporte* › *Resumen por horas* del *Resumen de Ventas*, las horas van de las 4:00 a. m. a las 3:00 a. m.: la madrugada sale al final de su día.

## Problemas frecuentes

- Si no cuadra con el corte de caja: el corte cuenta el efectivo de su propio periodo («Periodo desde…»), no un día; el *Resumen de Ventas* cuenta todas las formas de pago de 4:00 a. m. a 4:00 a. m.
- Si un total de la IA no cuadra con el *Resumen de Ventas* del mismo día, revisa *Sin cobrar*: una cuenta abierta o pagada a medias no cuenta como venta en el Resumen hasta que se cobra, y la IA sí puede contar lo ya abonado.
- La misma leyenda sale en *Ventas* › *Transacciones* y *Historial de ventas* (también en su ventana *Exportar*, así el archivo trae los mismos días que la pantalla), en *Ventas* › *Delivery* › *Hoy*, y en *Reportes* › *Reembolsos*, *Formas de pago* y *Ventas por producto*: ahí también cada día va de 4:00 a. m. a 4:00 a. m. Sólo cambia en *Ventas por producto* y *Ventas por categoría* si en *Horas de los informes diarios* pides un horario que cruza las 4:00 a. m., como 22:00 a 06:00 o 03:00 a 11:00: la leyenda dice las horas de ese día.
- *Liquidación de hoy*, en *Inicio*, sigue por día de calendario: es lo que cae hoy en tu banco, no lo que vendiste.
