import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cli } from "../src/archive-cli.js";
import { registerHandovers, type Window } from "../src/observations/authority.js";
import { checkCoverage } from "../src/observations/coverage.js";
import { readSeries } from "../src/observations/effective.js";
import { collect } from "../src/observations/intake.js";
import { convertVolume, transferWindow } from "../src/release/export.js";
import { traceReceipt } from "../src/release/provenance.js";
import { releaseWindow, verifyReceipt } from "../src/release/receipt.js";
import {
  decodeRecord,
  encodeRecord,
  type HandoverDeclaration,
  type Reading,
  type SampleRun,
} from "../src/wire/records.js";
import { decodeVolume, encodeVolume, type PageRef } from "../src/wire/volume.js";

const window: Window = { station: 17, start: 120, end: 160 };
const plan = { kind: "plan", station: 17, revision: 1, start: 120, end: 160, interval: 10, band: 20 } as const;
const grantA = { kind: "grant", station: 17, device: 21, grant: 1, start: 120, end: 140 } as const;
const grantB = { kind: "grant", station: 17, device: 22, grant: 2, start: 130, end: 150 } as const;
const grantC = { kind: "grant", station: 17, device: 23, grant: 3, start: 140, end: 160 } as const;
const declAB: HandoverDeclaration = {
  kind: "handover", station: 17, start: 130, end: 140,
  primary: { device: 22, grant: 2 }, backup: { device: 21, grant: 1 },
};
const declBC: HandoverDeclaration = {
  kind: "handover", station: 17, start: 140, end: 150,
  primary: { device: 23, grant: 3 }, backup: { device: 22, grant: 2 },
};
const samplesA = (readings: Reading[]): SampleRun =>
  ({ kind: "samples", station: 17, device: 21, grant: 1, start: 120, interval: 10, readings });
const samplesB = (readings: Reading[]): SampleRun =>
  ({ kind: "samples", station: 17, device: 22, grant: 2, start: 130, interval: 10, readings });
const samplesC = (readings: Reading[]): SampleRun =>
  ({ kind: "samples", station: 17, device: 23, grant: 3, start: 140, interval: 10, readings });

const oldGen = () => encodeVolume(1, 1, [plan, grantA, samplesA([5, null])]);
const newGen = () => encodeVolume(2, 2, [grantB, samplesB([7, 0]), declAB]);
const nextGen = () => encodeVolume(3, 2, [grantC, samplesC([null, 4]), declBC]);

const refs = (list: readonly PageRef[]) => list.map(ref => [ref.volume, ref.sequence]);

test("handover declarations encode only in version two and require distinct roles", () => {
  const bytes = encodeRecord(declAB, 2);
  assert.equal(bytes.length, 18);
  assert.deepEqual(decodeRecord(5, bytes, 2), declAB);
  assert.throws(() => encodeRecord(declAB, 1), /cannot contain handovers/);
  assert.throws(() => decodeRecord(5, bytes, 1), /cannot contain handovers/);
  const selfReferential = { ...declAB, backup: declAB.primary };
  assert.throws(() => encodeRecord(selfReferential, 2), /differ/);
  assert.throws(() => encodeVolume(7, 1, [declAB]), /cannot contain handovers/);
  const volume = decodeVolume(encodeVolume(7, 2, [declAB]));
  assert.equal(volume.pages[0].record.kind, "handover");
  assert.deepEqual(volume.pages[0].record, declAB);
});

test("adjacent handover windows sharing a boundary resolve mixed-generation volumes", () => {
  const archive = collect([oldGen(), newGen(), nextGen()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => [cell.tick, cell.status, cell.device, cell.reading]), [
    [120, "measured", 21, 5],
    [130, "measured", 22, 7],
    [140, "measured", 22, 0],
    [150, "measured", 23, 4],
  ]);
  const filled = series.cells[2];
  assert.deepEqual(refs(filled.supplementary!.declaration), [[3, 3]]);
  assert.deepEqual(refs(filled.supplementary!.missing), [[3, 2]]);
  assert.deepEqual(refs(filled.supplementary!.adopted), [[2, 2]]);
  assert.equal(series.cells[0].supplementary, null);
  assert.equal(series.cells[1].supplementary, null);
  assert.equal(series.cells[3].supplementary, null);
  const coverage = checkCoverage(archive, window);
  assert.equal(coverage.status, "complete");
  assert.equal(coverage.total, 16);
  const issued = releaseWindow(archive, window);
  assert.equal(issued.published, true);
  assert.equal(issued.receipt.total, 16);
  assert.equal(issued.receipt.bandReached, false);
  assert.deepEqual(issued.receipt.summary.devices, [21, 22, 23]);
  assert.deepEqual(refs(issued.receipt.evidence), [
    [1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1], [3, 2], [3, 3],
  ]);
  const reread = JSON.parse(JSON.stringify(issued.receipt));
  assert.deepEqual(verifyReceipt(archive, reread), { verified: true });
  const traced = traceReceipt(archive, reread);
  assert.equal(traced.verified, true);
  assert.ok(traced.locations.every(location => location.status === "found"));
  const adopted = traced.locations[4];
  assert.ok(adopted.status === "found" && adopted.type === "samples");
});

test("corrupted backup payload and absent primary record report distinct reasons in one batch", () => {
  const damaged = Buffer.from(newGen());
  const page = decodeVolume(damaged).pages.find(item => item.record.kind === "samples")!;
  damaged[page.offset] ^= 1;
  const archive = collect([oldGen(), damaged, nextGen()]);
  const coverage = checkCoverage(archive, window);
  assert.equal(coverage.status, "partial");
  assert.deepEqual(coverage.gaps.map(gap => [gap.start, gap.end, gap.reason]), [
    [130, 140, "primary-silent"],
    [140, 150, "backup-damaged"],
  ]);
  const held = releaseWindow(archive, window);
  assert.equal(held.published, false);
  assert.equal(held.coverage.status, "partial");
  const intact = releaseWindow(collect([oldGen(), newGen(), nextGen()]), window);
  assert.equal(intact.published, true);
  assert.deepEqual(verifyReceipt(archive, intact.receipt), { verified: false, reason: "originals-changed" });
});

test("conflicting backup readings report backup-damaged rather than reading-conflict", () => {
  const rival = encodeVolume(4, 2, [samplesB([7, 5])]);
  const archive = collect([oldGen(), newGen(), rival, nextGen()]);
  const series = readSeries(archive, window);
  assert.equal(series.status, "available");
  assert.equal(series.cells[1].status, "measured");
  assert.equal(series.cells[1].reading, 7);
  assert.equal(series.cells[2].status, "backup-damaged");
  assert.equal(series.cells[2].reading, null);
});

test("a primary zero reading is a valid observation and never falls through to the backup", () => {
  const first = encodeVolume(1, 1, [plan, grantA, samplesA([5, 9])]);
  const second = encodeVolume(2, 2, [grantB, samplesB([0]), declAB]);
  const view = { station: 17, start: 120, end: 140 };
  const archive = collect([first, second]);
  const series = readSeries(archive, view);
  assert.equal(series.status, "available");
  assert.deepEqual(series.cells.map(cell => [cell.status, cell.device, cell.reading]), [
    ["measured", 21, 5],
    ["measured", 22, 0],
  ]);
  assert.equal(series.cells[1].supplementary, null);
  const issued = releaseWindow(archive, view);
  assert.equal(issued.published, true);
  assert.equal(issued.receipt.total, 5);
});

test("authorised supplementary value fills an explicitly missing primary cell and releases", () => {
  const first = encodeVolume(1, 1, [plan, grantA, samplesA([5, 9])]);
  const second = encodeVolume(2, 2, [grantB, samplesB([null]), declAB]);
  const view = { station: 17, start: 120, end: 140 };
  const archive = collect([first, second]);
  const series = readSeries(archive, view);
  assert.equal(series.status, "available");
  const cell = series.cells[1];
  assert.equal(cell.status, "measured");
  assert.equal(cell.reading, 9);
  assert.equal(cell.device, 21);
  assert.deepEqual(refs(cell.supplementary!.declaration), [[2, 3]]);
  assert.deepEqual(refs(cell.supplementary!.missing), [[2, 2]]);
  assert.deepEqual(refs(cell.supplementary!.adopted), [[1, 3]]);
  const issued = releaseWindow(archive, view);
  assert.equal(issued.published, true);
  assert.equal(issued.receipt.total, 14);
  assert.deepEqual(verifyReceipt(archive, JSON.parse(JSON.stringify(issued.receipt))), { verified: true });
});

test("a primary with no record reports primary-silent instead of using the backup", () => {
  const first = encodeVolume(1, 1, [plan, grantA, samplesA([5, 9])]);
  const second = encodeVolume(2, 2, [grantB, declAB]);
  const view = { station: 17, start: 120, end: 140 };
  const archive = collect([first, second]);
  const series = readSeries(archive, view);
  assert.equal(series.status, "available");
  assert.equal(series.cells[1].status, "primary-silent");
  assert.equal(series.cells[1].reading, null);
  const coverage = checkCoverage(archive, view);
  assert.equal(coverage.status, "partial");
  assert.deepEqual(coverage.gaps, [{ start: 130, end: 140, count: 1, reason: "primary-silent" }]);
  assert.equal(releaseWindow(archive, view).published, false);
});

test("a backup reporting missing keeps the cell explicitly missing with both evidences", () => {
  const first = encodeVolume(1, 1, [plan, grantA, samplesA([5, null])]);
  const second = encodeVolume(2, 2, [grantB, samplesB([null]), declAB]);
  const view = { station: 17, start: 120, end: 140 };
  const series = readSeries(collect([first, second]), view);
  assert.equal(series.status, "available");
  const cell = series.cells[1];
  assert.equal(cell.status, "explicit-missing");
  assert.equal(cell.reading, null);
  assert.deepEqual(refs(cell.supplementary!.missing), [[2, 2]]);
  assert.deepEqual(refs(cell.supplementary!.adopted), [[1, 3]]);
});

test("corrections of the backup device amend the adopted supplementary value", () => {
  const first = encodeVolume(1, 1, [plan, grantA, samplesA([5, 9])]);
  const second = encodeVolume(2, 2, [
    grantB,
    samplesB([null]),
    declAB,
    { kind: "correction", station: 17, device: 21, grant: 1, tick: 130, approval: 4, before: 9, after: 12 },
  ]);
  const view = { station: 17, start: 120, end: 140 };
  const series = readSeries(collect([first, second]), view);
  assert.equal(series.status, "available");
  const cell = series.cells[1];
  assert.equal(cell.status, "measured");
  assert.equal(cell.reading, 12);
  assert.equal(cell.device, 21);
  assert.deepEqual(refs(cell.amendments), [[2, 4]]);
  const coverage = checkCoverage(collect([first, second]), view);
  assert.equal(coverage.status, "complete");
  assert.equal(coverage.total, 17);
});

test("conflicting declarations report handover-conflict while identical copies still resolve", () => {
  const clash = encodeVolume(4, 2, [{ ...declAB, backup: { device: 21, grant: 7 } }]);
  const ambiguous = readSeries(collect([oldGen(), newGen(), clash]), window);
  assert.equal(ambiguous.status, "available");
  assert.equal(ambiguous.cells[1].status, "handover-conflict");
  assert.equal(ambiguous.cells[1].reading, null);
  const echo = encodeVolume(5, 2, [declAB]);
  const duplicated = collect([oldGen(), newGen(), echo]);
  assert.equal(registerHandovers(duplicated, 17).length, 1);
  const resolved = readSeries(duplicated, window);
  assert.equal(resolved.status, "available");
  assert.equal(resolved.cells[1].status, "measured");
  assert.equal(resolved.cells[1].reading, 7);
});

test("overlapping grants stay suspended without a usable declaration", () => {
  const noDeclaration = encodeVolume(2, 2, [grantB, samplesB([7, 0])]);
  const plain = readSeries(collect([oldGen(), noDeclaration]), window);
  assert.equal(plain.status, "available");
  assert.equal(plain.cells[1].status, "handoff-conflict");
  const stray = encodeVolume(2, 2, [grantB, samplesB([7, 0]), { ...declAB, backup: { device: 21, grant: 9 } }]);
  const mismatched = readSeries(collect([oldGen(), stray]), window);
  assert.equal(mismatched.status, "available");
  assert.equal(mismatched.cells[1].status, "handoff-conflict");
});

test("transfer packages handover volumes and version one conversion refuses declarations", () => {
  const archive = collect([oldGen(), newGen(), nextGen()]);
  const packed = transferWindow(archive, window, 2, 1_000_000);
  assert.equal(packed.packaged, true);
  if (packed.packaged) {
    assert.deepEqual(packed.result.originalVolumeIds, [1, 2, 3]);
  }
  assert.deepEqual(transferWindow(archive, window, 1, 1_000_000), {
    packaged: false, reason: "cannot-convert", volume: 2,
  });
  assert.deepEqual(convertVolume(decodeVolume(newGen()), 1), {
    ok: false, blocked: [{ sequence: 3, reason: "unrepresentable-handover" }],
  });
  const forward = convertVolume(decodeVolume(newGen()), 2);
  assert.equal(forward.ok, true);
});

test("receipts issued without handover records keep verifying under the original agreement", () => {
  const solo = { kind: "grant", station: 17, device: 21, grant: 1, start: 120, end: 160 } as const;
  const bytes = encodeVolume(9, 1, [
    plan, solo, { kind: "samples", station: 17, device: 21, grant: 1, start: 120, interval: 10, readings: [1, 2, 3, 4] },
  ]);
  const archive = collect([bytes]);
  const issued = releaseWindow(archive, window);
  assert.equal(issued.published, true);
  assert.equal(issued.receipt.total, 10);
  assert.deepEqual(verifyReceipt(archive, JSON.parse(JSON.stringify(issued.receipt))), { verified: true });
});

test("CLI lists handover declarations for independent checking", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "rain-handover-"));
  try {
    const first = join(sandbox, "first.rawd");
    const second = join(sandbox, "second.rawd");
    await writeFile(first, oldGen());
    await writeFile(second, newGen());
    const listed = await cli(["declarations", "17", first, second]) as {
      station: number; start: number; end: number;
      primary: { device: number; grant: number };
      backup: { device: number; grant: number };
      evidence: PageRef[];
    }[];
    assert.equal(listed.length, 1);
    assert.equal(listed[0].station, 17);
    assert.equal(listed[0].start, 130);
    assert.equal(listed[0].end, 140);
    assert.deepEqual(listed[0].primary, { device: 22, grant: 2 });
    assert.deepEqual(listed[0].backup, { device: 21, grant: 1 });
    assert.deepEqual(refs(listed[0].evidence), [[2, 3]]);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
