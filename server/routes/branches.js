const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();
router.use(requireAuth, requireModule('sucursales.html'));

function esGlobal(req) {
  return Boolean(req.authUser.acceso_global_sucursales);
}

function validarDatos(body) {
  const clave = typeof body.clave === 'string' ? body.clave.trim().toUpperCase() : '';
  const nombre = typeof body.nombre === 'string' ? body.nombre.trim() : '';
  const direccion = typeof body.direccion === 'string' ? body.direccion.trim() : '';
  const telefono = typeof body.telefono === 'string' ? body.telefono.trim() : '';
  const encargado = typeof body.encargado === 'string' ? body.encargado.trim() : '';
  const horario = typeof body.horario === 'string' ? body.horario.trim() : '';
  const prefijoNota = typeof body.prefijoNota === 'string' ? body.prefijoNota.trim().toUpperCase() : 'NOTA';
  const estatus = body.estatus === 'Inactiva' ? 'Inactiva' : 'Activa';

  if (body.estatus !== undefined && !['Activa', 'Inactiva'].includes(body.estatus)) {
    return { error: 'El estado de la sucursal no es válido.' };
  }

  if (!clave || clave.length > 32) return { error: 'La clave debe tener entre 1 y 32 caracteres.' };
  if (!nombre || nombre.length > 120) return { error: 'El nombre debe tener entre 1 y 120 caracteres.' };
  if (direccion.length > 255) return { error: 'La dirección no puede superar 255 caracteres.' };
  if (telefono.length > 40) return { error: 'El teléfono no puede superar 40 caracteres.' };
  if (encargado.length > 160) return { error: 'El nombre del responsable no puede superar 160 caracteres.' };
  if (horario.length > 160) return { error: 'El horario no puede superar 160 caracteres.' };
  if (prefijoNota.length > 32) return { error: 'El prefijo no puede superar 32 caracteres.' };
  return { data: { clave, nombre, direccion: direccion || null, telefono: telefono || null, encargado: encargado || null, horario: horario || null, prefijoNota: prefijoNota || 'NOTA', estatus } };
}

router.get('/', async (req, res, next) => {
  try {
    let rows;
    if (esGlobal(req)) {
      [rows] = await pool.execute(
        `SELECT s.id, s.clave, s.nombre, s.es_matriz, s.estatus, s.direccion, s.telefono,
                s.encargado, s.horario, s.prefijo_nota,
                (SELECT COUNT(*) FROM articulos a WHERE a.activo=1) AS catalogo_compartido,
                (SELECT COALESCE(SUM(e.cantidad),0) FROM existencias e WHERE e.sucursal_id=s.id) AS stock_piezas,
                (SELECT COUNT(*) FROM ventas v WHERE v.sucursal_id=s.id AND v.estado<>'CANCELADA') AS ventas_total,
                (SELECT COALESCE(SUM(CASE WHEN vp.tipo='PAGO' THEN vp.monto ELSE -vp.monto END),0)
                   FROM ventas v JOIN venta_pagos vp ON vp.venta_id=v.id
                  WHERE v.sucursal_id=s.id AND v.estado<>'CANCELADA') AS vendido_total
         FROM sucursales s
         ORDER BY es_matriz DESC, nombre`
      );
    } else {
      [rows] = await pool.execute(
        `SELECT s.id, s.clave, s.nombre, s.es_matriz, s.estatus, s.direccion, s.telefono,
                s.encargado, s.horario, s.prefijo_nota,
                (SELECT COUNT(*) FROM articulos a WHERE a.activo=1) AS catalogo_compartido,
                (SELECT COALESCE(SUM(e.cantidad),0) FROM existencias e WHERE e.sucursal_id=s.id) AS stock_piezas,
                (SELECT COUNT(*) FROM ventas v WHERE v.sucursal_id=s.id AND v.estado<>'CANCELADA') AS ventas_total,
                (SELECT COALESCE(SUM(CASE WHEN vp.tipo='PAGO' THEN vp.monto ELSE -vp.monto END),0)
                   FROM ventas v JOIN venta_pagos vp ON vp.venta_id=v.id
                  WHERE v.sucursal_id=s.id AND v.estado<>'CANCELADA') AS vendido_total
         FROM sucursales AS s
         JOIN usuarios_sucursales AS us ON us.sucursal_id = s.id
         WHERE us.usuario_id = ? AND s.estatus = 'Activa'
         ORDER BY s.es_matriz DESC, s.nombre`,
        [req.authUser.id]
      );
    }

    res.json({ ok: true, sucursales: rows.map((s) => ({
      id: s.id,
      clave: s.clave,
      nombre: s.nombre,
      esMatriz: Boolean(s.es_matriz),
      estatus: s.estatus,
      direccion: s.direccion || '',
      telefono: s.telefono || '',
      encargado: s.encargado || '',
      horario: s.horario || '',
      prefijoNota: s.prefijo_nota || 'NOTA',
      metricas: { catalogo: Number(s.catalogo_compartido || 0), stockPiezas: Number(s.stock_piezas || 0),
        cantidadVentas: Number(s.ventas_total || 0), totalVendido: Number(s.vendido_total || 0) }
    })) });
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req, res, next) => {
  try {
    if (!esGlobal(req)) return res.status(403).json({ error: 'Solo un administrador global puede crear sucursales.' });
    const { data, error } = validarDatos(req.body || {});
    if (error) return res.status(400).json({ error });

    await pool.execute(
      `INSERT INTO sucursales
         (id, clave, nombre, es_matriz, estatus, direccion, telefono, encargado, horario, prefijo_nota)
       VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      [data.clave, data.clave, data.nombre, data.estatus, data.direccion, data.telefono, data.encargado, data.horario, data.prefijoNota]
    );

    res.status(201).json({ ok: true, sucursal: { id: data.clave, ...data, esMatriz: false } });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una sucursal con esa clave.' });
    next(error);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    if (!esGlobal(req)) return res.status(403).json({ error: 'Solo un administrador global puede editar sucursales.' });
    const id = String(req.params.id || '').trim();
    const { data, error } = validarDatos(req.body || {});
    if (error) return res.status(400).json({ error });
    const [existing] = await pool.execute(
      'SELECT id, es_matriz FROM sucursales WHERE id = ? LIMIT 1', [id]
    );
    if (!existing.length) return res.status(404).json({ error: 'No se encontró la sucursal.' });
    if (existing[0].es_matriz && data.estatus !== 'Activa') {
      return res.status(400).json({ error: 'La sucursal matriz no se puede desactivar.' });
    }
    if (existing[0].es_matriz && data.clave !== id) {
      return res.status(400).json({ error: 'La clave de la matriz no se puede cambiar.' });
    }
    await pool.execute(
      `UPDATE sucursales
       SET clave = ?, nombre = ?, estatus = ?, direccion = ?, telefono = ?,
           encargado = ?, horario = ?, prefijo_nota = ?
       WHERE id = ?`,
      [data.clave, data.nombre, data.estatus, data.direccion, data.telefono, data.encargado, data.horario, data.prefijoNota, id]
    );
    res.json({ ok: true, id });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una sucursal con esa clave.' });
    next(error);
  }
});

router.delete('/:id', async (req, res, next) => {
  let connection;
  try {
    if (!esGlobal(req)) return res.status(403).json({ error: 'Solo un administrador global puede desactivar sucursales.' });
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ error: 'El identificador no es válido.' });
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [branches] = await connection.execute(
      'SELECT id, es_matriz FROM sucursales WHERE id = ? FOR UPDATE', [id]
    );
    if (!branches.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'No se encontró la sucursal.' });
    }
    if (branches[0].es_matriz) {
      await connection.rollback();
      return res.status(400).json({ error: 'La sucursal matriz no se puede desactivar.' });
    }
    const [assigned] = await connection.execute(
      'SELECT usuario_id FROM usuarios_sucursales WHERE sucursal_id = ?', [id]
    );

    const relatedTable = await findExistingReferences(
      connection,
      'sucursales',
      id,
      ['usuarios_sucursales', 'estado_operacion_sucursal']
    );

    await connection.execute('DELETE FROM usuarios_sucursales WHERE sucursal_id = ?', [id]);
    for (const user of assigned) {
      await connection.execute(
        'DELETE FROM usuarios_sucursales WHERE usuario_id = ?',
        [user.usuario_id]
      );
      await connection.execute(
        `INSERT INTO usuarios_sucursales (usuario_id, sucursal_id)
         SELECT ?, 'SUC-001'
         WHERE EXISTS (SELECT 1 FROM sucursales WHERE id = 'SUC-001' AND estatus = 'Activa')`,
        [user.usuario_id]
      );
    }

    if (relatedTable) {
      await connection.execute("UPDATE sucursales SET estatus = 'Inactiva' WHERE id = ?", [id]);
      await connection.commit();
      return res.json({
        ok: true,
        id,
        deleted: false,
        estatus: 'Inactiva',
        usuariosReasignados: assigned.length,
        motivo: 'La sucursal tiene registros relacionados y se conservó inactiva.'
      });
    }

    await connection.execute('DELETE FROM sucursales WHERE id = ?', [id]);
    await connection.commit();
    res.json({ ok: true, id, deleted: true, usuariosReasignados: assigned.length });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
