---
title: Ver cuánto vendió cada vendedor, mesero o empleado en el panel
description: Filtra Transacciones por persona y por fechas para ver cuánto cobró cada quien, sin abrir corte por corte.
product: dashboard
category: reportes
task: ventas-por-vendedor
requiredPermissions:
  - payments:read
sourceRepo: avoqado-web-dashboard
sourceRef: 23e5ef1a4e57a3d4e43fc6f71a6e364c391fa11d
keywords:
  - donde veo las ventas por cada vendedor
  - ventas por mesero
  - cuánto vendió cada empleado
  - ventas por persona
  - ventas por vendedor
  - cuanto vendio cada quien
  - reporte por mesero
  - ventas de una cajera
  - quién vende más
  - ver ventas de un empleado
  - ventas por especialista
  - corte por vendedor
  - total por mesera
---

## Antes de empezar

En *Ventas* › *Transacciones* filtras por persona y por fechas, y arriba sale cuánto cobró, sin abrir corte por corte. Es una persona a la vez: no hay un reporte con fechas que ponga a todas juntas. Necesitas permiso para ver los pagos.

El filtro se llama como tu giro le dice a su gente: *Mesero* en un restaurante, *Vendedor* en una tienda, *Especialista* en un salón.

## Pasos

1. En la barra lateral, abre *Ventas* › *Transacciones*.
2. Toca las fechas y elige el periodo, por ejemplo *Hoy*, *Esta semana* o *Mes pasado*. Si no eliges, salen los últimos 365 días.
3. Toca el filtro *Mesero*, *Vendedor* o como se llame en tu giro, marca a la persona y toca *Aplicar*.
4. Toca la pestaña *Completadas* y lee las tarjetas de arriba: *Transacciones* es cuántos cobros hizo, *Ventas Netas* es lo cobrado sin propina y *Total Cobrado* es con propina.
5. Para ver a otra persona, abre el mismo filtro, desmarca a la primera, marca a la siguiente y toca *Aplicar*.

## Qué cuenta ese número

- Cuenta los cobros que registró esa persona. Si una cajera cobra las cuentas de todos, las ventas salen a nombre de la cajera.
- Para ver las cuentas que atendió, usa el mismo filtro en *Ventas* › *Historial de ventas* y lee *Total*.
- Un cobro no siempre es una venta completa: una cuenta pagada en tres partes son tres cobros.
- En *Completadas* no se restan los reembolsos. Los que registró esa persona están en la pestaña *Reembolsadas*, con el importe en negativo.
- En *Todas* se juntan cobros, pendientes y reembolsos: no la uses para contar cobros.
- Si marcas a dos personas, sale la suma de las dos.

## Problemas frecuentes

- ¿Quieres comparar a todos de un vistazo? En *RH* › *Personas* está la columna *Ventas Totales*, pero suma todo desde que entraron, sin fechas, y a nombre de quien capturó la venta, que puede no ser quien la cobró.
- ¿Alguien no sale en el filtro? No tiene cobros a su nombre.
- «No pudimos cargar los totales. La tabla sigue disponible, pero no mostraremos ceros que puedan ser incorrectos.»: espera un momento y vuelve a abrir la pantalla.
