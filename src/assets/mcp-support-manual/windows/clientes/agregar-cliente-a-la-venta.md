---
title: Agregar un cliente a la venta en el POS Windows
description: Liga un cliente a la venta del carrito antes de cobrar, o cámbialo o quítalo, en el POS Windows.
product: windows
category: clientes
task: agregar-cliente-a-la-venta
requiredPermissions:
  - customers:read
versionMin: 2.25.32
sourceRepo: avoqado-android
sourceRef: 939deafcda200f5acbd715cd12acbba1b8249cf3
keywords:
  - agregar cliente a la venta
  - asignar cliente
  - ligar cliente
  - quitar cliente de la venta
  - cambiar cliente
  - trae anticipo de su cita
  - trae anticipo de su reserva
  - la cuenta de la cita ya está abierta
  - la cita ya se cobró
  - le cobré completo y ya había dado anticipo
---

## Antes de empezar

En *Cobrar*, con la venta en el carrito. Si la ventana está angosta, toca antes *Ver carrito*.

## Pasos

1. Arriba del carrito, toca *Agregar cliente*.
2. En *Buscar cliente*, escribe su nombre, teléfono o correo.
3. Toca al cliente: su nombre queda arriba del carrito.
4. Si no existe, toca *Crear* (necesitas el permiso de crear clientes), llena sus datos y toca *Guardar*: queda ligado a la venta.
5. Para cambiarlo o quitarlo, toca su nombre y elige *Cambiar cliente* o *Quitar cliente*.

## Problemas frecuentes

- *Crear* aparece a quien su puesto le da el permiso de crear clientes; de fábrica lo traen todos menos cocina y sólo lectura (antes de la 2.25.81, sólo gerente, administrador y dueño). Al crearlo, escribe su teléfono o su correo: sin uno de los dos no se crea.
- Si *Quitar cliente* dice «La venta ya se está cobrando con este cliente», ya no se puede quitar.
- Desde la versión 2.25.88, si el cliente tiene cita hoy y ya pagó una parte en línea, puede salir un aviso arriba de *Cobrar*. No frena la venta: si sólo compra otra cosa, cóbrasela completa. En negocios de comida y bebida dice «reserva» en vez de «cita» (*Abrir su reserva*).
  - «… trae $… de anticipo de su cita de hoy…»: aquí no se le descuenta. Quita de la venta el servicio de su cita y toca *Abrir su cita* para cobrarle desde ahí. Si no te sale ese botón, pide que marquen su llegada y cóbrale donde dice el aviso: en *Más*, *Cuentas*, o en *Mesas*.
  - «La cuenta de la cita de … ya está abierta, con su anticipo descontado: faltan $…»: cóbrala donde dice el aviso (en *Cuentas*, búscala por su folio RES-…) y quita de la venta el servicio de su cita.
  - «La cita de … ya se cobró. Si es la que estás cobrando, quítala de esta venta…»: sale si la venta trae un servicio de esa cita o un importe tecleado. Si es de otra cita o de otra persona, cóbralo. Si se la reembolsaron, cobra sólo lo que le devolvieron.
  - Si el aviso dice «en Mesas, en un aparato que esté en ese modo», esta computadora no tiene *Mesas*: cobra esa cuenta en uno que sí.
- El aviso también sale por el depósito que el cliente pagó al reservar en línea: ahí dice «depósito» en lugar de «anticipo». Si pagó todo al reservar, no sale: marca su llegada y no le cobres aquí ese servicio.
- Si marcaron su llegada después de que lo elegiste, toca *Cambiar cliente* y elígelo otra vez: el aviso se pone al día.
- Si ya le cobraste completo el servicio y su anticipo sigue sin usar, abre su cita en *Calendario* y contesta *Le cobramos todo*: se le regresa a su tarjeta. Necesitas el permiso de cancelar reservaciones.

## Sin internet

- Si aparece «Sin conexión: buscando sólo entre los clientes guardados en la tablet» (en las versiones nuevas dice «…guardados en este aparato»), la lista sólo trae los clientes que esta computadora ya tenía.
- El aviso del anticipo no sale sin internet. Al volver, sale solo si el cliente sigue elegido.
