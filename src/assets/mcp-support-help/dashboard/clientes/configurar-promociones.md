---
title: Configurar promociones
description: Crea y revisa descuentos y cupones, y elige dónde se pone solo un descuento.
product: dashboard
category: clientes
featureCode: AVOQADO_PROMOTIONS
dashboardRoutes:
  - promotions/discounts
  - promotions/coupons
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-30
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-clientes
  - editar-clonar-o-eliminar-descuento
keywords:
  - descuentos
  - cupones
  - crear una promoción
  - la promoción no aplica
  - descuento automático
  - el descuento automático no se aplica solo
  - el descuento no se pone solo
  - hora feliz
  - se quitó el descuento
  - cobró sin descuento
  - falta actualizar
  - no me deja prender Caja
  - descuento automático sin comprobar
  - el cupón no funciona
  - el equipo no ve la promoción
  - happy hour
  - descuento por día
---

## Antes de empezar

Un **descuento** es la regla: cuánto, a qué productos y cuándo. Un **cupón** es un código ligado a un descuento.

Un descuento se pone solo únicamente donde lo marques: en la **Caja** (la tableta, la computadora y, desde su versión 2.25.4, la terminal de cobro; con y sin internet) o en la **Tienda en línea** (a quien entra con su cuenta). Donde no, lo escoge tu equipo. En el iPad todavía no se pone solo.

## Pasos

1. Abre **Clientes > Promociones > Descuentos** y toca **Crear Descuento**. Los códigos están en **Códigos de Cupón**.
2. En **Información Básica** escribe el nombre, el tipo y el valor; en **Alcance y Objetivos**, a qué aplica.
3. En **Reglas y Tiempo** elige días (por ejemplo, sólo los martes), horas y fechas. Una hora feliz (happy hour) lleva **Hora de Inicio** y **Hora de Fin**.
4. En **Opciones Avanzadas**, en **¿Dónde se pone solo?**, prende **Caja**, **Tienda en línea** o las dos.
5. Con **Activo** prendido, toca **Crear Descuento**.
6. Antes de anunciarlo, prueba un producto que debe llevarlo y otro que no.

## Problemas frecuentes

- **No me deja prender Caja:** la razón sale ahí mismo. Por ahora sólo se puede con un porcentaje mayor que 0 y menor que 100, de productos o de categorías, sin compra mínima, máximo en pesos, tope de usos, cantidad mínima, grupo de clientes, aprobación, cupón, clientes asignados ni premio de referidos. Los demás los escoge tu equipo. Si al editar **Caja** se apagó sola, corrige lo que dice y vuelve a prenderla.
- **No se pone solo en una caja:** mira debajo de **Caja**. «Listo en …» son las que ya lo hacen; «Falta actualizar: …», las que tienen una versión anterior: ahí actualiza la app en **Más > Ajustes > Actualizar la app** (en la terminal PAX, con el engrane del inicio, en **Buscar Actualizaciones**). Mientras, lo escoge tu equipo.
- **Lo acabo de cambiar y la caja sigue igual:** con internet, la tableta y la computadora lo toman solas en unos 5 minutos, o al momento con ⟳ en **Cobrar**; la terminal, con ⟳ o al volver a entrar a **Cobrar**. Sin internet usa lo último que bajó.
- **Se cobró sin descuento, o con él ya pasada la hora:** cuenta la hora en que se agregó el producto, no la del cobro. Lo agregado en la hora feliz conserva su descuento, también las piezas que se sumen con + a ese renglón; lo que se agregue antes o después tocando el producto va a precio completo. No entra en combos ni en los servicios con los que se abre la cuenta de una cita, y tu equipo lo puede quitar.
- **Dos descuentos en un producto:** en la caja entra uno solo, el de mayor **Prioridad**; si empatan, el de mayor porcentaje.
- **«Descuento automático sin comprobar» en Configuración > Bitácora:** al guardar la venta, el descuento ya no coincidía con el panel, casi siempre porque se cambió o se borró mientras la caja vendía. Se cobró lo que vio el cliente.
- **El equipo no la ve o le sale en gris:** fuera de sus días u horas sale en gris, al final de la lista. Si tiene cupón, sólo se da con su código. Si es nueva, toca ⟳ en **Cobrar**.
- **Una promoción no aplica:** revisa que esté activa, su vigencia, sus condiciones y la sucursal. En un cupón, también el código exacto y sus usos.

## Cuándo pedir ayuda

Escríbenos si sigue sin aplicar o si aplica a productos que no debe. Dinos el nombre de la promoción, la sucursal, el producto, la fecha y un ejemplo de la venta.
