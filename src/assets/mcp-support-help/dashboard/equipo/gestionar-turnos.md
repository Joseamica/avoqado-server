---
title: Gestionar los cortes de caja
description: Revisa los cortes de caja en el panel, qué hacer si uno quedó abierto desde ayer y por qué un corte no cuadra.
product: dashboard
category: equipo
featureCode: AVOQADO_SHIFTS
dashboardRoutes:
  - shifts
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-26
sourceRepo: avoqado-web-dashboard
sourceRef: acba073a102fac6893f71090edbc3293f9fa359f
relatedArticles:
  - gestionar-miembros
  - elegir-caja-de-un-aparato
keywords:
  - se quedó abierto un turno desde ayer
  - un turno quedó abierto
  - puedo cerrar la caja desde el panel
  - nadie cerró la caja
  - quién abrió la caja
  - turnos del equipo
  - detalle de un turno
  - no me aparecen los cortes de caja
  - faltan turnos
  - mi corte no cuadra
  - los montos del turno no coinciden
  - turnos de caja
  - cortes de caja
---

## Antes de empezar

**Cortes de caja** sale en **Ventas** si tu negocio usa la caja y tu puesto puede ver cortes de caja. Antes se llamaba **Turnos**.

## Pasos

1. Abre **Ventas > Cortes de caja**. Cada corte dice si está **Abierto** o **Cerrado**, su **Apertura**, su **Cierre** y su **Total**.
2. Toca un corte para ver sus pagos, formas de pago, ventas por empleado y productos.
3. Regresa a la lista y baja a **Caja**. **La caja de ahora** dice quién la abrió, a qué hora, en qué aparato y cuánto efectivo debe haber (**Esperado**).
4. En **Historial de cajas** está cada caja cerrada, con lo **Esperado**, lo **Contado** y su **Resultado**: **Cuadró**, **Faltante**, **Sobrante** o **Sin conteo**.

## Problemas frecuentes

### Se quedó abierta desde ayer

Sí la puedes cerrar tú, si tu puesto puede cerrar la caja (de fábrica pueden cajero, gerente, administrador y dueño). El panel no la cierra: se hace en la tablet, la computadora o la terminal. Primero valida quién lo operó antes de cerrarlo o corregirlo:

1. En **La caja de ahora**, mira **Abierta por** y **Aparato**, y pregúntale a esa persona si sacó o metió efectivo sin anotarlo.
2. Cuenta todo el efectivo del cajón, con el fondo inicial.
3. En la tablet o la computadora, abre **Más > Caja**, toca **Cerrar caja**, escribe lo que contaste en **Conteo real ($)** y toca **Cerrar caja**. En la terminal, abre **Caja** en el inicio, toca **Cerrar caja**, escribe el **Efectivo total contado** y toca **Cerrar y conciliar**.
4. Para empezar el día de hoy, toca **Abrir caja** ahí mismo.

Ese corte lleva las ventas desde que se abrió, así que puede juntar las de ayer y las de hoy.

### Mi corte no cuadra

- Si debajo del corte sale **Llegó después de cerrar**, entró efectivo cobrado sin internet. La línea «Con lo que llegó después» dice cómo quedaría con ese dinero; el resultado firmado no cambia.
- Si se contó mal, abre el corte y toca **Corregir conteo**. Pide permiso para editar cortes de caja.
- Si falta un cobro en efectivo, búscalo por día en **Efectivo sin corte**, al final de la página: ahí está lo que no entró a ninguna caja.

### No veo la sección o sale «Acceso denegado»

Tu puesto no puede ver cortes de caja. Pídele el permiso al dueño o a un administrador, en **Configuración > Roles y permisos**.
