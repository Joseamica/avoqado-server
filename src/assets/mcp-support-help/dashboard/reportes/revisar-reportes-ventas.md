---
title: Revisar reportes de ventas
description: Consulta resumen de ventas, ventas por producto, cancelaciones y gráficas del inicio.
product: dashboard
category: reportes
featureCode: AVOQADO_REPORTS
dashboardRoutes:
  - reports/sales-summary
  - reports/sales-by-item
  - reports/home-charts
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - VIEWER
lastVerified: 2026-12-30
sourceRepo: avoqado-web-dashboard
popular: true
relatedArticles:
  - revisar-reportes-avanzados
  - ver-pagos
  - ver-saldo-disponible
keywords:
  - resumen de ventas
  - cancelaciones en el resumen
  - ventas por producto
  - ver mis ventas
  - el reporte no coincide con los pagos
  - una métrica sale vacía
  - exportar reporte de ventas
  - ventas por producto de unas horas
  - el archivo no trae mis filtros
  - la hora del archivo no coincide
  - dentro de paquete
  - las flautas del paquete no salen como vendidas
  - las piezas de un combo no salen en el reporte
  - productos anulados
  - productos cancelados
  - ventas por producto por forma de pago
  - varias formas de pago
  - qué se vendió en efectivo
  - cargos por servicio en el resumen
  - la bolsa o el envío de uber no sale en ventas
---

## Antes de empezar

Reportes de ventas se usan para analizar resultados, no solo para ver transacciones individuales. Antes de descargar o compartir un reporte, confirma periodo, sucursal, tipo de vista y si necesitas ventas por día, por producto o por forma de pago.

Ten presente que los reportes pueden tratar descuentos, propinas, impuestos y comisiones de forma distinta según la métrica seleccionada.

## Pasos

1. Abre **Reportes > Resumen de ventas**.
2. Selecciona el rango de fechas.
3. Elige el tipo de reporte o vista disponible.
4. Revisa métricas como ventas brutas, descuentos, reembolsos, ventas netas, impuestos, propinas y total cobrado.
5. Abre **Reportes > Ventas por producto** para analizar productos vendidos. Para ver sólo unas horas o un turno, sigue «Ver sólo unas horas del día» en la guía **Revisar reportes avanzados**.
6. Exporta o comparte datos solo después de confirmar filtros y sucursal. Al tocar **Exportar**, el archivo trae las fechas y los filtros que ves en la pantalla (puedes cambiarlos ahí mismo). Marca al menos una sección: con un filtro de forma de pago, el desglose por forma de pago y el detalle por tipo de tarjeta no aplican. **Por periodo** trae una fila por periodo del tipo de informe que ves (por día si ves el resumen sin desglose). **Transacciones detalladas** (Premium) trae una fila por cobro o devolución, con la fecha y hora del negocio; los cobros del sistema QR anterior sólo salen en el resumen.

## Problemas frecuentes

Si el reporte no coincide con pagos, revisa filtros, cancelaciones, descuentos y reembolsos. Si ventas por producto no coincide con inventario, valida recetas y movimientos. Si una métrica parece vacía, puede depender de permisos o configuración del local. Para conciliación de depósitos usa también **Saldo disponible**.

Antes de enviar un reporte a dirección o contabilidad, guarda el rango exacto de fechas y filtros usados.

## El renglón «Cargos por servicio» del Resumen de ventas

Son los cargos que tu negocio le sumó a la cuenta: servicio, descorche o, en un pedido de Uber Eats, la bolsa y la entrega que cobras tú. Sale sólo si hubo alguno en el periodo.

- Ya están dentro de **Ventas brutas** y de **Ventas netas**: no los sumes otra vez.
- Si Uber Eats quita un producto o cambia el cargo, cuenta el importe nuevo.
- La comisión que te cobra la app de reparto no va en este renglón.

## El renglón «Cancelaciones» del Resumen de ventas

En **Reportes > Resumen de ventas** aparece un renglón informativo: **Cancelaciones**, que dice, por ejemplo, «2 cuentas canceladas · 3 cuentas con productos cancelados». No suma a ninguna venta ni a ningún total: sólo te dice cuántas cuentas tuvieron una cancelación o un producto cancelado. Su ayuda dice «De las cuentas abiertas en este periodo».

- **El número de cuentas canceladas:** al tocarlo abre **Ventas > Historial de ventas** en la pestaña **Cancelados**, con las mismas fechas del Resumen.
- **El número de cuentas con productos cancelados:** al tocarlo abre **Ventas > Historial de ventas** con el filtro **Con productos cancelados** y las mismas fechas. Dentro de cada cuenta, **Actividad** dice el motivo y quién lo hizo, y el nombre del producto cuando quedó registrado al cancelarlo (algunas cancelaciones antiguas no lo guardaron).
- **Un número en 0 no se puede tocar:** sólo los números mayores que 0 abren **Historial de ventas**.
- Si no hubo ninguna, el renglón dice **Sin cancelaciones en este periodo**.
- El periodo es el de las cuentas **abiertas** en esas fechas: una cuenta que se abrió ayer y se canceló hoy cuenta en ayer.
- Sólo cuenta lo que se registró con **Cancelar producto** (en versiones anteriores de las apps, **Anular producto**). Un producto que se quitó con **Quitar** en la terminal, que quitó la plataforma de reparto o que se quitó desde la pantalla de cocina no cuenta en el número de cuentas con productos cancelados.
- Sólo lo ven las personas que también pueden ver **Historial de ventas**. Si no lo ves y deberías, pídele a quien administra tu cuenta el permiso para ver **Historial de ventas**.
- No aparece cuando el Resumen está filtrado por forma de pago o por cuenta de comercio. Quita ese filtro para verlo.

Los pasos para revisar cada lista están en la guía de **Ver el historial de ventas**.

## «Dentro de paquete» y «Total» en Ventas por producto

Si un extra está ligado a un producto del menú (por ejemplo, las flautas de papa que se eligen dentro de un paquete), esas unidades no cuentan como venta suelta del platillo: salen aparte en la columna **Dentro de paquete**, y **Total** suma las sueltas más las de paquete. Un platillo que sólo se vendió dentro de paquetes también aparece, con 0 sueltas. Las dos columnas salen sólo cuando en el periodo se vendió algún extra ligado, y también van en el CSV.

No suman dinero: el precio va en el producto principal (el paquete). Las unidades sueltas, las ventas y los totales de siempre no cambian. La columna usa la liga actual del extra: si ligas o desligas un extra hoy, también cambian los días pasados.

## «Forma de pago» en Ventas por producto

Para ver qué se vendió con cada forma de pago, abre **Reportes > Ventas por producto**, toca los tres puntos (⋮), elige **Mostrar por > Forma de pago** y toca **Aplicar**. Cada cuenta sale una sola vez: el total es el mismo que con **Ninguno**.

- **Varias formas de pago:** cuentas pagadas con dos o más formas distintas, por ejemplo una parte en efectivo y otra con tarjeta. No se reparten entre los demás renglones. Crédito y débito cuentan como formas distintas.
- **Sin cobrar:** cuentas abiertas que todavía no tienen ningún cobro, o a las que se les devolvió su abono. Si tienen un abono, salen completas en la forma de pago de ese abono.
- Un cobro rechazado o en proceso no cuenta como forma de pago.
- Para saber cuánto dinero entró por cada forma de pago, usa **Reportes > Resumen de ventas**.

## Cómo leer las métricas

No todas las métricas responden la misma pregunta. Ventas brutas ayudan a entender volumen; descuentos y reembolsos explican ajustes; ventas netas se acercan más al resultado comercial; total cobrado ayuda a comparar contra pagos. Para depósitos, usa **Saldo disponible** porque las liquidaciones tienen tiempos y reglas propias.

Cuando compares periodos, usa rangos equivalentes. No compares un día incompleto contra un día cerrado sin anotarlo. Si el local tiene varias sucursales, descarga reportes por sucursal antes de consolidar.

## Cuándo pedir ayuda

Pide soporte si una métrica cambia sin filtros, si un export no coincide con la pantalla o si hay una diferencia que no se explica con cancelaciones, reembolsos o descuentos. Comparte rango, zona horaria, sucursal, filtros y captura de la pantalla.
