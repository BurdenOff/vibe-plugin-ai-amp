import { afterAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLI_ARGS_FN,
  createPlugin,
  createPrereqsRoutes,
  providerReadiness,
} from "../index.js";
import type { VendorCliEnv } from "../vendor-cli.js";

const BIN = "/usr/bin/amp";

function host(version: string | null, present = true): VendorCliEnv {
  return {
    platform: "linux",
    env: { PATH: "/usr/bin" },
    home: "/home/u",
    execPath: "/usr/bin/bun",
    exists: (p) => present && p === BIN,
    run: () =>
      version === null
        ? { exitCode: 1, stdout: "", stderr: "boom" }
        : { exitCode: 0, stdout: `${version}\n`, stderr: "" },
  };
}

const binDir = mkdtempSync(join(tmpdir(), "amp-cli-"));
afterAll(() => rmSync(binDir, { recursive: true, force: true }));

function fakeCli(script: string): void {
  const file = join(binDir, "amp");
  writeFileSync(file, `#!/bin/sh\n${script}\n`);
  chmodSync(file, 0o755);
}

async function sendWithFakeCli(script: string) {
  fakeCli(script);
  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  try {
    const plugin = createPlugin({ name: "t", dataDir: binDir }) as unknown as {
      providers: {
        ai: {
          createSession: (
            c: Record<string, unknown>,
          ) => Promise<{ id: string }>;
          sendPrompt: (id: string, p: string) => Promise<{ content: string }>;
        };
      };
    };
    const ai = plugin.providers.ai;
    const s = await ai.createSession({
      name: "t",
      agentType: "amp",
      workingDirectory: binDir,
    });
    return await ai.sendPrompt(s.id, "hello");
  } finally {
    process.env.PATH = savedPath;
  }
}

describe("amp CLI arguments (BOFF-33913)", () => {
  it("uses execute mode instead of the old flags", () => {
    const args = CLI_ARGS_FN({ name: "t", agentType: "amp" }, "hi");
    expect(args.slice(0, 2)).toEqual(["-x", "hi"]);
    expect(args).not.toContain("--non-interactive");
  });
});

describe("amp readiness", () => {
  it("is ready when the CLI runs", async () => {
    expect(
      await providerReadiness(host("0.0.1798171249-g3ab116")),
    ).toMatchObject({
      installed: true,
      ready: true,
    });
  });

  it("names the install step when the CLI is missing or broken", async () => {
    const missing = await providerReadiness(host(null, false));
    expect(missing.installed).toBe(false);
    expect(missing.nextStep).toContain("vibe ai install amp");
    const broken = await providerReadiness(host(null));
    expect(broken).toMatchObject({ installed: true, ready: false });
    expect(broken.nextStep).toBeTruthy();
  });

  it("is not ready without a saved account or AMP_API_KEY", async () => {
    const { forgetAmpSignIn } = await import("../index.js");
    forgetAmpSignIn();
    const h = host("0.0.1");
    const noAccount = {
      ...h,
      run: (cmd: string[]) =>
        cmd.includes("account")
          ? { exitCode: 0, stdout: "No saved accounts.", stderr: "" }
          : { exitCode: 0, stdout: "0.0.1", stderr: "" },
    };
    expect(await providerReadiness(noAccount)).toMatchObject({
      installed: true,
      ready: false,
    });
    expect((await providerReadiness(noAccount)).nextStep).toContain(
      "amp login",
    );
    expect(
      (
        await providerReadiness({
          ...noAccount,
          env: { ...noAccount.env, AMP_API_KEY: "k" },
        })
      ).ready,
    ).toBe(true);
  });

  it("does not count a failed account check as signed in", async () => {
    const { ampSignedIn: signedIn } = await import("../index.js");
    const h = host("0.0.1");
    expect(
      await signedIn({
        ...h,
        run: () => ({ exitCode: 2, stdout: "", stderr: "crash" }),
      }),
    ).toBe(false);
    expect(
      await signedIn({
        ...h,
        run: () => ({
          exitCode: 0,
          stdout: "me@example.com (active)",
          stderr: "",
        }),
      }),
    ).toBe(true);
  });
});

describe("amp prereq routes", () => {
  it("installs, reports a CLI still not on PATH, and explains failures", async () => {
    let installed = false;
    const ok = createPrereqsRoutes(
      () => {
        installed = true;
        return { ok: true, message: "installed", manual: "" };
      },
      () => (installed ? "1.0.0" : null),
    );
    const status = (await (
      await ok.handle(new Request("http://localhost/prereqs/status"))
    ).json()) as { satisfied: boolean; missing: unknown[] };
    expect(status.satisfied).toBe(false);
    expect(status.missing).toHaveLength(1);
    const res = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(res.ok).toBe(true);
    const again = (await (
      await ok.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean };
    expect(again.ok).toBe(true);

    const lost = createPrereqsRoutes(
      () => ({ ok: true, message: "installed", manual: "" }),
      () => null,
    );
    const lostBody = (await (
      await lost.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { ok: boolean; errors: Array<{ message: string }> };
    expect(lostBody.ok).toBe(false);
    expect(lostBody.errors[0]?.message).toContain("still not found");

    const failing = createPrereqsRoutes(
      () => ({
        ok: false,
        message: "No installer here.",
        manual: "do it by hand",
      }),
      () => null,
    );
    const failBody = (await (
      await failing.handle(
        new Request("http://localhost/prereqs/install", { method: "POST" }),
      )
    ).json()) as { errors: Array<{ message: string }> };
    expect(failBody.errors[0]?.message).toContain("No installer here.");
    expect(failBody.errors[0]?.message).toContain("do it by hand");
  });
});

describe("amp prompt errors", () => {
  it("remembers a confirmed sign-in for the next prompt", async () => {
    const { ampSignedIn: signedIn, forgetAmpSignIn } =
      await import("../index.js");
    forgetAmpSignIn();
    let calls = 0;
    const h = {
      ...host("0.0.1"),
      run: () => {
        calls += 1;
        return { exitCode: 0, stdout: "me@example.com", stderr: "" };
      },
    };
    expect(await signedIn(h, { cached: true })).toBe(true);
    expect(await signedIn(h, { cached: true })).toBe(true);
    expect(calls).toBe(1);
    expect(await signedIn(h)).toBe(true);
    expect(calls).toBe(2);
    forgetAmpSignIn();
  });

  it("returns the answer of a successful run", async () => {
    const r = await sendWithFakeCli("echo answer");
    expect(r.content).toBe("answer");
  });

  it("raises a failed run as an error with the next step, even with output", async () => {
    const { forgetAmpSignIn } = await import("../index.js");
    forgetAmpSignIn();
    await expect(
      sendWithFakeCli("echo 'No saved accounts.'; exit 0"),
    ).rejects.toThrow("amp login");
  });
});
