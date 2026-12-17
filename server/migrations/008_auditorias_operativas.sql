USE opticas_app;

ALTER TABLE auditorias_operativas
  ADD COLUMN observaciones_generales TEXT NULL AFTER fecha_revision,
  ADD COLUMN creado_en DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP AFTER observaciones_generales,
  ADD COLUMN responsable_snapshot VARCHAR(120) NULL AFTER creado_en;

ALTER TABLE auditoria_secciones
  ADD COLUMN observaciones_generales TEXT NULL AFTER orden;
