---
title: Crear un cliente en el POS Windows
description: Da de alta un cliente nuevo con su nombre y su teléfono o correo desde Clientes en el POS Windows.
product: windows
category: clientes
task: crear-cliente
requiredPermissions:
  - customers:create
sourceRepo: avoqado-android
sourceRef: b451f93b277ca2080f1f9d4a706311782851974b
keywords:
  - dar de alta un cliente
  - nuevo cliente
  - registrar cliente
  - agregar cliente
  - crear cliente
  - no se pudo confirmar si el cliente se guardó
---

## Antes de empezar

*Crear cliente* sólo aparece para gerente, administrador o dueño. Si *Clientes* no sale en *Más*, lo escondieron en *Personalizar menú* de esta computadora.

## Pasos

1. En *Más*, toca *Clientes*.
2. Toca el botón de tres puntos (*Opciones*) y luego *Crear cliente*.
3. Escribe su *Nombre* y *Apellido*, y su *Teléfono* o su *Correo electrónico*.
4. Toca *Guardar*.

## Problemas frecuentes

- Si *Guardar* está apagado, falta el *Teléfono* o el *Correo electrónico*: escribe al menos uno de los dos (en versiones anteriores dejaba tocarlo y salía «No se pudo crear el cliente»).
- Si sale «Ya existe un cliente con el teléfono…», ese cliente ya está dado de alta: búscalo en la lista.
- *Importar desde Contactos* no funciona en Windows: sale «No disponible en Windows todavía…»; escribe los datos a mano.
- Desde una venta ya cobrada, una devolución a saldo a favor o un cambio, *Crear* puede salir con un candado: pide el código de un encargado que pueda dar de alta clientes.

## Sin internet

- Crear un cliente necesita conexión: sin red sale «Sin conexión: para crear al cliente necesitas internet.» y el alta no queda guardada para después. Lo que escribiste sigue ahí: toca *Guardar* cuando regrese la red.
- Si sale «No se pudo confirmar», el internet falló justo al guardar y no se sabe si el cliente quedó. Toca *Guardar* otra vez sin cambiar los datos: no se va a duplicar. Si ya cerraste el formulario, búscalo antes de volver a crearlo. En versiones anteriores salía «No se pudo crear el cliente» aunque sí se hubiera guardado: ahí también búscalo antes.
