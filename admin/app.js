// FitCheck admin SPA. Vanilla ES module, no build step.
//
// Hash-based routing: #/metrics, #/trials, #/suggestions, #/policies,
// #/privacy. Recovery links from email land as #recover=<token>.
//
// Session token lives in sessionStorage (cleared on tab close). We
// deliberately do NOT persist it to localStorage: this surface is low
// enough traffic that daily re-login is acceptable, and shorter-lived
// tokens shrink the blast radius if the admin leaves a tab open on a
// shared machine.

const API_BASE = resolveApiBase();
const TOKEN_KEY = "fc_admin_token";
const EMAIL_KEY = "fc_admin_email";

function resolveApiBase() {
  // Local dev override via <meta name="fc-api-base" content="…">.
  const meta = document.querySelector('meta[name="fc-api-base"]');
  if (meta) return meta.getAttribute("content").replace(/\/$/, "");
  const host = location.hostname;
  if (host === "localhost" || host === "127.0.0.1") {
    return "http://localhost:3000/api";
  }
  // Production + staging both talk to the LearnedGeek-hosted API.
  return "https://fitcheck.learnedgeek.com/api";
}

// ── State ─────────────────────────────────────────────────────────────

const state = {
  token: sessionStorage.getItem(TOKEN_KEY),
  email: sessionStorage.getItem(EMAIL_KEY),
};

function setSession(token, email) {
  state.token = token;
  state.email = email;
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(EMAIL_KEY, email);
}

function clearSession() {
  state.token = null;
  state.email = null;
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(EMAIL_KEY);
}

// ── API fetcher ───────────────────────────────────────────────────────

async function api(method, path, body) {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && state.token) {
    // Token expired or revoked — kick back to login.
    clearSession();
    location.hash = "";
    render();
    throw new ApiError(401, { error: "unauthorized" });
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      // Non-JSON response body (e.g. an HTML error page from a proxy).
      // Surface it as `raw` so the caller can still inspect it.
      data = { raw: text };
    }
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

class ApiError extends Error {
  constructor(status, data) {
    super(`HTTP ${status}`);
    this.status = status;
    this.data = data;
  }
}

// ── Utilities ─────────────────────────────────────────────────────────

// Wraps an async callback so it can be used as a DOM event handler.
// Addresses the "floating promise" lint: DOM listeners ignore the
// returned Promise, which would swallow rejections. We attach a
// .catch so any thrown error surfaces in the console.
function asyncHandler(fn) {
  return (e) => {
    fn(e).catch((err) => console.error(err));
  };
}

function applyElAttr(node, key, value) {
  if (key === "class") node.className = value;
  else if (key === "html") node.innerHTML = value;
  else if (key === "text") node.textContent = value;
  else if (key.startsWith("on") && typeof value === "function") {
    node.addEventListener(key.slice(2).toLowerCase(), value);
  } else {
    node.setAttribute(key, value);
  }
}

function appendElChild(node, child) {
  if (child == null || child === false) return;
  node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
}

const el = (tag, attrs = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    applyElAttr(node, k, v);
  }
  const kids = Array.isArray(children) ? children : [children];
  for (const c of kids) appendElChild(node, c);
  return node;
};

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  // Lima timezone (America/Lima = UTC−5, no DST) for display, since
  // that's where Martín reads this. ISO roundtrip stays UTC.
  return d.toLocaleString("es-PE", {
    timeZone: "America/Lima",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  });
}

// Pager strip shared by every paginated view. `filters` is mutated
// in place (offset is bumped before onReload fires) so the caller
// keeps using the same object reference across reloads.
function renderPager(slot, filters, returned, onReload) {
  slot.innerHTML = "";
  const first = filters.offset + 1;
  const last = filters.offset + returned;
  const info = returned === 0 ? "0 filas" : `${first}–${last}`;
  const prev = el("button", {
    disabled: filters.offset === 0,
    onClick: () => {
      filters.offset = Math.max(0, filters.offset - filters.limit);
      onReload();
    },
  }, "← Anterior");
  const next = el("button", {
    disabled: returned < filters.limit,
    onClick: () => {
      filters.offset += filters.limit;
      onReload();
    },
  }, "Siguiente →");
  slot.appendChild(el("div", { class: "pager" }, [
    el("span", { class: "page-info", text: info }),
    prev, next,
  ]));
}

// View renderers are async (they fetch on mount). The top-level
// router calls them fire-and-forget, so this helper gives each view
// a sync `reload` that handlers can call without producing a
// floating-promise warning.
function syncReload(asyncReload) {
  return () => {
    asyncReload().catch((err) => console.error(err));
  };
}

function badge(status) {
  const cls = {
    pending: "badge-pending",
    approved: "badge-approved",
    rejected: "badge-rejected",
    active: "badge-active",
  }[status] ?? "badge-pending";
  return el("span", { class: `badge ${cls}` }, status);
}

function parseHashRoute() {
  const raw = location.hash.replace(/^#/, "");
  if (raw.startsWith("recover=")) {
    return { view: "recover", token: raw.slice("recover=".length) };
  }
  const path = raw.startsWith("/") ? raw.slice(1) : raw;
  const [view, ...rest] = path.split("/");
  return { view: view || "metrics", rest };
}

function setRoute(view) {
  location.hash = `#/${view}`;
}

// ── Renderers: shell ──────────────────────────────────────────────────

const root = () => document.getElementById("app");

function render() {
  root().innerHTML = "";
  const route = parseHashRoute();

  if (route.view === "recover") {
    root().appendChild(renderRecover(route.token));
    return;
  }

  if (!state.token) {
    root().appendChild(renderLogin());
    return;
  }

  root().appendChild(renderTopNav(route.view));
  const main = el("main");
  root().appendChild(main);

  const views = {
    metrics: renderMetrics,
    trials: renderTrials,
    suggestions: renderSuggestions,
    policies: renderPolicies,
    privacy: renderPrivacy,
  };
  const fn = views[route.view] ?? renderMetrics;
  // Async view renderers run fire-and-forget: each one handles its
  // own loading / error states inside the panel, so we attach a
  // catch-all here just to surface unexpected throws in the console.
  fn(main).catch((err) => console.error(err));
}

function renderTopNav(activeView) {
  const tabs = [
    ["metrics", "Panel"],
    ["trials", "Trials"],
    ["suggestions", "Sugerencias"],
    ["policies", "Políticas"],
    ["privacy", "Privacidad"],
  ];
  const tabEls = tabs.map(([v, label]) =>
    el("a", {
      href: `#/${v}`,
      class: v === activeView ? "active" : "",
      text: label,
    }),
  );
  const env = location.hostname.includes("learnedgeek") || location.hostname === "localhost" ? "staging" : "prod";
  return el("nav", { class: "top" }, [
    el("div", { class: "brand" }, [
      el("span", { class: "brand-logo", text: "FC" }),
      el("span", { class: "brand-name", text: "Admin" }),
      el("span", { class: "brand-env", text: env }),
    ]),
    el("div", { class: "nav-tabs" }, tabEls),
    el("div", { class: "nav-right" }, [
      el("span", { class: "nav-user", text: state.email ?? "" }),
      el("button", {
        class: "btn-logout",
        onClick: () => { clearSession(); location.hash = ""; render(); },
      }, "Salir"),
    ]),
  ]);
}

// ── View: login ───────────────────────────────────────────────────────

function renderLogin() {
  const wrap = el("div", { class: "center-card" });
  const card = el("div", { class: "card" });
  wrap.appendChild(card);

  let mode = "login"; // "login" | "forgot"

  const alertSlot = el("div");

  function setAlert(text, cls = "alert-err") {
    alertSlot.innerHTML = "";
    if (text) alertSlot.appendChild(el("div", { class: `alert ${cls}`, text }));
  }

  function drawLogin() {
    card.innerHTML = "";
    card.appendChild(el("h1", { text: "FitCheck Admin" }));
    card.appendChild(el("p", { class: "sub", text: "Inicia sesión para continuar" }));
    card.appendChild(alertSlot);

    const email = el("input", { type: "email", required: true, autocomplete: "email" });
    const password = el("input", { type: "password", required: true, autocomplete: "current-password" });
    const submit = el("button", { class: "btn-primary", type: "submit", text: "Iniciar sesión" });

    const form = el("form", {
      onSubmit: asyncHandler(async (e) => {
        e.preventDefault();
        submit.disabled = true;
        setAlert("");
        try {
          const out = await api("POST", "/admin/login", {
            email: email.value, password: password.value,
          });
          setSession(out.token, email.value);
          location.hash = "#/metrics";
          render();
        } catch (err) {
          if (err.status === 401) setAlert("Correo o contraseña incorrectos.");
          else if (err.status === 400) setAlert("Datos inválidos.");
          else setAlert("Error de conexión. Intenta de nuevo.");
          submit.disabled = false;
        }
      }),
    }, [
      el("div", { class: "form-field" }, [
        el("label", { text: "Correo" }), email,
      ]),
      el("div", { class: "form-field" }, [
        el("label", { text: "Contraseña" }), password,
      ]),
      submit,
      el("button", {
        type: "button", class: "btn-link",
        onClick: () => { mode = "forgot"; draw(); },
        text: "¿Olvidaste tu contraseña?",
      }),
    ]);
    card.appendChild(form);
    email.focus();
  }

  function drawForgot() {
    card.innerHTML = "";
    card.appendChild(el("h1", { text: "Recuperar acceso" }));
    card.appendChild(el("p", { class: "sub", text: "Te enviaremos un enlace para restablecer tu contraseña." }));
    card.appendChild(alertSlot);

    const email = el("input", { type: "email", required: true, autocomplete: "email" });
    const submit = el("button", { class: "btn-primary", type: "submit", text: "Enviar enlace" });

    const form = el("form", {
      onSubmit: asyncHandler(async (e) => {
        e.preventDefault();
        submit.disabled = true;
        setAlert("");
        try {
          await api("POST", "/admin/request-recovery", { email: email.value });
          setAlert(
            "Si ese correo existe, enviaremos un enlace en un momento. Revisa tu bandeja.",
            "alert-ok",
          );
        } catch {
          setAlert("Error de conexión. Intenta de nuevo.");
        } finally {
          submit.disabled = false;
        }
      }),
    }, [
      el("div", { class: "form-field" }, [
        el("label", { text: "Correo" }), email,
      ]),
      submit,
      el("button", {
        type: "button", class: "btn-link",
        onClick: () => { mode = "login"; draw(); },
        text: "← Volver al inicio de sesión",
      }),
    ]);
    card.appendChild(form);
    email.focus();
  }

  function draw() { mode === "login" ? drawLogin() : drawForgot(); }
  draw();
  return wrap;
}

// ── View: recovery landing ────────────────────────────────────────────

function renderRecover(token) {
  const wrap = el("div", { class: "center-card" });
  const card = el("div", { class: "card" });
  wrap.appendChild(card);

  card.appendChild(el("h1", { text: "Nueva contraseña" }));
  card.appendChild(el("p", { class: "sub", text: "Elige una contraseña nueva de al menos 12 caracteres." }));

  const alertSlot = el("div");
  card.appendChild(alertSlot);

  const pw1 = el("input", { type: "password", required: true, autocomplete: "new-password", minlength: "12" });
  const pw2 = el("input", { type: "password", required: true, autocomplete: "new-password", minlength: "12" });
  const submit = el("button", { class: "btn-primary", type: "submit", text: "Guardar y entrar" });

  function setAlert(text, cls = "alert-err") {
    alertSlot.innerHTML = "";
    if (text) alertSlot.appendChild(el("div", { class: `alert ${cls}`, text }));
  }

  const form = el("form", {
    onSubmit: asyncHandler(async (e) => {
      e.preventDefault();
      setAlert("");
      if (pw1.value !== pw2.value) { setAlert("Las contraseñas no coinciden."); return; }
      if (pw1.value.trim().length < 12) { setAlert("Mínimo 12 caracteres."); return; }
      submit.disabled = true;
      try {
        const out = await api("POST", "/admin/recover", {
          token, password: pw1.value,
        });
        // Server returns a fresh JWT; log us in and go to the dashboard.
        // We don't know the admin's email here (the token doesn't echo
        // it), so leave the email slot empty until next login.
        setSession(out.token, "");
        history.replaceState(null, "", location.pathname);
        location.hash = "#/metrics";
        render();
      } catch (err) {
        if (err.status === 400) {
          const reason = err.data?.error ?? "invalid_token";
          const msg = {
            invalid_body: "Datos inválidos.",
            invalid_token: "Enlace inválido o ya usado.",
            token_expired: "El enlace expiró. Solicita uno nuevo.",
          }[reason] ?? "No se pudo restablecer la contraseña.";
          setAlert(msg);
        } else {
          setAlert("Error de conexión. Intenta de nuevo.");
        }
        submit.disabled = false;
      }
    }),
  }, [
    el("div", { class: "form-field" }, [el("label", { text: "Contraseña nueva" }), pw1]),
    el("div", { class: "form-field" }, [el("label", { text: "Repite la contraseña" }), pw2]),
    submit,
    el("button", {
      type: "button", class: "btn-link",
      onClick: () => { history.replaceState(null, "", location.pathname); location.hash = ""; render(); },
      text: "← Cancelar",
    }),
  ]);
  card.appendChild(form);
  pw1.focus();
  return wrap;
}

// ── View: metrics ─────────────────────────────────────────────────────

async function renderMetrics(main) {
  main.appendChild(el("div", { class: "page-header" }, [
    el("div", {}, [
      el("div", { class: "page-title", text: "Panel" }),
      el("div", { class: "page-sub", text: "Resumen de actividad de FitCheck" }),
    ]),
  ]));

  const slot = el("div", { class: "tiles" }, [
    el("div", { class: "loading", text: "Cargando…" }),
  ]);
  main.appendChild(slot);

  try {
    const m = await api("GET", "/admin/metrics");
    slot.innerHTML = "";
    const tiles = [
      ["Usuarios totales", m.totalUsers],
      ["Nuevos hoy", m.newUsersToday],
      ["Trials activos", m.activeTrials],
      ["Trials expirados", m.expiredTrials],
      ["Análisis (histórico)", m.totalAnalysesAllTime],
      ["Sugerencias pendientes", m.pendingSuggestions],
    ];
    for (const [label, value] of tiles) {
      slot.appendChild(el("div", { class: "tile" }, [
        el("div", { class: "tile-label", text: label }),
        el("div", { class: "tile-value", text: String(value ?? 0) }),
      ]));
    }
  } catch (err) {
    slot.innerHTML = "";
    slot.appendChild(el("div", { class: "alert alert-err", text: "No se pudo cargar el panel." }));
  }
}

// ── View: trials ──────────────────────────────────────────────────────

async function renderTrials(main) {
  const filters = { status: "", email: "", limit: 100, offset: 0 };

  main.appendChild(el("div", { class: "page-header" }, [
    el("div", {}, [
      el("div", { class: "page-title", text: "Trials" }),
      el("div", { class: "page-sub", text: "Solicitudes, aprobaciones y ajustes de cuota" }),
    ]),
  ]));

  const statusSel = el("select", {}, [
    el("option", { value: "", text: "Todos los estados" }),
    el("option", { value: "pending", text: "Pendientes" }),
    el("option", { value: "approved", text: "Aprobados" }),
    el("option", { value: "rejected", text: "Rechazados" }),
  ]);
  const emailInp = el("input", { type: "search", placeholder: "Filtrar por correo exacto" });
  const countLbl = el("span", { class: "count" });

  const bar = el("div", { class: "filters" }, [
    statusSel, emailInp,
    el("span", { class: "spacer" }), countLbl,
  ]);
  main.appendChild(bar);

  const tableSlot = el("div");
  main.appendChild(tableSlot);

  const pagerSlot = el("div");
  main.appendChild(pagerSlot);

  const reload = syncReload(async () => {
    tableSlot.innerHTML = "";
    tableSlot.appendChild(el("div", { class: "loading", text: "Cargando…" }));
    const qs = new URLSearchParams();
    if (filters.status) qs.set("status", filters.status);
    if (filters.email) qs.set("email", filters.email);
    qs.set("limit", String(filters.limit));
    qs.set("offset", String(filters.offset));
    try {
      const rows = await api("GET", `/admin/trials?${qs}`);
      drawTable(rows);
      countLbl.textContent = `${rows.length} resultado${rows.length === 1 ? "" : "s"}`;
      renderPager(pagerSlot, filters, rows.length, reload);
    } catch {
      tableSlot.innerHTML = "";
      tableSlot.appendChild(el("div", { class: "alert alert-err", text: "No se pudieron cargar los trials." }));
    }
  });

  function drawTable(rows) {
    tableSlot.innerHTML = "";
    if (!rows.length) {
      tableSlot.appendChild(el("div", { class: "empty", text: "Sin resultados." }));
      return;
    }
    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { text: "ID" }),
        el("th", { text: "Correo" }),
        el("th", { text: "Estado" }),
        el("th", { text: "Solicitado" }),
        el("th", { text: "Revisado" }),
        el("th", { text: "Cuota" }),
        el("th", { text: "" }),
      ]),
    ]);
    const tbody = el("tbody");
    for (const r of rows) tbody.appendChild(trialRow(r));
    const table = el("table", {}, [thead, tbody]);
    tableSlot.appendChild(el("div", { class: "table-wrap" }, [table]));
  }

  function trialRow(r) {
    const tr = el("tr");
    tr.appendChild(el("td", { class: "mono", text: String(r.id) }));
    const emailCell = el("td", {}, [
      el("div", { class: "email", text: r.email }),
      r.notes ? el("div", { class: "notes", text: r.notes }) : null,
    ]);
    tr.appendChild(emailCell);
    tr.appendChild(el("td", {}, [badge(r.status)]));
    tr.appendChild(el("td", { class: "mono", text: fmtDate(r.requestedAt) }));
    tr.appendChild(el("td", { class: "mono", text: fmtDate(r.reviewedAt) }));
    tr.appendChild(el("td", { class: "num", text: `${r.analysesUsed ?? 0}/${r.analysesLimit ?? 0}` }));

    const actions = el("td", { class: "actions" });
    if (r.status !== "approved") {
      actions.appendChild(el("button", {
        class: "btn-sm approve",
        onClick: () => confirmAction("Aprobar trial",
          `¿Aprobar el trial #${r.id} (${r.email})?`,
          async () => { await api("POST", `/admin/trials/${r.id}/approve`); reload(); }),
      }, "Aprobar"));
    }
    if (r.status !== "rejected") {
      actions.appendChild(el("button", {
        class: "btn-sm reject",
        onClick: () => rejectWithNotes(r, reload),
      }, "Rechazar"));
    }
    actions.appendChild(el("button", {
      class: "btn-sm",
      onClick: () => editQuota(r, reload),
    }, "Cuota"));
    tr.appendChild(actions);
    return tr;
  }

  statusSel.addEventListener("change", () => { filters.status = statusSel.value; filters.offset = 0; reload(); });
  let debounceId;
  emailInp.addEventListener("input", () => {
    clearTimeout(debounceId);
    debounceId = setTimeout(() => { filters.email = emailInp.value.trim(); filters.offset = 0; reload(); }, 300);
  });

  reload();
}

// ── Modal helpers (used by Trials) ────────────────────────────────────

function showModal(buildBody) {
  const overlay = el("div", { class: "modal-overlay" });
  const modal = el("div", { class: "modal" });
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  function close() { overlay.remove(); }
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  buildBody(modal, close);
}

function confirmAction(title, message, onConfirm) {
  showModal((modal, close) => {
    modal.appendChild(el("h2", { text: title }));
    modal.appendChild(el("p", { text: message }));
    modal.appendChild(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn-secondary", onClick: close }, "Cancelar"),
      el("button", {
        class: "btn-primary",
        onClick: asyncHandler(async () => {
          try { await onConfirm(); close(); }
          catch { alert("Error al ejecutar la acción."); }
        }),
      }, "Confirmar"),
    ]));
  });
}

function rejectWithNotes(row, reload) {
  showModal((modal, close) => {
    const notes = el("textarea", {
      rows: "3",
      placeholder: "Motivo (opcional, máx 500 caracteres)",
      style: "width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border-2); border-radius: 6px; padding: 10px; font: inherit; resize: vertical;",
      maxlength: "500",
    });
    modal.appendChild(el("h2", { text: "Rechazar trial" }));
    modal.appendChild(el("p", { text: `Trial #${row.id} — ${row.email}` }));
    modal.appendChild(notes);
    modal.appendChild(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn-secondary", onClick: close }, "Cancelar"),
      el("button", {
        class: "btn-danger",
        onClick: asyncHandler(async () => {
          try {
            await api("POST", `/admin/trials/${row.id}/reject`, {
              notes: notes.value.trim() || undefined,
            });
            close(); reload();
          } catch { alert("Error al rechazar."); }
        }),
      }, "Rechazar"),
    ]));
    notes.focus();
  });
}

function editQuota(row, reload) {
  showModal((modal, close) => {
    const used = el("input", {
      type: "number", min: "0", max: "100000", value: String(row.analysesUsed ?? 0),
      style: "width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border-2); border-radius: 6px; padding: 10px; font: inherit;",
    });
    const limit = el("input", {
      type: "number", min: "0", max: "100000", value: String(row.analysesLimit ?? 0),
      style: "width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border-2); border-radius: 6px; padding: 10px; font: inherit;",
    });
    modal.appendChild(el("h2", { text: "Ajustar cuota" }));
    modal.appendChild(el("p", { text: `Trial #${row.id} — ${row.email}` }));
    modal.appendChild(el("div", { class: "form-field" }, [
      el("label", { text: "Análisis usados" }), used,
    ]));
    modal.appendChild(el("div", { class: "form-field" }, [
      el("label", { text: "Límite" }), limit,
    ]));
    modal.appendChild(el("div", { class: "modal-actions" }, [
      el("button", { class: "btn-secondary", onClick: close }, "Cancelar"),
      el("button", {
        class: "btn-primary",
        onClick: asyncHandler(async () => {
          const u = Number.parseInt(used.value, 10);
          const l = Number.parseInt(limit.value, 10);
          if (Number.isNaN(u) || Number.isNaN(l)) { alert("Valores inválidos."); return; }
          try {
            await api("PATCH", `/admin/trials/${row.id}`, {
              analysesUsed: u, analysesLimit: l,
            });
            close(); reload();
          } catch { alert("Error al actualizar cuota."); }
        }),
      }, "Guardar"),
    ]));
    used.focus();
  });
}

// ── View: suggestions ─────────────────────────────────────────────────

async function renderSuggestions(main) {
  const filters = { status: "", limit: 200, offset: 0 };

  main.appendChild(el("div", { class: "page-header" }, [
    el("div", {}, [
      el("div", { class: "page-title", text: "Sugerencias" }),
      el("div", { class: "page-sub", text: "Las aprobaciones/rechazos se gestionan desde el correo de notificación." }),
    ]),
  ]));

  const statusSel = el("select", {}, [
    el("option", { value: "", text: "Todos los estados" }),
    el("option", { value: "pending", text: "Pendientes" }),
    el("option", { value: "approved", text: "Aprobadas" }),
    el("option", { value: "rejected", text: "Rechazadas" }),
  ]);
  const countLbl = el("span", { class: "count" });
  main.appendChild(el("div", { class: "filters" }, [
    statusSel, el("span", { class: "spacer" }), countLbl,
  ]));

  const slot = el("div");
  main.appendChild(slot);

  const reload = syncReload(async () => {
    slot.innerHTML = "";
    slot.appendChild(el("div", { class: "loading", text: "Cargando…" }));
    const qs = new URLSearchParams();
    if (filters.status) qs.set("status", filters.status);
    qs.set("limit", String(filters.limit));
    try {
      const rows = await api("GET", `/admin/suggestions?${qs}`);
      countLbl.textContent = `${rows.length} resultado${rows.length === 1 ? "" : "s"}`;
      slot.innerHTML = "";
      if (!rows.length) { slot.appendChild(el("div", { class: "empty", text: "Sin sugerencias." })); return; }
      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "ID" }),
          el("th", { text: "Usuario" }),
          el("th", { text: "Estado" }),
          el("th", { text: "Enviada" }),
          el("th", { text: "Sugerencia" }),
        ]),
      ]);
      const tbody = el("tbody");
      for (const r of rows) {
        const userCell = el("td", {}, [
          el("div", { class: "email", text: r.userName || "—" }),
          el("div", { class: "notes", text: r.userEmail || "" }),
        ]);
        const sugCell = el("td", { style: "max-width: 480px; white-space: normal;" }, [
          document.createTextNode(r.text || "—"),
          r.aiCategory ? el("div", { class: "notes", text: `IA: ${r.aiCategory}` }) : null,
        ]);
        tbody.appendChild(el("tr", {}, [
          el("td", { class: "mono", text: String(r.id) }),
          userCell,
          el("td", {}, [badge(r.status)]),
          el("td", { class: "mono", text: fmtDate(r.createdAt) }),
          sugCell,
        ]));
      }
      slot.appendChild(el("div", { class: "table-wrap" }, [el("table", {}, [thead, tbody])]));
    } catch {
      slot.innerHTML = "";
      slot.appendChild(el("div", { class: "alert alert-err", text: "No se pudieron cargar las sugerencias." }));
    }
  });

  statusSel.addEventListener("change", () => { filters.status = statusSel.value; reload(); });
  reload();
}

// ── View: policies ────────────────────────────────────────────────────

async function renderPolicies(main) {
  main.appendChild(el("div", { class: "page-header" }, [
    el("div", {}, [
      el("div", { class: "page-title", text: "Políticas" }),
      el("div", { class: "page-sub", text: "Versiones de la política de privacidad vigentes y pasadas." }),
    ]),
  ]));

  const slot = el("div", {}, [el("div", { class: "loading", text: "Cargando…" })]);
  main.appendChild(slot);

  try {
    const rows = await api("GET", "/admin/policies");
    slot.innerHTML = "";
    if (!rows.length) { slot.appendChild(el("div", { class: "empty", text: "Sin políticas." })); return; }
    const thead = el("thead", {}, [
      el("tr", {}, [
        el("th", { text: "Tipo" }),
        el("th", { text: "Versión" }),
        el("th", { text: "Código" }),
        el("th", { text: "Entrada en vigor" }),
        el("th", { text: "Próxima revisión" }),
        el("th", { text: "Estado" }),
      ]),
    ]);
    const tbody = el("tbody");
    for (const r of rows) {
      tbody.appendChild(el("tr", {}, [
        el("td", { text: r.type || "—" }),
        el("td", { class: "mono", text: r.version || "—" }),
        el("td", { class: "mono", text: r.referenceCode || "—" }),
        el("td", { class: "mono", text: fmtDate(r.effectiveDate) }),
        el("td", { class: "mono", text: fmtDate(r.nextReviewDate) }),
        el("td", {}, [r.isActive ? badge("active") : el("span", { class: "badge", text: "inactive" })]),
      ]));
    }
    slot.appendChild(el("div", { class: "table-wrap" }, [el("table", {}, [thead, tbody])]));
  } catch {
    slot.innerHTML = "";
    slot.appendChild(el("div", { class: "alert alert-err", text: "No se pudieron cargar las políticas." }));
  }
}

// ── View: privacy acceptances ─────────────────────────────────────────

async function renderPrivacy(main) {
  const filters = { limit: 100, offset: 0 };

  main.appendChild(el("div", { class: "page-header" }, [
    el("div", {}, [
      el("div", { class: "page-title", text: "Aceptaciones de privacidad" }),
      el("div", { class: "page-sub", text: "Registro de aceptaciones individuales (auditoría)." }),
    ]),
  ]));

  const tableSlot = el("div");
  main.appendChild(tableSlot);
  const pagerSlot = el("div");
  main.appendChild(pagerSlot);

  const reload = syncReload(async () => {
    tableSlot.innerHTML = "";
    tableSlot.appendChild(el("div", { class: "loading", text: "Cargando…" }));
    const qs = new URLSearchParams();
    qs.set("limit", String(filters.limit));
    qs.set("offset", String(filters.offset));
    try {
      const rows = await api("GET", `/admin/privacy-acceptances?${qs}`);
      tableSlot.innerHTML = "";
      if (!rows.length) {
        tableSlot.appendChild(el("div", { class: "empty", text: "Sin registros." }));
        renderPager(pagerSlot, filters, 0, reload);
        return;
      }
      const thead = el("thead", {}, [
        el("tr", {}, [
          el("th", { text: "ID" }),
          el("th", { text: "Versión" }),
          el("th", { text: "Código" }),
          el("th", { text: "Aceptada" }),
          el("th", { text: "IP" }),
          el("th", { text: "Dispositivo" }),
        ]),
      ]);
      const tbody = el("tbody");
      for (const r of rows) {
        tbody.appendChild(el("tr", {}, [
          el("td", { class: "mono", text: String(r.id) }),
          el("td", { class: "mono", text: r.policyVersion || "—" }),
          el("td", { class: "mono", text: r.referenceCode || "—" }),
          el("td", { class: "mono", text: fmtDate(r.acceptedAt) }),
          el("td", { class: "mono", text: r.ipAddress || "—" }),
          el("td", { style: "max-width: 320px;", text: r.deviceInfo || "—" }),
        ]));
      }
      tableSlot.appendChild(el("div", { class: "table-wrap" }, [el("table", {}, [thead, tbody])]));
      renderPager(pagerSlot, filters, rows.length, reload);
    } catch {
      tableSlot.innerHTML = "";
      tableSlot.appendChild(el("div", { class: "alert alert-err", text: "No se pudieron cargar los registros." }));
    }
  });

  reload();
}

// ── Boot ──────────────────────────────────────────────────────────────

window.addEventListener("hashchange", render);
render();
