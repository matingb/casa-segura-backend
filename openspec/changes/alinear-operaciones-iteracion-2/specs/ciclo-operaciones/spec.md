# Ciclo de operaciones

## Purpose

Permitir registrar, documentar y seguir operaciones comerciales y sus efectos sobre existencias y cuentas financieras.

## ADDED Requirements

### Requirement: Presupuestar compras y ventas

El sistema SHALL permitir crear, retomar, editar, eliminar y convertir presupuestos de compra y venta con una numeración propia. Un presupuesto SHALL conservar stock, saldos y costo de reposición sin cambios hasta que se consolide.

#### Scenario: Conversión de un presupuesto

- **WHEN** el usuario convierte un presupuesto después de editar sus líneas
- **THEN** se crea una operación vinculada con un número propio y los datos confirmados
- **AND** repetir la confirmación conserva una única operación consolidada

### Requirement: Editar y dar de baja antes del primer impacto

El sistema SHALL permitir edición y baja de operaciones consolidadas mientras carezcan de movimientos de stock y financieros. El primer impacto, incluso parcial, SHALL bloquear ambas acciones y conservar el historial.

#### Scenario: Compra pendiente y primer pago

- **WHEN** se edita una compra sin recepciones ni pagos y luego se registra un pago parcial
- **THEN** la edición previa se conserva, los cambios o la baja posteriores se rechazan y la compra sigue admitiendo recepciones válidas

#### Scenario: Edición simultánea con una entrega

- **WHEN** una edición compite con la confirmación del primer movimiento
- **THEN** el resultado respeta el orden confirmado y ningún cambio comercial se aplica después del impacto

### Requirement: Entregar ventas con stock físico disponible

El sistema SHALL permitir registrar una venta sin entrega aun con disponibilidad insuficiente y SHALL exigir stock suficiente para cada entrega efectiva, durante el alta o después.

#### Scenario: Venta de diez unidades con cuatro disponibles

- **WHEN** se registra la venta sin entrega
- **THEN** queda pendiente y el stock de cuatro unidades se conserva
- **AND** entregar cinco se rechaza sin impacto y entregar cuatro deja seis pendientes

#### Scenario: Entrega inicial excede existencias

- **WHEN** el alta solicita entregar cinco unidades y hay cuatro disponibles
- **THEN** se rechaza la confirmación con un error de stock y la transacción no deja impactos parciales

### Requirement: Aplicar descuentos según cliente

El sistema SHALL calcular el precio para consumidor final desde el precio base del PDV sin sumar descuentos de categoría y admitir un descuento general. En una venta con cliente SHALL respetar los descuentos preestablecidos y permitir modificar el descuento general de la operación. Vender a otro precio SHALL conservar el precio configurado del producto.

#### Scenario: Consumidor final con descuento de categoría configurado

- **WHEN** se vende sin cliente un producto con precio base de 100, descuento de categoría y un descuento general de 5
- **THEN** el descuento de categoría queda excluido del cálculo de la venta y se aplica el descuento general

### Requirement: Actualizar el costo al consolidar una compra

El sistema SHALL actualizar el costo de reposición del producto al registrar una compra consolidada con un costo diferente. Las recepciones SHALL conservar el circuito de sucursales y los pagos sus momentos independientes.

#### Scenario: Compra centralizada con recepción diferida

- **WHEN** el producto tiene costo 100 y se consolida una compra con costo 120, sin recepción ni pago
- **THEN** el costo de reposición pasa a 120 y el stock y el saldo conservan sus valores anteriores

### Requirement: Consultar documentos por movimiento

El sistema SHALL conservar registros individuales de los movimientos de stock y dinero vinculados a su operación, con número incremental estable, fecha y detalle. SHALL permitir su descarga como remito o comprobante de pago según corresponda al movimiento.

#### Scenario: Una operación con varios impactos

- **WHEN** una compra tiene dos recepciones y un pago
- **THEN** el detalle permite identificar ambos remitos por separado y descargar el comprobante del pago
- **AND** el estado de stock y el financiero reflejan sus respectivos avances

#### Scenario: Acceso directo fuera del alcance

- **WHEN** un usuario solicita un documento de otro tenant o fuera del alcance permitido
- **THEN** se deniega el acceso al documento y a sus datos

### Requirement: Identificar e imprimir operaciones

El sistema SHALL asignar un identificador incremental visible a cada operación consolidada, con numeración por PDV para las operaciones que tienen sucursal, y SHALL permitir buscar e imprimir la operación. Las compras centrales SHALL obtener su identificador sin asociarse a un PDV.

#### Scenario: Consulta por número de operación

- **WHEN** un usuario autorizado busca una operación consolidada por su número
- **THEN** puede abrir e imprimir el detalle que corresponde a ese número
