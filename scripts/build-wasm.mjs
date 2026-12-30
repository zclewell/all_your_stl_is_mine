#!/usr/bin/env node
// scripts/build-wasm.mjs
// Compiles packages/wasm-geometry/src/geometry.c -> packages/wasm-geometry/dist/geometry.wasm
// using Clang (--target=wasm32 -O3 -nostdlib) and LLVM wasm-ld.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const SRC = path.join(ROOT, 'packages/wasm-geometry/src/geometry.c');
const OUT_DIR = path.join(ROOT, 'packages/wasm-geometry/dist');
const OUT_WASM = path.join(OUT_DIR, 'geometry.wasm');

function findWasmLd() {
  const candidates = [
    process.env.WASM_LD,
    'wasm-ld',
    'wasm-ld-18',
    'wasm-ld-17',
    '/opt/rustup/toolchains/stable-x86_64-unknown-linux-gnu/lib/rustlib/x86_64-unknown-linux-gnu/bin/gcc-ld/wasm-ld'
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // Try next candidate
    }
  }

  // Fallback: locate rustc sysroot's bundled wasm-ld
  try {
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim();
    const hostTriple = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
      .match(/host:\s*(\S+)/)?.[1];
    if (sysroot && hostTriple) {
      const rustWasmLd = path.join(sysroot, 'lib/rustlib', hostTriple, 'bin/gcc-ld/wasm-ld');
      if (fs.existsSync(rustWasmLd)) return rustWasmLd;
    }
  } catch {
    // rustc not available
  }

  throw new Error(
    'Could not locate wasm-ld. Install lld (e.g. `apt install lld` / `brew install llvm`) or set WASM_LD.'
  );
}

export async function buildWasm() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tmpObj = path.join(os.tmpdir(), `aysim_geometry_${process.pid}.o`);
  const wasmLd = findWasmLd();

  try {
    execFileSync(
      'clang',
      [
        '--target=wasm32',
        '-O3',
        '-flto',
        '-nostdlib',
        '-fno-builtin',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-c',
        SRC,
        '-o',
        tmpObj
      ],
      { stdio: 'inherit' }
    );

    execFileSync(
      wasmLd,
      [
        '--no-entry',
        '--export-dynamic',
        '--lto-O3',
        '--strip-all',
        '--initial-memory=1048576',
        tmpObj,
        '-o',
        OUT_WASM
      ],
      { stdio: 'inherit' }
    );
  } finally {
    fs.rmSync(tmpObj, { force: true });
  }

  const wasmBytes = fs.readFileSync(OUT_WASM);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const requiredExports = [
    'memory',
    'get_result_ptr',
    'wasm_reset_heap',
    'wasm_alloc',
    'parse_stl',
    'parse_obj',
    'parse_3mf_xml',
    'export_stl_binary'
  ];
  for (const name of requiredExports) {
    if (!(name in instance.exports)) {
      throw new Error(`Compiled geometry.wasm missing required export: ${name}`);
    }
  }

  return { outPath: OUT_WASM, bytes: wasmBytes.byteLength };
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectCli) {
  const { bytes } = await buildWasm();
  console.log(`Built packages/wasm-geometry/dist/geometry.wasm (${bytes.toLocaleString()} bytes)`);
}
