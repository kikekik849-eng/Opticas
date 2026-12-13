const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();
router.use(requireAuth, requireModule('medicamentos.html'));

function parseMedication(body = {}) {
  const nombre = typeof body.nombre === 'string' ? body.nombre.trim() : '';
  const presentacion = typeof body.presentacion === 'string' ? body.presentacion.trim() : '';
  const precioVenta = Number(body.precioVenta);
  const sucursalId = typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';
  if (!nombre || nombre.length > 180) return { error: 'El nombre es obligatorio y debe tener hasta 180 caracteres.' };
  if (!presentacion || presentacion.length > 120) return { error: 'La presentación es obligatoria y debe tener hasta 120 caracteres.' };
  if (!Number.isFinite(precioVenta) || precioVenta < 0 || precioVenta > 9999999999.99) return { error: 'El precio debe ser un número válido igual o mayor que cero.' };
  if (!sucursalId || sucursalId.length > 32) return { error: 'Selecciona una sucursal válida.' };
  return { data: { nombre, presentacion, precioVenta: Number(precioVenta.toFixed(2)), sucursalId } };
}

async function branchForUser(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id, nombre FROM sucursales WHERE id = ? AND estatus = 'Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id, s.nombre FROM sucursales s
       JOIN usuarios_sucursales us ON us.sucursal_id = s.id
       WHERE us.usuario_id = ? AND s.id = ? AND s.estatus = 'Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

router.get('/', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const branch = await branchForUser(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const [rows] = await pool.execute(
      `SELECT a.id, a.sku, a.nombre, a.precio_venta AS precio_global,
              md.presentacion, COALESCE(asuc.precio_venta, a.precio_venta) AS precio_sucursal,
              COALESCE(asuc.activo, 1) AS activo_sucursal
       FROM articulos a JOIN medicamentos_detalle md ON md.articulo_id = a.id
       LEFT JOIN articulos_sucursales asuc ON asuc.articulo_id = a.id AND asuc.sucursal_id = ?
       WHERE a.tipo = 'MEDICAMENTO' AND a.activo = 1 ORDER BY a.nombre, md.presentacion`, [branchId]
    );
    res.json({ ok: true, sucursal: branch, medicamentos: rows.map((row) => ({
      id: String(row.id), sku: row.sku || '', nombre: row.nombre, presentacion: row.presentacion,
      precioVenta: Number(row.precio_sucursal), activo: Boolean(row.activo_sucursal)
    })) });
  } catch (error) { next(error); }
});

router.get('/sales', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const from = typeof req.query.desde === 'string' ? req.query.desde : '';
    const to = typeof req.query.hasta === 'string' ? req.query.hasta : '';
    const medId = typeof req.query.medicamentoId === 'string' ? req.query.medicamentoId : '';
    let scopeSql = '';
    const params = [];
    if (branchId === 'ALL') {
      if (!req.authUser.acceso_global_sucursales) return res.status(403).json({ error: 'No tienes acceso global a sucursales.' });
    } else {
      const branch = await branchForUser(pool, req.authUser, branchId);
      if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
      scopeSql = ' AND v.sucursal_id = ?';
      params.push(branchId);
    }
    if (from) { scopeSql += ' AND DATE(v.fecha) >= ?'; params.push(from); }
    if (to) { scopeSql += ' AND DATE(v.fecha) <= ?'; params.push(to); }
    if (medId && medId !== 'ALL') { scopeSql += ' AND a.id = ?'; params.push(medId); }
    const [rows] = await pool.execute(
      `SELECT v.fecha, v.folio, v.sucursal_id, s.nombre AS sucursal_nombre,
              a.id AS medicamento_id, a.nombre, md.presentacion,
              vd.cantidad, vd.precio_unitario, vd.total_linea
       FROM ventas v JOIN venta_detalles vd ON vd.venta_id = v.id
       JOIN articulos a ON a.id = vd.articulo_id
       JOIN medicamentos_detalle md ON md.articulo_id = a.id
       JOIN sucursales s ON s.id = v.sucursal_id
       WHERE vd.tipo_articulo = 'MEDICAMENTO' AND v.estado <> 'CANCELADA'${scopeSql}
       ORDER BY v.fecha DESC, v.id DESC`, params
    );
    res.json({ ok: true, ventas: rows.map((row) => ({
      fecha: row.fecha, folio: row.folio, sucursalId: row.sucursal_id,
      sucursalNombre: row.sucursal_nombre, medicamentoId: String(row.medicamento_id),
      nombre: row.nombre, presentacion: row.presentacion, cantidad: Number(row.cantidad),
      precioVenta: Number(row.precio_unitario), subtotal: Number(row.total_linea)
    })) });
  } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
  const { data, error } = parseMedication(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const sku = `MED-${Date.now()}-${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`;
    const [article] = await connection.execute(
      `INSERT INTO articulos (sku, tipo, nombre, controla_existencia, precio_venta)
       VALUES (?, 'MEDICAMENTO', ?, 1, ?)`, [sku, data.nombre, data.precioVenta]
    );
    await connection.execute('INSERT INTO medicamentos_detalle (articulo_id, presentacion) VALUES (?, ?)', [article.insertId, data.presentacion]);
    await connection.execute(
      'INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_venta, activo) VALUES (?, ?, ?, ?)',
      [article.insertId, data.sucursalId, data.precioVenta, req.body.activo === false ? 0 : 1]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [data.sucursalId, req.authUser.id, 'Medicamento creado', `Registró ${data.nombre} (${sku}) en ${branch.nombre}.`]
    );
    await connection.commit();
    res.status(201).json({ ok: true, medicamento: { id: String(article.insertId), sku, ...data, activo: req.body.activo !== false } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'El código de medicamento ya existe.' });
    next(err);
  } finally { connection.release(); }
});

router.put('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const { data, error } = parseMedication(req.body);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador no es válido.' });
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [found] = await connection.execute(
      `SELECT a.sku FROM articulos a JOIN medicamentos_detalle md ON md.articulo_id = a.id
       WHERE a.id = ? AND a.tipo = 'MEDICAMENTO' AND a.activo = 1 FOR UPDATE`, [id]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el medicamento.' }); }
    await connection.execute('UPDATE articulos SET nombre = ?, precio_venta = ? WHERE id = ?', [data.nombre, data.precioVenta, id]);
    await connection.execute('UPDATE medicamentos_detalle SET presentacion = ? WHERE articulo_id = ?', [data.presentacion, id]);
    await connection.execute('UPDATE articulos_sucursales SET precio_venta = ? WHERE articulo_id = ?', [data.precioVenta, id]);
    await connection.execute(
      `INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_venta, activo)
       VALUES (?, ?, ?, 1) ON DUPLICATE KEY UPDATE precio_venta = VALUES(precio_venta)`, [id, data.sucursalId, data.precioVenta]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [data.sucursalId, req.authUser.id, 'Medicamento actualizado', `Actualizó ${data.nombre} (${found[0].sku || id}) en ${branch.nombre}.`]
    );
    await connection.commit();
    res.json({ ok: true, medicamento: { id: String(id), sku: found[0].sku || '', ...data } });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

router.patch('/:id/status', async (req, res, next) => {
  const id = Number(req.params.id);
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!Number.isSafeInteger(id) || id <= 0 || typeof req.body?.activo !== 'boolean') return res.status(400).json({ error: 'El identificador o estado no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [items] = await connection.execute("SELECT precio_venta FROM articulos WHERE id = ? AND tipo = 'MEDICAMENTO' AND activo = 1", [id]);
    if (!items.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el medicamento.' }); }
    await connection.execute(
      `INSERT INTO articulos_sucursales (articulo_id, sucursal_id, precio_venta, activo)
       VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE activo = VALUES(activo)`,
      [id, branchId, items[0].precio_venta, req.body.activo ? 1 : 0]
    );
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, req.body.activo ? 'Medicamento activado' : 'Medicamento desactivado', `Cambió disponibilidad del medicamento ${id} en ${branch.nombre}.`]
    );
    await connection.commit();
    res.json({ ok: true, id: String(id), activo: req.body.activo });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

router.delete('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [found] = await connection.execute("SELECT id, nombre FROM articulos WHERE id = ? AND tipo = 'MEDICAMENTO' FOR UPDATE", [id]);
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el medicamento.' }); }
    const reference = await findExistingReferences(connection, 'articulos', id, ['medicamentos_detalle', 'articulos_sucursales']);
    if (reference) {
      await connection.execute('UPDATE articulos SET activo = 0 WHERE id = ?', [id]);
      await connection.execute('UPDATE articulos_sucursales SET activo = 0 WHERE articulo_id = ?', [id]);
    } else {
      await connection.execute('DELETE FROM articulos_sucursales WHERE articulo_id = ?', [id]);
      await connection.execute('DELETE FROM medicamentos_detalle WHERE articulo_id = ?', [id]);
      await connection.execute('DELETE FROM articulos WHERE id = ?', [id]);
    }
    await connection.execute(
      'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
      [branchId, req.authUser.id, 'Medicamento eliminado', `Eliminó ${found[0].nombre} (${id}) del catálogo.`]
    );
    await connection.commit();
    res.json({ ok: true, id: String(id), deleted: !reference, deactivated: Boolean(reference) });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
