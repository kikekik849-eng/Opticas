const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();
router.use(requireAuth, requireModule('catalogo_micas.html'));

function parseMica(body = {}) {
  const limits = { codigo: 80, nombre: 180, linea: 80, tipoFabricacion: 100, categoria: 100, rangoEsfera: 100, rangoCilindro: 100 };
  for (const [field, limit] of Object.entries(limits)) {
    if (typeof body[field] === 'string' && body[field].trim().length > limit) {
      return { error: `El campo ${field} supera el máximo de ${limit} caracteres.` };
    }
  }
  const text = (value, max) => {
    const result = typeof value === 'string' ? value.trim() : '';
    return result ? result.slice(0, max) : null;
  };
  const money = (value) => {
    const number = Number(value ?? 0);
    return Number.isFinite(number) && number >= 0 ? Number(number.toFixed(2)) : null;
  };
  const data = {
    codigo: text(body.codigo, 80),
    nombre: text(body.nombre, 180),
    linea: text(body.linea, 80),
    tipoFabricacion: text(body.tipoFabricacion, 100),
    categoria: text(body.categoria, 100),
    rangoEsfera: text(body.rangoEsfera, 100),
    rangoCilindro: text(body.rangoCilindro, 100),
    precioLinea: money(body.precioLinea),
    precioRegalo: money(body.precioRegalo),
    precioPaciente: money(body.precioPaciente)
  };
  if (!data.nombre) return { error: 'La descripción de la mica es obligatoria.' };
  if ([data.precioLinea, data.precioRegalo, data.precioPaciente].some((value) => value === null)) {
    return { error: 'Los precios deben ser números iguales o mayores que cero.' };
  }
  return { data };
}

function mapMica(row) {
  return {
    id: String(row.articulo_id),
    codigo: row.codigo || '',
    nombre: row.nombre,
    linea: row.linea || '',
    tipoFabricacion: row.tipo_fabricacion || '',
    categoria: row.categoria || '',
    rangoEsfera: row.rango_esfera || '',
    rangoCilindro: row.rango_cilindro || '',
    precioLinea: Number(row.precio_linea),
    precioRegalo: Number(row.precio_regalo),
    precioPaciente: Number(row.precio_paciente)
  };
}

const SELECT_MICAS = `SELECT a.id AS articulo_id, a.nombre, cm.codigo, cm.linea,
  cm.tipo_fabricacion, cm.categoria, cm.rango_esfera, cm.rango_cilindro,
  cm.precio_linea, cm.precio_regalo, cm.precio_paciente
  FROM articulos a JOIN catalogo_micas cm ON cm.articulo_id = a.id`;

router.get('/', async (req, res, next) => {
  try {
    const [rows] = await pool.execute(`${SELECT_MICAS} WHERE a.tipo = 'MICA' AND a.activo = 1 ORDER BY cm.linea, cm.codigo, a.nombre`);
    res.json({ ok: true, micas: rows.map(mapMica) });
  } catch (error) { next(error); }
});

router.post('/', async (req, res, next) => {
  const { data, error } = parseMica(req.body);
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [article] = await connection.execute(
      `INSERT INTO articulos (sku, tipo, nombre, descripcion, controla_existencia, precio_venta)
       VALUES (NULL, 'MICA', ?, ?, 0, ?)` ,
      [data.nombre, data.nombre, data.precioPaciente]
    );
    await connection.execute(
      `INSERT INTO catalogo_micas
       (articulo_id, codigo, linea, tipo_fabricacion, categoria, rango_esfera, rango_cilindro, precio_linea, precio_regalo, precio_paciente)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ,
      [article.insertId, data.codigo, data.linea, data.tipoFabricacion, data.categoria, data.rangoEsfera, data.rangoCilindro, data.precioLinea, data.precioRegalo, data.precioPaciente]
    );
    await connection.commit();
    res.status(201).json({ ok: true, mica: { id: String(article.insertId), ...data } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una mica con ese código.' });
    next(err);
  } finally { connection.release(); }
});

router.put('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  const { data, error } = parseMica(req.body);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador de la mica no es válido.' });
  if (error) return res.status(400).json({ error });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [found] = await connection.execute(
      `SELECT a.id FROM articulos a JOIN catalogo_micas cm ON cm.articulo_id = a.id
       WHERE a.id = ? AND a.tipo = 'MICA' AND a.activo = 1 FOR UPDATE`, [id]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró la mica activa.' }); }
    await connection.execute('UPDATE articulos SET nombre = ?, descripcion = ?, precio_venta = ? WHERE id = ?', [data.nombre, data.nombre, data.precioPaciente, id]);
    await connection.execute(
      `UPDATE catalogo_micas SET codigo = ?, linea = ?, tipo_fabricacion = ?, categoria = ?,
       rango_esfera = ?, rango_cilindro = ?, precio_linea = ?, precio_regalo = ?, precio_paciente = ?
       WHERE articulo_id = ?`,
      [data.codigo, data.linea, data.tipoFabricacion, data.categoria, data.rangoEsfera, data.rangoCilindro, data.precioLinea, data.precioRegalo, data.precioPaciente, id]
    );
    await connection.commit();
    res.json({ ok: true, mica: { id: String(id), ...data } });
  } catch (err) {
    await connection.rollback();
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Ya existe una mica con ese código.' });
    next(err);
  } finally { connection.release(); }
});

router.delete('/:id', async (req, res, next) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'El identificador de la mica no es válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [found] = await connection.execute(
      `SELECT a.id FROM articulos a JOIN catalogo_micas cm ON cm.articulo_id = a.id
       WHERE a.id = ? AND a.tipo = 'MICA' FOR UPDATE`, [id]
    );
    if (!found.length) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró la mica.' }); }
    const reference = await findExistingReferences(connection, 'articulos', id, ['catalogo_micas']);
    if (reference) {
      await connection.execute('UPDATE articulos SET activo = 0 WHERE id = ?', [id]);
      await connection.commit();
      return res.json({ ok: true, id: String(id), deleted: false, activo: false, motivo: 'La mica tiene registros relacionados y se conservó para el historial.' });
    }
    await connection.execute('DELETE FROM catalogo_micas WHERE articulo_id = ?', [id]);
    await connection.execute('DELETE FROM articulos WHERE id = ?', [id]);
    await connection.commit();
    res.json({ ok: true, id: String(id), deleted: true });
  } catch (error) {
    await connection.rollback();
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
