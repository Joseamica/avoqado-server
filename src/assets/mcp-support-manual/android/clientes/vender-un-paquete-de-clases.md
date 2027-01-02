---
title: Vender un paquete de clases a un cliente en el POS Android
description: Vende un paquete o membresía ya creado y cóbralo en la caja para que las clases queden en la cuenta del cliente, en el POS Android.
product: android
category: clientes
task: vender-un-paquete-de-clases
requiredPermissions:
  - creditPacks:read
  - creditPacks:sell
  - customers:read
  - payments:create
money: true
deviceTested: 2026-12-30
sourceRepo: avoqado-android
sourceRef: 8c0e4c433c5a36804f44ee8ff1d0496e129a0d4a
keywords:
  - vender un paquete de clases
  - venderle un paquete a una alumna
  - cobrar un paquete de clases
  - vender membresia
  - vender una mensualidad
  - paquete de sesiones
  - le vendi un paquete y no le aparecen las clases
  - renovar el paquete de una alumna
  - cobrar la mensualidad de una alumna
  - no me salen los paquetes en la caja
  - vender creditos
  - bono de clases
  - no me deja vender el paquete
  - asigna un cliente
---

## Antes de empezar

Sí, se vende desde *Cobrar*, como un producto más, y las clases se agregan solas al cobrar. El paquete ya tiene que existir: el dueño lo crea en el panel web, y el cliente tiene que estar dado de alta.

## Pasos

1. En *Cobrar*, abre *Todos los productos* y baja hasta los paquetes: dicen cuántos créditos traen y su precio.
2. Toca el paquete para agregarlo a la venta.
3. Toca *Agregar cliente* y elige a la persona que va a usar las clases.
4. Toca *Cobrar* con el total y cobra en un solo pago: efectivo, terminal u otra forma.
5. Para comprobarlo, entra a *Más* › *Clientes*, abre a esa persona y mira *Paquetes* (antes *Membresías*).

## Si usas «Vender paquete» en la ficha del cliente

Ese botón no cobra: sólo entrega las clases. Dice «Este botón no cobra: cobra primero los $…». Si ya vendiste el paquete desde *Cobrar*, no lo uses: le quedarían dos paquetes.

## Problemas frecuentes

- «Asigna un cliente»: falta elegir a quién se le entrega. Toca *Entendido* y agrega al cliente.
- «Paquete en el carrito» (antes, «Membresía en el carrito»): no se puede dividir el pago. Cobra el paquete por separado.
- No ves los paquetes, o sale «Sin permiso para vender paquetes» (antes, «membresías»): tu puesto necesita ver y vender paquetes, ver clientes y cobrar. Pídeselo a un gerente, y que revise que el paquete esté activo.
- Sale «No hay productos» aunque el paquete ya existe y tienes permiso: pasaba antes de la versión 2.25.88 si ese aparato no muestra ningún otro producto. Actualiza la app. No entregues las clases con *Vender paquete* en lugar de cobrar.
- «Ya compró el máximo»: el dueño puso un límite de compras por cliente.
- «El cobro sí se hizo, pero el servidor no aceptó entregar el paquete. …»: no lo cobres otra vez. Queda en *Operaciones por revisar*; avísale a un encargado.

## Sin internet

Si abres la app sin internet y tu negocio sólo vende paquetes, *Todos los productos* dice «No se pudieron cargar los productos. Toca «Reintentar» cuando vuelva la conexión.» No se borró nada: al volver el internet los paquetes salen solos.

Si se va mientras cobras: «Sin conexión con Avoqado: el cobro ya quedó y el paquete se entrega solo al volver.» No lo cobres ni lo vendas otra vez: espera a que regrese la red y revisa *Paquetes*.
