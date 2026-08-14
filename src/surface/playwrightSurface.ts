import { chromium, type Browser, type Locator, type Page } from "@playwright/test";
import type { ArtifactOutput, ArtifactStep, Checkpoint, ErrorHandler } from "../artifact/schema.js";
import { substituteParams } from "../artifact/schema.js";

export type SurfaceHandle = {
  browser: Browser;
  page: Page;
  close: () => Promise<void>;
};

export async function createSurface(headless = true): Promise<SurfaceHandle> {
  const browser = await chromium.launch({ headless });
  const page = await browser.newPage();
  return {
    browser,
    page,
    close: () => browser.close()
  };
}

export async function observePage(page: Page): Promise<{ url: string; title: string; text: string }> {
  return {
    url: page.url(),
    title: await page.title(),
    text: normalizeText(await page.locator("body").innerText().catch(() => ""))
  };
}

export async function performStep(page: Page, baseUrl: string, step: ArtifactStep, params: Record<string, unknown>): Promise<void> {
  if (step.action === "navigate") {
    const relative = substituteParams(step.target.url, params) ?? "/";
    await page.goto(new URL(relative, baseUrl).toString());
    return;
  }

  if (step.action === "waitFor") {
    for (const expected of step.expected) {
      await page.getByText(expected).waitFor({ timeout: 5000 });
    }
    return;
  }

  if (step.action === "checkpoint") {
    return;
  }

  const locator = resolveLocator(page, step);
  if (step.action === "fill") {
    await locator.fill(substituteParams(step.value, params) ?? "");
    return;
  }
  if (step.action === "click") {
    await locator.click();
    return;
  }
  if (step.action === "extract") {
    await locator.waitFor({ timeout: 5000 });
    return;
  }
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

function resolveLocator(page: Page, step: ArtifactStep): Locator {
  const locator = step.target.locators?.[0];
  if (!locator) {
    throw new Error(`Step ${step.id} requires a locator`);
  }
  if (locator.strategy === "label") return page.getByLabel(locator.value);
  if (locator.strategy === "text") return page.getByText(locator.value);
  if (locator.strategy === "role") return page.getByRole("button", { name: locator.value });
  if (locator.strategy === "xpath") return page.locator(`xpath=${locator.value}`);
  return page.locator(locator.value);
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}
