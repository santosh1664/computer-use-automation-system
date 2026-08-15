import net from "node:net";
import { chromium, type Browser, type Locator as PwLocator, type Page } from "@playwright/test";
import type { ArtifactOutput, ArtifactStep, Checkpoint, ErrorHandler, Locator as LocatorCandidate } from "../artifact/schema.js";
import { substituteParams } from "../artifact/schema.js";

export type SurfaceHandle = {
  browser: Browser;
  page: Page;
  /**
   * Chrome DevTools Protocol endpoint for this browser. A second process can
   * attach to the SAME live browser/context/page via `attachToLiveSession`
   * -- this is the seam a human operator uses to take control of the
   * automation's in-progress session rather than opening a fresh one.
   */
  cdpEndpoint: string;
  close: () => Promise<void>;
};

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (address && typeof address !== "string") {
        const port = address.port;
        server.close(() => resolve(port));
      } else {
        reject(new Error("Unable to allocate a free port for the CDP endpoint"));
      }
    });
  });
}

export async function createSurface(headless = true): Promise<SurfaceHandle> {
  const cdpPort = await getFreePort();
  const browser = await chromium.launch({ headless, args: [`--remote-debugging-port=${cdpPort}`] });
  const page = await browser.newPage();
  return {
    browser,
    page,
    cdpEndpoint: `http://127.0.0.1:${cdpPort}`,
    close: () => browser.close()
  };
}

/**
 * Used by an operator process (a separate CLI invocation, possibly a
 * separate OS process) to attach to the exact live browser/context/page an
 * in-progress automation run is using, so a human can act on the real
 * session instead of a freshly opened one. Closing the returned browser
 * handle only disconnects this client -- it does not tear down the
 * underlying session, which the owning process is still using.
 */
export async function attachToLiveSession(cdpEndpoint: string): Promise<{ browser: Browser; page: Page }> {
  const browser = await chromium.connectOverCDP(cdpEndpoint);
  const context = browser.contexts()[0];
  if (!context) {
    throw new Error(`No live browser context available at ${cdpEndpoint}`);
  }
  const page = context.pages()[0] ?? (await context.newPage());
  return { browser, page };
}

/**
 * `innerText` never reflects what's typed into a form control -- a filled
 * `<input>` looks identical to an empty one in the body text. Without this,
 * a planner has no way to tell "I already filled this field" from "nothing
 * happened yet" and can loop on the same fill decision forever. This reads
 * current form field values directly so the observation actually reflects
 * page state, not just static markup.
 */
async function describeFormState(page: Page): Promise<string> {
  const fields = await page.evaluate(() => {
    const elements = Array.from(document.querySelectorAll("input, textarea, select")) as Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>;
    return elements
      .filter((el) => el.value)
      .map((el) => {
        const label = el.labels?.[0]?.textContent?.trim() || el.getAttribute("name") || el.getAttribute("id") || el.tagName.toLowerCase();
        return `${label}="${el.value}"`;
      });
  }).catch(() => [] as string[]);
  return fields.length > 0 ? `[Form field values currently entered: ${fields.join(", ")}]` : "";
}

export async function observePage(page: Page): Promise<{ url: string; title: string; text: string }> {
  const bodyText = normalizeText(await page.locator("body").innerText().catch(() => ""));
  const formState = await describeFormState(page);
  return {
    url: page.url(),
    title: await page.title(),
    text: formState ? `${bodyText} ${formState}` : bodyText
  };
}

export type LocatorAttempt = {
  index: number;
  strategy: LocatorCandidate["strategy"];
  value: string;
  outcome: "success" | "failed";
  reason?: string;
};

export class LocatorResolutionError extends Error {
  constructor(public readonly stepId: string, public readonly attempts: LocatorAttempt[]) {
    super(`Step ${stepId}: no locator candidate resolved to an actionable target (tried ${attempts.length}).`);
    this.name = "LocatorResolutionError";
  }
}

export type PerformStepResult = { attempts?: LocatorAttempt[] };

export async function performStep(page: Page, baseUrl: string, step: ArtifactStep, params: Record<string, unknown>): Promise<PerformStepResult> {
  if (step.action === "navigate") {
    const relative = substituteParams(step.target.url, params) ?? "/";
    await page.goto(new URL(relative, baseUrl).toString());
    return {};
  }

  if (step.action === "waitFor") {
    for (const expected of step.expected) {
      await page.getByText(expected).waitFor({ timeout: 5000 });
    }
    return {};
  }

  if (step.action === "checkpoint") {
    return {};
  }

  const { locator, attempts } = await resolveLocator(page, step);
  if (step.action === "fill") {
    await locator.fill(substituteParams(step.value, params) ?? "");
    return { attempts };
  }
  if (step.action === "click") {
    await locator.click();
    return { attempts };
  }
  if (step.action === "extract") {
    await locator.waitFor({ timeout: 5000 });
    return { attempts };
  }
  return { attempts };
}

export async function checkErrorHandlers(page: Page, handlers: ErrorHandler[]): Promise<ErrorHandler | undefined> {
  const text = (await observePage(page)).text;
  return handlers.find((handler) => text.includes(handler.whenTextPresent));
}

export async function verifyCheckpoint(page: Page, checkpoint: Checkpoint): Promise<boolean> {
  if (checkpoint.type === "url") {
    return page.url().includes(checkpoint.value);
  }
  if (checkpoint.type === "selector") {
    return page.locator(checkpoint.value).isVisible({ timeout: checkpoint.timeoutMs }).catch(() => false);
  }
  return page.getByText(checkpoint.value).isVisible({ timeout: checkpoint.timeoutMs }).catch(() => false);
}

export async function extractOutputs(page: Page, outputs: ArtifactOutput[]): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const output of outputs) {
    values[output.name] = normalizeText(await page.locator(output.selector).innerText());
  }
  return values;
}

export async function saveScreenshot(page: Page, filePath: string): Promise<string> {
  await page.screenshot({ path: filePath, fullPage: true });
  return filePath;
}

/**
 * Locator candidates are tried in the order they're declared on the step
 * (accessibility-first strategies should be listed before brittle ones). A
 * candidate is only accepted once it actually resolves to a visible,
 * actionable element on the live page -- syntactic resolution alone isn't
 * enough, since e.g. a `label` locator can match zero elements on a legacy
 * page with no `<label for>` wiring.
 */
export async function resolveLocator(page: Page, step: ArtifactStep): Promise<{ locator: PwLocator; attempts: LocatorAttempt[] }> {
  const candidates = step.target.locators ?? [];
  if (candidates.length === 0) {
    throw new Error(`Step ${step.id} requires at least one locator candidate`);
  }

  const attempts: LocatorAttempt[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const locator = buildCandidateLocator(page, candidate).first();
    try {
      await locator.waitFor({ state: "visible", timeout: 1500 });
      attempts.push({ index, strategy: candidate.strategy, value: candidate.value, outcome: "success" });
      return { locator, attempts };
    } catch (error) {
      attempts.push({
        index,
        strategy: candidate.strategy,
        value: candidate.value,
        outcome: "failed",
        reason: error instanceof Error ? error.message.split("\n")[0] : String(error)
      });
    }
  }

  throw new LocatorResolutionError(step.id, attempts);
}

function buildCandidateLocator(page: Page, candidate: LocatorCandidate): PwLocator {
  if (candidate.strategy === "label") return page.getByLabel(candidate.value);
  if (candidate.strategy === "text") return page.getByText(candidate.value);
  if (candidate.strategy === "role") return page.getByRole((candidate.role ?? "button") as Parameters<Page["getByRole"]>[0], { name: candidate.value });
  if (candidate.strategy === "xpath") return page.locator(`xpath=${candidate.value}`);
  return page.locator(candidate.value);
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
