const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();
router.use(requireAuth, requireModule('servicios.html'));

function parseService(body = {}) {
  const nombre = typeof body.nombre === 'string' ? body.nombre.trim() : '';
  const descripcion = typeof body.descripcion === 'string' ? body.descripcion.trim() : '';
  const precio = Number(body.precio);
  const sucursalId = typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';
  if (!nombre || nombre.length > 180) return { error: 'El nombre del servicio es obligatorio y no debe superar 180 caracteres.' };
  if (descripcion.length > 60000) return { error: 'La descripción del servicio es demasiado extensa.' };
  if (!Number.isFinite(precio) || precio < 0 || precio > 9999999999.99) return { error: 'La tarifa debe ser un número válido igual o mayor que cero.' };
  if (!sucursalId || sucursalId.length > 32) return { error: 'Selecciona una sucursal válida.' };
  return { data: { nombre, descripcion: descripcion || null, precio: Number(precio.toFixed(2)), sucursalId } };
}

async function branchForUser(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id, nombre FROM sucursales WHERE id = ? AND estatus = 'Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id, s.nombre FROM sucursales s
       JOIN usuarios_sucursales us ON us.sucursal_id = s.id
       WHERE us.usuario_id = ? AND s.id = ? AND s.estatus = 'Activa'`,
      [user.id, branchId]
    );
  return rows[0] || null;
}

function mapService(row) {
  return {
    id: String(row.articulo_id), codigo: row.sku || '', nombre: row.nombre,
    precio: Number(row.precio), descripcion: row.descripcion || '',
    sucursalId: row.sucursal_id, sucursalNombre: row.sucursal_nombre,
    tallerCentral: 'SUC-001'
  };
}

const SELECT_SERVICES = `SELECT a.id AS articulo_id, a.sku, a.nombre, a.descripcion,
  ss.precio, ss.sucursal_id, s.nombre AS sucursal_nombre
  FROM articulos a
  JOIN servicios_catalogo sc ON sc.articulo_id = a.id
  JOIN servicios_sucursales ss ON ss.articulo_id = sc.articulo_id
  JOIN sucursales s ON s.id = ss.sucursal_id`;

router.get('/', async (req, res, next) => {
  try {
    const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
    const allBranches = req.query.ambito === 'TODAS';
    if (allBranches && !req.authUser.acceso_global_sucursales) {
      return res.status(403).json({ error: 'Solo un usuario con acceso global puede consultar todas las sucursales.' });
    }
    let rows;
    if (allBranches) {
      [rows] = await pool.execute(`${SELECT_SERVICES} WHERE a.tipo = 'SERVICIO' AND a.activo = 1 ORDER BY s.nombre, a.nombre`);
    } else {
      const allowed = await branchForUser(pool, req.authUser, branchId);
      if (!allowed) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
      [rows] = await pool.execute(`${SELECT_SERVICES} WHERE a.tipo = 'SERVICIO' AND a.activo = 1 AND ss.sucursal_id = ? ORDER BY a.nombre`, [branchId]);
    }
    res.json({ ok: true, servicios: rows.map(mapService) });
  } catch (error) { next(error); }
});

async function nextCode(connection) {
  const now = new Date();
  const date = `${String(now.getDate()).padStart(2, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${now.getFullYear()}`;
  const prefix = `10${date}`;
  const [rows] = await connection.execute(
    'SELECT sku FROM articulos WHERE sku LIKE ? FOR UPDATE',
    [`${prefix}%`]
  );
  const max = rows.reduce((value, row) => {
    const seq = Number(String(row.sku).slice(prefix.length));
    return Number.isInteger(seq) && seq > value ? seq : value;
  }, 0);
  return `${prefix}${String(max + 1).padStart(2, '0')}`;
}

function registrarAuditoria(connection, userId, sucursalId, action, detail) {
  return connection.execute(
    'INSERT INTO auditoria_eventos (sucursal_id, usuario_id, accion, detalle) VALUES (?, ?, ?, ?)',
    [sucursalId, userId, action, detail]
  );
}

router.post('/', async (req, res, next) => {
  const { data, error } = parseService(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const code = await nextCode(connection);
    const [article] = await connection.execute(
      `INSERT INTO articulos (sku, tipo, nombre, descripcion, controla_existencia, precio_venta)
       VALUES (?, 'SERVICIO', ?, ?, 0, 0.00)`,
      [code, data.nombre, data.descripcion]
    );
    await connection.execute('INSERT INTO servicios_catalogo (articulo_id) VALUES (?)', [article.insertId]);
    await connection.execute(
      'INSERT INTO servicios_sucursales (articulo_id, sucursal_id, precio) VALUES (?, ?, ?)',
      [article.insertId, data.sucursalId, data.precio]
    );
    await registrarAuditoria(connection, req.authUser.id, data.sucursalId, 'Servicio creado', `Registró servicio "${data.nombre}" (${code}) en ${branch.nombre}; tarifa $${data.precio.toFixed(2)}.`);
    await connection.commit();
    res.status(201).json({ ok: true, servicio: { id: String(article.insertId), codigo: code, ...data, sucursalNombre: branch.nombre } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Se generó un código de servicio duplicado. Intenta guardar de nuevo.' });
    next(err);
  } finally { connection.release(); }
});

router.put('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const { data, error } = parseService(req.body);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador del servicio no es válido.' });
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, data.sucursalId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [found] = await connection.execute(
      `SELECT a.sku, a.nombre, ss.precio FROM articulos a
       JOIN servicios_catalogo sc ON sc.articulo_id = a.id
       JOIN servicios_sucursales ss ON ss.articulo_id = sc.articulo_id
       WHERE a.id = ? AND a.tipo = 'SERVICIO' AND a.activo = 1 AND ss.sucursal_id = ? FOR UPDATE`,
      [id, data.sucursalId]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el servicio en esa sucursal.' }); }
    await connection.execute('UPDATE articulos SET nombre = ?, descripcion = ? WHERE id = ?', [data.nombre, data.descripcion, id]);
    await connection.execute('UPDATE servicios_sucursales SET precio = ? WHERE articulo_id = ? AND sucursal_id = ?', [data.precio, id, data.sucursalId]);
    await registrarAuditoria(connection, req.authUser.id, data.sucursalId, 'Servicio actualizado', `Actualizó servicio "${data.nombre}" (${found[0].sku || id}); tarifa $${data.precio.toFixed(2)}.`);
    await connection.commit();
    res.json({ ok: true, servicio: { id: String(id), codigo: found[0].sku || '', ...data, sucursalNombre: branch.nombre } });
  } catch (err) {
    await connection.rollback();
    next(err);
  } finally { connection.release(); }
});

router.delete('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador del servicio no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await branchForUser(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const [found] = await connection.execute(
      `SELECT a.id, a.sku, a.nombre FROM articulos a
       JOIN servicios_catalogo sc ON sc.articulo_id = a.id
       JOIN servicios_sucursales ss ON ss.articulo_id = sc.articulo_id
       WHERE a.id = ? AND a.tipo = 'SERVICIO' AND ss.sucursal_id = ? FOR UPDATE`, [id, branchId]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró el servicio en esa sucursal.' }); }
    await connection.execute('DELETE FROM servicios_sucursales WHERE articulo_id = ? AND sucursal_id = ?', [id, branchId]);
    const [remaining] = await connection.execute('SELECT 1 FROM servicios_sucursales WHERE articulo_id = ? LIMIT 1', [id]);
    let deleted = false;
    let deactivated = false;
    if (!remaining.length) {
      const reference = await findExistingReferences(connection, 'articulos', id, ['servicios_catalogo']);
      if (reference) {
        await connection.execute('UPDATE articulos SET activo = 0 WHERE id = ?', [id]);
        deactivated = true;
      } else {
        await connection.execute('DELETE FROM servicios_catalogo WHERE articulo_id = ?', [id]);
        await connection.execute('DELETE FROM articulos WHERE id = ?', [id]);
        deleted = true;
      }
    }
    await registrarAuditoria(connection, req.authUser.id, branchId, 'Servicio eliminado', `Eliminó servicio "${found[0].nombre}" (${found[0].sku || id}) de ${branch.nombre}${deactivated ? '; conservado inactivo por referencias históricas' : ''}.`);
    await connection.commit();
    res.json({ ok: true, id: String(id), deleted, deactivated, removedFromBranch: true });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
