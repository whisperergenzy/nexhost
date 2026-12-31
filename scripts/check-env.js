#!/usr/bin/env node
"use strict";

// Checks .env for the settings NEXHOST needs. It prints names and status only, never values.
// Usage:
//   node scripts/check-env.js        report what is set, missing or invalid
//   node scripts/check-env.js --fix  append missing keys (secrets are generated) and never change existing values
// Exit code is 0 when every required setting is present and valid, otherwise 1.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const envPath = process.env.NEXHOST_ENV_FILE || path.join(__dirname, "..", ".env");
const examplePath = path.join(__dirname, "..", ".env.example");
const fix = process.argv.includes("--fix");

const isTrueOrFalse = value => value === "true" || value === "false";
const isBase64Key = value => {
    try { return Buffer.from(value, "base64").length === 32; } catch { return false; }
};

// needed: "required" always, "tunnel" when a tunnel or reverse proxy is used,
// "email", "oauth", or a function(env) returning true when the rule applies.
const RULES = [
    { key: "DATABASE_URL", needed: "required", help: "PostgreSQL connection", valid: v => /^postgres(ql)?:\/\//.test(v) },
    { key: "NEXHOST_CONFIG_ENCRYPTION_KEY", needed: "required", generate: () => crypto.randomBytes(32).toString("base64"),
        help: "encrypts stored secrets; never change it after data exists", valid: isBase64Key },
    { key: "NEXHOST_PUBLIC_URL", needed: "required", help: "public address for links, webhooks and OAuth",
        valid: v => /^https:\/\/[^/\s]+$/.test(v) },
    { key: "SUPPORT_EMAIL", needed: "required", help: "contact address shown to users" },
    { key: "NEXHOST_TRUST_PROXY", needed: "tunnel", help: "must be true behind a tunnel or reverse proxy", valid: v => v === "true" },
    { key: "SMTP_HOST", needed: "email", help: "outgoing mail server (sign-up verification, password reset)" },
    { key: "SMTP_PORT", needed: "email", help: "outgoing mail port" },
    { key: "SMTP_USER", needed: "email", help: "outgoing mail login" },
    { key: "SMTP_PASS", needed: "email", help: "outgoing mail password" },
    { key: "SMTP_FROM", needed: "email", help: "sender address for emails" },
    { key: "OAUTH_STATE_SECRET", needed: "oauth", generate: () => crypto.randomBytes(32).toString("hex"),
        help: "signs OAuth sign-in state" },
    { key: "GOOGLE_CLIENT_ID", needed: "googleLogin", help: "Google sign-in" },
    { key: "GOOGLE_CLIENT_SECRET", needed: "googleLogin", help: "Google sign-in" },
    { key: "GITHUB_CLIENT_ID", needed: "githubLogin", help: "GitHub sign-in" },
    { key: "GITHUB_CLIENT_SECRET", needed: "githubLogin", help: "GitHub sign-in" },
    { key: "NEXHOST_MTN_MOMO_ENABLED", needed: "required", help: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_ORANGE_MONEY_ENABLED", needed: "required", help: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_BANK_TRANSFER_ENABLED", needed: "required", help: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NEXHOST_CRYPTO_ENABLED", needed: "required", help: "must be exactly true or false", valid: isTrueOrFalse },
    { key: "NOTCH_PAY_PUBLIC_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay (mobile money)" },
    { key: "NOTCH_PAY_PRIVATE_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay (mobile money)" },
    { key: "NOTCH_PAY_HASH_KEY", needed: env => isOn(env, "NEXHOST_MTN_MOMO_ENABLED") || isOn(env, "NEXHOST_ORANGE_MONEY_ENABLED"), help: "Notch Pay webhook signing" },
    { key: "NEXHOST_BANK_NAME", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank name shown to buyers" },
    { key: "NEXHOST_BANK_ACCOUNT_NAME", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank account name" },
    { key: "NEXHOST_BANK_ACCOUNT_NUMBER", needed: env => isOn(env, "NEXHOST_BANK_TRANSFER_ENABLED"), help: "bank account number" },
    { key: "NEXHOST_CRYPTO_WALLET_ADDRESS", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "public receiving address",
        valid: v => /^[A-Za-z0-9]+$/.test(v) },
    { key: "NEXHOST_CRYPTO_ASSET", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "stablecoin, for example USDT", valid: v => /^[A-Z0-9]{2,10}$/.test(v) },
    { key: "NEXHOST_CRYPTO_NETWORK", needed: env => isOn(env, "NEXHOST_CRYPTO_ENABLED"), help: "network name exactly as in your wallet, for example TRON" },
];

function isOn(env, key) {
    return env.get(key) === "true";
}

function readEnv(file) {
    const values = new Map();
    if (!fs.existsSync(file)) return values;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
        const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
        if (match) values.set(match[1], match[2].trim().replace(/^["']|["']$/g, ""));
    }
    return values;
}

function appliesFor(rule, env) {
    if (rule.needed === "required") return true;
    if (typeof rule.needed === "function") return rule.needed(env);
    // Optional groups are reported but do not fail the check unless their feature is on.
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

    let env = readEnv(envPath);
    const appended = [];
    let failures = 0;

    for (const rule of RULES) {
        const applies = appliesFor(rule, env);
        const value = env.get(rule.key);
        const present = value !== undefined;
        const filled = present && value !== "";

        if (!applies) {
            if (!present) continue;
            console.log(`  [skip]    ${rule.key}  (not needed for your current settings)`);
            continue;
        }

        if (!filled) {
            if (fix) {
                const generated = rule.generate ? rule.generate() : "";
                if (!present) {
                    appended.push(`${rule.key}=${generated}`);
                    env.set(rule.key, generated);
                }
                console.log(`  [${generated ? "added" : "fill in"}] ${rule.key}  ${rule.help}${generated ? " (generated)" : ""}`);
                if (!generated) failures++;
                continue;
            }
            console.log(`  [${present ? "empty" : "MISSING"}]  ${rule.key}  ${rule.help}`);
            failures++;
            continue;
        }

        if (rule.valid && !rule.valid(value)) {
            console.log(`  [invalid] ${rule.key}  ${rule.help}`);
            failures++;
            continue;
        }
        console.log(`  [ok]      ${rule.key}`);
    }

    if (fix && appended.length) {
        const block = "\n# Added by scripts/check-env.js. Review each value.\n" + appended.join("\n") + "\n";
        fs.appendFileSync(envPath, block);
        console.log(`\nAdded ${appended.length} missing key(s) to .env. Existing values were not changed.`);
    }

    if (!fs.existsSync(envPath) || !/^\.env$/m.test(fs.readFileSync(path.join(__dirname, "..", ".gitignore"), "utf8"))) {
        console.log("\nWarning: .env is not listed in .gitignore. Keep it out of Git.");
        failures++;
    }

    console.log(failures ? `\n${failures} setting(s) still need attention.` : "\nAll required settings are present and valid.");
    process.exit(failures ? 1 : 0);
}

main();
