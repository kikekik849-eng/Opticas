USE opticas_app;

-- Los gastos tienen un movimiento de caja asociado; se conservan y se anulan,
-- para que los reportes no pierdan trazabilidad contable.
ALTER TABLE gastos
  ADD COLUMN estado ENUM('ACTIVO','ANULADO') NOT NULL DEFAULT 'ACTIVO' AFTER observaciones,
  ADD COLUMN anulado_en DATETIME NULL AFTER estado,
  ADD COLUMN anulado_por BIGINT UNSIGNED NULL AFTER anulado_en,
  ADD KEY ix_gastos_anulado_por (anulado_por),
  ADD CONSTRAINT fk_gastos_anulado_por
    FOREIGN KEY (anulado_por) REFERENCES usuarios(id) ON DELETE SET NULL;
