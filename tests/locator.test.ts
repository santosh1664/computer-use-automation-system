import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArtifactStep } from "../src/artifact/schema.js";
import { LocatorResolutionError, createSurface, resolveLocator, type SurfaceHandle } from "../src/surface/playwrightSurface.js";

let surface: SurfaceHandle;

beforeEach(async () => {
  surface = await createSurface(true);
});

afterEach(async () => {
  await surface.close();
});

function stepWithLocators(locators: ArtifactStep["target"]["locators"]): ArtifactStep {
  return {
    id: "step-under-test",
    action: "click",
    safetyClass: "safe",
    target: { locators },
    expected: []
  };
}

describe("resolveLocator fallback chain", () => {
  it("accepts the first candidate when it is directly actionable", async () => {
    await surface.page.setContent(`<button id="confirm">Confirm</button>`);
    const step = stepWithLocators([
      { strategy: "role", value: "Confirm", robustness: "primary: accessible name" },
      { strategy: "css", value: "#confirm", robustness: "fallback: id selector" }
    ]);

    const { locator, attempts } = await resolveLocator(surface.page, step);

    expect(attempts).toEqual([{ index: 0, strategy: "role", value: "Confirm", outcome: "success" }]);
    expect(await locator.isVisible()).toBe(true);
  });

  it("falls back to the next candidate when an earlier one does not resolve", async () => {
    // No accessible label wiring (no <label for>, no aria-label) so the
    // "label" strategy cannot resolve, but the field is reachable by a
    // stable data attribute -- exactly the legacy-markup case this chain
    // exists for.
    await surface.page.setContent(`
      <table>
        <tr><td>Member ID</td><td><input data-testid="member-id-input" /></td></tr>
      </table>
    `);
    const step = stepWithLocators([
      { strategy: "label", value: "Member ID", robustness: "primary: accessible label" },
      { strategy: "css", value: "[data-testid='member-id-input']", robustness: "fallback: stable data attribute" }
    ]);

    const { attempts } = await resolveLocator(surface.page, step);

    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ index: 0, strategy: "label", outcome: "failed" });
    expect(attempts[0].reason).toBeTruthy();
    expect(attempts[1]).toMatchObject({ index: 1, strategy: "css", outcome: "success" });
  });

  it("throws a structured LocatorResolutionError when every candidate fails", async () => {
    await surface.page.setContent(`<p>Nothing actionable here.</p>`);
    const step = stepWithLocators([
      { strategy: "label", value: "Missing Label", robustness: "primary" },
      { strategy: "css", value: "#does-not-exist", robustness: "fallback" }
    ]);

    await expect(resolveLocator(surface.page, step)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(LocatorResolutionError);
      const locatorError = error as LocatorResolutionError;
      expect(locatorError.stepId).toBe("step-under-test");
      expect(locatorError.attempts).toHaveLength(2);
      expect(locatorError.attempts.every((attempt) => attempt.outcome === "failed")).toBe(true);
      return true;
    });
  });
});
