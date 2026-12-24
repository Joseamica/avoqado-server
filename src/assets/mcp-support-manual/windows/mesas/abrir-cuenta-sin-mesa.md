---
title: Abrir una cuenta sin mesa (barra) en el POS Windows
description: Abre una cuenta a nombre de una persona, sin mesa del plano, desde Mesas en el POS Windows; sirve para la gente parada en la barra.
product: windows
category: mesas
task: abrir-cuenta-sin-mesa
requiredPermissions:
  - tables:read
  - tables:update
featureCode: TABLE_SERVICE
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 62fa489e14ede6bbaf8f8be2de3533dd87c7df83
deviceTested: 2026-12-23
keywords:
  - gente parada
  - cuenta aparte
  - sin mesa
  - a nombre de
  - no está en el mapa
  - cuenta de la barra
  - abrir cuenta con nombre
  - me pide código para abrir cuenta
  - se necesita autorización abrir la cuenta
  - el mesero no puede abrir cuentas
---

## Antes de empezar

*Mesas* sale cuando esta computadora está en el modo *Mesas*; si el plan no incluye el servicio de mesas, al entrar dice «Esta función es parte del plan …». Abrir una cuenta pide el permiso de editar mesas. Si el negocio tiene prendido el PIN de gerente, quien no lo tiene también puede: al tocar *Abrir* sale «Se necesita autorización · Abrir la cuenta «Juan»» y un gerente pone su PIN. Ese PIN sirve para esa cuenta; la siguiente pide otro. Con el PIN de gerente apagado, o en una versión anterior del POS, a quien no tiene el permiso no le sale *+ Abrir cuenta*. No hay que dibujar nada en el plano: la cuenta vive en un lugar de barra («Barra 1», «Barra 2»…) que no se ve en el mapa de mesas.

## Pasos

1. En *Mesas*, toca *+ Abrir cuenta* (en la columna *Sin mesa* con plano, o en la pestaña *Sin mesa* si la ventana está angosta o no hay plano).
2. Escribe el *Nombre* (hasta 30 letras, por ejemplo «Juan») y ajusta los *Comensales* con − y +.
3. Toca *Abrir* (o Enter). Se abre la cuenta y entras a tomar la orden; luego aparece en *Sin mesa* con el nombre grande y «Barra N» chico.
4. Agrega los productos y toca *Enviar* para mandar la ronda a cocina; la comanda y la pantalla de cocina dicen el nombre («Juan»).
5. Para cobrar, toca su tarjeta y *Pagar*. Al cobrarla, el lugar de barra queda libre otra vez.

Cada tarjeta es una cuenta aparte: dividir, cancelar, dar cortesía o cobrar sólo afecta a la de esa persona. Para pasarla a una mesa del plano usa *Mover*; para juntarla con otra cuenta usa *Unir*. No se puede mover una cuenta a otro lugar de barra.

## Problemas frecuentes

- Una cuenta «no está en el mapa» de mesas: es normal, las cuentas sin mesa sólo salen en la columna o pestaña *Sin mesa*.
- Dos personas con el mismo nombre: ábrelas las dos; cada una tiene su propia tarjeta.
- Si dos cajas abren cuenta al mismo tiempo, cada una queda con su propia tarjeta; no se mezclan.
- Los lugares de barra libres no se ven; el sistema crea más solo cuando se acaban (con internet).
- Si cierras el teclado del PIN, la cuenta no se abre y lo que escribiste se queda: toca *Abrir* otra vez.

## Sin internet

- La primera cuenta sin mesa de un negocio necesita internet, porque el sistema tiene que crear los lugares de barra.
- Después, sin internet la cuenta se abre igual y queda guardada en esta computadora; los demás aparatos la ven al volver la red. No la abras dos veces.
- Si dice «No hay lugares de barra libres sin internet: usa una mesa o espera la conexión», ya se usaron todos los lugares de barra: abre una mesa del plano o espera a que vuelva la red.
- Si al tocar *Abrir* sale «Necesitas conexión para pedir autorización», el PIN del gerente necesita internet. Si el gerente ya lo puso y después se va el internet, sigue vendiendo: la cuenta, las rondas y el cobro en efectivo se guardan en la computadora y suben solos.
