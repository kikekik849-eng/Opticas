const crypto = require('node:crypto');
const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('rutas.html'));
router.use(async (_req,res,next)=>{
  try{
    const [columns]=await pool.execute(`SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='rutas' AND COLUMN_NAME IN ('despachada_por','recibida_por'))
        OR (TABLE_NAME='ruta_detalles' AND COLUMN_NAME IN ('tipo_item','sucursal_referencia_id')))`);
    const [table]=await pool.execute("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ruta_eventos' LIMIT 1");
    if(columns.length<4||!table.length)return res.status(503).json({error:'Falta aplicar server/migrations/009_rutas_operativas.sql para habilitar la persistencia relacional de rutas.'});
    next();
  }catch(error){next(error);}
});

const statuses = { BORRADOR: 'Preparando', EN_RUTA: 'En Ruta', RECIBIDA: 'Recibido', CANCELADA: 'Cancelada' };
const statusCodes = { 'Preparando': 'BORRADOR', 'En Ruta': 'EN_RUTA', 'Recibido': 'RECIBIDA', 'Cancelada': 'CANCELADA' };

async function branchAccess(conn, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await conn.execute("SELECT id,nombre FROM sucursales WHERE id=? AND estatus='Activa'", [branchId])
    : await conn.execute(`SELECT s.id,s.nombre FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
       WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [user.id, branchId]);
  return rows[0] || null;
}

async function activeBranch(conn, branchId) {
  const [rows]=await conn.execute("SELECT id,nombre FROM sucursales WHERE id=? AND estatus='Activa'",[branchId]);
  return rows[0]||null;
}

router.get('/branches', async (req,res,next)=>{
  try{
    const [rows]=await pool.execute("SELECT id,clave,nombre,estatus,es_matriz FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre");
    res.json({ok:true,sucursales:rows.map(s=>({id:s.id,clave:s.clave,nombre:s.nombre,estatus:s.estatus,esMatriz:Boolean(s.es_matriz)}))});
  }catch(error){next(error);}
});

function mapRoute(row, items, events) {
  return {
    id: String(row.id), folio: row.folio, tipo: row.tipo,
    origenId: row.origen_id, origenNombre: row.origen_nombre,
    destinoId: row.destino_id, destinoNombre: row.destino_nombre,
    mensajero: row.mensajero || '', prioridad: row.prioridad || '',
    estatus: statuses[row.estatus] || 'Preparando', notas: row.notas || '',
    moverInventario: Boolean(row.mover_inventario), fechaCreacion: row.fecha_creacion,
    fechaCreacionISO: row.fecha_creacion_iso, creadoPor: row.creado_por_usuario || '',
    fechaDespacho: row.despachada_en || null, despachadoPor: row.despachado_por_usuario || '',
    fechaRecepcion: row.recibida_en || null, fechaRecepcionISO: row.recibida_en || null,
    recibidoPor: row.recibido_por_usuario || '',
    fechaRecepcionMatriz: row.tipo==='Envío RX a Taller Matriz'?row.recibida_en:null,
    recibidoMatrizPor: row.tipo==='Envío RX a Taller Matriz'?(row.recibido_por_usuario||''): '',
    fechaRecepcionSucursal: row.tipo==='Retorno Trabajo Terminado'?row.recibida_en:null,
    recibidoSucursalPor: row.tipo==='Retorno Trabajo Terminado'?(row.recibido_por_usuario||''): '',
    items: items.get(String(row.id)) || [],
    historialEventos: events.get(String(row.id)) || []
  };
}

router.get('/', async (req, res, next) => {
  try {
    const [routes] = req.authUser.acceso_global_sucursales
      ? await pool.execute(`SELECT r.*,o.nombre origen_nombre,d.nombre destino_nombre,
          DATE_FORMAT(r.creada_en,'%d/%m/%Y %H:%i') fecha_creacion,
          DATE_FORMAT(r.creada_en,'%Y-%m-%dT%H:%i:%s') fecha_creacion_iso,
          uc.usuario creado_por_usuario,ud.usuario despachado_por_usuario,ur.usuario recibido_por_usuario
        FROM rutas r JOIN sucursales o ON o.id=r.origen_id JOIN sucursales d ON d.id=r.destino_id
        LEFT JOIN usuarios uc ON uc.id=r.creada_por LEFT JOIN usuarios ud ON ud.id=r.despachada_por
        LEFT JOIN usuarios ur ON ur.id=r.recibida_por ORDER BY r.creada_en DESC,r.id DESC LIMIT 1000`)
      : await pool.execute(`SELECT DISTINCT r.*,o.nombre origen_nombre,d.nombre destino_nombre,
          DATE_FORMAT(r.creada_en,'%d/%m/%Y %H:%i') fecha_creacion,
          DATE_FORMAT(r.creada_en,'%Y-%m-%dT%H:%i:%s') fecha_creacion_iso,
          uc.usuario creado_por_usuario,ud.usuario despachado_por_usuario,ur.usuario recibido_por_usuario
        FROM rutas r JOIN sucursales o ON o.id=r.origen_id JOIN sucursales d ON d.id=r.destino_id
        JOIN usuarios_sucursales us ON us.usuario_id=? AND us.sucursal_id IN (r.origen_id,r.destino_id)
        LEFT JOIN usuarios uc ON uc.id=r.creada_por LEFT JOIN usuarios ud ON ud.id=r.despachada_por
        LEFT JOIN usuarios ur ON ur.id=r.recibida_por ORDER BY r.creada_en DESC,r.id DESC LIMIT 1000`, [req.authUser.id]);
    const ids = routes.map(x => x.id);
    const itemMap = new Map(), eventMap = new Map();
    if (ids.length) {
      const q = ids.map(() => '?').join(',');
      const [items] = await pool.execute(`SELECT rd.*,a.sku,a.nombre articulo_nombre
        FROM ruta_detalles rd LEFT JOIN articulos a ON a.id=rd.articulo_id
        WHERE rd.ruta_id IN (${q}) ORDER BY rd.id`, ids);
      for (const row of items) {
        const list = itemMap.get(String(row.ruta_id)) || [];
        list.push({ id: String(row.id), codigo: row.folio_referencia || row.sku || '',
          articuloId: row.articulo_id ? String(row.articulo_id) : null, lote: row.lote || '',
          sucursalId: row.sucursal_referencia_id || '', descripcion: row.descripcion_snapshot || row.articulo_nombre || '',
          cantidad: Number(row.cantidad), tipo: row.tipo_item || 'Manual' });
        itemMap.set(String(row.ruta_id), list);
      }
      const [events] = await pool.execute(`SELECT re.*,u.usuario FROM ruta_eventos re
        LEFT JOIN usuarios u ON u.id=re.usuario_id WHERE re.ruta_id IN (${q}) ORDER BY re.fecha,re.id`, ids);
      for (const event of events) {
        const list = eventMap.get(String(event.ruta_id)) || [];
        list.push({ fecha: event.fecha, titulo: event.titulo, detalle: event.detalle || '',
          quien: event.usuario || '', estado: statuses[event.estatus_nuevo] || event.estatus_nuevo });
        eventMap.set(String(event.ruta_id), list);
      }
    }
    res.json({ ok: true, rutas: routes.map(row => mapRoute(row, itemMap, eventMap)) });
  } catch (error) { next(error); }
});

router.get('/sales', async (req, res, next) => {
  try {
    const [rows] = req.authUser.acceso_global_sucursales
      ? await pool.execute(`SELECT v.id,v.folio,v.sucursal_id,s.nombre sucursal_nombre,v.fecha,v.paciente_nombre,
          v.paciente_telefono,v.estado,v.estado_taller,v.estado_ruta,v.requiere_flujo_taller,
          COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE -p.monto END),0) pagado
        FROM ventas v JOIN sucursales s ON s.id=v.sucursal_id LEFT JOIN venta_pagos p ON p.venta_id=v.id
        WHERE v.estado<>'CANCELADA' GROUP BY v.id,s.nombre ORDER BY v.fecha DESC LIMIT 1000`)
      : await pool.execute(`SELECT DISTINCT v.id,v.folio,v.sucursal_id,s.nombre sucursal_nombre,v.fecha,v.paciente_nombre,
          v.paciente_telefono,v.estado,v.estado_taller,v.estado_ruta,v.requiere_flujo_taller,
          COALESCE(SUM(CASE WHEN p.tipo='PAGO' THEN p.monto ELSE -p.monto END),0) pagado
        FROM ventas v JOIN sucursales s ON s.id=v.sucursal_id JOIN usuarios_sucursales us ON us.sucursal_id=v.sucursal_id AND us.usuario_id=?
        LEFT JOIN venta_pagos p ON p.venta_id=v.id WHERE v.estado<>'CANCELADA'
          AND (us.sucursal_id=v.sucursal_id OR EXISTS (SELECT 1 FROM ruta_detalles rd JOIN rutas r ON r.id=rd.ruta_id
            JOIN usuarios_sucursales urs ON urs.usuario_id=? AND urs.sucursal_id IN (r.origen_id,r.destino_id)
            WHERE rd.folio_referencia=v.folio))
        GROUP BY v.id,s.nombre ORDER BY v.fecha DESC LIMIT 1000`, [req.authUser.id,req.authUser.id]);
    const ids = rows.map(x => x.id); let items = [];
    if (ids.length) [items] = await pool.execute(`SELECT vd.venta_id,vd.articulo_id,vd.tipo_articulo,
      vd.descripcion_snapshot,vd.cantidad,vd.total_linea FROM venta_detalles vd WHERE vd.venta_id IN (${ids.map(()=>'?').join(',')}) ORDER BY vd.id`, ids);
    const details = new Map();
    for (const item of items) { const a=details.get(String(item.venta_id))||[]; a.push({id:String(item.articulo_id||''),articuloId:item.articulo_id?String(item.articulo_id):null,tipo:item.tipo_articulo||'',nombre:item.descripcion_snapshot,cantidad:Number(item.cantidad),total:Number(item.total_linea)}); details.set(String(item.venta_id),a); }
    res.json({ok:true,ventas:rows.map(v=>({id:String(v.id),folio:v.folio,nota:v.folio,sucursalId:v.sucursal_id,sucursalNombre:v.sucursal_nombre,
      fecha:v.fecha,paciente:v.paciente_nombre||'Público General',cliente:v.paciente_nombre||'Público General',telefono:v.paciente_telefono||'',
      estado:v.estadoTaller||v.estado_taller||'',estadoTaller:v.estado_taller||'',estadoRuta:v.estado_ruta||'',
      requiereFlujoTaller:Boolean(v.requiere_flujo_taller),tallerTerminado:/terminad|listo para entrega/i.test(v.estado_taller||''),
      saldoPendiente:Math.max(0,0),pagado:Number(v.pagado),items:details.get(String(v.id))||[]}))});
  } catch(error){next(error);}
});

router.post('/', async (req, res, next) => {
  const body=req.body||{}; const type=String(body.tipo||'').trim();
  const origin=String(body.origenId||'').trim(); const destination=String(body.destinoId||'').trim();
  const messenger=String(body.mensajero||'').trim(); const priority=String(body.prioridad||'').trim();
  const status=statusCodes[body.estatus]||'BORRADOR'; const items=Array.isArray(body.items)?body.items:[];
  const moveInventory=Boolean(body.moverInventario);
  if(!type||type.length>120||!origin||!destination||origin===destination||messenger.length>120||!items.length||items.length>200||!['BORRADOR','EN_RUTA'].includes(status)|| (moveInventory&&type!=='Traspaso de Inventario'))
    return res.status(400).json({error:'Revisa tipo, sucursales, mensajero y partidas de la ruta.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const o=await branchAccess(connection,req.authUser,origin),d=await activeBranch(connection,destination);
    if(!o||!d)throw Object.assign(new Error('No tienes acceso a la sucursal origen o la sucursal destino no está activa.'),{statusCode:403});
    const clean=[];
    for(const it of items){
      const qty=Number(it.cantidad),articleId=it.articuloId?Number(it.articuloId):null;
      const code=String(it.codigo||'').trim().slice(0,120),description=String(it.descripcion||'').trim().slice(0,255),itemType=String(it.tipo||'Manual').slice(0,40);
      const branch=String(it.sucursalId||origin);
      if(!Number.isFinite(qty)||qty<=0||qty>999999||!description||!['Producto','Trabajo RX','Manual'].includes(itemType)||!await activeBranch(connection,branch))
        throw Object.assign(new Error('Una partida tiene cantidad, tipo o sucursal de referencia inválidos.'),{statusCode:400});
      if(moveInventory&&itemType==='Producto'&&(!Number.isSafeInteger(articleId)||articleId<=0))
        throw Object.assign(new Error('Cada producto del traspaso debe estar vinculado a un artículo del catálogo.'),{statusCode:400});
      clean.push({qty,articleId,code,description,itemType,branch,lote:String(it.lote||'').trim().slice(0,100)});
    }
    const folio=`RUT-${new Date().toISOString().replace(/[-:T.Z]/g,'').slice(0,14)}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const [created]=await connection.execute(`INSERT INTO rutas (folio,tipo,origen_id,destino_id,mensajero,prioridad,estatus,notas,mover_inventario,creada_por,despachada_en,despachada_por)
      VALUES (?,?,?,?,?,?,?,?,?,?,IF(?='EN_RUTA',NOW(),NULL),IF(?='EN_RUTA',?,NULL))`,
      [folio,type,origin,destination,messenger||null,priority||null,status,String(body.notas||'').trim()||null,moveInventory?1:0,req.authUser.id,status,status,req.authUser.id]);
    for(const it of clean) await connection.execute(`INSERT INTO ruta_detalles (ruta_id,articulo_id,folio_referencia,tipo_item,sucursal_referencia_id,descripcion_snapshot,cantidad,lote)
      VALUES (?,?,?,?,?,?,?,?)`,[created.insertId,it.articleId,it.code||null,it.itemType,it.branch,it.description,it.qty,it.lote]);
    if(status==='EN_RUTA'){
      const [routeRows]=await connection.execute('SELECT * FROM rutas WHERE id=?',[created.insertId]);
      await updateSalesAndWorkshop(connection,routeRows[0],clean.map(it=>({folio_referencia:it.code,sucursal_referencia_id:it.branch,tipo_item:it.itemType})),status,req.authUser.id);
    }
    const eventTitle=status==='EN_RUTA'?'Ruta despachada':'Ruta creada';
    await connection.execute('INSERT INTO ruta_eventos (ruta_id,usuario_id,estatus_anterior,estatus_nuevo,titulo,detalle) VALUES (?,?,NULL,?,?,?)',
      [created.insertId,req.authUser.id,status,eventTitle,`Ruta ${folio} creada; ${clean.length} partidas.`]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [origin,req.authUser.id,'Ruta creada',`${folio}: ${o.nombre} -> ${d.nombre}; ${type}.`]);
    await connection.commit();
    const [rows]=await pool.execute(`SELECT r.*,o.nombre origen_nombre,d.nombre destino_nombre,
      DATE_FORMAT(r.creada_en,'%d/%m/%Y %H:%i') fecha_creacion,DATE_FORMAT(r.creada_en,'%Y-%m-%dT%H:%i:%s') fecha_creacion_iso,
      u.usuario creado_por_usuario,u.usuario despachado_por_usuario,'' recibido_por_usuario FROM rutas r
      JOIN sucursales o ON o.id=r.origen_id JOIN sucursales d ON d.id=r.destino_id LEFT JOIN usuarios u ON u.id=r.creada_por WHERE r.id=?`,[created.insertId]);
    const itemMap=new Map([[String(created.insertId),clean.map(it=>({codigo:it.code,articuloId:it.articleId?String(it.articleId):null,lote:it.lote,sucursalId:it.branch,descripcion:it.description,cantidad:it.qty,tipo:it.itemType}))]]);
    res.status(201).json({ok:true,ruta:mapRoute(rows[0],itemMap,new Map())});
  }catch(error){await connection.rollback();if(error.statusCode)return res.status(error.statusCode).json({error:error.message});next(error);}finally{connection.release();}
});

async function updateSalesAndWorkshop(connection, route, details, state, userId) {
  for(const detail of details){
    if(!detail.folio_referencia)continue;
    const [sales]=await connection.execute('SELECT id,estado_taller FROM ventas WHERE folio=? AND sucursal_id=? AND estado<>\'CANCELADA\' FOR UPDATE',[detail.folio_referencia,detail.sucursal_referencia_id||route.origen_id]);
    for(const sale of sales){
      if(route.tipo==='Envío RX a Taller Matriz'&&state==='RECIBIDA'){
        await connection.execute("UPDATE ventas SET estado_ruta='RECIBIDO_EN_MATRIZ',estado_taller='En Taller' WHERE id=?",[sale.id]);
        const [orders]=await connection.execute('SELECT ot.id FROM ordenes_taller ot JOIN venta_detalles vd ON vd.id=ot.venta_detalle_id WHERE vd.venta_id=? FOR UPDATE',[sale.id]);
        for(const order of orders){await connection.execute("UPDATE ordenes_taller SET estado='En Taller' WHERE id=?",[order.id]);await connection.execute("INSERT INTO taller_eventos (orden_taller_id,usuario_id,estado,titulo,detalle) VALUES (?,?,?,'Recepción en Matriz',?)",[order.id,userId,'En Taller',`Recibido mediante ruta ${route.folio}.`]);}
      } else if(route.tipo==='Retorno Trabajo Terminado'&&state==='RECIBIDA'){
        await connection.execute("UPDATE ventas SET estado_ruta='RECIBIDO_EN_SUCURSAL',estado_taller=IF(estado_taller='Entregado','Entregado','Listo para Entrega') WHERE id=?",[sale.id]);
      } else if(state==='EN_RUTA') await connection.execute('UPDATE ventas SET estado_ruta=? WHERE id=?',[route.tipo==='Envío RX a Taller Matriz'?'EN_RUTA_A_MATRIZ':route.tipo==='Retorno Trabajo Terminado'?'EN_RUTA_A_SUCURSAL':'EN_RUTA',sale.id]);
      else if(state==='CANCELADA') await connection.execute("UPDATE ventas SET estado_ruta='ESPERA_DE_RUTA' WHERE id=?",[sale.id]);
    }
  }
}

async function transferStock(connection, route, details, userId) {
  const products=details.filter(x=>x.tipo_item==='Producto'&&x.articulo_id);
  if(!route.mover_inventario||route.tipo!=='Traspaso de Inventario'||!products.length)return;
  const [movement]=await connection.execute(`INSERT INTO movimientos_inventario (tipo,estado,sucursal_origen_id,sucursal_destino_id,ruta_id,usuario_id,motivo,referencia)
    VALUES ('TRASPASO','CONFIRMADO',?,?,?,?,?,?)`,[route.origen_id,route.destino_id,route.id,userId,`Recepción de ruta ${route.folio}`,route.folio]);
  for(const item of products){
    let lots;
    if(item.lote){[lots]=await connection.execute('SELECT id,lote,cantidad,costo_promedio,fecha_caducidad FROM existencias WHERE sucursal_id=? AND articulo_id=? AND lote=? AND cantidad>0 FOR UPDATE',[route.origen_id,item.articulo_id,item.lote]);}
    else [lots]=await connection.execute('SELECT id,lote,cantidad,costo_promedio,fecha_caducidad FROM existencias WHERE sucursal_id=? AND articulo_id=? AND cantidad>0 ORDER BY fecha_caducidad IS NULL,fecha_caducidad,id FOR UPDATE',[route.origen_id,item.articulo_id]);
    let remaining=Number(item.cantidad);
    for(const lot of lots){if(remaining<=0)break;const take=Math.min(remaining,Number(lot.cantidad));
      await connection.execute('UPDATE existencias SET cantidad=cantidad-? WHERE id=?',[take,lot.id]);
      const [dest]=await connection.execute('SELECT id,cantidad,costo_promedio FROM existencias WHERE sucursal_id=? AND articulo_id=? AND lote=? FOR UPDATE',[route.destino_id,item.articulo_id,lot.lote]);
      if(dest.length){const newQty=Number(dest[0].cantidad)+take;const newCost=newQty?((Number(dest[0].cantidad)*Number(dest[0].costo_promedio)+take*Number(lot.costo_promedio))/newQty):Number(lot.costo_promedio);await connection.execute('UPDATE existencias SET cantidad=?,costo_promedio=?,fecha_caducidad=COALESCE(fecha_caducidad,?) WHERE id=?',[newQty,newCost,lot.fecha_caducidad,dest[0].id]);}
      else await connection.execute('INSERT INTO existencias (sucursal_id,articulo_id,lote,fecha_caducidad,cantidad,costo_promedio) VALUES (?,?,?,?,?,?)',[route.destino_id,item.articulo_id,lot.lote,lot.fecha_caducidad,take,lot.costo_promedio]);
      await connection.execute('INSERT INTO movimientos_inventario_detalles (movimiento_id,sucursal_id,articulo_id,lote,cantidad_cambio,costo_unitario) VALUES (?,?,?,?,?,?),(?,?,?,?,?,?)',
        [movement.insertId,route.origen_id,item.articulo_id,lot.lote,-take,lot.costo_promedio,movement.insertId,route.destino_id,item.articulo_id,lot.lote,take,lot.costo_promedio]);
      remaining-=take;
    }
    if(remaining>0)throw Object.assign(new Error(`Existencia insuficiente para transferir ${item.descripcion}.`),{statusCode:409});
  }
}

async function mayReceive(connection,user,branchId){
  if(user.acceso_global_sucursales)return Boolean(await branchAccess(connection,user,branchId));
  const [rows]=await connection.execute(`SELECT 1 FROM usuarios u JOIN roles r ON r.id=u.rol_id
    JOIN usuarios_sucursales us ON us.usuario_id=u.id
    WHERE u.id=? AND us.sucursal_id=? AND (LOWER(r.nombre) LIKE '%encargado%' OR LOWER(r.nombre) LIKE '%gerente%'
      OR LOWER(r.nombre) LIKE '%jefe%' OR LOWER(r.nombre) LIKE '%supervisor%' OR LOWER(r.nombre) LIKE '%administrador%') LIMIT 1`,[user.id,branchId]);
  return rows.length>0;
}

router.patch('/:id/status', async (req,res,next)=>{
  const id=Number(req.params.id),newState=statusCodes[req.body?.estatus];
  if(!Number.isSafeInteger(id)||id<=0||!['EN_RUTA','RECIBIDA','CANCELADA'].includes(newState))return res.status(400).json({error:'La ruta o su estado no son válidos.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const [rows]=await connection.execute('SELECT * FROM rutas WHERE id=? FOR UPDATE',[id]);const route=rows[0];
    if(!route){await connection.rollback();return res.status(404).json({error:'No se encontró la ruta.'});}
    const branch=newState==='RECIBIDA'?route.destino_id:route.origen_id;
    if(!(await branchAccess(connection,req.authUser,branch)) || (newState==='RECIBIDA'&&!(await mayReceive(connection,req.authUser,branch)))){await connection.rollback();return res.status(403).json({error:'No tienes permiso para realizar este movimiento en la sucursal destino.'});}
    const valid=(newState==='EN_RUTA'&&route.estatus==='BORRADOR')||(newState==='RECIBIDA'&&route.estatus==='EN_RUTA')||(newState==='CANCELADA'&&route.estatus==='BORRADOR');
    if(!valid){await connection.rollback();return res.status(409).json({error:'La ruta ya no permite este cambio de estado.'});}
    if(newState==='RECIBIDA'){
      const [details]=await connection.execute('SELECT * FROM ruta_detalles WHERE ruta_id=? ORDER BY id',[id]);
      await transferStock(connection,route,details,req.authUser.id);await updateSalesAndWorkshop(connection,route,details,newState,req.authUser.id);
    }
    if(newState==='CANCELADA'){
      const [details]=await connection.execute('SELECT * FROM ruta_detalles WHERE ruta_id=? ORDER BY id',[id]);
      await updateSalesAndWorkshop(connection,route,details,newState,req.authUser.id);
    }
    const previous=route.estatus;
    await connection.execute(`UPDATE rutas SET estatus=?,despachada_en=IF(?='EN_RUTA',NOW(),despachada_en),despachada_por=IF(?='EN_RUTA',?,despachada_por),
      recibida_en=IF(?='RECIBIDA',NOW(),recibida_en),recibida_por=IF(?='RECIBIDA',?,recibida_por) WHERE id=?`,
      [newState,newState,newState,req.authUser.id,newState,newState,req.authUser.id,id]);
    await connection.execute('INSERT INTO ruta_eventos (ruta_id,usuario_id,estatus_anterior,estatus_nuevo,titulo,detalle) VALUES (?,?,?,?,?,?)',
      [id,req.authUser.id,previous,newState,newState==='EN_RUTA'?'Ruta despachada':newState==='RECIBIDA'?'Ruta recibida':'Ruta cancelada',null]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branch,req.authUser.id,newState==='EN_RUTA'?'Ruta despachada':newState==='RECIBIDA'?'Ruta recibida':'Ruta cancelada',`${route.folio}: ${statuses[previous]} -> ${statuses[newState]}.`]);
    await connection.commit();res.json({ok:true,estatus:statuses[newState]});
  }catch(error){await connection.rollback();if(error.statusCode)return res.status(error.statusCode).json({error:error.message});next(error);}finally{connection.release();}
});

module.exports=router;
