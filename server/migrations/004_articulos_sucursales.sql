USE opticas_app;

-- La identidad del artículo y sus datos de marca/modelo son globales; precio y
-- disponibilidad se controlan por sucursal.
CREATE TABLE IF NOT EXISTS articulos_sucursales (
  articulo_id BIGINT UNSIGNED NOT NULL,
  sucursal_id VARCHAR(32) NOT NULL,
  precio_compra DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  precio_venta DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  activo TINYINT(1) NOT NULL DEFAULT 1,
  creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actualizado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (articulo_id, sucursal_id),
  KEY ix_articulos_sucursales_sucursal (sucursal_id, activo, articulo_id),
  CONSTRAINT fk_articulos_sucursales_articulo
    FOREIGN KEY (articulo_id) REFERENCES articulos(id) ON DELETE CASCADE,
  CONSTRAINT fk_articulos_sucursales_sucursal
    FOREIGN KEY (sucursal_id) REFERENCES sucursales(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
