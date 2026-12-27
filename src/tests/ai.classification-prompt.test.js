import assert from "node:assert/strict";
import test from "node:test";
import aiService from "../modules/ai/ai.service.js";

test("classification keeps all categories in a small catalog", () => {
  const categories = [{ id: 1, name: "Billing" }, { id: 2, name: "Access" }];
  const prompt = aiService.buildClassificationMessages({ title: "Invoice", description: "A question" }, categories);
  assert.deepEqual(prompt.candidates, categories);
  assert.match(prompt.user, /1: Billing\n- 2: Access/);
});

test("provider category IDs resolve to canonical active names without changing the public result", () => {
  const categories = [{ id: 42, name: "Billing" }];
  const valid = aiService.validateClassificationResponse(JSON.stringify({
    suggestedCategoryId: "42", confidence: 0.9, reason: "Invoice issue",
  }), categories);
  assert.deepEqual(valid.result, { suggestedCategory: "Billing", suggestedCategoryId: "42", confidence: 0.9, reason: "Invoice issue" });
  assert.throws(() => aiService.validateClassificationResponse(JSON.stringify({
    suggestedCategoryId: "99", confidence: 0.9, reason: "Invalid category",
  }), categories), /not in the active category list/);
});

test("large catalogs stay within the prompt budget and prioritize relevant active categories", () => {
  const categories = Array.from({ length: 1500 }, (_, i) => ({ id: i + 1, name: `Unrelated_category_${i}` }));
  const current = { id: 2001, name: "General Support" };
  const relevant = { id: 2002, name: "Dashboard Charts", description: "Dashboard refresh" };
  categories.push(current, relevant);
  const prompt = aiService.buildClassificationMessages({
    title: "Dashboard chart blank", description: `Dashboard refresh ${"界".repeat(4000)}`,
    category_id: current.id,
  }, categories);
  assert.ok(Buffer.byteLength(prompt.system + prompt.user) <= 5000);
  assert.ok(prompt.candidates.includes(current));
  assert.ok(prompt.candidates.includes(relevant));
  assert.ok(prompt.candidates.length < categories.length);
  const excluded = categories.find((category) => !prompt.candidates.includes(category));
  assert.throws(() => aiService.validateClassificationResponse(JSON.stringify({
    suggestedCategory: excluded.name, confidence: 0.9, reason: "test",
  }), prompt.candidates), /not in the active category list/);
});

test("classification sends only the redacted ticket text and selected category names", () => {
  const prompt = aiService.buildClassificationMessages({
    title: "Contact qa@example.com", description: "Card 4111 1111 1111 1111",
    customer: { name: "Private QA identity" },
  }, [{ id: 1, name: "Billing", description: "Internal category metadata" }]);
  assert.doesNotMatch(prompt.user, /qa@example\.com|4111|Private QA identity|Internal category metadata/);
  assert.match(prompt.user, /REDACTED_EMAIL/);
  assert.match(prompt.user, /REDACTED_CARD/);
});
