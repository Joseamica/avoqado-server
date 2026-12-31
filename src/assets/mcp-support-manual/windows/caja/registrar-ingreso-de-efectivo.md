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
sourceRef: 1a387141c74d7460ff32c7d9d376864be8260ace
deviceTested: 2026-12-17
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
  - entrada no registrada
  - un movimiento no se registró
  - la entrada sale tachada en gris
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
- **«Un movimiento no se registró», o la entrada sale en gris y tachada como *Entrada no registrada*:** se registró sin internet y, al volver, el sistema no la aceptó; la tarjeta dice el motivo, casi siempre un permiso que le falta a quien la registró. No cuenta en *Entradas*, en el *Efectivo esperado* ni en el corte. Si ese dinero sí está en el cajón, al cerrar va a salir como *Sobrante*: anótalo. Toca *Ya lo vi* para quitar el aviso. Hasta la versión 2.25.87, mientras siga ahí el cierre no se envía. Para que cuente, alguien con permiso la registra otra vez. Antes de la versión 2.25.81 seguía sumando en la caja aunque no se hubiera registrado.
