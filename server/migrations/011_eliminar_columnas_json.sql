USE opticas_app;

-- Requiere 007_ventas_detalles_relacionales.sql. Esa migración copia recetas y
-- atributos de partida antes de retirar los campos JSON de uso operativo.
ALTER TABLE venta_detalles
  DROP COLUMN graduacion_json,
  DROP COLUMN datos_adicionales,
  DROP COLUMN tipo_armazon;

ALTER TABLE ordenes_taller
  DROP COLUMN datos_adicionales;

ALTER TABLE productos_detalle
  DROP COLUMN datos_adicionales;

ALTER TABLE medicamentos_detalle
  DROP COLUMN datos_adicionales;
