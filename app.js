let mlDataBase = null;
let mlData = null;
let nombresMap = {};
let diaActual = "domingo";
let deferredInstallPrompt = null;
let jornadasExtra = [];

// Contadores por posición (índice 0 = Pos 1°, índice 45 = Pos 46°) discriminados por turno
let posManana = new Array(46).fill(0);
let posNoche = new Array(46).fill(0);

// "cloud" (bruma ponderada por zonas, por defecto), "hbar" (lista horizontal), "bar" (barras)
let tipoGrafico = "cloud";
let filtroTurnoGrafico = "manana"; // "manana" (por defecto, sin ruido de tarde/noche), "ambos", "noche"
let ventanaGrafico = 3; // 3, 5 o 0 (todos)
let pestanaActiva = "pronostico";

const COLOR_MANANA = "#fbbf24";
const COLOR_NOCHE = "#c084fc";

const STORAGE_KEY = "asistencia_46_jornadas_extra_v1";
const BRUMA_HISTORY_KEY = "asistencia_46_bruma_historial_v1";

let historialBruma = [];

function cargarJornadasGuardadas() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function guardarJornadasExtra() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(jornadasExtra));
  } catch (_) {}
}

function cargarHistorialBruma() {
  try {
    const raw = localStorage.getItem(BRUMA_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function guardarHistorialBruma() {
  try {
    localStorage.setItem(BRUMA_HISTORY_KEY, JSON.stringify(historialBruma));
  } catch (_) {}
}

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  const btn = document.getElementById("btn-instalar");
  if (btn) {
    btn.textContent = "⬇ Instalar";
    btn.classList.remove("installed");
  }
});

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  const btn = document.getElementById("btn-instalar");
  if (btn) {
    btn.textContent = "✓ Instalada";
    btn.classList.add("installed");
  }
  document.getElementById("install-help").classList.add("hidden");
});

function manejarClickInstalar() {
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  if (isStandalone) return;

  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    deferredInstallPrompt.userChoice.finally(() => {
      deferredInstallPrompt = null;
    });
    return;
  }

  const helpBox = document.getElementById("install-help");
  const helpText = document.getElementById("install-help-text");
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent);

  if (isIOS) {
    helpText.textContent = "En iPhone/iPad: tocá Compartir (flecha hacia arriba) y elegí 'Agregar a inicio'.";
  } else if (!location.protocol.startsWith("http")) {
    helpText.textContent = "Subí la carpeta a Netlify o GitHub Pages (HTTPS) para que Chrome habilite la instalación directa.";
  } else {
    helpText.textContent = "Abrí el menú del navegador (⋮ arriba a la derecha) y tocá 'Instalar aplicación' o 'Agregar a la pantalla principal'.";
  }
  helpBox.classList.remove("hidden");
}

function determinarCampoDiaPorFecha(fechaStr) {
  if (!fechaStr) return "prob_domingo";
  const dt = new Date(fechaStr + "T12:00:00");
  if (isNaN(dt.getTime())) return "prob_domingo";
  return dt.getDay() === 3 ? "prob_miercoles" : "prob_domingo";
}

function recalcularConJornadasExtra() {
  if (!mlDataBase) return;
  const baseRanking = mlDataBase.ranking.map((r) => ({ ...r }));
  let totalJornadas = mlDataBase.total_jornadas || 200;
  let cupoProm = mlDataBase.cupo_promedio || 11.19;
  let ultimaFecha = mlDataBase.actualizado_hasta || "";
  let proxDom = mlDataBase.proxima_fecha_domingo || "";
  let proxMie = mlDataBase.proxima_fecha_miercoles || "";

  posManana = new Array(46).fill(0);
  posNoche = new Array(46).fill(0);

  const byId = {};
  baseRanking.forEach((item) => { byId[item.id] = item; });

  // A) Registrar posiciones en historialBruma (persiste aunque limpies las cargas)
  if (historialBruma.length > 0) {
    const winBrumaInicio = ventanaGrafico > 0 ? Math.max(0, historialBruma.length - ventanaGrafico) : 0;
    historialBruma.forEach((h, idxH) => {
      const turno = h.turno === "noche" ? "noche" : "manana";
      const enVentana = idxH >= winBrumaInicio;
      const posiciones = Array.isArray(h.posiciones) ? h.posiciones : [];
      if (enVentana) {
        posiciones.forEach((pos) => {
          const pNum = Number(pos);
          if (pNum >= 1 && pNum <= 46) {
            if (turno === "noche") posNoche[pNum - 1] += 1;
            else posManana[pNum - 1] += 1;
          }
        });
      }
    });
  }

  // B) Aplicar jornadasExtra pendientes de consolidar en pronostico_ml.json
  if (jornadasExtra.length > 0) {
    jornadasExtra.forEach((j) => {
      const turno = j.turno === "noche" ? "noche" : "manana";

      const campoOrden = j.dia === "miercoles"
        ? "prob_miercoles"
        : (j.dia === "domingo" ? "prob_domingo" : determinarCampoDiaPorFecha(j.fecha));

      const listaVigente = [...baseRanking].sort((a, b) => b[campoOrden] - a[campoOrden]);
      const posAntes = {};
      listaVigente.forEach((item, idx) => {
        posAntes[item.id] = idx + 1;
      });

      const asistSet = new Set((j.asistentes || []).map(Number));
      const acertadas = [];

      asistSet.forEach((idAsist) => {
        const pos = posAntes[idAsist];
        if (pos >= 1 && pos <= 46) {
          acertadas.push(pos);
        }
      });

      acertadas.sort((a, b) => a - b);
      j._posicionesAcertadas = acertadas;

      // Sincronizar o actualizar registro equivalente en historialBruma
      const existeIdx = historialBruma.findIndex(
        (h) => h.fecha === j.fecha && (h.turno || "manana") === turno && JSON.stringify(h.asistentes || []) === JSON.stringify([...asistSet].sort((a,b)=>a-b))
      );
      const registroBruma = {
        fecha: j.fecha,
        turno,
        dia: j.dia || determinarCampoDiaPorFecha(j.fecha),
        asistentes: [...asistSet].sort((a, b) => a - b),
        posiciones: acertadas
      };
      if (existeIdx >= 0) {
        historialBruma[existeIdx] = registroBruma;
      } else {
        historialBruma.push(registroBruma);
      }

      // 2) Actualizar faltas, porcentajes y conteo de jornadas
      totalJornadas += 1;
      const cantAsist = asistSet.size;
      cupoProm = Number((((cupoProm * (totalJornadas - 1)) + cantAsist) / totalJornadas).toFixed(2));
      if (j.fecha) ultimaFecha = j.fecha;

      Object.keys(byId).forEach((idStr) => {
        const idNum = Number(idStr);
        const item = byId[idNum];
        const fue = asistSet.has(idNum);
        if (fue) {
          item.faltas = 0;
          item.prob_domingo = Number(Math.min(85, item.prob_domingo + 1.8).toFixed(1));
          item.prob_miercoles = Number(Math.min(85, item.prob_miercoles + 1.8).toFixed(1));
        } else {
          item.faltas = (item.faltas || 0) + 1;
          const delta = item.faltas <= 5 ? 0.35 : -0.45;
          item.prob_domingo = Number(Math.max(4.0, Math.min(85, item.prob_domingo + delta)).toFixed(1));
          item.prob_miercoles = Number(Math.max(4.0, Math.min(85, item.prob_miercoles + delta)).toFixed(1));
        }
      });

      const sumDom = baseRanking.reduce((s, x) => s + x.prob_domingo, 0) || 1;
      const factorDom = (cupoProm * 100) / sumDom;
      const sumMie = baseRanking.reduce((s, x) => s + x.prob_miercoles, 0) || 1;
      const factorMie = (cupoProm * 100) / sumMie;

      baseRanking.forEach((x) => {
        x.prob_domingo = Number(Math.min(90, Math.max(2, x.prob_domingo * factorDom)).toFixed(1));
        x.prob_miercoles = Number(Math.min(90, Math.max(2, x.prob_miercoles * factorMie)).toFixed(1));
      });

      if (j.fecha) {
        const dt = new Date(j.fecha + "T12:00:00");
        if (!isNaN(dt.getTime())) {
          const dDom = new Date(dt);
          const offDom = (7 - dDom.getDay()) % 7 || 7;
          dDom.setDate(dDom.getDate() + offDom);
          proxDom = dDom.toISOString().slice(0, 10);

          const dMie = new Date(dt);
          const offMie = (3 - dMie.getDay() + 7) % 7 || 7;
          dMie.setDate(dMie.getDate() + offMie);
          proxMie = dMie.toISOString().slice(0, 10);
        }
      }
    });
  }

  guardarHistorialBruma();
  posManana = new Array(46).fill(0);
  posNoche = new Array(46).fill(0);
  if (historialBruma.length > 0) {
    const winBrumaInicio = ventanaGrafico > 0 ? Math.max(0, historialBruma.length - ventanaGrafico) : 0;
    historialBruma.forEach((h, idxH) => {
      if (idxH >= winBrumaInicio) {
        const turno = h.turno === "noche" ? "noche" : "manana";
        (h.posiciones || []).forEach((pos) => {
          const pNum = Number(pos);
          if (pNum >= 1 && pNum <= 46) {
            if (turno === "noche") posNoche[pNum - 1] += 1;
            else posManana[pNum - 1] += 1;
          }
        });
      }
    });
  }

  const cupoObj = Math.max(1, Math.round(cupoProm));
  const ordDom = [...baseRanking].sort((a, b) => b.prob_domingo - a.prob_domingo);
  const ordMie = [...baseRanking].sort((a, b) => b.prob_miercoles - a.prob_miercoles);

  const patronDom = jornadasExtra.length > 0
    ? ordDom.slice(0, cupoObj).map((x) => x.faltas).sort((a, b) => a - b)
    : (mlDataBase.patron_faltas_domingo || ordDom.slice(0, cupoObj).map((x) => x.faltas).sort((a, b) => a - b));

  const patronMie = jornadasExtra.length > 0
    ? ordMie.slice(0, cupoObj).map((x) => x.faltas).sort((a, b) => a - b)
    : (mlDataBase.patron_faltas_miercoles || ordMie.slice(0, cupoObj).map((x) => x.faltas).sort((a, b) => a - b));

  mlData = {
    ...mlDataBase,
    actualizado_hasta: ultimaFecha,
    total_jornadas: totalJornadas,
    cupo_promedio: cupoProm,
    cupo_objetivo: cupoObj,
    proxima_fecha_domingo: proxDom,
    proxima_fecha_miercoles: proxMie,
    patron_faltas_domingo: patronDom,
    patron_faltas_miercoles: patronMie,
    ranking: baseRanking
  };
}

function construirGrillaAsistentes() {
  const grid = document.getElementById("grilla-asistentes");
  if (!grid) return;
  let html = "";
  for (let id = 1; id <= 46; id++) {
    html += `
      <label class="asist-check">
        <input type="checkbox" value="${id}" class="chk-asist" />
        <span><strong>${id}</strong> ${getNombre(id)}</span>
      </label>
    `;
  }
  grid.innerHTML = html;
}

function renderizarHistorialExtra() {
  const box = document.getElementById("lista-extra");
  if (!box) return;
  if (jornadasExtra.length === 0) {
    box.innerHTML = `<p class="sim-hint" style="margin-bottom:0;">No hay jornadas futuras cargadas todavía.</p>`;
    return;
  }
  box.innerHTML = jornadasExtra
    .map((j, idx) => {
      const esNoche = j.turno === "noche";
      const turnoBadge = esNoche
        ? `<span class="badge-turno-n">🌙 Noche</span>`
        : `<span class="badge-turno-m">☀ Mañana</span>`;
      const posTxt = (j._posicionesAcertadas && j._posicionesAcertadas.length > 0)
        ? `Puestos: ${j._posicionesAcertadas.map((p) => p + "°").join(", ")}`
        : "";
      return `
        <div class="extra-item">
          <div>
            <strong>#${idx + 1} · ${j.fecha}</strong> ${turnoBadge} (${(j.asistentes || []).length} pres.):
            <span>IDs ${(j.asistentes || []).join(", ") || "ninguno"}</span>
            <span style="color:var(--accent); display:block;">${posTxt}</span>
          </div>
          <button type="button" class="btn-mini-del" data-idx="${idx}" title="Borrar esta jornada">✕</button>
        </div>
      `;
    })
    .join("");

  box.querySelectorAll(".btn-mini-del").forEach((btn) => {
    btn.addEventListener("click", () => {
      const i = Number(btn.getAttribute("data-idx"));
      jornadasExtra.splice(i, 1);
      guardarJornadasExtra();
      recalcularConJornadasExtra();
      actualizarCabecera();
      renderizar();
      renderizarHistorialExtra();
      renderizarGraficoPosiciones();
    });
  });
}

function guardarNuevaJornada(e) {
  e.preventDefault();
  const fechaInput = document.getElementById("inp-fecha").value;
  const turnoVal = document.getElementById("sel-turno").value || "manana";
  const textoIds = document.getElementById("inp-ids").value.trim();
  const checkedIds = Array.from(document.querySelectorAll(".chk-asist:checked")).map((c) => Number(c.value));

  let parsedIds = [...checkedIds];
  if (textoIds) {
    textoIds.split(/[,;\s]+/).forEach((tok) => {
      const n = Number(tok.replace("#", "").trim());
      if (Number.isInteger(n) && n >= 1 && n <= 46 && !parsedIds.includes(n)) {
        parsedIds.push(n);
      }
    });
  }
  parsedIds.sort((a, b) => a - b);

  const fechaFinal = fechaInput || mlData.proxima_fecha_domingo || "2026-12-06";
  jornadasExtra.push({
    fecha: fechaFinal,
    turno: turnoVal,
    dia: diaActual,
    asistentes: parsedIds
  });

  guardarJornadasExtra();
  recalcularConJornadasExtra();
  actualizarCabecera();
  renderizar();
  renderizarHistorialExtra();
  renderizarGraficoPosiciones();

  const ultima = jornadasExtra[jornadasExtra.length - 1];
  const puestosStr = (ultima._posicionesAcertadas || []).map((p) => `${p}°`).join(", ") || "ninguno";
  const labelTurno = turnoVal === "noche" ? "Noche" : "Mañana";

  document.querySelectorAll(".chk-asist").forEach((c) => { c.checked = false; });
  document.getElementById("inp-ids").value = "";
  const msg = document.getElementById("msg-carga");
  msg.textContent = `Guardada ${fechaFinal} (${labelTurno}, ${parsedIds.length} asist.). Posiciones: ${puestosStr}.`;
}

function descargarArchivoJson(nombreArchivo, objetoDatos) {
  const blob = new Blob([JSON.stringify(objetoDatos, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = nombreArchivo;
  a.click();
  URL.revokeObjectURL(url);
}

function exportarExtraJson() {
  const hoy = new Date().toISOString().slice(0, 10);
  const payloadJornadas = {
    jornadas: jornadasExtra,
    posiciones_manana_1_a_46: posManana,
    posiciones_noche_1_a_46: posNoche
  };
  const payloadBruma = {
    exportado_en: hoy,
    historial_bruma: historialBruma,
    posiciones_manana_1_a_46: posManana,
    posiciones_noche_1_a_46: posNoche
  };

  descargarArchivoJson("jornadas_turnos_posiciones_46.json", payloadJornadas);
  setTimeout(() => {
    descargarArchivoJson(`bruma_total_${hoy}.json`, payloadBruma);
  }, 220);

  const msg = document.getElementById("msg-carga");
  if (msg) {
    msg.textContent = `Exportados: jornadas_turnos_posiciones_46.json y bruma_total_${hoy}.json.`;
  }
}

function borrarTodasExtra() {
  if (!jornadasExtra.length) return;
  jornadasExtra = [];
  guardarJornadasExtra();
  recalcularConJornadasExtra();
  actualizarCabecera();
  renderizar();
  renderizarHistorialExtra();
  renderizarGraficoPosiciones();
  document.getElementById("msg-carga").textContent = "Se borraron las cargas pendientes; el historial de bruma y posiciones se mantiene.";
}

function calcularDensidadBruma(arr) {
  // Suavizado Gaussiano (KDE) sobre 1..46 para transformar puntos aislados en zonas de concentración tipo mapa de calor Uber
  const sigma = 2.15;
  const twoSigmaSq = 2 * sigma * sigma;
  const densidad = new Array(46).fill(0);
  for (let x = 0; x < 46; x++) {
    let suma = 0;
    for (let i = 0; i < 46; i++) {
      if (arr[i] > 0) {
        const d = x - i;
        suma += arr[i] * Math.exp(-(d * d) / twoSigmaSq);
      }
    }
    densidad[x] = suma;
  }
  return densidad;
}

function obtenerSerieActiva() {
  if (filtroTurnoGrafico === "manana") return [...posManana];
  if (filtroTurnoGrafico === "noche") return [...posNoche];
  return posManana.map((m, i) => m + posNoche[i]);
}

function renderizarGraficoPosiciones() {
  const fuenteBruma = historialBruma.length > 0 ? historialBruma : jornadasExtra;
  const tramo = ventanaGrafico > 0 ? fuenteBruma.slice(-ventanaGrafico) : fuenteBruma;
  const tramoFiltrado = filtroTurnoGrafico === "ambos"
    ? tramo
    : tramo.filter((j) => (filtroTurnoGrafico === "noche" ? j.turno === "noche" : j.turno !== "noche"));

  const serie = obtenerSerieActiva();
  const densidad = calcularDensidadBruma(serie);

  const totalHits = serie.reduce((a, b) => a + b, 0);
  const maxSerie = Math.max(...serie, 1);
  const maxDens = Math.max(...densidad, 0.001);

  // Calcular concentración por las 5 zonas del padrón (1-11, 12-22, 23-33, 34-44, 45-46)
  const definicionZonas = [
    { nombre: "Z1 (1-11)", ini: 0, fin: 10 },
    { nombre: "Z2 (12-22)", ini: 11, fin: 21 },
    { nombre: "Z3 (23-33)", ini: 22, fin: 32 },
    { nombre: "Z4 (34-44)", ini: 33, fin: 43 },
    { nombre: "Z5 (45-46)", ini: 44, fin: 45 }
  ];

  const pesosZonas = definicionZonas.map((z) => {
    let suma = 0;
    for (let k = z.ini; k <= z.fin; k++) suma += densidad[k];
    return { ...z, peso: suma };
  });
  const totalPesoZonas = pesosZonas.reduce((acc, z) => acc + z.peso, 0) || 1;

  // Zona más caliente y pico de bruma
  let zonaTop = "—";
  let picoStr = "—";
  if (totalHits > 0) {
    const mejorZ = [...pesosZonas].sort((a, b) => b.peso - a.peso)[0];
    const pctZ = Math.round((mejorZ.peso / totalPesoZonas) * 100);
    zonaTop = `${mejorZ.nombre.split(" ")[0]} (${pctZ}%)`;

    const idxPico = densidad.indexOf(Math.max(...densidad));
    const rIni = Math.max(1, idxPico + 1 - 2);
    const rFin = Math.min(46, idxPico + 1 + 2);
    picoStr = `${rIni}°–${rFin}°`;
  }

  const lbl1 = document.getElementById("lbl-stat-1");
  if (lbl1) {
    lbl1.textContent = filtroTurnoGrafico === "manana"
      ? "Jor. Mañana"
      : (filtroTurnoGrafico === "noche" ? "Jor. Noche" : "Jor. Totales");
  }
  const elM = document.getElementById("chart-stat-manana");
  if (elM) elM.textContent = `${tramoFiltrado.length} (${totalHits})`;
  const elMej = document.getElementById("chart-stat-mejor");
  if (elMej) elMej.textContent = zonaTop;
  const elPico = document.getElementById("chart-stat-pico");
  if (elPico) elPico.textContent = picoStr;

  // Renderizar tarjetas compactas de las 5 zonas
  const zonasBox = document.getElementById("zonas-resumen");
  if (zonasBox) {
    zonasBox.innerHTML = pesosZonas.map((z) => {
      const pct = totalHits > 0 ? Math.round((z.peso / totalPesoZonas) * 100) : 0;
      const alpha = totalHits > 0 ? Math.min(0.45, 0.08 + (pct / 100) * 0.65) : 0.06;
      const borderCol = pct >= 28 ? "rgba(239,68,68,0.65)" : (pct >= 18 ? "rgba(249,115,22,0.45)" : "rgba(148,163,184,0.18)");
      return `
        <div style="background:rgba(249,115,22,${alpha.toFixed(2)}); border:1px solid ${borderCol}; border-radius:8px; padding:6px 4px; text-align:center;">
          <div style="font-size:10px; color:#cbd5e1; font-weight:600;">${z.nombre.split(" ")[0]}</div>
          <div style="font-size:12px; font-weight:700; color:#fff;">${pct}%</div>
          <div style="font-size:9px; color:#94a3b8;">${z.ini + 1}–${z.fin + 1}</div>
        </div>
      `;
    }).join("");
  }

  const hbarEl = document.getElementById("hbar-posiciones");
  const canvasWrap = document.getElementById("canvas-wrap");

  if (tipoGrafico === "hbar") {
    if (canvasWrap) canvasWrap.classList.add("hidden");
    if (hbarEl) {
      hbarEl.classList.remove("hidden");
      hbarEl.innerHTML = Array.from({ length: 46 }, (_, idx) => {
        const pos = idx + 1;
        const val = serie[idx];
        const densNorm = totalHits > 0 ? Math.round((densidad[idx] / maxDens) * 100) : 0;
        const wBar = Math.min(100, densNorm);
        return `
          <div class="hbar-row">
            <span class="hbar-pos">${pos}°</span>
            <div class="hbar-bars">
              <div class="hbar-track"><div class="hbar-fill-m" style="width:${wBar}%; background: linear-gradient(90deg, #fbbf24, #ef4444);"></div></div>
            </div>
            <div class="hbar-nums">
              <span class="num-m">${val}</span>
            </div>
          </div>
        `;
      }).join("");
    }
    return;
  }

  if (hbarEl) hbarEl.classList.add("hidden");
  if (canvasWrap) canvasWrap.classList.remove("hidden");

  const canvas = document.getElementById("canvas-posiciones");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(300, rect.width || 320);
  const height = 235;

  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const padLeft = 14;
  const padRight = 14;
  const padTop = 18;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const slotW = plotW / 46;

  // Fondo sutil dividido en las 5 zonas
  definicionZonas.forEach((z, idxZ) => {
    const x0 = padLeft + z.ini * slotW;
    const wZ = (z.fin - z.ini + 1) * slotW;
    ctx.fillStyle = idxZ % 2 === 0 ? "rgba(15, 23, 42, 0.55)" : "rgba(30, 41, 59, 0.35)";
    ctx.fillRect(x0, padTop, wZ, plotH);
    if (idxZ > 0) {
      ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x0, padTop);
      ctx.lineTo(x0, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  });

  if (tipoGrafico === "cloud") {
    // 1) Capa de Bruma / Nubes de calor estilo Uber Driver
    if (totalHits > 0) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";

      for (let i = 0; i < 46; i++) {
        const dNorm = densidad[i] / maxDens; // 0..1
        if (dNorm < 0.08) continue;

        const cx = padLeft + (i + 0.5) * slotW;
        const cy = padTop + plotH * (0.58 - dNorm * 0.22);
        const radius = slotW * (2.6 + dNorm * 3.4);

        const grad = ctx.createRadialGradient(cx, cy, radius * 0.08, cx, cy, radius);
        if (dNorm >= 0.72) {
          grad.addColorStop(0, `rgba(239, 68, 68, ${(0.34 * dNorm).toFixed(3)})`);
          grad.addColorStop(0.45, `rgba(249, 115, 22, ${(0.22 * dNorm).toFixed(3)})`);
          grad.addColorStop(1, "rgba(249, 115, 22, 0)");
        } else if (dNorm >= 0.38) {
          grad.addColorStop(0, `rgba(245, 158, 11, ${(0.26 * dNorm).toFixed(3)})`);
          grad.addColorStop(0.55, `rgba(251, 191, 36, ${(0.12 * dNorm).toFixed(3)})`);
          grad.addColorStop(1, "rgba(251, 191, 36, 0)");
        } else {
          grad.addColorStop(0, `rgba(250, 204, 21, ${(0.16 * dNorm).toFixed(3)})`);
          grad.addColorStop(1, "rgba(250, 204, 21, 0)");
        }

        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // 2) Curva suave de envolvente de densidad encima de la bruma
      ctx.beginPath();
      for (let i = 0; i < 46; i++) {
        const cx = padLeft + (i + 0.5) * slotW;
        const dNorm = densidad[i] / maxDens;
        const cy = padTop + plotH - dNorm * (plotH * 0.78) - 6;
        if (i === 0) ctx.moveTo(cx, cy);
        else ctx.lineTo(cx, cy);
      }
      ctx.strokeStyle = "rgba(253, 224, 71, 0.75)";
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // 3) Destellos puntuales discretos donde cayó el sorteo
      for (let i = 0; i < 46; i++) {
        if (serie[i] > 0) {
          const cx = padLeft + (i + 0.5) * slotW;
          const dNorm = densidad[i] / maxDens;
          const cy = padTop + plotH - dNorm * (plotH * 0.78) - 6;
          ctx.beginPath();
          ctx.arc(cx, cy, 2.3 + Math.min(2, serie[i] * 0.6), 0, Math.PI * 2);
          ctx.fillStyle = "#ffffff";
          ctx.fill();
        }
      }
    } else {
      ctx.fillStyle = "#64748b";
      ctx.font = "12px sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Sin datos cargados para este filtro de turno", width / 2, padTop + plotH / 2);
    }
  } else {
    // Barras limpias de la serie seleccionada
    const yMax = Math.max(3, maxSerie + 1);
    for (let i = 0; i < 46; i++) {
      const val = serie[i];
      const hVal = (val / yMax) * plotH;
      const x = padLeft + i * slotW + 1.5;
      const w = Math.max(2, slotW - 3);
      const baseY = padTop + plotH;

      if (val > 0) {
        ctx.fillStyle = filtroTurnoGrafico === "noche" ? COLOR_NOCHE : COLOR_MANANA;
        ctx.fillRect(x, baseY - hVal, w, hVal);
      } else {
        ctx.fillStyle = "rgba(148, 163, 184, 0.14)";
        ctx.fillRect(x, baseY - 1.5, w, 1.5);
      }
    }
  }

  // Eje X limpio (1 al 46)
  ctx.fillStyle = "#94a3b8";
  ctx.font = "10px sans-serif";
  ctx.textAlign = "center";
  const ticks = [1, 6, 11, 17, 22, 28, 33, 39, 44, 46];
  ticks.forEach((pos) => {
    const cx = padLeft + (pos - 0.5) * slotW;
    ctx.fillText(String(pos), cx, height - 8);
  });
}

function cambiarPestana(nombreTab) {
  pestanaActiva = nombreTab;
  const viewPron = document.getElementById("view-pronostico");
  const viewGraf = document.getElementById("view-grafico");
  const btnPron = document.getElementById("tab-btn-pronostico");
  const btnGraf = document.getElementById("tab-btn-grafico");

  if (nombreTab === "grafico") {
    viewPron.classList.add("hidden");
    viewGraf.classList.remove("hidden");
    btnPron.classList.remove("active");
    btnGraf.classList.add("active");
    renderizarGraficoPosiciones();
  } else {
    viewGraf.classList.add("hidden");
    viewPron.classList.remove("hidden");
    btnGraf.classList.remove("active");
    btnPron.classList.add("active");
  }
}

async function iniciar() {
  try {
    jornadasExtra = cargarJornadasGuardadas();
    historialBruma = cargarHistorialBruma();
    const [resMl, resNom] = await Promise.all([
      fetch("pronostico_ml.json", { cache: "no-store" }),
      fetch("nombres_46.json", { cache: "no-store" }).catch(() => null)
    ]);

    if (!resMl.ok) throw new Error("No se pudo cargar pronostico_ml.json");
    mlDataBase = await resMl.json();

    if (resNom && resNom.ok) {
      const listaNom = await resNom.json();
      listaNom.forEach((item) => {
        nombresMap[item.id] = item.nombre;
      });
    }

    recalcularConJornadasExtra();
    construirGrillaAsistentes();
    renderizarHistorialExtra();
    renderizarGraficoPosiciones();

    const inpFecha = document.getElementById("inp-fecha");
    if (inpFecha && mlData.proxima_fecha_domingo) {
      inpFecha.value = mlData.proxima_fecha_domingo;
    }

    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
    if (isStandalone) {
      const btn = document.getElementById("btn-instalar");
      btn.textContent = "✓ App";
      btn.classList.add("installed");
    }

    actualizarCabecera();
    renderizar();
  } catch (err) {
    document.getElementById("meta-info").textContent = "Error cargando datos: " + err.message;
  }
}

function getNombre(id) {
  return nombresMap[id] || `Integrante #${id}`;
}

function actualizarCabecera() {
  const extraTag = jornadasExtra.length > 0 ? ` (+${jornadasExtra.length} cargadas)` : "";
  document.getElementById("meta-info").textContent =
    `${mlData.total_jornadas} jornadas · ${mlData.actualizado_hasta}${extraTag}`;
  document.getElementById("lbl-fecha-dom").textContent = mlData.proxima_fecha_domingo || "";
  document.getElementById("lbl-fecha-mie").textContent = mlData.proxima_fecha_miercoles || "";
  document.getElementById("stat-cupo").textContent = mlData.cupo_objetivo || 11;
  document.getElementById("stat-jornadas").textContent = mlData.total_jornadas || 0;
}

function getOrdenadoPorDia(dia) {
  const campo = dia === "domingo" ? "prob_domingo" : "prob_miercoles";
  return [...mlData.ranking].sort((a, b) => b[campo] - a[campo]);
}

function renderizar() {
  if (!mlData) return;
  const campo = diaActual === "domingo" ? "prob_domingo" : "prob_miercoles";
  const cupo = mlData.cupo_objetivo || 11;
  const ordenados = getOrdenadoPorDia(diaActual);

  const top11 = ordenados.slice(0, cupo);
  const esperanza = top11.reduce((acc, it) => acc + it[campo] / 100, 0);
  document.getElementById("stat-esperanza").textContent = esperanza.toFixed(2);

  const patron = diaActual === "domingo"
    ? (mlData.patron_faltas_domingo || top11.map((x) => x.faltas).sort((a, b) => a - b))
    : (mlData.patron_faltas_miercoles || top11.map((x) => x.faltas).sort((a, b) => a - b));

  const chipsEl = document.getElementById("patron-chips");
  chipsEl.innerHTML = patron.map((f) => `<span class="chip">${f}</span>`).join("");

  const q = document.getElementById("buscador").value.trim().toLowerCase();
  const bloque = document.getElementById("filtro-bloque").value;

  const top11Ids = new Set(top11.map((x) => x.id));
  const posGlobal = {};
  ordenados.forEach((it, idx) => {
    posGlobal[it.id] = idx + 1;
  });

  const filtrados = ordenados.filter((it) => {
    if (bloque !== "TODOS" && it.bloque !== bloque) return false;
    if (!q) return true;
    const nombre = getNombre(it.id).toLowerCase();
    return String(it.id) === q || `#${it.id}`.includes(q) || nombre.includes(q);
  });

  document.getElementById("contador-lista").textContent = `${filtrados.length}`;

  const listaEl = document.getElementById("lista-ranking");
  const maxProb = Math.max(...ordenados.map((x) => x[campo]), 1);

  listaEl.innerHTML = filtrados
    .map((it) => {
      const prob = it[campo];
      const ancho = Math.min(100, Math.round((prob / maxProb) * 100));
      const esTop = top11Ids.has(it.id);
      const pos = posGlobal[it.id];
      return `
        <article class="row-item ${esTop ? "top11" : ""}">
          <div class="pos-num">#${pos}</div>
          <div class="person-main">
            <div class="person-top">
              <span class="person-id">${it.id}</span>
              <span class="person-name">${getNombre(it.id)}</span>
              <span class="tag-bloque">${it.bloque}</span>
            </div>
            <div class="bar-track">
              <div class="bar-fill" style="width:${ancho}%"></div>
            </div>
          </div>
          <div class="person-right">
            <span class="prob-val">${prob.toFixed(1)}%</span>
            <span class="faltas-val">${it.faltas} ${it.faltas === 1 ? "falta" : "faltas"}</span>
          </div>
        </article>
      `;
    })
    .join("");
}

function sortearSinReposicion() {
  if (!mlData) return;
  const campo = diaActual === "domingo" ? "prob_domingo" : "prob_miercoles";
  const cupo = mlData.cupo_objetivo || 11;

  const pool = mlData.ranking.map((it) => ({
    ...it,
    peso: Math.max(0.5, it[campo])
  }));

  const elegidos = [];
  for (let k = 0; k < cupo && pool.length > 0; k++) {
    const suma = pool.reduce((acc, x) => acc + x.peso, 0);
    let r = Math.random() * suma;
    let idxElegido = 0;
    for (let i = 0; i < pool.length; i++) {
      r -= pool[i].peso;
      if (r <= 0) {
        idxElegido = i;
        break;
      }
    }
    elegidos.push(pool[idxElegido]);
    pool.splice(idxElegido, 1);
  }

  elegidos.sort((a, b) => a.id - b.id);
  const resEl = document.getElementById("sim-resultado");
  resEl.classList.remove("hidden");
  resEl.innerHTML = elegidos
    .map((it) => `<span class="sim-pill">#${it.id} ${getNombre(it.id)} (${it.faltas}f)</span>`)
    .join("");
}

document.getElementById("btn-dom").addEventListener("click", () => {
  diaActual = "domingo";
  document.getElementById("btn-dom").classList.add("active");
  document.getElementById("btn-mie").classList.remove("active");
  renderizar();
});

document.getElementById("btn-mie").addEventListener("click", () => {
  diaActual = "miercoles";
  document.getElementById("btn-mie").classList.add("active");
  document.getElementById("btn-dom").classList.remove("active");
  renderizar();
});

document.getElementById("buscador").addEventListener("input", renderizar);
document.getElementById("filtro-bloque").addEventListener("change", renderizar);
document.getElementById("btn-simular").addEventListener("click", sortearSinReposicion);
document.getElementById("btn-instalar").addEventListener("click", manejarClickInstalar);
document.getElementById("btn-cerrar-help").addEventListener("click", () => {
  document.getElementById("install-help").classList.add("hidden");
});

document.getElementById("btn-toggle-carga").addEventListener("click", () => {
  document.getElementById("panel-carga").classList.toggle("hidden");
});

document.getElementById("form-jornada").addEventListener("submit", guardarNuevaJornada);
document.getElementById("btn-exportar-extra").addEventListener("click", exportarExtraJson);
document.getElementById("btn-borrar-extra").addEventListener("click", borrarTodasExtra);

document.getElementById("tab-btn-pronostico").addEventListener("click", () => cambiarPestana("pronostico"));
document.getElementById("tab-btn-grafico").addEventListener("click", () => cambiarPestana("grafico"));

function actualizarHintGrafico() {
  const hint = document.getElementById("chart-window-hint");
  if (!hint) return;
  const txtTurno = filtroTurnoGrafico === "manana"
    ? "Solo Mañana"
    : (filtroTurnoGrafico === "noche" ? "Solo Noche" : "Mañana + Noche");
  const txtWin = ventanaGrafico === 0 ? "Todas las jornadas" : `Últ. ${ventanaGrafico}`;
  hint.innerHTML = `Bruma de densidad ponderada (<strong>${txtWin} · ${txtTurno}</strong>): resalta concentraciones calientes por zona entre el <strong>1° y el 46°</strong> sin ruido puntual.`;
}

function setTurnoGrafico(turno) {
  filtroTurnoGrafico = turno;
  document.getElementById("btn-turno-manana").classList.toggle("active", turno === "manana");
  document.getElementById("btn-turno-ambos").classList.toggle("active", turno === "ambos");
  document.getElementById("btn-turno-noche").classList.toggle("active", turno === "noche");
  actualizarHintGrafico();
  renderizarGraficoPosiciones();
}

function setTipoGrafico(tipo) {
  tipoGrafico = tipo;
  document.getElementById("btn-chart-cloud").classList.toggle("active", tipo === "cloud");
  document.getElementById("btn-chart-hbar").classList.toggle("active", tipo === "hbar");
  document.getElementById("btn-chart-bar").classList.toggle("active", tipo === "bar");
  renderizarGraficoPosiciones();
}

function setVentanaGrafico(n) {
  ventanaGrafico = n;
  document.getElementById("btn-win-3").classList.toggle("active", n === 3);
  document.getElementById("btn-win-5").classList.toggle("active", n === 5);
  document.getElementById("btn-win-all").classList.toggle("active", n === 0);
  actualizarHintGrafico();
  recalcularConJornadasExtra();
  renderizarGraficoPosiciones();
}

document.getElementById("btn-turno-manana").addEventListener("click", () => setTurnoGrafico("manana"));
document.getElementById("btn-turno-ambos").addEventListener("click", () => setTurnoGrafico("ambos"));
document.getElementById("btn-turno-noche").addEventListener("click", () => setTurnoGrafico("noche"));

document.getElementById("btn-win-3").addEventListener("click", () => setVentanaGrafico(3));
document.getElementById("btn-win-5").addEventListener("click", () => setVentanaGrafico(5));
document.getElementById("btn-win-all").addEventListener("click", () => setVentanaGrafico(0));

document.getElementById("btn-chart-cloud").addEventListener("click", () => setTipoGrafico("cloud"));
document.getElementById("btn-chart-hbar").addEventListener("click", () => setTipoGrafico("hbar"));
document.getElementById("btn-chart-bar").addEventListener("click", () => setTipoGrafico("bar"));

window.addEventListener("resize", () => {
  if (pestanaActiva === "grafico" && tipoGrafico !== "hbar") renderizarGraficoPosiciones();
});

iniciar();
