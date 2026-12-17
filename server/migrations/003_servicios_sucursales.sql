USE opticas_app;

-- Cada precio de servicio se configura por sucursal. El catálogo y la identidad
-- del servicio permanecen normalizados en articulos/servicios_catalogo.
CREATE TABLE IF NOT EXISTS servicios_sucursales (
  articulo_id BIGINT UNSIGNED NOT NULL,
  sucursal_id VARCHAR(32) NOT NULL,
  precio DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actualizado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (articulo_id, sucursal_id),
  KEY ix_servicios_sucursales_sucursal (sucursal_id, articulo_id),
  CONSTRAINT fk_servicios_sucursales_catalogo
    FOREIGN KEY (articulo_id) REFERENCES servicios_catalogo(articulo_id) ON DELETE CASCADE,
  CONSTRAINT fk_servicios_sucursales_sucursal
    FOREIGN KEY (sucursal_id) REFERENCES sucursales(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
