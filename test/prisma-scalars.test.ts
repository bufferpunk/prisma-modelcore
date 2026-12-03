import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { generateModel, generateScalarsModule, type PrismaField } from "../src/parser";

/* Prisma scalars with no built-in ModelCore type: BigInt, Decimal, Json, Bytes. */

function field(name: string, type: string, extra: Partial<PrismaField> = {}): PrismaField {
  return { name, type, isArray: false, required: true, isRelation: false, relationField: null, attributes: {}, ...extra };
}

function schemaLine(code: string, name: string): string {
  const line = code.split("\n").find((l) => l.trim().startsWith(`${name}:`));
  assert.ok(line, `no schema entry for ${name}`);
  return line.trim();
}

const modelOf = (...fields: PrismaField[]) => generateModel({ name: "M", fields }, []);

test("BigInt maps to the generated PrismaBigInt type", () => {
  const code = modelOf(field("quota", "BigInt", { required: false }));
  assert.equal(schemaLine(code, "quota"), "quota: { type: PrismaBigInt, coerce: true, afterChecks: unwrapPrismaScalar, optional: true },");
  assert.match(code, /import \{ Base, type SchemaDefinition \} from '@bufferpunk\/modelcore';/);
  assert.match(code, /import \{ PrismaBigInt, unwrapPrismaScalar \} from '\.\/PrismaScalars';/);
});

test("Decimal, Json and Bytes map to generated custom types", () => {
  const code = modelOf(field("price", "Decimal"), field("meta", "Json", { required: false }), field("blob", "Bytes"));
  assert.equal(schemaLine(code, "price"), "price: { type: PrismaDecimal, coerce: true, afterChecks: unwrapPrismaScalar },");
  assert.equal(schemaLine(code, "meta"), "meta: { type: PrismaJson, coerce: true, afterChecks: unwrapPrismaScalar, optional: true },");
  assert.equal(schemaLine(code, "blob"), "blob: { type: PrismaBytes, coerce: true, afterChecks: unwrapPrismaScalar },");
  assert.match(code, /import \{ PrismaBytes, PrismaDecimal, PrismaJson, unwrapPrismaScalar \} from '\.\/PrismaScalars';/);
});

test("scalar lists validate each element with the scalar's config", () => {
  const code = modelOf(field("ids", "BigInt", { isArray: true }), field("docs", "Json", { isArray: true }));
  assert.equal(schemaLine(code, "ids"), "ids: { type: Array, values: { type: PrismaBigInt, coerce: true, afterChecks: unwrapPrismaScalar } },");
  assert.equal(schemaLine(code, "docs"), "docs: { type: Array, values: { type: PrismaJson, coerce: true, afterChecks: unwrapPrismaScalar } },");
});

test("Int, Float, String and DateTime mappings are unchanged", () => {
  const code = modelOf(field("n", "Int"), field("f", "Float"), field("s", "String"), field("d", "DateTime"));
  assert.equal(schemaLine(code, "n"), "n: { type: Number },");
  assert.equal(schemaLine(code, "f"), "f: { type: Number },");
  assert.equal(schemaLine(code, "s"), "s: { type: String },");
  assert.equal(schemaLine(code, "d"), "d: { type: Date, coerce: true },");
});

test("defaults are typed to the field (Prisma's DMMF passes BigInt/Decimal/Json defaults as strings)", () => {
  const withDefault = (type: string, def: string) =>
    schemaLine(modelOf(field("x", type, { attributes: { default: def } })), "x");

  assert.match(withDefault("BigInt", '"1"'), /default: BigInt\("1"\)/);
  assert.match(withDefault("BigInt", "0"), /default: BigInt\("0"\)/);
  assert.match(withDefault("Int", '"5"'), /default: 5 /);
  assert.match(withDefault("Decimal", '"0.00"'), /default: "0.00"/);
  assert.match(withDefault("Json", '"{}"'), /default: \(\) => \(\{\}\)/);
  assert.match(withDefault("Json", '"[]"'), /default: \(\) => \(\[\]\)/);
  assert.match(withDefault("Json", JSON.stringify('{"a":"b"}')), /default: \(\) => \(\{"a":"b"\}\)/);
  assert.match(withDefault("Json", JSON.stringify('"text"')), /default: "text"/);
  assert.match(withDefault("String", JSON.stringify('say "hi"')), /default: "say \\"hi\\""/);
  assert.match(withDefault("Boolean", "true"), /default: true/);
  assert.doesNotMatch(withDefault("String", 'dbgenerated("gen_random_uuid()")'), /default/);
  assert.doesNotMatch(withDefault("Json", '"not json"'), /default/);
});

/* Runtime: the generated module against the real @bufferpunk/modelcore. */

// tsx may load modelcore once as CJS and once as ESM, so errors are matched by name and code.
const INVALID_TYPE = { name: "TypeValidationError", code: "INVALID_TYPE" };
const MODELCORE_URL = pathToFileURL(require.resolve("@bufferpunk/modelcore")).href;

async function loadScalars() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-scalars-"));
  const file = path.join(dir, "PrismaScalars.ts");
  const modelcore = MODELCORE_URL;
  fs.writeFileSync(file, generateScalarsModule().replace("'@bufferpunk/modelcore'", `'${modelcore}'`));
  return import(pathToFileURL(file).href);
}

async function modelWith(conf: (s: any, mc: any) => Record<string, unknown>) {
  const s = await loadScalars();
  const mc = await import(MODELCORE_URL);
  class Row extends mc.Base {
    static override schema = conf(s, mc);
  }
  const check = (key: string, value: unknown) => (Row.prototype as any).runValidate((Row as any).schema[key], value, key, false);
  return { Row, check, mc };
}

test("PrismaJson accepts every JSON value and stores it unwrapped", async () => {
  const { check } = await modelWith((s) => ({ v: { type: s.PrismaJson, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  for (const value of ["pilot-2026", 3, false, ["a"], { a: { b: 1 } }]) {
    assert.deepEqual(check("v", value), value);
  }
});

test("PrismaJson rejects values that can never be JSON with a ModelCore error", async () => {
  const { check, mc } = await modelWith((s) => ({ v: { type: s.PrismaJson, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  for (const value of [() => 1, Symbol("x"), 1n, NaN, Infinity]) {
    assert.throws(() => check("v", value), INVALID_TYPE);
  }
});

test("PrismaDecimal accepts numbers, numeric strings and Decimal objects; rejects the rest", async () => {
  const { check, mc } = await modelWith((s) => ({ d: { type: s.PrismaDecimal, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  const decimalLike = { toFixed: () => "1000.10", isFinite: () => true };
  assert.equal(check("d", 1000.1), 1000.1);
  assert.equal(check("d", "1000.10"), "1000.10");
  assert.equal(check("d", decimalLike), decimalLike);
  for (const value of ["", " 7", "12abc", NaN, Infinity, { toFixed: () => "NaN", isFinite: () => false }, true]) {
    assert.throws(() => check("d", value), INVALID_TYPE);
  }
});

test("PrismaBigInt accepts bigint and safe integers; rejects floats, NaN and strings", async () => {
  const { check } = await modelWith((s) => ({ q: { type: s.PrismaBigInt, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  assert.equal(check("q", 10n), 10n);
  assert.equal(check("q", 10), 10);
  for (const value of [1.5, NaN, 2 ** 53, "10"]) {
    assert.throws(() => check("q", value), INVALID_TYPE);
  }
});

test("PrismaBytes accepts Uint8Array and Buffer, rejects strings", async () => {
  const { check, mc } = await modelWith((s) => ({ b: { type: s.PrismaBytes, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  const bytes = new Uint8Array([1, 2]);
  assert.equal(check("b", bytes), bytes);
  assert.ok(check("b", Buffer.from("x")) instanceof Uint8Array);
  assert.throws(() => check("b", "AQI="), INVALID_TYPE);
});

test("a typed Json default gives each instance its own object", async () => {
  const { Row } = await modelWith((s) => ({ limits: { type: s.PrismaJson, coerce: true, afterChecks: s.unwrapPrismaScalar, default: () => ({}) } }));
  const a: any = new Row({});
  const b: any = new Row({});
  assert.deepEqual(a.limits, {});
  assert.notEqual(a.limits, b.limits);
});

test("generated models using every scalar type-check under strict TypeScript", async () => {
  const ts = await import("typescript");
  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-typecheck-"));
  try {
    const model = generateModel(
      {
        name: "Ledger",
        fields: [
          field("id", "String", { attributes: { id: null } }),
          field("quota", "BigInt", { required: false }),
          field("count", "BigInt", { attributes: { default: '"0"' } }),
          field("price", "Decimal", { attributes: { default: '"0.00"' } }),
          field("meta", "Json", { attributes: { default: '"{}"' } }),
          field("blob", "Bytes", { required: false }),
          field("docs", "Json", { isArray: true }),
        ],
      },
      [],
    );
    fs.writeFileSync(path.join(dir, "Ledger.ts"), model);
    fs.writeFileSync(path.join(dir, "PrismaScalars.ts"), generateScalarsModule());
    const program = ts.createProgram([path.join(dir, "Ledger.ts")], {
      strict: true,
      noImplicitOverride: true,
      noUncheckedIndexedAccess: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    });
    const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
