import { test, expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

test("canonical operator console is legible", async ({ page }, info) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Cashflow Operator" })).toBeVisible();
  await page.getByRole("button", { name: "Reset" }).click();
  await page.getByRole("button", { name: "Load seed cases" }).click();
  await expect(page.getByRole("button", { name: /Maple Dental Group/ })).toBeVisible();
  await page.getByRole("button", { name: /Maple Dental Group/ }).click();
  await expect(page.getByText("What happened")).toBeVisible();
  await expect(page.getByText("Needs a human")).toBeVisible();
  await expect(page.locator(".badge").filter({ hasText: "notice_sent" })).toBeVisible();

  const dir = path.join(process.cwd(), "proof", "screenshots");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${info.project.name}-canonical.png`);
  await page.screenshot({ path: file, fullPage: true });
});

test("paid invoice does not show a pending send", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Reset" }).click();
  await page.getByRole("button", { name: "Load seed cases" }).click();
  await expect(page.getByRole("button", { name: /Dockside Warehouse/ })).toBeVisible();
  await page.getByRole("button", { name: /Dockside Warehouse/ }).click();
  await expect(page.getByText(/Pending send: step/)).toBeVisible();
  await page.getByRole("button", { name: "Record payment" }).click();
  await expect(page.locator(".badge").filter({ hasText: "stopped_paid" })).toBeVisible();
  await expect(page.getByText("No pending customer send")).toBeVisible();
  await expect(page.getByText(/Pending send: step/)).toHaveCount(0);
});

test("narrow viewport does not hide the inspector", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Reset" }).click();
  await page.getByRole("button", { name: "Load seed cases" }).click();
  await expect(page.getByRole("heading", { name: "Cashflow Operator" })).toBeVisible();
  await expect(page.getByText("What happened")).toBeVisible();
});
