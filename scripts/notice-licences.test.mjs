import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isMit, mitZero, requiredTexts } from "./notice-licences.mjs";

const bundled = readFileSync(new URL("../src/assets/third-party-notices.txt", import.meta.url), "utf8").replaceAll("\r\n", "\n");
const [inventory, bodies] = bundled.split("\nLICENCE TEXTS\n");
const sections = bodies.trim().split(/^={72}\n/gm).slice(1);
const texts = new Map();
for (let i = 0; i < sections.length; i += 2) texts.set(sections[i].trim(), sections[i + 1].trim());

test("every bundled package has the required texts, including nested AND terms", () => {
    const packages = [...inventory.matchAll(/^(\S+) (\S+) \((.+)\)$/gm)]
        .map(([, name, version, licence]) => ({ name, version, licence }));
    assert.ok(packages.some(({ name }) => name === "react"));
    assert.ok(packages.some(({ name }) => name === "aws-lc-sys"));
    assert.deepEqual(requiredTexts(packages, texts), new Set(texts.keys()));
});

test("the MIT section cannot be replaced by the shorter MIT-0 grant", () => {
    assert.match(texts.get("MIT-0"), mitZero);
    assert.equal(isMit(texts.get("MIT-0")), false);
    const wrong = new Map(texts).set("MIT", texts.get("MIT-0"));
    assert.throws(() => requiredTexts([{ name: "react", licence: "MIT" }], wrong), /Invalid MIT/);
});

test("a reviewed alternative cannot mask a new dependency or extra licence", () => {
    const item = { name: "jszip", version: "3.10.1", licence: "(MIT OR GPL-3.0-or-later)" };
    assert.deepEqual([...requiredTexts([item], texts)], ["MIT"]);
    for (const override of [{ version: "3.10.2" }, { name: "other" }, { licence: "" }, { licence: "UNKNOWN" },
        { licence: item.licence + " AND Other" }, { licence: "(MIT OR ISC) AND (MIT-0 AND Other)" }]) {
        assert.throws(() => requiredTexts([{ ...item, ...override }], texts), /Missing/);
    }
});
