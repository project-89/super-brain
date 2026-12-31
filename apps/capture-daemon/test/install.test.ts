import { describe, expect, it } from "vitest";

import { captureLaunchAgentPlist, mergedHookSettings } from "../src/index.js";

describe("capture launch agent", () => {
  it("starts at login and continuously restarts a background daemon", () => {
    const plist = captureLaunchAgentPlist({
      executable: "/workspace/capture/main.js",
      configPath: "/home/user/.config/super-brain/capture.json",
      stateRoot: "/home/user/.local/state/super-brain/capture",
    });

    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<key>ProcessType</key><string>Background</string>");
    expect(plist).toContain("<key>ThrottleInterval</key><integer>30</integer>");
    expect(plist).toContain("/workspace/capture/main.js");
    expect(plist).toContain("/home/user/.config/super-brain/capture.json");
  });
});

describe("Claude worktree hook compatibility", () => {
  it("never registers worktree overrides for passive capture", () => {
    const result = mergedHookSettings({}, "/relay.js", "/config.json", "claude-code");
    expect(result.hooks).not.toHaveProperty("WorktreeCreate");
    expect(result.hooks).not.toHaveProperty("WorktreeRemove");
    expect(result.hooks).toHaveProperty("SubagentStart");
  });
  it("removes old relays, preserves mixed custom handlers, and is idempotent", () => {
    const custom = { type: "command", command: "create-real-worktree" };
    const settings = { theme: "dark", hooks: {
      WorktreeCreate: [{ matcher: "*", hooks: [custom, { command: "relay # super-brain-capture" }] }],
      WorktreeRemove: [{ hooks: [{ command: "curl http://127.0.0.1:8377/hook" }] }],
    } };
    const result = mergedHookSettings(settings, "/relay.js", "/config.json", "claude-code");
    expect(result.theme).toBe("dark");
    expect(result.hooks).toMatchObject({ WorktreeCreate: [{ matcher: "*", hooks: [custom] }] });
    expect(result.hooks).not.toHaveProperty("WorktreeRemove");
    expect(mergedHookSettings(result, "/relay.js", "/config.json", "claude-code")).toEqual(result);
    expect(settings.hooks.WorktreeCreate[0]!.hooks).toHaveLength(2);
  });
});
