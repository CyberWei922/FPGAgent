---
name: fpgagent-sim
description: Design, verify, and interactively simulate digital circuits (Verilog / FPGA) directly inside Qoder chat using the real FPGAgent RTL engine, showing a live gate-level schematic and interactive virtual FPGA board via present_visualization without opening a browser. Trigger when the user asks to design, simulate, or visualize a digital circuit or Verilog design with FPGAgent.
---

# FPGAgent Inline Circuit Simulator

Use this skill when the user wants to design, modify, or simulate a digital circuit inside Qoder chat using FPGAgent's real TypeScript RTL engine (`src/engine/`).

## Port Contract (`module top`)

Write synthesizable Verilog-2001 targeting the FPGAgent virtual FPGA board:

```verilog
module top (
  input        clk,
  input        rst_n,     // active-low reset (RST button / R key)
  input  [3:0] key,       // KEY0..KEY3 active-high momentary buttons (1-4 keys)
  input  [7:0] sw,        // SW[7:0] toggle switches
  output [7:0] led,       // LED[7:0] indicators
  output [2:0] traffic,   // [2]=red, [1]=yellow, [0]=green
  output [15:0] seg       // 4-digit hex/BCD 7-segment display
);
```

Optional V3 peripherals (declare only when needed):
- Buzzer: `output [3:0] tone`
- 16×8 256-color OLED: `output [3:0] screen_x`, `output [2:0] screen_y`, `output [7:0] screen_data`, `output [1:0] screen_cmd`, `output [7:0] screen_color`

Rules for clean synthesis and deterministic simulation:
- Use `always @(posedge clk)` for sequential logic with non-blocking `<=`, and `assign` or `always @(*)` with blocking `=` for combinational logic.
- Always initialize registers when `!rst_n`.
- Keep timing counters small (e.g. 2–10 clock ticks per state) so signal transitions are immediately observable on the live gate-level schematic.

## Workflow

1. **Discover inline visualization directory**:
   - Call `mcp_list` / `mcp_get` for `mcp__builtin__present_visualization` and read `visualizationOutputDirectory` from its description JSON.
   - Never write visualization HTML fragments inside the repository directory.

2. **Write Verilog and optional self-test vectors**:
   - Write the Verilog design to a temporary file (for example `/tmp/fpgagent-top.v`).
   - Optionally write a deterministic `TestVectorStep[]` JSON file (`/tmp/fpgagent-vectors.json`) with fields:
     `{ "cycle": 1, "inputs": { "rst_n": 1, "key": 0, "sw": 0 }, "expect": { "led"?: 0, "traffic"?: 1, "seg"?: 5 }, "note"?: "..." }`.

3. **Compile, self-test, and render the inline simulator**:
   Run the generator script from the FPGAgent repository root:

   ```sh
   node scripts/render-inline-fpga.mjs \
     --file /tmp/fpgagent-top.v \
     --vectors /tmp/fpgagent-vectors.json \
     --title "<Circuit Name>" \
     --subtitle "<Key/Switch Controls>" \
     --out "<visualizationOutputDirectory>/fpga-<slug>.html" \
     --json
   ```

   - If compilation, linting, or self-test fails (`ok: false` or `selfTest.passed: false`), inspect the reported `issues` / `failures`, fix the Verilog, and re-run until all checks pass.
   - Verify the generated HTML fragment is under 1 MB (typically ~100–140 KB).

4. **Present directly inside Qoder chat**:
   - Call `mcp__builtin__present_visualization` via `mcp_call` with:
     `{ "path": "visualizations/fpga-<slug>.html", "title": "<Circuit Name>", "mode": "normal" }`.
   - In your reply, state in 1–2 short sentences what controls the user can click (`KEY0–KEY3`, `SW[7:0]`, `RST`, clock speed / single-step) and invite them to reply with any adjustments they want.
