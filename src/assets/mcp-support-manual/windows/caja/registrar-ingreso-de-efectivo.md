---
title: Registrar una entrada de efectivo en el POS Windows
description: Registra en la caja del POS Windows el efectivo que entra al cajón sin ser una venta.
product: windows
category: caja
task: registrar-ingreso-de-efectivo
requiredPermissions:
  - payments:create
  - cash-drawer:pos-section
  - payments:read
money: true
sourceRepo: avoqado-android
sourceRef: 7fd2597f4b6eaaa178d2e5c1d3c4fad5d8bd41b8
deviceTested: 2026-11-18
keywords:
  - ingreso de efectivo
  - meter dinero a la caja
  - pay in
  - fondo
  - entrada de efectivo
  - ingreso
  - registrar ingreso
  - la entrada de efectivo no aparece
  - registré la entrada y no sale en la caja
  - la entrada salió dos veces
  - no se pudo guardar la entrada
---

## Antes de empezar

Hace falta la caja abierta. *Caja* en *Más* sale a quien su puesto le da «Usar «Caja» y «Cierre del día» en el punto de venta» (de fábrica: cajero, gerente, administrador y dueño).

## Pasos

1. En *Más*, toca *Caja*. Si la ventana está angosta, toca luego *Caja actual*.
2. Toca *Entrada* (en versiones anteriores, *Ingreso*).
3. En *Registrar entrada de efectivo*, escribe el *Monto ($)*, una *Nota (opcional)* si quieres, y toca *Confirmar*.

## Sin internet

Sin conexión, la entrada queda guardada en la computadora y se envía sola cuando vuelve la conexión.

## Si la entrada no aparece

- **Internet lento:** la entrada sale en *Movimientos* en cuanto tocas *Confirmar*, con o sin internet. En una versión anterior a la 2.25.81 podía tardar más de medio minuto en salir con internet lento. No la registres otra vez: espera un minuto, vuelve a entrar a *Caja* y revisa *Movimientos*. Si la registras de nuevo, quedan dos.
- **«No se pudo guardar la entrada en el aparato. Intenta de nuevo.»:** no quedó registrada. Regístrala otra vez. Si el aviso se repite, la computadora no está guardando: avisa a soporte.
- **«La entrada quedó guardada para subir, pero todavía no se puede mostrar. No la registres otra vez.»:** sí quedó. Aparece sola al volver a entrar a *Caja*.
- **«No se registró la entrada: no hay una caja abierta.»:** abre la caja y regístrala otra vez.
