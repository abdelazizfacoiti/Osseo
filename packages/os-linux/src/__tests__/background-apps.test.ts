import { describe, expect, it } from "vitest";
import { backgroundBrowserArgs } from "../apps-background.js";
import { a11yEnvironment } from "../background-display.js";

describe("background display apps", () => {
  it("starts a browser as its own instance with the background display's own profile", () => {
    expect(backgroundBrowserArgs("/usr/bin/firefox", "agent-background-90", "/h/.osseo", "/h")).toEqual(["--new-instance", "--profile", "/h/.osseo/browser/profiles/agent-background-90-firefox"]);
    expect(backgroundBrowserArgs("/usr/bin/google-chrome", "agent-background-90", "/h/.osseo", "/h")[0]).toBe("--user-data-dir=/h/.osseo/browser/profiles/agent-background-90-google-chrome");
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
});
