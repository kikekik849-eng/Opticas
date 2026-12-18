const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('taller.html'));
router.use(async (_req, res, next) => {
  try {
    const [tables] = await pool.execute(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('venta_detalle_recetas','ruta_eventos')`);
    const [columns] = await pool.execute(`SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
      AND ((TABLE_NAME='venta_detalles' AND COLUMN_NAME IN ('descuento_porcentaje','modalidad_mica','presentacion_snapshot','graduacion_json','datos_adicionales'))
        OR (TABLE_NAME='rutas' AND COLUMN_NAME IN ('despachada_por','recibida_por'))
        OR (TABLE_NAME='ruta_detalles' AND COLUMN_NAME IN ('tipo_item','sucursal_referencia_id'))
        OR (TABLE_NAME='ordenes_taller' AND COLUMN_NAME='datos_adicionales'))`);
    const tableNames = new Set(tables.map(row => row.TABLE_NAME));
    const columnNames = new Set(columns.map(row => `${row.TABLE_NAME}.${row.COLUMN_NAME}`));
    if (!tableNames.has('venta_detalle_recetas') || !['venta_detalles.descuento_porcentaje','venta_detalles.modalidad_mica','venta_detalles.presentacion_snapshot'].every(name => columnNames.has(name)))
      return res.status(503).json({ error: 'Falta aplicar server/migrations/007_ventas_detalles_relacionales.sql para habilitar Taller.' });
    if (!tableNames.has('ruta_eventos') || !['rutas.despachada_por','rutas.recibida_por','ruta_detalles.tipo_item','ruta_detalles.sucursal_referencia_id'].every(name => columnNames.has(name)))
      return res.status(503).json({ error: 'Falta aplicar server/migrations/009_rutas_operativas.sql para habilitar Taller.' });
    if (columns.some(row => ['graduacion_json','datos_adicionales'].includes(row.COLUMN_NAME)))
      return res.status(503).json({ error: 'Falta aplicar server/migrations/011_eliminar_columnas_json.sql para terminar la normalización de Taller.' });
    next();
  } catch (error) { next(error); }
});

router.get('/', async (req, res, next) => {
  try {
    let branchIds = [];
    if (!req.authUser.acceso_global_sucursales) {
      const [assigned] = await pool.execute('SELECT sucursal_id FROM usuarios_sucursales WHERE usuario_id=?', [req.authUser.id]);
      branchIds = assigned.map(row => String(row.sucursal_id));
      if (!branchIds.length) return res.json({ ok: true, sucursales: [], ordenes: [], rutas: [] });
    }
    const [branches] = req.authUser.acceso_global_sucursales
      ? await pool.execute("SELECT id,clave,nombre,estatus,es_matriz FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre")
      : await pool.execute(`SELECT id,clave,nombre,estatus,es_matriz FROM sucursales WHERE id IN (${branchIds.map(() => '?').join(',')}) ORDER BY es_matriz DESC,nombre`, branchIds);
    const salesFilter = req.authUser.acceso_global_sucursales ? '' : ` AND (
      v.sucursal_id IN (${branchIds.map(() => '?').join(',')}) OR EXISTS (
        SELECT 1 FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
        WHERE rd.folio_referencia=v.folio AND (r.origen_id IN (${branchIds.map(() => '?').join(',')}) OR r.destino_id IN (${branchIds.map(() => '?').join(',')}))))`;
    const params = req.authUser.acceso_global_sucursales ? [] : [...branchIds, ...branchIds, ...branchIds];
    const [rows] = await pool.execute(`SELECT ot.id orden_id,ot.venta_detalle_id,ot.sucursal_origen_id,ot.sucursal_taller_id,ot.estado estado_orden,
      DATE_FORMAT(ot.fecha_entrega,'%Y-%m-%d') fecha_entrega,vd.venta_id,vd.articulo_id,vd.tipo_articulo,vd.descripcion_snapshot,vd.sku_snapshot,
      vd.cantidad,vd.precio_unitario,vd.total_linea,vd.modalidad_mica,vd.presentacion_snapshot,a.categoria_id,v.folio,v.sucursal_id,
      DATE_FORMAT(v.fecha,'%Y-%m-%dT%H:%i:%s') fecha,
      DATE_FORMAT(v.fecha_entrega,'%Y-%m-%d') entrega_venta,v.paciente_nombre,v.paciente_telefono,v.paciente_direccion,v.paciente_edad,v.vendedor,
      v.total,(SELECT COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE -p.monto END),0) FROM venta_pagos p WHERE p.venta_id=v.id) pagado,
      EXISTS(SELECT 1 FROM rutas r JOIN ruta_detalles rd ON rd.ruta_id=r.id WHERE r.tipo='Envío RX a Taller Matriz'
        AND r.estatus='RECIBIDA' AND rd.folio_referencia=v.folio AND COALESCE(rd.sucursal_referencia_id,r.origen_id)=v.sucursal_id) recibida_ruta_matriz,
      EXISTS(SELECT 1 FROM rutas r JOIN ruta_detalles rd ON rd.ruta_id=r.id WHERE r.tipo='Retorno Trabajo Terminado'
        AND r.estatus='RECIBIDA' AND rd.folio_referencia=v.folio AND COALESCE(rd.sucursal_referencia_id,r.destino_id)=v.sucursal_id) recibida_ruta_sucursal,
      v.estado_taller,v.estado_ruta,v.requiere_flujo_taller,s.nombre sucursal_nombre,rx.tipo_armazon,
      rx.od_esfera,rx.od_cilindro,rx.od_eje,rx.od_adicion,rx.od_ao,rx.od_di,rx.oi_esfera,rx.oi_cilindro,rx.oi_eje,rx.oi_adicion,rx.oi_ao,rx.oi_di
      FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id JOIN articulos a ON a.id=vd.articulo_id JOIN ventas v ON v.id=vd.venta_id
      JOIN sucursales s ON s.id=ot.sucursal_origen_id LEFT JOIN venta_detalle_recetas rx ON rx.venta_detalle_id=vd.id
      WHERE v.estado<>'CANCELADA' AND (a.tipo='MICA' OR (a.tipo='PRODUCTO' AND a.categoria_id='3')) ${salesFilter} ORDER BY ot.fecha_creacion DESC,ot.id DESC LIMIT 1500`, params);
    const saleIds = [...new Set(rows.map(row => row.venta_id))];
    const itemsBySale = new Map();
    if (saleIds.length) {
      const marks = saleIds.map(() => '?').join(',');
      const [items] = await pool.execute(`SELECT vd.id,vd.venta_id,vd.articulo_id,vd.tipo_articulo,vd.sku_snapshot,
        vd.descripcion_snapshot,vd.cantidad,vd.precio_unitario,vd.total_linea,vd.modalidad_mica,vd.presentacion_snapshot,
        a.tipo AS articulo_tipo,a.categoria_id,rx.tipo_armazon,rx.od_esfera,rx.od_cilindro,rx.od_eje,rx.od_adicion,rx.od_ao,rx.od_di,
        rx.oi_esfera,rx.oi_cilindro,rx.oi_eje,rx.oi_adicion,rx.oi_ao,rx.oi_di
        FROM venta_detalles vd LEFT JOIN articulos a ON a.id=vd.articulo_id LEFT JOIN venta_detalle_recetas rx ON rx.venta_detalle_id=vd.id
        WHERE vd.venta_id IN (${marks}) ORDER BY vd.id`, saleIds);
      for (const item of items) {
        const list = itemsBySale.get(String(item.venta_id)) || [];
        const admiteGraduacion=item.articulo_tipo==='MICA'||(item.articulo_tipo==='PRODUCTO'&&String(item.categoria_id||'')==='3');
        const tieneGraduacion=[item.od_esfera,item.od_cilindro,item.od_eje,item.od_adicion,item.od_ao,item.od_di,item.oi_esfera,item.oi_cilindro,item.oi_eje,item.oi_adicion,item.oi_ao,item.oi_di].some(value=>value!==null&&value!==undefined&&String(value).trim()!==''&&String(value).trim()!=='-');
        list.push({ id: String(item.articulo_id || item.id), ventaDetalleId: String(item.id),
          articuloId: item.articulo_id ? String(item.articulo_id) : null, tipo: item.tipo_articulo,
          nombre: item.descripcion_snapshot, descripcion: item.descripcion_snapshot, sku: item.sku_snapshot || '',
          cantidad: Number(item.cantidad), precio: Number(item.precio_unitario), total: Number(item.total_linea),
          modalidadInicial: item.modalidad_mica || '', presentacion: item.presentacion_snapshot || '',
          categoriaId:item.categoria_id==null?'':String(item.categoria_id),tipoArmazonVenta: admiteGraduacion?(item.tipo_armazon || null):null,
          rx: admiteGraduacion&&tieneGraduacion ? { tipoArmazon: item.tipo_armazon || '',
            od: { esf: item.od_esfera, cil: item.od_cilindro, eje: item.od_eje, add: item.od_adicion, ao: item.od_ao, di: item.od_di },
            oi: { esf: item.oi_esfera, cil: item.oi_cilindro, eje: item.oi_eje, add: item.oi_adicion, ao: item.oi_ao, di: item.oi_di } } : null });
        itemsBySale.set(String(item.venta_id), list);
      }
    }
    const ids = rows.map(row => row.orden_id);
    const eventMap = new Map();
    if (ids.length) {
      const [events] = await pool.execute(`SELECT e.orden_taller_id,e.estado,e.titulo,e.detalle,e.fecha,u.usuario
        FROM taller_eventos e LEFT JOIN usuarios u ON u.id=e.usuario_id
        WHERE e.orden_taller_id IN (${ids.map(() => '?').join(',')}) ORDER BY e.fecha,e.id`, ids);
      for (const event of events) {
        const items = eventMap.get(String(event.orden_taller_id)) || [];
        items.push({ fechaHora: event.fecha, fecha: event.fecha, titulo: event.titulo, descripcion: event.titulo,
          quien: event.usuario || '', usuario: event.usuario || '', extra: event.detalle || '', detalle: event.detalle || '' });
        eventMap.set(String(event.orden_taller_id), items);
      }
    }
    const stateRank = state => ({ 'Pendiente': 1, 'En espera de envío a Matriz': 2, 'Aceptada en Matriz': 3,
      'En Taller': 4, 'En Espera': 5, 'Listo para Entrega': 5, 'Entregado': 6 })[state] || 0;
    const ordersBySale = new Map();
    for (const row of rows) {
      const key = String(row.venta_id);
      let order = ordersBySale.get(key);
      if (!order) {
        order = { id: String(row.orden_id), ordenIds: [], ventaId: key,
          ordenKey: `${row.sucursal_origen_id}::${row.folio}`, nota: row.folio, folio: row.folio,
          paciente: row.paciente_nombre || 'Cliente General', cliente: row.paciente_nombre || 'Cliente General',
          telefono: row.paciente_telefono || '', direccion: row.paciente_direccion || '', edad: row.paciente_edad || '',
          fecha: row.fecha, hora: row.fecha, fechaEntrega: row.fecha_entrega || row.entrega_venta || '',
          vendedor: row.vendedor || '', sucursalId: String(row.sucursal_origen_id), sucursalOrigenId: String(row.sucursal_origen_id),
          sucursalNombre: row.sucursal_nombre, sucursalTallerId: String(row.sucursal_taller_id),
          estado: row.estado_orden, estadoTaller: row.estado_orden,
          recibidoEnMatriz: Boolean(row.recibida_ruta_matriz) || String(row.sucursal_origen_id) === String(row.sucursal_taller_id),
          recibidoEnSucursal: Boolean(row.recibida_ruta_sucursal), aceptadoEnMatriz: false,
          tallerTerminado: false, saldoPendiente: Math.max(0,Number(row.total)-Number(row.pagado)), items: itemsBySale.get(key) || [], historialEventos: [] };
        ordersBySale.set(key, order);
      }
      order.ordenIds.push(String(row.orden_id));
      if (stateRank(row.estado_orden) > stateRank(order.estadoTaller)) {
        order.estado = row.estado_orden;
        order.estadoTaller = row.estado_orden;
        order.fechaEntrega = row.fecha_entrega || order.fechaEntrega;
      }
      order.recibidoEnMatriz ||= Boolean(row.recibida_ruta_matriz) || String(row.sucursal_origen_id) === String(row.sucursal_taller_id);
      order.recibidoEnSucursal ||= Boolean(row.recibida_ruta_sucursal);
      order.aceptadoEnMatriz ||= ['En Taller','En Espera','Listo para Entrega','Entregado'].includes(row.estado_orden);
      order.tallerTerminado ||= ['En Espera','Listo para Entrega','Entregado'].includes(row.estado_orden);
      for (const event of eventMap.get(String(row.orden_id)) || []) {
        const signature = [event.fecha, event.titulo, event.detalle].join('|');
        if (!order.historialEventos.some(existing => [existing.fecha, existing.titulo, existing.detalle].join('|') === signature)) order.historialEventos.push(event);
      }
    }
    const orders = [...ordersBySale.values()];
    for (const order of orders) {
      order.aceptacionTallerRegistrada = order.historialEventos.some(event => event.titulo === 'Orden aceptada en Taller');
    }
    const branchMarks = branchIds.map(() => '?').join(',');
    const [routes] = await pool.execute(`SELECT DISTINCT r.id,r.folio,r.tipo,r.origen_id,r.destino_id,r.estatus,r.creada_en,
      rd.folio_referencia,rd.sucursal_referencia_id,rd.descripcion_snapshot,rd.cantidad
      FROM rutas r JOIN ruta_detalles rd ON rd.ruta_id=r.id
      ${req.authUser.acceso_global_sucursales ? '' : `WHERE r.origen_id IN (${branchMarks}) OR r.destino_id IN (${branchMarks})`}
      ORDER BY r.creada_en DESC LIMIT 1500`, req.authUser.acceso_global_sucursales ? [] : [...branchIds, ...branchIds]);
    const status = { BORRADOR: 'Preparando', EN_RUTA: 'En Ruta', RECIBIDA: 'Recibido', CANCELADA: 'Cancelada' };
    res.json({ ok: true, sucursales: branches.map(b => ({ ...b, id: String(b.id), esMatriz: Boolean(b.es_matriz) })), ordenes: orders,
      rutas: routes.map(row => ({ id: String(row.id), folio: row.folio, tipo: row.tipo,
        origenId: String(row.origen_id), destinoId: String(row.destino_id), estatus: status[row.estatus] || row.estatus,
        fechaCreacion: row.creada_en, items: [{ codigo: row.folio_referencia || '', folio: row.folio_referencia || '',
          sucursalId: String(row.sucursal_referencia_id || ''), descripcion: row.descripcion_snapshot || '', cantidad: Number(row.cantidad) }] })) });
  } catch (error) { next(error); }
});

router.post('/audit', async (req, res, next) => {
  const action = String(req.body?.accion || '').trim();
  const detail = String(req.body?.detalle || '').trim();
  const branchId = String(req.body?.sucursalId || '').trim();
  if (!action || action.length > 120 || !detail || detail.length > 4000 || !branchId)
    return res.status(400).json({ error: 'Acción, detalle y sucursal son obligatorios.' });
  try {
    const [branches] = req.authUser.acceso_global_sucursales
      ? await pool.execute("SELECT id FROM sucursales WHERE id=? AND estatus='Activa'", [branchId])
      : await pool.execute(`SELECT s.id FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
        WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [req.authUser.id, branchId]);
    if (!branches.length) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    await pool.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, action, detail]);
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});

router.patch('/:id/estado', async (req, res, next) => {
  const state = String(req.body?.estado || '');
  if (!['En Taller', 'En Espera', 'Entregado'].includes(state)) return res.status(400).json({ error: 'Estado de taller inválido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(`SELECT ot.id,ot.estado,ot.sucursal_origen_id,ot.sucursal_taller_id,vd.venta_id,v.folio,
      v.sucursal_id,v.total,v.estado_taller,
      (SELECT COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE -p.monto END),0) FROM venta_pagos p WHERE p.venta_id=v.id) pagado,
      EXISTS(SELECT 1 FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
        WHERE rd.folio_referencia=v.folio AND COALESCE(rd.sucursal_referencia_id,r.origen_id)=v.sucursal_id
          AND r.tipo='Envío RX a Taller Matriz' AND r.estatus='RECIBIDA') AS recibida_ruta
      ,EXISTS(SELECT 1 FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
        WHERE rd.folio_referencia=v.folio AND COALESCE(rd.sucursal_referencia_id,r.destino_id)=v.sucursal_id
          AND r.tipo='Retorno Trabajo Terminado' AND r.estatus='RECIBIDA') AS recibida_sucursal
      FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id JOIN ventas v ON v.id=vd.venta_id
      WHERE ot.id=? AND v.estado<>'CANCELADA' FOR UPDATE`, [req.params.id]);
    const order = rows[0];
    if (!order) { await connection.rollback(); return res.status(404).json({ error: 'No se encontró la orden.' }); }
    const [saleOrders] = await connection.execute('SELECT ot.id,ot.estado FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id WHERE vd.venta_id=? FOR UPDATE', [order.venta_id]);
    const priorStates = saleOrders.map(row => row.estado);
    const global = Boolean(req.authUser.acceso_global_sucursales);
    const [assigned] = global ? [[]] : await connection.execute('SELECT sucursal_id FROM usuarios_sucursales WHERE usuario_id=?', [req.authUser.id]);
    const allowed = id => global || assigned.some(branch => String(branch.sucursal_id) === String(id));
    if (state === 'En Taller' && (!allowed(order.sucursal_taller_id) || priorStates.some(s => ['En Espera','Entregado'].includes(s)) || (String(order.sucursal_origen_id) !== String(order.sucursal_taller_id) && !order.recibida_ruta))) throw Object.assign(new Error('La orden debe recibirse en Matriz mediante su ruta y no estar terminada antes de aceptarla.'), { statusCode: 409 });
    if (state === 'En Espera' && (!allowed(order.sucursal_taller_id) || priorStates.some(s => !['Aceptada en Matriz','En Taller','En Espera'].includes(s)))) throw Object.assign(new Error('La orden debe estar aceptada en taller antes de marcarse como terminada.'), { statusCode: 409 });
    if (state === 'Entregado') {
      if (!allowed(order.sucursal_origen_id) || priorStates.some(s => !['En Espera','Entregado'].includes(s))) throw Object.assign(new Error('La orden debe estar terminada antes de entregarla.'), { statusCode: 409 });
      const saldoPendiente = Math.max(0,Number(order.total)-Number(order.pagado||0));
      if (saldoPendiente > 0.009) throw Object.assign(new Error(`No se puede entregar: la venta tiene saldo pendiente de $${saldoPendiente.toFixed(2)}.`), { statusCode: 409 });
      if (String(order.sucursal_origen_id) !== String(order.sucursal_taller_id) && !order.recibida_sucursal)
        throw Object.assign(new Error('La ruta de regreso debe recibirse en la sucursal antes de entregar el trabajo.'), { statusCode: 409 });
    }
    const orderIds = saleOrders.map(row => row.id);
    if (!orderIds.length) throw Object.assign(new Error('La orden no tiene partidas de taller.'), { statusCode: 409 });
    const saleWorkshopState = state === 'En Espera'
      ? (String(order.sucursal_origen_id) === String(order.sucursal_taller_id) ? 'Pendiente de entrega' : 'Terminado · En espera de envío a sucursal')
      : state;
    if (state === 'En Espera' && order.estado_taller === saleWorkshopState && priorStates.every(previousState => previousState === state)) {
      await connection.commit();
      return res.json({ ok: true, estado: state });
    }
    const marks = orderIds.map(() => '?').join(',');
    const deliveryDateUpdate = state === 'Entregado' ? ',fecha_entrega=CURRENT_DATE' : '';
    await connection.execute(`UPDATE ordenes_taller SET estado=?${deliveryDateUpdate} WHERE id IN (${marks})`, [state, ...orderIds]);
    await connection.execute('UPDATE ventas SET estado_taller=? WHERE id=?', [saleWorkshopState, order.venta_id]);
    const title = state === 'En Espera' ? 'Trabajo terminado en Taller' : state === 'Entregado' ? 'Orden entregada en Sucursal' : 'Orden aceptada en Taller';
    for (const saleOrder of saleOrders) {
      await connection.execute('INSERT INTO taller_eventos (orden_taller_id,usuario_id,estado,titulo,detalle) VALUES (?,?,?,?,?)',
        [saleOrder.id, req.authUser.id, state, title, `Cambio de estado de ${saleOrder.estado} a ${state}.`]);
    }
    const branchId = state === 'Entregado' ? order.sucursal_origen_id : order.sucursal_taller_id;
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, title, `Orden ${order.folio}: ${state}.`]);
    await connection.commit();
    res.json({ ok: true, estado: state });
  } catch (error) {
    await connection.rollback();
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  } finally { connection.release(); }
});

module.exports = router;
