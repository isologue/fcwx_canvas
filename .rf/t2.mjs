import { chromium } from "playwright";
const BASE = "http://127.0.0.1:3003";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
const page = await ctx.newPage();
const reqs = [];
page.on("request", (r) => { if (r.url().includes("ai-proxy") && r.method() !== "GET") reqs.push((r.postData() || "").slice(0, 400)); });
await page.goto(BASE + "/files", { waitUntil: "domcontentloaded", timeout: 90000 });
await page.waitForTimeout(2500);
if (await page.locator("input#password").count()) {
  const f = page.locator('input#username, input#account').first();
  if (await f.count()) await f.fill("admin");
  await page.locator("input#password").fill("admin2026");
  await page.locator(".ant-modal button").filter({ hasText: /登\s*录/ }).first().click();
  await page.waitForTimeout(5000);
  await page.goto(BASE + "/files", { waitUntil: "domcontentloaded", timeout: 90000 });
  await page.waitForTimeout(3000);
}
console.log("  当前页面:", await page.title(), page.url());
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
// 选 PSD
await page.evaluate(() => {
  const seg = Array.from(document.querySelectorAll(".ant-segmented-item")).find(el => /PSD/.test(el.textContent));
  seg?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
await page.waitForTimeout(800);
await page.locator('input[type="file"]').first().setInputFiles({ name: "ref.png", mimeType: "image/png", buffer: png });
await page.waitForTimeout(3000);
await page.locator("textarea").first().fill("旧文件台 base64 测试");
await page.locator("button").filter({ hasText: /开始生成/ }).first().click();
await page.waitForTimeout(12000);
const payload = reqs.slice(-1)[0] || "(无请求)";
console.log("  请求体片段:", payload.slice(0, 300));
const state = await page.evaluate(() => document.body.innerText.slice(0, 600));
console.log("  页面状态片段:", JSON.stringify(state.slice(0, 400)));
await browser.close();
