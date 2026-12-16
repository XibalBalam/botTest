// Respaldo de Chatwoot · extra.js
import { HORARIO_DEF, ahora, b64, cw, cwBase, descifrar, fichaCompleta, fueraDeHorario, horaLocal, llamarGemini, norm, viaticosDe } from "./base.js";
import { llamarGroq, telegram, whisperGroq } from "./ia.js";
import { crearPresupuesto, esHumanoMsg, evaluarChat, horaCorta, transcribir } from "./motor.js";

// ───────────────────────── asistente de prospectos ─────────────────────────
export const ESTADOS = { open: "abierta", resolved: "resuelta", pending: "pendiente", snoozed: "pospuesta" };
export function haceCuanto(ts) {
  const s = ahora() - (ts || 0);
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + " min";
  if (s < 172800) return Math.round(s / 3600) + " h";
  return Math.round(s / 86400) + " días";
}
export function quienEs(m, u) {
  if (!m) return "—";
  if (m.private) return "nota interna";
  if (m.message_type === 0) return "cliente";
  if (m.sender_type === "User" || m.sender?.type === "user") return m.sender?.id === u.cw_user_id ? "tú" : "agente";
  return "bot";
}
export function lineaChat(c, u) {
  const k = c.meta?.sender || {};
  const ult = c.last_non_activity_message || (c.messages || [])[0];
  return `#${c.id} | ${k.name || "sin nombre"} | ${k.phone_number || "-"} | ${ESTADOS[c.status] || c.status} | etiquetas: ${(c.labels || []).join(", ") || "-"} | último: ${quienEs(ult, u)} hace ${haceCuanto(ult?.created_at || c.last_activity_at)}: "${(ult?.content || "").replace(/\s+/g, " ").slice(0, 140)}"`;
}

export const HERRAMIENTAS_ASISTENTE = [{
  functionDeclarations: [
    { name: "pendientes", description: "Mis chats abiertos asignados que necesitan seguimiento: donde el cliente escribió de último (esperando respuesta) o donde el bot escribió de último (prospecto que se enfrió). Incluye el último mensaje y hace cuánto.", parameters: { type: "OBJECT", properties: {} } },
    {
      name: "listar_chats", description: "Lista chats de Chatwoot con filtros, del más reciente al más viejo (25 por página).",
      parameters: { type: "OBJECT", properties: {
        estado: { type: "STRING", enum: ["open", "pending", "resolved", "snoozed", "all"] },
        etiqueta: { type: "STRING", description: "Filtrar por etiqueta" },
        todos: { type: "BOOLEAN", description: "true = todos los que puedo ver; false (por defecto) = solo asignados a mí" },
        pagina: { type: "INTEGER" },
      } },
    },
    { name: "buscar", description: "Busca chats por texto dentro de los mensajes (por ejemplo 'evaluar', 'lo voy a pensar', 'cotización') y por nombre o teléfono del contacto.", parameters: { type: "OBJECT", properties: { texto: { type: "STRING" } }, required: ["texto"] } },
    { name: "ver_chat", description: "Lee un chat completo (hasta 40 mensajes, con notas internas) por su número.", parameters: { type: "OBJECT", properties: { id: { type: "INTEGER" } }, required: ["id"] } },
  ],
}];

export async function herramientaAsistente(env, u, token, nombre, a, presupuesto) {
  const pedir = async (ruta) => { if (!presupuesto.tomar(1)) throw new Error("se alcanzó el límite de consultas de esta pregunta"); return cw(env, u, token, "GET", ruta, null); };
  if (nombre === "pendientes") {
    const lista = [];
    for (let p = 1; p <= 2; p++) {
      const r = await pedir(`/conversations?assignee_type=me&status=open&page=${p}`);
      const convs = r.data?.payload || [];
      lista.push(...convs);
      if (convs.length < 25) break;
    }
    const esperando = [], frios = [];
    for (const c of lista) {
      const ult = c.last_non_activity_message || (c.messages || [])[0];
      const q = quienEs(ult, u);
      if (q === "cliente") esperando.push(c);
      else if (q === "bot" || (q === "nota interna" && ult.sender_type !== "User")) frios.push(c);
    }
    return `De ${lista.length} chats abiertos asignados a ti:\n\nESPERANDO TU RESPUESTA (${esperando.length}):\n${esperando.map((c) => lineaChat(c, u)).join("\n") || "ninguno"}\n\nSE ENFRIARON CON EL BOT (${frios.length}):\n${frios.map((c) => lineaChat(c, u)).join("\n") || "ninguno"}`;
  }
  if (nombre === "listar_chats") {
    const q = new URLSearchParams({ assignee_type: a.todos ? "all" : "me", status: a.estado || "open", page: String(a.pagina || 1) });
    if (a.etiqueta) q.append("labels[]", a.etiqueta);
    const r = await pedir(`/conversations?${q}`);
    const convs = r.data?.payload || [];
    return convs.length ? `${convs.length} chats (página ${a.pagina || 1}):\n` + convs.map((c) => lineaChat(c, u)).join("\n") : "No hay chats con esos filtros.";
  }
  if (nombre === "buscar") {
    const texto = String(a.texto || "").trim();
    if (!texto) return "Falta el texto a buscar.";
    const out = [];
    try {
      const r = await pedir(`/conversations/search?q=${encodeURIComponent(texto)}&page=1`);
      const convs = r.data?.payload || r.payload || [];
      if (convs.length) out.push(`Chats con mensajes que dicen "${texto}":\n` + convs.slice(0, 15).map((c) => lineaChat(c, u)).join("\n"));
    } catch {}
    try {
      const r = await pedir(`/contacts/search?q=${encodeURIComponent(texto)}&page=1`);
      const ks = (r.payload || []).slice(0, 3);
      for (const k of ks) {
        const cv = await pedir(`/contacts/${k.id}/conversations`).catch(() => ({ payload: [] }));
        out.push(`Contacto ${k.name || "sin nombre"} (${k.phone_number || "-"}):\n` + ((cv.payload || []).slice(0, 5).map((c) => lineaChat(c, u)).join("\n") || "sin chats visibles"));
      }
    } catch {}
    return out.join("\n\n") || `No encontré chats ni contactos con "${texto}".`;
  }
  if (nombre === "ver_chat") {
    const id = Number(a.id);
    const c = await pedir(`/conversations/${id}`);
    const mr = await pedir(`/conversations/${id}/messages`);
    let mensajes = (mr.payload || []).sort((x, y) => x.id - y.id);
    if (mensajes.length >= 20 && presupuesto.tomar(1)) {
      const antes = await cw(env, u, token, "GET", `/conversations/${id}/messages?before=${mensajes[0].id}`, null).catch(() => ({ payload: [] }));
      const ids = new Set(mensajes.map((m) => m.id));
      mensajes = [...(antes.payload || []).filter((m) => !ids.has(m.id)), ...mensajes].sort((x, y) => x.id - y.id);
    }
    const lineas = mensajes.filter((m) => m.message_type !== 2).slice(-40).map((m) => {
      const fecha = new Date((m.created_at || 0) * 1000).toLocaleString("es", { timeZone: u.tz, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
      const adj = (m.attachments || []).map((x) => `[${(x.file_type || "archivo").toUpperCase()}]`).join(" ");
      return `[${fecha}] ${quienEs(m, u).toUpperCase()}: ${(m.content || "").slice(0, 600)} ${adj}`.trim();
    });
    return `${lineaChat(c, u)}\nAsignado a: ${c.meta?.assignee?.name || "nadie"}\n\n${lineas.join("\n")}`;
  }
  return "Herramienta desconocida.";
}

// Herramientas del asistente en el formato de Groq (OpenAI)
export function aFormatoGroq(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return s;
  const o = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "type") o[k] = String(v).toLowerCase();
    else if (k === "properties") o[k] = Object.fromEntries(Object.entries(v).map(([a, b]) => [a, aFormatoGroq(b)]));
    else o[k] = aFormatoGroq(v);
  }
  return o;
}
export const HERRAMIENTAS_GROQ = HERRAMIENTAS_ASISTENTE[0].functionDeclarations.map((f) => ({ type: "function", function: { name: f.name, description: f.description, parameters: aFormatoGroq(f.parameters) } }));

export function describirPaso(nombre, args) {
  return nombre + (args?.id ? " #" + args.id : args?.texto ? ` "${args.texto}"` : "");
}
// Lo que se le muestra al vendedor mientras trabaja
export function pasoHumano(nombre, args) {
  if (nombre === "pendientes") return "Revisando tus chats abiertos para ver quién espera respuesta…";
  if (nombre === "listar_chats") return `Listando chats${args?.etiqueta ? ` con la etiqueta "${args.etiqueta}"` : ""}${args?.pagina > 1 ? ` (página ${args.pagina})` : ""}…`;
  if (nombre === "buscar") return `Buscando "${args?.texto || ""}" en tus chats…`;
  if (nombre === "ver_chat") return `Leyendo el chat #${args?.id}…`;
  return `Consultando ${nombre}…`;
}
export const resumenSalida = (t) => { const s = String(t); if (/^Error/.test(s)) return "⚠️ " + s.slice(0, 120); const m = s.match(/^De (\d+) chats|^(\d+) chats|^No /); return "✓ " + (m ? s.split("\n")[0].slice(0, 120) : "listo"); };

export async function asistenteGroq(env, u, key, token, sistema, historial, presupuesto, progreso = () => {}) {
  const msgs = [{ role: "system", content: sistema }, ...historial.slice(-10).map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: String(m.content || "").slice(0, 4000) }))];
  const pasos = [];
  for (let vuelta = 0; vuelta < 6; vuelta++) {
    if (!presupuesto.tomar(2)) break;
    progreso(vuelta === 0 ? "Groq está pensando qué revisar…" : "Groq está analizando lo que encontró…");
    const d = await llamarGroq(env, key, { messages: msgs, tools: HERRAMIENTAS_GROQ, tool_choice: "auto", temperature: 0.3, max_tokens: 4096 }, progreso);
    const m = d.choices?.[0]?.message || {};
    const llamadas = m.tool_calls || [];
    if (!llamadas.length) return { respuesta: String(m.content || "").trim() || "No obtuve respuesta, intenta de nuevo.", pasos, via: "Groq" };
    msgs.push({ role: "assistant", content: m.content || "", tool_calls: llamadas });
    for (const tc of llamadas) {
      let args = {};
      try { args = JSON.parse(tc.function?.arguments || "{}") || {}; } catch {}
      let salida;
      progreso(pasoHumano(tc.function?.name, args));
      try { salida = await herramientaAsistente(env, u, token, tc.function?.name, args, presupuesto); }
      catch (err) { salida = "Error: " + err.message; }
      progreso(resumenSalida(salida));
      pasos.push(describirPaso(tc.function?.name, args));
      msgs.push({ role: "tool", tool_call_id: tc.id, content: String(salida).slice(0, 15000) });
    }
  }
  return { respuesta: "Revisé varios chats pero no alcancé a terminar. Haz una pregunta más concreta (por ejemplo, sobre un chat o un tema).", pasos, via: "Groq" };
}

export async function asistente(env, u, historial, progreso = () => {}) {
  const key = await descifrar(env, u.gemini_key);
  const keyGroq = u.groq_key ? await descifrar(env, u.groq_key) : "";
  const token = await descifrar(env, u.cw_token);
  const presupuesto = crearPresupuesto(38);
  const h = horaLocal(u.tz);
  const sistema = `Eres el asistente personal de ${u.nombre}, vendedor(a)${u.empresa ? " de " + u.empresa : ""} en ${u.pais}, que atiende prospectos por WhatsApp en Chatwoot. Hoy es ${new Date().toLocaleDateString("es", { timeZone: u.tz, weekday: "long", day: "numeric", month: "long" })}, ${h.texto}.
Le ayudas a revisar y priorizar sus prospectos, encontrar chats, entender en qué quedó cada uno, sugerirle qué responder y detectar qué puede mejorar en su forma de atender.
Ficha de lo que vende (referencia):
${fichaCompleta(u).split(/NOTAS INTERNAS/i)[0].slice(0, 5000)}
Reglas:
- Usa las herramientas para obtener datos reales; nunca inventes chats, nombres ni mensajes.
- Siempre menciona el número de chat (#1234) de cada prospecto.
- Responde en español, directo y ordenado, con listas cortas cuando sean varios chats.
- Cuando sugieras un mensaje para el cliente, escríbelo listo para copiar, corto y en el estilo del vendedor (trato de usted).
- Si te piden analizar un chat, señala qué estuvo bien, qué se pudo hacer mejor y cuál sería el siguiente paso.`;
  const contents = historial.slice(-10).map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content || "").slice(0, 4000) }] }));
  const pasos = [];
  for (let vuelta = 0; vuelta < 6; vuelta++) {
    if (!presupuesto.tomar(2)) break;
    let d;
    progreso(vuelta === 0 ? "Gemini está pensando qué revisar…" : "Gemini está analizando lo que encontró…");
    // En el asistente no se espera de más: si Gemini tarda o está saturado, se pasa rápido a Groq
    try { ({ d } = await llamarGemini(env, u, key, { systemInstruction: { parts: [{ text: sistema }] }, contents, tools: HERRAMIENTAS_ASISTENTE, generationConfig: { temperature: 0.3, maxOutputTokens: 8192 } }, { espera: 20000, intentos: 1, modelos: keyGroq ? 2 : 3, aviso: progreso })); }
    catch (err) {
      // Gemini falló: se repite la consulta completa con Groq
      if (keyGroq) {
        progreso(`Gemini no respondió (${err.message}). Sigo con Groq…`);
        presupuesto.tomar(3);
        try { return await asistenteGroq(env, u, keyGroq, token, sistema, historial, presupuesto, progreso); }
        catch (eq) { throw new Error(`Ni Gemini ni Groq respondieron (${err.message} · ${eq.message}). Intenta de nuevo en un minuto.`); }
      }
      throw new Error(err.transitorio ? "Gemini está saturado en este momento; intenta de nuevo en un minuto. (Pon tu llave de Groq para tener respaldo.)" : err.message);
    }
    const cand = d.candidates?.[0];
    const parts = cand?.content?.parts || [];
    const llamadas = parts.filter((p) => p.functionCall);
    if (!llamadas.length) {
      const texto = parts.filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
      return { respuesta: texto || "No obtuve respuesta, intenta de nuevo.", pasos };
    }
    contents.push(cand.content);
    const respuestas = [];
    for (const p of llamadas) {
      const fc = p.functionCall;
      let salida;
      progreso(pasoHumano(fc.name, fc.args || {}));
      try { salida = await herramientaAsistente(env, u, token, fc.name, fc.args || {}, presupuesto); }
      catch (err) { salida = "Error: " + err.message; }
      progreso(resumenSalida(salida));
      pasos.push(describirPaso(fc.name, fc.args));
      respuestas.push({ functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response: { resultado: String(salida).slice(0, 15000) } } });
    }
    contents.push({ role: "user", parts: respuestas });
  }
  return { respuesta: "Revisé varios chats pero no alcancé a terminar. Haz una pregunta más concreta (por ejemplo, sobre un chat o un tema).", pasos };
}

// ───────────────────────── reporte para evaluar al vendedor ─────────────────────────
export function fechaLarga(ts, tz) {
  return new Date((ts || 0) * 1000).toLocaleString("es", { timeZone: tz, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}
export function duracion(seg) {
  if (seg < 60) return `${seg} s`;
  if (seg < 3600) return `${Math.round(seg / 60)} min`;
  if (seg < 172800) return `${(seg / 3600).toFixed(1)} h`;
  return `${Math.round(seg / 86400)} días`;
}

// Una página de chats (25), del más reciente al más viejo
export async function reporteLista(env, u, token, b) {
  const pagina = Math.max(1, Number(b.pagina) || 1);
  const q = new URLSearchParams({ assignee_type: b.todos ? "all" : "me", status: "all", page: String(pagina) });
  const r = await cw(env, u, token, "GET", `/conversations?${q}`, null);
  const convs = r.data?.payload || [];
  const desde = Number(b.desde) || 0, hasta = Number(b.hasta) || ahora();
  const chats = convs.filter((c) => (c.last_activity_at || 0) >= desde && (c.created_at || c.timestamp || 0) <= hasta).map((c) => ({ id: c.id, nombre: c.meta?.sender?.name || "sin nombre" }));
  const masViejo = Math.min(...convs.map((c) => c.last_activity_at || 0));
  return { chats, fin: convs.length < 25 || masViejo < desde, revisados: convs.length };
}

// Un chat completo en texto, con notas internas y marcas {{AUDIO:id}} para los audios por transcribir
export async function reporteChat(env, u, token, id) {
  const c = await cw(env, u, token, "GET", `/conversations/${id}`, null);
  let mensajes = [];
  let antes = null;
  for (let p = 0; p < 15; p++) {
    const mr = await cw(env, u, token, "GET", `/conversations/${id}/messages${antes ? `?before=${antes}` : ""}`, null);
    const lote = mr.payload || [];
    const nuevos = lote.filter((m) => !mensajes.some((x) => x.id === m.id));
    if (!nuevos.length) break;
    mensajes = [...nuevos, ...mensajes];
    antes = Math.min(...nuevos.map((m) => m.id));
    if (lote.length < 20) break;
  }
  mensajes.sort((a, b) => a.id - b.id);

  // Mensajes que mandó el respaldo automático en nombre del vendedor
  const est = await env.DB.prepare("SELECT enviados, enviado FROM convs WHERE user_id = ? AND conv_id = ?").bind(u.id, id).first();
  let delRespaldo = new Set();
  try { delRespaldo = new Set(JSON.parse(est?.enviados || "[]")); } catch {}
  if (est?.enviado) delRespaldo.add(est.enviado);

  // Audios: transcripciones guardadas de reportes anteriores
  const audios = [];
  for (const m of mensajes) for (const a of m.attachments || []) if (a.file_type === "audio" && a.data_url) audios.push({ att: a.id, url: a.data_url });
  const guardadas = {};
  if (audios.length) {
    const ids = audios.map((x) => x.att);
    for (let i = 0; i < ids.length; i += 50) {
      const r = await env.DB.prepare(`SELECT att_id, texto FROM audios WHERE user_id = ? AND att_id IN (${ids.slice(i, i + 50).map(() => "?").join(",")})`).bind(u.id, ...ids.slice(i, i + 50)).all();
      for (const x of r.results || []) if (x.texto) guardadas[x.att_id] = x.texto;
    }
    const nuevas = audios.filter((x) => !guardadas[x.att]);
    if (nuevas.length) await env.DB.batch(nuevas.map((x) => env.DB.prepare("INSERT INTO audios (user_id, att_id, conv_id, url, ts) VALUES (?,?,?,?,?) ON CONFLICT (user_id, att_id) DO UPDATE SET url = excluded.url").bind(u.id, x.att, id, x.url, ahora())));
  }
  const pendientes = audios.filter((x) => !guardadas[x.att]).map((x) => x.att);

  const esHumano = (m) => m.sender_type === "User" || m.sender?.type === "user";
  const lineas = [];
  let primerCliente = 0, primeraRespuesta = 0, respuestasVendedor = 0, delCliente = 0;
  for (const m of mensajes) {
    const f = fechaLarga(m.created_at, u.tz);
    if (m.message_type === 2 || m.message_type === 3) { if (m.content) lineas.push(`[${f}] · sistema: ${m.content.replace(/\s+/g, " ").slice(0, 200)}`); continue; }
    let quien;
    if (m.private) quien = `NOTA INTERNA de ${m.sender?.name || (esHumano(m) ? "agente" : "bot")}`;
    else if (m.message_type === 0) quien = "CLIENTE";
    else if (delRespaldo.has(m.id)) quien = `${(m.sender?.name || u.nombre).toUpperCase()} (enviado por el respaldo automático)`;
    else if (esHumano(m)) quien = m.sender?.id === u.cw_user_id ? `${(m.sender?.name || u.nombre).toUpperCase()} (vendedor)` : `${(m.sender?.name || "AGENTE").toUpperCase()} (otro agente)`;
    else quien = "BOT";
    const partes = [];
    if (m.content) partes.push(m.content.trim());
    for (const a of m.attachments || []) {
      if (a.file_type === "audio") partes.push(guardadas[a.id] ? `[AUDIO] «${guardadas[a.id]}»` : `[AUDIO] «{{AUDIO:${a.id}}}»`);
      else partes.push(`[${(a.file_type || "archivo").toUpperCase()}]`);
    }
    lineas.push(`[${f}] ${quien}: ${partes.join(" ") || "(vacío)"}`);
    if (!m.private && m.message_type === 0) { delCliente++; if (!primerCliente) primerCliente = m.created_at; }
    if (!m.private && m.message_type === 1 && esHumano(m) && !delRespaldo.has(m.id)) { respuestasVendedor++; if (primerCliente && !primeraRespuesta) primeraRespuesta = m.created_at; }
  }
  const k = c.meta?.sender || {};
  const ult = mensajes.filter((m) => !m.private && (m.message_type === 0 || m.message_type === 1)).pop();
  const datos = [
    `## Chat #${c.id} · ${k.name || "sin nombre"}`,
    `- Teléfono: ${k.phone_number || "-"} · Canal: ${c.meta?.channel || c.channel || "-"}`,
    `- Estado: ${ESTADOS[c.status] || c.status} · Etiquetas: ${(c.labels || []).join(", ") || "-"} · Asignado a: ${c.meta?.assignee?.name || "nadie"}`,
    `- Primer mensaje: ${fechaLarga(mensajes[0]?.created_at || c.created_at, u.tz)} · Última actividad: ${fechaLarga(c.last_activity_at, u.tz)}`,
    `- Mensajes del cliente: ${delCliente} · Respuestas escritas por personas del equipo: ${respuestasVendedor} · Audios: ${audios.length}`,
    `- Primera respuesta de una persona: ${primeraRespuesta ? duracion(primeraRespuesta - primerCliente) + " después del primer mensaje del cliente" : "no hubo"}`,
    `- Último en escribir: ${ult ? (ult.message_type === 0 ? "el cliente" : esHumano(ult) ? "el equipo" : "el bot") : "-"}`,
    `- Enlace: ${cwBase(env)}/app/accounts/${u.account_id}/conversations/${c.id}`,
  ];
  return { md: `${datos.join("\n")}\n\n${lineas.join("\n")}`, audios_pendientes: pendientes };
}

export async function transcribirGemini(env, u, key, bin, mime) {
  const { d } = await llamarGemini(env, u, key, {
    contents: [{ role: "user", parts: [{ text: "Transcribe este audio de WhatsApp tal cual, en español. Devuelve solo el texto dicho, sin comentarios." }, { inline_data: { mime_type: mime, data: b64(bin) } }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 4096 },
  });
  return (d.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("").trim();
}

// Transcribe un audio: primero Groq (Whisper, gratuito), si falla Gemini
export async function reporteAudio(env, u, attId) {
  const fila = await env.DB.prepare("SELECT url, texto FROM audios WHERE user_id = ? AND att_id = ?").bind(u.id, attId).first();
  if (!fila) return { texto: "(audio no encontrado)" };
  if (fila.texto) return { texto: fila.texto };
  let r;
  try { r = await fetch(fila.url); } catch { return { texto: "(no se pudo descargar el audio)" }; }
  if (!r.ok) return { texto: "(no se pudo descargar el audio)" };
  const bin = new Uint8Array(await r.arrayBuffer());
  const mime = (r.headers.get("Content-Type") || "audio/ogg").split(";")[0];
  if (bin.byteLength > 24 * 1024 * 1024) return { texto: "(audio demasiado largo para transcribir)" };
  let texto = null, via = "";
  if (u.groq_key) { texto = await whisperGroq(env, await descifrar(env, u.groq_key), bin, mime.startsWith("audio/") ? mime : "audio/ogg"); via = "Groq"; }
  if (!texto && u.gemini_key && bin.byteLength <= 8 * 1024 * 1024) {
    try { texto = await transcribirGemini(env, u, await descifrar(env, u.gemini_key), bin, mime.startsWith("audio/") ? mime : "audio/ogg"); via = "Gemini"; } catch {}
  }
  if (!texto) return { texto: "(no se pudo transcribir: ni Groq ni Gemini respondieron)" };
  await env.DB.prepare("UPDATE audios SET texto = ?, ts = ? WHERE user_id = ? AND att_id = ?").bind(texto.slice(0, 8000), ahora(), u.id, attId).run();
  return { texto, via };
}

// ───────────────────────── estado y diagnóstico ─────────────────────────
// Prueba de verdad las llaves de Gemini y Groq
export async function verificarIA(env, u) {
  const out = { gemini: { estado: "falta" }, groq: { estado: "falta" } };
  const tareas = [];
  if (u.gemini_key) tareas.push((async () => {
    const base = (env.GEMINI_BASE || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
    const modelo = u.modelo || "gemini-3.5-flash";
    try {
      const r = await fetch(`${base}/v1beta/models/${encodeURIComponent(modelo)}`, { headers: { "x-goog-api-key": await descifrar(env, u.gemini_key) }, signal: AbortSignal.timeout(10000) });
      out.gemini = r.ok ? { estado: "ok" } : [400, 401, 403].includes(r.status) ? { estado: "invalida", detalle: "Google rechazó la llave" } : r.status === 404 ? { estado: "modelo", detalle: `el modelo "${modelo}" no existe; se usan los de respaldo` } : { estado: "caido", detalle: `Google respondió HTTP ${r.status}` };
    } catch { out.gemini = { estado: "caido", detalle: "Google no respondió" }; }
  })());
  if (u.groq_key) tareas.push((async () => {
    const base = (env.GROQ_BASE || "https://api.groq.com").replace(/\/+$/, "");
    try {
      const r = await fetch(`${base}/openai/v1/models`, { headers: { Authorization: `Bearer ${await descifrar(env, u.groq_key)}` }, signal: AbortSignal.timeout(10000) });
      out.groq = r.ok ? { estado: "ok" } : [401, 403].includes(r.status) ? { estado: "invalida", detalle: "Groq rechazó la llave" } : { estado: "caido", detalle: `Groq respondió HTTP ${r.status}` };
    } catch { out.groq = { estado: "caido", detalle: "Groq no respondió" }; }
  })());
  await Promise.all(tareas);
  return out;
}

// Explica paso a paso si el respaldo va a contestar un chat y, si no, por qué
export async function diagnosticar(env, u, id) {
  const pasos = [];
  const ok = (texto) => pasos.push({ ok: true, texto });
  const mal = (texto) => pasos.push({ ok: false, texto });
  if (u.modo === "apagado") mal("El respaldo está APAGADO (Inicio → Modo).");
  else if (u.modo === "ensayo") mal("Está en modo ENSAYO: solo deja notas privadas, no le escribe al cliente.");
  else ok("El respaldo está en modo automático.");
  if (fueraDeHorario(u)) ok(u.siempre ? "Contestar a todas horas está activado." : "Ahora está fuera de tu horario de oficina.");
  else mal("Ahora es tu horario de oficina y no está activado \"Contestar a todas horas\".");
  if (u.gemini_key) ok("Tiene llave de Gemini."); else mal("Falta la llave de Gemini.");
  const token = await descifrar(env, u.cw_token);
  let c;
  try { c = await cw(env, u, token, "GET", `/conversations/${id}`, null); }
  catch (e) { mal(`No pude abrir el chat #${id} con tu usuario (${e.message}). Revisa el número o si tienes acceso.`); return { id, pasos, conclusion: "No se pudo revisar el chat." }; }
  if (!c.last_non_activity_message) {
    const mr = await cw(env, u, token, "GET", `/conversations/${id}/messages`, null).catch(() => ({ payload: [] }));
    c.last_non_activity_message = (mr.payload || []).filter((m) => m.message_type !== 2 && m.message_type !== 3).sort((a, b) => a.id - b.id).pop();
  }
  const contacto = c.meta?.sender?.name || "Cliente";
  const asignado = c.meta?.assignee;
  if (asignado?.id === u.cw_user_id) ok("Está asignado a ti.");
  else mal(`Está asignado a ${asignado?.name || "nadie"}. El respaldo solo atiende chats asignados a ti.`);
  if (c.status === "open") ok("Está abierto.");
  else mal(`Está en estado "${ESTADOS[c.status] || c.status}". El respaldo solo atiende chats abiertos (mientras el bot atiende, suele estar en pendiente).`);
  const lista = await cw(env, u, token, "GET", "/conversations?assignee_type=me&status=open&page=1", null).catch(() => null);
  if (lista && asignado?.id === u.cw_user_id && c.status === "open") {
    if ((lista.data?.payload || []).some((x) => x.id === id)) ok("Está entre tus 25 chats abiertos más recientes (los que revisa cada minuto).");
    else mal("No está entre tus 25 chats abiertos más recientes, así que no lo revisa.");
  }
  const e = await env.DB.prepare("SELECT * FROM convs WHERE user_id = ? AND conv_id = ?").bind(u.id, id).first();
  const ev = evaluarChat(u, c, e || {});
  const ult = c.last_non_activity_message;
  if (ult) ok(`Último mensaje: ${ult.message_type === 0 ? "del cliente" : esHumanoMsg(ult) ? (ult.private ? "nota interna del equipo" : "tuyo o del respaldo") : "del bot"}, a las ${horaCorta(ult.created_at, u.tz)} (${fechaLarga(ult.created_at, u.tz)}).`);
  if (ev.atender) ok("Cumple todo: lo va a atender en el próximo minuto.");
  else if (ev.contestado) ok(`Nada pendiente: ${ev.razon}.`);
  else mal(`Ahora no lo atiende porque ${ev.razon}.`);
  if (e?.pendiente) ok(`Te está avisando cada ${Math.max(1, Number(u.repetir_min ?? 1))} min por Telegram: ${e.pendiente}`);
  const hist = await env.DB.prepare("SELECT ts, tipo, detalle FROM registro WHERE user_id = ? AND conv_id = ? ORDER BY id DESC LIMIT 6").bind(u.id, id).all();
  const todoBien = pasos.every((p) => p.ok);
  const conclusion = !todoBien ? `No va a contestar todavía: ${pasos.filter((p) => !p.ok).map((p) => p.texto).join(" ")}` : ev.contestado ? `Este chat no tiene nada pendiente: ${ev.razon}.` : "Va a contestar este chat en el próximo minuto.";
  return { id, contacto, pasos, historial: hist.results || [], conclusion };
}

// ───────────────────────── API web ─────────────────────────
export function cookieSesion(token, maxAge) {
  return `s=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

// Explica en palabras cuándo trabaja el respaldo
export function textoHorario(u) {
  if (u.siempre) return "Contesta a cualquier hora, también en horario de oficina, si tú no contestas.";
  let horario = HORARIO_DEF;
  try { if (u.horario) horario = JSON.parse(u.horario); } catch {}
  const h = horaLocal(u.tz);
  const rango = horario[h.dia];
  if (fueraDeHorario(u)) return rango ? `Trabajando: estás fuera de tu horario de oficina (hoy ${rango[0]} a ${rango[1]}).` : "Trabajando: hoy no es día de oficina.";
  return `En pausa: estás en horario de oficina (hasta las ${rango[1]}). Si quieres que conteste ahora, activa "Contestar a todas horas".`;
}

export function publico(u) {
  let horario = HORARIO_DEF;
  try { if (u.horario) horario = JSON.parse(u.horario); } catch {}
  return {
    email: u.email, nombre: u.nombre, modo: u.modo, siempre: !!u.siempre, pais: u.pais, tz: u.tz, horario, espera_min: u.espera_min, espera_max: u.espera_max,
    etiqueta: u.etiqueta, max_respuestas: u.max_respuestas, pausa_horas: u.pausa_horas ?? 2, ficha: u.ficha, estilo: u.estilo, modelo: u.modelo,
    tiene_gemini: !!u.gemini_key, tiene_groq: !!u.groq_key, telegram: !!u.tg_chat_id, callmebot: u.callmebot || "", fuera_de_horario: fueraDeHorario(u),
    pausa_min: u.pausa_min ?? 10, repetir_min: u.repetir_min ?? 1, horario_texto: textoHorario(u),
    viaticos: viaticosDe(u), seguimiento_horas: u.seguimiento_horas ?? 24, cerrar_spam: u.cerrar_spam !== 0,
    empresa: u.empresa || "", reglas_venta: u.reglas_venta || "",
    textos: Object.fromEntries(["seg_corto", "seg_largo", "inc_enlace", "inc_otro", "inc_2", "nota_inc", "respuesta_segura", "mensaje_emergencia"].map((k) => [k, u[k] || ""])),
  };
}

export async function aprenderEstilo(env, u) {
  const token = await descifrar(env, u.cw_token);
  const mios = [];
  for (let page = 1; page <= 2; page++) {
    const r = await cw(env, u, token, "GET", `/conversations?assignee_type=me&status=all&page=${page}`, null);
    const convs = r.data?.payload || [];
    for (const c of convs.slice(0, 20)) {
      if (mios.length >= 400) break;
      const m = await cw(env, u, token, "GET", `/conversations/${c.id}/messages`, null).catch(() => ({ payload: [] }));
      for (const x of m.payload || []) if (x.message_type === 1 && !x.private && x.sender?.id === u.cw_user_id && x.content) mios.push(x.content.trim());
    }
    if (convs.length < 25) break;
  }
  // Ejemplos variados y cortos, sin repetir
  const vistos = new Set();
  const ejemplos = [];
  for (const t of mios) {
    const k = norm(t).replace(/\W+/g, " ").trim().slice(0, 60);
    if (!k || vistos.has(k) || t.length < 8 || t.length > 400) continue;
    vistos.add(k);
    ejemplos.push(t.replace(/\s*\n\s*/g, " / "));
    if (ejemplos.length >= 40) break;
  }
  return `Trato de usted, cordial y breve. Ejemplos reales de cómo escribo:\n` + ejemplos.map((x) => `- ${x}`).join("\n");
}
