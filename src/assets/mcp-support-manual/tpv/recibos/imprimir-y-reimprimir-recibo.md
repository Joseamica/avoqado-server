---
title: Imprimir y reimprimir el recibo en la terminal
description: Imprime el recibo al terminar un cobro y reimprime después uno o varios pagos desde el historial de pagos de la terminal.
product: tpv
category: recibos
task: imprimir-recibo
requiredPermissions:
  - payments:read
versionMin: 2.12.2
sourceRepo: avoqado-tpv
sourceRef: bf13c6afb9818f43dbec9440606a122ff5dcf2de
keywords:
  - imprimir ticket
  - reimprimir ticket
  - imprimir recibo
  - copia del ticket
  - ticket de venta
  - el ticket sólo dice descuento
  - nombre del descuento en el ticket
---

## Antes de empezar

En la Nexgo sólo imprime el modelo N86. En la PAX, *Imprimir* sale en el recibo si la terminal tiene impresora y encendida *Opciones de ticket* (en versiones anteriores, *Opciones de Recibo*) en *Configuración de Pago*.

## Pasos

1. Al terminar un cobro, en la pantalla del recibo toca *Imprimir*.
2. Para reimprimir después, en el inicio toca *Pagos*.
3. En *Historial de Pagos*, toca el ícono de la impresora de arriba y luego los pagos que quieres (máximo 20).
4. Toca el botón de la impresora de abajo, que muestra cuántos pagos elegiste.
5. En *Imprimir pagos*, elige *Individual* (un recibo por pago) o *Resumen* (todos en un recibo) y toca *Imprimir*.

## Problemas frecuentes

- En la PAX, si al terminar un cobro sale *No se pudo imprimir*, el cobro sí quedó aprobado: toca *Volver al ticket* (en versiones anteriores, *Volver al recibo*) e imprime otra vez.
- En la Nexgo, «Esta terminal no tiene impresora»: ese modelo no imprime.
- Desde la versión siguiente a la 2.24.1, el recibo del cobro dice el nombre de cada descuento («Martes 2x1»), del premio o «Cortesía», uno por renglón. El motivo que escribe el personal no sale. Si dice sólo «Descuento», ese descuento no tenía un nombre para el cliente, se cobró una parte de la cuenta o no había internet: el total cobrado es el correcto.
