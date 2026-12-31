#!/usr/bin/env node
"use strict";

// Checks .env for the settings NEXHOST needs. It prints names and status only, never values.
// Usage:
//   node scripts/check-env.js        report what is set, missing, empty or invalid
//   node scripts/check-env.js --fix  fill in generated secrets, append missing keys, and never change a value that is already set
// Exit code is 0 when every applicable setting is present and valid, otherwise 1.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const envPath = process.env.NEXHOST_ENV_FILE || path.join(__dirname, "..", ".env");
const examplePath = path.join(__dirname, "..", ".env.example");
const gitignorePath = path.join(__dirname, "..", ".gitignore");
const fix = process.argv.includes("--fix");

const isTrueOrFalse = value => value === "true" || value === "false";
const isBase64Key = value => {
    try { return Buffer.from(value, "base64").length === 32; } catch { return false; }
};
const isOn = (env, key) => env.get(key) === "true";
const isFilled = (env, key) => Boolean(env.get(key));

// needed: "required" (always), a function(env) that says whether the rule applies, or
// "optional" (reported only when present). generate: creates a value for --fix.
const RULES = [
    { key: "DATABASE_URL", needed: "required", help: "PostgreSQL connection",
        hint: "must start with postgres:// or postgresql://", valid: v => /^postgres(ql)?:\/\//.test(v) },
    { key: "NEXHOST_CONFIG_ENCRYPTION_KEY", needed: "required", generate: () => crypto.randomBytes(32).toString("base64"),
        help: "encrypts stored secrets; never change it after data exists",
        hint: "must be base64 text that decodes to 32 bytes", valid: isBase64Key },
    { key: "NEXHOST_PUBLIC_URL", needed: "required", help: "public address for links, webhooks and OAuth",
        hint: "must start with https:// and have no trailing slash or path", valid: v => /^https:\/\/[^/\s]+$/.test(v) },
    { key: "SUPPORT_EMAIL", needed: "required", help: "contact address shown to users" },
    { key: "NEXHOST_TRUST_PROXY", needed: env => isFilled(env, "NEXHOST_PUBLIC_URL"), help: "needed when a tunnel or proxy is used",
        hint: "must be exactly true", valid: v => v === "true" },
    { key: "SMTP_HOST", needed: "optional", help: "outgoing mail server (sign-up verification, password reset)" },
    { key: "SMTP_PORT", needed: "optional", help: "outgoing mail port" },
    { key: "SMTP_USER", needed: "optional", help: "outgoing mail login" },
    { key: "SMTP_PASS", needed: "optional", help: "outgoing mail password" },
    { key: "SMTP_FROM", needed: "optional", help: "sender address for emails" },
    { key: "OAUTH_STATE_SECRET", needed: "optional", generate: () => crypto.randomBytes(32).toString("hex"), help: "signs OAuth sign-in state" },
    { key: "GOOGLE_CLIENT_ID", needed: "optional", help: "Google sign-in" },
    { key: "GOOGLE_CLIENT_SECRET", needed: "optional", help: "Google sign-in" },
    { key: "GITHUB_CLIENT_ID", needed: "optional", help: "GitHub sign-in" },
    { key: "GITHUB_CLIENT_SECRET", needed: "optional", help: "GitHub sign-in" },
    { key: "NEXHOST_MTN_MOMO_ENABLED", needed: "required", help: "MTN MoMo switch",
        hint: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_ORANGE_MONEY_ENABLED", needed: "required", help: "Orange Money switch",
        hint: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_BANK_TRANSFER_ENABLED", needed: "required", help: "bank transfer switch",
        hint: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_CRYPTO_ENABLED", needed: "required", help: "crypto switch",
        hint: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NOTCH_PAY_PUBLIC_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay public key" },
    { key: "NOTCH_PAY_PRIVATE_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay private key" },
    { key: "NOTCH_PAY_HASH_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay webhook key" },
    { key: "NEXHOST_BANK_NAME", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank name shown to buyers" },
    { key: "NEXHOST_BANK_ACCOUNT_NAME", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank account name" },
    { key: "NEXHOST_BANK_ACCOUNT_NUMBER", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank account number" },
    { key: "NEXHOST_CRYPTO_WALLET_ADDRESS", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "public receiving address",
        hint: "letters and numbers only, no spaces", valid: v => /^[A-Za-z0-9]+$/.test(v) },
    { key: "NEXHOST_CRYPTO_ASSET", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "stablecoin, for example USDT",
        hint: "capital letters or numbers, for example USDT", valid: v => /^[A-Z0-9]{2,10}$/.test(v) },
    { key: "NEXHOST_CRYPTO_NETWORK", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "network name exactly as in your wallet, for example TRON" },
];

function readEnv(file) {
    const values = new Map();
    if (!fs.existsSync(file)) return values;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (match) values.set(match[1], match[2].trim().replace(/^["']|["']$/g, ""));
    }
    return values;
}

function applies(rule, env) {
    if (rule.needed === "required") return true;
    if (typeof rule.needed === "function") return rule.needed(env);
    return false;
}

function main() {
    if (fix && !fs.existsSync(envPath)) {
        fs.copyFileSync(examplePath, envPath);
        console.log("Created .env from .env.example.");
    }
    if (!fs.existsSync(envPath)) {
        console.log("No .env file found. Run with --fix to create one.");
        process.exit(1);
    }

    const env = readEnv(envPath);
    const appended = [];
    const filledInFile = new Map();
    let failures = 0;

    for (const rule of RULES) {
        const present = env.has(rule.key);
        const value = env.get(rule.key) || "";

        if (!applies(rule, env)) {
            if (present && value) console.log(`  [skip]      ${rule.key}  (not needed for your current settings)`);
            continue;
        }
        if (rule.needed === "optional" && !value) continue;

        if (!value) {
            const generated = fix && rule.generate ? rule.generate() : "";
            if (generated) {
                if (present) filledInFile.set(rule.key, generated);
                else appended.push(`${rule.key}=${generated}`);
                console.log(`  [generated] ${rule.key}  ${rule.help}`);
                continue;
            }
            if (fix && !present) {
                appended.push(`${rule.key}=`);
                console.log(`  [added]     ${rule.key}  fill in: ${rule.help}`);
            } else {
                console.log(`  [${present ? "empty" : "MISSING"}]     ${rule.key}  ${rule.help}`);
            }
            failures++;
            continue;
        }

        if (rule.valid && !rule.valid(value)) {
            console.log(`  [invalid]   ${rule.key}  ${rule.hint || "check the value"}`);
            failures++;
            continue;
        }
        console.log(`  [ok]        ${rule.key}`);
    }

    if (fix && (appended.length || filledInFile.size)) {
        let text = fs.readFileSync(envPath, "utf8");
        for (const [key, generated] of filledInFile) {
            text = text.replace(new RegExp(`^${key}=[ \\t]*\\r?$`, "m"), `${key}=${generated}`);
        }
        if (appended.length) text += "\n# Added by scripts/check-env.js. Review each value.\n" + appended.join("\n") + "\n";
        fs.writeFileSync(envPath, text);
        console.log(`\nUpdated .env: ${filledInFile.size} generated secret(s) written, ${appended.length} key(s) appended. Existing values were not changed.`);
    }

    const gitignore = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf8") : "";
    if (!/^\.env$/m.test(gitignore)) {
        console.log("\nWarning: .env is not listed in .gitignore. Keep it out of Git.");
        failures++;
    }

    console.log(failures ? `\n${failures} setting(s) still need attention.` : "\nAll applicable settings are present and valid.");
    process.exit(failures ? 1 : 0);
}

main();
