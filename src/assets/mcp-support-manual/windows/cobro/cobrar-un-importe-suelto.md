---
title: Cobrar algo que no está dado de alta en el POS Windows
description: Cobra un importe escrito a mano, sin tener el producto en el catálogo, desde Cobrar o en la cuenta de una mesa, en el POS Windows.
product: windows
category: cobro
task: cobrar-un-importe-suelto
requiredPermissions:
  - payments:create
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: 03ba45a3463274a471a2ac0b4e0110635053d3d9
keywords:
  - cobrar algo que no esta dado de alta
  - producto que no esta en el sistema
  - cobrar un importe suelto
  - cobrar solo el monto
  - no tengo el producto dado de alta
  - cobrar sin producto
  - teclear el precio
  - monto libre
  - precio a mano
  - venta sin catalogo
  - cobrar un extra que no existe
  - otro importe
  - cobro rapido
  - me cobra centavos al teclear
---

## Antes de empezar

Sí, escribes el importe y lo cobras: el producto no tiene que existir. Los dos últimos números que tecleas son los centavos: para cobrar $85.00 toca 8, 5, 0, 0.

## Pasos

1. En *Cobrar*, abre la pestaña *Teclado*.
2. Toca en la pantalla los números del importe, con centavos, y revisa arriba cuánto dice: el teclado de la computadora no escribe aquí. Los botones de $50, $100, $200 y $500 ponen esa cantidad completa; *C* borra todo.
3. Si quieres que diga qué fue, toca *+ Nota* antes de agregarlo, escríbelo y toca *Guardar*. Sin nota sale como «Otro importe».
4. Toca la tecla *+*. El importe pasa a la venta; si no la tocas, no se cobra.
5. Repite para otro importe o agrega productos del catálogo a la misma venta.
6. Toca *Cobrar* con el total; en el teléfono, primero *Ver carrito*. Cobra como siempre.

## En la cuenta de una mesa

Con la mesa abierta, toca *Acciones* › *Importe personalizado*. Escribe *Concepto (opcional)* y *Monto (pesos)*, toca *Agregar* y luego *Enviar*. Aquí sí son pesos: 85 es $85.00.

## Problemas frecuentes

- Salió $0.85 en vez de $85: faltaron los centavos. Toca *C* y teclea 8500.
- El total sigue en cero: no tocaste *+*.
- Lo agregaste mal: quítalo de la venta antes de cobrar y vuelve a teclearlo.
- No descuenta existencias ni sale con el nombre de un producto en los reportes. Si lo vendes seguido, dalo de alta en el catálogo.
