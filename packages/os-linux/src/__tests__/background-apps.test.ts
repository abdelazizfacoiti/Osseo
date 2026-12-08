import { describe, expect, it } from "vitest";
import { backgroundAppEnvironment, backgroundBrowserArgs, isSnapCommand } from "../apps-background.js";
import { a11yEnvironment } from "../background-display.js";

describe("background display apps", () => {
  it("starts a browser as its own instance with the background display's own profile", () => {
    expect(backgroundBrowserArgs("/usr/bin/firefox", "agent-background-90", "/h/.osseo", "/h")).toEqual(["--new-instance", "--profile", "/h/.osseo/browser/profiles/agent-background-90-firefox"]);
    expect(backgroundBrowserArgs("/usr/bin/google-chrome", "agent-background-90", "/h/.osseo", "/h")[0]).toBe("--user-data-dir=/h/.osseo/browser/profiles/agent-background-90-google-chrome");
    // Editors would reopen the person's files: a fresh standalone instance.
    expect(backgroundBrowserArgs("/usr/bin/gnome-text-editor", "x", "/h/.osseo", "/h")).toEqual(["--standalone"]);
    expect(backgroundBrowserArgs("/usr/bin/gedit", "x", "/h/.osseo", "/h")).toEqual(["--standalone"]);
  });

  it("keeps a snap browser's profile where the snap may write", () => {
    expect(backgroundBrowserArgs("/snap/bin/firefox", "agent-background-91", "/h/.osseo", "/h")).toEqual(["--new-instance", "--profile", "/h/snap/firefox/common/osseo/agent-background-91"]);
    expect(backgroundBrowserArgs("/snap/bin/chromium", "agent-background-91", "/h/.osseo", "/h")[0]).toBe("--user-data-dir=/h/snap/chromium/common/osseo/agent-background-91");
  });

  it("adds nothing for other apps", () => {
    expect(backgroundBrowserArgs("/usr/bin/gnome-calculator", "agent-background-90", "/h/.osseo", "/h")).toEqual([]);
  });

  it("points apps at the private accessibility bus and turns accessibility on for each toolkit", () => {
    expect(a11yEnvironment("unix:path=/run/user/1/at-spi/bus_90")).toEqual({ AT_SPI_BUS_ADDRESS: "unix:path=/run/user/1/at-spi/bus_90", GNOME_ACCESSIBILITY: "1", QT_ACCESSIBILITY: "1", QT_LINUX_ACCESSIBILITY_ALWAYS_ON: "1", ACCESSIBILITY_ENABLED: "1" });
  });

  it("gives snap apps the person's session bus (snap run needs systemd there) and keeps the private accessibility bus", () => {
    const env = { DISPLAY: ":91", DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/private/bus", AT_SPI_BUS_ADDRESS: "unix:path=/run/user/1/at-spi/bus_91" };
    expect(isSnapCommand("/snap/bin/firefox")).toBe(true);
    expect(backgroundAppEnvironment("/snap/bin/firefox", env, "unix:path=/run/user/1/bus")).toEqual({ ...env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus" });
    expect(backgroundAppEnvironment("/usr/bin/gnome-calculator", env, "unix:path=/run/user/1/bus")).toBe(env);
  });

  it("starts Blender on its OpenGL backend (Xephyr has no Vulkan)", () => {
    expect(backgroundBrowserArgs("/snap/bin/blender", "background-1", "/tmp/osseo", "/home/x")).toEqual(["--gpu-backend", "opengl"]);
  });
});

describe("background Chrome", () => {
  it("runs Chrome without a session bus (the private one made its first page take 25 s)", async () => {
    const { chromeBackgroundEnvironment } = await import("../apps-background.js");
    const env = { DISPLAY: ":91", DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/private/bus", AT_SPI_BUS_ADDRESS: "unix:path=/run/user/1/at-spi/bus_91" };
    expect(chromeBackgroundEnvironment(env)).toEqual({ ...env, DBUS_SESSION_BUS_ADDRESS: "disabled:" });
    expect(backgroundAppEnvironment("/usr/bin/google-chrome-stable", env, "unix:path=/run/user/1/bus").DBUS_SESSION_BUS_ADDRESS).toBe("disabled:");
  });
});
