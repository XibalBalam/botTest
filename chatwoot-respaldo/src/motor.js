// Respaldo de Chatwoot · motor.js
import { EMERGENCIA, TAREA_REENGANCHE, ahora, ajustarSaludo, b64, cw, cwBase, dec, descifrar, esEmergencia, esperaParaMensaje, esquema, fichaCompleta, fueraDeHorario, horaLocal, norm, pulirTexto, registrar, revisarRespuesta, saludoHora, textoDe } from "./base.js";
import { duracion } from "./extra.js";
import { avisar, llamar, preguntarIA } from "./ia.js";

// ───────────────────────── motor (cada minuto) ─────────────────────────
export const NOTA_PROPIA = /^(🤖 \[Ensayo\]|⚠️ (PRIORIDAD|URGENTE):)/;
export function transcribir(mensajes, u) {
  return mensajes.filter((m) => m.message_type !== 2 && !(m.private && NOTA_PROPIA.test(m.content || ""))).slice(-40).map((m) => {
    if (m.private) return `NOTA INTERNA (el cliente no la ve): ${(m.content || "").slice(0, 600)}`;
    const quien = m.message_type === 0 ? "CLIENTE" : (m.sender_type === "User" || m.sender?.type === "user") ? (m.sender?.id === u.cw_user_id ? u.nombre : "Agente") : "Bot";
    const adj = (m.attachments || []).map((a) => `[${(a.file_type || "archivo").toUpperCase()}]`).join(" ");
    return `${quien}: ${(m.content || "").slice(0, 800)} ${adj}`.trim();
  }).join("\n");
}

export async function audioReciente(mensajes, presupuesto) {
  const ult = [...mensajes].reverse().find((m) => m.message_type === 0);
  const a = ult && (ult.attachments || []).find((x) => x.file_type === "audio");
  if (!a || !a.data_url || !presupuesto.tomar(1)) return null;
  try {
    const r = await fetch(a.data_url);
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 600 * 1024) return null;
    const tipo = (r.headers.get("Content-Type") || "audio/ogg").split(";")[0];
    return { mime: tipo.startsWith("audio/") ? tipo : "audio/ogg", data: b64(buf) };
  } catch { return null; }
}

export const VENTANA_SEG = 24 * 3600; // mensajes de clientes de hasta 24 h se atienden
export const SESION_SEG = 12 * 3600; // si un chat estuvo 12 h quieto, vuelve a empezar de cero (contadores, retomar, emergencia)
export const esHumanoMsg = (m) => !!m && (m.sender_type === "User" || m.sender?.type === "user");
export function idsRespaldo(e) {
  let s;
  try { s = new Set(JSON.parse(e?.enviados || "[]")); } catch { s = new Set(); }
  if (e?.enviado) s.add(e.enviado);
  return s;
}
export const horaCorta = (ts, tz) => new Date(ts * 1000).toLocaleTimeString("es", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// Decide si un chat de la lista se atiende ahora. Si no, explica por qué (se usa también en el diagnóstico).
export function evaluarChat(u, c, e, t = ahora()) {
  e = e || {};
  const ult = c.last_non_activity_message || (c.messages || [])[0];
  if (!ult) return { atender: false, razon: "el chat no tiene mensajes" };
  const delCliente = ult.message_type === 0 && !ult.private;
  const delBot = ult.message_type === 1 && !esHumanoMsg(ult);
  if (!delCliente && !delBot) return { atender: false, contestado: true, ult, razon: ult.private ? "lo último es una nota interna de una persona del equipo" : idsRespaldo(e).has(ult.id) ? "lo último lo mandó el respaldo: el cliente ya tiene respuesta" : "lo último lo escribiste tú: el cliente ya tiene respuesta" };
  const edad = t - (ult.created_at || c.last_activity_at || t);
  if (edad > VENTANA_SEG) return { atender: false, ult, razon: `el último mensaje tiene más de 24 horas (${duracion(edad)})` };
  const espera = esperaParaMensaje(u, c.id, ult.id);
  if (edad < espera) return { atender: false, ult, razon: `está en la espera al azar para no parecer bot: contesta en ${duracion(espera - edad)}` };
  if (delBot && !ult.private && edad < 30 * 60) return { atender: false, ult, razon: `lo último lo dijo el bot; se le dan 30 min al cliente para contestarle (faltan ${duracion(30 * 60 - edad)})` };
  if (u.etiqueta && !(c.labels || []).map(norm).includes(norm(u.etiqueta))) return { atender: false, ult, razon: `no tiene la etiqueta "${u.etiqueta}" que pusiste como requisito en Horario y reglas` };
  const nueva = !!e.actualizado && (ult.created_at || t) - e.actualizado > SESION_SEG;
  if ((e.ultimo_msg || 0) >= ult.id) return { atender: false, contestado: true, ult, razon: "ese mensaje ya lo revisó y decidió no contestarlo (por ejemplo, era solo un \"gracias\"); mira el historial de abajo" };
  if ((e.pausa_hasta || 0) > t) return { atender: false, ult, razon: `estás en la conversación: te da hasta las ${horaCorta(e.pausa_hasta, u.tz)} para contestar tú; si no, contesta él` };
  if ((e.reintento_en || 0) > t) return { atender: false, ult, razon: `la IA falló; lo vuelve a intentar a las ${horaCorta(e.reintento_en, u.tz)}` };
  if (delBot && e.reenganche && !nueva) return { atender: false, ult, razon: "ya retomó este chat una vez en esta conversación" };
  return { atender: true, ult, reenganche: delBot, nueva };
}

// Guarda que un chat te necesita (para repetir el aviso hasta que contestes)
export function marcarPendiente(env, u, convId, contacto, texto, tipo, avisadoAhora) {
  return env.DB.prepare(`INSERT INTO convs (user_id, conv_id, actualizado, pendiente, pendiente_tipo, pendiente_desde, aviso_ts, avisos, contacto) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT (user_id, conv_id) DO UPDATE SET pendiente = excluded.pendiente,
      pendiente_tipo = CASE WHEN convs.pendiente_tipo = 'emergencia' AND convs.pendiente IS NOT NULL THEN 'emergencia' ELSE excluded.pendiente_tipo END,
      pendiente_desde = CASE WHEN convs.pendiente IS NULL THEN excluded.pendiente_desde ELSE COALESCE(convs.pendiente_desde, excluded.pendiente_desde) END,
      aviso_ts = CASE WHEN excluded.aviso_ts > 0 THEN excluded.aviso_ts ELSE convs.aviso_ts END,
      avisos = CASE WHEN convs.pendiente IS NULL THEN excluded.avisos ELSE COALESCE(convs.avisos, 0) + excluded.avisos END,
      contacto = excluded.contacto`)
    .bind(u.id, convId, ahora(), String(texto).slice(0, 300), tipo, ahora(), avisadoAhora ? ahora() : 0, avisadoAhora ? 1 : 0, contacto);
}
export const limpiarPendiente = (env, u, convId) => env.DB.prepare("UPDATE convs SET pendiente = NULL, pendiente_tipo = NULL, pendiente_desde = NULL, avisos = 0 WHERE user_id = ? AND conv_id = ?").bind(u.id, convId);

// Repite los avisos de los chats que te necesitan, hasta que les contestes (o toques "Ya lo vi")
export async function repetirAvisos(env, u, token, convs, presupuesto) {
  const { results } = await env.DB.prepare("SELECT * FROM convs WHERE user_id = ? AND pendiente IS NOT NULL ORDER BY aviso_ts LIMIT 10").bind(u.id).all();
  if (!results?.length) return;
  const cada = Math.max(1, Number(u.repetir_min ?? 1)) * 60;
  const porId = Object.fromEntries(convs.map((c) => [c.id, c]));
  const sentencias = [];
  for (const e of results) {
    let c = porId[e.conv_id];
    if (!c) {
      if (!presupuesto.tomar(1)) break;
      c = await cw(env, u, token, "GET", `/conversations/${e.conv_id}`, null).catch(() => null);
      if (!c) continue; // no se pudo ver ahora; se intenta el próximo minuto
    }
    const ult = c.last_non_activity_message || (c.messages || [])[0];
    const mios = idsRespaldo(e);
    const contestaste = ult && ult.message_type === 1 && esHumanoMsg(ult) && !mios.has(ult.id) && !NOTA_PROPIA.test(ult.content || "") && (ult.created_at || 0) >= (e.pendiente_desde || 0) - 5;
    const cerrado = c.status && c.status !== "open";
    if (contestaste || cerrado) {
      sentencias.push(limpiarPendiente(env, u, e.conv_id), await registrar(env, u.id, e.conv_id, "atendido", `${e.contacto || "Cliente"}: ${contestaste ? (ult.private ? "dejaste una nota" : "le contestaste tú") : "el chat se resolvió o cerró"}; dejo de avisar.`));
      continue;
    }
    if (ahora() - (e.aviso_ts || 0) < cada - 10) continue;
    if (!presupuesto.tomar(1)) break;
    const n = (e.avisos || 0) + 1;
    const emergencia = e.pendiente_tipo === "emergencia";
    const titulo = emergencia ? "🚨 EMERGENCIA sin atender" : e.pendiente_tipo === "ia" ? "⚠️ Chat SIN RESPUESTA" : "⭐ Te necesita";
    await avisar(env, u, `${titulo} · aviso ${n}\n${e.contacto || "Cliente"} · chat #${e.conv_id}\n${e.pendiente}\nEsperando desde las ${horaCorta(e.pendiente_desde || ahora(), u.tz)}\n${cwBase(env)}/app/accounts/${u.account_id}/conversations/${e.conv_id}\nContesta en Chatwoot (o toca "Ya lo vi" en la página) para que deje de avisar.`).catch(() => false);
    let llamadaTs = e.llamada_ts || 0;
    if (emergencia && u.callmebot && ahora() - llamadaTs >= 300 && presupuesto.tomar(1)) {
      await llamar(env, u.callmebot, `Emergencia sin atender en Chatwoot. ${e.contacto || "Un cliente"}, chat ${e.conv_id}.`).catch(() => {});
      llamadaTs = ahora();
    }
    sentencias.push(env.DB.prepare("UPDATE convs SET aviso_ts = ?, avisos = ?, llamada_ts = ? WHERE user_id = ? AND conv_id = ?").bind(ahora(), n, llamadaTs, u.id, e.conv_id));
  }
  if (sentencias.length) await env.DB.batch(sentencias);
}

// ───────────────────────── seguimiento ─────────────────────────
// Si el cliente dejó de contestar, se le escribe UNA vez para saber si sigue interesado.
export const CIERRE_CLIENTE = /^(ok|oki|okey|okay|va|vaya|gracias|muchas gracias|ok gracias|ok,? muchas gracias|bueno|perfecto|enterado|si|sí|👍|🙏|🤝|lo voy a pensar|lo pensare|lo pensaré|dejeme ver|déjeme ver|le aviso|le confirmo|yo le aviso|yo le confirmo|bendiciones)[\s.!,👍🙏🤝]*$/i;
export const NOS_TOCA = /le confirmo|ya le confirmo|le escribo|le aviso|verific|revis(o|ar|ando)|consult(o|ar|ando)|permítame|permitame|déjeme|dejeme/i;
export const AGENDA = /\b(agend|cupo|apart|instalaci[oó]n (el|para|ma[nñ]ana|hoy)|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|ma[nñ]ana a las|t[eé]cnico (va|llega))/i;
// Textos de la cuenta: varias versiones separadas por una línea en blanco; {saludo} = buen día / buena tarde / buena noche
export function textoCuenta(u, campo, c, yaSaludo) {
  const variantes = String(u[campo] || "").split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  if (!variantes.length) return "";
  const t = variantes[(c?.id || 0) % variantes.length].replace(/\{saludo\}/gi, saludoHora(u.tz));
  return ajustarSaludo(t, u.tz, yaSaludo);
}
export function mensajeSeguimiento(u, c, profundo, yaSaludo) {
  return textoCuenta(u, profundo && textoDe(u, "seg_largo") ? "seg_largo" : "seg_corto", c, yaSaludo);
}
export async function seguimientos(env, u, token, convs, presupuesto) {
  const horas = Number(u.seguimiento_horas ?? 24);
  if (!horas || !convs.length || (!textoDe(u, "seg_corto") && !textoDe(u, "seg_largo"))) return;
  const h = horaLocal(u.tz);
  if (h.dia === 0 || h.min < 8 * 60 || h.min >= 18 * 60) return; // solo en horas normales, lunes a sábado
  const t = ahora();
  const cand = convs.filter((c) => {
    const ult = c.last_non_activity_message || (c.messages || [])[0];
    if (!ult || ult.private || (c.labels || []).includes("urgente")) return false;
    const edad = t - (ult.created_at || t);
    return edad >= horas * 3600 && edad < horas * 3600 + 72 * 3600;
  });
  if (!cand.length) return;
  const ids = cand.map((c) => c.id);
  const est = Object.fromEntries(((await env.DB.prepare(`SELECT * FROM convs WHERE user_id = ? AND conv_id IN (${ids.map(() => "?").join(",")})`).bind(u.id, ...ids).all()).results || []).map((e) => [e.conv_id, e]));
  let hechos = 0;
  for (const c of cand) {
    if (hechos >= 3 || !presupuesto.tomar(3)) break;
    const e = est[c.id] || {};
    const ult = c.last_non_activity_message || (c.messages || [])[0];
    if (e.pendiente || (e.spam || 0) > 0 || (e.bloqueo || 0) > t || e.seguimiento_id === ult.id || e.seguimiento_de === ult.id) continue;
    const mios = idsRespaldo(e);
    const nuestro = ult.message_type === 1 && esHumanoMsg(ult);
    const cierre = ult.message_type === 0 && (CIERRE_CLIENTE.test((ult.content || "").trim()) || (e.ultimo_msg || 0) >= ult.id);
    if (!nuestro && !cierre) continue; // el último lo dijo el bot del anuncio o el cliente espera respuesta
    if (nuestro && NOS_TOCA.test(ult.content || "")) continue; // le debemos una respuesta: no se le pregunta si sigue interesado
    const mr = await cw(env, u, token, "GET", `/conversations/${c.id}/messages`, null).catch(() => null);
    const ms = (mr?.payload || []).sort((a, b) => a.id - b.id);
    if (!ms.length || ms.some((m) => m.id > ult.id && m.message_type !== 2)) continue; // hubo algo después (nota o mensaje)
    if (ms.slice(-8).some((m) => !m.private && AGENDA.test(m.content || ""))) continue; // ya se está coordinando una instalación
    if (ms.some((m) => m.private && /incorrect|no interesad|spam/i.test(m.content || ""))) continue;
    const reales = ms.filter((m) => m.message_type === 0 && (m.content || "").trim() && !BOTONES.test((m.content || "").replace(/#\S+/g, "").trim()) && !CIERRE_CLIENTE.test((m.content || "").trim()));
    if (!reales.length && !ms.some((m) => m.message_type === 0)) continue;
    const yaSaludo = ms.some((m) => m.message_type === 1 && !m.private && esHumanoMsg(m) && t - (m.created_at || 0) < 10 * 3600);
    const texto = mensajeSeguimiento(u, c, reales.length >= 2, yaSaludo);
    if (!texto) continue;
    const contacto = c.meta?.sender?.name || "Cliente";
    let enviadoId = 0;
    if (u.modo === "ensayo") await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: `🤖 [Ensayo] Seguimiento que habría enviado:\n${texto}`, message_type: "outgoing", private: true });
    else enviadoId = (await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: texto, message_type: "outgoing", private: false }))?.id || 0;
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO convs (user_id, conv_id) VALUES (?,?)").bind(u.id, c.id),
      env.DB.prepare("UPDATE convs SET seguimiento_de = ?, seguimiento_id = ?, enviados = ?, contacto = ? WHERE user_id = ? AND conv_id = ?").bind(ult.id, enviadoId, JSON.stringify([...mios, ...(enviadoId ? [enviadoId] : [])].slice(-30)), contacto, u.id, c.id),
      await registrar(env, u.id, c.id, u.modo === "ensayo" ? "ensayo" : "seguimiento", `${contacto}: sin respuesta desde hace ${duracion(t - (ult.created_at || t))} → "${texto}"`),
    ]);
    hechos++;
  }
}

// Revisa los chats de un vendedor. "presupuesto" limita las llamadas externas (plan gratuito: 50 por ejecución).
export async function revisarUsuario(env, u, presupuesto, ctxOpc = {}) {
  if (!u.cw_token) return;
  const token = await descifrar(env, u.cw_token);
  if (!presupuesto.tomar(1)) return;
  const r = await cw(env, u, token, "GET", "/conversations?assignee_type=me&status=open&page=1", null);
  const convs = r.data?.payload || r.payload || [];
  // Los avisos repetidos corren siempre (también en horario de oficina)
  if (u.modo === "automatico") await repetirAvisos(env, u, token, convs, presupuesto);
  await seguimientos(env, u, token, convs, presupuesto).catch(async (err) => { await (await registrar(env, u.id, null, "error", "Seguimiento: " + err.message)).run(); });
  if (!fueraDeHorario(u) && !ctxOpc.forzar) return;
  if (!u.gemini_key || !convs.length) return;
  const key = { gemini: await descifrar(env, u.gemini_key), groq: u.groq_key ? await descifrar(env, u.groq_key) : "" };
  const ids = convs.map((c) => c.id);
  const estados = await env.DB.prepare(`SELECT * FROM convs WHERE user_id = ? AND conv_id IN (${ids.map(() => "?").join(",")})`).bind(u.id, ...ids).all();
  const est = Object.fromEntries((estados.results || []).map((e) => [e.conv_id, e]));
  for (const c of convs) {
    const e = est[c.id] || { ultimo_msg: 0, respuestas: 0 };
    const ev = evaluarChat(u, c, e);
    if (!ev.atender) continue;
    e.tarea = ev.reenganche ? "reenganche" : null;
    if (!presupuesto.tomar(15)) return; // no alcanza para atender este chat completo; sigue el próximo minuto
    await atenderChat(env, u, token, key, c, ev.ult, e, presupuesto, ev.nueva);
  }
}

// Candado por chat: evita que dos revisiones al mismo tiempo contesten dos veces
export async function tomarChat(env, u, convId) {
  await env.DB.prepare("INSERT OR IGNORE INTO convs (user_id, conv_id) VALUES (?,?)").bind(u.id, convId).run();
  const r = await env.DB.prepare("UPDATE convs SET bloqueo = ? WHERE user_id = ? AND conv_id = ? AND COALESCE(bloqueo, 0) < ?").bind(ahora() + 240, u.id, convId, ahora()).run();
  return (r.meta?.changes || 0) > 0;
}
export const soltarChat = (env, u, convId) => env.DB.prepare("UPDATE convs SET bloqueo = 0 WHERE user_id = ? AND conv_id = ?").bind(u.id, convId).run().catch(() => {});

// Mensajes que solo traen enlaces (Facebook, TikTok…) o nada
export const BOTONES = /^(¡?hola!?\s*)?(quiero m[aá]s informaci[oó]n\.?|ver c[oó]mo funciona|ubicaci[oó]n y rutas|apagado remoto|avisos de lugares|ver otra funci[oó]n|s[ií], quiero cotizar|hablar con asesor|agendar instalaci[oó]n|hola, quiero gps para mi flotilla\.?)$/i;
export function soloEnlaces(textos) {
  let enlaces = 0;
  for (const t0 of textos) {
    const t = String(t0 || "").replace(/#\S+/g, "");
    enlaces += (t.match(/https?:\/\/\S+|\b\S+\.(com|net|ly|me)\/\S+/gi) || []).length;
    const resto = t.replace(/https?:\/\/\S+|\b\S+\.(com|net|ly|me)\/\S+/gi, "").replace(/[\p{Extended_Pictographic}\u200d\ufe0f]/gu, "").trim();
    if (resto && !BOTONES.test(resto)) return false;
  }
  return enlaces > 0;
}
export function preguntaIncorrecto(u, c, n, enlaces, yaSaludo) {
  if (n === 0) return textoCuenta(u, enlaces && textoDe(u, "inc_enlace") ? "inc_enlace" : "inc_otro", c, yaSaludo) || textoCuenta(u, "inc_enlace", c, yaSaludo);
  return textoCuenta(u, "inc_2", c, yaSaludo);
}

export async function atenderChat(env, u, token, key, c, ult, e, presupuesto, nueva) {
  if (!(await tomarChat(env, u, c.id))) return; // otra revisión ya está con este chat
  try { await atenderChatInterno(env, u, token, key, c, ult, e, presupuesto, nueva); }
  finally { await soltarChat(env, u, c.id); }
}

export async function atenderChatInterno(env, u, token, key, c, ult, e, presupuesto, nueva) {
  const sentencias = [];
  let avisado = false;
  let enviadoId = 0;
  const contacto = c.meta?.sender?.name || "Cliente";
  const enlace = `${cwBase(env)}/app/accounts/${u.account_id}/conversations/${c.id}`;
  const ensayo = u.modo === "ensayo";
  const repetir = Math.max(1, Number(u.repetir_min ?? 1));
  // Chat que vuelve después de mucho tiempo: empieza de cero
  if (nueva) { e.alerta = null; e.respuestas = 0; e.reenganche = 0; e.fallos = 0; }
  try {
    const mr = await cw(env, u, token, "GET", `/conversations/${c.id}/messages`, null);
    let mensajes = (mr.payload || []).sort((a, b) => a.id - b.id);
    // Contexto: si la conversación es larga, baja otra página (hasta ~40 mensajes)
    if (mensajes.length >= 20) {
      const antes = await cw(env, u, token, "GET", `/conversations/${c.id}/messages?before=${mensajes[0].id}`, null).catch(() => ({ payload: [] }));
      const ids = new Set(mensajes.map((m) => m.id));
      mensajes = [...(antes.payload || []).filter((m) => !ids.has(m.id) && m.id < mensajes[0].id), ...mensajes].sort((a, b) => a.id - b.id);
    }
    // Mensajes del cliente desde la última respuesta pública nuestra
    const idxUltNuestro = mensajes.map((m) => m.message_type === 1 && !m.private).lastIndexOf(true);
    const pendientes = mensajes.slice(idxUltNuestro + 1).filter((m) => m.message_type === 0);
    const textoCliente = pendientes.map((m) => m.content || "").join("\n");
    const misIds = idsRespaldo(e);
    // Si después de la última respuesta automática contestó una persona, se reinician alertas y conteo
    const ultNuestro = idxUltNuestro >= 0 ? mensajes[idxUltNuestro] : null;
    if (esHumanoMsg(ultNuestro) && !misIds.has(ultNuestro.id) && e.actualizado && (ultNuestro.created_at >= e.actualizado || (e.enviado && ultNuestro.id > e.enviado))) { e.alerta = null; e.respuestas = 0; e.reenganche = 0; }
    const reenganche = e.tarea === "reenganche";
    // ¿Estás en la conversación? Te da unos minutos para contestar tú; si no contestas, contesta él.
    let ultHumano = 0;
    for (const m of mensajes) {
      if (m.message_type === 1 && !m.private && esHumanoMsg(m) && !misIds.has(m.id)) ultHumano = Math.max(ultHumano, m.created_at || 0);
    }
    const pausaMin = Number(u.pausa_min ?? 10);
    const tCliente = ult.created_at || ahora();
    if (!reenganche && pausaMin > 0 && ultHumano && tCliente - ultHumano < 2 * 3600 && ahora() - tCliente < pausaMin * 60) {
      const hasta = tCliente + pausaMin * 60;
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO convs (user_id, conv_id, pausa_hasta, actualizado, contacto) VALUES (?,?,?,?,?) ON CONFLICT (user_id, conv_id) DO UPDATE SET pausa_hasta = excluded.pausa_hasta, contacto = excluded.contacto`).bind(u.id, c.id, hasta, ahora(), contacto),
        await registrar(env, u.id, c.id, "pausa", `${contacto}: estás en la conversación (le escribiste a las ${horaCorta(ultHumano, u.tz)}). Te doy hasta las ${horaCorta(hasta, u.tz)} para contestar; si no contestas, respondo yo.`),
      ]);
      return;
    }
    const emergenciaPalabras = !reenganche && esEmergencia(textoCliente);
    // Para retomar, debe existir algo dicho por el cliente y ninguna respuesta de una persona del equipo
    // (solo cuenta esta conversación: si hubo más de 12 h sin mensajes, lo anterior es otra plática)
    let inicioSesion = 0;
    for (let k = 1; k < mensajes.length; k++) if ((mensajes[k].created_at || 0) - (mensajes[k - 1].created_at || 0) > SESION_SEG) inicioSesion = mensajes[k].created_at || 0;
    const hayCliente = mensajes.some((m) => m.message_type === 0 && (m.created_at || 0) >= inicioSesion);
    const hayHumano = mensajes.some((m) => m.message_type === 1 && !m.private && esHumanoMsg(m) && !misIds.has(m.id) && (m.created_at || 0) >= inicioSesion);

    // ¿Ya se saludó hoy? (mensaje nuestro en las últimas 10 h de esta conversación)
    const yaSaludo = mensajes.some((m) => m.message_type === 1 && !m.private && esHumanoMsg(m) && (m.created_at || 0) >= inicioSesion && ahora() - (m.created_at || 0) < 10 * 3600);
    const uCtx = { ...u, _ctx: { yaSaludo } };
    // Solo manda enlaces o nada que ver: se pregunta dos veces y a la tercera se cierra como Prospecto Incorrecto
    const textosSesion = mensajes.filter((m) => m.message_type === 0 && (m.created_at || 0) >= inicioSesion).map((m) => m.content || "");
    const enlaces = !emergenciaPalabras && (reenganche ? soloEnlaces(textosSesion) : (pendientes.length > 0 && soloEnlaces(pendientes.map((m) => m.content || ""))));
    let dec;
    const hayTextosInc = !!(textoDe(u, "inc_enlace") || textoDe(u, "inc_otro"));
    if (enlaces && hayTextosInc && (!reenganche || !hayHumano)) {
      dec = { accion: "responder", mensaje: "", urgencia: "ninguna", motivo: "solo manda enlaces", resumen: "", incorrecto: true, fijo: true };
    } else if (reenganche && (!hayCliente || hayHumano)) {
      dec = { accion: "no_responder", mensaje: "", urgencia: "ninguna", motivo: hayHumano ? "ya hay respuesta del equipo" : "el cliente no ha escrito nada", resumen: "" };
    } else if (reenganche) {
      dec = await preguntarIA(env, uCtx, key, transcribir(mensajes, u), null, TAREA_REENGANCHE);
      dec.urgencia = "ninguna";
    } else if (e.alerta === "emergencia" && !emergenciaPalabras) {
      // Tras una emergencia ya no responde: el cliente espera a una persona. Solo avisa.
      dec = { accion: "no_responder", mensaje: "", urgencia: "prioridad", motivo: "el cliente de la emergencia sigue escribiendo", resumen: textoCliente.slice(0, 160) };
    } else if (e.respuestas >= (u.max_respuestas || 4) && !emergenciaPalabras) {
      dec = { accion: "no_responder", mensaje: "", urgencia: "prioridad", motivo: `ya respondí ${e.respuestas} veces seguidas en este chat sin que intervinieras (límite de Horario y reglas)`, resumen: textoCliente.slice(0, 160) };
    } else if (emergenciaPalabras) {
      // Emergencia clara: no depende de la IA (mensaje fijo, etiqueta, Telegram y llamada)
      dec = { accion: "responder", mensaje: textoDe(u, "mensaje_emergencia"), urgencia: "emergencia", motivo: "palabras de robo/asalto detectadas", resumen: textoCliente.replace(/\s+/g, " ").slice(0, 160) };
    } else {
      const audio = await audioReciente(mensajes, presupuesto);
      dec = await preguntarIA(env, uCtx, key, transcribir(mensajes, u), audio);
    }
    // Prospecto incorrecto: 2 preguntas y luego se cierra con nota
    let spam = e.spam || 0, cerrar = false;
    if (dec.incorrecto && dec.urgencia === "ninguna" && hayTextosInc) {
      const preg = spam < 2 ? preguntaIncorrecto(u, c, spam, enlaces || /https?:\/\//.test(textoCliente), yaSaludo) : "";
      if (spam >= 2 && u.cerrar_spam !== 0) { cerrar = true; dec.accion = "no_responder"; dec.motivo = "prospecto incorrecto: se le preguntó 2 veces"; }
      else if (preg) { dec.accion = "responder"; dec.mensaje = preg; dec.fijo = true; spam++; }
      else { dec.accion = "no_responder"; dec.motivo = "no tiene que ver con lo que vendes"; }
    } else if (dec.accion === "responder" && !dec.incorrecto) spam = 0;
    if (emergenciaPalabras && dec.urgencia !== "emergencia") { dec.urgencia = "emergencia"; dec.motivo = (dec.motivo ? dec.motivo + "; " : "") + "palabras de robo/asalto detectadas"; }

    // Saludo correcto (solo una vez al día) y sin muletillas de IA
    if (dec.accion === "responder" && dec.mensaje && dec.urgencia !== "emergencia") dec.mensaje = ajustarSaludo(pulirTexto(dec.mensaje), u.tz, yaSaludo);

    // Filtros de seguridad sobre el texto
    if (dec.accion === "responder") {
      if (!dec.mensaje) dec.accion = "no_responder";
      else if (!dec.fijo) {
        const problema = revisarRespuesta(dec.mensaje, fichaCompleta(u), textosSesion.join("\n"));
        if (problema) {
          sentencias.push(await registrar(env, u.id, c.id, "bloqueada", `Respuesta cambiada por una segura (${problema}): ${dec.mensaje}`));
          dec.mensaje = dec.urgencia === "emergencia" ? textoDe(u, "mensaje_emergencia") : textoDe(u, "respuesta_segura");
          if (!dec.mensaje) dec.accion = "no_responder";
          if (dec.urgencia === "ninguna") { dec.urgencia = "prioridad"; dec.motivo = `la respuesta de la IA ${problema}; se mandó una respuesta segura`; }
        }
      }
    }

    // En emergencias siempre se usa un mensaje fijo y probado
    if (dec.urgencia === "emergencia") { dec.mensaje = textoDe(u, "mensaje_emergencia"); dec.accion = dec.mensaje ? "responder" : "no_responder"; }

    // Justo antes de enviar: si mientras pensaba alguien más contestó, no se manda nada (evita respuestas dobles)
    if (dec.accion === "responder" || cerrar) {
      const vistoHasta = mensajes.length ? mensajes[mensajes.length - 1].id : 0;
      const fresco = await cw(env, u, token, "GET", `/conversations/${c.id}/messages`, null).catch(() => null);
      const otro = (fresco?.payload || []).find((m) => m.id > vistoHasta && m.message_type === 1 && !m.private);
      if (otro) {
        await env.DB.batch([await registrar(env, u.id, c.id, "omitido", `${contacto}: mientras preparaba la respuesta ya se le contestó (${esHumanoMsg(otro) && !misIds.has(otro.id) ? "alguien del equipo" : "otro envío"}); no mandé nada para no duplicar.`)]);
        return;
      }
    }
    if (cerrar) {
      const nota = textoDe(u, "nota_inc");
      if (ensayo) await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: `🤖 [Ensayo] Habría marcado como resuelto${nota ? " con la nota:\n" + nota : ""}`, message_type: "outgoing", private: true });
      else {
        if (nota) await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: nota, message_type: "outgoing", private: true });
        await cw(env, u, token, "POST", `/conversations/${c.id}/toggle_status`, { status: "resolved" });
      }
    }
    if (dec.accion === "responder") {
      if (ensayo) await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: `🤖 [Ensayo] Habría respondido:\n${dec.mensaje}\n\nUrgencia: ${dec.urgencia}${dec.motivo ? " — " + dec.motivo : ""}`, message_type: "outgoing", private: true });
      else { const env2 = await cw(env, u, token, "POST", `/conversations/${c.id}/messages`, { content: dec.mensaje, message_type: "outgoing", private: false }); enviadoId = env2?.id || 0; }
    }

    let pendienteNuevo = null;
    if (dec.urgencia !== "ninguna") {
      const etiqueta = dec.urgencia === "emergencia" ? "urgente" : "prioridad";
      if (!ensayo) {
        const labels = [...new Set([...(c.labels || []), etiqueta])];
        await cw(env, u, token, "POST", `/conversations/${c.id}/labels`, { labels }).catch(() => {});
      }
      const icono = dec.urgencia === "emergencia" ? "🚨 EMERGENCIA" : "⭐ Te necesita";
      avisado = await avisar(env, u, `${icono}${ensayo ? " (ensayo)" : ""}\n${contacto} · chat #${c.id}\n${dec.resumen}\nMotivo: ${dec.motivo}\n${dec.accion === "responder" ? `Se le respondió: "${dec.mensaje}"` : "No se le respondió."}\n${enlace}${ensayo ? "" : `\nTe repito este aviso cada ${repetir} min hasta que le contestes en Chatwoot.`}`, false).catch(() => false);
      if (dec.urgencia === "emergencia" && u.callmebot) avisado = (await llamar(env, u.callmebot, `Emergencia en Chatwoot. ${contacto} reporta: ${dec.resumen}. Revisa el chat ${c.id}.`).catch(() => false)) || avisado;
      if (!ensayo) pendienteNuevo = { texto: `${dec.motivo || "necesita tu respuesta"}${dec.resumen ? " — " + dec.resumen : ""}`, tipo: dec.urgencia === "emergencia" ? "emergencia" : "vendedor" };
    }

    sentencias.push(
      env.DB.prepare(`INSERT INTO convs (user_id, conv_id, ultimo_msg, respuestas, alerta, actualizado, enviado, contacto) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT (user_id, conv_id) DO UPDATE SET ultimo_msg = excluded.ultimo_msg, respuestas = excluded.respuestas, alerta = excluded.alerta, actualizado = excluded.actualizado, enviado = excluded.enviado, contacto = excluded.contacto`)
        .bind(u.id, c.id, ult.id, (e.respuestas || 0) + (dec.accion === "responder" && !ensayo ? 1 : 0), e.alerta === "emergencia" ? "emergencia" : dec.urgencia !== "ninguna" ? dec.urgencia : e.alerta || null, ahora(), enviadoId || e.enviado || 0, contacto),
      env.DB.prepare("UPDATE convs SET reenganche = ?, pausa_hasta = 0, fallos = 0, reintento_en = 0, spam = ?, enviados = ? WHERE user_id = ? AND conv_id = ?").bind(reenganche ? 1 : e.reenganche || 0, spam, JSON.stringify([...misIds, ...(enviadoId ? [enviadoId] : [])].slice(-30)), u.id, c.id),
      await registrar(env, u.id, c.id, cerrar ? "incorrecto" : dec.accion === "responder" ? (ensayo ? "ensayo" : reenganche ? "retomó" : "respondió") : "sin respuesta",
        `${contacto}: "${textoCliente.slice(0, 200)}" → ${dec.accion === "responder" ? `"${dec.mensaje}"` : "(no respondió)"} · urgencia: ${dec.urgencia}${dec.motivo ? " (" + dec.motivo + ")" : ""}${dec.via ? " · con " + dec.via : ""}`),
    );
    if (pendienteNuevo) sentencias.push(marcarPendiente(env, u, c.id, contacto, pendienteNuevo.texto, pendienteNuevo.tipo, true));
    else if (e.pendiente && e.pendiente_tipo === "ia" && dec.accion === "responder") sentencias.push(limpiarPendiente(env, u, c.id)); // la IA volvió y ya contestó
    if (dec.urgencia === "emergencia" && !ensayo) sentencias.push(env.DB.prepare("UPDATE convs SET llamada_ts = ? WHERE user_id = ? AND conv_id = ?").bind(ahora(), u.id, c.id));
  } catch (err) {
    const fallos = (e.fallos || 0) + 1;
    if (err.transitorio && fallos <= 3) {
      // IA saturada: no se pierde el mensaje, se reintenta en 2, 4 y 6 minutos
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO convs (user_id, conv_id, fallos, reintento_en, actualizado, contacto) VALUES (?,?,?,?,?,?) ON CONFLICT (user_id, conv_id) DO UPDATE SET fallos = excluded.fallos, reintento_en = excluded.reintento_en, contacto = excluded.contacto`).bind(u.id, c.id, fallos, ahora() + Number(env.REINTENTO_SEG || 120) * fallos, ahora(), contacto),
        await registrar(env, u.id, c.id, "reintento", `${contacto}: ${err.message}. Reintento ${fallos} de 3 en ${2 * fallos} min.`),
      ]);
      return;
    }
    const ias = u.groq_key ? "Ni Gemini ni Groq respondieron" : "Gemini no respondió y no tienes llave de Groq de respaldo";
    const yaAvisando = !!e.pendiente;
    if (!ensayo && !yaAvisando) await avisar(env, u, `⚠️ Chat SIN RESPUESTA\n${contacto} · chat #${c.id}\n${err.transitorio ? ias : "Error: " + err.message}.\nÚltimo mensaje: "${(ult.content || "(audio o archivo)").slice(0, 160)}"\n${enlace}\nTe repito este aviso cada ${repetir} min hasta que le contestes.`, false).catch(() => false);
    if (err.transitorio) {
      // Ninguna IA respondió: no se le escribe nada al cliente. Se vuelve a intentar cada 5 min y se avisa cada minuto.
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO convs (user_id, conv_id, fallos, reintento_en, actualizado, contacto) VALUES (?,?,?,?,?,?) ON CONFLICT (user_id, conv_id) DO UPDATE SET fallos = excluded.fallos, reintento_en = excluded.reintento_en, contacto = excluded.contacto`).bind(u.id, c.id, fallos, ahora() + Number(env.REINTENTO_IA_SEG || 300), ahora(), contacto),
        ...(yaAvisando ? [] : [await registrar(env, u.id, c.id, "sin IA", `${contacto}: ${err.message}. No se le respondió; te aviso cada ${repetir} min y reintento cada 5 min.`)]),
        ...(ensayo ? [] : [marcarPendiente(env, u, c.id, contacto, `${ias}: el cliente no tiene respuesta`, "ia", !yaAvisando)]),
      ]);
      return;
    }
    // Error no recuperable (por ejemplo, llave inválida): se marca el mensaje y te avisa hasta que contestes.
    sentencias.push(
      env.DB.prepare(`INSERT INTO convs (user_id, conv_id, ultimo_msg, respuestas, actualizado, contacto) VALUES (?,?,?,?,?,?) ON CONFLICT (user_id, conv_id) DO UPDATE SET ultimo_msg = excluded.ultimo_msg, actualizado = excluded.actualizado, contacto = excluded.contacto`).bind(u.id, c.id, ult.id, e.respuestas || 0, ahora(), contacto),
      await registrar(env, u.id, c.id, "error", `${contacto}: ${err.message}`),
      ...(ensayo ? [] : [marcarPendiente(env, u, c.id, contacto, `El respaldo no pudo contestar: ${err.message}`, "ia", !yaAvisando)]),
    );
  }
  if (sentencias.length) await env.DB.batch(sentencias);
}

export function crearPresupuesto(max) {
  let usados = 0;
  return { tomar(n) { if (usados + n > max) return false; usados += n; return true; }, get usados() { return usados; } };
}

export async function tomarCerrojo(env, nombre, seg) {
  await env.DB.prepare("INSERT OR IGNORE INTO cerrojo (nombre, hasta) VALUES (?, 0)").bind(nombre).run();
  const r = await env.DB.prepare("UPDATE cerrojo SET hasta = ? WHERE nombre = ? AND hasta < ?").bind(ahora() + seg, nombre, ahora()).run();
  return (r.meta?.changes || 0) > 0;
}
export const soltarCerrojo = (env, nombre) => env.DB.prepare("UPDATE cerrojo SET hasta = 0 WHERE nombre = ?").bind(nombre).run().catch(() => {});

export async function cicloProgramado(env) {
  await esquema(env);
  // Si la revisión anterior todavía no termina, esta se salta (así nunca hay dos contestando a la vez)
  if (!(await tomarCerrojo(env, "ciclo", 290))) return;
  try { await cicloInterno(env); } finally { await soltarCerrojo(env, "ciclo"); }
}
export async function cicloInterno(env) {
  const { results } = await env.DB.prepare("SELECT * FROM usuarios WHERE modo IN ('ensayo','automatico') AND cw_token IS NOT NULL AND gemini_key IS NOT NULL").all();
  const presupuesto = crearPresupuesto(44);
  // Orden al azar para que ningún vendedor acapare el presupuesto
  const lista = (results || []).sort(() => Math.random() - 0.5);
  for (const u of lista) {
    try { await revisarUsuario(env, u, presupuesto); }
    catch (err) {
      // Un problema general (Chatwoot caído, sesión vencida): se anota y se avisa, sin llenar todo de repeticiones
      const ultimo = await env.DB.prepare("SELECT detalle, ts FROM registro WHERE user_id = ? AND conv_id IS NULL AND tipo = 'error' ORDER BY id DESC LIMIT 1").bind(u.id).first();
      if (!ultimo || ultimo.detalle !== err.message || ahora() - ultimo.ts > 1800) await (await registrar(env, u.id, null, "error", err.message)).run();
      if (ahora() - (u.aviso_error_ts || 0) > 3600) {
        const sesion = /HTTP 401/.test(err.message);
        await avisar(env, u, sesion ? "⚠️ El respaldo de Chatwoot NO está funcionando: tu sesión de Chatwoot venció o cambiaste la contraseña. Entra a la página del respaldo, dale Salir y vuelve a iniciar sesión." : `⚠️ El respaldo de Chatwoot tiene un problema y puede que no esté contestando: ${err.message}`).catch(() => {});
        await env.DB.prepare("UPDATE usuarios SET aviso_error_ts = ? WHERE id = ?").bind(ahora(), u.id).run();
      }
    }
  }
}
