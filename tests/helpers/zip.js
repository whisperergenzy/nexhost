"use strict";

const zlib = require("node:zlib");

// Minimal ZIP writer (STORE method) for tests. Produces archives shaped like
// GitHub zipballs: one root directory containing the repository files.
function crc32(buffer) {
    return zlib.crc32(buffer) >>> 0;
}

function buildZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const entry of entries) {
        const name = Buffer.from(entry.name, "utf8");
        const isDirectory = entry.name.endsWith("/");
        const data = isDirectory ? Buffer.alloc(0) : Buffer.from(entry.data ?? "", "utf8");
        const mode = entry.mode ?? (isDirectory ? 0o040755 : 0o100644);
        const crc = crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0x21, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(0, 28);
        locals.push(local, name, data);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE((3 << 8) | 20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0x21, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(data.length, 24);
        central.writeUInt16LE(name.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE((mode << 16) >>> 0, 38);
        central.writeUInt32LE(offset, 42);
        centrals.push(central, name);

        offset += 30 + name.length + data.length;
    }

    const centralBuffer = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(centralBuffer.length, 12);
    end.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, centralBuffer, end]);
}

// files: { "src/index.js": "content", ... }
function buildRepoZip(root, files, extraEntries = []) {
    const entries = [{ name: `${root}/` }];
    const directories = new Set();
    for (const file of Object.keys(files)) {
        const parts = file.split("/");
        for (let index = 1; index < parts.length; index++) {
            directories.add(parts.slice(0, index).join("/"));
        }
    }
    for (const directory of [...directories].sort()) entries.push({ name: `${root}/${directory}/` });
    for (const [file, data] of Object.entries(files)) entries.push({ name: `${root}/${file}`, data });
    return buildZip([...entries, ...extraEntries.map(entry => ({ ...entry, name: `${root}/${entry.name}` }))]);
}

module.exports = { buildZip, buildRepoZip };
