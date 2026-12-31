---
title: Revisar reportes avanzados
description: Consulta reportes por forma de pago, impuestos, categorías y cuentas por cobrar.
product: dashboard
category: reportes
featureCode: AVOQADO_REPORTS
dashboardRoutes:
  - reports/payment-methods
  - reports/taxes
  - reports/voids
  - reports/sales-by-category
  - reports/pay-later-aging
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-30
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - revisar-reportes-ventas
  - ver-pagos
  - ver-pedidos
keywords:
  - reporte por método de pago
  - reporte de impuestos
  - ventas por categoría
  - los impuestos no coinciden
  - las categorías salen vacías
  - métodos de pago
  - formas de pago
  - filtrar el reporte por horas
  - ventas de un turno
  - ventas de la noche después de medianoche
  - el reporte no cuadra con el corte de caja
  - no tienes permiso para ver reembolsos
  - reembolsos dice incluido en pro
  - formas de pago sólo enseña hoy
---

## Antes de empezar

Los reportes avanzados responden preguntas más específicas que el resumen de ventas. Sirven para separar ventas por forma de pago, impuestos, categorías y cuentas por cobrar. Algunas entradas avanzadas pueden aparecer como próximamente en el Dashboard; cuando una pantalla aún no está disponible, usa el reporte general y filtros existentes como respaldo.

Antes de compartir datos, confirma sucursal, rango de fechas, zona horaria, moneda y si estás revisando ventas cobradas, ventas netas o cuentas pendientes.

## Pasos

1. Abre **Reportes > Resumen de ventas** para establecer el total base.
2. Usa **Formas de pago** cuando necesites separar tarjeta, efectivo, links u otros medios disponibles.
3. Usa **Impuestos** para revisar cargos fiscales cuando el reporte esté habilitado.
4. El reporte **Anulaciones** todavía aparece como «Pronto». Las cancelaciones se revisan en **Ventas > Historial de ventas** (guía «Ver el historial de ventas»).
5. Consulta **Ventas por categoría** para comparar grupos del menú.
6. Entra a **Cuentas por cobrar** para revisar saldos pay later, antigüedad y seguimiento.
7. Exporta solo después de validar que el periodo y filtros coinciden con la pregunta del negocio.

## Problemas frecuentes

Si un reporte avanzado aparece como próximamente, no tendrá botón directo activo hasta que exista la pantalla en Dashboard. Si cuentas por cobrar no aparece, revisa permiso `tpv-reports:pay-later-aging`. Si impuestos o formas de pago no coinciden con ventas, compara contra pagos, reembolsos, descuentos y cancelaciones. Si categorías salen vacías, revisa configuración del menú.

## Qué reportes trae cada plan

- **Plan Gratis:** **Resumen de ventas** y **Formas de pago** enseñan sólo el día de hoy. Arriba sale **Hoy** con un candado y dice que el histórico está disponible en Pro.
- **Desde el plan Pro:** todas las fechas en esos dos reportes, y además **Ventas por producto**, **Ventas por categoría** y **Reembolsos**.
- En el plan Gratis, esas tres pantallas dicen **Incluido en Pro** y llevan una estrella en el menú. No es un problema de permisos: es del plan. La lista **Cambios por revisar**, arriba de Reembolsos, sí se puede usar.

## Ver sólo unas horas del día (por ejemplo, un turno)

En **Ventas por categoría** y en **Ventas por producto** toca **Horas de los informes diarios**, elige **Personalizado**, escribe **Hora inicio** y **Hora fin** y toca **Aplicar**.

- El reporte corta en el minuto que escribes, y el último minuto cuenta completo: de 06:00 a 14:18 trae las ventas hasta las 14:18 con 59 segundos.
- Para partir el día en dos turnos sin contar nada dos veces, empieza el segundo un minuto después: 06:00 a 14:18 y 14:19 a 23:59.
- Cada venta cuenta a la hora en que se abrió, no a la hora en que se cobró. Una cuenta abierta a las 14:10 y cobrada a las 14:40 sale en el primer turno.
- También cuentan las cuentas abiertas que todavía no se cobran, así que el número de un turno puede subir si a una de esas cuentas le agregan productos.
- Estos dos reportes suman lo vendido con cualquier forma de pago. El efectivo esperado del corte de caja también cuenta el fondo, las entradas y los retiros, así que pueden ser distintos.
- Un horario puede pasar de medianoche: de 20:00 a 02:00 trae la noche completa, hasta las 02:00 con 59 segundos, y la pantalla avisa **Termina al día siguiente.** Toda la noche sale en la fecha en que empieza, también si termina ya de mañana, como 22:00 a 06:00. Junto a la fecha, el panel cambia a **Días de 22:00 a 06:00 del día siguiente**. Por eso tus turnos juntos pueden no sumar lo mismo que **Todo el día**, que va de 4:00 a. m. a 4:00 a. m.
- Si abres antes de las 4:00 a. m., escribe tu horario tal cual: de 03:00 a 11:00 trae esa mañana completa en su fecha, y junto a la fecha dice **Días de 03:00 a 11:00**. Si más de la mitad del horario es de antes de las 4:00 a. m., como 01:00 a 05:00, cuenta con la noche anterior y dice **Días de 01:00 a 05:00 de la madrugada siguiente**; para ver sólo el final de tu noche, pon como fin la hora a la que cierras. Si la hora de inicio es 00:00, el día sigue siendo de 4:00 a. m. a 4:00 a. m.
- Si falta una de las dos horas, **Aplicar** se apaga y la pantalla dice **Escribe la hora de inicio y la de fin.**

## Cómo comparar reportes

No todos los reportes suman igual. Formas de pago explica cómo se cobró; impuestos explican componentes fiscales; categorías explican qué se vendió; cuentas por cobrar explica lo pendiente. Para conciliación, cruza reportes con **Ventas > Transacciones** y **Saldo disponible**.

Cuando prepares un cierre, documenta el rango exacto y quién generó el reporte. Esto ayuda a resolver diferencias después, especialmente cuando hay ventas de varios cortes de caja o sucursales.

## Cuándo pedir ayuda

Contacta soporte si cuentas por cobrar no carga, si un reporte disponible exporta datos distintos a la pantalla o si una métrica no se explica con filtros. Incluye reporte, fecha, sucursal, filtros y captura del total comparado.
