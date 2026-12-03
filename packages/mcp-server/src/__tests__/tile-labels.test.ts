import { describe, expect, it } from "vitest";
import { friendlyClientName, tileActionLabel } from "../server.js";

describe("agents window labels", () => {
  it("names the client as the person knows it", () => {
    expect(friendlyClientName("claude-code")).toBe("Claude Code");
    expect(friendlyClientName("codex-mcp-client")).toBe("Codex");
    expect(friendlyClientName("Visual Studio Code")).toBe("VS Code");
    expect(friendlyClientName("my<tool>")).toBe("mytool");
    expect(friendlyClientName(undefined)).toBeUndefined();
  });

  it("says what an action does without typed text", () => {
    expect(tileActionLabel("open", { url: "https://www.avito.ma/fr/casablanca" }, "x")).toBe("Open avito.ma");
    expect(tileActionLabel("open", { app: "firefox" }, "x")).toBe("Open firefox");
    expect(tileActionLabel("key", { keys: "ctrl+l" }, "x")).toBe("Press ctrl+l");
    expect(tileActionLabel("key", { sequence: ["ctrl+a", "Delete"] }, "x")).toBe("Press ctrl+a, Delete");
    expect(tileActionLabel("type", { text: "secret words" }, "x")).toBe("Type text");
    expect(tileActionLabel("scroll", { direction: "down" }, "x")).toBe("Scroll down");
    expect(tileActionLabel("click", { n: 3 }, "Click")).toBe("Click");
  });
});
