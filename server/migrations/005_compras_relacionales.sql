USE opticas_app;

-- Completa el encabezado de compra con el origen de entrada y quién la capturó.
ALTER TABLE compras
  ADD COLUMN tipo_entrada VARCHAR(80) NOT NULL DEFAULT 'FACTURA',
  ADD COLUMN observaciones TEXT NULL,
  ADD COLUMN usuario_id BIGINT UNSIGNED NULL,
  ADD COLUMN creado_en TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD KEY ix_compras_usuario (usuario_id),
  ADD CONSTRAINT fk_compras_usuario
    FOREIGN KEY (usuario_id) REFERENCES usuarios(id) ON DELETE SET NULL;

-- Guarda la tasa tributaria por renglón para conservar la composición de la factura.
ALTER TABLE compra_detalles
  ADD COLUMN iva_porcentaje DECIMAL(6,3) NOT NULL DEFAULT 0.000;
