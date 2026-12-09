import { describe, expect, it } from "vitest";
import type { AccessibilityTreeNode } from "@osseo/core";
import { flattenTree, positionsCollapsed, toScreenTree } from "../tools/see.js";

const button = (id: string, name: string, x = 0, y = 0): AccessibilityTreeNode => ({ id, role: "push button", name, bounds: { x, y, width: 64, height: 44 }, enabled: true });

describe("GTK 4 positions", () => {
  const app = (toolkit: string, frames: AccessibilityTreeNode[]): AccessibilityTreeNode => ({ id: "0", role: "application", name: "gnome-calculator", toolkit, children: frames });
  const frame = (id: string, name: string, active: boolean, children: AccessibilityTreeNode[]): AccessibilityTreeNode => ({ id, role: "frame", name, active, bounds: { x: 0, y: 0, width: 360, height: 503 }, children });

  it("moves the focused window's controls by the window origin and shadow margin, and leaves other windows out", () => {
    const root = app("GTK 4.14.5", [frame("0/0", "Calculator", false, [button("0/0/1", "8", 10, 20)]), frame("0/1", "Calculator", true, [button("0/1/1", "7", 10, 20)])]);
    const moved = toScreenTree(root, { title: "Calculator", bounds: { x: 86, y: 92, width: 482, height: 625 }, active: true }, { left: 61, top: 61 });
    const elements = flattenTree(moved, { x: 86, y: 92, width: 482, height: 625 });
    expect(elements.map((element) => [element.name, element.bounds?.x, element.bounds?.y, element.id])).toEqual([["7", 157, 173, "0/1/1"]]);
  });

  it("leaves other toolkits alone", () => {
    const root = app("GTK 3.24.41", [frame("0/0", "Editor", true, [button("0/0/1", "Save", 300, 200)])]);
    expect(toScreenTree(root, { title: "Editor", bounds: { x: 0, y: 0, width: 800, height: 600 }, active: true }, undefined)).toBe(root);
  });

  it("notices when every control claims the same spot", () => {
    const same = ["7", "8", "9", "+", "="].map((name, index) => ({ role: "push button", name, enabled: true, blocked: false, bounds: { x: 147, y: 153, width: 64, height: 44 }, id: String(index) }));
    expect(positionsCollapsed(same)).toBe(true);
    const spread = same.map((element, index) => ({ ...element, bounds: { ...element.bounds, x: 147 + index * 70 } }));
    expect(positionsCollapsed(spread)).toBe(false);
  });
});
