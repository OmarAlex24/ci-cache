// Small GitHub Actions runtime helpers (no @actions/* dependency).
import fs from "node:fs";

export function input(name, fallback = "") {
  const key = `INPUT_${name.replaceAll(" ", "_").toUpperCase()}`;
  return process.env[key] ?? fallback;
}

export function boolInput(name, fallback = false) {
  const value = input(name, fallback ? "true" : "false").toLowerCase();
  return value === "true" || value === "1" || value === "yes";
}

function writeKeyValue(file, name, value) {
  if (!file) return;
  fs.appendFileSync(file, `${name}=${String(value ?? "")}\n`, "utf8");
}

export function setOutput(name, value) {
  writeKeyValue(process.env.GITHUB_OUTPUT, name, value);
}

export function saveState(name, value) {
  writeKeyValue(process.env.GITHUB_STATE, name, value);
}

export function readState(name, fallback = "") {
  return process.env[`STATE_${name}`] ?? fallback;
}

export function summary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`, "utf8");
}

export function warning(message) {
  console.log(`::warning title=ci-cache archive::${message}`);
}

export function error(message) {
  console.log(`::error title=ci-cache archive::${message}`);
}
