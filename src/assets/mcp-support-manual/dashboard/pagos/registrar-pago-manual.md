---
title: Registrar un pago manual en el panel
description: Anota en el panel un pago que se cobró fuera de Avoqado, como en otra terminal, por transferencia o en efectivo.
product: dashboard
category: pagos
task: registrar-pago-manual
requiredPermissions:
  - payment:create-manual
money: true
sourceRepo: avoqado-web-dashboard
sourceRef: eb3c24f29ea59a273359441e2c2800f0654c2204
browserTested: 2026-11-12
keywords:
  - pago manual
  - registrar pago
  - nuevo pago manual
  - pago de otra terminal
  - anotar un cobro
---

## Antes de empezar

*Nuevo pago manual* sale en *Ventas* › *Transacciones* si tienes permiso para registrar pagos manuales. El pago manual sólo queda anotado: no le cobra nada al cliente.

## Pasos

1. En *Ventas* › *Transacciones*, toca *Nuevo pago manual*.
2. Escribe el *Monto*. Si aplica, llena *Propina (opcional)*, *IVA (opcional)* y *Descuento (opcional)*.
3. Elige el *Método* (viene en *Efectivo*) y el *Origen*. Con *Otro (proveedor externo)*, que viene elegido, toca *Proveedor externo*, escribe quién cobró y toca *Agregar "…"*, o elige uno de *Ya usados en esta sucursal*.
4. Si quieres, elige quién atendió en *Mesero (opcional)* (según tu giro dice, por ejemplo, *Especialista (opcional)* o *Vendedor (opcional)*) y escribe la *Razón (opcional)*.
5. Toca *Registrar pago*. Si sale «Pago registrado», ya quedó.

## Problemas frecuentes

- Si debajo de un campo sale un aviso en rojo, corrígelo antes de guardar; por ejemplo, «El monto debe ser un número mayor a 0» o *El proveedor externo es requerido cuando el origen es «Otro (proveedor externo)»*.
- Si sale «Pago sin confirmar», no se sabe si quedó. Toca *Registrar pago* otra vez **en esa misma ventana**: no se duplica. Si ya la cerraste, revisa *Transacciones* antes de registrar otro.
- Si sale «Ya se había registrado un pago», el primero sí entró. Revisa *Transacciones*; si necesitas otro, cierra la ventana y vuelve a abrirla.
- Si sale «Error», debajo dice por qué: corrige eso y vuelve a tocar *Registrar pago*.
