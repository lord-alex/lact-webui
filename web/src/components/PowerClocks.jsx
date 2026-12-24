import React, { useEffect, useRef, useState } from "react";
import { apiGet, apiPut, apiPost, defaultGpuConfig, loadVfBase, saveVfBase, hasVfOverrides } from "../lib/api.js";
import { ConfirmBox } from "./FanControl.jsx";

const CONFIRM_WINDOW_MS = 4500; // daemon auto-reverts after 5s

const PERF_LEVELS = [
  { value: "auto", label: "Auto" },
  { value: "low", label: "Low" },
  { value: "high", label: "High" },
  { value: "highest", label: "Highest" },
  { value: "manual", label: "Manual" },
  { value: "profile_standard", label: "Profile: Standard" },
  { value: "profile_min_sclk", label: "Profile: Min core clock" },
  { value: "profile_min_mclk", label: "Profile: Min VRAM clock" },
  { value: "profile_peak", label: "Profile: Peak" },
];

const POWER_MIZER_LABELS = {
  Auto: "Auto",
  Adaptive: "Adaptive",
  PreferMaximumPerformance: "Prefer maximum performance",
  PreferConsistentPerformance: "Prefer consistent performance",
};

const CLOCK_DOMAIN_FIELDS = [
  ["xbar_clock_offset", "XBAR clock (MHz)"],
  ["sys_clock_offset", "SYS clock (MHz)"],
  ["xbar_voltage_offset", "XBAR voltage (mV)"],
  ["sys_voltage_offset", "SYS voltage (mV)"],
];

const POWER_STATE_KINDS = [
  { key: "core_clock", responseKey: "core", activeKey: "core", label: "Core clock states" },
  { key: "memory_clock", responseKey: "vram", activeKey: "memory", label: "VRAM clock states" },
];

export function PowerClocksModal({ gpuId, gpuName, onClose }) {
  const [config, setConfig] = useState(null);
  const [stats, setStats] = useState(null);
  const [clocks, setClocks] = useState(null);
  const [info, setInfo] = useState(null);
  const [powerStates, setPowerStates] = useState(null);
  const [baseTable, setBaseTable] = useState(() => loadVfBase(gpuId));
  const [ppModes, setPpModes] = useState([]);
  const [error, setError] = useState(null);
  const [applying, setApplying] = useState(false);
  const [pending, setPending] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [note, setNote] = useState(null);

  useEffect(() => {
    let alive = true;
    const id = encodeURIComponent(gpuId);
    Promise.all([
      apiGet(`/api/devices/${id}/config`).then((c) => c ?? defaultGpuConfig()),
      fetch(`/api/devices/${id}/clocks`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ])
      .then(([cfg, clks]) => {
        if (!alive) return;
        setConfig(cfg);
        if (clks) {
          setClocks(clks);
          syncBaseTable(gpuId, cfg, clks, setBaseTable);
        }
      })
      .catch((e) => alive && setError(e.message));
    fetchStatsOnce(gpuId).then((s) => alive && s && setStats(s));
    fetch(`/api/devices/${id}/pp-modes`)
      .then((r) => r.json())
      .then((p) => alive && setPpModes(p.modes ?? []))
      .catch(() => {});
    apiGet(`/api/devices/${id}/info`)
      .then((i) => alive && setInfo(i))
      .catch(() => {});
    apiGet(`/api/devices/${id}/power-states`)
      .then((p) => alive && setPowerStates(p))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [gpuId]);

  async function fetchStatsOnce(gpuId) {
    return new Promise((resolve) => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${location.host}/api/devices/${encodeURIComponent(gpuId)}/stream`);
      const timer = setTimeout(() => {
        ws.close();
        resolve(null);
      }, 2500);
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.stats) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.stats);
          }
        } catch {
          /* ignore */
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
    });
  }

  const patchConfig = (fn) => setConfig((c) => ({ ...c, ...fn(c) }));

  async function handleApply() {
    setApplying(true);
    setError(null);
    try {
      await apiPut(`/api/devices/${encodeURIComponent(gpuId)}/config`, config);
      setPending(true);
      setCountdown(Math.round(CONFIRM_WINDOW_MS / 1000));
    } catch (e) {
      setError(e.message);
    } finally {
      setApplying(false);
    }
  }

  const handleConfirm = async (command) => {
    try {
      await apiPost(`/api/devices/${encodeURIComponent(gpuId)}/confirm`, { command });
      setPending(false);
      setCountdown(0);
      if (command === "confirm") {
        setNote("Settings saved.");
      } else {
        setNote("Settings reverted.");
      }
      // The daemon's clocks table reflects applied overrides, so re-read it
      // (and the config) to show the post-apply state without a page reload.
      const id = encodeURIComponent(gpuId);
      const [cfg, clks] = await Promise.all([
        apiGet(`/api/devices/${id}/config`).then((c) => c ?? defaultGpuConfig()),
        fetch(`/api/devices/${id}/clocks`)
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null),
      ]);
      setConfig(cfg);
      if (clks) {
        setClocks(clks);
        syncBaseTable(gpuId, cfg, clks, setBaseTable);
      }
      apiGet(`/api/devices/${id}/power-states`)
        .then(setPowerStates)
        .catch(() => {});
    } catch (e) {
      setError(e.message);
      setPending(false);
      setCountdown(0);
    }
  };

  const countdownRef = useRef(handleConfirm);
  countdownRef.current = handleConfirm;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      setCountdown((c) => {
        if (c <= 1) {
          clearInterval(t);
          countdownRef.current("revert");
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [pending]);

  const power = stats?.power;
  // Performance level and power states are AMD (amdgpu) options; Nvidia uses PowerMizer.
  const isAmd = gpuId.startsWith("1002:");
  const curvesAvailable = gcnLevels(baseTable ?? clocks, "sclk_levels") != null;
  const nvTable = clocks?.table?.type === "nvidia" ? clocks.table.value : null;
  const nvOffsetRange = nvClockOffsetRange(nvTable);
  const hasNvClockControls = Boolean(
    nvTable &&
      (hasKeys(nvTable.gpu_offsets) ||
        hasKeys(nvTable.mem_offsets) ||
        nvTable.voltage_boost ||
        hasKeys(nvTable.clock_domains) ||
        (Array.isArray(nvTable.gpu_vf_curve) && nvTable.gpu_vf_curve.length > 0)),
  );
  const uma = info?.drm_info?.amd_uma_carveout;
  const showPowerStates =
    isAmd &&
    powerStates &&
    ((powerStates.core?.length ?? 0) > 0 || (powerStates.vram?.length ?? 0) > 0);
  const powerMizerModes = stats?.supported_power_mizer_modes ?? [];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Power & Clocks — {gpuName}</h2>
          <button className="icon-btn" onClick={onClose} title="Close" type="button">
            ✕
          </button>
        </div>

        {error && <div className="error-banner">{error}</div>}
        {note && <div className="note-banner">{note}</div>}

        {pending ? (
          <ConfirmBox countdown={countdown} onConfirm={() => handleConfirm("confirm")} onRevert={() => handleConfirm("revert")} />
        ) : config ? (
          <>
            <section className="pc-section">
              <h3>Power limit</h3>
              {power?.cap_max != null ? (
                <PowerCap config={config} patchConfig={patchConfig} power={power} />
              ) : (
                <div className="muted">Power limit control is not available for this GPU.</div>
              )}
            </section>

            {isAmd && (
              <section className="pc-section">
                <h3>Performance level</h3>
                <select
                  value={config.performance_level ?? ""}
                  onChange={(e) => {
                    const v = e.target.value || null;
                    patchConfig((c) => ({
                      performance_level: v,
                      // Non-manual performance levels reset power state selection,
                      // and the daemon errors if power_states is set without Manual.
                      ...(v !== "manual" ? { power_states: {} } : {}),
                    }));
                  }}
                >
                  <option value="">(driver default)</option>
                  {PERF_LEVELS.map((l) => (
                    <option key={l.value} value={l.value}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </section>
            )}

            {powerMizerModes.length > 0 && (
              <section className="pc-section">
                <h3>PowerMizer mode</h3>
                <div className="form-row">
                  <span className="form-label">Mode</span>
                  <select
                    value={config.power_mizer_mode ?? ""}
                    onChange={(e) => patchConfig(() => ({ power_mizer_mode: e.target.value || null }))}
                  >
                    <option value="">(driver default / Auto)</option>
                    {(config.power_mizer_mode && !powerMizerModes.includes(config.power_mizer_mode)
                      ? [config.power_mizer_mode, ...powerMizerModes]
                      : powerMizerModes
                    ).map((m) => (
                      <option key={m} value={m}>
                        {POWER_MIZER_LABELS[m] ?? m}
                      </option>
                    ))}
                  </select>
                </div>
                {stats?.active_power_mizer_mode && (
                  <div className="muted" style={{ marginTop: 6 }}>
                    Active: {POWER_MIZER_LABELS[stats.active_power_mizer_mode] ?? stats.active_power_mizer_mode}
                  </div>
                )}
              </section>
            )}

            {ppModes.length > 0 && (
              <section className="pc-section">
                <h3>Power profile mode</h3>
                <select
                  value={config.power_profile_mode_index ?? ""}
                  onChange={(e) => patchConfig(() => ({ power_profile_mode_index: e.target.value === "" ? null : Number(e.target.value) }))}
                >
                  <option value="">(unchanged)</option>
                  {ppModes.map((m) => (
                    <option key={m.index} value={m.index}>
                      {m.index} — {m.name}
                    </option>
                  ))}
                </select>
              </section>
            )}

            {showPowerStates && (
              <section className="pc-section">
                <h3>Power states</h3>
                <div className="muted" style={{ marginBottom: 8 }}>
                  Toggling a state sets performance level to Manual. At least one state per clock must stay enabled.
                </div>
                {POWER_STATE_KINDS.map((kind) => {
                  const list = powerStates[kind.responseKey] ?? [];
                  if (list.length === 0) return null;
                  return (
                    <PowerStatesKind
                      key={kind.key}
                      kind={kind}
                      list={list}
                      active={stats?.active_power_states?.[kind.activeKey]}
                      config={config}
                      patchConfig={patchConfig}
                    />
                  );
                })}
              </section>
            )}

            {uma?.options?.length > 0 && (
              <section className="pc-section">
                <h3>UMA carveout (iGPU, requires reboot)</h3>
                <div className="form-row">
                  <span className="form-label">UMA carveout</span>
                  <select
                    value={config.uma_carveout ?? ""}
                    onChange={(e) => patchConfig(() => ({ uma_carveout: e.target.value === "" ? null : Number(e.target.value) }))}
                  >
                    <option value="">(unchanged)</option>
                    {uma.options.map((opt, i) => (
                      <option key={i} value={i}>
                        {opt.name ? `${opt.name} — ` : `Option ${i} — `}
                        {fmtSize(opt.size_bytes)}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="muted" style={{ marginTop: 6 }}>
                  Current: {fmtSize(uma.options[uma.current]?.size_bytes)} · takes effect after reboot
                </div>
              </section>
            )}

            {curvesAvailable ? (
              <>
                <section className="pc-section">
                  <h3>Core clock / voltage curve (SCLK)</h3>
                  <VfCurveTable
                    levels={gcnLevels(baseTable ?? clocks, "sclk_levels")}
                    range={gcnRange(clocks, "vddc")}
                    clockRange={gcnRange(clocks, "sclk")}
                    overrides={config.gpu_vf_curve ?? {}}
                    onChange={(v) => patchConfig(() => ({ gpu_vf_curve: v }))}
                    clockLabel="MHz"
                    voltageLabel="mV"
                  />
                </section>

                <section className="pc-section">
                  <h3>VRAM clock / voltage curve (MCLK)</h3>
                  <VfCurveTable
                    levels={gcnLevels(baseTable ?? clocks, "mclk_levels")}
                    range={gcnRange(clocks, "vddc")}
                    clockRange={gcnRange(clocks, "mclk")}
                    overrides={config.mem_vf_curve ?? {}}
                    onChange={(v) => patchConfig(() => ({ mem_vf_curve: v }))}
                    clockLabel="MHz"
                    voltageLabel="mV"
                  />
                </section>
              </>
            ) : hasNvClockControls ? (
              <>
                <NvidiaClockOffsets table={nvTable} config={config} patchConfig={patchConfig} />
                {nvTable.voltage_boost && (
                  <NvidiaVoltageBoost boost={nvTable.voltage_boost} config={config} patchConfig={patchConfig} />
                )}
                <NvidiaClockDomains domains={nvTable.clock_domains} config={config} patchConfig={patchConfig} />
                {Array.isArray(nvTable.gpu_vf_curve) && nvTable.gpu_vf_curve.length > 0 && (
                  <NvidiaVfCurve
                    points={nvTable.gpu_vf_curve}
                    offsetRange={nvOffsetRange}
                    config={config}
                    patchConfig={patchConfig}
                  />
                )}
              </>
            ) : (
              <section className="pc-section">
                <h3>Clock / voltage offsets</h3>
                <div className="muted">Clocks table is not available for this GPU.</div>
              </section>
            )}

            <div className="modal-footer">
              <button className="btn secondary" onClick={onClose} type="button">
                Cancel
              </button>
              <button className="btn primary" onClick={handleApply} disabled={applying} type="button">
                {applying ? "Applying…" : "Apply"}
              </button>
            </div>
          </>
        ) : (
          <div className="loading">Loading configuration…</div>
        )}
      </div>
    </div>
  );
}

function PowerCap({ config, patchConfig, power }) {
  const useCustom = config.power_cap != null;
  const value = useCustom ? config.power_cap : (power.cap_default ?? power.cap_current ?? 0);

  return (
    <div>
      <label className="switch-row">
        <input
          type="checkbox"
          checked={useCustom}
          onChange={(e) => patchConfig(() => ({ power_cap: e.target.checked ? value : null }))}
        />
        <span>Custom power limit</span>
      </label>
      {useCustom && (
        <div className="form-row" style={{ marginTop: 8 }}>
          <div className="slider-row" style={{ width: "100%" }}>
            <input
              type="range"
              min={power.cap_min ?? 0}
              max={power.cap_max ?? 300}
              step={1}
              value={value}
              onChange={(e) => patchConfig(() => ({ power_cap: Number(e.target.value) }))}
            />
            <span className="slider-value">{value} W</span>
          </div>
        </div>
      )}
      <div className="muted" style={{ marginTop: 6 }}>
        Range: {power.cap_min} – {power.cap_max} W · default {power.cap_default} W
      </div>
    </div>
  );
}

function PowerStatesKind({ kind, list, active, config, patchConfig }) {
  const numericStates = list.filter((s) => stateIndex(s.id) != null);
  const allIndices = numericStates.map((s) => stateIndex(s.id));
  const saved = config.power_states?.[kind.key];
  const enabled = Array.isArray(saved)
    ? saved
    : numericStates.filter((s) => s.enabled).map((s) => stateIndex(s.id));
  const enabledSet = new Set(enabled);
  const enabledNumeric = enabled.filter((i) => allIndices.includes(i));
  const activeKey = levelIdKey(active);

  function toggle(index, checked) {
    let next;
    if (checked) {
      next = Array.from(new Set([...enabled, index])).sort((a, b) => a - b);
    } else {
      next = enabled.filter((i) => i !== index);
    }
    if (next.length === 0) return; // never disable every state
    patchConfig((c) => ({
      performance_level: "manual",
      power_states: { ...(c.power_states ?? {}), [kind.key]: next },
    }));
  }

  return (
    <div className="ps-kind">
      <div className="ps-kind-title">{kind.label}</div>
      <div className="ps-list">
        {list.map((s, i) => {
          const idx = stateIndex(s.id);
          const isNumeric = idx != null;
          const isEnabled = isNumeric ? enabledSet.has(idx) : true;
          const isActive = activeKey != null && levelIdKey(s.id) === activeKey;
          const isLast = isNumeric && isEnabled && enabledNumeric.length <= 1;
          return (
            <label key={i} className={`ps-item${isActive ? " active" : ""}`}>
              <input
                type="checkbox"
                checked={isEnabled}
                disabled={!isNumeric || isLast}
                onChange={(e) => isNumeric && toggle(idx, e.target.checked)}
              />
              <span>{s.value} MHz</span>
              {s.min_value != null && <span className="muted">(min {s.min_value})</span>}
              {!isNumeric && s.id === "Sleep" && <span className="muted">sleep</span>}
              {isActive && <span className="ps-active-badge">active</span>}
            </label>
          );
        })}
      </div>
    </div>
  );
}

function NvidiaClockOffsets({ table, config, patchConfig }) {
  const gpu = table.gpu_offsets ?? {};
  const mem = table.mem_offsets ?? {};
  const pstates = Array.from(new Set([...Object.keys(gpu), ...Object.keys(mem)])).sort(
    (a, b) => Number(a) - Number(b),
  );
  if (pstates.length === 0) return null;

  const setOffset = (field, pstate, raw) =>
    patchConfig((c) => {
      const map = { ...(c[field] ?? {}) };
      if (raw == null) delete map[pstate];
      else map[pstate] = raw;
      return { [field]: map };
    });

  return (
    <section className="pc-section">
      <h3>NVIDIA clock offsets</h3>
      <table className="vf-table">
        <thead>
          <tr>
            <th>P-state</th>
            <th>GPU offset (MHz)</th>
            <th>VRAM offset (MHz)</th>
          </tr>
        </thead>
        <tbody>
          {pstates.map((p) => {
            const g = gpu[p];
            const m = mem[p];
            const gpuConfigured = config.gpu_clock_offsets?.[p];
            const memConfigured = config.mem_clock_offsets?.[p];
            const modified = gpuConfigured !== undefined || memConfigured !== undefined;
            return (
              <tr key={p} className={modified ? "modified" : ""}>
                <td>P{p}</td>
                <td>
                  {g ? (
                    <>
                      <OffsetInput
                        value={gpuConfigured ?? g.current}
                        min={g.min}
                        max={g.max}
                        title={`default ${g.default} · range ${g.min}..${g.max} MHz`}
                        onCommit={(v) => setOffset("gpu_clock_offsets", p, v)}
                        onClear={() => setOffset("gpu_clock_offsets", p, null)}
                      />
                      <span className="muted"> {g.min}..{g.max}</span>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
                <td>
                  {m ? (
                    <>
                      <OffsetInput
                        value={memConfigured ?? m.current}
                        min={m.min}
                        max={m.max}
                        title={`default ${m.default} · range ${m.min}..${m.max} MHz`}
                        onCommit={(v) => setOffset("mem_clock_offsets", p, v)}
                        onClear={() => setOffset("mem_clock_offsets", p, null)}
                      />
                      <span className="muted"> {m.min}..{m.max}</span>
                    </>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="muted" style={{ marginTop: 6 }}>
        Empty input reverts a row to the live offset; only modified offsets are sent.
      </div>
    </section>
  );
}

function NvidiaVoltageBoost({ boost, config, patchConfig }) {
  const useCustom = config.voltage_boost != null;
  const value = useCustom ? config.voltage_boost : boost.current;
  return (
    <section className="pc-section">
      <h3>Voltage boost (NVIDIA)</h3>
      <label className="switch-row">
        <input
          type="checkbox"
          checked={useCustom}
          onChange={(e) => patchConfig(() => ({ voltage_boost: e.target.checked ? value : null }))}
        />
        <span>Custom voltage boost</span>
      </label>
      {useCustom && (
        <div className="form-row" style={{ marginTop: 8 }}>
          <div className="slider-row" style={{ width: "100%" }}>
            <input
              type="range"
              min={boost.min ?? 0}
              max={boost.max ?? 100}
              step={1}
              value={value}
              onChange={(e) => patchConfig(() => ({ voltage_boost: Number(e.target.value) }))}
            />
            <span className="slider-value">{value}%</span>
          </div>
        </div>
      )}
      <div className="muted" style={{ marginTop: 6 }}>
        Range: {boost.min}–{boost.max}% · default {boost.default}% · current {boost.current}%
      </div>
    </section>
  );
}

function NvidiaClockDomains({ domains, config, patchConfig }) {
  if (!domains) return null;
  const fields = CLOCK_DOMAIN_FIELDS.filter(([key]) => domains[key] != null);
  if (fields.length === 0) return null;

  const setDomain = (key, raw) =>
    patchConfig((c) => {
      const next = { ...(c.nvidia_clock_domains ?? {}) };
      if (raw == null) delete next[key];
      else next[key] = raw;
      return { nvidia_clock_domains: next };
    });

  return (
    <section className="pc-section">
      <h3>Clock domain offsets</h3>
      <table className="vf-table">
        <thead>
          <tr>
            <th>Domain</th>
            <th>Offset</th>
            <th>Range</th>
          </tr>
        </thead>
        <tbody>
          {fields.map(([key, label]) => {
            const d = domains[key];
            const configured = config.nvidia_clock_domains?.[key];
            return (
              <tr key={key} className={configured !== undefined ? "modified" : ""}>
                <td>{label}</td>
                <td>
                  <OffsetInput
                    value={configured ?? d.current}
                    min={d.min}
                    max={d.max}
                    title={`default ${d.default} · range ${d.min}..${d.max}`}
                    onCommit={(v) => setDomain(key, v)}
                    onClear={() => setDomain(key, null)}
                  />
                </td>
                <td className="muted">
                  {d.min}..{d.max} (default {d.default})
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function NvidiaVfCurve({ points, offsetRange, config, patchConfig }) {
  const map = config.nvidia_gpu_vf_curve ?? {};
  const setPoint = (index, raw) =>
    patchConfig((c) => {
      const next = { ...(c.nvidia_gpu_vf_curve ?? {}) };
      const key = String(index);
      if (raw == null) delete next[key];
      else next[key] = { clockspeed_offset: raw };
      return { nvidia_gpu_vf_curve: next };
    });
  const modified = Object.keys(map).length > 0;

  return (
    <section className="pc-section">
      <h3>NVIDIA VF curve</h3>
      <table className="vf-table">
        <thead>
          <tr>
            <th>Point</th>
            <th>Base clock (MHz)</th>
            <th>Base voltage (mV)</th>
            <th>Offset (MHz)</th>
          </tr>
        </thead>
        <tbody>
          {points.map((pt) => {
            const key = String(pt.index);
            const configured = map[key];
            return (
              <tr key={key} className={configured ? "modified" : ""}>
                <td>{pt.index}</td>
                <td>{pt.base_freq}</td>
                <td>{pt.base_voltage}</td>
                <td>
                  <OffsetInput
                    value={configured?.clockspeed_offset ?? (pt.freq_offset ?? 0)}
                    min={offsetRange.min}
                    max={offsetRange.max}
                    onCommit={(v) => setPoint(pt.index, v)}
                    onClear={() => setPoint(pt.index, null)}
                  />
                  <span className="muted">
                    {" "}
                    {offsetRange.min}..{offsetRange.max}
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="vf-footer">
        <span className="muted">Core voltage per point is fixed; only the clock offset is editable.</span>
        <button
          className="btn small"
          onClick={() => patchConfig(() => ({ nvidia_gpu_vf_curve: {} }))}
          disabled={!modified}
          type="button"
        >
          Reset VF curve
        </button>
      </div>
    </section>
  );
}

/**
 * Number input that tolerates transient states ("", "-") while typing and
 * clears the config override on blur when emptied.
 */
function OffsetInput({ value, min, max, title, onCommit, onClear }) {
  return (
    <input
      type="number"
      step={1}
      min={min}
      max={max}
      value={value ?? ""}
      title={title}
      onChange={(e) => {
        const raw = e.target.value;
        if (raw === "" || raw === "-" || Number.isNaN(Number(raw))) return;
        onCommit(Number(raw));
      }}
      onBlur={(e) => {
        if (e.target.value === "") onClear();
      }}
    />
  );
}

function stateIndex(id) {
  return typeof id === "object" && id != null && id.Index != null ? id.Index : null;
}

function levelIdKey(id) {
  if (id == null) return null;
  if (typeof id === "string") return id;
  if (typeof id === "object" && id.Index != null) return `i${id.Index}`;
  return JSON.stringify(id);
}

function hasKeys(obj) {
  return obj != null && typeof obj === "object" && Object.keys(obj).length > 0;
}

function nvClockOffsetRange(table) {
  const entries = Object.values(table?.gpu_offsets ?? {});
  if (entries.length === 0) return { min: -1000, max: 1000 };
  return {
    min: Math.min(...entries.map((o) => o.min ?? -1000)),
    max: Math.max(...entries.map((o) => o.max ?? 1000)),
  };
}

function fmtSize(bytes) {
  if (bytes == null) return "?";
  const gib = bytes / 1024 / 1024 / 1024;
  return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GB`;
}

/**
 * Keep the cached hardware-default clocks table in sync with daemon state.
 * Only call with a config/clocks pair *read from the daemon*: while the daemon
 * has no VF overrides applied, its clocks table is the hardware default.
 */
function syncBaseTable(gpuId, config, clocks, setBaseTable) {
  if (!hasVfOverrides(config)) {
    saveVfBase(gpuId, clocks);
    setBaseTable(clocks);
  } else {
    setBaseTable(loadVfBase(gpuId));
  }
}

function gcnLevels(clocks, key) {
  const table = clocks?.table;
  if (table?.type === "amd" && table.value?.kind === "gcn") {
    return table.value.data?.[key] ?? null;
  }
  return null;
}

function gcnRange(clocks, key) {
  const table = clocks?.table;
  if (table?.type === "amd" && table.value?.kind === "gcn") {
    return table.value.data?.od_range?.[key] ?? null;
  }
  return null;
}

/**
 * Editable VF point list.
 * `levels` — default points from the clocks table [{clockspeed, voltage}]
 * `overrides` — config map {"<index>": {voltage, clockspeed}} with optional fields
 */
function VfCurveTable({ levels, range, clockRange, overrides, onChange, clockLabel, voltageLabel }) {
  if (!levels || levels.length === 0) {
    return <div className="muted">Clocks table is not available for this GPU.</div>;
  }

  const clampClock = (v) => (clockRange ? Math.min(clockRange.max, Math.max(clockRange.min, v)) : v);
  const clampVolt = (v) => (range ? Math.min(range.max, Math.max(range.min, v)) : v);

  const getOverride = (i) => overrides[String(i)] ?? {};

  function setPoint(i, field, raw) {
    const value = raw === "" || raw === undefined || raw === null ? undefined : Number(raw);
    const next = { ...overrides };
    const point = { ...(next[String(i)] ?? {}) };
    if (value === undefined) delete point[field];
    else point[field] = value;
    if (point.voltage === undefined && point.clockspeed === undefined) {
      delete next[String(i)];
    } else {
      next[String(i)] = point;
    }
    onChange(next);
  }

  function clampPoint(i, field, clampFn, limitRange) {
    if (!limitRange) return;
    const o = getOverride(i);
    const raw = o[field];
    if (raw === undefined || raw === null || raw === "") return;
    const clamped = clampFn(Number(raw));
    if (clamped !== raw) setPoint(i, field, clamped);
  }

  function resetAll() {
    onChange({});
  }

  const modified = Object.keys(overrides).length > 0;

  return (
    <div>
      <table className="vf-table">
        <thead>
          <tr>
            <th>State</th>
            <th>Clock ({clockLabel})</th>
            <th>Voltage ({voltageLabel})</th>
          </tr>
        </thead>
        <tbody>
          {levels.map((lvl, i) => {
            const o = getOverride(i);
            const clock = o.clockspeed ?? lvl.clockspeed;
            const volt = o.voltage ?? lvl.voltage;
            const isMod = o.clockspeed !== undefined || o.voltage !== undefined;
            return (
              <tr key={i} className={isMod ? "modified" : ""}>
                <td>{i}</td>
                <td>
                  <input
                    type="number"
                    min={clockRange?.min}
                    max={clockRange?.max}
                    value={clock ?? ""}
                    onChange={(e) => setPoint(i, "clockspeed", e.target.value === "" ? undefined : Number(e.target.value))}
                    onBlur={(e) => clampPoint(i, "clockspeed", clampClock, clockRange)}
                  />
                </td>
                <td>
                  <input
                    type="number"
                    min={range?.min}
                    max={range?.max}
                    value={volt ?? ""}
                    onChange={(e) => setPoint(i, "voltage", e.target.value === "" ? undefined : Number(e.target.value))}
                    onBlur={(e) => clampPoint(i, "voltage", clampVolt, range)}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="vf-footer">
        <span className="muted">
          Ranges: clock {clockRange ? `${clockRange.min}–${clockRange.max}` : "?"} {clockLabel}, voltage {range ? `${range.min}–${range.max}` : "?"} {voltageLabel}
        </span>
        <button className="btn small" onClick={resetAll} disabled={!modified} type="button">
          Reset curve to defaults
        </button>
      </div>
    </div>
  );
}
