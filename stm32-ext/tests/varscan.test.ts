import { describe, expect, it } from "vitest";
import { mergeSuggestions, scanSourceVars } from "../src/live/varscan.js";

const SRC = `#include "x.hpp"
// comment line
int g_counter = 0;
static volatile uint32_t s_ticks;
float k gains[4] = {1};
void loop() {
  int local = 1;
  g_counter += local;
}
int proto(int x);
struct S { int m; };
S s_instance;
#define MAX 10
`;

describe("source variable scan", () => {
  it("finds file-scope globals, skips locals/functions/macros", () => {
    const names = scanSourceVars("Core/Src/code.cpp", SRC).map((v) => v.name);
    expect(names).toContain("g_counter");
    expect(names).toContain("s_ticks");
    expect(names).toContain("s_instance");
    expect(names).not.toContain("local");
    expect(names).not.toContain("loop");
    expect(names).not.toContain("proto");
    expect(names).not.toContain("MAX");
    expect(names).not.toContain("m");
  });
  it("mergeSuggestions dedupes resolved names first", () => {
    const merged = mergeSuggestions(
      ["sys.loop_hz"],
      [
        { name: "sys.loop_hz", file: "a.cpp", line: 1 },
        { name: "my_gain", file: "code.cpp", line: 10 },
        { name: "my_gain", file: "code.cpp", line: 20 },
      ],
    );
    expect(merged.map((m) => m.name)).toEqual(["sys.loop_hz", "my_gain"]);
    expect(merged[1]?.detail).toContain("code.cpp:10");
  });

  it("handles multi-D arrays, brace-init structs, namespaces, and skips typedef/extern/using/static_assert", () => {
    const cpp = `
typedef uint32_t my_type_t;
extern int ext_counter;
using Alias = my_type_t;
static_assert(sizeof(int) == 4, "32-bit");
float matrix[2][3];
Config g_cfg = {
  .kp = 1.0f,
  .ki = 0.1f,
};
Motor g_motor{1, 2};
namespace robot {
  MotorState state;
  uint16_t grid[4][4] = {};
  void helper() {
    int inner_local = 0;
  }
}
`;
    const names = scanSourceVars("Core/Src/robot.cpp", cpp).map((v) => v.name);
    expect(names).toContain("matrix");
    expect(names).toContain("g_cfg");
    expect(names).toContain("g_motor");
    expect(names).toContain("state");
    expect(names).toContain("grid");
    expect(names).not.toContain("my_type_t");
    expect(names).not.toContain("ext_counter");
    expect(names).not.toContain("Alias");
    expect(names).not.toContain("inner_local");
    expect(names).not.toContain("helper");
  });
});
