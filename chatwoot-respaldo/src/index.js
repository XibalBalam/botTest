// Chatwoot Respaldo: atiende como el vendedor fuera de horario, con Gemini, y avisa urgencias por Telegram.
import UI from "./ui.html";

import { HORARIO_DEF, TEXTOS_INICIALES, ahora, ajustarSaludo, cifrar, cwBase, dec, descifrar, esEmergencia, esquema, fichaCompleta, hex, horaLocal, json, loginChatwoot, pulirTexto, registrar, revisarRespuesta, sha256, textoDe, usuarioPorSesion } from "./base.js";
import { aprenderEstilo, asistente, cookieSesion, diagnosticar, publico, reporteAudio, reporteChat, reporteLista, verificarIA } from "./extra.js";
import { avisar, llamar, preguntarGroq, preguntarIA, telegram } from "./ia.js";
import { cicloProgramado, crearPresupuesto, limpiarPendiente, revisarUsuario, soltarCerrojo, tomarCerrojo } from "./motor.js";

async function api(req, env, url, ctx) {
  const ruta = url.pathname;
  if (ruta === "/api/login" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const cwu = await loginChatwoot(env, (b.email || "").trim(), b.password || "");
    const tok = await cifrar(env, cwu.token);
    const ex = await env.DB.prepare("SELECT id FROM usuarios WHERE email = ?").bind(b.email.trim()).first();
    let uid;
    if (ex) {
      uid = ex.id;
      await env.DB.prepare("UPDATE usuarios SET nombre=?, cw_user_id=?, account_id=?, cw_token=?, actualizado=? WHERE id=?").bind(cwu.nombre, cwu.id, cwu.account_id, tok, ahora(), uid).run();
    } else {
      const pais = /guatemala|gt\b/i.test(cwu.nombre) ? "Guatemala" : "El Salvador";
      const r = await env.DB.prepare("INSERT INTO usuarios (email, nombre, cw_user_id, account_id, cw_token, pais, tz, ficha, reglas_venta, respuesta_segura, mensaje_emergencia, horario, creado, actualizado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(b.email.trim(), cwu.nombre, cwu.id, cwu.account_id, tok, pais, pais === "Guatemala" ? "America/Guatemala" : "America/El_Salvador", "", "", TEXTOS_INICIALES.respuesta_segura, TEXTOS_INICIALES.mensaje_emergencia, JSON.stringify(HORARIO_DEF), ahora(), ahora()).run();
      uid = r.meta.last_row_id;
    }
    const s = hex(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sesiones WHERE expira < ?").bind(ahora()),
      env.DB.prepare("INSERT INTO sesiones (hash, user_id, expira) VALUES (?,?,?)").bind(await sha256(s), uid, ahora() + 30 * 86400),
    ]);
    return json({ ok: true }, 200, { "Set-Cookie": cookieSesion(s, 30 * 86400) });
  }

  if (ruta === "/tg/hook" && req.method === "POST") {
    if (!env.TELEGRAM_BOT_TOKEN || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== (await sha256("tg" + env.ENC_KEY)).slice(0, 48)) return json({ ok: false }, 403);
    const upd = await req.json().catch(() => ({}));
    const m = upd.message;
    const cod = m?.text?.match(/^\/start\s+([a-f0-9]{16})/)?.[1];
    if (cod) {
      const u = await env.DB.prepare("SELECT id, nombre FROM usuarios WHERE tg_codigo = ?").bind(cod).first();
      if (u) {
        await env.DB.prepare("UPDATE usuarios SET tg_chat_id = ?, tg_codigo = NULL WHERE id = ?").bind(String(m.chat.id), u.id).run();
        await telegram(env, m.chat.id, `✅ Listo, ${u.nombre}. Aquí te avisaré de prioridades y emergencias de tus chats.`);
      } else await telegram(env, m.chat.id, "Ese enlace ya se usó o venció. Genera otro desde la página del respaldo.");
    }
    return json({ ok: true });
  }

  const u = await usuarioPorSesion(req, env);
  if (!u) return json({ error: "Inicia sesión." }, 401);

  if (ruta === "/api/logout") {
    const m = (req.headers.get("Cookie") || "").match(/(?:^|;\s*)s=([a-f0-9]{64})/);
    if (m) await env.DB.prepare("DELETE FROM sesiones WHERE hash = ?").bind(await sha256(m[1])).run();
    return json({ ok: true }, 200, { "Set-Cookie": cookieSesion("", 0) });
  }

  if (ruta === "/api/yo") {
    const reg = await env.DB.prepare("SELECT conv_id, ts, tipo, detalle FROM registro WHERE user_id = ? ORDER BY id DESC LIMIT 60").bind(u.id).all();
    const h = horaLocal(u.tz);
    const inicioDia = ahora() - h.min * 60 - (ahora() % 60);
    const cuenta = await env.DB.prepare("SELECT tipo, COUNT(*) AS n FROM registro WHERE user_id = ? AND ts >= ? GROUP BY tipo").bind(u.id, inicioDia).all();
    const hoy = Object.fromEntries((cuenta.results || []).map((x) => [x.tipo, x.n]));
    const pend = await env.DB.prepare("SELECT conv_id, contacto, pendiente, pendiente_tipo, pendiente_desde, avisos FROM convs WHERE user_id = ? AND pendiente IS NOT NULL ORDER BY pendiente_desde").bind(u.id).all();
    const probIA = await env.DB.prepare("SELECT ts, detalle FROM registro WHERE user_id = ? AND tipo IN ('reintento','sin IA','error') ORDER BY id DESC LIMIT 1").bind(u.id).first();
    return json({ ...publico(u), registro: reg.results || [], hoy, pendientes: pend.results || [], problema_ia: probIA || null, chatwoot: cwBase(env), account_id: u.account_id, telegram_configurado: !!env.TELEGRAM_BOT_TOKEN });
  }

  if (ruta === "/api/ajustes" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const campos = {};
    const txt = (k, max) => { if (typeof b[k] === "string") campos[k] = b[k].slice(0, max); };
    if (["apagado", "ensayo", "automatico"].includes(b.modo)) campos.modo = b.modo;
    if (typeof b.siempre === "boolean") campos.siempre = b.siempre ? 1 : 0;
    txt("pais", 40); txt("tz", 60); txt("etiqueta", 80); txt("ficha", 16000); txt("estilo", 8000); txt("modelo", 80); txt("callmebot", 60); txt("viaticos", 4000); txt("empresa", 120); txt("reglas_venta", 6000);
    for (const k of ["seg_corto", "seg_largo", "inc_enlace", "inc_otro", "inc_2", "nota_inc", "respuesta_segura", "mensaje_emergencia"]) txt(k, 2000);
    if (typeof b.cerrar_spam === "boolean") campos.cerrar_spam = b.cerrar_spam ? 1 : 0;
    if (Number.isFinite(Number(b.seguimiento_horas)) && b.seguimiento_horas !== "" && b.seguimiento_horas !== null && b.seguimiento_horas !== undefined) campos.seguimiento_horas = Math.max(0, Math.min(168, Math.round(Number(b.seguimiento_horas))));
    if (b.horario && typeof b.horario === "object") campos.horario = JSON.stringify(b.horario);
    if (Number.isFinite(Number(b.pausa_min)) && b.pausa_min !== "" && b.pausa_min !== null && b.pausa_min !== undefined) campos.pausa_min = Math.max(0, Math.min(120, Math.round(Number(b.pausa_min))));
    if (Number.isFinite(Number(b.repetir_min)) && b.repetir_min !== "" && b.repetir_min !== null && b.repetir_min !== undefined) campos.repetir_min = Math.max(1, Math.min(60, Math.round(Number(b.repetir_min))));
    for (const k of ["espera_min", "espera_max", "max_respuestas", "pausa_horas"]) if (Number.isFinite(Number(b[k])) && b[k] !== "" && b[k] !== null && b[k] !== undefined) campos[k] = Math.max(0, Math.min(60, Math.round(Number(b[k]))));
    if (typeof b.gemini_key === "string" && b.gemini_key.trim()) campos.gemini_key = await cifrar(env, b.gemini_key.trim());
    if (typeof b.groq_key === "string" && b.groq_key.trim()) campos.groq_key = await cifrar(env, b.groq_key.trim());
    if (b.borrar_groq === true) campos.groq_key = null;
    if (campos.tz) { try { new Intl.DateTimeFormat("en", { timeZone: campos.tz }); } catch { return json({ error: "Zona horaria no válida." }, 400); } }
    if (campos.modo && campos.modo !== "apagado" && !campos.gemini_key && !u.gemini_key) return json({ error: "Primero guarda tu llave de Gemini." }, 400);
    const ks = Object.keys(campos);
    if (ks.length) await env.DB.prepare(`UPDATE usuarios SET ${ks.map((k) => k + " = ?").join(", ")}, actualizado = ? WHERE id = ?`).bind(...ks.map((k) => campos[k]), ahora(), u.id).run();
    if (campos.modo && campos.modo !== u.modo) await (await registrar(env, u.id, null, "modo", `Modo cambiado a ${campos.modo}`)).run();
    return json({ ok: true });
  }

  if (ruta === "/api/asistente" && req.method === "POST") {
    if (!u.gemini_key) return json({ error: "Primero guarda tu llave de Gemini en Llaves de IA." }, 400);
    const b = await req.json().catch(() => ({}));
    // Respuesta en vivo: cada línea es un paso; la última trae la respuesta
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter();
    const codif = new TextEncoder();
    const enviar = (o) => w.write(codif.encode(JSON.stringify(o) + "\n")).catch(() => {});
    const t0 = Date.now();
    const trabajo = (async () => {
      try {
        const r = await asistente(env, u, Array.isArray(b.historial) ? b.historial : [], (paso) => enviar({ paso, s: Math.round((Date.now() - t0) / 1000) }));
        await enviar({ fin: true, ...r });
      } catch (e) { await enviar({ error: e.message }); }
      finally { await w.close().catch(() => {}); }
    })();
    if (ctx?.waitUntil) ctx.waitUntil(trabajo);
    return new Response(readable, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
  }

  if (ruta.startsWith("/api/reporte/") && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const token = await descifrar(env, u.cw_token);
    if (ruta === "/api/reporte/lista") return json(await reporteLista(env, u, token, b));
    if (ruta === "/api/reporte/chat") return json(await reporteChat(env, u, token, Number(b.id)));
    if (ruta === "/api/reporte/audio") return json(await reporteAudio(env, u, Number(b.id)));
  }

  if (ruta === "/api/pendiente/visto" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const filas = b.todos ? (await env.DB.prepare("SELECT conv_id, contacto FROM convs WHERE user_id = ? AND pendiente IS NOT NULL").bind(u.id).all()).results || [] : [{ conv_id: Number(b.id), contacto: "" }];
    if (filas.length) await env.DB.batch([...filas.map((f) => limpiarPendiente(env, u, f.conv_id)), ...(await Promise.all(filas.map((f) => registrar(env, u.id, f.conv_id, "visto", `${f.contacto || "Chat"}: marcado como visto; dejo de avisar.`))))]);
    return json({ ok: true });
  }

  if (ruta === "/api/verificar" && req.method === "POST") return json(await verificarIA(env, u));

  if (ruta === "/api/diagnostico" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const id = Number(String(b.id || "").replace(/\D/g, ""));
    if (!id) return json({ error: "Escribe el número del chat (por ejemplo 5595)." }, 400);
    return json(await diagnosticar(env, u, id));
  }

  if (ruta === "/api/aprender" && req.method === "POST") return json({ estilo: await aprenderEstilo(env, u) });

  if (ruta === "/api/probar" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    if (!u.gemini_key) return json({ error: "Primero guarda tu llave de Gemini." }, 400);
    const conv = (b.conversacion || []).slice(-20).map((m) => `${m.quien === "cliente" ? "CLIENTE" : u.nombre}: ${String(m.texto).slice(0, 800)}`).join("\n");
    const ultimoCliente = [...(b.conversacion || [])].reverse().find((m) => m.quien === "cliente")?.texto || "";
    const keys = { gemini: await descifrar(env, u.gemini_key), groq: u.groq_key ? await descifrar(env, u.groq_key) : "" };
    const yaSaludo = (b.conversacion || []).some((m) => m.quien !== "cliente");
    const uCtx = { ...u, _ctx: { yaSaludo } };
    const dec = b.solo_groq && keys.groq ? { ...(await preguntarGroq(env, uCtx, keys.groq, conv, null)), via: "Groq" } : await preguntarIA(env, uCtx, keys, conv, null);
    if (dec.accion === "responder" && dec.mensaje) dec.mensaje = ajustarSaludo(pulirTexto(dec.mensaje), u.tz, yaSaludo);
    if (esEmergencia(ultimoCliente)) dec.urgencia = "emergencia";
    if (dec.urgencia === "emergencia") { dec.mensaje = textoDe(u, "mensaje_emergencia"); dec.accion = dec.mensaje ? "responder" : "no_responder"; }
    let bloqueo = null;
    if (dec.accion === "responder" && dec.mensaje && dec.urgencia !== "emergencia") { bloqueo = revisarRespuesta(dec.mensaje, fichaCompleta(u), (b.conversacion || []).map((m) => m.texto).join("\n")); if (bloqueo) { dec.original = dec.mensaje; dec.mensaje = textoDe(u, "respuesta_segura"); if (!dec.mensaje) dec.accion = "no_responder"; } }
    return json({ ...dec, bloqueo, espera: `${u.espera_min ?? 1}–${u.espera_max ?? 7} min` });
  }

  if (ruta === "/api/telegram/vincular" && req.method === "POST") {
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: "El administrador aún no configuró el bot de Telegram (TELEGRAM_BOT_TOKEN)." }, 400);
    const base = (env.TELEGRAM_BASE || "https://api.telegram.org").replace(/\/+$/, "");
    const me = await (await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/getMe`)).json();
    if (!me.ok) return json({ error: "El token del bot de Telegram no es válido." }, 400);
    await fetch(`${base}/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: `${url.origin}/tg/hook`, secret_token: (await sha256("tg" + env.ENC_KEY)).slice(0, 48), allowed_updates: ["message"] }),
    });
    const codigo = hex(crypto.getRandomValues(new Uint8Array(8)));
    await env.DB.prepare("UPDATE usuarios SET tg_codigo = ? WHERE id = ?").bind(codigo, u.id).run();
    return json({ enlace: `https://t.me/${me.result.username}?start=${codigo}` });
  }

  if (ruta === "/api/telegram/probar" && req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    const ok = await avisar(env, u, "🔔 Prueba del respaldo de Chatwoot: así te llegarán los avisos.");
    let llamada = null;
    if (b.llamada && u.callmebot) llamada = await llamar(env, u.callmebot, "Prueba del respaldo de Chatwoot. Así sonará una emergencia.");
    return json({ telegram: ok, llamada });
  }

  if (ruta === "/api/revisar-ahora" && req.method === "POST") {
    // Revisión manual inmediata (útil para probar); respeta el modo y el horario salvo que se fuerce
    const b = await req.json().catch(() => ({}));
    const fresco = await env.DB.prepare("SELECT * FROM usuarios WHERE id = ?").bind(u.id).first();
    if (fresco.modo === "apagado") return json({ error: "El modo está apagado." }, 400);
    const p = crearPresupuesto(44);
    if (!(await tomarCerrojo(env, "ciclo", 290))) return json({ error: "Ya hay una revisión en curso; espera un minuto." }, 409);
    try { await revisarUsuario(env, fresco, p, { forzar: !!b.forzar }); } finally { await soltarCerrojo(env, "ciclo"); }
    return json({ ok: true, llamadas: p.usados });
  }

  return json({ error: "No encontrado" }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      await esquema(env);
      if (url.pathname === "/" && req.method === "GET") return new Response(UI, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" } });
      if (url.pathname.startsWith("/api/") || url.pathname === "/tg/hook") {
        if (req.method === "POST" && url.pathname !== "/tg/hook") {
          const o = req.headers.get("Origin");
          if (o && o !== url.origin) return json({ error: "Origen no permitido" }, 403);
        }
        return await api(req, env, url, ctx);
      }
      return new Response("No encontrado", { status: 404 });
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(cicloProgramado(env));
  },
};
