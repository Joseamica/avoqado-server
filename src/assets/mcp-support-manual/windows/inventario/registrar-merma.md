---
title: Registrar una merma en el POS Windows
description: Registra en el POS Windows un producto o insumo que se echó a perder, se cayó o caducó, con su motivo; también sin internet.
product: windows
category: inventario
task: registrar-merma
requiredPermissions:
  - inventory:log-waste
sourceRepo: avoqado-android
sourceRef: 217e15168f44865ee10b37b68ef282215d5f859d
deviceTested: 2026-12-22
keywords:
  - merma
  - registrar merma
  - se echó a perder
  - caducó
  - se cayó
  - desperdicio
  - producto dañado
  - pide código de gerente para registrar merma
  - se necesita autorización merma
  - la autorización del gerente ya no sirve merma
---

## Antes de empezar

Hace falta el permiso de registrar merma. Si el negocio tiene prendido el PIN de gerente, quien no lo tiene también puede: al tocar *Registrar merma* sale «Se necesita autorización · Registrar una merma» y un gerente pone su PIN. Sirve para una sola merma: al tocar *Confirmar* en la siguiente, el POS lo pide otra vez. Con el PIN de gerente apagado y sin el permiso, *Registrar merma* sale apagada con «Pídele acceso a tu gerente»; en una versión del POS que todavía no pide el PIN, también.

## Pasos

1. En *Más*, toca *Registrar merma* (si tu puesto tiene «Inventario», también está en *Inventario*).
2. Busca el producto o insumo en «Busca por nombre o SKU» y tócalo.
3. Escribe la *Cantidad*.
4. Elige el *Motivo*; con *Otro* hay que escribir qué pasó en la nota.
5. Toca *Registrar* y luego *Confirmar*.
6. Si sale «¡Merma registrada!», ya quedó; para el papel, toca *Imprimir comprobante*.

## Problemas frecuentes

- Si aparece «Merma guardada» con «Se está subiendo.», todavía no la confirma el servidor: no la vuelvas a capturar.
- Si aparece «No se pudo registrar…», revísala en *Más* › *Mermas por subir*; la que no sirva, quítala con *Descartar*.
- Lo guardado sube con la sesión de quien lo capturó: si alguien más entra en esta computadora antes, se queda en *Mermas por subir* y sólo puede subir cuando esa persona vuelva a entrar.
- Si aparece «Estos productos no aparecen en la lista de merma:», debajo dice qué hacer con ese producto.
- Si aparece «Incluido en el Plan Premium», lo que registres se guarda en la computadora; no sube mientras el negocio no tenga el plan.
- Si en *Mermas por subir* sale «La autorización del gerente ya no sirve. Descártala y regístrala de nuevo con su PIN.», la merma tardó más de 7 días en subir (por ejemplo, quien la registró no volvió a entrar en ese aparato, o el plan estaba vencido) o ese gerente ya no puede autorizar. Quítala con *Descartar* y regístrala otra vez con el PIN de un gerente.
- Si el teclado dice «Ese PIN no autoriza «registrar merma»» (en versiones anteriores, «Ese código no autoriza…»), el PIN no es de alguien que pueda registrarla: que lo ponga otro gerente o el dueño.

## Sin internet

- Si aparece «Sin conexión: la merma se guarda en este aparato y se sube sola.», regístrala igual: queda guardada en la computadora.
- Si aparece «Sin catálogo guardado. Conéctate a internet para descargarlo.», no hay productos para buscar hasta que vuelva la conexión.
- Si al pedir el PIN sale «Necesitas conexión para pedir autorización», espera a que vuelva la conexión. Si el gerente ya lo puso y después se va el internet, regístrala igual: se guarda en la computadora y sube sola.
