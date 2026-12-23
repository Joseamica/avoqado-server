---
title: Agregar el cliente a una venta ya cobrada en el POS Windows
description: Desde Ventas, liga a una venta ya cobrada el cliente que faltó, buscándolo o creándolo, para que quede en su historial.
product: windows
category: clientes
task: agregar-cliente-a-una-venta-cobrada
requiredPermissions:
  - payments:pos-section
  - customers:read
  - orders:attach-customer
versionMin: 2.25.15
sourceRepo: avoqado-android
sourceRef: 1a36b66083d7d69e2942bf0cb1d0202f13253f9e
keywords:
  - agregar cliente a una venta cobrada
  - se me olvidó poner el cliente
  - asignar cliente después de cobrar
  - venta sin cliente
  - ligar cliente a la venta
  - candado en crear cliente
  - pide código para crear cliente
---

## Antes de empezar

Es para una venta que ya se cobró sin cliente. *Agregar cliente* sólo sale a gerente, administrador o dueño con el permiso de ligar clientes a ventas, y sólo si la venta todavía no tiene cliente. Crear un cliente nuevo ahí mismo pide además el permiso de crear clientes: si no lo tienes y el negocio tiene prendido el *PIN de gerente*, *Crear* sale con un candado y, al tocarlo, pide el código de un encargado que sí lo tenga (en versiones anteriores, sin el permiso *Crear* no aparecía).

## Pasos

1. En *Ventas*, toca la venta.
2. En la sección *Cliente*, toca *Agregar cliente*.
3. Busca al cliente por su nombre, teléfono o correo y tócalo. Si no existe, toca *Crear* para darlo de alta (sin el permiso, pide el código de un encargado).
4. En «Confirmar cliente», revisa «Agregar a …» y toca *Agregar cliente*.
5. Sale «Cliente asignado» y la venta ya muestra a su cliente.

## Problemas frecuentes

- Si la venta ya tiene cliente, la sección *Cliente* sólo lo muestra: desde aquí no se cambia.
- Si sale un aviso al confirmar, toca *Reintentar*.
- Si sale «Ese código no autoriza «dar de alta un cliente»», el código es de alguien que tampoco tiene ese permiso: pide el de otro encargado.
- Si al tocar *Guardar* en el cliente nuevo vuelve a pedir el código, pasaron más de 45 segundos desde que se autorizó: que el encargado lo teclee otra vez; lo que escribiste no se pierde. Si cancelan el teclado, queda en gris «Se necesita autorización» y *Guardar* lo vuelve a pedir.

## Sin internet

- Si dice «Necesitas conexión para asignar un cliente a esta venta», espera a que vuelva la conexión.
- Si en el teclado del código sale «Necesitas conexión para pedir autorización», no hay red: la autorización necesita internet.
