import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const rootDir = path.resolve(import.meta.dirname, "..");
const demoDir = path.join(rootDir, "demo");
const tmpVideoDir = path.join(rootDir, ".tmp", "video");
fs.mkdirSync(demoDir, { recursive: true });
fs.mkdirSync(tmpVideoDir, { recursive: true });

const edgeCandidates = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
];
const executablePath = edgeCandidates.find((p) => fs.existsSync(p));
if (!executablePath) {
  throw new Error("Could not find system Edge or Chrome executable.");
}

async function waitForServer(url, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`RelayOps server did not start within ${timeoutMs}ms`);
}

function runFfmpeg(inputWebm, outputMp4) {
  return new Promise((resolve, reject) => {
    const ff = spawn(
      "ffmpeg",
      [
        "-y",
        "-i",
        inputWebm,
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "22",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-an",
        outputMp4
      ],
      { stdio: "inherit" }
    );
    ff.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}`));
    });
    ff.on("error", reject);
  });
}

async function main() {
  const port = 8791;
  const serverProc = spawn("bun", ["server/index.ts"], {
    cwd: rootDir,
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
    stdio: "pipe"
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForServer(`${baseUrl}/api/health`);

    const browser = await chromium.launch({
      executablePath,
      headless: true
    });

    const pageErrors = [];
    const consoleErrors = [];
    const failedRequests = [];

    // 1. Desktop 1280x720 HD live walkthrough + video recording
    const desktopCtx = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      recordVideo: { dir: tmpVideoDir, size: { width: 1280, height: 720 } }
    });
    const page = await desktopCtx.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("requestfailed", (req) => {
      if (!req.url().includes("local.adguard.org")) {
        failedRequests.push(`${req.url()} (${req.failure()?.errorText})`);
      }
    });
    page.on("console", (msg) => {
      if (msg.type() === "error" && !msg.text().includes("ERR_CONNECTION_REFUSED")) {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => document.body.innerText.includes("INC-402"),
      { timeout: 15_000 }
    );
    await page.waitForTimeout(800);

    // Start live ConversationRelay WebSocket call right in the opening seconds!
    await page.getByRole("button", { name: /Start live call/i }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("Connected to /ws/conversation-relay"),
      { timeout: 10_000 }
    );
    await page.waitForTimeout(900);

    // Send realistic voice diagnosis command
    await page.getByRole("button", { name: "Diagnose checkout API" }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("PostgreSQL read-replica"),
      { timeout: 12_000 }
    );
    await page.waitForTimeout(1200);

    // Trigger live mid-stream barge-in interruption!
    await page.getByRole("button", { name: "What is firing right now?" }).click();
    await page.waitForTimeout(180);
    await page.getByRole("button", { name: /Trigger barge-in interrupt/i }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("Barge-in interrupt handled"),
      { timeout: 10_000 }
    );
    await page.waitForTimeout(1100);

    // Stage production rollback (arms 2FA guardrail)
    await page.getByRole("button", { name: "Roll back checkout API" }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("2FA Guardrail armed"),
      { timeout: 12_000 }
    );
    await page.waitForTimeout(1200);

    // Confirm via DTMF keypad 1 -> INC-402 flips live to resolved v4.18.1!
    await page.getByRole("button", { name: /1 Confirm/i }).click();
    await page.waitForFunction(
      () =>
        document.body.innerText.includes("resolved") &&
        document.body.innerText.includes("v4.18.1"),
      { timeout: 12_000 }
    );
    await page.waitForTimeout(1400);

    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    if (desktopOverflow) {
      throw new Error("Desktop horizontal overflow detected!");
    }

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await page.screenshot({
      path: path.join(demoDir, "desktop-console.png")
    });

    // Inspect live TwiML & ConversationRelay JSON Wire Log
    await page.getByRole("tab", { name: /TwiML & wire log/i }).click();
    await page.waitForTimeout(1600);
    await page.screenshot({
      path: path.join(demoDir, "desktop-wire.png")
    });

    // Inspect Outbound Call Trigger
    await page.getByRole("tab", { name: /Outbound call/i }).click();
    await page.waitForTimeout(700);
    await page.getByRole("button", { name: /Trigger outbound call/i }).click();
    await page.waitForFunction(
      () => document.body.innerText.includes("Outbound call payload validated"),
      { timeout: 10_000 }
    );
    await page.waitForTimeout(1400);

    const recordedVideo = page.video();
    await desktopCtx.close();

    const webmPath = await recordedVideo.path();
    const mp4Path = path.join(demoDir, "relayops-demo.mp4");
    await runFfmpeg(webmPath, mp4Path);

    // 2. Mobile 390x844 responsive verification
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true
    });
    const mPage = await mobileCtx.newPage();
    mPage.on("pageerror", (err) => pageErrors.push(`mobile: ${err.message}`));
    await mPage.goto(baseUrl, { waitUntil: "networkidle" });
    await mPage.waitForFunction(
      () => document.body.innerText.includes("INC-402"),
      { timeout: 15_000 }
    );
    await mPage.waitForTimeout(600);

    const mobileOverflow = await mPage.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    if (mobileOverflow) {
      throw new Error("Mobile 390x844 horizontal overflow detected!");
    }
    await mPage.screenshot({
      path: path.join(demoDir, "mobile-console.png"),
      fullPage: true
    });
    await mobileCtx.close();
    await browser.close();

    if (pageErrors.length > 0) {
      throw new Error(`Uncaught page errors: ${pageErrors.join("; ")}`);
    }
    if (consoleErrors.length > 0) {
      throw new Error(
        `Console errors detected: ${consoleErrors.join("; ")} | Failed requests: ${failedRequests.join("; ")}`
      );
    }

    const mp4Stats = fs.statSync(mp4Path);
    console.log("E2E verification PASSED:");
    console.log("- Desktop 1280x720 & Mobile 390x844 zero overflow verified");
    console.log("- Live WebSocket ConversationRelay setup -> diagnose -> barge-in interrupt -> 2FA DTMF 1 rollback verified");
    console.log("- Console errors: 0 | Page errors: 0");
    console.log(`- HD Demo video saved: ${mp4Path} (${(mp4Stats.size / 1024).toFixed(1)} KB)`);
  } finally {
    if (serverProc.pid) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/F", "/T", "/PID", String(serverProc.pid)], { stdio: "ignore" });
      } else {
        serverProc.kill("SIGTERM");
      }
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
