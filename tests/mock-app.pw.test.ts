import { expect, test } from "@playwright/test";
import { startMockBankApp } from "../src/mock-app/server.js";

test("legacy mock app supports member lookup and not-found states", async ({ page }) => {
  const app = await startMockBankApp(0);
  try {
    await page.goto(app.baseUrl);
    await page.getByLabel("Member ID").fill("12345");
    await page.getByRole("button", { name: "Lookup" }).click();
    await expect(page.getByText("Account Summary")).toBeVisible();
    await expect(page.locator("[data-field='member-name']")).toHaveText("Avery Johnson");
    await expect(page.locator("[data-field='savings-balance']")).toHaveText("$4,210.44");

    await page.goto(app.baseUrl);
    await page.getByLabel("Member ID").fill("00000");
    await page.getByRole("button", { name: "Lookup" }).click();
    await expect(page.getByRole("heading", { name: "No member found" })).toBeVisible();
  } finally {
    await app.close();
  }
});
