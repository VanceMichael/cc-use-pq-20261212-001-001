import type { ObservationCorrection, Reading } from "../wire/records.js";
import type { PageRef } from "../wire/volume.js";
import {
  authorisedDevice,
  choosePlan,
  registerDevices,
  registerHandovers,
  type RegisteredDevice,
  type RegisteredHandover,
  type Window,
} from "./authority.js";
import { ARCHIVE_LIMITS, pagesOf, type Archive } from "./intake.js";

export type CellStatus =
  | "measured" | "explicit-missing" | "no-sample" | "reading-conflict"
  | "correction-conflict" | "no-device" | "handoff-conflict"
  | "handover-conflict" | "primary-silent" | "backup-damaged";

export interface SupplementaryFill {
  declaration: PageRef[];
  missing: PageRef[];
  adopted: PageRef[];
}

export interface ObservationCell {
  tick: number;
  status: CellStatus;
  device: number | null;
  reading: Reading;
  sources: PageRef[];
  amendments: PageRef[];
  supplementary: SupplementaryFill | null;
}
export type Series =
  | { status: "no-plan" | "plan-conflict" | "off-grid"; window: Window; planSources: PageRef[] }
  | {
      status: "available";
      window: Window;
      revision: number;
      interval: number;
      band: number;
      planSources: PageRef[];
      cells: ObservationCell[];
    };

interface Sample {
  value: Reading;
  device: number;
  grant: number;
  ref: PageRef;
}
interface Amendment {
  value: ObservationCorrection;
  ref: PageRef;
}

function gatherSamples(archive: Archive, window: Window, interval: number): Map<number, Sample[]> {
  const result = new Map<number, Sample[]>();
  for (const { record, ref } of pagesOf(archive, window.station, "samples")) {
    if (record.interval !== interval || (record.start - window.start) % interval !== 0) {
      continue;
    }
    for (const [index, value] of record.readings.entries()) {
      const tick = record.start + index * interval;
      if (tick < window.start || tick >= window.end) {
        continue;
      }
      const at = result.get(tick) ?? [];
      at.push({ value, device: record.device, grant: record.grant, ref });
      result.set(tick, at);
    }
  }
  return result;
}

function gatherAmendments(archive: Archive, window: Window): Map<number, Amendment[]> {
  const result = new Map<number, Amendment[]>();
  for (const { record, ref } of pagesOf(archive, window.station, "correction")) {
    if (record.tick < window.start || record.tick >= window.end) {
      continue;
    }
    const at = result.get(record.tick) ?? [];
    at.push({ value: record, ref });
    result.set(record.tick, at);
  }
  return result;
}

function applyAmendments(cell: ObservationCell, corrections: Amendment[]): void {
  const groups = new Map<number, Amendment[]>();
  for (const amendment of corrections) {
    const key = amendment.value.approval;
    const group = groups.get(key) ?? [];
    group.push(amendment);
    groups.set(key, group);
  }
  for (const rank of Array.from(groups.keys()).sort((a, b) => a - b)) {
    const group = groups.get(rank)!;
    const first = group[0].value;
    cell.amendments.push(...group.map(amendment => amendment.ref));
    if (group.some(amendment => amendment.value.before !== first.before
        || amendment.value.after !== first.after) || first.before !== cell.reading) {
      cell.status = "correction-conflict";
      cell.reading = null;
      return;
    }
    cell.reading = first.after;
  }
  cell.status = cell.reading === null ? "explicit-missing" : "measured";
}

function roleKey(device: number, grant: number): string {
  return device + ":" + grant;
}

function grantedRoles(devices: RegisteredDevice[], tick: number): Map<string, RegisteredDevice> {
  const roles = new Map<string, RegisteredDevice>();
  for (const device of devices) {
    if (device.grant.start <= tick && tick < device.grant.end) {
      roles.set(roleKey(device.grant.device, device.grant.grant), device);
    }
  }
  return roles;
}

function resolveHandover(
  cell: ObservationCell,
  ownerEvidence: PageRef[],
  handovers: RegisteredHandover[],
  devices: RegisteredDevice[],
  samplesAt: Sample[] | undefined,
  correctionsAt: Amendment[] | undefined,
  tick: number,
): void {
  cell.sources.push(...ownerEvidence);
  const covering = handovers.filter(({ declaration }) =>
    declaration.start <= tick && tick < declaration.end);
  if (!covering.length) {
    cell.status = "handoff-conflict";
    return;
  }
  cell.sources.push(...covering.flatMap(({ evidence }) => evidence));
  if (covering.length > 1) {
    cell.status = "handover-conflict";
    return;
  }
  const { declaration } = covering[0];
  const roles = grantedRoles(devices, tick);
  const primaryRole = roles.get(roleKey(declaration.primary.device, declaration.primary.grant));
  const backupRole = roles.get(roleKey(declaration.backup.device, declaration.backup.grant));
  if (roles.size !== 2 || !primaryRole || !backupRole) {
    cell.status = "handoff-conflict";
    return;
  }
  cell.device = declaration.primary.device;
  const primaryReadings = (samplesAt ?? []).filter(item =>
    item.device === declaration.primary.device && item.grant === declaration.primary.grant);
  if (!primaryReadings.length) {
    cell.status = "primary-silent";
    return;
  }
  cell.sources.push(...primaryReadings.map(sample => sample.ref));
  const first = primaryReadings[0].value;
  if (primaryReadings.some(item => item.value !== first)) {
    cell.status = "reading-conflict";
    return;
  }
  cell.reading = first;
  const primaryCorrections = (correctionsAt ?? []).filter(item =>
    item.value.device === declaration.primary.device && item.value.grant === declaration.primary.grant);
  applyAmendments(cell, primaryCorrections);
  if (cell.status === "correction-conflict" || cell.reading !== null) {
    return;
  }
  const missing = [
    ...primaryReadings.map(sample => sample.ref),
    ...primaryCorrections.map(amendment => amendment.ref),
  ];
  const backupReadings = (samplesAt ?? []).filter(item =>
    item.device === declaration.backup.device && item.grant === declaration.backup.grant);
  if (!backupReadings.length) {
    cell.status = "backup-damaged";
    return;
  }
  cell.sources.push(...backupReadings.map(sample => sample.ref));
  const adopted = backupReadings[0].value;
  if (backupReadings.some(item => item.value !== adopted)) {
    cell.status = "backup-damaged";
    return;
  }
  cell.device = declaration.backup.device;
  cell.reading = adopted;
  cell.supplementary = {
    declaration: covering[0].evidence,
    missing,
    adopted: backupReadings.map(sample => sample.ref),
  };
  const backupCorrections = (correctionsAt ?? []).filter(item =>
    item.value.device === declaration.backup.device && item.value.grant === declaration.backup.grant);
  applyAmendments(cell, backupCorrections);
}

export function readSeries(archive: Archive, window: Window): Series {
  const selected = choosePlan(archive, window);
  if (selected.status !== "available") {
    return { status: selected.status, window, planSources: selected.evidence };
  }
  const { plan, evidence } = selected.plan;
  if ((window.end - window.start) / plan.interval > ARCHIVE_LIMITS.requestedCells) {
    throw new RangeError("requested observation window exceeds cell budget");
  }
  const samples = gatherSamples(archive, window, plan.interval);
  const corrections = gatherAmendments(archive, window);
  const devices = registerDevices(archive, window.station);
  const handovers = registerHandovers(archive, window.station);
  const cells: ObservationCell[] = [];
  for (let tick = window.start; tick < window.end; tick += plan.interval) {
    const owner = authorisedDevice(devices, tick);
    const cell: ObservationCell = {
      tick,
      status: "no-sample",
      device: null,
      reading: null,
      sources: [],
      amendments: [],
      supplementary: null,
    };
    cells.push(cell);
    if (owner.status === "handoff-conflict") {
      resolveHandover(cell, owner.evidence, handovers, devices, samples.get(tick), corrections.get(tick), tick);
      continue;
    }
    if (owner.status !== "authorised") {
      cell.status = owner.status;
      cell.sources = owner.evidence;
      continue;
    }
    const { grant, evidence: deviceEvidence } = owner.device;
    cell.device = grant.device;
    cell.sources.push(...deviceEvidence);
    const readings = (samples.get(tick) ?? []).filter(item =>
      item.device === grant.device && item.grant === grant.grant);
    if (!readings.length) {
      continue;
    }
    cell.sources.push(...readings.map(sample => sample.ref));
    const first = readings[0].value;
    if (readings.some(item => item.value !== first)) {
      cell.status = "reading-conflict";
      continue;
    }
    cell.reading = first;
    const applicable = (corrections.get(tick) ?? []).filter(item =>
      item.value.device === grant.device && item.value.grant === grant.grant);
    applyAmendments(cell, applicable);
  }
  return {
    status: "available",
    window,
    revision: plan.revision,
    interval: plan.interval,
    band: plan.band,
    planSources: evidence,
    cells,
  };
}
