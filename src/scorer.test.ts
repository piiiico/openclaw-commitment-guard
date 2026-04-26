import { describe, it, expect } from "vitest";
import { scorePackages } from "./scorer.js";

const API_URL = "https://poc-backend.amdal-dev.workers.dev";

describe("scorePackages", () => {
  it("scores npm packages from the live API", async () => {
    const result = await scorePackages(API_URL, ["chalk", "express"], "npm");

    expect(result.packages).toHaveLength(2);

    const chalk = result.packages.find((p) => p.name === "chalk");
    expect(chalk).toBeDefined();
    expect(chalk!.commitmentScore).toBeGreaterThan(0);
    expect(chalk!.ecosystem).toBe("npm");
    expect(chalk!.riskLevel).toBe("CRITICAL"); // sole maintainer + 400M/wk
    expect(chalk!.summary).toContain("sole maintainer");

    const express = result.packages.find((p) => p.name === "express");
    expect(express).toBeDefined();
    expect(express!.commitmentScore).toBeGreaterThan(80);
    expect(express!.riskLevel).toBeNull(); // 5 maintainers, healthy
  });

  it("handles unknown packages gracefully", async () => {
    const result = await scorePackages(API_URL, ["this-package-definitely-does-not-exist-xyz"], "npm");
    expect(result.packages).toHaveLength(1);
    expect(result.packages[0]!.error).toBeDefined();
  });

  it("rejects empty package list", async () => {
    await expect(scorePackages(API_URL, [], "npm")).rejects.toThrow();
  });
});
