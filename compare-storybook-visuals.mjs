#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { chromium } from "playwright";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";

/**
 * Small Storybook visual comparison CLI.
 *
 * Example:
 *   node compare-storybook-visuals.mjs \
 *     --baseline https://storybook-main.example.com \
 *     --current https://storybook-pr.example.com \
 *     --stories button--primary card--default
 */

const DEFAULT_VIEWPORT_WIDTH = 1440;
const DEFAULT_VIEWPORT_HEIGHT = 900;
const DEFAULT_THRESHOLD = 0.1;
const DEFAULT_STABILIZE_MS = 400;
const DEFAULT_OUT_DIR = "visual-diffs";
const DEFAULT_AUTH_STATE_PATH = ".storybook-visual-auth.json";

function parseArgs(argv) {
  const parsed = {
    baseline: undefined,
    current: undefined,
    stories: [],
    threshold: DEFAULT_THRESHOLD,
    outDir: DEFAULT_OUT_DIR,
    viewportWidth: DEFAULT_VIEWPORT_WIDTH,
    viewportHeight: DEFAULT_VIEWPORT_HEIGHT,
    stabilizeMs: DEFAULT_STABILIZE_MS,
    failOnDiffPixels: 0,
    headful: false,
    login: false,
    authState: DEFAULT_AUTH_STATE_PATH,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    switch (arg) {
      case "--baseline":
        parsed.baseline = readValue(argv, index, arg);
        index += 1;
        break;
      case "--current":
        parsed.current = readValue(argv, index, arg);
        index += 1;
        break;
      case "--threshold":
        parsed.threshold = Number(readValue(argv, index, arg));
        index += 1;
        break;
      case "--out-dir":
        parsed.outDir = readValue(argv, index, arg);
        index += 1;
        break;
      case "--viewport-width":
        parsed.viewportWidth = Number(readValue(argv, index, arg));
        index += 1;
        break;
      case "--viewport-height":
        parsed.viewportHeight = Number(readValue(argv, index, arg));
        index += 1;
        break;
      case "--stabilize-ms":
        parsed.stabilizeMs = Number(readValue(argv, index, arg));
        index += 1;
        break;
      case "--fail-on-diff-pixels":
        parsed.failOnDiffPixels = Number(readValue(argv, index, arg));
        index += 1;
        break;
      case "--headful":
        parsed.headful = true;
        break;
      case "--login":
        parsed.login = true;
        parsed.headful = true;
        break;
      case "--auth-state":
        parsed.authState = readValue(argv, index, arg);
        index += 1;
        break;
      case "--stories": {
        const values = [];
        let nextIndex = index + 1;

        while (nextIndex < argv.length && !argv[nextIndex].startsWith("--")) {
          values.push(argv[nextIndex]);
          nextIndex += 1;
        }

        parsed.stories.push(...values);
        index = nextIndex - 1;
        break;
      }
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return parsed;
}

function readValue(argv, index, argName) {
  const value = argv[index + 1];

  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${argName}`);
  }

  return value;
}

function validateConfig(config) {
  const errors = [];

  if (!config.baseline) errors.push("Missing --baseline");
  if (!config.current) errors.push("Missing --current");
  if (config.stories.length === 0) errors.push("Missing --stories");
  if (
    !Number.isFinite(config.threshold) ||
    config.threshold < 0 ||
    config.threshold > 1
  ) {
    errors.push("--threshold must be a number between 0 and 1");
  }
  if (!Number.isInteger(config.viewportWidth) || config.viewportWidth <= 0) {
    errors.push("--viewport-width must be a positive integer");
  }
  if (!Number.isInteger(config.viewportHeight) || config.viewportHeight <= 0) {
    errors.push("--viewport-height must be a positive integer");
  }
  if (!Number.isInteger(config.stabilizeMs) || config.stabilizeMs < 0) {
    errors.push("--stabilize-ms must be a non-negative integer");
  }
  if (
    !Number.isInteger(config.failOnDiffPixels) ||
    config.failOnDiffPixels < 0
  ) {
    errors.push("--fail-on-diff-pixels must be a non-negative integer");
  }

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
}

function printUsage() {
  console.log(`
Usage:
  node compare-storybook-visuals.mjs \
    --baseline https://storybook-main.example.com \
    --current https://storybook-pr.example.com \
    --stories button--primary card--default

Options:
  --baseline <url>              Baseline Storybook URL, usually main branch
  --current <url>               Current Storybook URL, usually branch/PR deploy
  --stories <stories...>        Story IDs or Storybook iframe/canvas URLs
  --threshold <number>          Pixelmatch threshold, default ${DEFAULT_THRESHOLD}
  --out-dir <path>              Output directory, default ${DEFAULT_OUT_DIR}
  --viewport-width <number>     Viewport width, default ${DEFAULT_VIEWPORT_WIDTH}
  --viewport-height <number>    Viewport height, default ${DEFAULT_VIEWPORT_HEIGHT}
  --stabilize-ms <number>       Delay before screenshot, default ${DEFAULT_STABILIZE_MS}
  --fail-on-diff-pixels <n>     Allowed pixel diff count before failing, default 0
  --headful                     Run browser visibly instead of headless
  --login                       Open browser, let you log in manually, then save auth state
  --auth-state <path>           Playwright auth state file, default ${DEFAULT_AUTH_STATE_PATH}
`);
}

function normalizeStoryId(input) {
  if (!input.trim()) {
    throw new Error("Story input cannot be empty");
  }

  if (
    looksLikeUrl(input) ||
    input.includes("iframe.html") ||
    input.includes("?")
  ) {
    const url = new URL(input, "https://storybook.local");
    const storyId =
      url.searchParams.get("id") ||
      url.searchParams.get("path")?.replace(/^\/story\//, "");

    if (!storyId) {
      throw new Error(`Could not extract Storybook story id from: ${input}`);
    }

    return storyId;
  }

  return input;
}

function looksLikeUrl(value) {
  return value.startsWith("http://") || value.startsWith("https://");
}

function buildIframeUrl(storybookUrl, storyId) {
  const baseUrl = storybookUrl.replace(/\/$/, "");
  const encodedStoryId = encodeURIComponent(storyId);
  return `${baseUrl}/iframe.html?id=${encodedStoryId}`;
}

function toSafeFilename(value) {
  return value
    .replace(/[^a-z0-9-_]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
}

async function screenshotStory({ page, url, outputPath, stabilizeMs }) {
  await page.goto(url, {
    waitUntil: "networkidle",
  });

  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation: none !important;
        transition: none !important;
        caret-color: transparent !important;
      }
    `,
  });

  if (stabilizeMs > 0) {
    await page.waitForTimeout(stabilizeMs);
  }

  await page.screenshot({
    path: outputPath,
    fullPage: true,
  });
}

function compareImages({ baselinePath, currentPath, diffPath, threshold }) {
  const baseline = PNG.sync.read(fs.readFileSync(baselinePath));
  const current = PNG.sync.read(fs.readFileSync(currentPath));

  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      status: "failed",
      reason: `image sizes differ: ${baseline.width}x${baseline.height} vs ${current.width}x${current.height}`,
      diffPixels: Number.POSITIVE_INFINITY,
    };
  }

  const diff = new PNG({
    width: baseline.width,
    height: baseline.height,
  });

  const diffPixels = pixelmatch(
    baseline.data,
    current.data,
    diff.data,
    baseline.width,
    baseline.height,
    { threshold },
  );

  if (diffPixels > 0) {
    fs.writeFileSync(diffPath, PNG.sync.write(diff));
  }

  return {
    status: diffPixels === 0 ? "passed" : "failed",
    diffPixels,
  };
}

async function compareStory({ browser, config, storyId }) {
  const context = await browser.newContext({
    viewport: {
      width: config.viewportWidth,
      height: config.viewportHeight,
    },
    storageState: fs.existsSync(config.authState)
      ? config.authState
      : undefined,
  });

  const page = await context.newPage();

  try {
    const safeName = toSafeFilename(storyId);
    const baselinePath = path.join(config.outDir, `${safeName}-baseline.png`);
    const currentPath = path.join(config.outDir, `${safeName}-current.png`);
    const diffPath = path.join(config.outDir, `${safeName}-diff.png`);

    const baselineUrl = buildIframeUrl(config.baseline, storyId);
    const currentUrl = buildIframeUrl(config.current, storyId);

    await screenshotStory({
      page,
      url: baselineUrl,
      outputPath: baselinePath,
      stabilizeMs: config.stabilizeMs,
    });

    await screenshotStory({
      page,
      url: currentUrl,
      outputPath: currentPath,
      stabilizeMs: config.stabilizeMs,
    });

    const result = compareImages({
      baselinePath,
      currentPath,
      diffPath,
      threshold: config.threshold,
    });

    const passed = result.diffPixels <= config.failOnDiffPixels;

    return {
      storyId,
      passed,
      diffPixels: result.diffPixels,
      reason: result.reason,
      baselinePath,
      currentPath,
      diffPath:
        result.diffPixels > 0 && Number.isFinite(result.diffPixels)
          ? diffPath
          : undefined,
    };
  } finally {
    await page.close();
    await context.close();
  }
}

async function runManualLogin({ browser, config, storyId }) {
  const context = await browser.newContext({
    viewport: {
      width: config.viewportWidth,
      height: config.viewportHeight,
    },
  });

  const baselinePage = await context.newPage();
  const currentPage = await context.newPage();

  const baselineUrl = buildIframeUrl(config.baseline, storyId);
  const currentUrl = buildIframeUrl(config.current, storyId);

  console.log(`Opening baseline: ${baselineUrl}`);
  await baselinePage.goto(baselineUrl, { waitUntil: "domcontentloaded" });

  console.log(`Opening current:  ${currentUrl}`);
  await currentPage.goto(currentUrl, { waitUntil: "domcontentloaded" });

  console.log("Log in manually in the browser windows/tabs as needed.");
  console.log("Make sure the story is visible in both baseline and current.");
  console.log(
    "When both are authenticated, return here and press Enter to save the session.",
  );

  await waitForEnter();

  await context.storageState({ path: config.authState });
  await context.close();

  console.log(`Saved auth state to ${config.authState}`);
}

function waitForEnter() {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.once("data", () => {
      process.stdin.pause();
      resolve();
    });
  });
}

function printResult(result) {
  if (result.passed) {
    console.log(
      `✅ ${result.storyId}: no blocking differences (${result.diffPixels} pixels)`,
    );
    return;
  }

  if (result.reason) {
    console.log(`❌ ${result.storyId}: ${result.reason}`);
    return;
  }

  console.log(`❌ ${result.storyId}: ${result.diffPixels} pixels differ`);
  if (result.diffPath) {
    console.log(`   diff: ${result.diffPath}`);
  }
}

async function main() {
  const config = parseArgs(process.argv.slice(2));
  validateConfig(config);

  fs.mkdirSync(config.outDir, { recursive: true });

  const storyIds = [...new Set(config.stories.map(normalizeStoryId))];

  const browser = await chromium.launch({
    headless: !config.headful,
  });

  if (config.login) {
    await runManualLogin({ browser, config, storyId: storyIds[0] });
    await browser.close();
    return;
  }

  const results = [];

  try {
    for (const storyId of storyIds) {
      const result = await compareStory({ browser, config, storyId });
      results.push(result);
      printResult(result);
    }
  } finally {
    await browser.close();
  }

  const failedResults = results.filter((result) => !result.passed);

  console.log(
    `\nCompared ${results.length} stories. ${failedResults.length} failed.`,
  );

  if (failedResults.length > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(`\n${error.message}\n`);
  printUsage();
  process.exit(1);
});
