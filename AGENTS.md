# AGENTS.md

Guide for AI agents / contributors working on this repo.

## What this is

Web UI for the [LACT](https://github.com/ilya-zlobintsev/LACT) GPU control daemon (`lactd`).
A Node.js bridge speaks the daemon's JSON-over-Unix-socket protocol and exposes REST + WebSocket to a React SPA that monitors GPUs and edits fan / power / clocks / voltage settings.

```
Browser (React + uPlot) --HTTP+WS--> server/ (Fastify) --NDJSON unix socket--> lactd (/run/lactd.sock)
```

- `server/` — Node ESM bridge (Fastify 5, `@fastify/static`, `@fastify/websocket`)
  - `src/lactd.js` — `LactdClient` (queued request/response over the socket) and `StatsPoller` (1 Hz per-GPU polling, fans out to WS subscribers)
  - `src/index.js` — REST routes (incl. `/power-states` → daemon `get_power_states`), WS stream, sysfs `pp-modes` parser, `/api/vulkan`, static serving of `web/dist` + SPA fallback
  - `vulkan-enum.c` — tiny headless Vulkan enumerator (compiled to `vulkan-enum`, gitignored; `~/run-server.sh` builds it if missing). Needed because `vulkaninfo` requires a display/surface and this box is SSH-only.
- `web/` — Vite + React 18 + uPlot frontend
  - `src/App.jsx` — one card per GPU: header chips (Vulkan GPU index, VRAM size, live PCIe gen), throttle warning banner (`stats.throttle_info`), 8 tiles, 4 rolling charts
  - `src/components/FanControl.jsx` — fan modal (+ exported shared `ConfirmBox`): current fan state, curve editor, spindown/change threshold, NVIDIA `auto_threshold` (with `AutoFanThreshold` flag), NVIDIA thermal target temperature when `stats.nvidia_thermal_info` exists
  - `src/components/PowerClocks.jsx` — power limit; AMD: performance level, power profile mode (sysfs), power states editor (`power_states` requires `performance_level: "manual"`), UMA carveout (iGPU), GCN VF curves; NVIDIA: PowerMizer mode, clock offsets/voltage boost, clock domain offsets, VF curve (all conditional on data present in the `nvidia` clocks table)
  - `src/components/TimeChart.jsx` — stable uPlot wrapper (ring buffer)
  - `src/lib/api.js` — `apiGet/apiPut/apiPost`, `streamStats`, `defaultGpuConfig`, VF base-table cache helpers

## Environment & commands

- Node is installed without root at `~/opt/node-v22.20.0-linux-x64` and symlinked into `~/.local/bin`.
  **Every shell command needs** `export PATH=$HOME/.local/bin:$PATH` (node/npm are not on the default PATH).
- Frontend build: `cd web && npm run build` (outputs `web/dist`).
  No bridge restart is needed for frontend changes (static files are served from disk, hashed asset names bust cache).
- Bridge: `~/run-server.sh` starts (and restarts) the server in the background (`HOST=0.0.0.0`, `PORT=5170`,
  log `/tmp/lact-web-server.log`, pidfile `/tmp/lact-web-server.pid`); `~/run-server.sh --restart` stops it only.
  **Server code changes require a restart.**
  Note: `run-server.sh` runs `pkill -f "node src/index.js"`; do not have that literal string in the same shell command line that calls the script or the shell kills itself.
- Daemon: `lact` package (systemd unit `lactd`, `ExecStart=lact daemon`, socket `/run/lactd.sock`).
  Current tested version: **0.10.2**. User is in the `sudo` group and has passwordless sudo.
  After `dpkg -i` from a release `.deb`: `sudo systemctl daemon-reload && sudo systemctl restart lactd`.
- Dev frontend server (optional): `cd web && npm run dev` on :5171, proxies `/api` to :5170.
- Background processes started from tools must be detached: `setsid nohup ... < /dev/null & disown`.

## Daemon protocol notes / gotchas

- Newline-delimited JSON on the Unix socket. Request: `{"command": "...", "args": {...}}`
  (no `args` key when none). Response: `{"status":"ok","data":...}` or `{"status":"error","data":"..."}`.
- Useful commands: `list_devices`, `system_info`, `device_info`, `device_stats`, `device_clocks_info`,
  `get_gpu_config`, `set_gpu_config` (`args: {id, config}` → returns pending command id),
  `confirm_pending_config` (`args: {command: "confirm"|"revert"}`).
- **Safety flow**: `set_gpu_config` applies immediately but auto-reverts after ~5 s unless confirmed.
  Our modals use a 4.5 s countdown (`CONFIRM_WINDOW_MS`). Never leave the daemon in an unconfirmed state —
  always confirm or revert explicitly when testing via curl.
- `get_gpu_config` returns `null` for GPUs that were never configured. Both modals fall back to
  `defaultGpuConfig()`. Revert paths must do the same (raw `null` hung the modal on "Loading configuration…").
- `device_clocks_info` for AMD GCN is `{table:{type:"amd", value:{kind:"gcn", data:{sclk_levels, mclk_levels, od_range}}}}`.
  For NVIDIA it is `{table:{type:"nvidia", value:{gpu_offsets, mem_offsets, gpu_clock_range, vram_clock_range, voltage_boost, clock_domains?, gpu_vf_curve?}}}`.
  `clock_domains` and `gpu_vf_curve` are optional; the CMP 50HX rig has no NvAPI/clock domains and an empty VF curve, so those sections stay hidden there.
- `get_power_states` → `{core:[{enabled,value,id:{Index:n}|"Sleep"}], vram:[...]}`; active state in `stats.active_power_states`.
  Config `power_states` keys are snake_case kinds (`core_clock`, `memory_clock`), values = enabled indices. On AMD the
  daemon rejects `power_states` unless `performance_level == "manual"`; the UI sets Manual when toggling states and
  clears `power_states` when leaving Manual.
- UMA carveout is only in `device_info.drm_info.amd_uma_carveout` (`{options:[{name?,size_bytes}], current}`) on AMD iGPUs;
  config field `uma_carveout` is an option index (reboot required).
- NVIDIA config extras: `power_mizer_mode` (`Auto`/`Adaptive`/`PreferMaximumPerformance`/`PreferConsistentPerformance`),
  `gpu_clock_offsets`/`mem_clock_offsets` (pstate→offset maps), `voltage_boost` (percent), `nvidia_clock_domains`
  (flat `{xbar_clock_offset, sys_clock_offset, xbar_voltage_offset, sys_voltage_offset}`), `nvidia_gpu_vf_curve`
  (index→`{clockspeed_offset}`; daemon rejects mismatched `voltage`, so the UI omits it), `nvidia_thermal_options.target_temperature`.
- Fan extras in `FanControlSettings`: `spindown_delay_ms`, `change_threshold`, `auto_threshold` (NVIDIA + `AutoFanThreshold` flag).
  `stats.throttle_info` is a map of throttle reason → descriptions (NVIDIA; empty `{}` when idle/unsupported).
- **The AMD clocks table reflects currently applied VF overrides** (applying `gpu_vf_curve {"7":...}` changes
  `sclk_levels[7]`). The true hardware defaults are only visible while the GPU has no overrides, so
  `api.js` caches the base table in `localStorage` (`lact.vfBase.<gpuId>`) and only syncs it from daemon-fetched
  (config, clocks) pairs — never from form state.
- In 0.10.2 `FanControlSettings` fields are optional (`static_speed`, `temperature_key`, `interval_ms`, `curve`);
  `temperature_key` is `edge`/`junction`/`mem`/custom string. Always null-safe with `??` defaults.
- Stats fields worth knowing: `temp` keys come from `device_stats.temps` (AMD often only `edge`; NVIDIA has
  `edge` + `junction`), `fan.pwm_current/pwm_max/pwm_min` (0.10.2: floats), `power.{current,cap_current,cap_min,cap_max,cap_default}`,
  `active_pcie_link_speed` (new in 0.10.2), `performance_level` (AMD only), `active_power_mizer_mode` / `supported_power_mizer_modes` (NVIDIA).
- `device_info` includes `vram_size` (bytes, new in 0.10.2), `link_info` (`current_width/current_speed/max_width/max_speed`),
  `driver`, `vbios_version`, `flags` (`ConfigurableFanControl`, `AutoFanThreshold`, `DumpableVBios`).
- AMD power profile modes are **not** in the daemon API; `/api/devices/:id/pp-modes` parses
  `/sys/bus/pci/devices/<pciAddr>/pp_power_profile_mode` (active line marked with ` *`). Missing file → empty list.
- GPU id format: `VENDOR:DEVICE-SUBSYSVENDOR:SUBSYSDEVICE-0000:BB:DD.F`; PCI address is the part after the last `-`.
  The Vulkan chip on cards is matched by PCI bus/device/function (the `pciDomain` in `/api/vulkan` is always 0 here).
- Daemon 0.10.2 `request` additions: `get_power_states`/`set_enabled_power_states` (the UI edits `power_states` through
  `set_gpu_config` instead), `RenameProfile` (not used yet). Config fields not used yet: `custom_power_profile_mode_hueristics`,
  `pmfw_options` (RDNA3+), AMD locked clock fields.

## Hardware in the test rig

Mixed 5-GPU machine (configuration changes between sessions — always re-read `list_devices`):
AMD Polaris GCN cards (RX 580, `1002:67DF`) and NVIDIA CMP 50HX (`10DE:1E09`, 10 GB and 20 GB),
plus llvmpipe in Vulkan (filtered out by vendor id `0x10005`).

## Coding conventions

- Keep `web/` dependency-light; add packages only if clearly needed. No CSS framework — plain classes in `src/styles.css`.
- Charts: `TimeChart` props must be stable (memoized series arrays) or charts re-create and flicker;
  uPlot API: `setSize` (not `resize`), `setData([x, ...ys])` array form, never `redraw()` before the first `setData()`.
- Modals share the confirm/revert flow; reuse `ConfirmBox` from `FanControl.jsx`.
- Bridge route errors: daemon errors (`DaemonError`) map to HTTP 502 with `{error}`; keep routes thin.
- Do not commit `web/dist/`, `node_modules/`, logs, pid files or the compiled `server/vulkan-enum` (see `.gitignore`).
- Running processes: after editing `server/`, restart via `~/run-server.sh`; after editing `web/`, run `npm run build`.

## Verification checklist

1. `cd web && npm run build`
2. `~/run-server.sh` (if server changed) and `curl -s http://127.0.0.1:5170/api/devices`
3. Check affected endpoints for both vendors, e.g. `curl .../info`, `.../clocks`, `.../pp-modes`, `/api/vulkan`
4. One WS frame: `/api/devices/:id/stream` (see `active_pcie_link_speed`, temps, fan)
5. Hardware-touching tests (fan/power): apply via PUT, then immediately POST confirm/revert — never leave pending configs;
   `get_gpu_config` should show the expected state afterwards.
6. For React logic bugs, a throwaway jsdom + `react-dom/client` harness (bundled with `npx esbuild`) works without a browser;
   delete the temp files afterwards.

## Git

- Remote: `origin` → https://github.com/lord-alex/lact-webui.git, branch `main`, credentials via `git credential.helper store`.
- **Commit and push only when explicitly asked.** Conventional commit prefixes: `feat:`, `fix:`, `docs:`, `chore:`.
- Check `git status` before staging; changes may be uncommitted while being reviewed.

## TODO / roadmap

See the `## TODO` section of `README.md` (power states, AMD iGPU UMA carveout, NVIDIA clock offsets / clock domains /
VF curves / PowerMizer modes, profiles management, etc.).
